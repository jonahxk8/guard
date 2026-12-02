import assert from "node:assert/strict";
import test from "node:test";
import {
  ButtonStyle,
  ChannelType,
  Collection,
  DiscordAPIError,
  HTTPError,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { handlePrefixMessage } from "./prefix.js";

// Reproduction harness for the ,fg share generic-error bug (reported
// 2026-11-23 08:58 and 10:27). Drives the REAL prefix adapter with the
// caller as server OWNER holding an FG role, using real discord.js
// classes wherever one can be built without a client:
//  - real Collection for roles.cache / members cache / roles.cache
//  - real PermissionsBitField for member + bot permissions; the owner
//    gets exactly what discord.js gives them (GuildMember.permissions
//    returns PermissionsBitField.All, frozen, for the guild owner)
//  - role objects with a faithful comparePositionTo
// The old prefix.test.ts doubles use plain objects and literal-bit
// permission stubs, which hid real-behaviour differences before.

const GUILD_ID = "111111111111111111";
const OWNER_ID = "999999999999999999";
const USER_ID = "222222222222222222";
const OTHER_ID = "333333333333333333";
const FG_ROLE_ID = "666666666666666666";
const FG_ROLE_2_ID = "666666666666666667";
const FG_ROLE_3_ID = "666666666666666668";
const BOT_ROLE_ID = "777777777777777777";
const CHANNEL_ID = "555555555555555555";

function makeSettings(partial: Partial<GuildSettings> = {}): GuildSettings {
  return {
    protectedRoleIds: [],
    allowedUserIds: [],
    allowedRoleIds: [],
    fgStaffUserIds: [],
    fgStaffRoleIds: [],
    fgRoles: {},
    fgBaseRoleId: null,
    fgRoleSharers: {},
    fgRoleOwners: {},
    blacklist: {},
    logChannelId: null,
    enforcementEnabled: true,
    fgVcChannels: {},
    fgVcCategoryId: null,
    fgVcEnabled: false,
    fgVcLastRotationMs: null,
    fgBoardEnabled: false,
    fgBoardChannelId: null,
    fgBoardMessageId: null,
    fgBoardTimeframe: "weekly",
    boardEmotes: [],
    fgMains: {},
    ...partial,
  };
}

function createStore(initialSettings: GuildSettings = makeSettings()) {
  let settings = initialSettings;
  const store = {
    get: () => JSON.parse(JSON.stringify(settings)) as GuildSettings,
    set: async (_guildId: string, nextSettings: GuildSettings) => {
      settings = JSON.parse(JSON.stringify(nextSettings)) as GuildSettings;
    },
  } as unknown as ConfigStore;
  return { store, getSettings: () => settings };
}

interface RoleDouble {
  id: string;
  name: string;
  position: number;
  managed: boolean;
  permissions: PermissionsBitField;
  comparePositionTo: (other: { position: number }) => number;
}

function makeRole(id: string, position: number): RoleDouble {
  return {
    id,
    name: `Role-${id.slice(-4)}`,
    position,
    managed: false,
    permissions: new PermissionsBitField(),
    comparePositionTo(other: { position: number }) {
      return this.position - other.position;
    },
  };
}

interface MemberDouble {
  id: string;
  /** Server display name (nickname when set, else the username). */
  displayName: string;
  user: { id: string; username: string };
  permissions: PermissionsBitField;
  roles: {
    cache: Collection<string, RoleDouble>;
    highest: RoleDouble;
    add: (role: RoleDouble) => Promise<void>;
    remove: (role: RoleDouble) => Promise<void>;
  };
  send: (options: Record<string, unknown>) => Promise<void>;
}

function makeMember(
  id: string,
  heldRoles: Collection<string, RoleDouble>,
  permissions: PermissionsBitField,
  dms: Array<{ to: string; options: Record<string, unknown> }>,
  displayName?: string,
): MemberDouble {
  const sorted = [...heldRoles.values()].sort((a, b) => b.position - a.position);
  const highest =
    sorted[0] ??
    makeRole(GUILD_ID, 0); // @everyone fallback
  return {
    id,
    // Server display name (nickname when set, else the username) —
    // the share offer names the owner by this, never by username.
    displayName: displayName ?? (id === OWNER_ID ? "Owner" : "Member"),
    user: { id, username: id === OWNER_ID ? "Owner" : "Member" },
    permissions,
    roles: {
      cache: heldRoles,
      highest,
      add: async (role: RoleDouble) => {
        heldRoles.set(role.id, role);
      },
      remove: async (role: RoleDouble) => {
        heldRoles.delete(role.id);
      },
    },
    send: async (options: Record<string, unknown>) => {
      dms.push({ to: id, options });
    },
  };
}

interface Harness {
  message: Record<string, unknown>;
  sent: Array<Record<string, unknown>>;
  /** How many times the offer (the send with buttons) was attempted. */
  offerAttempts: number;
  dms: Array<{ to: string; options: Record<string, unknown> }>;
  collectors: Array<{
    on: (event: string, fn: (...args: unknown[]) => unknown) => void;
    stop: (reason?: string) => void;
    fireCollect: (button: unknown) => Promise<void>;
    fireEnd: (reason: string) => Promise<void>;
  }>;
  loggedErrors: string[];
  restoreConsole: () => void;
  /** Does this member currently hold this role? */
  holdsRole: (memberId: string, roleId: string) => boolean;
}

/** A fake button press, recording what the handler replies/updates with. */
function makeButton(customId: string, userId: string) {
  const button = {
    customId,
    user: { id: userId },
    replied: false,
    deferred: false,
    replies: [] as Array<Record<string, unknown>>,
    updates: [] as Array<Record<string, unknown>>,
    reply: async (options: Record<string, unknown>) => {
      button.replied = true;
      button.replies.push(options);
    },
    update: async (options: Record<string, unknown>) => {
      button.replied = true;
      button.updates.push(options);
    },
    deferUpdate: async () => {
      button.deferred = true;
    },
  };
  return button;
}

/** The offer's buttons, as plain data: custom id, label, style. */
function offerButtons(sentMessage: Record<string, unknown>): Array<{
  customId: string;
  label: string;
  style: number;
}> {
  const rows =
    (sentMessage.components as Array<{
      toJSON: () => { components: Array<Record<string, unknown>> };
    }>) ?? [];
  return rows.flatMap((row) => row.toJSON().components).map((c) => ({
    customId: c.custom_id as string,
    label: c.label as string,
    style: c.style as number,
  }));
}

/** The share offer embed's description (role mention + question). */
function offerEmbedDescription(
  sentMessage: Record<string, unknown>,
): string | undefined {
  const embeds = sentMessage.embeds as
    | Array<{ toJSON: () => { description?: string } }>
    | undefined;
  return embeds?.[0]?.toJSON().description;
}

function createHarness(options: {
  content: string;
  authorId: string;
  /** FG roles that exist, by id. The owner holds the ones listed in ownerRoleIds. */
  fgRoleIds?: string[];
  ownerRoleIds?: string[];
  targetRoleIds?: string[];
  botAboveRole?: boolean;
  botCanManageRoles?: boolean;
  /** The offer send (the message with buttons) rejects, like a Discord API failure. */
  failOfferSend?: boolean;
  /** Fail exactly the first N offer sends, then let the rest through. */
  failOfferSendAttempts?: number;
  /** The error the failing offer sends throw (default: a 50013-flavoured Error). */
  offerSendError?: () => unknown;
  /**
   * Override a member's server display name (nickname), so a test can
   * tell displayName apart from username — by default they are the same.
   */
  memberDisplayNames?: Record<string, string>;
  settings: GuildSettings;
}): Harness {
  const fgRoleIds = options.fgRoleIds ?? [FG_ROLE_ID];
  const rolesCache = new Collection<string, RoleDouble>();
  for (const roleId of fgRoleIds) {
    rolesCache.set(roleId, makeRole(roleId, 10));
  }
  const botRole = makeRole(BOT_ROLE_ID, options.botAboveRole === false ? 5 : 20);
  rolesCache.set(BOT_ROLE_ID, botRole);

  const sent: Array<Record<string, unknown>> = [];
  const dms: Array<{ to: string; options: Record<string, unknown> }> = [];
  const collectors: Harness["collectors"] = [];

  const ownerRoles = new Collection<string, RoleDouble>();
  for (const roleId of options.ownerRoleIds ?? [FG_ROLE_ID]) {
    const role = rolesCache.get(roleId);
    if (role) ownerRoles.set(roleId, role);
  }
  // discord.js: GuildMember.permissions returns PermissionsBitField.All
  // (frozen) for the guild owner.
  const owner = makeMember(
    OWNER_ID,
    ownerRoles,
    new PermissionsBitField(PermissionsBitField.All).freeze(),
    dms,
    options.memberDisplayNames?.[OWNER_ID],
  );
  const userRoles = new Collection<string, RoleDouble>();
  const user = makeMember(
    USER_ID,
    userRoles,
    new PermissionsBitField(),
    dms,
    options.memberDisplayNames?.[USER_ID],
  );
  const targetRoles = new Collection<string, RoleDouble>();
  for (const roleId of options.targetRoleIds ?? []) {
    const role = rolesCache.get(roleId);
    if (role) targetRoles.set(roleId, role);
  }
  const target = makeMember(
    OTHER_ID,
    targetRoles,
    new PermissionsBitField(),
    dms,
    options.memberDisplayNames?.[OTHER_ID],
  );

  const botPermissions = new PermissionsBitField(
    options.botCanManageRoles === false ? [] : [PermissionFlagsBits.ManageRoles],
  );
  const botRoles = new Collection<string, RoleDouble>([[BOT_ROLE_ID, botRole]]);
  const botMember = makeMember(BOT_ROLE_ID, botRoles, botPermissions, dms);
  // The bot's own member id is the client user id; keep it distinct.
  (botMember as unknown as Record<string, unknown>).id = "888888888888888888";

  const members = new Collection<string, MemberDouble>([
    [OWNER_ID, owner],
    [USER_ID, user],
    [OTHER_ID, target],
  ]);

  // Counts every offer attempt (the sends with buttons), including the
  // one retry the handler makes for retryable errors. The offer now
  // goes out by editing the prefix defer's interim message, so an
  // edit carrying buttons counts as an offer attempt exactly like a
  // send did — otherwise the failure tests could never fail the
  // offer at all.
  let offerAttempts = 0;
  const attemptOfferSend = (messageOptions: Record<string, unknown>): void => {
    const components = messageOptions.components as Array<unknown> | undefined;
    if (!components || components.length === 0) return;
    offerAttempts++;
    const failCount =
      options.failOfferSendAttempts ??
      (options.failOfferSend ? Number.POSITIVE_INFINITY : 0);
    if (offerAttempts <= failCount) {
      throw options.offerSendError
        ? options.offerSendError()
        : new Error("DiscordAPIError[50013]: Missing Permissions");
    }
  };

  const channel = {
    id: CHANNEL_ID,
    type: ChannelType.GuildText,
    send: async (messageOptions: Record<string, unknown>) => {
      // The offer is the only message with buttons; fail exactly the
      // first N of those to model a Discord API failure on the offer
      // send. The specific error reply that follows has no buttons and
      // goes through.
      attemptOfferSend(messageOptions);
      const handlers: Record<string, Array<(...args: unknown[]) => unknown>> = {};
      const collector = {
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          (handlers[event] ??= []).push(fn);
        },
        stop: (_reason?: string) => {},
        fireCollect: async (button: unknown) => {
          for (const fn of handlers.collect ?? []) await fn(button);
        },
        fireEnd: async (reason: string) => {
          for (const fn of handlers.end ?? []) await fn(undefined, reason);
        },
      };
      collectors.push(collector);
      const sentMessage: Record<string, unknown> = {
        content: messageOptions.content,
        embeds: messageOptions.embeds,
        components: messageOptions.components,
        allowedMentions: messageOptions.allowedMentions,
        deleted: false,
        edits: [] as Array<Record<string, unknown>>,
        delete: async () => {
          sentMessage.deleted = true;
        },
        edit: async (editOptions: Record<string, unknown>) => {
          attemptOfferSend(editOptions);
          (sentMessage.edits as Array<Record<string, unknown>>).push(editOptions);
          return sentMessage;
        },
        createMessageComponentCollector: () => collector,
      };
      sent.push(sentMessage);
      return sentMessage;
    },
  };

  const guild = {
    id: GUILD_ID,
    ownerId: OWNER_ID,
    members: {
      me: botMember,
      fetch: async (arg?: string | { user?: string }) => {
        if (arg === undefined) return members;
        const id = typeof arg === "string" ? arg : (arg.user ?? "");
        const found = members.get(id);
        if (!found) throw new Error("Unknown Member");
        return found;
      },
      fetchMe: async () => botMember,
    },
    roles: { cache: rolesCache },
    channels: { cache: new Collection([[CHANNEL_ID, channel]]) },
  };

  const authorMember =
    options.authorId === OWNER_ID
      ? owner
      : options.authorId === OTHER_ID
        ? target
        : user;

  const message = {
    content: options.content,
    author: { id: options.authorId, username: "Alex", bot: false },
    guild,
    member: authorMember,
    channel,
    delete: async () => {},
  };

  // Capture what the prefix catch logs, so a reproduction names the throw.
  const loggedErrors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map((a) => String(a)).join(" "));
  };

  return {
    message,
    sent,
    get offerAttempts() {
      return offerAttempts;
    },
    dms,
    collectors,
    loggedErrors,
    restoreConsole: () => {
      console.error = originalError;
    },
    holdsRole: (memberId: string, roleId: string) =>
      members.get(memberId)?.roles.cache.has(roleId) ?? false,
  };
}

