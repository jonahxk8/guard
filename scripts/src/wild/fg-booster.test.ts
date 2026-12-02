import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { ActivityStore, rangeDates } from "./activity.js";
import {
  handleBoardEmotesSubmit,
  handleFgCommand,
  parseFgColor,
} from "./fg-booster.js";
import { ADMIN_ROLE_IDS } from "./authorization.js";
import { handleGlobalButtonInteraction } from "./button-router.js";

const GUILD_ID = "111111111111111111";
const OWNER_ID = "999999999999999999";
const MEMBER_ID = "222222222222222222";
const OTHER_ID = "333333333333333333";
const BASE_ROLE_ID = "444444444444444444";
const FG_ROLE_ID = "555555555555555555";
const AWARD_ROLE_ID = "666666666666666666";
const EXISTING_ROLE_ID = "777777777777777777";

interface Reply {
  content?: string;
  embeds?: EmbedBuilder[];
  ephemeral?: boolean;
  components?: Array<{ toJSON: () => unknown }>;
  allowedMentions?: { parse?: string[]; users?: string[]; roles?: string[] };
}

/** A fake button press, recording what the handler replies/updates with. */
function makeButton(customId: string, userId: string) {
  const button = {
    customId,
    user: { id: userId },
    replied: false,
    deferred: false,
    replies: [] as Reply[],
    updates: [] as Reply[],
    // The share-accept main chooser is sent as a follow-up from the
    // approve button, with its own collector — same fake-collector
    // pattern as createInteraction above.
    followUps: [] as Reply[],
    followUpEdits: [] as Reply[],
    followUpCollectorHandlers: {} as Record<
      string,
      Array<(...args: unknown[]) => unknown>
    >,
    followUpCollector: {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        ((button.followUpCollectorHandlers[event] ??= []).push(fn));
      },
      stop: (_reason?: string) => {},
      fireCollect: async (choice: unknown) => {
        for (const fn of button.followUpCollectorHandlers.collect ?? [])
          await fn(choice);
      },
      fireEnd: async (reason: string) => {
        for (const fn of button.followUpCollectorHandlers.end ?? [])
          await fn(undefined, reason);
      },
    },
    reply: async (options: Reply) => {
      button.replied = true;
      button.replies.push(options);
    },
    update: async (options: Reply) => {
      button.replied = true;
      button.updates.push(options);
    },
    deferUpdate: async () => {
      button.deferred = true;
    },
    followUp: async (options: Reply) => {
      button.followUps.push(options);
      return {
        edits: [] as Reply[],
        edit: async (editOptions: Reply) => {
          button.followUpEdits.push(editOptions);
        },
        createMessageComponentCollector: () => button.followUpCollector,
      };
    },
  };
  return button;
}

/** Text of a button update: embed description/title, or the plain content. */
function buttonTextOf(button: ReturnType<typeof makeButton>): string {
  const update = button.updates[0];
  const embed = update?.embeds?.[0]?.toJSON() as
    | { description?: string; title?: string }
    | undefined;
  return embed?.description ?? embed?.title ?? (update?.content as string) ?? "";
}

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

function createStore(
  initialSettings: GuildSettings = makeSettings(),
) {
  let settings = initialSettings;
  let saveCount = 0;
  const store = {
    get: () => JSON.parse(JSON.stringify(settings)) as GuildSettings,
    set: async (guildId: string, nextSettings: GuildSettings) => {
      assert.equal(guildId, GUILD_ID);
      settings = JSON.parse(JSON.stringify(nextSettings)) as GuildSettings;
      saveCount += 1;
    },
  } as unknown as ConfigStore;

  return { store, getSettings: () => settings, getSaveCount: () => saveCount };
}

interface MockRole {
  id: string;
  name: string;
  position: number;
  managed: boolean;
  permissions: { has: (permission: bigint) => boolean };
  color?: string;
  icon?: string | null;
  unicodeEmoji?: string | null;
  deleted: boolean;
  /** Make setColors reject gradient/holographic colors, like Discord does without the Enhanced Role Styles perk. */
  rejectEnhancedStyles?: boolean;
  edits: Array<Record<string, unknown>>;
  /** Every setColors call, including ones Discord rejected. */
  setColorsAttempts: Array<Record<string, unknown>>;
  setName: (name: string) => Promise<MockRole>;
  setIcon: (icon: string) => Promise<MockRole>;
  setUnicodeEmoji: (emoji: string) => Promise<MockRole>;
  setColors: (colors: Record<string, unknown>) => Promise<MockRole>;
  delete: () => Promise<void>;
}

function makeRole(
  id: string,
  name = "Role",
  position = 5,
  options: { rejectEnhancedStyles?: boolean } = {},
): MockRole {
  const role = {
    id,
    name,
    position,
    managed: false,
    permissions: { has: () => false },
    deleted: false,
    rejectEnhancedStyles: options.rejectEnhancedStyles ?? false,
    edits: [] as Array<Record<string, unknown>>,
    setColorsAttempts: [] as Array<Record<string, unknown>>,
    setName: async (newName: string) => {
      role.name = newName;
      return role;
    },
    setIcon: async (icon: string) => {
      role.icon = icon;
      return role;
    },
    setUnicodeEmoji: async (emoji: string) => {
      role.unicodeEmoji = emoji;
      return role;
    },
    setColors: async (colors: Record<string, unknown>) => {
      role.setColorsAttempts.push({ colors });
      if (
        role.rejectEnhancedStyles &&
        (colors.secondaryColor || colors.tertiaryColor)
      ) {
        throw new Error("Enhanced Role Styles not unlocked");
      }
      role.edits.push({ colors });
      role.color = (colors.primaryColor as string | undefined) ?? role.color;
      return role;
    },
    delete: async () => {
      role.deleted = true;
    },
  } as MockRole;
  return role;
}

/** Text of a small reply: now always an embed description, never plain content. */
function replyTextOf(reply: Reply): string {
  const embed = reply.embeds?.[0]?.toJSON() as { description?: string } | undefined;
  return embed?.description ?? reply.content ?? "";
}

/** The share offer embed's description (role mention + question). */
function offerEmbedDescription(reply: Reply): string | undefined {
  const embed = reply.embeds?.[0]?.toJSON() as { description?: string } | undefined;
  return embed?.description;
}

function createGuild(options: {
  roles?: MockRole[];
  memberRoleIds?: Record<string, string[]>;
  adminMemberIds?: string[];
  missingMemberIds?: string[];
  premiumTier?: number;
  botAboveBase?: boolean;
  /** Make roles.create reject gradient/holographic colors, like Discord does without the Enhanced Role Styles perk. */
  rejectEnhancedStyles?: boolean;
  /** Make roles.add reject for these members, like Discord does when the bot's role is too low. */
  failRoleAddMemberIds?: string[];
  /** Make roles.remove reject for these members, like Discord does when the bot's role is too low. */
  failRoleRemoveMemberIds?: string[];
  /** Make member.send reject for these members, like closed DMs. */
  failSendMemberIds?: string[];
  /** Make guild.members.fetch throw this error for a member, like a Discord API failure. */
  fetchMemberErrors?: Record<string, unknown>;
  /**
   * Override a member's server display name (nickname) in tests, so a
   * test can tell displayName apart from username — by default they
   * are the same ("Alex" / "Sam" / "Owner").
   */
  memberDisplayNames?: Record<string, string>;
  /** Channels the guild has, for the boards' top-channel lines. Extra fields (send/messages) are kept, so board tests can pass a postable channel stub. */
  channels?: Array<{
    id: string;
    name: string;
    send?: unknown;
    messages?: unknown;
    isTextBased?: () => boolean;
  }>;
  /**
   * A member's account creation / server join dates (Statbot's
   * Created On / Joined On). Defaults: created 2020-10-07, joined
   * 2026-11-19. Pass null for either to model unavailable data —
   * the board omits that line instead of showing a wrong date.
   */
  memberDates?: Record<
    string,
    { createdAt?: Date | null; joinedAt?: Date | null }
  >;
}) {
  const rolesCache = new Map<string, MockRole>(
    (options.roles ?? []).map((role) => [role.id, role]),
  );
  const createdRoles: Array<Record<string, unknown>> = [];
  const createdRoleObjects: MockRole[] = [];
  /** Every roles.add call, per member, so tests can see who got a role. */
  const addedByMember = new Map<string, string[]>();
  let nextRoleId = 1000;
  const botMember = {
    permissions: { has: () => true },
    roles: {
      highest: {
        comparePositionTo: (role: MockRole) =>
          options.botAboveBase === false ? -1 : 1,
      },
    },
  };
  const members = new Map<string, Record<string, unknown>>();
  const getMember = (memberId: string) => {
    if (options.fetchMemberErrors?.[memberId] !== undefined) {
      throw options.fetchMemberErrors[memberId];
    }
    if ((options.missingMemberIds ?? []).includes(memberId)) return null;
    if (!addedByMember.has(memberId)) addedByMember.set(memberId, []);
    if (!members.has(memberId)) {
      const held = new Set(options.memberRoleIds?.[memberId] ?? []);
      const isAdmin = (options.adminMemberIds ?? []).includes(memberId);
      const sentDMs: Reply[] = [];
      const dates = options.memberDates?.[memberId];
      members.set(memberId, {
        id: memberId,
        permissions: {
          has: (permission: bigint) =>
            isAdmin && permission === PermissionFlagsBits.Administrator,
        },
        displayName:
          options.memberDisplayNames?.[memberId] ??
          (memberId === MEMBER_ID
            ? "Alex"
            : memberId === OTHER_ID
              ? "Sam"
              : "Owner"),
        displayAvatarURL: () =>
          `https://cdn.discordapp.com/avatars/${memberId}/avatar.png`,
        user: {
          id: memberId,
          username:
            memberId === MEMBER_ID
              ? "Alex"
              : memberId === OTHER_ID
                ? "Sam"
                : "Owner",
          createdAt:
            dates?.createdAt === undefined
              ? new Date(Date.UTC(2020, 9, 7))
              : dates.createdAt,
        },
        joinedAt:
          dates?.joinedAt === undefined
            ? new Date(Date.UTC(2026, 10, 19))
            : dates.joinedAt,
        sentDMs,
        send: async (dm: Reply) => {
          if ((options.failSendMemberIds ?? []).includes(memberId)) {
            throw new Error("Cannot send messages to this user");
          }
          sentDMs.push(dm);
        },
        roles: {
          cache: {
            has: (roleId: string) => held.has(roleId),
            some: (predicate: (role: { id: string }) => boolean) =>
              [...held].some((roleId) => predicate({ id: roleId })),
          },
          add: async (role: MockRole) => {
            if ((options.failRoleAddMemberIds ?? []).includes(memberId)) {
              throw new Error("Missing Permissions");
            }
            held.add(role.id);
            addedByMember.get(memberId)!.push(role.id);
          },
          remove: async (role: MockRole) => {
            if ((options.failRoleRemoveMemberIds ?? []).includes(memberId)) {
              throw new Error("Missing Permissions");
            }
            held.delete(role.id);
          },
        },
      });
    }
    return members.get(memberId)!;
  };
  const guild = {
    id: GUILD_ID,
    ownerId: OWNER_ID,
    premiumTier: options.premiumTier ?? 0,
    members: {
      me: botMember,
      // No argument fetches every member (used by /fg members); a
      // string or { user } fetches one member.
      fetch: async (arg?: string | { user?: string }) => {
        if (arg === undefined) return new Map(members);
        return getMember(typeof arg === "string" ? arg : (arg.user ?? ""));
      },
      // REST list (used by /fg members via listAllGuildMembers):
      // returns the server's real roster — every id the test gave
      // roles to, plus the standard ids — NOT just the members
      // already fetched into the cache above. Paginated by
      // `after`/`limit`, like Discord's list endpoint, in numeric
      // id order.
      list: async (opts: { after?: string; limit?: number } = {}) => {
        const limit = opts.limit ?? 1000;
        const allIds = [
          ...new Set([
            ...Object.keys(options.memberRoleIds ?? {}),
            MEMBER_ID,
            OTHER_ID,
            OWNER_ID,
          ]),
        ]
          .filter((id) => !(options.missingMemberIds ?? []).includes(id))
          .sort((a, b) =>
            BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
          );
        const start =
          opts.after === undefined
            ? 0
            : allIds.findIndex((id) => BigInt(id) > BigInt(opts.after!));
        const pageIds =
          start === -1 ? [] : allIds.slice(start, start + limit);
        return new Map(pageIds.map((id) => [id, getMember(id)]));
      },
      fetchMe: async () => botMember,
    },
    channels: {
      cache: new Map(
        (options.channels ?? []).map((channel) => [
          channel.id,
          { ...channel },
        ]),
      ),
    },
    roles: {
      cache: rolesCache,
      create: async (createOptions: Record<string, unknown>) => {
        const colors = createOptions.colors as
          | { primaryColor?: string; secondaryColor?: string; tertiaryColor?: string }
          | undefined;
        createdRoles.push(createOptions);
        if (
          options.rejectEnhancedStyles &&
          (colors?.secondaryColor || colors?.tertiaryColor)
        ) {
          throw new Error("Enhanced Role Styles not unlocked");
        }
        const role = makeRole(
          String(100000000000000000 + nextRoleId++),
          createOptions.name as string,
          typeof createOptions.position === "number"
            ? (createOptions.position as number)
            : 5,
          { rejectEnhancedStyles: options.rejectEnhancedStyles },
        );
        role.color = colors?.primaryColor ?? (createOptions.color as string);
        rolesCache.set(role.id, role);
        createdRoleObjects.push(role);
        return role;
      },
    },
  };
  return { guild, createdRoles, createdRoleObjects, addedByMember, getMember };
}

function createInteraction(options: {
  group?: string | null;
  action: string;
  userId?: string;
  canManageServer?: boolean;
  isAdmin?: boolean;
  roleId?: string;
  memberId?: string;
  strings?: Record<string, string>;
  /** Channel options, by name — e.g. { channel: "#leaderboards" id }. */
  channels?: Record<string, string>;
  /** Channel the interaction happened in (board setup's fallback). */
  channelId?: string;
  /**
   * Real PermissionsBitField to use as memberPermissions, instead of
   * the literal-bit mock. Use a real expanded bitfield
   * (PermissionsBitField.All) to model what Discord actually sends in
   * the interaction payload for a Discord Administrator.
   */
  memberPermissionsOverride?: PermissionsBitField;
}) {
  const replies: Reply[] = [];
  // Silent-ignore bookkeeping: the defer+delete calls the ignore path
  // makes on a real slash interaction (no error reply).
  const defers: Array<{ ephemeral?: boolean }> = [];
  const deletes: number[] = [];
  // Modals the handler showed (only /fg board emotes opens one).
  const shownModals: Array<{ toJSON: () => unknown }> = [];
  // /fg share defers first on slash, then sends the offer by editing
  // the deferred reply; errors after the defer go out as ephemeral
  // follow-ups instead of replies.
  const editReplies: Reply[] = [];
  const followUps: Reply[] = [];
  const offerEdits: Reply[] = [];
  const collectorHandlers: Record<string, Array<(...args: unknown[]) => unknown>> = {};
  const collector = {
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      (collectorHandlers[event] ??= []).push(fn);
    },
    stop: (_reason?: string) => {},
    fireCollect: async (button: unknown) => {
      for (const fn of collectorHandlers.collect ?? []) await fn(button);
    },
    fireEnd: async (reason: string) => {
      for (const fn of collectorHandlers.end ?? []) await fn(undefined, reason);
    },
  };
  const interaction = {
    commandName: "fg",
    guildId: GUILD_ID,
    channelId: options.channelId ?? null,
    user: { id: options.userId ?? MEMBER_ID, username: "Alex" },
    memberPermissions:
      options.memberPermissionsOverride ?? {
        has: (permission: bigint) =>
          (permission === PermissionFlagsBits.Administrator &&
            (options.isAdmin ?? false)) ||
          (permission === PermissionFlagsBits.ManageGuild &&
            (options.canManageServer ?? true)),
      },
    options: {
      getSubcommandGroup: () => options.group ?? null,
      getSubcommand: () => options.action,
      getRole: (_name: string, _required?: boolean) =>
        options.roleId ? { id: options.roleId } : null,
      getUser: (_name: string, _required?: boolean) =>
        options.memberId ? { id: options.memberId } : null,
      getChannel: (name: string, _required?: boolean) => {
        const id = options.channels?.[name];
        return id ? { id } : null;
      },
      getString: (name: string, _required?: boolean) =>
        options.strings?.[name] ?? null,
    },
    reply: async (reply: Reply) => {
      replies.push(reply);
    },
    deferReply: async (deferOptions: { ephemeral?: boolean }) => {
      defers.push(deferOptions);
      // Model the real interaction: after a defer, .deferred is true,
      // and saveSettings answers by editing the deferred reply.
      (interaction as unknown as { deferred: boolean }).deferred = true;
    },
    editReply: async (reply: Reply) => {
      editReplies.push(reply);
    },
    followUp: async (reply: Reply) => {
      followUps.push(reply);
    },
    deleteReply: async () => {
      deletes.push(1);
    },
    showModal: async (modal: { toJSON: () => unknown }) => {
      shownModals.push(modal);
    },
    // Share offers and the remove confirmation call fetchReply() to
    // start a button collector. The fake collector records its handlers
    // so tests can fire button presses and timeouts at will.
    fetchReply: async () => ({
      edits: [] as Reply[],
      edit: async (options: Reply) => {
        offerEdits.push(options);
      },
      createMessageComponentCollector: () => collector,
    }),
  } as unknown as ChatInputCommandInteraction;
  return { interaction, replies, collector, offerEdits, defers, deletes, editReplies, followUps, shownModals };
}

function withGuild(
  guild: Record<string, unknown>,
  interaction: ChatInputCommandInteraction,
) {
  (interaction as unknown as { guild: unknown }).guild = guild;
  return interaction;
}

/** Small CRC32 for building test PNGs. */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, "ascii");
  let c = 0xffffffff;
  for (const byte of Buffer.concat([typeBuffer, data])) {
    c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  }
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/** A 1x1 RGB PNG of one solid color, for avatar-color tests. */
function solidPng(r: number, g: number, b: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = Buffer.from([0, r, g, b]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * Stub global fetch so avatar reads return the given PNG (or throw),
 * restoring the real fetch afterwards. Returns a cleanup function.
 */
function stubAvatarFetch(png: Buffer | null): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    if (!png) throw new Error("network down");
    return {
      ok: true,
      arrayBuffer: async () =>
        png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
    };
  }) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test("parseFgColor accepts hex and rejects names", () => {
  assert.equal(parseFgColor("#ff0000"), "#ff0000");
  assert.equal(parseFgColor("ff0000"), "#ff0000");
  assert.equal(parseFgColor("#f00"), "#ff0000");
  assert.equal(parseFgColor("blue"), null);
  assert.equal(parseFgColor("light blue"), null);
  assert.equal(parseFgColor("not-a-color"), null);
  assert.equal(parseFgColor("#gggggg"), null);
});

