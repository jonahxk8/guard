import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { ChannelType, Message, PermissionFlagsBits } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { handlePrefixMessage, parsePrefixMessage } from "./prefix.js";
import { ActivityStore } from "./activity.js";

const GUILD_ID = "111111111111111111";
const OWNER_ID = "999999999999999999";
const USER_ID = "222222222222222222";
const OTHER_ID = "333333333333333333";
const ROLE_ID = "444444444444444444";
const CHANNEL_ID = "555555555555555555";
const FG_ROLE_ID = "666666666666666666";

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

interface SentMessage {
  content?: string;
  embeds?: Array<{ toJSON: () => Record<string, unknown> }>;
  components?: Array<{ toJSON: () => Record<string, unknown> }>;
  deleted: boolean;
}

/** Text of a sent prefix reply: now always an embed description, never plain content. */
function sentTextOf(sent: SentMessage): string {
  const embed = sent.embeds?.[0]?.toJSON() as { description?: string } | undefined;
  return embed?.description ?? sent.content ?? "";
}

/**
 * The visible form of a sent prefix message: its last edit, if it was
 * edited. Deferred commands (members, share, board, vc) arrive as an
 * edit of the interim "Checking…" message, so the real content lives
 * in the edit, not on the message itself.
 */
function visibleMessage(sent: SentMessage): SentMessage {
  const edits = (sent as unknown as { edits?: Array<Record<string, unknown>> }).edits ?? [];
  if (edits.length === 0) return sent;
  const last = edits[edits.length - 1];
  return {
    ...sent,
    content: (last.content as string | undefined) ?? sent.content,
    embeds: (last.embeds as SentMessage["embeds"]) ?? sent.embeds,
    components: (last.components as SentMessage["components"]) ?? sent.components,
  };
}

/** Sent prefix messages that are still visible (not deleted). */
function visibleSent(sent: SentMessage[]): SentMessage[] {
  return sent.filter((message) => !message.deleted);
}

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
function offerButtons(sentMessage: SentMessage): Array<{
  customId: string;
  label: string;
  style: number;
}> {
  const rows = (sentMessage.components ?? []) as Array<{
    toJSON: () => { components: Array<Record<string, unknown>> };
  }>;
  return rows.flatMap((row) => row.toJSON().components).map((c) => ({
    customId: c.custom_id as string,
    label: c.label as string,
    style: c.style as number,
  }));
}

/** Text of a button interaction's update (or reply): embed description. */
function buttonTextOf(button: ReturnType<typeof makeButton>): string {
  const update = button.updates[0];
  const embed = update?.embeds as
    | Array<{ toJSON: () => { description?: string } }>
    | undefined;
  return embed?.[0]?.toJSON().description ?? (update?.content as string) ?? "";
}

