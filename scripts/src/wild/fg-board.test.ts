import assert from "node:assert/strict";
import test from "node:test";
import { Client, Guild } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { ActivityStore } from "./activity.js";
import {
  FG_BOARD_REFRESH_INTERVAL_MS,
  buildLeaderboardEmbeds,
  disableFgBoards,
  parseBoardEmotes,
  rankBadge,
  refreshFgBoards,
  setupFgBoards,
} from "./fg-board.js";

const GUILD_ID = "111111111111111111";
const FG_ROLE_ID = "555555555555555555";
const FG_ROLE_2_ID = "666666666666666666";
const MEMBER_ID = "222222222222222222";
const CHANNEL_ID = "141414141414141414";
const CHANNEL_B_ID = "151515151515151515";
const DAY_MS = 24 * 60 * 60 * 1_000;
/** Noon UTC today: seeded activity never crosses a UTC midnight. */
const NOON_TODAY = Date.now() - (Date.now() % DAY_MS) + 12 * 60 * 60 * 1_000;

function fgRoleAccess(): GuildSettings["fgRoles"][string] {
  return { assignUserIds: [], assignRoleIds: [], shareUserIds: [], shareRoleIds: [] };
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
    fgBoardMessageIds: { message: null, voice: null },
    boardEmotesMessages: [],
    boardEmotesVoice: [],
    fgMains: {},
    ...partial,
  };
}

function createStore(initialSettings: GuildSettings = makeSettings()) {
  let settings = initialSettings;
  let saveCount = 0;
  const store = {
    get: (guildId: string) => {
      assert.equal(guildId, GUILD_ID);
      return JSON.parse(JSON.stringify(settings)) as GuildSettings;
    },
    set: async (guildId: string, next: GuildSettings) => {
      assert.equal(guildId, GUILD_ID);
      settings = JSON.parse(JSON.stringify(next)) as GuildSettings;
      saveCount += 1;
    },
  } as unknown as ConfigStore;
  return { store, getSettings: () => settings, getSaveCount: () => saveCount };
}

interface BoardPostedMessage {
  id: string;
  embeds: Array<{ toJSON: () => { title?: string; description?: string } }>;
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
        embeds: options.embeds as BoardPostedMessage["embeds"],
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

function makeGuild(channels: Array<Record<string, unknown>>, roleIds: string[] = [FG_ROLE_ID]) {
  const rolesCache = new Map(
    roleIds.map((roleId) => [roleId, { id: roleId, name: `Crew ${roleId.slice(-2)}` }]),
  );
  return {
    id: GUILD_ID,
    roles: { cache: rolesCache },
    channels: {
      cache: new Map(channels.map((channel) => [channel.id as string, channel])),
    },
  } as unknown as Guild;
}

function makeClient(guilds: Guild[]) {
  return {
    guilds: { cache: new Map(guilds.map((guild) => [guild.id, guild])) },
  } as unknown as Client;
}

/** Capture console.error (the [wild] board warnings) for one test. */
function captureConsoleError() {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  return { errors, restore: () => { console.error = original; } };
}

// ---------------------------------------------------------------------------
// parseBoardEmotes: one emoji per line, 1st-10th, blank = default
// ---------------------------------------------------------------------------

test("parseBoardEmotes accepts 10 lines, custom and Unicode mixed, blanks kept in place", () => {
  const parsed = parseBoardEmotes(
    [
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
    ].join("\n"),
  );
  assert.deepEqual(parsed, {
    ok: true,
    emotes: [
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
    ],
  });
});

test("parseBoardEmotes: fewer lines pad with defaults at render time; empty resets", () => {
  assert.deepEqual(parseBoardEmotes("⭐\n"), { ok: true, emotes: ["⭐"] });
  assert.deepEqual(parseBoardEmotes("🔥\n\n⭐"), {
    ok: true,
    emotes: ["🔥", "", "⭐"],
  });
  assert.deepEqual(parseBoardEmotes(""), { ok: true, emotes: [] });
  assert.deepEqual(parseBoardEmotes("\n\n"), { ok: true, emotes: [] });
  assert.deepEqual(parseBoardEmotes("   \n\t\n"), { ok: true, emotes: [] });
});

test("parseBoardEmotes rejects a bad line by number and a list past 10 lines", () => {
  assert.deepEqual(parseBoardEmotes("🔥\nhello\n⭐"), { ok: false, line: 2 });
  assert.deepEqual(parseBoardEmotes("🔥🔥"), { ok: false, line: 1 });
  assert.deepEqual(parseBoardEmotes("<:x>"), { ok: false, line: 1 });
  assert.deepEqual(parseBoardEmotes("<:name:notanid>"), { ok: false, line: 1 });
  assert.deepEqual(parseBoardEmotes("4"), { ok: false, line: 1 });
  assert.deepEqual(parseBoardEmotes("abc"), { ok: false, line: 1 });
  assert.deepEqual(
    parseBoardEmotes(Array.from({ length: 11 }, () => "🔥").join("\n")),
    { ok: false, line: 11 },
  );
});

test("parseBoardEmotes accepts a keycap digit and a family ZWJ emoji as one emoji", () => {
  assert.deepEqual(parseBoardEmotes("4️⃣"), { ok: true, emotes: ["4️⃣"] });
  assert.deepEqual(parseBoardEmotes("👨‍👩‍👧"), { ok: true, emotes: ["👨‍👩‍👧"] });
  assert.deepEqual(parseBoardEmotes("❤️"), { ok: true, emotes: ["❤️"] });
});

test("rankBadge uses the custom string verbatim, blank or missing falls back to the default", () => {
  assert.equal(rankBadge(["<:one:111111111111111111>", "", "⭐"], 0), "<:one:111111111111111111>");
  assert.equal(rankBadge(["<:one:111111111111111111>", "", "⭐"], 1), "🥈");
  assert.equal(rankBadge(["<:one:111111111111111111>", "", "⭐"], 2), "⭐");
  assert.equal(rankBadge(["⭐"], 3), "4️⃣");
  assert.equal(rankBadge([], 0), "🥇");
  assert.equal(rankBadge(undefined, 9), "🔟");
});

// ---------------------------------------------------------------------------
// Board embeds: custom emotes per type
// ---------------------------------------------------------------------------

test("buildLeaderboardEmbeds renders each type's custom emotes, defaults otherwise", () => {
  const guild = makeGuild([], [FG_ROLE_ID, FG_ROLE_2_ID]);
  const activity = new ActivityStore(null);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "board-emote-1", "1");
  activity.recordMessage(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID, NOON_TODAY, "board-emote-2", "1");
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, NOON_TODAY + 3_600_000, "2");
  const embeds = buildLeaderboardEmbeds(
    guild,
    activity,
    [FG_ROLE_ID, FG_ROLE_2_ID],
    "daily",
    NOON_TODAY,
    { message: ["<:gold:111111111111111111>"], voice: [] },
  );
  const messageDescription = embeds.message.toJSON().description ?? "";
  assert.match(messageDescription, /^─{24}\n<:gold:111111111111111111> <@&/);
  assert.match(messageDescription, /\n🥈 <@&/);
  const voiceDescription = embeds.voice.toJSON().description ?? "";
  assert.match(voiceDescription, /^─{24}\n🥇 <@&/);
});