function fgOwnedSettings(): GuildSettings {
  return makeSettings({
    allowedUserIds: [MEMBER_ID],
    fgBaseRoleId: BASE_ROLE_ID,
    fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    fgRoles: {
      [FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
    },
  });
}

test("/fg color recolors your own FG role", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "#ff0000" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, { primaryColor: "#ff0000" });
  assert.equal(replies[0].ephemeral, true);
  assert.match(replyTextOf(replies[0]), /Your FG role is now #ff0000/i);
  assert.doesNotMatch(replyTextOf(replies[0]), /\[object Object\]/);
});

test("/fg color without an FG role tells you to make one with /fg create", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
    }),
  );
  const { guild, createdRoles } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "#ff0000" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(createdRoles.length, 0);
  assert.match(replyTextOf(replies[0]), /make one with \/fg create first/i);
});

test("/fg color works for an FG owner who is not whitelisted", async () => {
  // Recoloring your own role is not gated on being whitelisted: like
  // Bleed, the owner customises their own role.
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "#00ff00" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 1);
  assert.match(replyTextOf(replies[0]), /Your FG role is now #00ff00/i);
});

test("/fg color with two hexes recolors as a real gradient", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "#ff0000", second_color: "#0000ff" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, {
    primaryColor: "#ff0000",
    secondaryColor: "#0000ff",
  });
  assert.match(
    replyTextOf(replies[0]),
    /gradient from #ff0000 to #0000ff/i,
  );
  assert.doesNotMatch(replyTextOf(replies[0]), /only show one color/i);
});

test("/fg color accepts two hexes in the one color option", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction } = createInteraction({
    action: "color",
    strings: { color: "#ff0000, #0000ff" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, {
    primaryColor: "#ff0000",
    secondaryColor: "#0000ff",
  });
});

test("/fg color holographic recolors with Discord's preset", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "holographic" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, {
    primaryColor: "#a9c9ff",
    secondaryColor: "#ffbbec",
    tertiaryColor: "#ffc3a0",
  });
  assert.match(replyTextOf(replies[0]), /now holographic/i);
});

test("/fg color random recolors with a valid hex color", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction } = createInteraction({
    action: "color",
    strings: { color: "random" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 1);
  assert.match(
    (fgRole.edits[0].colors as { primaryColor: string }).primaryColor,
    /^#[0-9a-f]{6}$/,
  );
});

test("/fg color dominant recolors with the avatar's dominant color", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies, editReplies, defers } = createInteraction({
    action: "color",
    strings: { color: "dominant" },
  });
  const restoreFetch = stubAvatarFetch(solidPng(0, 128, 255));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, { primaryColor: "#0080ff" });
  // The dominant-color path defers first (the avatar fetch is slow),
  // so the reply arrives as an edit of the deferred reply.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.deepEqual(replies, []);
  assert.match(replyTextOf(editReplies[0]), /matches your profile picture/i);
});

test("/fg color dominant falls back to the default color when the avatar can't be read", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies, editReplies, defers } = createInteraction({
    action: "color",
    strings: { color: "dominant" },
  });
  const restoreFetch = stubAvatarFetch(null);
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, { primaryColor: "#5865f2" });
  // The dominant-color path defers first (the avatar fetch is slow),
  // so the reply arrives as an edit of the deferred reply.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.deepEqual(replies, []);
  assert.match(replyTextOf(editReplies[0]), /couldn't read your profile picture/i);
});

test("/fg color rejects three colors", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "#ff0000 #0000ff", second_color: "#00ff00" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 0);
  assert.match(replyTextOf(replies[0]), /Too many colors/i);
});

test("/fg color rejects a color name", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9);
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "blue" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.edits.length, 0);
  assert.match(replyTextOf(replies[0]), /isn't a hex color/i);
});

test("/fg color falls back to solid when the server lacks Enhanced Role Styles", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9, {
    rejectEnhancedStyles: true,
  });
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "#ff0000", second_color: "#0000ff" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // First attempt (gradient) rejected, second attempt (solid) kept.
  assert.equal(fgRole.setColorsAttempts.length, 2);
  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, { primaryColor: "#ff0000" });
  assert.match(replyTextOf(replies[0]), /Gradients need the Enhanced Role Styles perk/i);
  assert.match(replyTextOf(replies[0]), /solid #ff0000 for now/i);
});

test("/fg color holographic falls back to solid without Enhanced Role Styles", async () => {
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "Old FG", 9, {
    rejectEnhancedStyles: true,
  });
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), fgRole],
  });
  const { interaction, replies } = createInteraction({
    action: "color",
    strings: { color: "holo" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.setColorsAttempts.length, 2);
  assert.equal(fgRole.edits.length, 1);
  assert.deepEqual(fgRole.edits[0].colors, { primaryColor: "#a9c9ff" });
  assert.match(replyTextOf(replies[0]), /Holographic needs the Enhanced Role Styles perk/i);
  assert.match(replyTextOf(replies[0]), /solid #a9c9ff for now/i);
});

test("/fg create creates an FG role for a named member (whitelisted caller)", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleSharers: {},
    }),
  );
  const { guild, createdRoles, addedByMember, getMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(AWARD_ROLE_ID, "Award", 3),
    ],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
  });
  const { interaction, replies, editReplies, defers } = createInteraction({
    action: "create",
    memberId: OTHER_ID,
    strings: { name: "Sam FG" },
  });

  // Sam's avatar is solid red, so the role takes that color.
  const restoreFetch = stubAvatarFetch(solidPng(255, 0, 0));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  assert.deepEqual(createdRoles[0].permissions, []);
  assert.equal(createdRoles[0].position, 9);
  assert.deepEqual(createdRoles[0].colors, { primaryColor: "#ff0000" });
  const settings = config.getSettings();
  const createdRoleId = Object.keys(settings.fgRoleOwners)[0];
  assert.equal(settings.fgRoleOwners[createdRoleId], OTHER_ID);
  assert.ok(settings.protectedRoleIds.includes(createdRoleId));
  assert.match(replyTextOf(editReplies[0]), /Created FG role Sam FG for Sam/i);
  assert.doesNotMatch(replyTextOf(editReplies[0]), /\[object Object\]/);
  // The create path defers first (the avatar fetch is slow), so the
  // reply arrives as an edit of the deferred reply.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.deepEqual(replies, []);
  // The new role is actually given to Sam, not just created.
  assert.deepEqual(addedByMember.get(OTHER_ID), [createdRoleId]);
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(createdRoleId),
    true,
  );
  // No award role is granted on creation anymore.
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(AWARD_ROLE_ID),
    false,
  );
});

test("/fg create for yourself works when whitelisted", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, createdRoles, addedByMember, getMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, editReplies } = createInteraction({
    action: "create",
    strings: { name: "My FG" },
  });

  const restoreFetch = stubAvatarFetch(solidPng(0, 255, 0));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  assert.deepEqual(createdRoles[0].colors, { primaryColor: "#00ff00" });
  const createdRoleId = Object.keys(config.getSettings().fgRoleOwners)[0];
  assert.equal(config.getSettings().fgRoleOwners[createdRoleId], MEMBER_ID);
  // The new role is actually given to the caller.
  assert.deepEqual(addedByMember.get(MEMBER_ID), [createdRoleId]);
  assert.equal(
    (getMember(MEMBER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(createdRoleId),
    true,
  );
  assert.match(replyTextOf(editReplies[0]), /My FG is your FG role now/i);
  assert.match(replyTextOf(editReplies[0]), /matches their profile picture/i);
});

test("/fg create by the server owner works without being whitelisted", async () => {
  const config = createStore(makeSettings({ fgBaseRoleId: BASE_ROLE_ID }));
  const { guild, createdRoles } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, editReplies } = createInteraction({
    action: "create",
    userId: OWNER_ID,
    strings: { name: "Owner FG" },
  });

  const restoreFetch = stubAvatarFetch(solidPng(0, 0, 255));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  assert.deepEqual(createdRoles[0].colors, { primaryColor: "#0000ff" });
  const createdRoleId = Object.keys(config.getSettings().fgRoleOwners)[0];
  assert.equal(config.getSettings().fgRoleOwners[createdRoleId], OWNER_ID);
  assert.match(replyTextOf(editReplies[0]), /Owner FG is your FG role now/i);
});

test("/fg create by a member with a whitelisted role works", async () => {
  const WHITELIST_ROLE_ID = "777777777777777777";
  const config = createStore(
    makeSettings({
      allowedRoleIds: [WHITELIST_ROLE_ID],
      fgBaseRoleId: BASE_ROLE_ID,
    }),
  );
  const { guild, createdRoles } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
    memberRoleIds: { [MEMBER_ID]: [WHITELIST_ROLE_ID] },
  });
  const { interaction } = createInteraction({
    action: "create",
    strings: { name: "Role FG" },
  });

  const restoreFetch = stubAvatarFetch(solidPng(255, 255, 0));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  assert.deepEqual(createdRoles[0].colors, { primaryColor: "#ffff00" });
});

test("/fg create uses the default color when the avatar can't be read", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, createdRoles } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, editReplies } = createInteraction({
    action: "create",
    strings: { name: "My FG" },
  });

  const restoreFetch = stubAvatarFetch(null);
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  assert.deepEqual(createdRoles[0].colors, { primaryColor: "#5865f2" });
  assert.match(replyTextOf(editReplies[0]), /couldn't read their profile picture/i);
  assert.match(replyTextOf(editReplies[0]), /My FG is your FG role now/i);
});

test("/fg create by a non-whitelisted member is silently ignored", async () => {
  // An authorisation failure sends NO reply at all — not even an
  // ephemeral error. Slash interactions are deferred ephemerally and
  // the deferred reply deleted, so the user briefly sees "thinking"
  // and then nothing.
  const config = createStore(makeSettings({ fgBaseRoleId: BASE_ROLE_ID }));
  const { guild, createdRoles } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, replies, defers, deletes } = createInteraction({
    action: "create",
    strings: { name: "Nope" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(createdRoles.length, 0);
  assert.deepEqual(replies, []);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.equal(deletes.length, 1);
});

test("/fg create rejects a second FG role for the same target", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, createdRoles } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "Old FG", 9),
    ],
    // The target owns the role and actually holds it in the guild.
    memberRoleIds: { [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies, defers } = createInteraction({
    action: "create",
    memberId: OTHER_ID,
    strings: { name: "Second FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(createdRoles.length, 0);
  // A functional error still replies — only authorisation failures
  // are silently ignored.
  assert.deepEqual(defers, []);
  assert.match(replyTextOf(replies[0]), /already own an FG role/i);
});

test("/fg create errors when no base role is set", async () => {
  const config = createStore(makeSettings({ allowedUserIds: [MEMBER_ID] }));
  const { guild, createdRoles } = createGuild({ roles: [] });
  const { interaction, replies } = createInteraction({
    action: "create",
    strings: { name: "No Base" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(createdRoles.length, 0);
  assert.match(replyTextOf(replies[0]), /Set an FG base role first/i);
});

test("/fg create deletes the role and says so when giving it to the target fails", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleSharers: {},
    }),
  );
  const { guild, createdRoles, createdRoleObjects, addedByMember } =
    createGuild({
      roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
      memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
      failRoleAddMemberIds: [OTHER_ID],
    });
  const { interaction, replies, editReplies } = createInteraction({
    action: "create",
    memberId: OTHER_ID,
    strings: { name: "Sam FG" },
  });

  const restoreFetch = stubAvatarFetch(solidPng(255, 0, 0));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  // The role was created, then deleted again — no orphan FG role is
  // left recorded, and Sam never got it.
  assert.equal(createdRoles.length, 1);
  assert.equal(createdRoleObjects[0].deleted, true);
  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  assert.deepEqual(config.getSettings().protectedRoleIds, []);
  assert.deepEqual(addedByMember.get(OTHER_ID), []);
  // The failure reply comes after the defer, so it is an edit.
  assert.deepEqual(replies, []);
  assert.match(replyTextOf(editReplies[0]), /couldn't give the FG role to Sam/i);
  assert.match(replyTextOf(editReplies[0]), /bot's role is above the FG base role/i);
  assert.match(replyTextOf(editReplies[0]), /Manage Roles/i);
});

test("/fg add registers an existing role for a named member and gives it to them", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, addedByMember, getMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "Old Role", 8)],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const settings = config.getSettings();
  assert.equal(settings.fgRoleOwners[EXISTING_ROLE_ID], OTHER_ID);
  assert.ok(settings.protectedRoleIds.includes(EXISTING_ROLE_ID));
  assert.deepEqual(settings.fgRoles[EXISTING_ROLE_ID], {
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  assert.deepEqual(addedByMember.get(OTHER_ID), [EXISTING_ROLE_ID]);
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(EXISTING_ROLE_ID),
    true,
  );
  assert.match(replyTextOf(replies[0]), /Old Role is now Sam's FG role/i);
});

test("/fg add for yourself works when whitelisted", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, addedByMember, getMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "Old Role", 8)],
    memberRoleIds: { [MEMBER_ID]: [] },
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: MEMBER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], MEMBER_ID);
  assert.deepEqual(addedByMember.get(MEMBER_ID), [EXISTING_ROLE_ID]);
  assert.equal(
    (getMember(MEMBER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(EXISTING_ROLE_ID),
    true,
  );
  assert.match(replyTextOf(replies[0]), /Old Role is your FG role now/i);
});

test("/fg add registers a role the member already holds without adding it again", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "Old Role", 8)],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [EXISTING_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], OTHER_ID);
  assert.deepEqual(addedByMember.get(OTHER_ID), []);
  assert.match(replyTextOf(replies[0]), /Old Role is now Sam's FG role/i);
});

test("/fg add refuses a role that is already an FG role", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [EXISTING_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [EXISTING_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "Old Role", 8)],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], MEMBER_ID);
  assert.deepEqual(addedByMember.get(OTHER_ID) ?? [], []);
  assert.match(replyTextOf(replies[0]), /already an FG role/i);
});

test("/fg add refuses a target who already owns an FG role", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "Old FG", 9),
      makeRole(EXISTING_ROLE_ID, "Old Role", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], undefined);
  assert.deepEqual(addedByMember.get(OTHER_ID), []);
  assert.match(replyTextOf(replies[0]), /already own an FG role/i);
});

test("/fg add refuses the base role, @everyone, and managed roles", async () => {
  // The FG base role itself.
  const baseConfig = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const baseGuild = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const baseInteraction = createInteraction({
    action: "add",
    roleId: BASE_ROLE_ID,
    memberId: OTHER_ID,
  });
  await handleFgCommand(
    withGuild(baseGuild.guild, baseInteraction.interaction),
    baseConfig.store,
  );
  assert.equal(baseConfig.getSettings().fgRoleOwners[BASE_ROLE_ID], undefined);
  assert.match(replyTextOf(baseInteraction.replies[0]), /base role can't be an FG role/i);

  // @everyone (role id == guild id).
  const everyoneConfig = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const everyoneGuild = createGuild({
    roles: [makeRole(GUILD_ID, "@everyone", 0)],
  });
  const everyoneInteraction = createInteraction({
    action: "add",
    roleId: GUILD_ID,
    memberId: OTHER_ID,
  });
  await handleFgCommand(
    withGuild(everyoneGuild.guild, everyoneInteraction.interaction),
    everyoneConfig.store,
  );
  assert.equal(everyoneConfig.getSettings().fgRoleOwners[GUILD_ID], undefined);
  assert.match(replyTextOf(everyoneInteraction.replies[0]), /can't be an FG role/i);

  // A managed (integration/bot) role.
  const managedRole = makeRole(EXISTING_ROLE_ID, "Bot Role", 8);
  managedRole.managed = true;
  const managedConfig = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const managedGuild = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), managedRole],
  });
  const managedInteraction = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });
  await handleFgCommand(
    withGuild(managedGuild.guild, managedInteraction.interaction),
    managedConfig.store,
  );
  assert.equal(managedConfig.getSettings().fgRoleOwners[EXISTING_ROLE_ID], undefined);
  assert.match(replyTextOf(managedInteraction.replies[0]), /can't be an FG role/i);
});

test("/fg add refuses an Administrator role", async () => {
  // An Administrator role must never become an FG role: /fg share
  // would hand the whole server to whoever accepts it. Same refusal
  // as /protect.
  const adminRole = makeRole(EXISTING_ROLE_ID, "Admin Role", 8);
  adminRole.permissions = {
    has: (permission: bigint) => permission === PermissionFlagsBits.Administrator,
  };
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), adminRole],
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], undefined);
  assert.match(replyTextOf(replies[0]), /has Administrator, so it can't be an FG role/i);
});

test("/fg add refuses a role above the bot's role", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "High Role", 50)],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
    botAboveBase: false,
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], undefined);
  assert.deepEqual(addedByMember.get(OTHER_ID), []);
  assert.match(replyTextOf(replies[0]), /bot's role must be above that role/i);
});

test("/fg add does not register the role when giving it fails", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "Old Role", 8)],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
    failRoleAddMemberIds: [OTHER_ID],
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  assert.deepEqual(config.getSettings().protectedRoleIds, []);
  assert.deepEqual(addedByMember.get(OTHER_ID), []);
  assert.match(replyTextOf(replies[0]), /couldn't give .* to Sam/i);
  assert.match(replyTextOf(replies[0]), /bot's role is above it/i);
  assert.match(replyTextOf(replies[0]), /Manage Roles/i);
});

test("/fg add by a non-whitelisted member is silently ignored", async () => {
  const config = createStore(makeSettings({ fgBaseRoleId: BASE_ROLE_ID }));
  const { guild, addedByMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(EXISTING_ROLE_ID, "Old Role", 8)],
  });
  const { interaction, replies, defers, deletes } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  assert.deepEqual(addedByMember.get(OTHER_ID) ?? [], []);
  assert.deepEqual(replies, []);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.equal(deletes.length, 1);
});

