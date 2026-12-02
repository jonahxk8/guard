import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { Client, Message, VoiceState } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import {
  ActivityStore,
  ActivityTracker,
  datesForTimeframe,
  formatCount,
  formatCountCommas,
  formatHours,
  formatHoursCompact,
  formatHoursOneDecimal,
  formatMessageCount,
  formatStatbotDate,
  formatVcDuration,
  pointsFor,
  rangeDates,
  sparkline,
  timeframeResetMs,
  utcDateString,
} from "./activity.js";

const GUILD_ID = "111111111111111111";
const FG_ROLE_ID = "555555555555555555";
const FG_ROLE_2_ID = "666666666666666666";
const MEMBER_ID = "222222222222222222";
const OTHER_ID = "333333333333333333";
const BOT_ID = "444444444444444444";
const VC_CHANNEL_ID = "777777777777777777";
const VC_CHANNEL_2_ID = "888888888888888888";
const AFK_CHANNEL_ID = "999999999999999999";

const DAY_MS = 24 * 60 * 60 * 1_000;
/** Noon UTC, 2026-12-01 — a fixed clock for the tests. */
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

function makeSettings(partial: Partial<GuildSettings> = {}): GuildSettings {
  return {
    protectedRoleIds: [],
    allowedUserIds: [],
    allowedRoleIds: [],
    fgStaffUserIds: [],
    fgStaffRoleIds: [],
    fgRoles: {
      [FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
    },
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

function fakeSettingsStore(settings: GuildSettings): ConfigStore {
  return { get: () => settings } as unknown as ConfigStore;
}

function makeMember(
  id: string,
  roleIds: string[],
  bot = false,
): {
  id: string;
  user: { id: string; bot: boolean; username: string };
  displayName: string;
  roles: { cache: { has: (roleId: string) => boolean } };
  setRoles: (roleIds: string[]) => void;
} {
  let held = new Set(roleIds);
  return {
    id,
    user: {
      id,
      bot,
      username: id === MEMBER_ID ? "Alex" : id === OTHER_ID ? "Sam" : "Bot",
    },
    displayName: id === MEMBER_ID ? "Alex" : id === OTHER_ID ? "Sam" : "Bot",
    roles: { cache: { has: (roleId: string) => held.has(roleId) } },
    setRoles: (next: string[]) => {
      held = new Set(next);
    },
  };
}

function makeMessage(options: {
  id?: string;
  authorId?: string;
  bot?: boolean;
  content?: string;
  member?: unknown;
  guild?: unknown;
  textBased?: boolean;
  channelId?: string;
}): Message {
  return {
    id: options.id ?? `msg-${Math.random().toString(36).slice(2)}`,
    author: {
      id: options.authorId ?? MEMBER_ID,
      bot: options.bot ?? false,
    },
    guild: options.guild === undefined ? { id: GUILD_ID } : options.guild,
    channel: {
      id: options.channelId ?? "111111111111111112",
      isTextBased: () => options.textBased ?? true,
    },
    channelId: options.channelId ?? "111111111111111112",
    content: options.content ?? "hello there",
    member: options.member ?? makeMember(options.authorId ?? MEMBER_ID, [FG_ROLE_ID]),
  } as unknown as Message;
}

interface VoiceSetup {
  guild: Record<string, unknown>;
  channel: { id: string; members: Map<string, unknown> };
  channel2: { id: string; members: Map<string, unknown> };
  afk: { id: string; members: Map<string, unknown> };
  voiceStates: Map<string, Record<string, unknown>>;
  members: Map<string, ReturnType<typeof makeMember>>;
  memberFor: (id: string, roleIds?: string[], bot?: boolean) => ReturnType<typeof makeMember>;
  /** Join a channel: updates the fake caches, returns old/new states. */
  join: (
    memberId: string,
    channel: { id: string; members: Map<string, unknown> },
    overrides?: { mute?: boolean; deaf?: boolean; bot?: boolean; roleIds?: string[] },
  ) => { oldState: VoiceState; newState: VoiceState };
  /** Leave voice entirely. */
  leave: (memberId: string) => { oldState: VoiceState; newState: VoiceState };
  /** Toggle mute/deaf in place. */
  setMuted: (
    memberId: string,
    overrides: { mute?: boolean; deaf?: boolean },
  ) => { oldState: VoiceState; newState: VoiceState };
}

function makeVoiceSetup(afkChannelId: string | null = AFK_CHANNEL_ID): VoiceSetup {
  const channel = { id: VC_CHANNEL_ID, members: new Map<string, unknown>() };
  const channel2 = { id: VC_CHANNEL_2_ID, members: new Map<string, unknown>() };
  const afk = { id: AFK_CHANNEL_ID, members: new Map<string, unknown>() };
  const channels = new Map<string, unknown>([
    [VC_CHANNEL_ID, channel],
    [VC_CHANNEL_2_ID, channel2],
    [AFK_CHANNEL_ID, afk],
  ]);
  const voiceStates = new Map<string, Record<string, unknown>>();
  const members = new Map<string, ReturnType<typeof makeMember>>();
  const guild = {
    id: GUILD_ID,
    afkChannelId,
    voiceStates: { cache: voiceStates },
    members: {
      cache: members,
      fetch: async (arg: { user?: string } | string) => {
        const id = typeof arg === "string" ? arg : (arg.user ?? "");
        return members.get(id) ?? null;
      },
    },
    channels: { cache: channels },
  };
  const memberFor = (id: string, roleIds: string[] = [FG_ROLE_ID], bot = false) => {
    if (!members.has(id)) members.set(id, makeMember(id, roleIds, bot));
    return members.get(id)!;
  };
  const makeState = (
    member: ReturnType<typeof makeMember>,
    chan: { id: string; members: Map<string, unknown> } | null,
    overrides: { mute?: boolean; deaf?: boolean } = {},
  ): Record<string, unknown> => ({
    id: member.id,
    guild,
    member,
    channelId: chan?.id ?? null,
    channel: chan,
    mute: overrides.mute ?? false,
    deaf: overrides.deaf ?? false,
  });
  const join = (
    memberId: string,
    chan: { id: string; members: Map<string, unknown> },
    overrides: { mute?: boolean; deaf?: boolean; bot?: boolean; roleIds?: string[] } = {},
  ) => {
    const member = memberFor(memberId, overrides.roleIds ?? [FG_ROLE_ID], overrides.bot ?? false);
    const oldChannelId = voiceStates.get(memberId)?.channelId as string | null;
    const oldChannel = oldChannelId
      ? (channels.get(oldChannelId) as { id: string; members: Map<string, unknown> })
      : null;
    const oldState = makeState(member, oldChannel, {
      mute: (voiceStates.get(memberId)?.mute as boolean | undefined) ?? false,
      deaf: (voiceStates.get(memberId)?.deaf as boolean | undefined) ?? false,
    });
    if (oldChannel) oldChannel.members.delete(memberId);
    chan.members.set(memberId, member);
    const newState = makeState(member, chan, overrides);
    voiceStates.set(memberId, newState);
    return {
      oldState: oldState as unknown as VoiceState,
      newState: newState as unknown as VoiceState,
    };
  };
  const leave = (memberId: string) => {
    const member = memberFor(memberId);
    const oldChannelId = voiceStates.get(memberId)?.channelId as string | null;
    const oldChannel = oldChannelId
      ? (channels.get(oldChannelId) as { id: string; members: Map<string, unknown> })
      : null;
    const oldState = makeState(member, oldChannel, {
      mute: (voiceStates.get(memberId)?.mute as boolean | undefined) ?? false,
      deaf: (voiceStates.get(memberId)?.deaf as boolean | undefined) ?? false,
    });
    if (oldChannel) oldChannel.members.delete(memberId);
    voiceStates.delete(memberId);
    return {
      oldState: oldState as unknown as VoiceState,
      newState: makeState(member, null) as unknown as VoiceState,
    };
  };
  const setMuted = (
    memberId: string,
    overrides: { mute?: boolean; deaf?: boolean },
  ) => {
    const member = memberFor(memberId);
    const channelId = voiceStates.get(memberId)?.channelId as string | null;
    const chan = channelId
      ? (channels.get(channelId) as { id: string; members: Map<string, unknown> })
      : null;
    const oldState = makeState(member, chan, {
      mute: (voiceStates.get(memberId)?.mute as boolean | undefined) ?? false,
      deaf: (voiceStates.get(memberId)?.deaf as boolean | undefined) ?? false,
    });
    const newState = makeState(member, chan, overrides);
    voiceStates.set(memberId, newState);
    return {
      oldState: oldState as unknown as VoiceState,
      newState: newState as unknown as VoiceState,
    };
  };
  return {
    guild,
    channel,
    channel2,
    afk,
    voiceStates,
    members,
    memberFor,
    join,
    leave,
    setMuted,
  };
}

function fakeClient(guilds: Array<Record<string, unknown>>): Client {
  return {
    guilds: { cache: new Map(guilds.map((guild) => [guild.id as string, guild])) },
  } as unknown as Client;
}

// ---------------------------------------------------------------------------
// Scoring and date helpers
// ---------------------------------------------------------------------------

test("pointsFor: 1 message = 1 pt, 1 VC minute = 2 pts, whole minutes only", () => {
  assert.equal(pointsFor(5, 150), 9);
  assert.equal(pointsFor(0, 59), 0);
  assert.equal(pointsFor(0, 60), 2);
  assert.equal(pointsFor(3, 0), 3);
});

test("formatVcDuration renders minutes and hours", () => {
  assert.equal(formatVcDuration(0), "0 min");
  assert.equal(formatVcDuration(45 * 60), "45 min");
  assert.equal(formatVcDuration(60 * 60), "1h");
  assert.equal(formatVcDuration(130 * 60), "2h 10m");
});

test("formatCount is plain below 1000 and Statbot-style k above", () => {
  assert.equal(formatCount(0), "0");
  assert.equal(formatCount(409), "409");
  assert.equal(formatCount(999), "999");
  assert.equal(formatCount(1000), "1k");
  assert.equal(formatCount(1500), "1.5k");
  assert.equal(formatCount(1510), "1.51k");
  assert.equal(formatCount(3340), "3.34k");
  assert.equal(formatCount(1_500_000), "1.5M");
});

test("formatHours is always two decimals", () => {
  assert.equal(formatHours(0), "0.00 hours");
  assert.equal(formatHours(21_780), "6.05 hours");
  assert.equal(formatHours(44_100), "12.25 hours");
  assert.equal(formatHours(60_732), "16.87 hours");
});

test("formatHoursCompact is minimalist: at most 1 decimal, '.0' trimmed, 'h' unit", () => {
  assert.equal(formatHoursCompact(0), "0h");
  assert.equal(formatHoursCompact(120), "0h");
  assert.equal(formatHoursCompact(7_200), "2h");
  assert.equal(formatHoursCompact(45_000), "12.5h");
  assert.equal(formatHoursCompact(5_400), "1.5h");
  assert.equal(formatHoursCompact(1_800), "0.5h");
  assert.equal(formatHoursCompact(3_600), "1h");
  // Floor, never round up: 59m59s is "0.9h", not "1h".
  assert.equal(formatHoursCompact(3_599), "0.9h");
});

test("formatMessageCount uses commas and correct singular/plural", () => {
  assert.equal(formatMessageCount(0), "0 messages");
  assert.equal(formatMessageCount(1), "1 message");
  assert.equal(formatMessageCount(2), "2 messages");
  assert.equal(formatMessageCount(29), "29 messages");
  assert.equal(formatMessageCount(1510), "1,510 messages");
});

test("formatStatbotDate is UTC and reads like Statbot", () => {
  assert.equal(formatStatbotDate(new Date(Date.UTC(2020, 9, 7))), "October 7, 2020");
  assert.equal(formatStatbotDate(new Date(Date.UTC(2026, 10, 19))), "November 19, 2026");
  assert.equal(formatStatbotDate(new Date(Date.UTC(2026, 0, 1))), "January 1, 2026");
});

test("sparkline scales to the max and is flat on all-zero data", () => {
  assert.equal(sparkline([]), "");
  assert.equal(sparkline([0, 0, 0]), "▁▁▁");
  assert.equal(sparkline([0, 5, 10]), "▁▅█");
  assert.equal(sparkline([10, 10, 10]), "███");
  // 14 days, oldest left: only the newest day has activity.
  assert.equal(sparkline([...Array(13).fill(0), 4]), "▁▁▁▁▁▁▁▁▁▁▁▁▁█");
});

test("rangeDates covers today plus the previous days", () => {
  assert.deepEqual(rangeDates(T0, 1), [utcDateString(T0)]);
  assert.deepEqual(rangeDates(T0, 3), [
    utcDateString(T0 - 2 * DAY_MS),
    utcDateString(T0 - DAY_MS),
    utcDateString(T0),
  ]);
});

test("Bleed formatters: commas for counts, one decimal for voice hours", () => {
  assert.equal(formatCountCommas(0), "0");
  assert.equal(formatCountCommas(999), "999");
  assert.equal(formatCountCommas(1000), "1,000");
  assert.equal(formatCountCommas(1510), "1,510");
  assert.equal(formatCountCommas(1_500_000), "1,500,000");
  assert.equal(formatHoursOneDecimal(0), "0.0");
  assert.equal(formatHoursOneDecimal(60), "0.0");
  assert.equal(formatHoursOneDecimal(1800), "0.5");
  assert.equal(formatHoursOneDecimal(3600), "1.0");
  assert.equal(formatHoursOneDecimal(5400), "1.5");
  assert.equal(formatHoursOneDecimal(45_000), "12.5");
});

test("datesForTimeframe: daily is today, weekly is Monday to today, monthly is the 1st to today", () => {
  // T0 is Tuesday 2026-12-01 noon UTC; its Monday is 2026-11-30.
  assert.deepEqual(datesForTimeframe(T0, "daily"), ["2026-12-01"]);
  assert.deepEqual(datesForTimeframe(T0, "weekly"), [
    "2026-11-30",
    "2026-12-01",
  ]);
  assert.deepEqual(datesForTimeframe(T0, "monthly"), ["2026-12-01"]);
  // Sunday 2026-12-06: the week runs Monday 11-30 through Sunday 12-06.
  const sunday = Date.UTC(2026, 11, 6, 15, 0, 0);
  assert.deepEqual(datesForTimeframe(sunday, "weekly"), [
    "2026-11-30",
    "2026-12-01",
    "2026-12-02",
    "2026-12-03",
    "2026-12-04",
    "2026-12-05",
    "2026-12-06",
  ]);
  assert.deepEqual(datesForTimeframe(sunday, "monthly"), [
    "2026-12-01",
    "2026-12-02",
    "2026-12-03",
    "2026-12-04",
    "2026-12-05",
    "2026-12-06",
  ]);
  // Monday 2026-11-30: the week is just today.
  const monday = Date.UTC(2026, 10, 30, 9, 0, 0);
  assert.deepEqual(datesForTimeframe(monday, "weekly"), ["2026-11-30"]);
  assert.deepEqual(datesForTimeframe(monday, "monthly"), [
    "2026-11-01",
    "2026-11-02",
    "2026-11-03",
    "2026-11-04",
    "2026-11-05",
    "2026-11-06",
    "2026-11-07",
    "2026-11-08",
    "2026-11-09",
    "2026-11-10",
    "2026-11-11",
    "2026-11-12",
    "2026-11-13",
    "2026-11-14",
    "2026-11-15",
    "2026-11-16",
    "2026-11-17",
    "2026-11-18",
    "2026-11-19",
    "2026-11-20",
    "2026-11-21",
    "2026-11-22",
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-26",
    "2026-11-27",
    "2026-11-28",
    "2026-11-29",
    "2026-11-30",
  ]);
});

test("timeframeResetMs: next UTC midnight, next Monday, 1st of next month", () => {
  // T0 is Tuesday 2026-12-01 noon UTC.
  assert.equal(timeframeResetMs(T0, "daily"), Date.UTC(2026, 11, 2));
  assert.equal(timeframeResetMs(T0, "weekly"), Date.UTC(2026, 11, 7));
  assert.equal(timeframeResetMs(T0, "monthly"), Date.UTC(2027, 0, 1));
  // Sunday 2026-12-06: the weekly reset is still the next Monday.
  const sunday = Date.UTC(2026, 11, 6, 15, 0, 0);
  assert.equal(timeframeResetMs(sunday, "weekly"), Date.UTC(2026, 11, 7));
  assert.equal(timeframeResetMs(sunday, "monthly"), Date.UTC(2027, 0, 1));
  // Monday 2026-11-30: the weekly reset is 7 days out, the monthly
  // reset is the next day (Dec 1).
  const monday = Date.UTC(2026, 10, 30, 9, 0, 0);
  assert.equal(timeframeResetMs(monday, "weekly"), Date.UTC(2026, 11, 7));
  assert.equal(timeframeResetMs(monday, "monthly"), Date.UTC(2026, 11, 1));
});

// ---------------------------------------------------------------------------
// Store: counting, dedupe, day splits, ranking
// ---------------------------------------------------------------------------

test("recordMessage counts once and dedupes by message id", () => {
  const store = new ActivityStore(null);
  assert.equal(store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "m1"), true);
  assert.equal(store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "m1"), false);
  assert.equal(store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "m2"), true);
  const totals = store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID);
  assert.deepEqual(totals, { messages: 2, vcSeconds: 0, points: 2 });
});