function createMessage(options: {
  content: string;
  settings?: GuildSettings;
  canManageServer?: boolean;
  /**
   * The author holds a role with the Discord Administrator permission
   * (literal role bits: Administrator only — Manage Server is false
   * unless canManageServer is also set). Models a Discord-Admin-only
   * member on the prefix path, where the fake interaction carries the
   * member's literal role bits.
   */
  authorIsAdmin?: boolean;
  botAboveRole?: boolean;
  authorId?: string;
  authorIsBot?: boolean;
  guild?: Record<string, unknown> | null;
  roles?: Array<{ id: string; name?: string; managed?: boolean; isAdmin?: boolean }>;
  memberRoleIds?: Record<string, string[]>;
}) {
  const sent: SentMessage[] = [];
  const dms: Array<{ to: string; options: Record<string, unknown> }> = [];
  const collectors: Array<{
    on: (event: string, fn: (...args: unknown[]) => unknown) => void;
    stop: (reason?: string) => void;
    fireCollect: (button: unknown) => Promise<void>;
    fireEnd: (reason: string) => Promise<void>;
  }> = [];
  let commandDeleted = false;
  const rolesCache = new Map(
    (options.roles ?? [{ id: ROLE_ID }]).map((role) => {
      const entry = {
        id: role.id,
        name: role.name ?? "Role",
        position: 10,
        managed: role.managed ?? false,
        permissions: {
          has: (permission: bigint) =>
            permission === PermissionFlagsBits.Administrator &&
            (role.isAdmin ?? false),
        },
        deleted: false,
        setName: async (name: string) => {
          entry.name = name;
          return entry;
        },
        setIcon: async () => entry,
        setUnicodeEmoji: async () => entry,
        setColors: async (colors: Record<string, unknown>) => {
          (entry as { color?: string }).color = colors.primaryColor as string;
          return entry;
        },
        delete: async () => {
          entry.deleted = true;
        },
      };
      return [role.id, entry];
    }),
  );
  const botMember = {
    permissions: {
      has: () => true,
    },
    roles: {
      highest: {
        comparePositionTo: () => (options.botAboveRole === false ? -1 : 1),
      },
    },
  };
  const members = new Map<string, Record<string, unknown>>();
  const getMember = (memberId: string) => {
    if (!members.has(memberId)) {
      const held = new Set(options.memberRoleIds?.[memberId] ?? []);
      const displayName =
        memberId === USER_ID ? "Alex" : memberId === OTHER_ID ? "Sam" : "Member";
      members.set(memberId, {
        id: memberId,
        displayName,
        displayAvatarURL: () =>
          `https://cdn.discordapp.com/avatars/${memberId}/avatar.png`,
        user: { id: memberId, username: displayName },
        permissions: {
          has: (permission: bigint) =>
            (permission === PermissionFlagsBits.Administrator &&
              (options.authorIsAdmin ?? false)) ||
            (permission === PermissionFlagsBits.ManageGuild &&
              (options.canManageServer ?? true)),
        },
        roles: {
          cache: {
            has: (roleId: string) => held.has(roleId),
            some: (predicate: (role: { id: string }) => boolean) =>
              [...held].some((roleId) => predicate({ id: roleId })),
          },
          add: async (role: { id: string }) => {
            held.add(role.id);
          },
          remove: async (role: { id: string }) => {
            held.delete(role.id);
          },
        },
        send: async (sendOptions: Record<string, unknown>) => {
          dms.push({ to: memberId, options: sendOptions });
        },
      });
    }
    return members.get(memberId)!;
  };
  const channel = {
    id: CHANNEL_ID,
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    send: async (messageOptions: Record<string, unknown>) => {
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
      const sentMessage: SentMessage = {
        content: messageOptions.content as string | undefined,
        embeds: messageOptions.embeds as SentMessage["embeds"],
        components: messageOptions.components as SentMessage["components"],
        deleted: false,
      };
      const record = sentMessage as unknown as Record<string, unknown>;
      record.edits = [] as Array<Record<string, unknown>>;
      record.delete = async () => {
        sentMessage.deleted = true;
      };
      record.edit = async (editOptions: Record<string, unknown>) => {
        (record.edits as Array<Record<string, unknown>>).push(editOptions);
        return sentMessage;
      };
      record.createMessageComponentCollector = () => collector;
      sent.push(sentMessage);
      return sentMessage;
    },
  };
  const guild =
    options.guild === undefined
      ? {
          id: GUILD_ID,
          ownerId: OWNER_ID,
          premiumTier: 0,
          members: {
            me: botMember,
            // No argument fetches every member (used by /fg members).
            fetch: async (arg?: string | { user?: string }) => {
              if (arg === undefined) return new Map(members);
              return getMember(typeof arg === "string" ? arg : (arg.user ?? ""));
            },
            // REST list (used by /fg members via listAllGuildMembers):
            // the server's real roster, not just cached members.
            list: async (opts: { after?: string; limit?: number } = {}) => {
              const limit = opts.limit ?? 1000;
              const allIds = [
                ...new Set([
                  ...Object.keys(options.memberRoleIds ?? {}),
                  USER_ID,
                  OTHER_ID,
                  OWNER_ID,
                ]),
              ].sort((a, b) =>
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
          roles: {
            cache: rolesCache,
            create: async (createOptions: Record<string, unknown>) => {
              const role = {
                id: "100000000000000001",
                name: createOptions.name as string,
                position: 5,
                managed: false,
                permissions: { has: () => false },
                deleted: false,
                setName: async (name: string) => {
                  (role as { name: string }).name = name;
                  return role;
                },
                setIcon: async () => role,
                setUnicodeEmoji: async () => role,
                setColors: async (colors: Record<string, unknown>) => {
                  (role as { color?: string }).color =
                    colors.primaryColor as string;
                  return role;
                },
                delete: async () => {
                  (role as { deleted: boolean }).deleted = true;
                },
              };
              rolesCache.set(role.id, role as never);
              return role;
            },
          },
          channels: {
            cache: new Map([[CHANNEL_ID, channel]]),
          },
        }
      : options.guild;
  const message = {
    content: options.content,
    author: { id: options.authorId ?? USER_ID, username: "Alex", bot: options.authorIsBot ?? false },
    guild,
    member: guild ? getMember(options.authorId ?? USER_ID) : null,
    channel,
    delete: async () => {
      commandDeleted = true;
    },
  } as unknown as Message;
  return {
    message,
    sent,
    dms,
    collectors,
    get commandDeleted() {
      return commandDeleted;
    },
  };
}

/** Small CRC32 + 1x1 PNG builder, for avatar-color tests. */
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

/** Stub global fetch so avatar reads return the given PNG. */
function stubAvatarFetch(png: Buffer): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({
    ok: true,
    arrayBuffer: async () =>
      png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
  })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

test("parsePrefixMessage parses mentions, raw ids, and fg color args", () => {
  assert.deepEqual(parsePrefixMessage(",guard <@&444444444444444444>"), {
    command: "guard",
    args: {
      roles: { role: "444444444444444444" },
      users: {},
      channels: {},
      strings: {},
      subcommand: "",
      subcommandGroup: null,
    },
  });
  // ,fg color is now a recolor only: the whole tail is the color spec.
  const fg = parsePrefixMessage(",fg color #ff0000 #00ff00");
  assert.equal(fg && "args" in fg && fg.args.subcommand, "color");
  assert.equal(fg && "args" in fg && fg.args.strings.color, "#ff0000 #00ff00");
  const single = parsePrefixMessage(",fg color #ff0000");
  assert.equal(single && "args" in single && single.args.strings.color, "#ff0000");
  const twoComma = parsePrefixMessage(",fg color #ff0000,#0000ff");
  assert.equal(twoComma && "args" in twoComma && twoComma.args.strings.color, "#ff0000 #0000ff");
  const nameRejected = parsePrefixMessage(",fg color blue");
  assert.ok(
    nameRejected && "error" in nameRejected,
    "color names are invalid — hex codes only",
  );
  const tooMany = parsePrefixMessage(",fg color #ff0000 #0000ff #00ff00");
  assert.equal(
    tooMany && "error" in tooMany && tooMany.error,
    "Too many colors — give one color, or two for a gradient.",
  );
  const random = parsePrefixMessage(",fg color random");
  assert.equal(random && "args" in random && random.args.strings.color, "random");
  const holo = parsePrefixMessage(",fg color holo");
  assert.equal(holo && "args" in holo && holo.args.strings.color, "holo");
  const dominant = parsePrefixMessage(",fg color dominant");
  assert.equal(dominant && "args" in dominant && dominant.args.strings.color, "dominant");
  const noColor = parsePrefixMessage(",fg color");
  assert.ok(noColor && "error" in noColor);
  // ,fg create is now name + optional member only: no color anymore.
  const create = parsePrefixMessage(",fg create My Cool Role");
  assert.equal(create && "args" in create && create.args.subcommand, "create");
  assert.equal(create && "args" in create && create.args.strings.name, "My Cool Role");
  assert.equal(create && "args" in create && create.args.users.member, undefined);
  const createFor = parsePrefixMessage(",fg create Sam FG <@333333333333333333>");
  assert.equal(createFor && "args" in createFor && createFor.args.strings.name, "Sam FG");
  assert.equal(createFor && "args" in createFor && createFor.args.users.member, "333333333333333333");
  const createRawId = parsePrefixMessage(",fg create Sam FG 333333333333333333");
  assert.equal(createRawId && "args" in createRawId && createRawId.args.strings.name, "Sam FG");
  assert.equal(createRawId && "args" in createRawId && createRawId.args.users.member, "333333333333333333");
  // A short number at the end of a name is part of the name, not a
  // member id: real Discord ids are 17-19 digits, "12345" is not one.
  const createNumberedName = parsePrefixMessage(",fg create Crew 12345");
  assert.equal(createNumberedName && "args" in createNumberedName && createNumberedName.args.strings.name, "Crew 12345");
  assert.equal(createNumberedName && "args" in createNumberedName && createNumberedName.args.users.member, undefined);
  const createEmpty = parsePrefixMessage(",fg create");
  assert.ok(createEmpty && "error" in createEmpty);
  const createOldSyntax = parsePrefixMessage(",fg create My Role #ff0000");
  // No color argument anymore: a trailing hex is just part of the name.
  assert.equal(createOldSyntax && "args" in createOldSyntax && createOldSyntax.args.strings.name, "My Role #ff0000");
  const authAdd = parsePrefixMessage(",fg auth add <@333333333333333333>");
  assert.equal(authAdd && "args" in authAdd && authAdd.args.subcommandGroup, "auth");
  assert.equal(authAdd && "args" in authAdd && authAdd.args.subcommand, "add");
  assert.equal(authAdd && "args" in authAdd && authAdd.args.users.member, "333333333333333333");
  // A role argument is no longer taken: the bot works out which FG
  // role from the caller, like ,fg share.
  const authAddWithRole = parsePrefixMessage(",fg auth add <@333333333333333333> <@&666666666666666666>");
  assert.equal(
    authAddWithRole && "error" in authAddWithRole && authAddWithRole.error,
    "Use ,help fg to see FG commands.",
  );
  const authList = parsePrefixMessage(",fg auth list <@&666666666666666666>");
  assert.equal(authList && "args" in authList && authList.args.subcommand, "list");
  assert.equal(authList && "args" in authList && authList.args.roles.role, "666666666666666666");
  const authListNoRole = parsePrefixMessage(",fg auth list");
  assert.equal(authListNoRole && "args" in authListNoRole && authListNoRole.args.subcommand, "list");
  const shareWithRole = parsePrefixMessage(",fg share <@333333333333333333> <@&666666666666666666>");
  assert.equal(
    shareWithRole && "error" in shareWithRole && shareWithRole.error,
    "Use ,help fg to see FG commands.",
  );
  const kick = parsePrefixMessage(",fg kick <@333333333333333333>");
  assert.equal(kick && "args" in kick && kick.args.subcommand, "kick");
  assert.equal(kick && "args" in kick && kick.args.users.member, "333333333333333333");
  const kickNoMember = parsePrefixMessage(",fg kick");
  assert.equal(
    kickNoMember && "error" in kickNoMember && kickNoMember.error,
    "Usage: ,fg kick @member",
  );
  const kickWithRole = parsePrefixMessage(",fg kick <@333333333333333333> <@&666666666666666666>");
  assert.equal(
    kickWithRole && "error" in kickWithRole && kickWithRole.error,
    "Use ,help fg to see FG commands.",
  );
  const award = parsePrefixMessage(",fg award view");
  assert.equal(award && "error" in award && award.error, "Use ,help fg to see FG commands.");
  const help = parsePrefixMessage(",help fg create");
  assert.equal(help && "args" in help && help.args.strings.topic, "fg create");
  assert.equal(parsePrefixMessage(",boosterrole base"), null);
  assert.equal(parsePrefixMessage(",br"), null);
  assert.equal(parsePrefixMessage(",autorole"), null);
  // Greed owns ,protect and ,setup — Wild stays silent on both.
  assert.equal(parsePrefixMessage(",protect"), null);
  assert.equal(parsePrefixMessage(",setup"), null);
  assert.equal(parsePrefixMessage("hello"), null);
  assert.equal(parsePrefixMessage(","), null);
});

test("parsePrefixMessage parses ,main <name> as fg main", () => {
  const main = parsePrefixMessage(",main My Cool Role");
  assert.equal(main && "args" in main && main.command, "main");
  assert.equal(main && "args" in main && main.args.subcommand, "main");
  assert.equal(main && "args" in main && main.args.strings.name, "My Cool Role");
  const single = parsePrefixMessage(",main Solo");
  assert.equal(single && "args" in single && single.args.strings.name, "Solo");
  const empty = parsePrefixMessage(",main");
  assert.ok(empty && "error" in empty);
  assert.match((empty && "error" in empty && empty.error) || "", /Usage: ,main <FG role name>/);
  const spaces = parsePrefixMessage(",main   Spaced   Name  ");
  assert.equal(spaces && "args" in spaces && spaces.args.strings.name, "Spaced Name");
});

test(",guard routes to the same handler as /protect and deletes the command", async () => {
  const config = createStore();
  const { message, sent } = createMessage({ content: ",guard <@&444444444444444444>", authorId: OWNER_ID });

  assert.equal(await handlePrefixMessage(message, config.store), true);

  assert.deepEqual(config.getSettings().protectedRoleIds, [ROLE_ID]);
  assert.equal(sent.length, 1);
  assert.match(sentTextOf(sent[0]), /now protected/i);
  assert.equal(sent[0].deleted, false, "success replies stay");
});

test(",guard by a literal Manage Server holder is silently ignored", async () => {
  // The prefix path carries the member's literal role bits, and the
  // mock grants Manage Server by default — a holder used to run
  // ,guard; now the bot ignores them like any non-whitelisted
  // person: no reply, command message still deleted.
  const config = createStore();
  const created = createMessage({
    content: ",guard <@&444444444444444444>",
  });

  assert.equal(await handlePrefixMessage(created.message, config.store), true);

  assert.deepEqual(config.getSettings().protectedRoleIds, []);
  assert.deepEqual(visibleSent(created.sent), []);
  assert.equal(created.commandDeleted, true);
});

test(",guard by a non-whitelisted admin is silently ignored", async () => {
  // An authorisation failure on the prefix path sends NO reply at
  // all — not even an error embed. The user's command message is
  // still deleted, as with every other prefix command.
  const config = createStore();
  const created = createMessage({
    content: ",guard <@&444444444444444444>",
    authorIsAdmin: true,
    canManageServer: false,
  });

  assert.equal(await handlePrefixMessage(created.message, config.store), true);

  assert.deepEqual(config.getSettings().protectedRoleIds, []);
  // The silent ignore defers (a "Checking…" message) and deletes it
  // again right away, so nothing is left visible — not even an error.
  assert.deepEqual(visibleSent(created.sent), []);
  assert.equal(created.commandDeleted, true);
});

test(",guard by an authorised caller still works", async () => {
  // The ignore is only for authorisation failures: a whitelisted
  // member without Manage Server can still use ,guard.
  const config = createStore(makeSettings({ allowedUserIds: [USER_ID] }));
  const { message, sent } = createMessage({
    content: ",guard <@&444444444444444444>",
    canManageServer: false,
  });

  assert.equal(await handlePrefixMessage(message, config.store), true);

  assert.deepEqual(config.getSettings().protectedRoleIds, [ROLE_ID]);
  assert.equal(sent.length, 1);
  assert.match(sentTextOf(sent[0]), /now protected/i);
});

test(",whitelist toggles a user and a role", async () => {
  const config = createStore();
  const addUser = createMessage({ content: ",whitelist <@222222222222222222>", authorId: OWNER_ID });
  await handlePrefixMessage(addUser.message, config.store);
  assert.deepEqual(config.getSettings().allowedUserIds, [USER_ID]);

  const addRole = createMessage({ content: ",whitelist <@&444444444444444444>", authorId: OWNER_ID });
  await handlePrefixMessage(addRole.message, config.store);
  assert.deepEqual(config.getSettings().allowedRoleIds, [ROLE_ID]);

  // A raw id that is not a role is treated as a user.
  const rawUser = createMessage({ content: ",whitelist 333333333333333333", authorId: OWNER_ID });
  await handlePrefixMessage(rawUser.message, config.store);
  assert.deepEqual(config.getSettings().allowedUserIds, [USER_ID, OTHER_ID]);
});

test(",whitelist refuses the built-in user and role", async () => {
  const config = createStore();
  const user = createMessage({ content: ",whitelist <@763299524789141525>", authorId: OWNER_ID });
  await handlePrefixMessage(user.message, config.store);
  assert.equal(config.getSaveCount(), 0);
  assert.deepEqual(config.getSettings().allowedUserIds, []);
  assert.match(sentTextOf(user.sent[0]), /already whitelisted \(built in\)/i);
  assert.match(sentTextOf(user.sent[0]), /code change/i);

  const role = createMessage({
    content: ",whitelist <@&1574497192390033438>",
    authorId: OWNER_ID,
    roles: [{ id: "1574497192390033438" }],
  });
  await handlePrefixMessage(role.message, config.store);
  assert.equal(config.getSaveCount(), 0);
  assert.deepEqual(config.getSettings().allowedRoleIds, []);
  assert.match(sentTextOf(role.sent[0]), /already whitelisted \(built in\)/i);
});

test(",status sends the colorless embed and ,logchannel off turns alerts off", async () => {
  const config = createStore(
    makeSettings({ protectedRoleIds: [ROLE_ID], logChannelId: CHANNEL_ID }),
  );
  const status = createMessage({ content: ",status", authorId: OWNER_ID });
  await handlePrefixMessage(status.message, config.store);
  assert.equal(status.sent.length, 1);
  assert.equal(status.sent[0].embeds?.[0].toJSON().color, undefined); // No color set.
  const statusFields = Object.fromEntries(
    (
      (status.sent[0].embeds?.[0].toJSON().fields ?? []) as {
        name: string;
        value: string;
      }[]
    ).map((field) => [field.name, field.value]),
  );
  assert.ok(`Protected roles (1)` in statusFields);
  assert.equal(statusFields["Bot"], "Ready");

  const setup = createMessage({ content: ",logchannel off", authorId: OWNER_ID });
  await handlePrefixMessage(setup.message, config.store);
  assert.equal(config.getSettings().logChannelId, null);
  assert.match(sentTextOf(setup.sent[0]), /Alerts are turned off/i);
});

test(",fg color recolors your FG role through the shared handler", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const { message, sent } = createMessage({
    content: ",fg color #ff0000",
    roles: [{ id: FG_ROLE_ID }],
  });

  assert.equal(await handlePrefixMessage(message, config.store), true);

  assert.match(sentTextOf(sent[0]), /Your FG role is now #ff0000/i);
});

test(",fg remove asks for confirmation and deletes nothing yet", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      protectedRoleIds: [FG_ROLE_ID],
    }),
  );
  const created = createMessage({
    content: ",fg remove",
    roles: [{ id: FG_ROLE_ID }],
  });
  const { message, sent } = created;

  assert.equal(await handlePrefixMessage(message, config.store), true);

  // The confirmation is public on prefix, the role is still there, and
  // the invoking message is deleted like other prefix commands.
  assert.equal(sent.length, 1);
  const embed = sent[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
    fields?: Array<{ name?: string; value?: string }>;
  };
  assert.equal(embed.title, "Remove FG role");
  assert.match(embed.description ?? "", /Delete Role for good/);
  assert.deepEqual(config.getSettings().fgRoleOwners, { [FG_ROLE_ID]: USER_ID });
  assert.equal(created.commandDeleted, true);
});