test("/fg rename only works on your own FG role", async () => {
  const config = createStore(
    makeSettings({ fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID } }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "Old Name", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, replies } = createInteraction({
    action: "rename",
    strings: { name: "New Name" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.name, "New Name");
  assert.match(replyTextOf(replies[0]), /Your FG role is now called New Name/i);
  assert.doesNotMatch(replyTextOf(replies[0]), /\[object Object\]/);

  const other = createInteraction({
    action: "rename",
    userId: OTHER_ID,
    strings: { name: "Steal" },
  });
  await handleFgCommand(withGuild(guild, other.interaction), config.store);

  assert.equal(fgRole.name, "New Name");
  assert.match(replyTextOf(other.replies[0]), /don't have an FG role/i);
});

test("/fg icon sets a custom emoji icon", async () => {
  const config = createStore(
    makeSettings({ fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID } }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, replies } = createInteraction({
    action: "icon",
    strings: { url: "<:cool:123456789012345678>" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(
    fgRole.icon,
    "https://cdn.discordapp.com/emojis/123456789012345678.png",
  );
  assert.match(replyTextOf(replies[0]), /icon is set/i);
  assert.match(replyTextOf(replies[0]), /Boost Level 2/i);
});

test("/fg remove asks for confirmation and Yes deletes the role", async () => {
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, replies, collector } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // Nothing is deleted yet: the reply is the confirmation embed.
  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: MEMBER_ID });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ephemeral, true);
  const embed = replies[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
    fields?: Array<{ name?: string; value?: string }>;
  };
  assert.equal(embed.title, "Remove FG role");
  assert.match(embed.description ?? "", /Delete My FG for good/);
  assert.equal(embed.fields, undefined); // Sleek: one line, no Role field.
  const row = replies[0].components?.[0]?.toJSON() as {
    components?: Array<{ custom_id?: string; label?: string; disabled?: boolean }>;
  };
  assert.deepEqual(
    (row.components ?? []).map((button) => button.custom_id),
    ["fg-remove:yes", "fg-remove:no"],
  );
  assert.deepEqual(
    (row.components ?? []).map((button) => button.label),
    ["Yes", "No"],
  );

  // Press Yes: the role and its sharers entry go away.
  const yes = makeButton("fg-remove:yes", MEMBER_ID);
  await collector.fireCollect(yes);
  assert.equal(fgRole.deleted, true);
  assert.deepEqual(config.getSettings().protectedRoleIds, []);
  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  assert.deepEqual(config.getSettings().fgRoles, {});
  assert.deepEqual(config.getSettings().fgRoleSharers, {});
  assert.match(buttonTextOf(yes), /is gone/i);
});

test("/fg remove keeps the role when the Discord delete fails", async () => {
  // The delete failing (role order, permissions) must not unregister
  // the role and claim it is gone — the role still exists.
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  fgRole.delete = async () => {
    throw new Error("Missing Permissions");
  };
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, replies, collector } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const yes = makeButton("fg-remove:yes", MEMBER_ID);
  await collector.fireCollect(yes);
  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: MEMBER_ID });
  assert.deepEqual(Object.keys(config.getSettings().fgRoles), [FG_ROLE_ID]);
  assert.match(buttonTextOf(yes), /couldn't delete that role/i);
});

test("/fg remove No keeps the role", async () => {
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, collector } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const no = makeButton("fg-remove:no", MEMBER_ID);
  await collector.fireCollect(no);
  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: MEMBER_ID });
  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });
  assert.match(buttonTextOf(no), /was kept/i);
});

test("/fg share defers first, then sends the Greed-style offer by editing the deferred reply", async () => {
  // Slash: the interaction is answered (deferred) before the three
  // pre-send fetches, then the offer goes out as an edit of the
  // deferred reply — never as a fresh reply, which would throw
  // "already acknowledged" on real Discord.
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild, addedByMember } = createGuild({
    roles: [fgRole],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, collector, defers, replies, editReplies, followUps } =
    createInteraction({ action: "share", memberId: OTHER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // One defer with no options (public, not ephemeral), no fresh reply,
  // no follow-up.
  assert.equal(defers.length, 1);
  assert.equal(defers[0], undefined);
  assert.equal(replies.length, 0);
  assert.equal(followUps.length, 0);
  // The offer itself: the content pings the target, and the embed
  // holds the role mention (line 1) and the question naming the owner
  // on line 2, with Approve/Decline buttons.
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${OTHER_ID}>`);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Alex's FG role?`,
  );
  // The offer actually pings the target: their mention is in the
  // message content, and only that one user is allowed to ping — never
  // the role. Explicit users list ONLY: combining `parse: ["users"]`
  // with `users` is rejected by Discord as mutually exclusive (50035
  // MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE) and failed every share
  // offer send deterministically until this was fixed.
  assert.deepEqual(editReplies[0].allowedMentions, {
    users: [OTHER_ID],
  });
  assert.equal("parse" in (editReplies[0].allowedMentions ?? {}), false);
  const buttons = (editReplies[0].components ?? []).flatMap((row) =>
    (row.toJSON() as { components: Array<Record<string, unknown>> }).components,
  );
  assert.deepEqual(
    buttons.map((b) => ({ customId: b.custom_id, label: b.label, style: b.style })),
    [
      { customId: "fg-share:approve", label: "Approve", style: 3 },
      { customId: "fg-share:decline", label: "Decline", style: 4 },
    ],
  );

  // The target taps Approve: the role is added, the offer edits to accepted.
  const approve = makeButton("fg-share:approve", OTHER_ID);
  await collector.fireCollect(approve);
  assert.deepEqual(addedByMember.get(OTHER_ID), [FG_ROLE_ID]);
  assert.equal(approve.updates.length, 1);
  assert.equal(
    approve.updates[0].content,
    `<@${OTHER_ID}> accepted <@&${FG_ROLE_ID}>.`,
  );
});

test("/fg share defers before slow pre-send fetches finish", async () => {
  // The three pre-send fetches (requester, target, owner) each take
  // 150ms here; the defer must happen before any of them resolves —
  // that is what keeps the interaction inside Discord's 3-second
  // window on a slow connection.
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, defers, editReplies } = createInteraction({
    action: "share",
    memberId: OTHER_ID,
  });
  const order: string[] = [];
  const fetchImpl = guild.members.fetch as (
    arg?: string | { user?: string },
  ) => Promise<unknown>;
  (guild.members as unknown as { fetch: unknown }).fetch = (async (
    arg?: string | { user?: string },
  ) => {
    const result = await fetchImpl(arg);
    await new Promise((resolve) => setTimeout(resolve, 150));
    order.push("fetch-done");
    return result;
  }) as typeof fetchImpl;
  const deferImpl = interaction.deferReply;
  (interaction as unknown as { deferReply: unknown }).deferReply = (async (
    options?: { ephemeral?: boolean },
  ) => {
    order.push("defer");
    return deferImpl(options);
  }) as typeof deferImpl;

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(order[0], "defer");
  assert.equal(
    order.filter((step) => step === "fetch-done").length,
    3,
  );
  assert.equal(defers.length, 1);
  assert.equal(editReplies.length, 1);
});

test("/fg share swallows a failing deferUpdate on a stray button press", async () => {
  // A press with an unknown custom id is answered with deferUpdate.
  // If that defer itself fails (expired interaction), the collect
  // handler must not reject — the stray press is simply dropped.
  const config = createStore(fgOwnedSettings());
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, collector, editReplies, followUps } = createInteraction({
    action: "share",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const bogus = makeButton("fg-share:bogus", OTHER_ID);
  bogus.deferUpdate = async () => {
    throw new Error("Unknown interaction");
  };
  await collector.fireCollect(bogus);
  assert.equal(editReplies.length, 1);
  assert.equal(followUps.length, 0);
});

test("/fg share error after the defer goes out as an ephemeral follow-up", async () => {
  // The caller owns no FG role and is authorised for none: the
  // error must be an ephemeral follow-up, not a fresh reply (which
  // would throw "already acknowledged" once the interaction is
  // deferred).
  const config = createStore(
    makeSettings({ allowedUserIds: [MEMBER_ID], fgBaseRoleId: BASE_ROLE_ID }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
  });
  const { interaction, defers, replies, followUps, editReplies } =
    createInteraction({ action: "share", memberId: OTHER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 0);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].ephemeral, true);
  const error = followUps[0].embeds?.[0]?.toJSON() as { description?: string };
  assert.match(error.description ?? "", /aren't authorised to share an FG role/i);
});

test("/fg remove timeout keeps the role", async () => {
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, collector, offerEdits } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  await collector.fireEnd("time");
  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: MEMBER_ID });
  assert.equal(offerEdits.length, 1);
  const edit = offerEdits[0].embeds?.[0]?.toJSON() as { description?: string };
  assert.match(edit.description ?? "", /expired.*was kept/i);
  const row = offerEdits[0].components?.[0]?.toJSON() as {
    components?: Array<{ disabled?: boolean }>;
  };
  assert.ok((row.components ?? []).every((button) => button.disabled));
});

test("/fg remove rejects another user's button press", async () => {
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, collector } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const stranger = makeButton("fg-remove:yes", OTHER_ID);
  await collector.fireCollect(stranger);
  assert.equal(fgRole.deleted, false);
  assert.equal(stranger.replies.length, 1);
  const replyEmbed = stranger.replies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  assert.match(replyEmbed.description ?? "", /isn't for you/i);
  assert.equal(stranger.replies[0].ephemeral, true);

  // The confirmation is still open for the owner afterwards.
  const yes = makeButton("fg-remove:yes", MEMBER_ID);
  await collector.fireCollect(yes);
  assert.equal(fgRole.deleted, true);
  assert.match(buttonTextOf(yes), /is gone/i);
});

test("/fg remove swallows a failing deferUpdate on a stray button press", async () => {
  // Same guard as the share collector: a press with an unknown custom
  // id is answered with deferUpdate, and if that defer itself fails
  // the collect handler must not reject.
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({ roles: [fgRole] });
  const { interaction, collector } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const bogus = makeButton("fg-remove:bogus", MEMBER_ID);
  bogus.deferUpdate = async () => {
    throw new Error("Unknown interaction");
  };
  await collector.fireCollect(bogus);
  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: MEMBER_ID });
});

test("/fg remove without an FG role errors with no buttons", async () => {
  const config = createStore();
  const { guild } = createGuild({ roles: [] });
  const { interaction, replies } = createInteraction({ action: "remove" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(replies.length, 1);
  assert.equal(replies[0].components, undefined);
  assert.match(replyTextOf(replies[0]), /don't have an FG role to remove/i);
});

test("/fg award no longer exists", async () => {
  const config = createStore();
  const { guild } = createGuild({ roles: [] });
  const { interaction, replies } = createInteraction({
    group: "award",
    action: "view",
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /Use \/help fg to see FG commands/i);
});

test("/fg auth add works for the FG owner and does not give the role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [OTHER_ID]: [] },
  });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    false,
  );
  assert.match(replyTextOf(replies[0]), /Sam can now share My FG/i);
  assert.match(replyTextOf(replies[0]), /don't get the role/i);
});

test("/fg auth add works for whitelisted staff and rejects a random member", async () => {
  const settings = makeSettings({
    allowedUserIds: [MEMBER_ID],
    fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
    fgRoles: {
      [FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
    },
  });
  const config = createStore(settings);
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });

  const random = createInteraction({
    group: "auth",
    action: "add",
    userId: OTHER_ID,
    memberId: MEMBER_ID,
  });
  await handleFgCommand(withGuild(guild, random.interaction), config.store);
  // OTHER_ID was just authed in the first half, so they CAN share the
  // role and auto-detection succeeds — but sharing is not authing:
  // the auth gate still rejects them, silently (no reply at all).
  assert.deepEqual(random.replies, []);
  assert.deepEqual(random.defers, [{ ephemeral: true }]);
  assert.equal(random.deletes.length, 1);
  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });
});

test("/fg auth add rejects a duplicate and auth remove cannot remove the owner", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });

  const duplicate = createInteraction({
    group: "auth",
    action: "add",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, duplicate.interaction), config.store);
  assert.match(replyTextOf(duplicate.replies[0]), /already authorised to share/i);

  const removeOwner = createInteraction({
    group: "auth",
    action: "remove",
    memberId: MEMBER_ID,
  });
  await handleFgCommand(withGuild(guild, removeOwner.interaction), config.store);
  assert.match(replyTextOf(removeOwner.replies[0]), /can't remove the FG role owner/i);

  const remove = createInteraction({
    group: "auth",
    action: "remove",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, remove.interaction), config.store);
  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [] });
  assert.match(replyTextOf(remove.replies[0]), /can no longer share My FG/i);

  const removeAgain = createInteraction({
    group: "auth",
    action: "remove",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, removeAgain.interaction), config.store);
  assert.match(replyTextOf(removeAgain.replies[0]), /isn't authorised to share/i);
});

test("/fg auth list shows the owner first, then the authorised sharers", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "list",
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const embed = replies[0].embeds?.[0].toJSON();
  assert.equal(embed?.title, "Who can share My FG");
  const value = embed?.fields?.[0]?.value ?? "";
  assert.ok(value.startsWith("Owner: Alex"));
  assert.match(value, /Sam/);
});

test("/fg auth list with an explicit role uses that role", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [SECOND_FG_ROLE_ID]: OWNER_ID },
      fgRoleSharers: { [SECOND_FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
  });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "list",
    roleId: SECOND_FG_ROLE_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const embed = replies[0].embeds?.[0].toJSON();
  assert.equal(embed?.title, "Who can share Other FG");
  assert.match(embed?.fields?.[0]?.value ?? "", /Sam/);
});

test("/fg auth list shows a plain ID, never a mention, for a sharer who left", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    missingMemberIds: [OTHER_ID],
  });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "list",
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const embed = replies[0].embeds?.[0].toJSON();
  const value = embed?.fields?.[0]?.value ?? "";
  assert.ok(value.startsWith("Owner: Alex"));
  assert.ok(value.includes(OTHER_ID));
  assert.doesNotMatch(value, new RegExp(`<@${OTHER_ID}>`));
});

test("/fg auth add errors when the caller can share more than one FG role", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID, [SECOND_FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
  });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // Whitelisted with no FG role of their own: auto-detection cannot
  // pick one, same as /fg share — the error names both roles.
  assert.match(replyTextOf(replies[0]), /can share more than one FG role/i);
  assert.match(replyTextOf(replies[0]), new RegExp(`<@&${FG_ROLE_ID}>`));
  assert.match(replyTextOf(replies[0]), new RegExp(`<@&${SECOND_FG_ROLE_ID}>`));
  assert.deepEqual(config.getSettings().fgRoleSharers, {});
});

test("/fg share succeeds for an assigned member who is not whitelisted", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // An offer was sent (content ping + embed), not an error reply.
  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Owner's FG role?`,
  );
});

test("/fg share succeeds for an authed member who does not hold the role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Owner's FG role?`,
  );
});

test("/fg share rejects a member who holds the role but was never assigned or authed", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, replies, defers, followUps } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].ephemeral, true);
  assert.equal(followUps[0].embeds?.length, 1);
  assert.match(replyTextOf(followUps[0]), /aren't authorised to share an FG role/i);
});

test("/fg list shows FG roles with owners in a colorless embed", async () => {
  const config = createStore(
    makeSettings({ fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID } }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const { interaction, replies, editReplies, defers } = createInteraction({ action: "list", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // The list defers first (up to 25 owner fetches), so it arrives
  // as an edit of the deferred reply.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.deepEqual(replies, []);
  const embed = editReplies[0].embeds?.[0].toJSON();
  assert.equal(embed?.color, undefined); // No color set: the embed blends in.
  assert.equal(embed?.footer, undefined);
  assert.equal(embed?.timestamp, undefined);
  // One line per FG role in the DESCRIPTION: the role as an @mention
  // (mentions do not render in field names — they show as raw
  // "<@&id>" text), then the owner's plain display name as text,
  // never an @ mention of the owner.
  assert.equal(embed?.fields, undefined);
  assert.equal(embed?.description, `<@&${FG_ROLE_ID}> — Owner: Alex`);
  assert.doesNotMatch(embed?.description ?? "", new RegExp(`<@${MEMBER_ID}>`));
  // Plain text only: no emoji anywhere in the FG list embed.
  assert.doesNotMatch(
    JSON.stringify(embed),
    /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{25A0}-\u{25FF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{FE0F}\u{200D}]/u,
  );
});

test("/fg cleanup removes FG roles whose owner left", async () => {
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "Gone FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    missingMemberIds: [OTHER_ID],
  });
  const { interaction, defers, editReplies } = createInteraction({ action: "cleanup", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.deleted, true);
  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  // Cleanup defers first (the owner fetches are slow), so the result
  // arrives as an edit of the deferred reply.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.match(replyTextOf(editReplies[0]), /Cleaned up 1 FG role/i);
});

test("/fg cleanup does not delete a role when the owner fetch fails transiently", async () => {
  // A network/5xx blip must not be read as "the owner left": deleting
  // the role on a transient failure would destroy a live owner's FG role.
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "Gone FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    fetchMemberErrors: { [OTHER_ID]: new Error("Service Unavailable") },
  });
  const { interaction, editReplies } = createInteraction({ action: "cleanup", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: OTHER_ID });
  assert.match(replyTextOf(editReplies[0]), /Nothing to clean up/i);
});

test("/fg cleanup deletes the role when the owner fetch is a 10007 Unknown Member", async () => {
  // The real Discord error for a member who is not in the guild:
  // only this (and a null fetch, covered by the test above) means left.
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "Gone FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    fetchMemberErrors: {
      [OTHER_ID]: Object.assign(new Error("Unknown Member"), { code: 10007 }),
    },
  });
  const { interaction, editReplies } = createInteraction({ action: "cleanup", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.deleted, true);
  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  assert.match(replyTextOf(editReplies[0]), /Cleaned up 1 FG role/i);
});

test("/fg cleanup keeps the role registered when Discord refuses to delete it", async () => {
  // A failed delete must never count as cleaned up: the role still
  // exists and is still held, so it stays registered and guarded —
  // and the failure is reported instead of "Cleaned up 1 FG role".
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "Gone FG", 9);
  (fgRole as unknown as { delete: unknown }).delete = (async () => {
    throw new Error("Missing Permissions");
  }) as unknown as typeof fgRole.delete;
  const { guild } = createGuild({
    roles: [fgRole],
    missingMemberIds: [OTHER_ID],
  });
  const { interaction, editReplies } = createInteraction({ action: "cleanup", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: OTHER_ID });
  assert.deepEqual(config.getSettings().fgRoles, {
    [FG_ROLE_ID]: {
      assignUserIds: [],
      assignRoleIds: [],
      shareUserIds: [],
      shareRoleIds: [],
    },
  });
  assert.deepEqual(config.getSettings().protectedRoleIds, [FG_ROLE_ID]);
  assert.match(replyTextOf(editReplies[0]), /Couldn't delete 1 FG role/i);
  assert.doesNotMatch(replyTextOf(editReplies[0]), /Cleaned up 1 FG role/i);
});

test("/fg share errors are ephemeral plain text", async () => {
  const config = createStore(fgOwnedSettings());
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [] },
    // The target can't be fetched: error path, no offer, no collector.
    fetchMemberErrors: { [OTHER_ID]: new Error("Service Unavailable") },
  });
  const { interaction, replies, defers, followUps } = createInteraction({
    action: "share",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].ephemeral, true);
  assert.equal(followUps[0].embeds?.length, 1);
  assert.match(replyTextOf(followUps[0]), /need to be members of this server/i);
});