// ---------------------------------------------------------------------------
// setup / off
// ---------------------------------------------------------------------------

test("setupFgBoards posts both daily boards and stores their ids", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, NOON_TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.channelId, CHANNEL_ID);
  assert.equal(posted.length, 2);
  assert.equal(posted[0].embeds[0].toJSON().title, "Daily Message Leaderboard");
  assert.equal(posted[1].embeds[0].toJSON().title, "Daily Voice Leaderboard");
  const settings = config.getSettings();
  assert.equal(settings.fgBoardEnabled, true);
  assert.equal(settings.fgBoardChannelId, CHANNEL_ID);
  assert.deepEqual(settings.fgBoardMessageIds, {
    message: posted[0].id,
    voice: posted[1].id,
  });
});

test("setupFgBoards in an unpostable channel fails and stores nothing", async () => {
  const { channel } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const broken = {
    ...channel,
    send: async () => {
      throw new Error("Missing Permissions");
    },
  };
  const config = createStore(makeSettings());
  const guild = makeGuild([broken as unknown as Record<string, unknown>]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, NOON_TODAY);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Couldn't post the leaderboards/);
  assert.equal(config.getSettings().fgBoardEnabled, false);
  assert.equal(config.getSettings().fgBoardChannelId, null);
  assert.equal(config.getSaveCount(), 0);
});

test("setupFgBoards in a missing channel fails and stores nothing", async () => {
  const config = createStore(makeSettings());
  const guild = makeGuild([]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, NOON_TODAY);
  assert.equal(result.ok, false);
  assert.equal(config.getSettings().fgBoardEnabled, false);
});

test("re-running setup in another channel deletes the old boards and posts fresh ones", async () => {
  const first = makePostableChannel(CHANNEL_ID, "leaderboards");
  const second = makePostableChannel(CHANNEL_B_ID, "boards-2");
  const config = createStore(makeSettings());
  const guild = makeGuild([
    first.channel as unknown as Record<string, unknown>,
    second.channel as unknown as Record<string, unknown>,
  ]);
  const activity = new ActivityStore(null);
  const firstResult = await setupFgBoards(guild, config.store, activity, CHANNEL_ID, NOON_TODAY);
  assert.equal(firstResult.ok, true);
  assert.equal(first.posted.length, 2);
  const secondResult = await setupFgBoards(guild, config.store, activity, CHANNEL_B_ID, NOON_TODAY);
  assert.equal(secondResult.ok, true);
  assert.equal(second.posted.length, 2);
  assert.equal(first.posted.every((message) => message.deleted), true);
  assert.equal(config.getSettings().fgBoardChannelId, CHANNEL_B_ID);
  assert.equal(config.getSettings().fgBoardMessageIds.message, second.posted[0].id);
});

