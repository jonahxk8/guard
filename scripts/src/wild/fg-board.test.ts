import assert from "node:assert/strict";
import test from "node:test";
import { Client, Guild } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { ActivityStore } from "./activity.js";
import {
  FG_BOARD_REFRESH_INTERVAL_MS,
  LEADERBOARD_TITLE,
  buildLeaderboardEmbed,
  disableFgBoards,
  parseBoardEmotes,
  rankBadge,
  refreshFgBoards,
  resetFooterText,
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
    fgBoardMessageId: null,
    fgBoardTimeframe: "weekly",
    boardEmotes: [],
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
  embeds: Array<{ toJSON: () => { title?: string; description?: string; footer?: { text?: string } } }>;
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
// The single combined board: title, plain reset footer, both numbers
// ---------------------------------------------------------------------------

test("resetFooterText is plain words per timeframe, never a timestamp", () => {
  assert.equal(resetFooterText("daily"), "Reset in a day");
  assert.equal(resetFooterText("weekly"), "Reset in a week");
  assert.equal(resetFooterText("monthly"), "Reset in a month");
  for (const timeframe of ["daily", "weekly", "monthly"] as const) {
    assert.doesNotMatch(resetFooterText(timeframe), /<t:/);
  }
});

test("buildLeaderboardEmbed is one board titled 'FG Leaderboard' with a plain reset footer", () => {
  const guild = makeGuild([], [FG_ROLE_ID, FG_ROLE_2_ID]);
  const activity = new ActivityStore(null);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "board-one-1", "1");
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, NOON_TODAY + 3_600_000, "2");
  for (const timeframe of ["daily", "weekly", "monthly"] as const) {
    const embed = buildLeaderboardEmbed(
      guild,
      activity,
      [FG_ROLE_ID, FG_ROLE_2_ID],
      timeframe,
      NOON_TODAY,
    );
    const json = embed.toJSON();
    assert.equal(json.title, "FG Leaderboard");
    assert.equal(json.title, LEADERBOARD_TITLE);
    // Regression: the footer used to render literally as
    // "Reset <t:1796256000:R>" — footers never parse timestamps.
    assert.doesNotMatch(json.footer?.text ?? "", /<t:/);
    assert.equal(json.footer?.text, resetFooterText(timeframe));
  }
  const daily = buildLeaderboardEmbed(guild, activity, [FG_ROLE_ID], "daily", NOON_TODAY).toJSON();
  assert.equal(daily.footer?.text, "Reset in a day");
});

test("buildLeaderboardEmbed ranks by combined score and shows both numbers per row", () => {
  const roleIds = Array.from({ length: 12 }, (_, i) => `6000000000000000${String(i).padStart(2, "0")}`);
  const guild = makeGuild([], roleIds);
  const activity = new ActivityStore(null);
  const now = NOON_TODAY;
  for (let i = 0; i < 12; i++) {
    for (let m = 0; m < i; m++) {
      activity.recordMessage(GUILD_ID, roleIds[i], MEMBER_ID, now, `board-rank-${i}-${m}`, "1");
    }
    if (i % 2 === 0) {
      activity.creditVc(GUILD_ID, roleIds[i], MEMBER_ID, now, now + 3_600_000, "2");
    }
  }
  const embed = buildLeaderboardEmbed(guild, activity, roleIds, "daily", now).toJSON();
  const rows = (embed.description ?? "").split("\n");
  assert.equal(rows[0], "─".repeat(24));
  // Combined score: crew i has i messages + (even ? 120 VC pts : 0),
  // so the even crews lead, then the odd ones by messages.
  assert.equal(rows.length, 11);
  assert.equal(rows[1], `🥇 <@&${roleIds[10]}> - **10** msgs · **1h**`);
  assert.equal(rows[2], `🥈 <@&${roleIds[8]}> - **8** msgs · **1h**`);
  assert.equal(rows[3], `🥉 <@&${roleIds[6]}> - **6** msgs · **1h**`);
  assert.equal(rows[6], `6️⃣ <@&${roleIds[0]}> - **0** msgs · **1h**`);
  assert.equal(rows[7], `7️⃣ <@&${roleIds[11]}> - **11** msgs · **0h**`);
  assert.equal(rows[10], `🔟 <@&${roleIds[5]}> - **5** msgs · **0h**`);
});