function sentText(sent: Array<Record<string, unknown>>): string {
  return sent
    .map((m) => {
      const embeds = m.embeds as Array<{ toJSON: () => { description?: string } }> | undefined;
      return embeds?.[0]?.toJSON().description ?? (m.content as string) ?? "";
    })
    .join("\n");
}

/**
 * The offer as the user sees it: the share offer now arrives as an
 * edit of the prefix defer's interim "Checking…" message, so the
 * offer's content/embeds/components/allowedMentions live in the
 * message's first edit, not on the message itself.
 */
function offerAsSent(sentMessage: Record<string, unknown>): Record<string, unknown> {
  const edits = sentMessage.edits as Array<Record<string, unknown>>;
  if (edits.length === 0) return sentMessage;
  return { ...sentMessage, ...edits[0] };
}

function assertNoGenericError(harness: Harness): void {
  assert.equal(
    /couldn't complete that command/i.test(sentText(harness.sent)),
    false,
    `generic error reply was sent; logged: ${harness.loggedErrors.join(" | ")}`,
  );
  assert.equal(harness.loggedErrors.length, 0, harness.loggedErrors.join("\n"));
}

function fgAccess() {
  return { assignUserIds: [], assignRoleIds: [], shareUserIds: [], shareRoleIds: [] };
}