test(",fg rename and ,fg share route to the shared FG handler", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const rename = createMessage({
    content: ",fg rename New Name",
    roles: [{ id: FG_ROLE_ID }],
  });
  await handlePrefixMessage(rename.message, config.store);
  assert.match(sentTextOf(rename.sent[0]), /now called/i);

  // ,fg share takes only @member: the bot offers the caller's own FG role.
  // Bleed-style offer: the content pings the target, then the embed
  // follows — role mention (line 1) and the question naming the
  // owner's server display name (line 2), Approve/Decline buttons.
  const share = createMessage({
    content: ",fg share <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID }],
  });
  await handlePrefixMessage(share.message, config.store);
  // The offer arrives as an edit of the interim "Checking…" message
  // from the defer, so read its visible form.
  const offer = visibleMessage(share.sent[0]);
  assert.equal(offer.content, `<@${OTHER_ID}>`);
  assert.equal(
    sentTextOf(offer),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Alex's FG role?`,
  );
  assert.deepEqual(offerButtons(offer), [
    { customId: "fg-share:approve", label: "Approve", style: 3 },
    { customId: "fg-share:decline", label: "Decline", style: 4 },
  ]);
});

test(",fg kick removes the member from the caller's FG role and DMs them", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const kick = createMessage({
    content: ",fg kick <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID, name: "My FG" }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  await handlePrefixMessage(kick.message, config.store);

  assert.match(sentTextOf(kick.sent[0]), /Sam no longer has My FG\./);
  assert.equal(kick.dms.length, 1);
  assert.equal(kick.dms[0].to, OTHER_ID);
  assert.match(
    (
      kick.dms[0].options.embeds as Array<{
        toJSON: () => { description?: string };
      }>
    )[0].toJSON().description ?? "",
    /Alex removed you from the FG role My FG\./,
  );
});

test(",fg share end-to-end: offer, Approve accept, role added, owner DM only for non-owner sharers", async () => {
  // The caller owns the FG role; the target accepts the offer.
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const share = createMessage({
    content: ",fg share <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(share.message, config.store), true);

  // The offer went out: content pings the target, the embed holds the
  // role mention and the question naming the owner, Approve/Decline
  // buttons. It arrives as an edit of the interim "Checking…" message
  // from the defer, so read its visible form.
  assert.equal(share.sent.length, 1);
  const offer = visibleMessage(share.sent[0]);
  assert.equal(offer.content, `<@${OTHER_ID}>`);
  assert.equal(
    sentTextOf(offer),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Alex's FG role?`,
  );
  assert.deepEqual(offerButtons(offer), [
    { customId: "fg-share:approve", label: "Approve", style: 3 },
    { customId: "fg-share:decline", label: "Decline", style: 4 },
  ]);

  // The target taps Approve: the role is added, the offer edits to accepted.
  assert.equal(share.collectors.length, 1);
  const approve = makeButton("fg-share:approve", OTHER_ID);
  await share.collectors[0].fireCollect(approve);
  assert.equal(approve.updates.length, 1);
  assert.equal(
    approve.updates[0].content,
    `<@${OTHER_ID}> accepted <@&${FG_ROLE_ID}>.`,
  );
  assert.deepEqual(approve.updates[0].components, []);
  // The end state clears the offer embed.
  assert.deepEqual(approve.updates[0].embeds, []);
  // No generic error reply was sent at any point.
  assert.equal(
    share.sent.filter((message) => /couldn't complete that command/i.test(sentTextOf(message)))
      .length,
    0,
  );
  // The owner shared their own role, so no owner DM about their own action.
  assert.equal(share.dms.length, 0);
});

test(",fg share by an authed non-owner DMs the FG owner on accept", async () => {
  // OTHER_ID is authed to share USER_ID's FG role; the target accepts.
  const TARGET_ID = "444444444444444444";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const share = createMessage({
    content: ",fg share <@444444444444444444>",
    authorId: OTHER_ID,
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(share.message, config.store), true);
  assert.equal(share.sent.length, 1);
  assert.equal(share.collectors.length, 1);
  // The offer question names the FG role's owner (Alex), not the
  // sharer (Sam) — as in Greed's screenshot, where isabell shares
  // ss0bs's role and the question names ss0bs. It arrives as an edit
  // of the interim "Checking…" message, so read its visible form.
  const offer = visibleMessage(share.sent[0]);
  assert.equal(offer.content, `<@${TARGET_ID}>`);
  assert.equal(
    sentTextOf(offer),
    `<@&${FG_ROLE_ID}>\nWould you like to accept Alex's FG role?`,
  );

  const approve = makeButton("fg-share:approve", TARGET_ID);
  await share.collectors[0].fireCollect(approve);
  assert.equal(approve.updates.length, 1);
  assert.equal(
    approve.updates[0].content,
    `<@${TARGET_ID}> accepted <@&${FG_ROLE_ID}>.`,
  );
  // The FG owner hears about it: one DM, naming the sharer and the role.
  assert.equal(share.dms.length, 1);
  assert.equal(share.dms[0].to, USER_ID);
  const dmText = (
    share.dms[0].options.embeds as Array<{ toJSON: () => { description?: string } }>
  )[0]
    .toJSON()
    .description;
  assert.match(dmText ?? "", /shared your FG role/);
});

test(",fg holders no longer exists", async () => {
  const parsed = parsePrefixMessage(",fg holders");
  assert.ok(parsed && "error" in parsed);
  assert.equal(parsed.error, "Use ,help fg to see FG commands.");
});

test(",fg assign no longer exists", async () => {
  const parsed = parsePrefixMessage(",fg assign <@333333333333333333> <@&666666666666666666>");
  assert.ok(parsed && "error" in parsed);
  assert.equal(parsed.error, "Use ,help fg to see FG commands.");
});

test(",fg drop gives back a shared FG role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: "333333333333333333" },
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
  const { message, sent } = createMessage({
    content: ",fg drop",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store), true);
  assert.match(sentTextOf(sent[0]), /Dropped <@&/);
});

test(",main switches the main FG role end-to-end with a Yes/No confirm", async () => {
  const SECOND_FG_ROLE_ID = "777777777777777777";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID, [SECOND_FG_ROLE_ID]: USER_ID },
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
      fgMains: { [USER_ID]: FG_ROLE_ID },
    }),
  );
  const main = createMessage({
    content: ",main Second Crew",
    roles: [
      { id: FG_ROLE_ID, name: "First Crew" },
      { id: SECOND_FG_ROLE_ID, name: "Second Crew" },
    ],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID, SECOND_FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(main.message, config.store), true);

  assert.equal(main.sent.length, 1);
  const embed = main.sent[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, "Switch main FG role");
  assert.match(embed.description ?? "", /Make Second Crew your main FG role/);
  assert.match(embed.description ?? "", /First Crew's points stay with First Crew/);
  assert.equal(main.collectors.length, 1);

  const yes = makeButton("fg-main:yes", USER_ID);
  await main.collectors[0].fireCollect(yes);
  assert.match(buttonTextOf(yes), /Your main FG role is now Second Crew/i);
  assert.equal(config.getSettings().fgMains[USER_ID], SECOND_FG_ROLE_ID);
});

test(",fg auth add move confirm works on prefix: Yes moves the authorisation", async () => {
  const SECOND_FG_ROLE_ID = "777777777777777777";
  const TARGET_ID = "121212121212121212";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID, [SECOND_FG_ROLE_ID]: OTHER_ID },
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
      fgRoleSharers: { [SECOND_FG_ROLE_ID]: [TARGET_ID] },
    }),
  );
  const auth = createMessage({
    content: `,fg auth add <@${TARGET_ID}>`,
    roles: [
      { id: FG_ROLE_ID, name: "First Crew" },
      { id: SECOND_FG_ROLE_ID, name: "Second Crew" },
    ],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(auth.message, config.store), true);

  assert.equal(auth.sent.length, 1);
  const embed = auth.sent[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.equal(embed.title, "Move authorisation?");
  assert.match(embed.description ?? "", /already authorised to share Second Crew/i);
  assert.match(embed.description ?? "", /authorise them for First Crew instead/i);
  assert.equal(auth.collectors.length, 1);

  const yes = makeButton("fg-auth-move:yes", USER_ID);
  await auth.collectors[0].fireCollect(yes);
  assert.match(buttonTextOf(yes), /can now share First Crew/i);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [TARGET_ID],
  });
});