test("seen message ids are capped, oldest dropped first", () => {
  const store = new ActivityStore(null);
  for (let i = 0; i < 5005; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, `m${i}`);
  }
  // m0..m4 were pushed out; they count again.
  assert.equal(store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "m0"), true);
  // m5004 is still remembered; it does not count again.
  assert.equal(store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "m5004"), false);
});

test("creditVc splits a session across midnight into both days", () => {
  const store = new ActivityStore(null);
  const start = Date.UTC(2026, 11, 1, 23, 59, 0);
  const end = Date.UTC(2026, 11, 2, 0, 1, 0);
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, start, end);
  assert.deepEqual(
    store.getUserRangeStats(GUILD_ID, FG_ROLE_ID, MEMBER_ID, ["2026-12-01"]),
    { messages: 0, vcSeconds: 60 },
  );
  assert.deepEqual(
    store.getUserRangeStats(GUILD_ID, FG_ROLE_ID, MEMBER_ID, ["2026-12-02"]),
    { messages: 0, vcSeconds: 60 },
  );
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 120);
});

test("creditVc drops a sub-second remainder and ignores an empty range", () => {
  const store = new ActivityStore(null);
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0 + 1500);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 1);
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0);
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0 + 1000, T0);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 1);
});

test("ranges: today, last 7 days, last 30 days", () => {
  const store = new ActivityStore(null);
  const seed = (daysAgo: number, messages: number) => {
    for (let i = 0; i < messages; i++) {
      store.recordMessage(
        GUILD_ID,
        FG_ROLE_ID,
        MEMBER_ID,
        T0 - daysAgo * DAY_MS,
        `m-${daysAgo}-${i}`,
      );
    }
  };
  seed(0, 2);
  seed(5, 3);
  seed(20, 4);
  seed(40, 5);
  assert.deepEqual(
    store.getUserRangeStats(GUILD_ID, FG_ROLE_ID, MEMBER_ID, rangeDates(T0, 1)),
    { messages: 2, vcSeconds: 0 },
  );
  assert.deepEqual(
    store.getUserRangeStats(GUILD_ID, FG_ROLE_ID, MEMBER_ID, rangeDates(T0, 7)),
    { messages: 5, vcSeconds: 0 },
  );
  assert.deepEqual(
    store.getUserRangeStats(GUILD_ID, FG_ROLE_ID, MEMBER_ID, rangeDates(T0, 30)),
    { messages: 9, vcSeconds: 0 },
  );
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 14);
});