test("repro: owner shares their own FG role via ,fg share (real Collection + real PermissionsBitField)", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.sent.length, 1);
    // Bleed-style offer: the content pings the target, then the
    // embed follows in the same message — role mention (line 1) and
    // the question naming the owner's server display name (line 2).
    // No emoji anywhere.
    const offer = offerAsSent(harness.sent[0]);
    assert.equal(offer.content, `<@${OTHER_ID}>`);
    assert.equal(
      offerEmbedDescription(offer),
      `<@&${FG_ROLE_ID}>\nWould you like to accept Owner's FG role?`,
    );
    assert.deepEqual(offerButtons(offer), [
      { customId: "fg-share:approve", label: "Approve", style: ButtonStyle.Success },
      { customId: "fg-share:decline", label: "Decline", style: ButtonStyle.Danger },
    ]);
    assert.equal(harness.collectors.length, 1);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: offer names the owner's server display name (nickname), not their username", async () => {
  // The owner (OWNER_ID) has the server nickname "BossNick" while
  // their username is "Owner": the question must use the nickname —
  // the username must not appear anywhere in the offer.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    memberDisplayNames: { [OWNER_ID]: "BossNick" },
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.sent.length, 1);
    const offer = offerAsSent(harness.sent[0]);
    assert.equal(offer.content, `<@${OTHER_ID}>`);
    const description = offerEmbedDescription(offer);
    assert.equal(
      description,
      `<@&${FG_ROLE_ID}>\nWould you like to accept BossNick's FG role?`,
    );
    assert.doesNotMatch(description ?? "", /Owner/);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: target taps Approve → role added, offer edits to accepted, owner gets no DM for their own share", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.collectors.length, 1);
    const approve = makeButton("fg-share:approve", OTHER_ID);
    await harness.collectors[0].fireCollect(approve);
    assert.equal(approve.updates.length, 1);
    assert.equal(
      approve.updates[0].content,
      `<@${OTHER_ID}> accepted <@&${FG_ROLE_ID}>.`,
    );
    assert.deepEqual(approve.updates[0].components, []);
    // The end state clears the offer embed.
    assert.deepEqual(approve.updates[0].embeds, []);
    assert.equal(harness.holdsRole(OTHER_ID, FG_ROLE_ID), true);
    // The owner shared their own role, so no owner DM about their own action.
    assert.equal(harness.dms.length, 0);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: target taps Decline → no role added, offer edits to declined", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.collectors.length, 1);
    const decline = makeButton("fg-share:decline", OTHER_ID);
    await harness.collectors[0].fireCollect(decline);
    assert.equal(decline.updates.length, 1);
    assert.equal(
      decline.updates[0].content,
      `<@${OTHER_ID}> declined <@&${FG_ROLE_ID}>.`,
    );
    assert.deepEqual(decline.updates[0].components, []);
    assert.equal(harness.holdsRole(OTHER_ID, FG_ROLE_ID), false);
  } finally {
    harness.restoreConsole();
  }
});