test(",fg auth add refuses a full role on prefix", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgRoleSharers: {
        [FG_ROLE_ID]: [
          "100000000000000001",
          "100000000000000002",
          "100000000000000003",
          "100000000000000004",
          "100000000000000005",
        ],
      },
    }),
  );
  const auth = createMessage({
    content: ",fg auth add <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID, name: "First Crew" }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(auth.message, config.store), true);

  assert.equal(auth.sent.length, 1);
  assert.match(sentTextOf(auth.sent[0]), /already has 5 authorised sharers/i);
  // A plain error: no buttons, no confirm to click.
  assert.equal(auth.sent[0].components, undefined);
});

test(",fg members lists the members of the caller's FG role", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const { message, sent } = createMessage({
    content: ",fg members",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store), true);
  // The list arrives as an edit of the interim "Checking…" message
  // from the defer, so read its visible form.
  const embed = visibleMessage(sent[0]).embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
  };
  assert.match(embed.title ?? "", /Members of/);
  // Only the owner holds it here, so the one-line form is used.
  assert.match(embed.description ?? "", /Only Alex holds Role\./);
});

test(",fg members answers instantly with a Checking message, then edits it with the list", async () => {
  // Regression test for the prefix lag: the old fake had no defer, so
  // ,fg members sat silent while the full-server list ran. The defer
  // must send the interim message before the list finishes, not after.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const created = createMessage({
    content: ",fg members",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  const guild = created.message.guild as unknown as {
    members: {
      list: (opts?: { after?: string; limit?: number }) => Promise<unknown>;
    };
  };
  const listImpl = guild.members.list;
  let listResolved = false;
  guild.members.list = (async (opts?: { after?: string; limit?: number }) => {
    const result = await listImpl(opts);
    await new Promise((resolve) => setTimeout(resolve, 150));
    listResolved = true;
    return result;
  }) as typeof listImpl;

  const done = handlePrefixMessage(created.message, config.store);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The interim is already on screen while the list is still running.
  assert.equal(listResolved, false);
  assert.equal(created.sent.length, 1);
  assert.equal(sentTextOf(created.sent[0]), "Checking…");
  await done;
  assert.equal(listResolved, true);
  // The list edited the interim in place — one message, not two.
  assert.equal(created.sent.length, 1);
  assert.match(sentTextOf(visibleMessage(created.sent[0])), /Only Alex holds Role\./);
});