test("getTopCrews orders by points, breaks ties on messages, caps at 10", () => {
  const store = new ActivityStore(null);
  // Role ids as strings, not arithmetic: 6e17 + i collapses in float64
  // (integers that big are not exact) and several roles would merge.
  const roleIdFor = (i: number) => `6000000000000000${String(i).padStart(2, "0")}`;
  for (let i = 0; i < 12; i++) {
    const roleId = roleIdFor(i);
    // Role i gets i messages; even roles also get 60 VC seconds (2 pts).
    for (let m = 0; m < i; m++) {
      store.recordMessage(GUILD_ID, roleId, MEMBER_ID, T0, `top-${i}-${m}`);
    }
    if (i % 2 === 0) {
      store.creditVc(GUILD_ID, roleId, MEMBER_ID, T0, T0 + 60_000);
    }
  }
  const top = store.getTopCrews(
    GUILD_ID,
    Array.from({ length: 12 }, (_, i) => roleIdFor(i)),
    10,
  );
  assert.equal(top.length, 10);
  // Role 10 leads: 10 messages + 60 VC seconds (2 pts) = 12 points.
  // Role 11 is next with 11 messages and no VC time.
  assert.equal(top[0].points, 12);
  assert.equal(top[0].roleId, "600000000000000010");
  assert.equal(top[1].points, 11);
  assert.equal(top[1].roleId, "600000000000000011");
  for (let i = 1; i < top.length; i++) {
    assert.ok(top[i - 1].points >= top[i].points);
  }
  // Empty crews never appear.
  assert.deepEqual(store.getTopCrews(GUILD_ID, [FG_ROLE_ID], 10), []);
});