test("/fg share rejects a caller who has no FG role to share", async () => {
  // Whitelisted, but owns no FG role and is authed for none: there is
  // no role argument anymore, so there is nothing to offer.
  const config = createStore(makeSettings({ allowedUserIds: [MEMBER_ID] }));
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "Plain", 9)] });
  const { interaction, replies, defers, followUps } = createInteraction({
    action: "share",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].ephemeral, true);
  assert.match(replyTextOf(followUps[0]), /aren't authorised to share an FG role/i);
});

test("/fg assign no longer exists", async () => {
  const config = createStore();
  const { guild } = createGuild({ roles: [] });
  const { interaction, replies } = createInteraction({ action: "assign" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /Use \/help fg to see FG commands/i);
});

/** A staff admin counts as owner: verified in the guard, the FG gates, and help. */

test("/fg create by a staff admin works without being whitelisted", async () => {
  const config = createStore(makeSettings({ fgBaseRoleId: BASE_ROLE_ID }));
  const { guild, createdRoles } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
  });
  const { interaction, editReplies } = createInteraction({
    action: "create",
    strings: { name: "Admin FG" },
  });

  const restoreFetch = stubAvatarFetch(solidPng(128, 0, 128));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  assert.deepEqual(createdRoles[0].colors, { primaryColor: "#800080" });
  assert.match(replyTextOf(editReplies[0]), /Admin FG is your FG role now/i);
});

test("/fg auth add by a staff admin works without being whitelisted", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
  });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });
  assert.match(replyTextOf(replies[0]), /can now share/i);
});

test("/fg base by a staff admin works via the staff admin role", async () => {
  const config = createStore();
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
  });
  const { interaction, replies } = createInteraction({
    action: "base",
    roleId: BASE_ROLE_ID,
    canManageServer: false,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgBaseRoleId, BASE_ROLE_ID);
  assert.match(replyTextOf(replies[0]), /base role/i);
});

test("/fg base by a Discord Administrator is silently ignored (real expanded payload)", async () => {
  // The key regression test for the payload-expansion leak: Discord
  // sends the member's *effective* permissions in the interaction
  // payload, and ADMINISTRATOR expands to ALL permissions there — so
  // a literal-bit mock would not catch a has(ManageGuild) leak. A real
  // PermissionsBitField.All models the production payload: the old
  // hasManageServer would have let this through and set the base.
  const config = createStore();
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, replies, defers, deletes } = createInteraction({
    action: "base",
    roleId: BASE_ROLE_ID,
    memberPermissionsOverride: new PermissionsBitField(
      PermissionsBitField.All,
    ),
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgBaseRoleId, null);
  assert.deepEqual(replies, []);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.equal(deletes.length, 1);
});

test("/fg base by a literal Manage Server holder is silently ignored", async () => {
  // A member with literal Manage Server (and no Administrator) used
  // to pass the old gate; now they are ignored exactly like any
  // other non-whitelisted person. Modelled with a real bitfield, as
  // Discord sends it.
  const config = createStore();
  const { guild } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10)],
  });
  const { interaction, replies, defers, deletes } = createInteraction({
    action: "base",
    roleId: BASE_ROLE_ID,
    memberPermissionsOverride: new PermissionsBitField(
      PermissionFlagsBits.ManageGuild,
    ),
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgBaseRoleId, null);
  assert.deepEqual(replies, []);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.equal(deletes.length, 1);
});

test("/fg auth add by a non-whitelisted admin with no FG role is silently ignored", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const { interaction, replies, defers, deletes } = createInteraction({
    group: "auth",
    action: "add",
    userId: OTHER_ID,
    memberId: MEMBER_ID,
    isAdmin: true,
    canManageServer: false,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(config.getSettings().fgRoleSharers, {});
  assert.deepEqual(replies, []);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.equal(deletes.length, 1);
});

test("/fg auth add by a non-whitelisted admin who owns an FG role works", async () => {
  // FG-owner access is not admin access: a Discord Administrator who
  // owns an FG role can still auth for their OWN role.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const { interaction, replies, defers } = createInteraction({
    group: "auth",
    action: "add",
    userId: MEMBER_ID,
    memberId: OTHER_ID,
    isAdmin: true,
    canManageServer: false,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });
  assert.deepEqual(defers, []);
  assert.match(replyTextOf(replies[0]), /Sam can now share My FG/i);
});

test("/fg list by a non-whitelisted admin still replies with the error (not ignored)", async () => {
  // SCOPE BOUNDARY: /fg list is deliberately NOT part of the
  // silent-ignore rule — its authorisation failure still replies.
  // NOTE: the handler also still GATES /fg list (owner / staff admin
  // / whitelisted only), so a non-whitelisted admin does not see the
  // list. If /fg list is meant to be open to everyone, that is a
  // separate change to this gate and to help.
  const config = createStore(
    makeSettings({ fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID } }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const { interaction, replies, defers } = createInteraction({
    action: "list",
    userId: OTHER_ID,
    isAdmin: true,
    canManageServer: false,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(defers, []);
  assert.match(
    replyTextOf(replies[0]),
    /Only the server owner, staff admins, or whitelisted members can list FG roles/i,
  );
});

test("/fg share by a non-whitelisted admin who owns an FG role works", async () => {
  // FG-owner access is not admin access: a Discord Administrator who
  // owns an FG role can still share it.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies, collector } = createInteraction({
    action: "share",
    userId: MEMBER_ID,
    memberId: targetId,
    isAdmin: true,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // The offer goes out (not ignored): one public defer, then the offer
  // as an edit of the deferred reply — no fresh reply.
  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Alex's FG role?`,
  );

  const approve = makeButton("fg-share:approve", targetId);
  await collector.fireCollect(approve);

  assert.match(buttonTextOf(approve), /accepted/i);
  assert.equal(
    (getMember(targetId)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
});

const SECOND_FG_ROLE_ID = "777777777777777777";

function twoFgRolesSettings(
  extra: Partial<GuildSettings> = {},
): GuildSettings {
  return makeSettings({
    fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID, [SECOND_FG_ROLE_ID]: OTHER_ID },
    fgRoles: {
      [FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
      [SECOND_FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
    },
    ...extra,
  });
}

test("/fg share offer is a Bleed-style embed with Approve/Decline buttons", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  // Content pings the target, nothing else; the embed holds the role
  // mention (line 1) and the question naming the owner (line 2).
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  const offerDescription = offerEmbedDescription(editReplies[0]);
  assert.equal(
    offerDescription,
    `<@&${FG_ROLE_ID}>\nWould you like to accept Alex's FG role?`,
  );
  // The offer actually pings the target: their mention is in the
  // message content, and only that one user is allowed to ping — never
  // the role. Explicit users list ONLY — never `parse` + `users`
  // (Discord 50035, mutually exclusive).
  assert.deepEqual(editReplies[0].allowedMentions, {
    users: [targetId],
  });
  assert.equal("parse" in (editReplies[0].allowedMentions ?? {}), false);
  const buttons = (editReplies[0].components ?? []).flatMap((row) =>
    (row.toJSON() as { components: Array<Record<string, unknown>> }).components,
  );
  assert.deepEqual(
    buttons.map((b) => ({ customId: b.custom_id, label: b.label, style: b.style })),
    [
      { customId: "fg-share:approve", label: "Approve", style: 3 },
      { customId: "fg-share:decline", label: "Decline", style: 4 },
    ],
  );
  // Plain text only: no emoji anywhere in the offer (content or embed).
  assert.doesNotMatch(
    offerDescription ?? "",
    /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{25A0}-\u{25FF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{FE0F}\u{200D}]/u,
  );
});

test("/fg share offer names the owner's server display name, not their username", async () => {
  // The owner (MEMBER_ID) has the server nickname "CoolNick" while
  // their username is "Alex": the question must use the nickname —
  // the username must not appear anywhere in the offer.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
    memberDisplayNames: { [MEMBER_ID]: "CoolNick" },
  });
  const { interaction, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept CoolNick's FG role?`,
  );
  assert.doesNotMatch(offerEmbedDescription(editReplies[0]) ?? "", /Alex/);
});

test("/fg share falls back to the requester's display name when the owner can't be fetched", async () => {
  // The owner IS the requester (MEMBER_ID, nicknamed "CoolNick"), but
  // the owner fetch fails — the question must use the requester's
  // display name, not the owner's username ("Alex") and not the ID.
  // Only the string-arg owner fetch fails: fetchMemberFresh passes
  // { user } and must still resolve the requester.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
    memberDisplayNames: { [MEMBER_ID]: "CoolNick" },
  });
  const { interaction, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });
  const fetchImpl = guild.members.fetch as (
    arg?: string | { user?: string },
  ) => Promise<unknown>;
  (guild.members as unknown as { fetch: unknown }).fetch = (async (
    arg?: string | { user?: string },
  ) => {
    if (typeof arg === "string" && arg === MEMBER_ID) {
      throw new Error("Unknown Member");
    }
    return fetchImpl(arg);
  }) as typeof fetchImpl;

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(editReplies.length, 1);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept CoolNick's FG role?`,
  );
});

test("/fg share falls back to the owner's plain user ID when the owner can't be fetched and isn't the requester", async () => {
  // OTHER_ID is authed to share MEMBER_ID's FG role, but the owner
  // fetch fails — with no member object there is no display name or
  // username to use, so the question names the plain user ID.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [OTHER_ID]: [], [targetId]: [] },
  });
  const { interaction, editReplies } = createInteraction({
    action: "share",
    userId: OTHER_ID,
    memberId: targetId,
  });
  const fetchImpl = guild.members.fetch as (
    arg?: string | { user?: string },
  ) => Promise<unknown>;
  (guild.members as unknown as { fetch: unknown }).fetch = (async (
    arg?: string | { user?: string },
  ) => {
    if (typeof arg === "string" && arg === MEMBER_ID) {
      throw new Error("Unknown Member");
    }
    return fetchImpl(arg);
  }) as typeof fetchImpl;

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(editReplies.length, 1);
  assert.equal(
    offerEmbedDescription(editReplies[0]),
    `<@&${FG_ROLE_ID}>\nWould you like to accept ${MEMBER_ID}'s FG role?`,
  );
});

test("/fg share accept pings the target on the accepted message", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, collector } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const approve = makeButton("fg-share:approve", targetId);
  await collector.fireCollect(approve);

  assert.match(buttonTextOf(approve), /accepted/i);
  assert.equal(approve.updates[0].content, `<@${targetId}> accepted <@&${FG_ROLE_ID}>.`);
  // The end state clears the offer embed.
  assert.deepEqual(approve.updates[0].embeds, []);
  // Same rule as the offer itself: explicit users list ONLY, never
  // `parse` + `users` (Discord 50035).
  assert.deepEqual(approve.updates[0].allowedMentions, {
    users: [targetId],
  });
  assert.equal("parse" in (approve.updates[0].allowedMentions ?? {}), false);
});

test("/fg share expiry edit lists only the target user (Discord 50035)", async () => {
  // The collector-end expiry edit goes through offer.edit — the third
  // site that combined `parse: ["users"]` with an explicit users list.
  // It was swallowed by a .catch, so it failed silently and left dead
  // buttons on the expired offer.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({
    roles: [fgRole],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, collector, offerEdits } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  await collector.fireEnd("time");
  assert.equal(offerEdits.length, 1);
  assert.match(offerEdits[0].content ?? "", /expired without a response/);
  // The end state clears the offer embed — otherwise the role +
  // question would stay under the expired text.
  assert.deepEqual(offerEdits[0].embeds, []);
  assert.deepEqual(offerEdits[0].allowedMentions, { users: [targetId] });
  assert.equal("parse" in (offerEdits[0].allowedMentions ?? {}), false);
});

test("/fg drop gives back a shared FG role and frees the slot", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "Sam FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const drop = createInteraction({ action: "drop" });
  await handleFgCommand(withGuild(guild, drop.interaction), config.store);

  assert.match(replyTextOf(drop.replies[0]), /Dropped <@&555555555555555555>/);
  assert.equal(
    (getMember(MEMBER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    false,
  );
  // The slot is free: the same member can now create their own FG role.
  const create = createInteraction({
    action: "create",
    strings: { name: "My FG" },
  });
  const restoreFetch = stubAvatarFetch(solidPng(0, 255, 0));
  try {
    await handleFgCommand(withGuild(guild, create.interaction), config.store);
  } finally {
    restoreFetch();
  }
  // The create path defers first, so its reply is an edit.
  assert.match(replyTextOf(create.editReplies[0]), /My FG is your FG role now/i);
});

test("/fg drop with no FG role errors", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Sam FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({ action: "drop" });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.match(replyTextOf(replies[0]), /don't have an FG role to drop/i);
});

test("/fg drop by the FG owner points at /fg remove", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({ action: "drop" });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.match(replyTextOf(replies[0]), /use \/fg remove to delete it/i);
  // The role is still theirs — nothing was removed.
  assert.equal(
    (getMember(MEMBER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
});

test("/fg kick removes a holder, replies one line, DMs them, and keeps their auth", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(replies[0].ephemeral, true);
  assert.equal(replyTextOf(replies[0]), "Sam no longer has My FG.");
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    false,
  );
  // The kicked member hears about it in one line: who removed them,
  // and from which role. No ping anywhere in the DM.
  const dms = (getMember(OTHER_ID) as { sentDMs: Reply[] }).sentDMs;
  assert.equal(dms.length, 1);
  assert.equal(
    replyTextOf(dms[0]),
    "Alex removed you from the FG role My FG.",
  );
  assert.deepEqual(dms[0].allowedMentions, { parse: [] });
  // Kick removes the ROLE only: Sam can still share the role.
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [OTHER_ID],
  });
});

test("/fg kick works for an authorised sharer who does not own the role", async () => {
  const thirdId = "400000000000000001";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Sam FG", 9)],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID],
      [OTHER_ID]: [FG_ROLE_ID],
      [thirdId]: [FG_ROLE_ID],
    },
    memberDisplayNames: { [thirdId]: "Rae" },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: thirdId,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(replyTextOf(replies[0]), "Rae no longer has Sam FG.");
  assert.equal(
    (getMember(thirdId)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    false,
  );
});

test("/fg kick by a member who neither owns nor is authed for a role errors", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Sam FG", 9)],
    memberRoleIds: { [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /aren't authorised to kick anyone/i);
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
});

test("/fg kick by a staff admin who neither owns nor is authed for the role is refused", async () => {
  // Kick is stricter than share/auth: the server owner and staff
  // admins are NOT admitted — kicking someone out of a crew is that
  // crew's business, not a server-admin power. A handler that reused
  // resolveShareRole would let this admin kick; this test pins the
  // exclusion.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Sam FG", 9)],
    memberRoleIds: {
      [MEMBER_ID]: [ADMIN_ROLE_IDS[0]],
      [OTHER_ID]: [FG_ROLE_ID],
    },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /aren't authorised to kick anyone/i);
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
});

test("/fg kick cannot kick the FG role owner", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Sam FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /can't kick the FG role owner/i);
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
});

test("/fg kick yourself points at /fg drop", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Sam FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: MEMBER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /Use \/fg drop to give back your own role/i);
  assert.equal(
    (getMember(MEMBER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
});

test("/fg kick a member who doesn't hold the role errors", async () => {
  const config = createStore(fgOwnedSettings());
  const { guild } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /Sam doesn't have My FG/i);
});

test("/fg kick when the role can't be removed errors and changes nothing", async () => {
  const config = createStore(fgOwnedSettings());
  const { guild, getMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
    failRoleRemoveMemberIds: [OTHER_ID],
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /couldn't remove that FG role/i);
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
  assert.equal((getMember(OTHER_ID) as { sentDMs: Reply[] }).sentDMs.length, 0);
});

test("/fg kick keeps the crew's points", async () => {
  const config = createStore(fgOwnedSettings());
  const { guild } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const activity = new ActivityStore(null);
  const now = Date.now();
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, now, "kick-points-1");
  const before = activity.getTopCrewsInRange(
    GUILD_ID,
    [FG_ROLE_ID],
    10,
    rangeDates(now, 1),
  );
  assert.equal(before[0]?.messages, 1);

  const { interaction } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);

  // Past activity is never rewritten: the crew keeps the point.
  const after = activity.getTopCrewsInRange(
    GUILD_ID,
    [FG_ROLE_ID],
    10,
    rangeDates(now, 1),
  );
  assert.equal(after[0]?.messages, 1);
});

test("/fg kick repairs the kicked member's main to the next role they hold", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [EXISTING_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [EXISTING_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgMains: { [OTHER_ID]: FG_ROLE_ID },
    }),
  );
  const { guild } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(EXISTING_ROLE_ID, "Sam FG", 8),
    ],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID],
      [OTHER_ID]: [FG_ROLE_ID, EXISTING_ROLE_ID],
    },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(replyTextOf(replies[0]), "Sam no longer has My FG.");
  assert.equal(config.getSettings().fgMains[OTHER_ID], EXISTING_ROLE_ID);
});

test("/fg kick clears the kicked member's main when they hold nothing after", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgMains: { [OTHER_ID]: FG_ROLE_ID },
    }),
  );
  const { guild } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgMains[OTHER_ID], undefined);
});

test("/fg kick still happens when the kicked member's DMs are closed", async () => {
  const config = createStore(fgOwnedSettings());
  const { guild, getMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
    failSendMemberIds: [OTHER_ID],
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(replyTextOf(replies[0]), "Sam no longer has My FG.");
  assert.equal(
    (getMember(OTHER_ID)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    false,
  );
  assert.equal((getMember(OTHER_ID) as { sentDMs: Reply[] }).sentDMs.length, 0);
});

test("/fg kick errors when the caller can kick from more than one FG role", async () => {
  const secondRoleId = "888888888888888888";
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID, [secondRoleId]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [secondRoleId]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "Sam FG", 9),
      makeRole(secondRoleId, "Sam FG 2", 8),
    ],
    memberRoleIds: { [OTHER_ID]: [FG_ROLE_ID, secondRoleId] },
  });
  const { interaction, replies } = createInteraction({
    action: "kick",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  // A whitelisted member is an authorised sharer for every role, so
  // the bot can't pick one — it names both and does nothing.
  assert.match(replyTextOf(replies[0]), /can kick from more than one FG role/i);
  assert.match(replyTextOf(replies[0]), /<@&555555555555555555>/);
  assert.match(replyTextOf(replies[0]), /<@&888888888888888888>/);
});