test(",fg members error after the defer deletes the interim and sends the error", async () => {
  // A follow-up after a defer replaces the interim instead of leaving
  // it next to the real reply: the user sees one message, the error.
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const created = createMessage({
    content: ",fg members",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  const guild = created.message.guild as unknown as {
    members: { list: unknown };
  };
  (guild.members as { list: unknown }).list = (async () => {
    throw new Error("REST list failed");
  }) as unknown as typeof guild.members.list;
  assert.equal(await handlePrefixMessage(created.message, config.store), true);
  assert.equal(created.sent.length, 2);
  assert.equal(created.sent[0].deleted, true);
  assert.match(sentTextOf(created.sent[1]), /couldn't list the server's members/i);
});

test(",fg create gives the new FG role to the named member", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgBaseRoleId: ROLE_ID,
    }),
  );
  const { message, sent } = createMessage({
    content: ",fg create Sam FG <@333333333333333333>",
    roles: [{ id: ROLE_ID }],
  });

  const restoreFetch = stubAvatarFetch(solidPng(255, 0, 0));
  try {
    assert.equal(await handlePrefixMessage(message, config.store), true);
  } finally {
    restoreFetch();
  }

  assert.match(sentTextOf(visibleMessage(sent[0])), /Created FG role Sam FG for Sam/i);
  assert.equal(
    config.getSettings().fgRoleOwners["100000000000000001"],
    OTHER_ID,
  );
  const target = await (
    message.guild as unknown as {
      members: {
        fetch: (id: string) => Promise<{
          roles: { cache: { has: (id: string) => boolean } };
        }>;
      };
    }
  ).members.fetch(OTHER_ID);
  assert.equal(target.roles.cache.has("100000000000000001"), true);
});

test(",fg add registers an existing role through the shared handler", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgBaseRoleId: ROLE_ID,
    }),
  );
  const { message, sent } = createMessage({
    content: ",fg add <@&666666666666666666> <@333333333333333333>",
    roles: [{ id: ROLE_ID }, { id: FG_ROLE_ID }],
  });

  assert.equal(await handlePrefixMessage(message, config.store), true);

  assert.match(sentTextOf(sent[0]), /is now Sam's FG role/i);
  assert.equal(config.getSettings().fgRoleOwners[FG_ROLE_ID], OTHER_ID);
  assert.ok(config.getSettings().protectedRoleIds.includes(FG_ROLE_ID));
  const target = await (
    message.guild as unknown as {
      members: {
        fetch: (id: string) => Promise<{
          roles: { cache: { has: (id: string) => boolean } };
        }>;
      };
    }
  ).members.fetch(OTHER_ID);
  assert.equal(target.roles.cache.has(FG_ROLE_ID), true);
});

test(",fg add with only a role errors and never defaults the owner to the caller", async () => {
  const config = createStore(
    makeSettings({
      allowedUserIds: [USER_ID],
      fgBaseRoleId: ROLE_ID,
    }),
  );
  const { message, sent } = createMessage({
    content: ",fg add <@&666666666666666666>",
    roles: [{ id: ROLE_ID }, { id: FG_ROLE_ID }],
  });

  assert.equal(await handlePrefixMessage(message, config.store), true);

  assert.match(sentTextOf(sent[0]), /Say who the role belongs to: ,fg add @role @member/);
  assert.equal(config.getSettings().fgRoleOwners[FG_ROLE_ID], undefined);
  assert.equal(config.getSettings().fgRoles[FG_ROLE_ID], undefined);
});

test(",fg auth add and ,fg auth list route to the shared FG handler", async () => {
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
  const add = createMessage({
    content: ",fg auth add <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID }],
  });
  await handlePrefixMessage(add.message, config.store);
  assert.deepEqual(config.getSettings().fgRoleSharers, {
    [FG_ROLE_ID]: [OTHER_ID],
  });
  assert.match(sentTextOf(add.sent[0]), /can now share/i);

  const list = createMessage({
    content: ",fg auth list",
    roles: [{ id: FG_ROLE_ID }],
  });
  await handlePrefixMessage(list.message, config.store);
  const embed = list.sent[0].embeds?.[0].toJSON();
  const fields = (embed?.fields ?? []) as { name: string; value: string }[];
  assert.equal(embed?.title, "Who can share Role");
  assert.match(fields[0]?.value ?? "", /Owner: Alex/);
  assert.match(fields[0]?.value ?? "", /Sam/);
});

test(",blacklist add/remove/list parse and route to the same handlers", async () => {
  const config = createStore(makeSettings({ protectedRoleIds: [ROLE_ID] }));

  const add = createMessage({
    content: ",blacklist add <@222222222222222222> <@&444444444444444444>",
    authorId: OWNER_ID,
  });
  await handlePrefixMessage(add.message, config.store);
  assert.deepEqual(config.getSettings().blacklist, { [USER_ID]: [ROLE_ID] });
  assert.match(sentTextOf(add.sent[0]), /now blacklisted from/i);

  const list = createMessage({
    content: ",blacklist list",
    authorId: OWNER_ID,
    roles: [{ id: ROLE_ID }],
  });
  await handlePrefixMessage(list.message, config.store);
  // ,blacklist list defers first, so the list arrives as an edit of
  // the "Checking…" interim — read the visible (edited) message.
  const listEmbed = visibleMessage(list.sent[0]).embeds?.[0].toJSON();
  const listFields = (listEmbed?.fields ?? []) as {
    name: string;
    value: string;
  }[];
  assert.equal(listEmbed?.title, "Blacklist");
  assert.equal(listFields.length, 1);
  assert.equal(listFields[0].name, "1. Alex");
  assert.equal(listFields[0].value, "Blacklisted from Role");

  const remove = createMessage({
    content: ",blacklist remove <@222222222222222222> <@&444444444444444444>",
    authorId: OWNER_ID,
  });
  await handlePrefixMessage(remove.message, config.store);
  assert.deepEqual(config.getSettings().blacklist, {});
});