test("buildLeaderboardEmbed uses '1 msg', commas, and compact hours", () => {
  const roleB = "600000000000000099";
  const guild = makeGuild([], [FG_ROLE_ID, roleB]);
  const activity = new ActivityStore(null);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "board-singular-1", "1");
  for (let i = 0; i < 1510; i++) {
    activity.recordMessage(GUILD_ID, roleB, MEMBER_ID, NOON_TODAY, `board-comma-${i}`, "1");
  }
  activity.creditVc(GUILD_ID, roleB, MEMBER_ID, NOON_TODAY, NOON_TODAY + 5_400_000, "2");
  const embed = buildLeaderboardEmbed(guild, activity, [FG_ROLE_ID, roleB], "daily", NOON_TODAY).toJSON();
  const rows = (embed.description ?? "").split("\n");
  assert.equal(rows[1], `🥇 <@&${roleB}> - **1,510** msgs · **1.5h**`);
  assert.equal(rows[2], `🥈 <@&${FG_ROLE_ID}> - **1** msg · **0h**`);
});

test("buildLeaderboardEmbed with no activity says 'No activity yet.'", () => {
  const guild = makeGuild([], [FG_ROLE_ID]);
  const activity = new ActivityStore(null);
  const embed = buildLeaderboardEmbed(guild, activity, [FG_ROLE_ID], "daily", NOON_TODAY).toJSON();
  assert.equal(embed.title, "FG Leaderboard");
  assert.equal(embed.description, "No activity yet.");
  assert.equal(embed.footer?.text, "Reset in a day");
});

test("buildLeaderboardEmbed renders the single custom emote list, defaults otherwise", () => {
  const guild = makeGuild([], [FG_ROLE_ID, FG_ROLE_2_ID]);
  const activity = new ActivityStore(null);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "board-emote-1", "1");
  activity.recordMessage(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID, NOON_TODAY, "board-emote-2", "1");
  activity.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, NOON_TODAY + 3_600_000, "2");
  const embed = buildLeaderboardEmbed(
    guild,
    activity,
    [FG_ROLE_ID, FG_ROLE_2_ID],
    "daily",
    NOON_TODAY,
    ["<:gold:111111111111111111>"],
  ).toJSON();
  const rows = (embed.description ?? "").split("\n");
  assert.equal(rows[0], "─".repeat(24));
  assert.match(rows[1], /<:gold:111111111111111111> <@&/);
  assert.match(rows[2], /🥈 <@&/);
});

// ---------------------------------------------------------------------------
// setup / off
// ---------------------------------------------------------------------------

test("setupFgBoards posts one weekly board by default and stores its id + timeframe", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, "weekly", NOON_TODAY);
  assert.equal(result.ok, true);
  assert.equal(result.channelId, CHANNEL_ID);
  assert.equal(result.timeframe, "weekly");
  assert.equal(posted.length, 1);
  assert.equal(posted[0].embeds[0].toJSON().title, "FG Leaderboard");
  assert.equal(posted[0].embeds[0].toJSON().footer?.text, "Reset in a week");
  assert.equal(result.messageId, posted[0].id);
  const settings = config.getSettings();
  assert.equal(settings.fgBoardEnabled, true);
  assert.equal(settings.fgBoardChannelId, CHANNEL_ID);
  assert.equal(settings.fgBoardMessageId, posted[0].id);
  assert.equal(settings.fgBoardTimeframe, "weekly");
});