test("regression: a stranger clicking the offer whose reply fails does not crash the share", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assert.equal(harness.collectors.length, 1);
    // A stranger (not the target) clicks Approve, and the polite
    // "not for you" reply fails (lost interaction). Before the fix
    // this was an unhandled rejection inside the collector listener
    // — and with no process-level handler, Node would crash the bot.
    const stranger = makeButton("fg-share:approve", USER_ID);
    stranger.reply = async () => {
      throw new Error("Unknown interaction");
    };
    await harness.collectors[0].fireCollect(stranger);
    // No throw, no generic error, and the offer is still live: the
    // real target can still accept afterwards.
    assertNoGenericError(harness);
    const approve = makeButton("fg-share:approve", OTHER_ID);
    await harness.collectors[0].fireCollect(approve);
    assert.equal(approve.updates.length, 1);
    assert.equal(
      approve.updates[0].content,
      `<@${OTHER_ID}> accepted <@&${FG_ROLE_ID}>.`,
    );
    assert.equal(harness.holdsRole(OTHER_ID, FG_ROLE_ID), true);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: offer expires after 5 minutes → plain expired message, buttons gone", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.collectors.length, 1);
    await harness.collectors[0].fireEnd("time");
    const edits = harness.sent[0].edits as Array<Record<string, unknown>>;
    // Edit 0 is the offer itself (the edit that replaced the interim
    // "Checking…" message); edit 1 is the expiry end-state.
    assert.equal(edits.length, 2);
    assert.equal(
      edits[1].content,
      `<@${OWNER_ID}>'s offer of <@&${FG_ROLE_ID}> to <@${OTHER_ID}> expired without a response.`,
    );
    assert.deepEqual(edits[1].components, []);
    // The end state clears the offer embed.
    assert.deepEqual(edits[1].embeds, []);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: share offer, accept, and expiry never combine parse with an explicit users list (Discord 50035)", async () => {
  // Regression: the offer used `allowedMentions: { parse: ["users"],
  // users: [target] }`, which Discord rejects as mutually exclusive
  // (50035 MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE) — every ,fg share
  // failed deterministically from the moment the ping was added, and
  // MessagePayload resolution never caught it because it does not
  // validate that exclusivity rule. Every message in the share flow
  // must list the target user explicitly and nothing else.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    // The offer itself (prefix reply → the edit of the interim
    // "Checking…" message).
    const offer = offerAsSent(harness.sent[0]);
    assert.deepEqual(offer.allowedMentions, { users: [OTHER_ID] });
    assert.equal(
      "parse" in ((offer.allowedMentions ?? {}) as Record<string, unknown>),
      false,
    );
    // The accept end-state (button.update via endOffer).
    const approve = makeButton("fg-share:approve", OTHER_ID);
    await harness.collectors[0].fireCollect(approve);
    assert.deepEqual(approve.updates[0].allowedMentions, { users: [OTHER_ID] });
    assert.equal(
      "parse" in ((approve.updates[0].allowedMentions ?? {}) as Record<string, unknown>),
      false,
    );
  } finally {
    harness.restoreConsole();
  }

  // The expiry edit (offer.edit on collector end) — a fresh share run.
  const harness2 = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness2.message as never, store), true);
    assertNoGenericError(harness2);
    await harness2.collectors[0].fireEnd("time");
    const edits = harness2.sent[0].edits as Array<Record<string, unknown>>;
    // Edit 0 is the offer itself; edit 1 is the expiry end-state.
    assert.equal(edits.length, 2);
    assert.deepEqual(edits[1].allowedMentions, { users: [OTHER_ID] });
    assert.equal(
      "parse" in ((edits[1].allowedMentions ?? {}) as Record<string, unknown>),
      false,
    );
  } finally {
    harness2.restoreConsole();
  }
});