test(",blacklist add for an unprotected role errors", async () => {
  const config = createStore();
  const { message, sent } = createMessage({
    content: ",blacklist add <@222222222222222222> <@&444444444444444444>",
    authorId: OWNER_ID,
  });

  await handlePrefixMessage(message, config.store);

  assert.deepEqual(config.getSettings().blacklist, {});
  assert.match(sentTextOf(sent[0]), /Protect that role first/i);
});

test("an unknown ',' command gets no reply and the message is left alone", async () => {
  const config = createStore();
  for (const content of [",boosterrole", ",br", ",autorole", ",role", ",protect", ",setup", ",nope"]) {
    const { message, sent } = createMessage({ content });
    assert.equal(await handlePrefixMessage(message, config.store), false);
    assert.equal(sent.length, 0);
  }
});

test("non-prefix messages, bot messages, and DMs are ignored", async () => {
  const config = createStore();
  const plain = createMessage({ content: "hello there" });
  assert.equal(await handlePrefixMessage(plain.message, config.store), false);
  assert.equal(plain.sent.length, 0);

  const bot = createMessage({ content: ",status", authorIsBot: true });
  assert.equal(await handlePrefixMessage(bot.message, config.store), false);
  assert.equal(bot.sent.length, 0);

  const dm = createMessage({ content: ",status", guild: null });
  assert.equal(await handlePrefixMessage(dm.message, config.store), false);
  assert.equal(dm.sent.length, 0);
});

test("a usage error replies with usage and the command message is deleted", async () => {
  const config = createStore();
  const { message, sent } = createMessage({ content: ",guard" });

  assert.equal(await handlePrefixMessage(message, config.store), true);

  assert.equal(sent.length, 1);
  assert.match(sentTextOf(sent[0]), /Usage: ,guard @role/);
});

test("bare ,fg and ,blacklist point at help instead of a usage wall", async () => {
  const config = createStore();
  for (const content of [",fg", ",fg nonsense", ",blacklist", ",blacklist nope"]) {
    const { message, sent } = createMessage({ content });
    assert.equal(await handlePrefixMessage(message, config.store), true);
    assert.equal(sent.length, 1);
    assert.doesNotMatch(sentTextOf(sent[0]), /\|/);
    assert.match(sentTextOf(sent[0]), /Use ,help (fg|blacklist) to see/);
  }
});

test(",whitelist on the prefix path says the name, never [object Object]", async () => {
  const config = createStore();
  const addUser = createMessage({ content: ",whitelist <@222222222222222222>", authorId: OWNER_ID });
  await handlePrefixMessage(addUser.message, config.store);
  assert.match(sentTextOf(addUser.sent[0]), /Alex is now whitelisted/i);
  assert.doesNotMatch(sentTextOf(addUser.sent[0]), /\[object Object\]/);

  const addRole = createMessage({ content: ",whitelist <@&444444444444444444>", authorId: OWNER_ID });
  await handlePrefixMessage(addRole.message, config.store);
  assert.match(sentTextOf(addRole.sent[0]), /Role is now whitelisted/i);
  assert.doesNotMatch(sentTextOf(addRole.sent[0]), /\[object Object\]/);
});

test(",fg create creates an FG role for a named member through the prefix", async () => {
  const config = createStore(
    makeSettings({ allowedUserIds: [USER_ID], fgBaseRoleId: ROLE_ID }),
  );
  const { message, sent } = createMessage({
    content: ",fg create Sam FG <@333333333333333333>",
    roles: [{ id: ROLE_ID }],
  });

  // Sam's avatar is solid red, so the role takes that color.
  const restoreFetch = stubAvatarFetch(solidPng(255, 0, 0));
  try {
    assert.equal(await handlePrefixMessage(message, config.store), true);
  } finally {
    restoreFetch();
  }

  const settings = config.getSettings();
  assert.deepEqual(settings.fgRoleOwners, { "100000000000000001": OTHER_ID });
  // The create path defers first, so the reply arrives as an edit of
  // the "Checking…" interim — read the visible (edited) message.
  assert.match(sentTextOf(visibleMessage(sent[0])), /Created FG role Sam FG for Sam/i);
  assert.match(sentTextOf(visibleMessage(sent[0])), /matches their profile picture/i);
  assert.doesNotMatch(sentTextOf(visibleMessage(sent[0])), /\[object Object\]/);
});

test(",fg create by a non-whitelisted member is silently ignored", async () => {
  const config = createStore(makeSettings({ fgBaseRoleId: ROLE_ID }));
  const created = createMessage({
    content: ",fg create Nope",
    roles: [{ id: ROLE_ID }],
    canManageServer: false,
  });

  await handlePrefixMessage(created.message, config.store);

  assert.deepEqual(config.getSettings().fgRoleOwners, {});
  // No reply at all — not even an error embed. The silent ignore
  // defers (a "Checking…" message) and deletes it again right away,
  // so nothing is left visible. The user's command message is still
  // deleted, as with every other prefix command.
  assert.deepEqual(visibleSent(created.sent), []);
  assert.equal(created.commandDeleted, true);
});

test(",help for a Manage Server member shows what everyone sees, with prefix syntax", async () => {
  // Manage Server alone grants nothing in help: a member with it (but
  // no staff admin role and not whitelisted) sees exactly what a plain
  // member sees — the FG category with the activity commands (top, me),
  // no Guard, no Blacklist, and no fg base / fg cleanup / fg list.
  // (The mock member has Manage Server by default.)
  const config = createStore();

  const main = createMessage({ content: ",help" });
  await handlePrefixMessage(main.message, config.store);
  assert.equal(main.sent.length, 1);
  assert.equal(main.sent[0].embeds?.[0].toJSON().color, undefined); // No color set.
  const mainEmbed = main.sent[0].embeds?.[0].toJSON();
  const mainFields = (mainEmbed?.fields ?? []) as {
    name: string;
    value: string;
  }[];
  assert.deepEqual(
    mainFields.map((field) => field.name),
    ["FG"],
  );
  const mainText = mainFields
    .map((field) => `${field.name}\n${field.value}`)
    .join("\n");
  assert.match(mainText, /2 commands/);
  assert.doesNotMatch(mainText, /\|/);
  assert.doesNotMatch(mainText, /Guard|Blacklist/);
  assert.doesNotMatch(mainText, /fg base|fg cleanup|fg list/i);

  const fg = createMessage({ content: ",help fg" });
  await handlePrefixMessage(fg.message, config.store);
  const fgEmbed = fg.sent[0].embeds?.[0].toJSON();
  assert.equal(fgEmbed?.title, "Help - FG");
  assert.equal(
    (fgEmbed?.description as string | undefined) ?? "",
    "Personal FG roles",
  );
  const fgFields = (fgEmbed?.fields ?? []) as {
    name: string;
    value: string;
  }[];
  assert.equal(fgFields.length, 2);
  assert.equal(fgFields[0].name, "`,fg top [daily|weekly|monthly]`");
  assert.equal(fgFields[1].name, "`,fg me [@user]`");
  const fgText = fgFields
    .map((field) => `${field.name}\n${field.value}`)
    .join("\n");
  assert.doesNotMatch(fgText, /fg base|fg cleanup|fg list/i);

  // fg create is owner-or-whitelisted only, so this member gets the
  // short error, never the syntax.
  const create = createMessage({ content: ",help fg create" });
  await handlePrefixMessage(create.message, config.store);
  assert.equal(create.sent[0].embeds?.length, 1);
  assert.equal(sentTextOf(create.sent[0]), "You can't use that command.");

  // fg base is owner-or-staff-admin only now, so a Manage Server
  // member gets the short error too — they can no longer see it.
  const guarded = createMessage({ content: ",help fg base" });
  await handlePrefixMessage(guarded.message, config.store);
  assert.equal(guarded.sent[0].embeds?.length, 1);
  assert.equal(sentTextOf(guarded.sent[0]), "You can't use that command.");

  const unknown = createMessage({ content: ",help nonsense" });
  await handlePrefixMessage(unknown.message, config.store);
  assert.equal(unknown.sent[0].embeds?.length, 1);
  assert.match(sentTextOf(unknown.sent[0]), /No help for "nonsense"/);
  assert.match(sentTextOf(unknown.sent[0]), /Use \/help to see all commands/);
});