test("setupFgBoards with an explicit timeframe stores and posts that window", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const daily = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, "daily", NOON_TODAY);
  assert.equal(daily.ok, true);
  assert.equal(daily.timeframe, "daily");
  assert.equal(posted[0].embeds[0].toJSON().footer?.text, "Reset in a day");
  assert.equal(config.getSettings().fgBoardTimeframe, "daily");
  const monthly = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, "monthly", NOON_TODAY);
  assert.equal(monthly.ok, true);
  assert.equal(monthly.timeframe, "monthly");
  assert.equal(posted[1].embeds[0].toJSON().footer?.text, "Reset in a month");
  assert.equal(config.getSettings().fgBoardTimeframe, "monthly");
  // Re-posting with a new timeframe deleted the old board message.
  assert.equal(posted[0].deleted, true);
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
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, "weekly", NOON_TODAY);
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Couldn't post the leaderboard/);
  assert.equal(config.getSettings().fgBoardEnabled, false);
  assert.equal(config.getSettings().fgBoardChannelId, null);
  assert.equal(config.getSaveCount(), 0);
});

test("setupFgBoards in a missing channel fails and stores nothing", async () => {
  const config = createStore(makeSettings());
  const guild = makeGuild([]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_ID, "weekly", NOON_TODAY);
  assert.equal(result.ok, false);
  assert.equal(config.getSettings().fgBoardEnabled, false);
});

test("re-running setup in another channel deletes the old board and posts a fresh one", async () => {
  const first = makePostableChannel(CHANNEL_ID, "leaderboards");
  const second = makePostableChannel(CHANNEL_B_ID, "boards-2");
  const config = createStore(makeSettings());
  const guild = makeGuild([
    first.channel as unknown as Record<string, unknown>,
    second.channel as unknown as Record<string, unknown>,
  ]);
  const activity = new ActivityStore(null);
  const firstResult = await setupFgBoards(guild, config.store, activity, CHANNEL_ID, "weekly", NOON_TODAY);
  assert.equal(firstResult.ok, true);
  assert.equal(first.posted.length, 1);
  const secondResult = await setupFgBoards(guild, config.store, activity, CHANNEL_B_ID, "weekly", NOON_TODAY);
  assert.equal(secondResult.ok, true);
  assert.equal(second.posted.length, 1);
  assert.equal(first.posted.every((message) => message.deleted), true);
  assert.equal(config.getSettings().fgBoardChannelId, CHANNEL_B_ID);
  assert.equal(config.getSettings().fgBoardMessageId, second.posted[0].id);
});

test("re-running setup when the old channel is gone still posts a fresh board", async () => {
  const first = makePostableChannel(CHANNEL_ID, "leaderboards");
  const second = makePostableChannel(CHANNEL_B_ID, "boards-2");
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: CHANNEL_ID,
      fgBoardMessageId: "900000000000000001",
    }),
  );
  // The old channel is gone from the cache; only the new one exists.
  const guild = makeGuild([second.channel as unknown as Record<string, unknown>]);
  const result = await setupFgBoards(guild, config.store, new ActivityStore(null), CHANNEL_B_ID, "weekly", NOON_TODAY);
  assert.equal(result.ok, true);
  assert.equal(second.posted.length, 1);
  assert.equal(first.posted.length, 0);
});

test("disableFgBoards stops the refresh and leaves the posted board in place", async () => {
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: CHANNEL_ID,
      fgBoardMessageId: "900000000000000001",
    }),
  );
  await disableFgBoards(config.store, GUILD_ID);
  assert.equal(config.getSettings().fgBoardEnabled, false);
  assert.equal(config.getSettings().fgBoardChannelId, CHANNEL_ID);
  assert.equal(config.getSettings().fgBoardMessageId, "900000000000000001");
  const before = config.getSaveCount();
  await disableFgBoards(config.store, GUILD_ID);
  assert.equal(config.getSaveCount(), before);
});

// ---------------------------------------------------------------------------
// refresh: 30-second interval
// ---------------------------------------------------------------------------

test("FG_BOARD_REFRESH_INTERVAL_MS is 30 seconds", () => {
  assert.equal(FG_BOARD_REFRESH_INTERVAL_MS, 30 * 1000);
});