test("getTopCrewsInRange counts only the given dates", () => {
  const store = new ActivityStore(null);
  // 50 messages 10 days ago (outside any 7-day window), 3 messages
  // 3 days ago, 1 message today.
  for (let i = 0; i < 50; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0 - 10 * DAY_MS, `old-${i}`);
  }
  for (let i = 0; i < 3; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0 - 3 * DAY_MS, `week-${i}`);
  }
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "today-0");
  const week = store.getTopCrewsInRange(
    GUILD_ID,
    [FG_ROLE_ID],
    10,
    rangeDates(T0, 7),
  );
  assert.equal(week.length, 1);
  assert.equal(week[0].messages, 4);
  assert.equal(week[0].points, 4);
  // A 1-day window sees only today's message.
  const today = store.getTopCrewsInRange(
    GUILD_ID,
    [FG_ROLE_ID],
    10,
    rangeDates(T0, 1),
  );
  assert.equal(today[0].messages, 1);
  // A window with no activity in it returns nothing.
  assert.deepEqual(
    store.getTopCrewsInRange(GUILD_ID, [FG_ROLE_ID], 10, rangeDates(T0 - 20 * DAY_MS, 7)),
    [],
  );
});

test("getCrewRank shares ranks on ties and is null with no activity", () => {
  const store = new ActivityStore(null);
  const seed = (userId: string, messages: number) => {
    for (let i = 0; i < messages; i++) {
      store.recordMessage(GUILD_ID, FG_ROLE_ID, userId, T0, `rank-${userId}-${i}`);
    }
  };
  seed(MEMBER_ID, 10);
  seed(OTHER_ID, 10);
  seed("555555555555555551", 5);
  assert.deepEqual(store.getCrewRank(GUILD_ID, FG_ROLE_ID, MEMBER_ID), {
    rank: 1,
    of: 3,
  });
  assert.deepEqual(store.getCrewRank(GUILD_ID, FG_ROLE_ID, OTHER_ID), {
    rank: 1,
    of: 3,
  });
  assert.deepEqual(store.getCrewRank(GUILD_ID, FG_ROLE_ID, "555555555555555551"), {
    rank: 3,
    of: 3,
  });
  assert.equal(store.getCrewRank(GUILD_ID, FG_ROLE_ID, "555555555555555552"), null);
});

// ---------------------------------------------------------------------------
// Store: per-channel buckets and the board methods
// ---------------------------------------------------------------------------

const TEXT_CHANNEL_ID = "121212121212121212";
const TEXT_CHANNEL_2_ID = "131313131313131313";

test("recordMessage credits the per-channel map; a message with no channel still counts", () => {
  const store = new ActivityStore(null);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "ch-1", TEXT_CHANNEL_ID);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "ch-2", TEXT_CHANNEL_ID);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "ch-3", TEXT_CHANNEL_2_ID);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "ch-4");
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 4);
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, rangeDates(T0, 1)),
    {
      text: { channelId: TEXT_CHANNEL_ID, messages: 2, vcSeconds: 0 },
      voice: null,
    },
  );
});

test("creditVc credits the per-channel map and splits across midnight per channel", () => {
  const store = new ActivityStore(null);
  const start = Date.UTC(2026, 11, 1, 23, 59, 0);
  const end = Date.UTC(2026, 11, 2, 0, 1, 0);
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, start, end, VC_CHANNEL_ID);
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, ["2026-12-01"]),
    {
      text: null,
      voice: { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 60 },
    },
  );
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, ["2026-12-02"]),
    {
      text: null,
      voice: { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 60 },
    },
  );
});

test("an activity file written before the channel map existed loads fine", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  await writeFile(
    filePath,
    JSON.stringify({
      version: 1,
      guilds: {
        [GUILD_ID]: {
          days: {
            [FG_ROLE_ID]: {
              [MEMBER_ID]: {
                "2026-12-01": { messages: 3, vcSeconds: 120 },
              },
            },
          },
          seenMessageIds: [],
          sessions: {},
        },
      },
    }),
    "utf8",
  );
  const store = new ActivityStore(filePath);
  await store.load();
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 3);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 120);
  // No channel map: top channels are empty, not an error.
  assert.deepEqual(store.getUserTopChannels(GUILD_ID, MEMBER_ID, ["2026-12-01"]), {
    text: null,
    voice: null,
  });
});

test("getUserTopChannels sums across roles and picks the top text and voice channels", () => {
  const store = new ActivityStore(null);
  for (let i = 0; i < 5; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, `tc-a-${i}`, TEXT_CHANNEL_ID);
  }
  for (let i = 0; i < 3; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID, T0, `tc-b-${i}`, TEXT_CHANNEL_ID);
  }
  for (let i = 0; i < 2; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, `tc-c-${i}`, TEXT_CHANNEL_2_ID);
  }
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0 + 120_000, VC_CHANNEL_ID);
  store.creditVc(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID, T0, T0 + 60_000, VC_CHANNEL_2_ID);
  // Text: 8 messages in the first channel (5 + 3 across two roles).
  // Voice: 120s in the first VC, 60s in the second.
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, rangeDates(T0, 1)),
    {
      text: { channelId: TEXT_CHANNEL_ID, messages: 8, vcSeconds: 0 },
      voice: { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 120 },
    },
  );
});