test(",help for a whitelisted user shows all categories, prefix syntax", async () => {
  const config = createStore(makeSettings({ allowedUserIds: [USER_ID] }));

  const main = createMessage({ content: ",help" });
  await handlePrefixMessage(main.message, config.store);
  const mainEmbed = main.sent[0].embeds?.[0].toJSON();
  const mainFields = (mainEmbed?.fields ?? []) as {
    name: string;
    value: string;
  }[];
  assert.deepEqual(
    mainFields.map((field) => field.name),
    ["Guard", "FG", "Blacklist"],
  );

  const fg = createMessage({ content: ",help fg" });
  await handlePrefixMessage(fg.message, config.store);
  const fgEmbed = fg.sent[0].embeds?.[0].toJSON();
  assert.equal(fgEmbed?.title, "Help - FG (1/2)");
  const fgFields = (fgEmbed?.fields ?? []) as {
    name: string;
    value: string;
  }[];
  const fgText = fgFields
    .map((field) => `${field.name}\n${field.value}`)
    .join("\n");
  // fg base and fg cleanup are owner-or-staff-admin only in help now:
  // Manage Server alone (which this member has) grants nothing there,
  // so a whitelisted member sees the other 9 FG commands, not these.
  assert.doesNotMatch(fgText, /,fg base @role/);
  assert.doesNotMatch(fgText, /,fg cleanup/);
  assert.match(fgText, /,fg list/);
  assert.match(fgText, /,fg create/);
  assert.doesNotMatch(fgText, /\/fg base/);
});

test("an error reply auto-deletes after 10 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const config = createStore();
    const { message, sent } = createMessage({ content: ",guard" });

    await handlePrefixMessage(message, config.store);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].deleted, false);
    t.mock.timers.tick(10_000);
    assert.equal(sent[0].deleted, true);
  } finally {
    t.mock.timers.reset();
  }
});

test("a public success reply auto-deletes after 90 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const config = createStore(
      makeSettings({
        fgRoleOwners: { [FG_ROLE_ID]: "333333333333333333" },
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
    const { message, sent } = createMessage({
      content: ",fg drop",
      roles: [{ id: FG_ROLE_ID }],
      memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
    });

    await handlePrefixMessage(message, config.store);

    assert.equal(sent.length, 1);
    assert.match(sentTextOf(sent[0]), /Dropped/);
    assert.equal(sent[0].deleted, false);
    t.mock.timers.tick(89_999);
    assert.equal(sent[0].deleted, false);
    t.mock.timers.tick(1);
    assert.equal(sent[0].deleted, true);
  } finally {
    t.mock.timers.reset();
  }
});

test("a share offer does not auto-delete", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const config = createStore(
      makeSettings({
        allowedUserIds: [USER_ID],
        fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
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
    const share = createMessage({
      content: ",fg share <@333333333333333333>",
      roles: [{ id: FG_ROLE_ID }],
      memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
    });

    assert.equal(await handlePrefixMessage(share.message, config.store), true);
    assert.equal(share.sent.length, 1);
    assert.equal(share.sent[0].deleted, false);
    // Past the 90-second window and past the offer's 5-minute life.
    t.mock.timers.tick(300_000);
    assert.equal(share.sent[0].deleted, false);
  } finally {
    t.mock.timers.reset();
  }
});

test("a help pager does not auto-delete", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const config = createStore(makeSettings({ allowedUserIds: [USER_ID] }));
    const help = createMessage({ content: ",help fg" });

    assert.equal(await handlePrefixMessage(help.message, config.store), true);
    assert.equal(help.sent.length, 1);
    assert.equal(help.sent[0].deleted, false);
    t.mock.timers.tick(300_000);
    assert.equal(help.sent[0].deleted, false);
  } finally {
    t.mock.timers.reset();
  }
});

test(",fg top shows the one combined board from the prefix form", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
    }),
  );
  const activity = new ActivityStore(null);
  const now = Date.now();
  for (let i = 0; i < 5; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, USER_ID, now, `prefix-top-${i}`);
  }
  const { message, sent } = createMessage({
    content: ",fg top",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store, activity), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].embeds?.length, 1);
  const board = sent[0].embeds?.[0]?.toJSON() as {
    title?: string;
    description?: string;
    footer?: { text?: string };
  };
  assert.equal(board.title, "FG Leaderboard");
  assert.equal(board.footer?.text, "Reset in a day");
  assert.equal(
    board.description,
    `${"─".repeat(24)}\n🥇 <@&${FG_ROLE_ID}> - **5** msgs · **0h**`,
  );
});

test(",fg top voice is a usage error now — the type words are gone", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
    }),
  );
  const activity = new ActivityStore(null);
  const { message, sent } = createMessage({
    content: ",fg top voice",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store, activity), true);
  assert.equal(sent.length, 1);
  const error = sent[0].embeds?.[0]?.toJSON() as { description?: string };
  assert.match(error.description ?? "", /Use ,help fg to see FG commands/);
});

test(",fg me shows your own board from the prefix form", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
    }),
  );
  const activity = new ActivityStore(null);
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, USER_ID, now, `prefix-me-${i}`);
  }
  const { message, sent } = createMessage({
    content: ",fg me",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store, activity), true);
  const embed = sent[0].embeds?.[0]?.toJSON() as {
    title?: string;
    fields?: Array<{ name: string; value: string }>;
    author?: { name?: string };
    footer?: { text?: string };
  };
  // The prefix harness role is named "Role"; the paged card has no
  // Created/Joined lines at all anymore.
  assert.equal(embed.title, "Role");
  assert.equal(embed.author?.name, "Alex");
  assert.equal(embed.footer?.text, "1d — Page 1/3");
  assert.equal(
    embed.fields?.find((field) => field.name === "Messages")?.value,
    "3 messages",
  );
  assert.equal(embed.fields?.find((field) => field.name === "Created On"), undefined);
  assert.equal(embed.fields?.find((field) => field.name === "Joined On"), undefined);
});

test(",fg me @user shows that person's board from the prefix form", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID },
    }),
  );
  const activity = new ActivityStore(null);
  const now = Date.now();
  for (let i = 0; i < 4; i++) {
    activity.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, now, `prefix-me-other-${i}`);
  }
  const { message, sent } = createMessage({
    content: ",fg me <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID], [OTHER_ID]: [FG_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store, activity), true);
  const embed = sent[0].embeds?.[0]?.toJSON() as {
    title?: string;
    fields?: Array<{ name: string; value: string }>;
    author?: { name?: string };
  };
  assert.equal(embed.title, "Role");
  assert.equal(embed.author?.name, "Sam");
  assert.equal(
    embed.fields?.find((field) => field.name === "Messages")?.value,
    "4 messages",
  );
});

test("parsePrefixMessage accepts ,fg top and ,fg me with an optional user", () => {
  const top = parsePrefixMessage(",fg top");
  assert.ok(top && !("error" in top));
  if (top && !("error" in top)) {
    assert.equal(top.command, "fg");
    assert.equal(top.args.subcommand, "top");
  }
  const me = parsePrefixMessage(",fg me");
  assert.ok(me && !("error" in me));
  if (me && !("error" in me)) {
    assert.equal(me.args.subcommand, "me");
    assert.equal(me.args.users.member, undefined);
  }
  const meUser = parsePrefixMessage(",fg me <@333333333333333333>");
  assert.ok(meUser && !("error" in meUser));
  if (meUser && !("error" in meUser)) {
    assert.equal(meUser.args.subcommand, "me");
    assert.equal(meUser.args.users.member, "333333333333333333");
  }
  const bad = parsePrefixMessage(",fg me not-a-user extra");
  assert.ok(bad && "error" in bad);
});