test("/fg members lists members with the owner first, plain names, no mentions", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const thirdId = "400000000000000001";
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID],
      [OTHER_ID]: [FG_ROLE_ID],
      [thirdId]: [FG_ROLE_ID],
    },
  });
  for (const id of [MEMBER_ID, OTHER_ID, thirdId]) getMember(id);
  const { interaction, defers, editReplies } = createInteraction({
    action: "members",
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  // The list comes from a full-server member fetch, so the command
  // defers first (ephemeral) and the list arrives as an edit — never
  // a plain reply, which would expire on the 3-second window.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  const embed = editReplies[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, "Members of My FG");
  const lines = (embed.description ?? "").split("\n");
  assert.equal(lines[0], "Alex — Owner");
  assert.ok(lines.includes("Sam"));
  assert.doesNotMatch(embed.description ?? "", /<@/);
});

test("/fg members with only the owner says so in one line", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const { interaction, defers, editReplies } = createInteraction({
    action: "members",
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  const embed = editReplies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  assert.equal(embed.description, "Only Alex holds My FG.");
});

test("/fg members caps at 25 names with a +N more line", async () => {
  const holderIds = Array.from(
    { length: 26 },
    (_, i) => String(4000000000000000 + i + 1),
  );
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const memberRoleIds: Record<string, string[]> = {
    [MEMBER_ID]: [FG_ROLE_ID],
  };
  for (const id of holderIds) memberRoleIds[id] = [FG_ROLE_ID];
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds,
  });
  getMember(MEMBER_ID);
  for (const id of holderIds) getMember(id);
  const { interaction, defers, editReplies } = createInteraction({
    action: "members",
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  const embed = editReplies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  const lines = (embed.description ?? "").split("\n");
  assert.equal(lines.length, 26);
  assert.equal(lines[0], "Alex — Owner");
  assert.equal(lines[25], "+2 more");
});

test("/fg members works for an authorised sharer who does not own the role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const { interaction, defers, editReplies } = createInteraction({
    action: "members",
    userId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  const embed = editReplies[0].embeds?.[0]?.toJSON() as { title?: string };
  assert.equal(embed.title, "Members of My FG");
});

test("/fg members errors for a caller with no FG role to report on", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, defers, followUps } = createInteraction({
    action: "members",
    userId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.match(replyTextOf(followUps[0]), /aren't authorised to share an FG role/i);
});

test("/fg members defers before the slow full-server member list", async () => {
  // Regression test for the members timeout: the list needs a
  // full-server REST list, which outlasts Discord's 3-second slash
  // window — so the defer must come before any list call, not after.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const { interaction, defers, editReplies } = createInteraction({
    action: "members",
  });
  const order: string[] = [];
  const listImpl = guild.members.list as (opts?: {
    after?: string;
    limit?: number;
  }) => Promise<unknown>;
  (guild.members as unknown as { list: unknown }).list = (async (opts?: {
    after?: string;
    limit?: number;
  }) => {
    const result = await listImpl(opts);
    await new Promise((resolve) => setTimeout(resolve, 150));
    order.push("list-done");
    return result;
  }) as typeof listImpl;
  const deferImpl = interaction.deferReply;
  (interaction as unknown as { deferReply: unknown }).deferReply = (async (
    options?: { ephemeral?: boolean },
  ) => {
    order.push("defer");
    return deferImpl(options);
  }) as typeof deferImpl;

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(order[0], "defer");
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.equal(editReplies.length, 1);
  const embed = editReplies[0].embeds?.[0]?.toJSON() as { title?: string };
  assert.equal(embed.title, "Members of My FG");
});

test("/fg members lists a holder who was never in the member cache", async () => {
  // Regression test for the live bug: the old gateway full fetch
  // needs the Guild Members intent this bot does not request, hung
  // until its 120-second timeout, and then reported "Nobody holds
  // the role" for a role people actually hold. The REST list reads
  // the server's real roster, so a holder the bot never cached
  // still shows up. Sam is never fetched (getMember is never called
  // for them) before the command runs.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID],
      [OTHER_ID]: [FG_ROLE_ID],
    },
  });
  getMember(MEMBER_ID);
  const { interaction, editReplies } = createInteraction({
    action: "members",
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  const embed = editReplies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  const lines = (embed.description ?? "").split("\n");
  assert.equal(lines[0], "Alex — Owner");
  assert.ok(lines.includes("Sam"));
});

test("/fg members pages the REST list past 1000 members", async () => {
  // The REST list returns at most 1000 members per page: with more
  // holders than that, the list must follow `after` to the next
  // page instead of stopping at 1000.
  const holderIds = Array.from(
    { length: 1001 },
    (_, i) => String(4000000000000000 + i + 1),
  );
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const memberRoleIds: Record<string, string[]> = {
    [MEMBER_ID]: [FG_ROLE_ID],
  };
  for (const id of holderIds) memberRoleIds[id] = [FG_ROLE_ID];
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds,
  });
  getMember(MEMBER_ID);
  const { interaction, editReplies } = createInteraction({
    action: "members",
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  const embed = editReplies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  const lines = (embed.description ?? "").split("\n");
  // 1002 holders: 25 names shown, the rest on the "+N more" line.
  assert.equal(lines.length, 26);
  assert.equal(lines[0], "Alex — Owner");
  assert.equal(lines[25], "+977 more");
});

test("/fg members errors plainly when the member list fails", async () => {
  // A failed list must never masquerade as an empty role: the user
  // gets an error to retry, not "Nobody holds the role".
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  (guild.members as unknown as { list: unknown }).list = (async () => {
    throw new Error("REST list failed");
  }) as unknown as typeof guild.members.list;
  const { interaction, defers, followUps } = createInteraction({
    action: "members",
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.match(replyTextOf(followUps[0]), /couldn't list the server's members/i);
});

test("/fg share accept DMs the FG owner when someone else shares their role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, addedByMember, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [OTHER_ID]: [], [MEMBER_ID]: [] },
  });
  const { interaction, collector } = createInteraction({
    action: "share",
    userId: OTHER_ID,
    memberId: MEMBER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  const approve = makeButton("fg-share:approve", MEMBER_ID);
  await collector.fireCollect(approve);

  assert.match(buttonTextOf(approve), /accepted/i);
  assert.deepEqual(addedByMember.get(MEMBER_ID), [FG_ROLE_ID]);
  const dms = (
    getMember(OWNER_ID)! as unknown as { sentDMs: Reply[] }
  ).sentDMs;
  assert.equal(dms.length, 1);
  const dmText = (
    dms[0].embeds?.[0]?.toJSON() as { description?: string }
  ).description;
  assert.equal(dmText, "Sam shared your FG role My FG to Alex.");
});

test("/fg share accept sends no DM when the owner shares their own role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [] },
  });
  const { interaction, collector } = createInteraction({
    action: "share",
    memberId: OTHER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  const approve = makeButton("fg-share:approve", OTHER_ID);
  await collector.fireCollect(approve);

  assert.match(buttonTextOf(approve), /accepted/i);
  const dms = (
    getMember(MEMBER_ID)! as unknown as { sentDMs: Reply[] }
  ).sentDMs;
  assert.equal(dms.length, 0);
});

test("/fg share still completes when the owner DM fails", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [OTHER_ID]: [], [MEMBER_ID]: [] },
    failSendMemberIds: [OWNER_ID],
  });
  const { interaction, collector } = createInteraction({
    action: "share",
    userId: OTHER_ID,
    memberId: MEMBER_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);

  const approve = makeButton("fg-share:approve", MEMBER_ID);
  await collector.fireCollect(approve);

  assert.match(buttonTextOf(approve), /accepted/i);
  assert.deepEqual(addedByMember.get(MEMBER_ID), [FG_ROLE_ID]);
});

test("/fg share with no role argument offers the caller's own FG role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [SECOND_FG_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(SECOND_FG_ROLE_ID, "Other FG", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // An offer was sent (content ping + embed), for the caller's own role even
  // though another FG role exists.
  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  const offerDescription = offerEmbedDescription(editReplies[0]);
  assert.match(offerDescription ?? "", new RegExp(`<@&${FG_ROLE_ID}>`));
  assert.doesNotMatch(offerDescription ?? "", new RegExp(`<@&${SECOND_FG_ROLE_ID}>`));
});

test("/fg share offers the one FG role an authed member can share", async () => {
  // MEMBER_ID owns no FG role but is authed to share exactly one.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID, [SECOND_FG_ROLE_ID]: OTHER_ID },
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(SECOND_FG_ROLE_ID, "Other FG", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  assert.match(
    offerEmbedDescription(editReplies[0]) ?? "",
    new RegExp(`<@&${FG_ROLE_ID}>`),
  );
});

test("/fg share errors when the caller can share more than one FG role", async () => {
  // MEMBER_ID is whitelisted (so authorised for every FG role) and owns
  // none: the bot cannot pick one for them.
  const config = createStore(
    twoFgRolesSettings({ allowedUserIds: [MEMBER_ID] }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(SECOND_FG_ROLE_ID, "Other FG", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [], [targetId]: [] },
  });
  const { interaction, replies, defers, followUps } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0].ephemeral, true);
  assert.match(replyTextOf(followUps[0]), /can share more than one FG role/i);
  assert.match(replyTextOf(followUps[0]), new RegExp(`<@&${FG_ROLE_ID}>`));
  assert.match(replyTextOf(followUps[0]), new RegExp(`<@&${SECOND_FG_ROLE_ID}>`));
});

test("/fg share to a target who already holds a different FG role sends the offer", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [SECOND_FG_ROLE_ID]: OWNER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(SECOND_FG_ROLE_ID, "Other FG", 8),
    ],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID],
      [targetId]: [SECOND_FG_ROLE_ID],
    },
  });
  const { interaction, replies, defers, editReplies, followUps } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // Holding another FG role no longer blocks the share: the offer
  // goes out, and the accept step offers a main chooser.
  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(followUps.length, 0);
  assert.equal(editReplies.length, 1);
  assert.equal(editReplies[0].content, `<@${targetId}>`);
  assert.match(
    offerEmbedDescription(editReplies[0]) ?? "",
    new RegExp(`<@&${FG_ROLE_ID}>`),
  );
});

test("/fg share accept succeeds when the target gained an FG role after the offer", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [SECOND_FG_ROLE_ID]: OWNER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const targetId = "444444444444444444";
  const { guild, getMember } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(SECOND_FG_ROLE_ID, "Other FG", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [targetId]: [] },
  });
  const { interaction, replies, defers, editReplies, collector } = createInteraction({
    action: "share",
    memberId: targetId,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // Offer was sent (deferred, then edited with the offer).
  assert.equal(defers.length, 1);
  assert.equal(replies.length, 0);
  assert.equal(editReplies.length, 1);
  // Between offer and accept, the target gains the other FG role.
  await (
    getMember(targetId)!.roles as {
      add: (role: unknown) => Promise<void>;
    }
  ).add(guild.roles.cache.get(SECOND_FG_ROLE_ID)!);
  const approve = makeButton("fg-share:approve", targetId);
  await collector.fireCollect(approve);

  // The accept succeeds anyway now: the target holds both roles, and
  // the main chooser fires because they already had a main (the
  // other FG role, by fallback).
  assert.equal(
    (
      getMember(targetId)!.roles as {
        cache: { has: (id: string) => boolean };
      }
    ).cache.has(FG_ROLE_ID),
    true,
  );
  assert.equal(approve.followUps.length, 1);
  assert.equal(approve.followUps[0].ephemeral, true);
  assert.match(embedTitleOf(approve.followUps[0]), /Choose your main FG role/i);
  assert.match(
    embedDescriptionOf(approve.followUps[0]),
    /Which one should your stats count toward/i,
  );
});

// Share-accept main chooser (Part B)
// ---------------------------------------------------------------------------

/**
 * Run a full /fg share offer from MEMBER_ID (owner of "My FG") to a
 * target, and have the target tap Approve. The target starts holding
 * the given roles (default: "Other FG").
 */
async function shareAndApprove(options: { targetRoleIds?: string[] } = {}) {
  const targetId = "444444444444444444";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [SECOND_FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess(), [SECOND_FG_ROLE_ID]: fgRoleAccess() },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(SECOND_FG_ROLE_ID, "Other FG", 8),
    ],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID],
      [targetId]: options.targetRoleIds ?? [SECOND_FG_ROLE_ID],
    },
  });
  const { interaction, collector } = createInteraction({
    action: "share",
    memberId: targetId,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store);
  const approve = makeButton("fg-share:approve", targetId);
  await collector.fireCollect(approve);
  return { config, guild, getMember, targetId, approve };
}

test("/fg share accept fires the main chooser when the acceptor already had a main", async () => {
  const { approve, targetId, getMember, config } = await shareAndApprove();

  // The role landed, and the chooser popped up as a private
  // follow-up — it never pings anyone.
  assert.equal(
    (getMember(targetId)!.roles as { cache: { has: (id: string) => boolean } }).cache.has(FG_ROLE_ID),
    true,
  );
  assert.equal(approve.followUps.length, 1);
  assert.equal(approve.followUps[0].ephemeral, true);
  assert.equal(approve.followUps[0].content, undefined);
  const embed = approve.followUps[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, "Choose your main FG role");
  assert.match(embed.description ?? "", /You accepted My FG/);
  assert.match(embed.description ?? "", /You already main Other FG/);
  assert.match(embed.description ?? "", /Which one should your stats count toward/);
  const row = approve.followUps[0].components?.[0]?.toJSON() as {
    components?: Array<{ custom_id?: string; label?: string }>;
  };
  assert.deepEqual(
    (row.components ?? []).map((button) => [button.custom_id, button.label]),
    [
      ["fg-main-choose:new", "Main My FG"],
      ["fg-main-choose:keep", "Keep Other FG"],
    ],
  );
  // Nothing is decided yet: the stored main is still unset.
  assert.equal(config.getSettings().fgMains[targetId], undefined);
});

test("/fg share chooser Yes mains the new role", async () => {
  const { approve, targetId, config } = await shareAndApprove();

  const choice = makeButton("fg-main-choose:new", targetId);
  await approve.followUpCollector.fireCollect(choice);

  assert.match(buttonTextOf(choice), /Your main FG role is now My FG/i);
  assert.match(buttonTextOf(choice), /Your stats count toward My FG/i);
  assert.equal(config.getSettings().fgMains[targetId], FG_ROLE_ID);
});

test("/fg share chooser Keep keeps the old main", async () => {
  const { approve, targetId, config } = await shareAndApprove();

  const choice = makeButton("fg-main-choose:keep", targetId);
  await approve.followUpCollector.fireCollect(choice);

  assert.match(buttonTextOf(choice), /Your main FG role stays Other FG/i);
  assert.match(buttonTextOf(choice), /Your stats count toward Other FG/i);
  assert.equal(config.getSettings().fgMains[targetId], SECOND_FG_ROLE_ID);
});

test("/fg share chooser timeout keeps the old main", async () => {
  const { approve, targetId, config } = await shareAndApprove();

  await approve.followUpCollector.fireEnd("time");

  assert.equal(approve.followUpEdits.length, 1);
  const edit = approve.followUpEdits[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  assert.match(edit.description ?? "", /expired.*still Other FG/i);
  const row = approve.followUpEdits[0].components?.[0]?.toJSON() as {
    components?: Array<{ disabled?: boolean }>;
  };
  assert.ok((row.components ?? []).every((button) => button.disabled));
  // Stored main untouched — the effective main is still the other
  // role by fallback.
  assert.equal(config.getSettings().fgMains[targetId], undefined);
});

test("/fg share chooser rejects another user's click", async () => {
  const { approve, targetId, config } = await shareAndApprove();

  const stranger = makeButton("fg-main-choose:new", OTHER_ID);
  await approve.followUpCollector.fireCollect(stranger);
  assert.equal(stranger.replies.length, 1);
  const replyEmbed = stranger.replies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  assert.match(replyEmbed.description ?? "", /isn't for you/i);
  assert.equal(config.getSettings().fgMains[targetId], undefined);

  // The chooser is still open for the acceptor afterwards.
  const choice = makeButton("fg-main-choose:new", targetId);
  await approve.followUpCollector.fireCollect(choice);
  assert.match(buttonTextOf(choice), /Your main FG role is now My FG/i);
  assert.equal(config.getSettings().fgMains[targetId], FG_ROLE_ID);
});

test("/fg share accept auto-mains a first FG role with no chooser", async () => {
  const { approve, targetId, config } = await shareAndApprove({ targetRoleIds: [] });

  assert.equal(config.getSettings().fgMains[targetId], FG_ROLE_ID);
  assert.equal(approve.followUps.length, 0);
});

test("/fg create allows a target who only holds a shared FG role", async () => {
  // OTHER_ID holds FG_ROLE_ID (owned by someone else) — holding a
  // shared role no longer blocks a new owned one. Only OWNING an FG
  // role blocks create.
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { guild, createdRoles, addedByMember } = createGuild({
    roles: [makeRole(BASE_ROLE_ID, "FG Base", 10), makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies, editReplies, defers } = createInteraction({
    action: "create",
    memberId: OTHER_ID,
    strings: { name: "Second FG" },
  });

  const restoreFetch = stubAvatarFetch(solidPng(0, 0, 255));
  try {
    await handleFgCommand(withGuild(guild, interaction), config.store);
  } finally {
    restoreFetch();
  }

  assert.equal(createdRoles.length, 1);
  // The create path defers first (the avatar fetch is slow), so the
  // reply arrives as an edit of the deferred reply.
  assert.deepEqual(defers, [{ ephemeral: true }]);
  assert.deepEqual(replies, []);
  assert.match(replyTextOf(editReplies[0]), /created/i);
  assert.equal(addedByMember.get(OTHER_ID)?.length, 1);
  // No auto-main: this was not their first FG role (they already
  // held the shared one), so the stored main stays unset and their
  // effective main remains the shared role by fallback.
  assert.equal(
    config.getSettings().fgMains[OTHER_ID],
    undefined,
  );
});

// ---------------------------------------------------------------------------
// /fg main + holding + main repair (Parts B and C)
// ---------------------------------------------------------------------------

/**
 * MEMBER_ID holds "My FG" and "Other FG" (owns "Other FG"), with
 * "My FG" as their stored main.
 */
function mainSettings(extra: Partial<GuildSettings> = {}): GuildSettings {
  return makeSettings({
    fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID, [SECOND_FG_ROLE_ID]: MEMBER_ID },
    fgRoles: { [FG_ROLE_ID]: fgRoleAccess(), [SECOND_FG_ROLE_ID]: fgRoleAccess() },
    fgMains: { [MEMBER_ID]: FG_ROLE_ID },
    ...extra,
  });
}

function mainGuild() {
  return createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID] },
  });
}