test("getTopChannels ranks the server-wide top channels by messages and voice", () => {
  const store = new ActivityStore(null);
  for (let i = 0; i < 4; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, `st-a-${i}`, TEXT_CHANNEL_ID);
  }
  for (let i = 0; i < 2; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, T0, `st-b-${i}`, TEXT_CHANNEL_2_ID);
  }
  store.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, T0, "st-c", TEXT_CHANNEL_ID);
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0 + 300_000, VC_CHANNEL_2_ID);
  store.creditVc(GUILD_ID, FG_ROLE_ID, OTHER_ID, T0, T0 + 60_000, VC_CHANNEL_ID);
  const top = store.getTopChannels(GUILD_ID, rangeDates(T0, 1), 3);
  assert.deepEqual(top.text, [
    { channelId: TEXT_CHANNEL_ID, messages: 5, vcSeconds: 0 },
    { channelId: TEXT_CHANNEL_2_ID, messages: 2, vcSeconds: 0 },
  ]);
  assert.deepEqual(top.voice, [
    { channelId: VC_CHANNEL_2_ID, messages: 0, vcSeconds: 300 },
    { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 60 },
  ]);
});

test("getServerRanks shares ranks on ties and keeps voice-only users out of the message pool", () => {
  const store = new ActivityStore(null);
  const thirdId = "555555555555555551";
  for (let i = 0; i < 10; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, `sr-a-${i}`);
    store.recordMessage(GUILD_ID, FG_ROLE_ID, OTHER_ID, T0, `sr-b-${i}`);
  }
  for (let i = 0; i < 5; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, thirdId, T0, `sr-c-${i}`);
  }
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0 + 3_600_000);
  store.creditVc(GUILD_ID, FG_ROLE_ID, thirdId, T0, T0 + 1_800_000);
  // Messages: MEMBER and OTHER tie at 10 (rank 1 of 3), third is 3rd.
  // Voice: MEMBER 1st of 2, third 2nd; OTHER has no voice time at all.
  assert.deepEqual(store.getServerRanks(GUILD_ID, MEMBER_ID, rangeDates(T0, 14)), {
    message: { rank: 1, of: 3 },
    voice: { rank: 1, of: 2 },
  });
  assert.deepEqual(store.getServerRanks(GUILD_ID, OTHER_ID, rangeDates(T0, 14)), {
    message: { rank: 1, of: 3 },
    voice: null,
  });
  assert.deepEqual(store.getServerRanks(GUILD_ID, thirdId, rangeDates(T0, 14)), {
    message: { rank: 3, of: 3 },
    voice: { rank: 2, of: 2 },
  });
  assert.deepEqual(
    store.getServerRanks(GUILD_ID, "555555555555555552", rangeDates(T0, 14)),
    { message: null, voice: null },
  );
});

test("getTopCrewsByStat ranks by messages or voice, not by points", () => {
  const store = new ActivityStore(null);
  for (let i = 0; i < 5; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, `cs-a-${i}`);
  }
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0 + 600_000);
  for (let i = 0; i < 20; i++) {
    store.recordMessage(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID, T0, `cs-b-${i}`);
  }
  // By points role A wins (5 + 20 = 25 vs 20); by messages role B
  // wins (20 vs 5); by voice only role A appears at all.
  assert.deepEqual(
    store
      .getTopCrewsByStat(GUILD_ID, [FG_ROLE_ID, FG_ROLE_2_ID], 3, rangeDates(T0, 14), "messages")
      .map((entry) => entry.roleId),
    [FG_ROLE_2_ID, FG_ROLE_ID],
  );
  assert.deepEqual(
    store
      .getTopCrewsByStat(GUILD_ID, [FG_ROLE_ID, FG_ROLE_2_ID], 3, rangeDates(T0, 14), "vcSeconds")
      .map((entry) => entry.roleId),
    [FG_ROLE_ID],
  );
});

test("getUserDailySeries returns per-day totals oldest first", () => {
  const store = new ActivityStore(null);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0 - 13 * DAY_MS, "ds-13");
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0 - 13 * DAY_MS, "ds-13b");
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0 - 6 * DAY_MS, T0 - 6 * DAY_MS + 90_000);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "ds-0");
  const series = store.getUserDailySeries(GUILD_ID, MEMBER_ID, rangeDates(T0, 14));
  assert.equal(series.length, 14);
  assert.deepEqual(series[0], { messages: 2, vcSeconds: 0 });
  assert.deepEqual(series[7], { messages: 0, vcSeconds: 90 });
  assert.deepEqual(series[13], { messages: 1, vcSeconds: 0 });
  assert.deepEqual(series[1], { messages: 0, vcSeconds: 0 });
});

// ---------------------------------------------------------------------------
// Store: persistence
// ---------------------------------------------------------------------------

test("activity survives a save/load round trip and the file is mode 0600", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  const store = new ActivityStore(filePath);
  await store.load();
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "persist-1");
  store.creditVc(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, T0 + 120_000);
  await store.flush();
  const mode = (await stat(filePath)).mode & 0o777;
  assert.equal(mode, 0o600);

  const reloaded = new ActivityStore(filePath);
  await reloaded.load();
  assert.deepEqual(reloaded.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID), {
    messages: 1,
    vcSeconds: 120,
    points: 5,
  });
});

test("a missing file starts empty and saves fine", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  const store = new ActivityStore(filePath);
  await store.load();
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).points, 0);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "fresh-1");
  await store.flush();
  const parsed = JSON.parse(await readFile(filePath, "utf8"));
  assert.equal(parsed.version, 1);
  assert.equal(parsed.guilds[GUILD_ID].days[FG_ROLE_ID][MEMBER_ID][utcDateString(T0)].messages, 1);
});

test("a corrupt file starts empty and is never overwritten", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  await writeFile(filePath, "this is not json", "utf8");
  const store = new ActivityStore(filePath);
  await store.load();
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).points, 0);
  store.recordMessage(GUILD_ID, FG_ROLE_ID, MEMBER_ID, T0, "corrupt-1");
  await store.flush();
  assert.equal(await readFile(filePath, "utf8"), "this is not json");
});

// ---------------------------------------------------------------------------
// Tracker: message rules
// ---------------------------------------------------------------------------

test("tracker counts a valid message for the FG role the author holds", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  assert.equal(await tracker.handleMessage(makeMessage({}), fakeSettingsStore(settings)), true);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 1);
});