test("parsePrefixMessage maps ,fg top's one word to a timeframe only", () => {
  // The messages|voice words are gone: the board is one combined
  // leaderboard, so they are usage errors now.
  const voice = parsePrefixMessage(",fg top voice");
  assert.ok(voice && "error" in voice);
  const messages = parsePrefixMessage(",fg top messages");
  assert.ok(messages && "error" in messages);
  const weekly = parsePrefixMessage(",fg top weekly");
  assert.ok(weekly && !("error" in weekly));
  if (weekly && !("error" in weekly)) {
    assert.equal(weekly.args.subcommand, "top");
    assert.equal(weekly.args.strings.timeframe, "weekly");
    assert.equal(weekly.args.strings.type, undefined);
  }
  const bad = parsePrefixMessage(",fg top bogus");
  assert.ok(bad && "error" in bad);
  const two = parsePrefixMessage(",fg top weekly daily");
  assert.ok(two && "error" in two);
});

test(",fg board emotes from the prefix form points at the slash command", async () => {
  // Modals need an interaction, so the prefix version cannot open
  // one — it replies with a note instead. The author is the server
  // owner, so the admin gate passes and the note is what shows.
  const config = createStore(makeSettings());
  const { message, sent } = createMessage({
    content: ",fg board emotes",
    authorId: OWNER_ID,
  });
  assert.equal(await handlePrefixMessage(message, config.store), true);
  assert.equal(sent.length, 1);
  const text = sent[0].embeds?.[0]?.toJSON().description as string | undefined;
  assert.match(text ?? "", /use \/fg board emotes instead/);
});

test("parsePrefixMessage accepts ,fg board setup/off/emotes", () => {
  const setup = parsePrefixMessage(",fg board setup");
  assert.ok(setup && !("error" in setup));
  if (setup && !("error" in setup)) {
    assert.equal(setup.args.subcommandGroup, "board");
    assert.equal(setup.args.subcommand, "setup");
    assert.equal(setup.args.channels.channel, undefined);
  }
  const setupChannel = parsePrefixMessage(",fg board setup <#555555555555555555>");
  assert.ok(setupChannel && !("error" in setupChannel));
  if (setupChannel && !("error" in setupChannel)) {
    assert.equal(setupChannel.args.subcommand, "setup");
    assert.equal(setupChannel.args.channels.channel, "555555555555555555");
    assert.equal(setupChannel.args.strings.timeframe, undefined);
  }
  const setupWeekly = parsePrefixMessage(",fg board setup weekly");
  assert.ok(setupWeekly && !("error" in setupWeekly));
  if (setupWeekly && !("error" in setupWeekly)) {
    assert.equal(setupWeekly.args.subcommand, "setup");
    assert.equal(setupWeekly.args.channels.channel, undefined);
    assert.equal(setupWeekly.args.strings.timeframe, "weekly");
  }
  const setupChannelMonthly = parsePrefixMessage(",fg board setup <#555555555555555555> monthly");
  assert.ok(setupChannelMonthly && !("error" in setupChannelMonthly));
  if (setupChannelMonthly && !("error" in setupChannelMonthly)) {
    assert.equal(setupChannelMonthly.args.subcommand, "setup");
    assert.equal(setupChannelMonthly.args.channels.channel, "555555555555555555");
    assert.equal(setupChannelMonthly.args.strings.timeframe, "monthly");
  }
  const setupBadWord = parsePrefixMessage(",fg board setup <#555555555555555555> bogus");
  assert.ok(setupBadWord && "error" in setupBadWord);
  const setupTwoWords = parsePrefixMessage(",fg board setup weekly daily");
  assert.ok(setupTwoWords && "error" in setupTwoWords);
  const off = parsePrefixMessage(",fg board off");
  assert.ok(off && !("error" in off));
  if (off && !("error" in off)) {
    assert.equal(off.args.subcommandGroup, "board");
    assert.equal(off.args.subcommand, "off");
  }
  const emotes = parsePrefixMessage(",fg board emotes");
  assert.ok(emotes && !("error" in emotes));
  if (emotes && !("error" in emotes)) {
    assert.equal(emotes.args.subcommandGroup, "board");
    assert.equal(emotes.args.subcommand, "emotes");
  }
  const bad = parsePrefixMessage(",fg board bogus");
  assert.ok(bad && "error" in bad);
});

test("parsePrefixMessage accepts ,fg vc setup/rotate/off, with an optional category", () => {
  const setup = parsePrefixMessage(",fg vc setup");
  assert.ok(setup && !("error" in setup));
  if (setup && !("error" in setup)) {
    assert.equal(setup.args.subcommandGroup, "vc");
    assert.equal(setup.args.subcommand, "setup");
    assert.equal(setup.args.channels.category, undefined);
  }
  const setupCat = parsePrefixMessage(",fg vc setup <#555555555555555555>");
  assert.ok(setupCat && !("error" in setupCat));
  if (setupCat && !("error" in setupCat)) {
    assert.equal(setupCat.args.subcommand, "setup");
    assert.equal(setupCat.args.channels.category, "555555555555555555");
  }
  for (const text of [",fg vc rotate", ",fg vc off"]) {
    const parsed = parsePrefixMessage(text);
    assert.ok(parsed && !("error" in parsed), text);
    if (parsed && !("error" in parsed)) {
      assert.equal(parsed.args.subcommandGroup, "vc");
      assert.equal(parsed.args.subcommand, text.slice(7));
    }
  }
  assert.ok(parsePrefixMessage(",fg vc") && "error" in parsePrefixMessage(",fg vc")!);
  assert.ok(
    parsePrefixMessage(",fg vc setup not-a-channel") &&
      "error" in parsePrefixMessage(",fg vc setup not-a-channel")!,
  );
  assert.ok(
    parsePrefixMessage(",fg vc rotate extra") &&
      "error" in parsePrefixMessage(",fg vc rotate extra")!,
  );
});

test(",fg vc off disables the rotation from the prefix form", async () => {
  const config = createStore(
    makeSettings({
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
      fgRoleOwners: { [FG_ROLE_ID]: "222222222222222222" },
      fgVcEnabled: true,
    }),
  );
  const { message, sent } = createMessage({
    content: ",fg vc off",
    authorId: OWNER_ID,
    roles: [{ id: FG_ROLE_ID }],
  });
  assert.equal(await handlePrefixMessage(message, config.store), true);
  assert.equal(config.getSettings().fgVcEnabled, false);
  // The reply arrives as an edit of the interim "Checking…" message
  // from the defer, so read its visible form.
  assert.match(sentTextOf(visibleMessage(sent[0])), /rotation is off/i);
});

test(",fg auth add refuses to authorise an FG owner for someone else's role", async () => {
  const SECOND_ROLE_ID = "777777777777777777";
  const config = createStore(
    makeSettings({
      fgRoleOwners: { [FG_ROLE_ID]: USER_ID, [SECOND_ROLE_ID]: OTHER_ID },
      fgRoles: {
        [FG_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
        [SECOND_ROLE_ID]: {
          assignUserIds: [],
          assignRoleIds: [],
          shareUserIds: [],
          shareRoleIds: [],
        },
      },
    }),
  );
  const { message, sent } = createMessage({
    content: ",fg auth add <@333333333333333333>",
    roles: [{ id: FG_ROLE_ID }, { id: SECOND_ROLE_ID }],
    memberRoleIds: { [USER_ID]: [FG_ROLE_ID], [OTHER_ID]: [SECOND_ROLE_ID] },
  });
  assert.equal(await handlePrefixMessage(message, config.store), true);
  assert.match(
    sentTextOf(sent[0]),
    /already owns their own FG role, so they can't be authorised to share someone else's/i,
  );
  assert.deepEqual(config.getSettings().fgRoleSharers, {});
});