test("re-running setup when the old channel is gone still posts fresh boards", async () => {
  const first = makePostableChannel(CHANNEL_ID, "leaderboards");
  const second = makePostableChannel(CHANNEL_B_ID, "boards-2");
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: CHANNEL_ID,
      fgBoardMessageIds: { message: "900000000000000001", voice: "900000000000000002" },
    }),
  );
  // The old channel is gone from the cache; only the new one exists.
  const guild = makeGuild([second.channel as unknown as Record<string, unknown>]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_B_ID, NOON_TODAY);
  assert.equal(result.ok, true);
  assert.equal(second.posted.length, 2);
  assert.equal(first.posted.length, 0);
});

test("disableFgBoards stops the refresh and leaves the posted boards in place", async () => {
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: CHANNEL_ID,
      fgBoardMessageIds: { message: "900000000000000001", voice: "900000000000000002" },
    }),
  );
  await disableFgBoards(config.store, GUILD_ID);
  assert.equal(config.getSettings().fgBoardEnabled, false);
  assert.equal(config.getSettings().fgBoardChannelId, CHANNEL_ID);
  assert.deepEqual(config.getSettings().fgBoardMessageIds, {
    message: "900000000000000001",
    voice: "900000000000000002",
  });
  const before = config.getSaveCount();
  await disableFgBoards(config.store, GUILD_ID);
  assert.equal(config.getSaveCount(), before);
});

// ---------------------------------------------------------------------------
// refresh: 10-minute interval
// ---------------------------------------------------------------------------

test("FG_BOARD_REFRESH_INTERVAL_MS is 10 minutes", () => {
  assert.equal(FG_BOARD_REFRESH_INTERVAL_MS, 10 * 60 * 1000);
});

test("refreshFgBoards edits both posted messages with fresh boards", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const activity = new ActivityStore(null);
  await setupFgBoards(guild, config.store, activity, CHANNEL_ID, NOON_TODAY);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "board-refresh-1", "1");
  await refreshFgBoards(makeClient([guild]), config.store, activity, NOON_TODAY);
  assert.equal(posted[0].edits.length, 1);
  assert.equal(posted[1].edits.length, 1);
  const edited = posted[0].edits[0].embeds as Array<{ toJSON: () => { description?: string } }>;
  assert.match(edited[0].toJSON().description ?? "", /\*\*1\*\* messages/);
  // Ids are unchanged: the messages were edited, not re-posted.
  assert.equal(config.getSettings().fgBoardMessageIds.message, posted[0].id);
  assert.equal(config.getSettings().fgBoardMessageIds.voice, posted[1].id);
});

test("refreshFgBoards re-posts a message deleted by hand and stores the new id", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const activity = new ActivityStore(null);
  await setupFgBoards(guild, config.store, activity, CHANNEL_ID, NOON_TODAY);
  const oldMessageId = posted[0].id;
  await posted[0].delete();
  const { errors, restore } = captureConsoleError();
  try {
    await refreshFgBoards(makeClient([guild]), config.store, activity, NOON_TODAY);
  } finally {
    restore();
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][1] ?? ""), /re-posting the message board/);
  assert.equal(posted.length, 3);
  assert.equal(config.getSettings().fgBoardMessageIds.message, posted[2].id);
  assert.notEqual(config.getSettings().fgBoardMessageIds.message, oldMessageId);
  // The voice board was still edited in place.
  assert.equal(posted[1].edits.length, 1);
});

test("refreshFgBoards with the channel gone logs a warning and keeps the config", async () => {
  const { channel } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: CHANNEL_ID,
      fgBoardMessageIds: { message: "900000000000000001", voice: "900000000000000002" },
    }),
  );
  // The channel is gone from the cache.
  const guild = makeGuild([]);
  void channel;
  const { errors, restore } = captureConsoleError();
  try {
    await refreshFgBoards(makeClient([guild]), config.store, new ActivityStore(null), NOON_TODAY);
  } finally {
    restore();
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][1] ?? ""), /is gone or not sendable/);
  const settings = config.getSettings();
  assert.equal(settings.fgBoardEnabled, true);
  assert.equal(settings.fgBoardChannelId, CHANNEL_ID);
  assert.deepEqual(settings.fgBoardMessageIds, {
    message: "900000000000000001",
    voice: "900000000000000002",
  });
});

test("refreshFgBoards skips guilds whose boards are off", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  await refreshFgBoards(makeClient([guild]), config.store, new ActivityStore(null), NOON_TODAY);
  assert.equal(posted.length, 0);
});