test("repro: authed non-owner shares someone else's role → question names the OWNER, owner DM on accept", async () => {
  // USER_ID is authed to share OWNER_ID's FG role; the target accepts.
  // The offer question names the role's owner ("Owner"), not the
  // sharer ("Member") — as in Greed's screenshot, where isabell shares
  // ss0bs's role and the question names ss0bs.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [USER_ID] },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: USER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.sent.length, 1);
    const offer = offerAsSent(harness.sent[0]);
    assert.equal(offer.content, `<@${OTHER_ID}>`);
    assert.equal(
      offerEmbedDescription(offer),
      `<@&${FG_ROLE_ID}>\nWould you like to accept Owner's FG role?`,
    );
    const approve = makeButton("fg-share:approve", OTHER_ID);
    await harness.collectors[0].fireCollect(approve);
    assert.equal(harness.holdsRole(OTHER_ID, FG_ROLE_ID), true);
    assert.equal(harness.dms.length, 1);
    assert.equal(harness.dms[0].to, OWNER_ID);
    const dmText = (
      harness.dms[0].options.embeds as Array<{
        toJSON: () => { description?: string };
      }>
    )[0]
      .toJSON()
      .description;
    assert.match(dmText ?? "", /shared your FG role/);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: owner with no FG role shares the one FG role that exists", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    ownerRoleIds: [],
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.sent.length, 1);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: owner with no FG role and several FG roles gets the specific error, not the generic one", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID, [FG_ROLE_2_ID]: USER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess(), [FG_ROLE_2_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    fgRoleIds: [FG_ROLE_ID, FG_ROLE_2_ID],
    ownerRoleIds: [],
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.match(sentText(harness.sent), /more than one FG role/i);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: owner with no FG role and zero FG roles gets the specific error, not the generic one", async () => {
  const { store } = createStore(makeSettings());
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    fgRoleIds: [],
    ownerRoleIds: [],
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.match(sentText(harness.sent), /aren't authorised to share/i);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: target already holds an FG role gets the offer (multi-hold)", async () => {
  // Holding an FG role no longer blocks a share: the offer goes out,
  // and the accept step offers a main chooser.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    targetRoleIds: [FG_ROLE_ID],
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.sent.length, 1);
    const offer = offerAsSent(harness.sent[0]);
    assert.equal(offer.content, `<@${OTHER_ID}>`);
    assert.equal(
      offerEmbedDescription(offer),
      `<@&${FG_ROLE_ID}>\nWould you like to accept Owner's FG role?`,
    );
    assert.equal(harness.collectors.length, 1);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: bot role below the FG role gets the specific error", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    botAboveRole: false,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.match(sentText(harness.sent), /can't manage that FG role/i);
  } finally {
    harness.restoreConsole();
  }
});