test("/fg main switch asks with an embed and Yes switches the main", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, replies, collector } = createInteraction({
    action: "main",
    strings: { name: "Other FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(replies.length, 1);
  const embed = replies[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, "Switch main FG role");
  // The stats note names the new role and says the old role's
  // points stay put.
  assert.match(embed.description ?? "", /Make Other FG your main FG role/);
  assert.match(embed.description ?? "", /count toward Other FG from now on/);
  assert.match(embed.description ?? "", /My FG's points stay with My FG/);
  assert.match(embed.description ?? "", /points never move/i);
  const row = replies[0].components?.[0]?.toJSON() as {
    components?: Array<{ custom_id?: string }>;
  };
  assert.deepEqual(
    (row.components ?? []).map((button) => button.custom_id),
    ["fg-main:yes", "fg-main:no"],
  );

  const yes = makeButton("fg-main:yes", MEMBER_ID);
  await collector.fireCollect(yes);
  assert.match(buttonTextOf(yes), /Your main FG role is now Other FG/i);
  assert.match(buttonTextOf(yes), /Your stats count toward Other FG/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], SECOND_FG_ROLE_ID);
});

test("/fg main switch No keeps the main", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, collector } = createInteraction({
    action: "main",
    strings: { name: "Other FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const no = makeButton("fg-main:no", MEMBER_ID);
  await collector.fireCollect(no);
  assert.match(buttonTextOf(no), /Nothing changed.*still My FG/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], FG_ROLE_ID);
});

test("/fg main Yes passes the global button handler, then the collector switches the main", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, replies, collector } = createInteraction({
    action: "main",
    strings: { name: "Other FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // The button id comes from the reply itself, not a hardcoded
  // string — if the prefix ever drifts, this fails the same way
  // live would instead of passing against a stale id.
  const row = replies[0].components?.[0]?.toJSON() as {
    components?: Array<{ custom_id?: string }>;
  };
  const yesId = (row.components ?? [])
    .map((button) => button.custom_id)
    .find((id) => id === "fg-main:yes");
  assert.equal(yesId, "fg-main:yes");
  const yes = makeButton(yesId ?? "", MEMBER_ID);

  // Live, the global InteractionCreate handler sees the click first:
  // it must stay silent so the collector can still answer it. Before
  // the fix it replied "That button isn't available anymore.", which
  // acknowledged the interaction and left the collector unable to act.
  assert.equal(
    await handleGlobalButtonInteraction(
      yes as unknown as ButtonInteraction,
    ),
    false,
  );
  assert.equal(yes.replies.length, 0);

  // Then the collector handles the same click.
  await collector.fireCollect(yes);
  assert.match(buttonTextOf(yes), /Your main FG role is now Other FG/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], SECOND_FG_ROLE_ID);
});

test("/fg main No passes the global button handler, then the collector keeps the main", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, replies, collector } = createInteraction({
    action: "main",
    strings: { name: "Other FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const row = replies[0].components?.[0]?.toJSON() as {
    components?: Array<{ custom_id?: string }>;
  };
  const noId = (row.components ?? [])
    .map((button) => button.custom_id)
    .find((id) => id === "fg-main:no");
  assert.equal(noId, "fg-main:no");
  const no = makeButton(noId ?? "", MEMBER_ID);

  assert.equal(
    await handleGlobalButtonInteraction(
      no as unknown as ButtonInteraction,
    ),
    false,
  );
  assert.equal(no.replies.length, 0);

  await collector.fireCollect(no);
  assert.match(buttonTextOf(no), /Nothing changed.*still My FG/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], FG_ROLE_ID);
});

test("/fg main switch timeout keeps the main", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, collector, offerEdits } = createInteraction({
    action: "main",
    strings: { name: "Other FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  await collector.fireEnd("time");
  assert.equal(offerEdits.length, 1);
  const edit = offerEdits[0].embeds?.[0]?.toJSON() as { description?: string };
  assert.match(edit.description ?? "", /expired.*still My FG/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], FG_ROLE_ID);
});

test("/fg main switch rejects another user's button press", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, collector } = createInteraction({
    action: "main",
    strings: { name: "Other FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const stranger = makeButton("fg-main:yes", OTHER_ID);
  await collector.fireCollect(stranger);
  assert.equal(stranger.replies.length, 1);
  const replyEmbed = stranger.replies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  assert.match(replyEmbed.description ?? "", /isn't for you/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], FG_ROLE_ID);
});

test("/fg main to the current main says so with no buttons", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, replies } = createInteraction({
    action: "main",
    strings: { name: "my fg" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /My FG is already your main FG role/i);
  assert.equal(replies[0].components, undefined);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], FG_ROLE_ID);
});

test("/fg main to a role the caller does not hold is refused", async () => {
  const config = createStore(
    mainSettings({ fgMains: { [MEMBER_ID]: SECOND_FG_ROLE_ID } }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberRoleIds: { [MEMBER_ID]: [SECOND_FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "main",
    strings: { name: "My FG" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /You don't hold My FG/i);
});

test("/fg main to an unknown name is refused naming what was typed", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, replies } = createInteraction({
    action: "main",
    strings: { name: "No Such Crew" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /No FG role called "No Such Crew"/i);
});

test("/fg main with an ambiguous name lists the matches", async () => {
  const thirdRoleId = "888888888888888888";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID, [SECOND_FG_ROLE_ID]: MEMBER_ID, [thirdRoleId]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: fgRoleAccess(),
        [SECOND_FG_ROLE_ID]: fgRoleAccess(),
        [thirdRoleId]: fgRoleAccess(),
      },
      fgMains: { [MEMBER_ID]: FG_ROLE_ID },
    }),
  );
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "Dupe", 9),
      makeRole(SECOND_FG_ROLE_ID, "Dupe", 8),
      makeRole(thirdRoleId, "Other", 7),
    ],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "main",
    strings: { name: "dupe" },
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /More than one FG role is called "dupe"/i);
  assert.match(replyTextOf(replies[0]), /Dupe/);
});

test("/fg add to a holder succeeds and the main stays as-is", async () => {
  // OTHER_ID holds "My FG" (owned by OWNER_ID) and mains it by
  // fallback. Adding "Other FG" as their owned role succeeds, and
  // the main stays on "My FG" — add has no chooser.
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
      fgRoleOwners: { [FG_ROLE_ID]: OWNER_ID },
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
    }),
  );
  const { guild, addedByMember } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(FG_ROLE_ID, "My FG", 9),
      makeRole(EXISTING_ROLE_ID, "Old Role", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [FG_ROLE_ID] },
  });
  const { interaction, replies } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], OTHER_ID);
  assert.deepEqual(addedByMember.get(OTHER_ID), [EXISTING_ROLE_ID]);
  assert.match(replyTextOf(replies[0]), /is now Sam's FG role/i);
  assert.equal(config.getSettings().fgMains[OTHER_ID], undefined);
});

test("/fg add to a member with no FG role auto-mains the added role", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [MEMBER_ID],
      fgBaseRoleId: BASE_ROLE_ID,
    }),
  );
  const { guild } = createGuild({
    roles: [
      makeRole(BASE_ROLE_ID, "FG Base", 10),
      makeRole(EXISTING_ROLE_ID, "Old Role", 8),
    ],
    memberRoleIds: { [MEMBER_ID]: [], [OTHER_ID]: [] },
  });
  const { interaction } = createInteraction({
    action: "add",
    roleId: EXISTING_ROLE_ID,
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgRoleOwners[EXISTING_ROLE_ID], OTHER_ID);
  assert.equal(config.getSettings().fgMains[OTHER_ID], EXISTING_ROLE_ID);
});

test("/fg drop of the main role re-mains to the owned held role", async () => {
  const config = createStore(mainSettings());
  const { guild } = mainGuild();
  const { interaction, replies } = createInteraction({ action: "drop" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // MEMBER_ID dropped "My FG" (their main); they still hold and own
  // "Other FG", so the main repairs to it.
  assert.match(replyTextOf(replies[0]), /dropped/i);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], SECOND_FG_ROLE_ID);
});

test("/fg drop of the main role with no other FG role clears the main", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgMains: { [MEMBER_ID]: FG_ROLE_ID },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  const { interaction } = createInteraction({ action: "drop" });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(config.getSettings().fgMains[MEMBER_ID], undefined);
});

test("/fg remove repairs every holder's main", async () => {
  // MEMBER_ID mains "My FG" (owned by OTHER_ID) and also holds their
  // own "Other FG". Removing "My FG" repairs their main to the owned
  // held role. THIRD_ID only held "My FG": their main clears.
  const thirdId = "888888888888888888";
  const config = createStore(
    makeSettings({
      protectedRoleIds: [FG_ROLE_ID],
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID, [SECOND_FG_ROLE_ID]: MEMBER_ID },
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess(), [SECOND_FG_ROLE_ID]: fgRoleAccess() },
      fgMains: { [MEMBER_ID]: FG_ROLE_ID, [thirdId]: FG_ROLE_ID },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild, getMember } = createGuild({
    roles: [fgRole, makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID],
      [thirdId]: [FG_ROLE_ID],
    },
  });
  // The repair fetches every member: make sure the holders exist in
  // the guild before the command runs.
  getMember(MEMBER_ID);
  getMember(thirdId);
  const { interaction, collector } = createInteraction({
    action: "remove",
    userId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const yes = makeButton("fg-remove:yes", OTHER_ID);
  await collector.fireCollect(yes);

  assert.equal(fgRole.deleted, true);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], SECOND_FG_ROLE_ID);
  assert.equal(config.getSettings().fgMains[thirdId], undefined);
});

test("/fg cleanup repairs mains of removed roles", async () => {
  // "My FG"'s owner left the server, so cleanup deletes the role.
  // MEMBER_ID mained it and also holds "Other FG": the main repairs.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID, [SECOND_FG_ROLE_ID]: MEMBER_ID },
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess(), [SECOND_FG_ROLE_ID]: fgRoleAccess() },
      fgMains: { [MEMBER_ID]: FG_ROLE_ID },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild } = createGuild({
    roles: [fgRole, makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberRoleIds: {
      [MEMBER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID],
      [OTHER_ID]: [],
    },
    // OTHER_ID is not in the guild: the mock fetch returns a member
    // object for any id unless missingMemberIds lists it.
    missingMemberIds: [OTHER_ID],
  });
  const { interaction } = createInteraction({ action: "cleanup", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.equal(fgRole.deleted, true);
  assert.equal(config.getSettings().fgMains[MEMBER_ID], SECOND_FG_ROLE_ID);
});

// /fg top and /fg me (activity)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1_000;
/** Noon UTC today: VC credits seeded from here never cross midnight. */
const NOON_TODAY = Date.now() - (Date.now() % DAY_MS) + 12 * 60 * 60 * 1_000;
/** Channels the board tests resolve top-channel lines against. */
const BOARD_TEXT_CHANNEL_ID = "121212121212121212";
const BOARD_VC_CHANNEL_ID = "131313131313131313";

function fgRoleAccess(): GuildSettings["fgRoles"][string] {
  return { assignUserIds: [], assignRoleIds: [], shareUserIds: [], shareRoleIds: [] };
}

function embedFieldsOf(reply: Reply): Array<{ name: string; value: string }> {
  const embed = reply.embeds?.[0]?.toJSON() as
    | { fields?: Array<{ name: string; value: string }> }
    | undefined;
  return embed?.fields ?? [];
}

function embedDescriptionOf(reply: Reply): string {
  const embed = reply.embeds?.[0]?.toJSON() as { description?: string } | undefined;
  return embed?.description ?? "";
}

function embedTitleOf(reply: Reply): string {
  const embed = reply.embeds?.[0]?.toJSON() as { title?: string } | undefined;
  return embed?.title ?? "";
}

function embedAuthorOf(reply: Reply): string {
  const embed = reply.embeds?.[0]?.toJSON() as
    | { author?: { name?: string } }
    | undefined;
  return embed?.author?.name ?? "";
}

function embedThumbnailOf(reply: Reply): string {
  const embed = reply.embeds?.[0]?.toJSON() as
    | { thumbnail?: { url?: string } }
    | undefined;
  return embed?.thumbnail?.url ?? "";
}

function embedFooterOf(reply: Reply): string {
  const embed = reply.embeds?.[0]?.toJSON() as
    | { footer?: { text?: string } }
    | undefined;
  return embed?.footer?.text ?? "";
}

/** One board embed from a reply: title, description, footer. */
function boardEmbedOf(reply: Reply, index: number): {
  title?: string;
  description?: string;
  footer?: { text?: string };
} {
  return (reply.embeds?.[index]?.toJSON() as
    | { title?: string; description?: string; footer?: { text?: string } }
    | undefined) ?? {};
}

/** A postable text channel stub for /fg board setup tests. */
interface BoardPostedMessage {
  id: string;
  embeds: unknown;
  deleted: boolean;
  edits: Array<Record<string, unknown>>;
  edit: (options: Record<string, unknown>) => Promise<BoardPostedMessage>;
  delete: () => Promise<void>;
}

function makePostableChannel(id: string, name: string) {
  const posted: BoardPostedMessage[] = [];
  const byId = new Map<string, BoardPostedMessage>();
  let nextId = 1;
  const channel = {
    id,
    name,
    isTextBased: () => true,
    send: async (options: Record<string, unknown>) => {
      const message: BoardPostedMessage = {
        id: `9000000000000000${nextId++}`,
        embeds: options.embeds,
        deleted: false,
        edits: [],
        edit: async (editOptions: Record<string, unknown>) => {
          message.edits.push(editOptions);
          return message;
        },
        delete: async () => {
          message.deleted = true;
        },
      };
      byId.set(message.id, message);
      posted.push(message);
      return message;
    },
    messages: {
      fetch: async (messageId: string) => {
        const message = byId.get(messageId);
        if (!message || message.deleted) {
          throw Object.assign(new Error("Unknown Message"), { code: 10008 });
        }
        return message;
      },
    },
  };
  return { channel, posted, byId };
}

const BOARD_CHANNEL_ID = "141414141414141414";
const BOARD_CHANNEL_B_ID = "151515151515151515";

test("/fg top shows the one combined Bleed-style board: badges, both numbers, plain reset footer", async () => {
  const roleIds = Array.from({ length: 12 }, (_, i) => `6000000000000000${String(i).padStart(2, "0")}`);
  const fgRoles: GuildSettings["fgRoles"] = {};
  const fgRoleOwners: Record<string, string> = {};
  const roles = roleIds.map((roleId, i) => {
    fgRoles[roleId] = fgRoleAccess();
    fgRoleOwners[roleId] = MEMBER_ID;
    return makeRole(roleId, `Crew ${i}`, 9);
  });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const { guild } = createGuild({ roles });
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 12; i++) {
    for (let m = 0; m < i; m++) {
      activity.recordMessage(GUILD_ID, roleIds[i], MEMBER_ID, now, `top-${i}-${m}`, BOARD_TEXT_CHANNEL_ID);
    }
    if (i % 2 === 0) {
      activity.creditVc(GUILD_ID, roleIds[i], MEMBER_ID, now, now + 3_600_000, BOARD_VC_CHANNEL_ID);
    }
  }
  const { interaction, replies } = createInteraction({ action: "top" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);

  assert.equal(replies.length, 1);
  assert.equal(replies[0].ephemeral, true);
  assert.deepEqual(replies[0].allowedMentions, { parse: [] });
  assert.equal(replies[0].embeds?.length, 1);
  // No Statbot leftovers, and no trace of the old two-board layout.
  assert.doesNotMatch(JSON.stringify(replies[0]), /Top FG roles|Server Lookback|all time|Top Message Crews/);
  assert.doesNotMatch(JSON.stringify(replies[0]), /Daily Message Leaderboard|Daily Voice Leaderboard/);
  assert.doesNotMatch(JSON.stringify(replies[0]), /<t:/);

  const board = boardEmbedOf(replies[0], 0);
  assert.equal(board.title, "FG Leaderboard");
  assert.equal(board.footer?.text, "Reset in a day");
  const rows = (board.description ?? "").split("\n");
  // Divider under the title, then the top 10 crews by combined score:
  // crew i has i messages + (even ? 120 VC points : 0).
  assert.equal(rows[0], "─".repeat(24));
  assert.equal(rows.length, 11);
  assert.equal(rows[1], `🥇 <@&${roleIds[10]}> - **10** msgs · **1h**`);
  assert.equal(rows[2], `🥈 <@&${roleIds[8]}> - **8** msgs · **1h**`);
  assert.equal(rows[3], `🥉 <@&${roleIds[6]}> - **6** msgs · **1h**`);
  assert.equal(rows[6], `6️⃣ <@&${roleIds[0]}> - **0** msgs · **1h**`);
  assert.equal(rows[7], `7️⃣ <@&${roleIds[11]}> - **11** msgs · **0h**`);
  assert.equal(rows[10], `🔟 <@&${roleIds[5]}> - **5** msgs · **0h**`);
});

test("/fg top has no type option: a type string is ignored and the one board is shown", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const activity = new ActivityStore(null);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "top-type-1", BOARD_TEXT_CHANNEL_ID);

  // The old `type` option is gone from the slash command (see
  // registration.test.ts); a stray type value changes nothing.
  const { interaction, replies } = createInteraction({
    action: "top",
    strings: { type: "messages" },
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  assert.equal(replies[0].embeds?.length, 1);
  assert.equal(boardEmbedOf(replies[0], 0).title, "FG Leaderboard");
});

test("/fg top timeframe windows exclude old activity", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 5; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, `top-tf-today-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  // 40 days ago is outside every window: past the Monday of this
  // week, and past the 1st of this month (no month has 40 days).
  for (let i = 0; i < 7; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now - 40 * DAY_MS, `top-tf-old-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  const footers = {
    daily: "Reset in a day",
    weekly: "Reset in a week",
    monthly: "Reset in a month",
  } as const;
  for (const timeframe of ["daily", "weekly", "monthly"] as const) {
    const { interaction, replies } = createInteraction({
      action: "top",
      strings: { timeframe },
    });
    await handleFgCommand(withGuild(guild, interaction), config.store, activity);
    const board = boardEmbedOf(replies[0], 0);
    assert.equal(board.title, "FG Leaderboard");
    assert.equal(board.footer?.text, footers[timeframe]);
    assert.match(
      board.description ?? "",
      new RegExp(`^─{24}\n🥇 <@&${FG_ROLE_ID}> - \\*\\*5\\*\\* msgs · \\*\\*0h\\*\\*$`),
    );
  }
});