test("tracker enforces one counted message per user per 10 seconds", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  assert.equal(await tracker.handleMessage(makeMessage({ id: "c1" }), settingsStore), true);
  nowMs += 9_000;
  assert.equal(await tracker.handleMessage(makeMessage({ id: "c2" }), settingsStore), false);
  nowMs += 1_000;
  assert.equal(await tracker.handleMessage(makeMessage({ id: "c3" }), settingsStore), true);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 2);
});

test("tracker ignores short messages, commands, bots, DMs, and non-text channels", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  // Too short (3 chars) and exactly 4 (counts).
  assert.equal(await tracker.handleMessage(makeMessage({ id: "s1", content: "hey" }), settingsStore), false);
  nowMs += 11_000;
  assert.equal(await tracker.handleMessage(makeMessage({ id: "s2", content: "hey!" }), settingsStore), true);
  nowMs += 11_000;
  // Commands never count, even long ones.
  assert.equal(await tracker.handleMessage(makeMessage({ id: "s3", content: ",fg top" }), settingsStore), false);
  assert.equal(await tracker.handleMessage(makeMessage({ id: "s4", content: "/help fg" }), settingsStore), false);
  // Bots never count.
  assert.equal(
    await tracker.handleMessage(
      makeMessage({ id: "s5", bot: true, authorId: BOT_ID, member: makeMember(BOT_ID, [FG_ROLE_ID], true) }),
      settingsStore,
    ),
    false,
  );
  // DMs (no guild) and non-text channels never count.
  assert.equal(await tracker.handleMessage(makeMessage({ id: "s6", guild: null }), settingsStore), false);
  assert.equal(await tracker.handleMessage(makeMessage({ id: "s7", textBased: false }), settingsStore), false);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 1);
});

test("tracker never counts a message delivered twice", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const message = makeMessage({ id: "dup-1" });
  assert.equal(await tracker.handleMessage(message, settingsStore), true);
  nowMs += 11_000;
  assert.equal(await tracker.handleMessage(message, settingsStore), false);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 1);
});

test("tracker counts nothing for a member with no FG role, and points stay when the role is dropped", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const member = makeMember(MEMBER_ID, []);
  assert.equal(await tracker.handleMessage(makeMessage({ member }), settingsStore), false);
  // Earn points, then drop the role: the points stay, accrual stops.
  const holder = makeMember(MEMBER_ID, [FG_ROLE_ID]);
  assert.equal(await tracker.handleMessage(makeMessage({ id: "d1", member: holder }), settingsStore), true);
  holder.setRoles([]);
  nowMs += 11_000;
  assert.equal(await tracker.handleMessage(makeMessage({ id: "d2", member: holder }), settingsStore), false);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 1);
});

// ---------------------------------------------------------------------------
// Tracker: voice rules
// ---------------------------------------------------------------------------

test("tracker opens a session on a qualifying join and credits it exactly on disconnect", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  // OTHER joins first so MEMBER is not alone.
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  assert.ok(store.getSession(GUILD_ID, MEMBER_ID));
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 0);
  nowMs += 150_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 150);
});

test("tracker does not open a session for someone alone in VC", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
  // A second human joins: the first member gains a session too, even
  // though their own voice state never fired.
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  assert.ok(store.getSession(GUILD_ID, MEMBER_ID));
  assert.ok(store.getSession(GUILD_ID, OTHER_ID));
});

test("tracker closes the session when the last other human leaves", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const joinOther = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(joinOther.oldState, joinOther.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  assert.ok(store.getSession(GUILD_ID, MEMBER_ID));
  nowMs += 90_000;
  const otherLeave = setup.leave(OTHER_ID);
  await tracker.handleVoiceState(otherLeave.oldState, otherLeave.newState, settingsStore);
  // MEMBER is now alone: their session closed at the leave, credited.
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 90);
});

test("tracker ignores muted, deafened, AFK, role-less, and bot-only company", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  // OTHER is present, but MEMBER joins muted.
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const mutedJoin = setup.join(MEMBER_ID, setup.channel, { mute: true });
  await tracker.handleVoiceState(mutedJoin.oldState, mutedJoin.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
  // Unmute: session opens now.
  nowMs += 30_000;
  const unmuted = setup.setMuted(MEMBER_ID, { mute: false });
  await tracker.handleVoiceState(unmuted.oldState, unmuted.newState, settingsStore);
  assert.ok(store.getSession(GUILD_ID, MEMBER_ID));
  // Deafen mid-call: session closes at the deafen, credited.
  nowMs += 60_000;
  const deafened = setup.setMuted(MEMBER_ID, { deaf: true });
  await tracker.handleVoiceState(deafened.oldState, deafened.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 60);

  // AFK channel never counts, even with company.
  const setup2 = makeVoiceSetup();
  const otherJoin2 = setup2.join(OTHER_ID, setup2.afk);
  await tracker.handleVoiceState(otherJoin2.oldState, otherJoin2.newState, settingsStore);
  const afkJoin = setup2.join(MEMBER_ID, setup2.afk);
  await tracker.handleVoiceState(afkJoin.oldState, afkJoin.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);

  // A member with no FG role never accrues.
  const setup3 = makeVoiceSetup();
  const otherJoin3 = setup3.join(OTHER_ID, setup3.channel);
  await tracker.handleVoiceState(otherJoin3.oldState, otherJoin3.newState, settingsStore);
  setup3.memberFor(MEMBER_ID, []);
  const noRole = setup3.join(MEMBER_ID, setup3.channel, { roleIds: [] });
  await tracker.handleVoiceState(noRole.oldState, noRole.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);

  // A bot is not "another human".
  const setup4 = makeVoiceSetup();
  const botJoin = setup4.join(BOT_ID, setup4.channel, { bot: true, roleIds: [] });
  await tracker.handleVoiceState(botJoin.oldState, botJoin.newState, settingsStore);
  const aloneWithBot = setup4.join(MEMBER_ID, setup4.channel);
  await tracker.handleVoiceState(aloneWithBot.oldState, aloneWithBot.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
});

test("tracker moves a session between channels without double-counting", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  nowMs += 120_000;
  // OTHER moves too, so MEMBER still has company in the new channel.
  const otherMove = setup.join(OTHER_ID, setup.channel2);
  await tracker.handleVoiceState(otherMove.oldState, otherMove.newState, settingsStore);
  const move = setup.join(MEMBER_ID, setup.channel2);
  await tracker.handleVoiceState(move.oldState, move.newState, settingsStore);
  const session = store.getSession(GUILD_ID, MEMBER_ID);
  assert.ok(session);
  assert.equal(session.channelId, VC_CHANNEL_2_ID);
  assert.equal(session.startedAt, nowMs);
  nowMs += 60_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  // 120s in channel 1 + 60s in channel 2, each counted once.
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 180);
});