test("repro: bot without Manage Roles gets the specific error", async () => {
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    botCanManageRoles: false,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.match(sentText(harness.sent), /can't manage that FG role/i);
  } finally {
    harness.restoreConsole();
  }
});

test("regression: offer send fails → retried once, then specific reply naming the step, no generic message, step logged", async () => {
  // This is the failure the user hit twice (2026-11-23 08:58 and 10:27)
  // and again at 10:44 after the first fix: the offer's channel.send
  // is the one Discord API call in the share path with no specific
  // reply of its own, so it used to surface as the generic "couldn't
  // complete that command" reply — and the prefix catch swallowed the
  // error without logging it. Now the step is named in the reply and
  // in the Railway logs, and the send is retried once for retryable
  // errors (a plain Error has no HTTP status, so it is retried).
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    failOfferSend: true,
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assert.equal(
      /couldn't complete that command/i.test(sentText(harness.sent)),
      false,
      `generic error reply was sent; sent: ${sentText(harness.sent)}`,
    );
    assert.match(
      sentText(harness.sent),
      /Couldn't send the FG role offer\. Check the bot can send messages in this channel and try again\./,
    );
    // The offer was attempted twice (first try + the one retry) and
    // never went out. Two messages were sent: the interim "Checking…"
    // message from the defer, deleted again when the error follow-up
    // replaced it, and the specific error reply itself — with no
    // buttons on it. The error is the only message left visible.
    assert.equal(harness.offerAttempts, 2);
    assert.equal(harness.sent.length, 2);
    assert.equal(harness.sent[0].deleted, true);
    const visible = harness.sent.filter((m) => !m.deleted);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].components, undefined);
    assert.match(
      harness.loggedErrors.join("\n"),
      /\[wild\] fg share: could not send the offer:/,
    );
    assert.match(harness.loggedErrors.join("\n"), /DiscordAPIError\[50013\]/);
  } finally {
    harness.restoreConsole();
  }
});