test("refreshFgBoards edits the one posted message with a fresh board", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const activity = new ActivityStore(null);
  await setupFgBoards(guild, config.store, activity, CHANNEL_ID, "weekly", NOON_TODAY);
  activity.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, NOON_TODAY, "board-refresh-1", "1");
  await refreshFgBoards(makeClient([guild]), config.store, activity, NOON_TODAY);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].edits.length, 1);
  const edited = posted[0].edits[0].embeds as Array<{ toJSON: () => { description?: string; title?: string; footer?: { text?: string } } }>;
  assert.equal(edited[0].toJSON().title, "FG Leaderboard");
  assert.equal(edited[0].toJSON().footer?.text, "Reset in a week");
  assert.match(edited[0].toJSON().description ?? "", /\*\*1\*\* msg · \*\*0h\*\*/);
  // Id is unchanged: the message was edited, not re-posted.
  assert.equal(config.getSettings().fgBoardMessageId, posted[0].id);
});

test("refreshFgBoards renders the stored timeframe, not always weekly", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgRoles: { [FG_ROLE_ID]: fgRoleAccess() },
      fgRoleOwners: { [FG_ROLE_ID]: MEMBER_ID },
    }),
  );
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const activity = new ActivityStore(null);
  await setupFgBoards(guild, config.store, activity, CHANNEL_ID, "daily", NOON_TODAY);
  await refreshFgBoards(makeClient([guild]), config.store, activity, NOON_TODAY);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].edits.length, 1);
  const edited = posted[0].edits[0].embeds as Array<{ toJSON: () => { footer?: { text?: string } } }>;
  assert.equal(edited[0].toJSON().footer?.text, "Reset in a day");
  assert.equal(config.getSettings().fgBoardTimeframe, "daily");
});

test("refreshFgBoards re-posts a message deleted by hand and stores the new id", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const activity = new ActivityStore(null);
  await setupFgBoards(guild, config.store, activity, CHANNEL_ID, "weekly", NOON_TODAY);
  const oldMessageId = posted[0].id;
  await posted[0].delete();
  const { errors, restore } = captureConsoleError();
  try {
    await refreshFgBoards(makeClient([guild]), config.store, activity, NOON_TODAY);
  } finally {
    restore();
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][1] ?? ""), /re-posting the board/);
  assert.equal(posted.length, 2);
  assert.equal(config.getSettings().fgBoardMessageId, posted[1].id);
  assert.notEqual(config.getSettings().fgBoardMessageId, oldMessageId);
});

test("refreshFgBoards keeps the stored message when the edit fails transiently", async () => {
  // A transient edit failure (not 10008 Unknown Message) must NOT
  // re-post: re-posting on it would orphan the old board and post a
  // duplicate on every 30-second refresh. The stored id is kept and
  // the next refresh retries the edit.
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  const activity = new ActivityStore(null);
  await setupFgBoards(guild, config.store, activity, CHANNEL_ID, "weekly", NOON_TODAY);
  const oldMessageId = posted[0].id;
  const editImpl = posted[0].edit;
  posted[0].edit = (async () => {
    throw new Error("Service Unavailable");
  }) as unknown as typeof editImpl;
  const { errors, restore } = captureConsoleError();
  try {
    await refreshFgBoards(makeClient([guild]), config.store, activity, NOON_TODAY);
  } finally {
    restore();
  }
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][1] ?? ""), /will retry next refresh/);
  assert.equal(posted.length, 1);
  assert.equal(config.getSettings().fgBoardMessageId, oldMessageId);
});

test("refreshFgBoards with the channel gone logs a warning and keeps the config", async () => {
  const { channel } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(
    makeSettings({
      fgBoardEnabled: true,
      fgBoardChannelId: CHANNEL_ID,
      fgBoardMessageId: "900000000000000001",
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
  assert.equal(settings.fgBoardMessageId, "900000000000000001");
});

test("refreshFgBoards skips guilds whose board is off", async () => {
  const { channel, posted } = makePostableChannel(CHANNEL_ID, "leaderboards");
  const config = createStore(makeSettings());
  const guild = makeGuild([channel as unknown as Record<string, unknown>]);
  await refreshFgBoards(makeClient([guild]), config.store, new ActivityStore(null), NOON_TODAY);
  assert.equal(posted.length, 0);
});