test("tracker credits a message to its channel", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  assert.equal(
    await tracker.handleMessage(
      makeMessage({ id: "tc-1", channelId: TEXT_CHANNEL_ID }),
      settingsStore,
    ),
    true,
  );
  nowMs += 11_000;
  assert.equal(
    await tracker.handleMessage(
      makeMessage({ id: "tc-2", channelId: TEXT_CHANNEL_2_ID }),
      settingsStore,
    ),
    true,
  );
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, rangeDates(T0, 1)),
    {
      text: { channelId: TEXT_CHANNEL_ID, messages: 1, vcSeconds: 0 },
      voice: null,
    },
  );
});

test("tracker credits each VC channel its own time on a move", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  nowMs += 120_000;
  const otherMove = setup.join(OTHER_ID, setup.channel2);
  await tracker.handleVoiceState(otherMove.oldState, otherMove.newState, settingsStore);
  const move = setup.join(MEMBER_ID, setup.channel2);
  await tracker.handleVoiceState(move.oldState, move.newState, settingsStore);
  nowMs += 60_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  // 120s in the first VC, 60s in the second — each channel keeps
  // its own time, and the top channel is the first one.
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, rangeDates(T0, 1)),
    {
      text: null,
      voice: { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 120 },
    },
  );
  // Server-wide both members sat the same time in each channel, so
  // the server totals are exactly double the member's.
  assert.deepEqual(
    store.getTopChannels(GUILD_ID, rangeDates(T0, 1), 3).voice,
    [
      { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 240 },
      { channelId: VC_CHANNEL_2_ID, messages: 0, vcSeconds: 120 },
    ],
  );
});

// ---------------------------------------------------------------------------
// Tracker: near-live voice crediting on heartbeat ticks
// ---------------------------------------------------------------------------

test("heartbeat credits VC time incrementally while the session is still open", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  const client = fakeClient([setup.guild as unknown as Record<string, unknown>]);
  // Three minutes pass, one tick a minute: the boards already show
  // the time, with nobody having disconnected.
  for (const minutes of [1, 2, 3]) {
    nowMs += 60_000;
    await tracker.heartbeatTick(client);
    assert.equal(
      store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds,
      minutes * 60,
    );
  }
  assert.ok(store.getSession(GUILD_ID, MEMBER_ID));
  // The channel map grows with the ticks too.
  assert.deepEqual(
    store.getUserTopChannels(GUILD_ID, MEMBER_ID, rangeDates(T0, 1)),
    {
      text: null,
      voice: { channelId: VC_CHANNEL_ID, messages: 0, vcSeconds: 180 },
    },
  );
});

test("disconnect after tick-crediting adds only the remainder, never double-counts", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  const client = fakeClient([setup.guild as unknown as Record<string, unknown>]);
  nowMs += 60_000;
  await tracker.heartbeatTick(client);
  nowMs += 60_000;
  await tracker.heartbeatTick(client);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 120);
  // 30s more, then disconnect: only the 30s remainder is added.
  nowMs += 30_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 150);
});

test("restart recovery does not double-credit ticked minutes", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  const settings = makeSettings();
  const settingsStore = fakeSettingsStore(settings);
  let nowMs = T0;
  const store1 = new ActivityStore(filePath);
  await store1.load();
  const tracker1 = new ActivityTracker(store1, settingsStore, () => nowMs);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker1.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker1.handleVoiceState(join.oldState, join.newState, settingsStore);
  const client = fakeClient([setup.guild as unknown as Record<string, unknown>]);
  // Three ticks credit 180s while the session is still open.
  for (let i = 0; i < 3; i++) {
    nowMs += 60_000;
    await tracker1.heartbeatTick(client);
  }
  assert.equal(store1.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 180);
  await tracker1.flush();

  // Restart: the session is credited only to its last heartbeat —
  // which is also the last tick-credit point, so nothing is added.
  const store2 = new ActivityStore(filePath);
  await store2.load();
  const tracker2 = new ActivityTracker(store2, settingsStore, () => nowMs);
  await tracker2.reconcile(client);
  assert.equal(store2.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 180);
  const session = store2.getSession(GUILD_ID, MEMBER_ID);
  assert.ok(session);
  assert.equal(session.creditedUntilMs, nowMs);
  // 60s more, then disconnect: only the fresh 60s are added.
  nowMs += 60_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker2.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  assert.equal(store2.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 240);
});

// ---------------------------------------------------------------------------
// Tracker: heartbeat and restart recovery
// ---------------------------------------------------------------------------

test("heartbeat closes a session when the role is dropped, crediting only to the last heartbeat", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings();
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  // 60s pass with the role still held: the heartbeat bumps the proof.
  nowMs += 60_000;
  await tracker.heartbeatTick(fakeClient([setup.guild as unknown as Record<string, unknown>]));
  assert.ok(store.getSession(GUILD_ID, MEMBER_ID));
  // The role is dropped (no voice event fires for that). 60s later
  // the heartbeat notices: credit only to the last heartbeat (60s),
  // never the unproven 60s after the drop.
  setup.memberFor(MEMBER_ID).setRoles([]);
  nowMs += 60_000;
  await tracker.heartbeatTick(fakeClient([setup.guild as unknown as Record<string, unknown>]));
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID), null);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 60);
});

test("restart recovery credits an open session to its last heartbeat and reopens it when still in VC", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  const settings = makeSettings();
  const settingsStore = fakeSettingsStore(settings);
  let nowMs = T0;
  // First lifetime: two members in VC, heartbeat proves 300s.
  const store1 = new ActivityStore(filePath);
  await store1.load();
  const tracker1 = new ActivityTracker(store1, settingsStore, () => nowMs);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker1.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker1.handleVoiceState(join.oldState, join.newState, settingsStore);
  nowMs += 300_000;
  await tracker1.heartbeatTick(fakeClient([setup.guild as unknown as Record<string, unknown>]));
  await tracker1.flush();
  // The tick already credited the 300s incrementally — the restart
  // must not credit them a second time.
  assert.equal(store1.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 300);

  // Restart: new store + tracker, same clock. Both are still in VC.
  const store2 = new ActivityStore(filePath);
  await store2.load();
  const tracker2 = new ActivityTracker(store2, settingsStore, () => nowMs);
  await tracker2.reconcile(fakeClient([setup.guild as unknown as Record<string, unknown>]));
  // The pre-restart session is credited exactly to its heartbeat.
  assert.equal(store2.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 300);
  // And a fresh session is open from the reconcile moment.
  const session = store2.getSession(GUILD_ID, MEMBER_ID);
  assert.ok(session);
  assert.equal(session.startedAt, nowMs);
  // 60s more, then disconnect: only the fresh session's time is added.
  nowMs += 60_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker2.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  assert.equal(store2.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 360);
});