test("regression: offer send fails once with a retryable error → retried and the offer goes out", async () => {
  // The live failure was intermittent (worked once, failed three
  // times) with a valid payload and full permissions, so the send is
  // retried once for retryable errors — a 502 that clears on the
  // second attempt must produce a working offer, not an error reply.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    failOfferSendAttempts: 1,
    offerSendError: () =>
      new HTTPError(
        502,
        "Bad Gateway",
        "POST",
        "https://discord.com/api/v10/channels/1/messages",
        {},
      ),
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assertNoGenericError(harness);
    assert.equal(harness.offerAttempts, 2);
    assert.equal(harness.sent.length, 1);
    const offer = offerAsSent(harness.sent[0]);
    assert.equal(offer.content, `<@${OTHER_ID}>`);
    assert.equal(
      offerEmbedDescription(offer),
      `<@&${FG_ROLE_ID}>\nWould you like to accept Owner's FG role?`,
    );
    assert.deepEqual(offerButtons(offer), [
      { customId: "fg-share:approve", label: "Approve", style: ButtonStyle.Success },
      { customId: "fg-share:decline", label: "Decline", style: ButtonStyle.Danger },
    ]);
    assert.equal(harness.collectors.length, 1);
  } finally {
    harness.restoreConsole();
  }
});