test("/fg top counts use commas and compact hours", async () => {
  const roleB = "600000000000000099";
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: fgRoleAccess(),
        [roleB]: fgRoleAccess(),
      },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [roleB]: MEMBER_ID },
    }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "Crew A", 9), makeRole(roleB, "Crew B", 9)],
  });
  const activity = new ActivityStore(null);
  for (let i = 0; i < 1510; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, `top-comma-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  activity.creditVc(GUILD_ID, roleB, MEMBER_ID, NOON_TODAY, NOON_TODAY + 5_400_000, BOARD_VC_CHANNEL_ID);
  const { interaction, replies } = createInteraction({ action: "top" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const rows = (boardEmbedOf(replies[0], 0).description ?? "").split("\n");
  assert.equal(rows[1], `🥇 <@&${FG_ROLE_ID}> - **1,510** msgs · **0h**`);
  assert.equal(rows[2], `🥈 <@&${roleB}> - **0** msgs · **1.5h**`);
});

test("/fg top with no activity shows 'No activity yet.' on the one board", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild } = createGuild({ roles: [makeRole(FG_ROLE_ID, "My FG", 9)] });
  const activity = new ActivityStore(null);
  const { interaction, replies } = createInteraction({ action: "top" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].embeds?.length, 1);
  assert.equal(boardEmbedOf(replies[0], 0).title, "FG Leaderboard");
  assert.equal(boardEmbedOf(replies[0], 0).description, "No activity yet.");
  assert.equal(boardEmbedOf(replies[0], 0).footer?.text, "Reset in a day");
});

test("/fg top renders the single custom emote list, defaults otherwise", async () => {
  const roleB = "600000000000000099";
  const roleC = "600000000000000098";
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: fgRoleAccess(),
        [roleB]: fgRoleAccess(),
        [roleC]: fgRoleAccess(),
      },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [roleB]: MEMBER_ID, [roleC]: MEMBER_ID },
      // One list for the one board: custom 1st + 2nd, blank 3rd = default.
      boardEmotes: ["<:gold:111111111111111111>", "🔥", ""],
    }),
  );
  const { guild } = createGuild({
    roles: [
      makeRole(FG_ROLE_ID, "Crew A", 9),
      makeRole(roleB, "Crew B", 9),
      makeRole(roleC, "Crew C", 9),
    ],
  });
  const activity = new ActivityStore(null);
  for (let i = 0; i < 3; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, `top-emote-a-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  for (let i = 0; i < 2; i++) {
    activity.recordMessage(GUILD_ID, roleB, MEMBER_ID, NOON_TODAY, `top-emote-b-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  activity.recordMessage(GUILD_ID, roleC, MEMBER_ID, NOON_TODAY, "top-emote-c-0", BOARD_TEXT_CHANNEL_ID);
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, NOON_TODAY + 1_800_000, BOARD_VC_CHANNEL_ID);
  activity.creditVc(GUILD_ID, roleB, MEMBER_ID, NOON_TODAY, NOON_TODAY + 1_200_000, BOARD_VC_CHANNEL_ID);
  activity.creditVc(GUILD_ID, roleC, MEMBER_ID, NOON_TODAY, NOON_TODAY + 600_000, BOARD_VC_CHANNEL_ID);
  const { interaction, replies } = createInteraction({ action: "top" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const rows = (boardEmbedOf(replies[0], 0).description ?? "").split("\n");
  assert.equal(rows[1], `<:gold:111111111111111111> <@&${FG_ROLE_ID}> - **3** msgs · **0.5h**`);
  assert.equal(rows[2], `🔥 <@&${roleB}> - **2** msgs · **0.3h**`);
  // 600 s of voice is 0.166…h — the compact display floors, so it
  // reads 0.1h, never the rounded-up 0.2h.
  assert.equal(rows[3], `🥉 <@&${roleC}> - **1** msg · **0.1h**`);
});

// /fg board setup / off (slash)
// ---------------------------------------------------------------------------

test("/fg board setup posts one board, stores its id, and confirms", async () => {
  const { channel, posted } = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild } = createGuild({
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    channels: [channel as never],
  });
  const { interaction, defers, editReplies } = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channels: { channel: BOARD_CHANNEL_ID },
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(defers.length, 1);
  assert.equal(posted.length, 1);
  assert.equal(editReplies.length, 1);
  assert.match(replyTextOf(editReplies[0]), new RegExp(`leaderboard posted in <#${BOARD_CHANNEL_ID}>`));
  assert.match(replyTextOf(editReplies[0]), /30 seconds/);
  const settings = config.getSettings();
  assert.equal(settings.fgBoardEnabled, true);
  assert.equal(settings.fgBoardChannelId, BOARD_CHANNEL_ID);
  assert.equal(settings.fgBoardMessageId, posted[0].id);
  // No timeframe on setup defaults to weekly.
  assert.equal(settings.fgBoardTimeframe, "weekly");
  assert.equal((posted[0].embeds as EmbedBuilder[])[0].toJSON().footer?.text, "Reset in a week");
  // The posted message is the weekly board.
  assert.equal((posted[0].embeds as EmbedBuilder[])[0].toJSON().title, "FG Leaderboard");
});

test("/fg board setup with an explicit timeframe stores and posts that window", async () => {
  const { channel, posted } = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild } = createGuild({
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    channels: [channel as never],
  });
  const { interaction, editReplies } = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channels: { channel: BOARD_CHANNEL_ID },
    strings: { timeframe: "monthly" },
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(posted.length, 1);
  assert.equal(config.getSettings().fgBoardTimeframe, "monthly");
  assert.equal((posted[0].embeds as EmbedBuilder[])[0].toJSON().footer?.text, "Reset in a month");
  assert.match(replyTextOf(editReplies[0]), /monthly/);
});

test("/fg board setup with no timeframe keeps the stored one", async () => {
  const { channel, posted } = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const second = makePostableChannel(BOARD_CHANNEL_B_ID, "boards-2");
  const config = createStore(makeSettings());
  const { guild } = createGuild({
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
    channels: [channel as never, second.channel as never],
  });
  const activity = new ActivityStore(null);
  const setupDaily = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channels: { channel: BOARD_CHANNEL_ID },
    strings: { timeframe: "daily" },
  });
  await handleFgCommand(withGuild(guild, setupDaily.interaction), config.store, activity);
  assert.equal(config.getSettings().fgBoardTimeframe, "daily");
  const setupAgain = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channels: { channel: BOARD_CHANNEL_B_ID },
  });
  await handleFgCommand(withGuild(guild, setupAgain.interaction), config.store, activity);
  assert.equal(config.getSettings().fgBoardTimeframe, "daily");
  assert.equal(
    (second.posted[0].embeds as EmbedBuilder[])[0].toJSON().footer?.text,
    "Reset in a day",
  );
  assert.equal(posted.length, 1);
});

test("/fg board setup with no channel posts in the current channel", async () => {
  const { channel, posted } = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const { guild } = createGuild({
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
    channels: [channel as never],
  });
  const { interaction, editReplies } = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channelId: BOARD_CHANNEL_ID,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(posted.length, 1);
  assert.equal(config.getSettings().fgBoardChannelId, BOARD_CHANNEL_ID);
  assert.match(replyTextOf(editReplies[0]), /leaderboard posted/);
});

test("/fg board setup in another channel moves the board", async () => {
  const first = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const second = makePostableChannel(BOARD_CHANNEL_B_ID, "boards-2");
  const config = createStore(makeSettings());
  const { guild } = createGuild({
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
    channels: [first.channel as never, second.channel as never],
  });
  const activity = new ActivityStore(null);
  const setupA = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channels: { channel: BOARD_CHANNEL_ID },
  });
  await handleFgCommand(withGuild(guild, setupA.interaction), config.store, activity);
  assert.equal(first.posted.length, 1);
  const setupB = createInteraction({
    group: "board",
    action: "setup",
    isAdmin: true,
    channels: { channel: BOARD_CHANNEL_B_ID },
  });
  await handleFgCommand(withGuild(guild, setupB.interaction), config.store, activity);
  assert.equal(second.posted.length, 1);
  assert.equal(first.posted.every((message) => message.deleted), true);
  assert.equal(config.getSettings().fgBoardChannelId, BOARD_CHANNEL_B_ID);
  assert.equal(config.getSettings().fgBoardMessageId, second.posted[0].id);
});

test("/fg board off stops the refresh and leaves the posted board in place", async () => {
  const { channel, posted } = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: BOARD_CHANNEL_ID,
      fgBoardMessageId: "900000000000000001",
    }),
  );
  const { guild } = createGuild({
    memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] },
    channels: [channel as never],
  });
  const { interaction, editReplies } = createInteraction({
    group: "board",
    action: "off",
    isAdmin: true,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(config.getSettings().fgBoardEnabled, false);
  assert.equal(posted.length, 0);
  assert.match(replyTextOf(editReplies[0]), /leaderboard is off.*left in place/);
});

test("/fg board setup by a non-admin is silently ignored", async () => {
  const { channel, posted } = makePostableChannel(BOARD_CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    channels: [channel as never],
  });
  const { interaction, replies, defers, deletes } = createInteraction({
    group: "board",
    action: "setup",
    canManageServer: false,
    channels: { channel: BOARD_CHANNEL_ID },
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(posted.length, 0);
  assert.equal(replies.length, 0);
  assert.equal(defers.length, 1);
  assert.equal(deletes.length, 1);
  assert.equal(config.getSettings().fgBoardEnabled, false);
});

// /fg board emotes (slash modal + submit)
// ---------------------------------------------------------------------------

function makeModalSubmit(
  customId: string,
  value: string,
  guild: unknown,
) {
  const replies: Reply[] = [];
  const interaction = {
    customId,
    guild,
    fields: { getTextInputValue: (_id: string) => value },
    reply: async (reply: Reply) => {
      replies.push(reply);
    },
    replied: false,
    deferred: false,
  } as unknown as ModalSubmitInteraction;
  return { interaction, replies };
}

test("/fg board emotes opens the modal, prefilled with the current emotes", async () => {
  const config = createStore(
    makeSettings({
      boardEmotes: ["<:gold:111111111111111111>", "🔥"],
    }),
  );
  const { guild } = createGuild({ memberRoleIds: { [MEMBER_ID]: [ADMIN_ROLE_IDS[0]] } });
  const { interaction, shownModals } = createInteraction({
    group: "board",
    action: "emotes",
    isAdmin: true,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(shownModals.length, 1);
  const modal = shownModals[0].toJSON() as {
    custom_id: string;
    title: string;
    components: Array<{
      components: Array<{
        custom_id: string;
        label: string;
        placeholder: string;
        value?: string;
        required: boolean;
      }>;
    }>;
  };
  assert.equal(modal.custom_id, "fg-board-emotes");
  assert.equal(modal.title, "FG Leaderboard Emotes");
  const input = modal.components[0].components[0];
  assert.equal(input.custom_id, "fg-board-emotes-input");
  assert.equal(input.value, "<:gold:111111111111111111>\n🔥");
  assert.match(input.placeholder, /One emoji per line/);
  assert.match(input.placeholder, /server Wild is in/);
  assert.equal(input.required, false);
});

test("/fg board emotes by a non-admin is silently ignored", async () => {
  const config = createStore(makeSettings());
  const { guild } = createGuild({});
  const { interaction, shownModals, defers, deletes } = createInteraction({
    group: "board",
    action: "emotes",
    canManageServer: false,
  });
  await handleFgCommand(withGuild(guild, interaction), config.store, new ActivityStore(null));
  assert.equal(shownModals.length, 0);
  assert.equal(defers.length, 1);
  assert.equal(deletes.length, 1);
});

test("board emotes submit saves 10 lines, custom and Unicode mixed", async () => {
  const config = createStore(makeSettings());
  const { guild } = createGuild({});
  const value = [
    "<:one:111111111111111111>",
    "<a:two:222222222222222222>",
    "🔥",
    "",
    "⭐",
    "4️⃣",
    "👑",
    "💎",
    "🚀",
    "🎉",
  ].join("\n");
  const { interaction, replies } = makeModalSubmit("fg-board-emotes", value, guild);
  await handleBoardEmotesSubmit(interaction, config.store);
  assert.equal(replies.length, 1);
  assert.match(replyTextOf(replies[0]), /Leaderboard emotes saved/);
  assert.deepEqual(config.getSettings().boardEmotes, [
    "<:one:111111111111111111>",
    "<a:two:222222222222222222>",
    "🔥",
    "",
    "⭐",
    "4️⃣",
    "👑",
    "💎",
    "🚀",
    "🎉",
  ]);
});

test("board emotes submit with fewer lines saves just those; empty resets", async () => {
  const config = createStore(
    makeSettings({
      boardEmotes: ["<:old:111111111111111111>", "🔥"],
    }),
  );
  const { guild } = createGuild({});
  const short = makeModalSubmit("fg-board-emotes", "⭐\n", guild);
  await handleBoardEmotesSubmit(short.interaction, config.store);
  assert.deepEqual(config.getSettings().boardEmotes, ["⭐"]);
  const reset = makeModalSubmit("fg-board-emotes", "", guild);
  await handleBoardEmotesSubmit(reset.interaction, config.store);
  assert.deepEqual(config.getSettings().boardEmotes, []);
  assert.match(replyTextOf(reset.replies[0]), /reset to the defaults/);
});

test("board emotes submit with a bad line names the line and saves nothing", async () => {
  const config = createStore(
    makeSettings({
      boardEmotes: ["<:old:111111111111111111>"],
    }),
  );
  const { guild } = createGuild({});
  const before = config.getSaveCount();
  const bad = makeModalSubmit("fg-board-emotes", "🔥\nhello\n⭐", guild);
  await handleBoardEmotesSubmit(bad.interaction, config.store);
  assert.match(replyTextOf(bad.replies[0]), /Line 2 isn't a single emoji/);
  assert.match(replyTextOf(bad.replies[0]), /nothing was saved/);
  assert.equal(config.getSaveCount(), before);
  assert.deepEqual(config.getSettings().boardEmotes, ["<:old:111111111111111111>"]);
});

test("board emotes submit with 11 lines is rejected at line 11", async () => {
  const config = createStore(makeSettings());
  const { guild } = createGuild({});
  const value = Array.from({ length: 11 }, () => "🔥").join("\n");
  const { interaction, replies } = makeModalSubmit("fg-board-emotes", value, guild);
  await handleBoardEmotesSubmit(interaction, config.store);
  assert.match(replyTextOf(replies[0]), /Line 11 isn't a single emoji/);
  assert.deepEqual(config.getSettings().boardEmotes, []);
});

test("board emotes submit replaces the single list", async () => {
  const config = createStore(
    makeSettings({
      boardEmotes: ["🔊"],
    }),
  );
  const { guild } = createGuild({});
  const { interaction } = makeModalSubmit("fg-board-emotes", "⭐", guild);
  await handleBoardEmotesSubmit(interaction, config.store);
  assert.deepEqual(config.getSettings().boardEmotes, ["⭐"]);
});

// /fg me: small paged card, one page per window
// ---------------------------------------------------------------------------

/** Button labels + disabled flags of a reply's first action row. */
function replyButtonsOf(reply: Reply): Array<{
  label?: string;
  disabled?: boolean;
  customId?: string;
}> {
  const row = reply.components?.[0]?.toJSON() as
    | { components?: Array<{ label?: string; disabled?: boolean; custom_id?: string }> }
    | undefined;
  return (row?.components ?? []).map((button) => ({
    label: button.label,
    disabled: button.disabled,
    customId: button.custom_id,
  }));
}

/** Field names of a reply's first embed, in order. */
function replyFieldNamesOf(reply: Reply): string[] {
  return embedFieldsOf(reply).map((field) => field.name);
}

function seedMeActivity(
  activity: ActivityStore,
  now: number,
): void {
  const seedMessages = (daysAgo: number, count: number) => {
    for (let i = 0; i < count; i++) {
      activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now - daysAgo * DAY_MS, `me-${daysAgo}-${i}`, BOARD_TEXT_CHANNEL_ID);
    }
  };
  seedMessages(0, 2);
  seedMessages(5, 3);
  seedMessages(20, 4);
  seedMessages(40, 5);
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, now + 120_000, BOARD_VC_CHANNEL_ID);
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now - 3 * DAY_MS, now - 3 * DAY_MS + 3_600_000, BOARD_VC_CHANNEL_ID);
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now - 20 * DAY_MS, now - 20 * DAY_MS + 7_200_000, BOARD_VC_CHANNEL_ID);
}

test("/fg me opens on the 1d page with the role, avatar, and window footer", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
    channels: [
      { id: BOARD_TEXT_CHANNEL_ID, name: "general" },
      { id: BOARD_VC_CHANNEL_ID, name: "lounge" },
    ],
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  seedMeActivity(activity, NOON_TODAY);

  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);

  assert.equal(replies.length, 1);
  assert.equal(replies[0].ephemeral, true);
  // The card is titled with the FG role; the author line is the member.
  assert.equal(embedTitleOf(replies[0]), "My FG");
  assert.equal(embedAuthorOf(replies[0]), "Alex");
  assert.match(embedThumbnailOf(replies[0]), /222222222222222222/);
  assert.equal(embedFooterOf(replies[0]), "1d — Page 1/3");
  // Exactly three fields, and nothing else: no Created/Joined, no
  // Top Channels, no Charts, no Server Ranks, no lookback footer.
  assert.deepEqual(replyFieldNamesOf(replies[0]), [
    "Messages",
    "Voice Activity",
    "Rank in crew (all-time)",
  ]);
  assert.doesNotMatch(JSON.stringify(replies[0]), /Created On|Joined On|Top Channels|Charts|Server Lookback|▁|▂/);
  assert.doesNotMatch(JSON.stringify(embedFieldsOf(replies[0])), /<#|<@/);
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  assert.equal(value("Messages"), "2 messages");
  assert.equal(value("Voice Activity"), "0h");
  assert.equal(value("Rank in crew (all-time)"), "#1 of 1");
  // Page 1 has only Next.
  assert.deepEqual(
    replyButtonsOf(replies[0]).map((button) => button.label),
    ["Next"],
  );
});

test("/fg me pages flip with Prev/Next and show each window's numbers", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  seedMeActivity(activity, NOON_TODAY);

  const { interaction, replies, collector } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fieldsOf = (reply: Reply) => {
    const fields = embedFieldsOf(reply);
    return (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  };

  const next = makeButton(`fg-me:${MEMBER_ID}:next`, MEMBER_ID);
  await collector.fireCollect(next);
  assert.equal(next.updates.length, 1);
  assert.equal(embedFooterOf(next.updates[0]), "7d — Page 2/3");
  assert.equal(fieldsOf(next.updates[0])("Messages"), "5 messages");
  assert.equal(fieldsOf(next.updates[0])("Voice Activity"), "1h");
  assert.deepEqual(
    replyButtonsOf(next.updates[0]).map((button) => button.label),
    ["Prev", "Next"],
  );

  const nextAgain = makeButton(`fg-me:${MEMBER_ID}:next`, MEMBER_ID);
  await collector.fireCollect(nextAgain);
  assert.equal(embedFooterOf(nextAgain.updates[0]), "14d — Page 3/3");
  assert.equal(fieldsOf(nextAgain.updates[0])("Messages"), "5 messages");
  assert.equal(fieldsOf(nextAgain.updates[0])("Voice Activity"), "1h");
  assert.deepEqual(
    replyButtonsOf(nextAgain.updates[0]).map((button) => button.label),
    ["Prev"],
  );

  const prev = makeButton(`fg-me:${MEMBER_ID}:prev`, MEMBER_ID);
  await collector.fireCollect(prev);
  assert.equal(embedFooterOf(prev.updates[0]), "7d — Page 2/3");
  assert.equal(fieldsOf(prev.updates[0])("Messages"), "5 messages");
});