test("restart recovery drops a session when the member is no longer in VC", async () => {
  const dir = await mkdtemp(joinPath(tmpdir(), "wild-activity-"));
  const filePath = joinPath(dir, "fg-activity.json");
  const settings = makeSettings();
  const settingsStore = fakeSettingsStore(settings);
  let nowMs = T0;
  const store1 = new ActivityStore(filePath);
  await store1.load();
  const tracker1 = new ActivityTracker(store1, settingsStore, () => nowMs);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker1.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel);
  await tracker1.handleVoiceState(join.oldState, join.newState, settingsStore);
  nowMs += 300_000;
  await tracker1.heartbeatTick(fakeClient([setup.guild as unknown as Record<string, unknown>]));
  await tracker1.flush();

  // Restart: everyone left while the bot was down.
  setup.leave(MEMBER_ID);
  setup.leave(OTHER_ID);
  const store2 = new ActivityStore(filePath);
  await store2.load();
  const tracker2 = new ActivityTracker(store2, settingsStore, () => nowMs);
  await tracker2.reconcile(fakeClient([setup.guild as unknown as Record<string, unknown>]));
  assert.equal(store2.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 300);
  assert.equal(store2.getSession(GUILD_ID, MEMBER_ID), null);
});

// ---------------------------------------------------------------------------
// Stats attribution: one member's activity credits exactly one crew
// ---------------------------------------------------------------------------

const FG_ACCESS = {
  assignUserIds: [],
  assignRoleIds: [],
  shareUserIds: [],
  shareRoleIds: [],
};

test("tracker credits a message to the owned FG role when the author holds two", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    fgRoles: { [FG_ROLE_ID]: FG_ACCESS, [FG_ROLE_2_ID]: FG_ACCESS },
    fgRoleOwners: { [FG_ROLE_2_ID]: MEMBER_ID },
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const member = makeMember(MEMBER_ID, [FG_ROLE_ID, FG_ROLE_2_ID]);
  assert.equal(await tracker.handleMessage(makeMessage({ member }), settingsStore), true);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).messages, 1);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 0);
});

test("tracker credits a message to the main FG role, not the owned one, when they differ", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    fgRoles: { [FG_ROLE_ID]: FG_ACCESS, [FG_ROLE_2_ID]: FG_ACCESS },
    fgRoleOwners: { [FG_ROLE_2_ID]: MEMBER_ID },
    // Main is the shared role, not the owned one.
    fgMains: { [MEMBER_ID]: FG_ROLE_ID },
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const member = makeMember(MEMBER_ID, [FG_ROLE_ID, FG_ROLE_2_ID]);
  assert.equal(await tracker.handleMessage(makeMessage({ member }), settingsStore), true);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 1);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).messages, 0);
});

test("points stay with the old crew after a main switch, and future activity credits the new main", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    fgRoles: { [FG_ROLE_ID]: FG_ACCESS, [FG_ROLE_2_ID]: FG_ACCESS },
    fgRoleOwners: { [FG_ROLE_2_ID]: MEMBER_ID },
    fgMains: { [MEMBER_ID]: FG_ROLE_ID },
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const member = makeMember(MEMBER_ID, [FG_ROLE_ID, FG_ROLE_2_ID]);
  const send = async (id: string) => {
    nowMs += 11_000; // past the 10s per-user message cooldown
    assert.equal(await tracker.handleMessage(makeMessage({ id, member }), settingsStore), true);
  };

  // Two messages while the main is the shared role.
  await send("switch-1");
  await send("switch-2");
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 2);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).messages, 0);

  // Switch the main (as /fg main would): the old points stay put.
  settings.fgMains[MEMBER_ID] = FG_ROLE_2_ID;
  await send("switch-3");
  await send("switch-4");
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 2);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).messages, 2);
});

test("tracker credits a message to the lowest held FG role id when the author owns none", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    fgRoles: { [FG_ROLE_ID]: FG_ACCESS, [FG_ROLE_2_ID]: FG_ACCESS },
    fgRoleOwners: {},
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  // Holds both, owns neither: FG_ROLE_ID ("555...") is lower than
  // FG_ROLE_2_ID ("666..."), so it takes the credit.
  const member = makeMember(MEMBER_ID, [FG_ROLE_2_ID, FG_ROLE_ID]);
  assert.equal(await tracker.handleMessage(makeMessage({ member }), settingsStore), true);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 1);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).messages, 0);
});

test("tracker credits nothing for a member authorised to share but holding no FG role", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    allowedUserIds: [MEMBER_ID],
    fgRoleSharers: { [FG_ROLE_ID]: [MEMBER_ID] },
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const member = makeMember(MEMBER_ID, []);
  assert.equal(await tracker.handleMessage(makeMessage({ member }), settingsStore), false);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).messages, 0);
});

test("tracker credits VC time to the owned FG role when the member holds two", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    fgRoles: { [FG_ROLE_ID]: FG_ACCESS, [FG_ROLE_2_ID]: FG_ACCESS },
    fgRoleOwners: { [FG_ROLE_2_ID]: MEMBER_ID },
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel, {
    roleIds: [FG_ROLE_ID, FG_ROLE_2_ID],
  });
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID)?.roleId, FG_ROLE_2_ID);
  nowMs += 120_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).vcSeconds, 120);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 0);
});

test("tracker credits VC time to the lowest held FG role id when the member owns none", async () => {
  const store = new ActivityStore(null);
  const settings = makeSettings({
    fgRoles: { [FG_ROLE_ID]: FG_ACCESS, [FG_ROLE_2_ID]: FG_ACCESS },
    fgRoleOwners: {},
  });
  let nowMs = T0;
  const tracker = new ActivityTracker(store, fakeSettingsStore(settings), () => nowMs);
  const settingsStore = fakeSettingsStore(settings);
  const setup = makeVoiceSetup();
  const otherJoin = setup.join(OTHER_ID, setup.channel);
  await tracker.handleVoiceState(otherJoin.oldState, otherJoin.newState, settingsStore);
  const join = setup.join(MEMBER_ID, setup.channel, {
    roleIds: [FG_ROLE_2_ID, FG_ROLE_ID],
  });
  await tracker.handleVoiceState(join.oldState, join.newState, settingsStore);
  assert.equal(store.getSession(GUILD_ID, MEMBER_ID)?.roleId, FG_ROLE_ID);
  nowMs += 60_000;
  const leave = setup.leave(MEMBER_ID);
  await tracker.handleVoiceState(leave.oldState, leave.newState, settingsStore);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_ID, MEMBER_ID).vcSeconds, 60);
  assert.equal(store.getTotals(GUILD_ID, FG_ROLE_2_ID, MEMBER_ID).vcSeconds, 0);
});