test("regression: offer send fails with a 4xx Discord error → never retried", async () => {
  // A 4xx is deterministic (bad payload, missing permission, unknown
  // interaction) — retrying it is pointless, so the handler must fail
  // at once, name the step, and log the Discord error code and status.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    failOfferSendAttempts: 99,
    offerSendError: () =>
      new DiscordAPIError(
        { message: "Invalid Form Body", code: 50035 },
        50035,
        400,
        "POST",
        "https://discord.com/api/v10/channels/1/messages",
        {},
      ),
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assert.equal(
      /couldn't complete that command/i.test(sentText(harness.sent)),
      false,
      `generic error reply was sent; sent: ${sentText(harness.sent)}`,
    );
    assert.match(
      sentText(harness.sent),
      /Couldn't send the FG role offer\. Check the bot can send messages in this channel and try again\./,
    );
    assert.equal(harness.offerAttempts, 1);
    // The interim "Checking…" message was deleted when the error
    // follow-up replaced it; the error reply is the only message
    // left visible.
    assert.equal(harness.sent.length, 2);
    assert.equal(harness.sent[0].deleted, true);
    assert.equal(harness.sent.filter((m) => !m.deleted).length, 1);
    assert.match(harness.loggedErrors.join("\n"), /code=50035/);
    assert.match(harness.loggedErrors.join("\n"), /status=400/);
  } finally {
    harness.restoreConsole();
  }
});

test("regression: offer send fails twice with a retryable error → specific reply after the one retry", async () => {
  // Only one retry is made: a second consecutive failure gives the
  // specific reply (not a generic error) and the step is logged.
  const { store } = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgAccess() },
    }),
  );
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    failOfferSendAttempts: 99,
    offerSendError: () => new Error("fetch failed"),
    settings: makeSettings(),
  });
  try {
    assert.equal(await handlePrefixMessage(harness.message as never, store), true);
    assert.equal(
      /couldn't complete that command/i.test(sentText(harness.sent)),
      false,
      `generic error reply was sent; sent: ${sentText(harness.sent)}`,
    );
    assert.match(
      sentText(harness.sent),
      /Couldn't send the FG role offer\. Check the bot can send messages in this channel and try again\./,
    );
    assert.equal(harness.offerAttempts, 2);
    // The interim "Checking…" message was deleted when the error
    // follow-up replaced it; the error reply is the only message
    // left visible.
    assert.equal(harness.sent.length, 2);
    assert.equal(harness.sent[0].deleted, true);
    assert.equal(harness.sent.filter((m) => !m.deleted).length, 1);
    assert.match(
      harness.loggedErrors.join("\n"),
      /\[wild\] fg share: could not send the offer:/,
    );
    assert.match(harness.loggedErrors.join("\n"), /fetch failed/);
  } finally {
    harness.restoreConsole();
  }
});

test("regression: the prefix catch logs the underlying error instead of swallowing it", async () => {
  // A throw anywhere in a prefix handler used to vanish: the catch sent
  // the generic reply and logged nothing, so the ,fg share failures
  // stayed undiagnosed. Now the error and its stack reach the logs.
  const throwingStore = {
    get: (): GuildSettings => {
      throw new Error("settings boom");
    },
    set: async () => {},
  } as unknown as ConfigStore;
  const harness = createHarness({
    content: `,fg share <@${OTHER_ID}>`,
    authorId: OWNER_ID,
    settings: makeSettings(),
  });
  try {
    assert.equal(
      await handlePrefixMessage(harness.message as never, throwingStore),
      true,
    );
    // Last-resort path: the step is unknown, so the generic reply is
    // correct here — but the cause must be in the logs.
    assert.match(sentText(harness.sent), /couldn't complete that command/i);
    assert.match(
      harness.loggedErrors.join("\n"),
      /\[wild\] prefix command failed:/,
    );
    assert.match(harness.loggedErrors.join("\n"), /settings boom/);
  } finally {
    harness.restoreConsole();
  }
});