test("/fg me Rank in crew is all-time on every page and never resets", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  getMember(OTHER_ID);
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  // OTHER banked 10 messages 10 days ago; MEMBER has 3 today.
  // All-time OTHER (10) beats MEMBER (3), so MEMBER is #2 of 2 on
  // every page — even the 1d page, where OTHER has no activity.
  for (let i = 0; i < 10; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, now - 10 * DAY_MS, `wrank-other-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  for (let i = 0; i < 3; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, `wrank-me-${i}`, BOARD_TEXT_CHANNEL_ID);
  }

  const { interaction, replies, collector } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fieldsOf = (reply: Reply) => {
    const fields = embedFieldsOf(reply);
    return (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  };
  // 1d: only MEMBER has activity in the window, but the rank is
  // all-time, so OTHER's old messages still count against them.
  assert.equal(embedFooterOf(replies[0]), "1d — Page 1/3");
  assert.equal(fieldsOf(replies[0])("Messages"), "3 messages");
  assert.equal(fieldsOf(replies[0])("Rank in crew (all-time)"), "#2 of 2");

  const next = makeButton(`fg-me:${MEMBER_ID}:next`, MEMBER_ID);
  await collector.fireCollect(next);
  // 7d: same all-time rank, even though OTHER's messages are
  // still outside the window.
  assert.equal(embedFooterOf(next.updates[0]), "7d — Page 2/3");
  assert.equal(fieldsOf(next.updates[0])("Rank in crew (all-time)"), "#2 of 2");

  const nextAgain = makeButton(`fg-me:${MEMBER_ID}:next`, MEMBER_ID);
  await collector.fireCollect(nextAgain);
  // 14d: same rank again — it never resets.
  assert.equal(embedFooterOf(nextAgain.updates[0]), "14d — Page 3/3");
  assert.equal(fieldsOf(nextAgain.updates[0])("Messages"), "3 messages");
  assert.equal(fieldsOf(nextAgain.updates[0])("Rank in crew (all-time)"), "#2 of 2");
});

test("/fg me pager rejects another user's button press", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  const { interaction, collector } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);

  const stranger = makeButton(`fg-me:${MEMBER_ID}:next`, OTHER_ID);
  await collector.fireCollect(stranger);
  assert.equal(stranger.updates.length, 0);
  assert.equal(stranger.replies.length, 1);
  assert.match(replyTextOf(stranger.replies[0]), /isn't for you/);
});

test("/fg me pager timeout disables the buttons and leaves the last page visible", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  seedMeActivity(activity, NOON_TODAY);

  const { interaction, collector, offerEdits } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const next = makeButton(`fg-me:${MEMBER_ID}:next`, MEMBER_ID);
  await collector.fireCollect(next);
  assert.equal(embedFooterOf(next.updates[0]), "7d — Page 2/3");
  await collector.fireEnd("time");
  assert.equal(offerEdits.length, 1);
  // The timeout edit only disables the buttons — the last page's
  // embed is untouched, so the page stays visible.
  assert.equal(offerEdits[0].embeds, undefined);
  const buttons = replyButtonsOf(offerEdits[0]);
  assert.deepEqual(
    buttons.map((button) => button.label),
    ["Prev", "Next"],
  );
  assert.ok(buttons.every((button) => button.disabled === true));
});

test("/fg me formats big counts with commas and hours compact", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 1510; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, `me-k-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, now + 21_600_000, BOARD_VC_CHANNEL_ID);
  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  assert.equal(value("Messages"), "1,510 messages");
  assert.equal(value("Voice Activity"), "6h");
});

test("/fg me says '1 message' for a single message", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "me-one-1", BOARD_TEXT_CHANNEL_ID);
  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  assert.equal(value("Messages"), "1 message");
  assert.equal(value("Voice Activity"), "0h");
});

test("/fg me @user shows that person's board, ranked against everyone", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
    channels: [{ id: BOARD_TEXT_CHANNEL_ID, name: "general" }],
  });
  getMember(MEMBER_ID);
  getMember(OTHER_ID);
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 10; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, `rank-me-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  for (let i = 0; i < 3; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, now, `rank-other-${i}`, BOARD_TEXT_CHANNEL_ID);
  }
  const { interaction, replies } = createInteraction({ action: "me", memberId: OTHER_ID });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);

  assert.equal(embedTitleOf(replies[0]), "My FG");
  assert.equal(embedAuthorOf(replies[0]), "Sam");
  assert.equal(embedFooterOf(replies[0]), "1d — Page 1/3");
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  assert.equal(value("Rank in crew (all-time)"), "#2 of 2");
  assert.equal(value("Messages"), "3 messages");
  assert.equal(value("Voice Activity"), "0h");
  assert.doesNotMatch(JSON.stringify(fields), /<#|<@/);
});

test("/fg me errors plainly when the person holds no FG role", async () => {
  const config = createStore(makeSettings());
  const { guild, getMember } = createGuild({ roles: [] });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  assert.match(replyTextOf(replies[0]), /don't have an FG role yet/i);

  const other = createInteraction({ action: "me", memberId: OTHER_ID });
  getMember(OTHER_ID);
  await handleFgCommand(withGuild(guild, other.interaction), config.store, activity);
  assert.match(replyTextOf(other.replies[0]), /don't have an FG role to track/i);
});

test("/fg me with no activity shows zeros and no rank yet", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  assert.deepEqual(replyFieldNamesOf(replies[0]), [
    "Messages",
    "Voice Activity",
    "Rank in crew (all-time)",
  ]);
  assert.equal(value("Rank in crew (all-time)"), "Not ranked yet");
  assert.equal(value("Messages"), "0 messages");
  assert.equal(value("Voice Activity"), "0h");
});

// ---------------------------------------------------------------------------
// Cross-role sharing: an FG owner can only share their own role
// ---------------------------------------------------------------------------

function twoFgSettings(extra: Partial<GuildSettings> = {}): GuildSettings {
  return makeSettings({
    fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID, [SECOND_FG_ROLE_ID]: OTHER_ID },
    fgRoles: {
      [FG_ROLE_ID]: fgRoleAccess(),
      [SECOND_FG_ROLE_ID]: fgRoleAccess(),
    },
    ...extra,
  });
}

test("/fg auth add refuses to authorise an FG owner for someone else's role", async () => {
  const config = createStore(twoFgSettings());
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
  });
  // MEMBER_ID owns "My FG" and auth-adds OTHER_ID (who owns "Other FG")
  // for it — refused, even though OTHER_ID owns a role.
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(
    replyTextOf(replies[0]),
    /already owns their own FG role, so they can't be authorised to share someone else's/i,
  );
  assert.deepEqual(config.getSettings().fgRoleSharers, {});
});

test("/fg auth add still works for someone who owns no FG role", async () => {
  const config = createStore(twoFgSettings());
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
  });
  // THIRD_ID owns no FG role: authorising them for "My FG" is fine.
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: "888888888888888888",
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /can now share/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: ["888888888888888888"],
  });
});

test("/fg auth list hides a sharer who now owns a different FG role", async () => {
  const config = createStore(
    twoFgSettings({ fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] } }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
  });
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "list",
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const embed = replies[0].embeds?.[0].toJSON();
  const value = embed?.fields?.[0]?.value ?? "";
  assert.ok(value.startsWith("Owner: Alex"));
  assert.doesNotMatch(value, /Sam/);
  // The listing is not mutated by the read.
  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: [OTHER_ID] });
});

test("/fg cleanup prunes authorisations for FG owners sharing someone else's role", async () => {
  const config = createStore(
    twoFgSettings({ fgRoleSharers: { [FG_ROLE_ID]: [OTHER_ID] } }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const otherRole = makeRole(SECOND_FG_ROLE_ID, "Other FG", 8);
  const { guild } = createGuild({ roles: [fgRole, otherRole] });
  const { interaction, editReplies } = createInteraction({ action: "cleanup", userId: OWNER_ID });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // Neither role is deleted — only the stale authorisation goes.
  assert.equal(fgRole.deleted, false);
  assert.equal(otherRole.deleted, false);
  assert.deepEqual(config.getSettings().fgRoleSharers, {});
  assert.match(replyTextOf(editReplies[0]), /1 authorisation/i);
});

test("a stale share authorisation cannot complete the accept", async () => {
  // Alex is listed to share "My FG" and owns nothing, so the offer
  // goes out. Before the target accepts, Alex becomes the owner of
  // "Other FG" — the accept re-check must now refuse.
  const config = createStore(
    makeSettings({
      fgRoleOwners: {},
      fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
      fgRoles: {
        [FG_ROLE_ID]: fgRoleAccess(),
        [SECOND_FG_ROLE_ID]: fgRoleAccess(),
      },
    }),
  );
  const fgRole = makeRole(FG_ROLE_ID, "My FG", 9);
  const { guild, addedByMember } = createGuild({
    roles: [fgRole, makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
  });
  const { interaction, collector } = createInteraction({
    action: "share",
    memberId: OTHER_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  await config.store.set(GUILD_ID, {
    ...config.getSettings(),
    fgRoleOwners: { [SECOND_FG_ROLE_ID]: MEMBER_ID },
  });

  const approve = makeButton("fg-share:approve", OTHER_ID);
  await collector.fireCollect(approve);

  assert.deepEqual(addedByMember.get(OTHER_ID), []);
  assert.equal(approve.updates.length, 1);
  assert.match(
    buttonTextOf(approve),
    /no longer has share access/i,
  );
});

// One-role authorisation + the 5-sharer cap (Part A)
// ---------------------------------------------------------------------------

/** A member who owns no FG role and is authorised for "Other FG". */
const MOVE_TARGET_ID = "121212121212121212";
const MOVE_TARGET_NAME = "Casey";

function moveTargetSettings(extra: Partial<GuildSettings> = {}): GuildSettings {
  return twoFgSettings({
    fgRoleSharers: { [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID] },
    ...extra,
  });
}

function moveGuild() {
  return createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberDisplayNames: { [MOVE_TARGET_ID]: MOVE_TARGET_NAME },
  });
}

test("/fg auth add to a target authed elsewhere shows the move confirm", async () => {
  const config = createStore(moveTargetSettings());
  const { guild } = moveGuild();
  const { interaction, replies, collector, offerEdits } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  // The confirm embed, not a direct add: nothing has changed yet.
  assert.equal(replies.length, 1);
  const embed = replies[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, "Move authorisation?");
  assert.match(embed.description ?? "", /Casey is already authorised to share Other FG/i);
  assert.match(embed.description ?? "", /authorise them for My FG instead/i);
  const row = replies[0].components?.[0]?.toJSON() as {
    components?: Array<{ custom_id?: string; label?: string }>;
  };
  assert.deepEqual(
    (row.components ?? []).map((button) => button.custom_id),
    ["fg-auth-move:yes", "fg-auth-move:no"],
  );
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
  assert.equal(offerEdits.length, 0);
  assert.ok(collector);
});

test("/fg auth add move confirm Yes moves the authorisation", async () => {
  const config = createStore(moveTargetSettings());
  const { guild } = moveGuild();
  const { interaction, collector } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const yes = makeButton("fg-auth-move:yes", MEMBER_ID);
  await collector.fireCollect(yes);

  assert.match(buttonTextOf(yes), /Casey can now share My FG/i);
  assert.match(buttonTextOf(yes), /no longer authorised to share Other FG/i);
  // Old listing gone (empty lists are dropped), new listing present.
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
});

test("/fg auth add move confirm No leaves everything unchanged", async () => {
  const config = createStore(moveTargetSettings());
  const { guild } = moveGuild();
  const { interaction, collector } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const no = makeButton("fg-auth-move:no", MEMBER_ID);
  await collector.fireCollect(no);

  assert.match(buttonTextOf(no), /still authorised to share Other FG/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
});

test("/fg auth add move confirm timeout leaves everything unchanged", async () => {
  const config = createStore(moveTargetSettings());
  const { guild } = moveGuild();
  const { interaction, collector, offerEdits } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  await collector.fireEnd("time");

  assert.equal(offerEdits.length, 1);
  const edit = offerEdits[0].embeds?.[0]?.toJSON() as { description?: string };
  assert.match(edit.description ?? "", /expired.*nothing changed/i);
  const row = offerEdits[0].components?.[0]?.toJSON() as {
    components?: Array<{ disabled?: boolean }>;
  };
  assert.ok((row.components ?? []).every((button) => button.disabled));
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
});

test("/fg auth add move confirm rejects another user's button press", async () => {
  const config = createStore(moveTargetSettings());
  const { guild } = moveGuild();
  const { interaction, collector } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  const stranger = makeButton("fg-auth-move:yes", OTHER_ID);
  await collector.fireCollect(stranger);
  assert.equal(stranger.replies.length, 1);
  const replyEmbed = stranger.replies[0].embeds?.[0]?.toJSON() as {
    description?: string;
  };
  assert.match(replyEmbed.description ?? "", /isn't for you/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID],
  });

  // The confirmation is still open for the caller afterwards.
  const yes = makeButton("fg-auth-move:yes", MEMBER_ID);
  await collector.fireCollect(yes);
  assert.match(buttonTextOf(yes), /Casey can now share My FG/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
});

test("/fg auth add direct add still works when the target is authed nowhere", async () => {
  const config = createStore(twoFgSettings());
  const { guild } = moveGuild();
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /Casey can now share My FG/i);
  assert.equal(replies[0].components, undefined);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
});

const CAP_IDS = [
  "100000000000000001",
  "100000000000000002",
  "100000000000000003",
  "100000000000000004",
  "100000000000000005",
  "100000000000000006",
];

test("/fg auth add refuses a role with 5 authorised sharers", async () => {
  const config = createStore(
    twoFgSettings({ fgRoleSharers: { [FG_ROLE_ID]: CAP_IDS.slice(0, 5) } }),
  );
  const { guild } = moveGuild();
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /My FG already has 5 authorised sharers/i);
  assert.match(replyTextOf(replies[0]), /Remove one first/i);
  assert.equal(replies[0].components, undefined);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: CAP_IDS.slice(0, 5),
  });
});

test("/fg auth add to a role with 4 sharers succeeds and makes 5", async () => {
  const config = createStore(
    twoFgSettings({ fgRoleSharers: { [FG_ROLE_ID]: CAP_IDS.slice(0, 4) } }),
  );
  const { guild } = moveGuild();
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /Casey can now share My FG/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [...CAP_IDS.slice(0, 4), MOVE_TARGET_ID],
  });
});

test("/fg auth add cap refusal happens before the move-confirm buttons", async () => {
  // The role is full AND the target is authed elsewhere: the plain
  // cap error wins — no confirm embed, no buttons.
  const config = createStore(
    moveTargetSettings({ fgRoleSharers: { [FG_ROLE_ID]: CAP_IDS.slice(0, 5), [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID] } }),
  );
  const { guild } = moveGuild();
  const { interaction, replies } = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });

  await handleFgCommand(withGuild(guild, interaction), config.store);

  assert.match(replyTextOf(replies[0]), /already has 5 authorised sharers/i);
  assert.doesNotMatch(replyTextOf(replies[0]), /already authorised to share Other FG/i);
  assert.equal(replies[0].components, undefined);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: CAP_IDS.slice(0, 5),
    [SECOND_FG_ROLE_ID]: [MOVE_TARGET_ID],
  });
});

test("/fg auth list still shows 6 grandfathered sharers, and a 7th add is blocked", async () => {
  const config = createStore(
    twoFgSettings({ fgRoleSharers: { [FG_ROLE_ID]: CAP_IDS } }),
  );
  const { guild } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberDisplayNames: Object.fromEntries(
      CAP_IDS.map((id, i) => [id, `Sharer${i + 1}`]),
    ),
  });
  const list = createInteraction({ group: "auth", action: "list" });
  await handleFgCommand(withGuild(guild, list.interaction), config.store);
  const embed = list.replies[0].embeds?.[0]?.toJSON() as {
    fields?: Array<{ value?: string }>;
  };
  const value = embed?.fields?.[0]?.value ?? "";
  for (let i = 1; i <= 6; i++) {
    assert.match(value, new RegExp(`Sharer${i}`));
  }

  // The grandfathered list is left alone, but no new adds until
  // the role is back under 5.
  const add = createInteraction({
    group: "auth",
    action: "add",
    memberId: MOVE_TARGET_ID,
  });
  await handleFgCommand(withGuild(guild, add.interaction), config.store);
  assert.match(replyTextOf(add.replies[0]), /already has 5 authorised sharers/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, { [FG_ROLE_ID]: CAP_IDS });
});

test("/fg me shows the owned FG role when the member holds two", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess(), [SECOND_FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [SECOND_FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 3; i++) {
    activity.recordMessage(GUILD_ID, SECOND_FG_ROLE_ID, MEMBER_ID, now, `me-owned-${i}`);
  }
  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  // The board is for the owned role ("Other FG"), not the first held.
  assert.equal(embedTitleOf(replies[0]), "Other FG");
  assert.equal(value("Messages"), "3 messages");
  assert.equal(value("Rank in crew (all-time)"), "#1 of 1");
});

test("/fg me shows the lowest held FG role when the member owns none", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess(), [SECOND_FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [SECOND_FG_ROLE_ID]: OTHER_ID },
    }),
  );
  const { guild, getMember } = createGuild({
    roles: [makeRole(FG_ROLE_ID, "My FG", 9), makeRole(SECOND_FG_ROLE_ID, "Other FG", 8)],
    memberRoleIds: { [MEMBER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID] },
  });
  getMember(MEMBER_ID);
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 2; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, now, `me-lowest-${i}`);
  }
  const { interaction, replies } = createInteraction({ action: "me" });
  await handleFgCommand(withGuild(guild, interaction), config.store, activity);
  const fields = embedFieldsOf(replies[0]);
  const value = (name: string) => fields.find((field) => field.name === name)?.value ?? "";
  // FG_ROLE_ID ("555...") is lower than SECOND_FG_ROLE_ID ("777...").
  assert.equal(embedTitleOf(replies[0]), "My FG");
  assert.equal(value("Messages"), "2 messages");
});

