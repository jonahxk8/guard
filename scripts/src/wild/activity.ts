import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  Client,
  Guild,
  Message,
  VoiceState,
} from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { fetchMemberFresh } from "./authorization.js";
import { describeDiscordError } from "./reply.js";

/**
 * FG activity tracking: chat + voice time for FG-role holders, summed
 * into one score per FG role (the crew's score).
 *
 * Scoring: 1 counted message = 1 point, 1 VC minute = 2 points.
 * A crew's total is the sum of its members' points.
 *
 * Counting rules (all must hold):
 * - Messages: human author, holds an FG role right now, in a guild
 *   text channel (never DMs), at least 4 characters after trimming,
 *   at most one counted message per user per 10 seconds, and not a
 *   bot command (does not start with "," or "/"). Messages sent while
 *   the author holds no FG role count for nothing.
 * - Voice: human, holds an FG role, unmuted AND undeafened, not in
 *   the AFK channel, and at least one other human in the same voice
 *   channel. Moving channels closes the old session and opens a new
 *   one (never double-counted); disconnect closes the session.
 *
 * Points stay with the crew: when a holder drops (or loses) an FG
 * role, their points stay with that crew; they stop accruing for it
 * from that moment. A member who joins a crew starts at 0 for it.
 *
 * Storage is a SEPARATE file from the config (data/fg-activity.json,
 * WILD_ACTIVITY_PATH to override), with daily buckets per user per
 * role (date -> { messages, vcSeconds }) so any season window can be
 * computed later — no season is baked in. Each day bucket also keeps
 * an optional per-channel map (channelId -> { messages, vcSeconds })
 * so the boards can show top channels; files written before the map
 * existed load fine (a missing map counts as empty). Atomic
 * temp-file+rename saves, mode 0600, like ConfigStore.
 *
 * The boards: /fg me is a small paged personal card (one page per
 * 1d / 7d / 14d window: messages, voice, server ranks for that
 * window, rank in crew — no sparklines, no top channels, no
 * Created/Joined dates), while /fg top is one Bleed-style combined
 * leaderboard: "FG Leaderboard", top 10 crews by combined points
 * (messages + voice), each row showing both numbers, with a plain
 * "Reset in a day / week / month" footer line. A user's channel
 * totals and server ranks are per-person across all their FG roles
 * (not role-scoped) — a person has one message count, one top
 * channel — while their rank inside a crew and their displayed FG
 * role stay tied to the crew their activity credits (their main FG
 * role).
 *
 * Accuracy: active VC sessions are persisted (start time + a
 * heartbeat every 60 seconds that re-checks the member still
 * qualifies). Voice time lands within about a minute: each heartbeat
 * tick credits the minutes since the last credit point and advances
 * the session's credited-up-to timestamp, so a member sitting in VC
 * for hours already shows those hours on the boards — they never
 * have to leave for it to appear. Disconnecting, moving, or losing
 * qualification credits only the remainder since the last tick, never
 * double-counted. On startup, each open session is credited only up
 * to its last saved heartbeat, then a fresh session starts if the
 * member is still in VC and still qualifies — a restart mid-call
 * neither loses the session nor double-counts it. Messages are
 * credited the moment they are counted (in-memory, immediately;
 * the disk save is debounced ~1s) and deduped by message id
 * (persisted, capped), so a message delivered twice is never
 * counted twice. The boards read the store fresh on every
 * invocation — there is no cache in the read path — so running
 * /fg top or /fg me again shows the fresh numbers (the board
 * message itself never auto-refreshes).
 */

export const MESSAGE_COOLDOWN_MS = 10_000;
export const MIN_MESSAGE_LENGTH = 4;
export const VC_POINTS_PER_MINUTE = 2;
export const HEARTBEAT_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
const SAVE_DEBOUNCE_MS = 1_000;
const MAX_SEEN_MESSAGE_IDS = 5_000;

export interface ChannelActivity {
  messages: number;
  vcSeconds: number;
}

export interface DayActivity {
  messages: number;
  vcSeconds: number;
  /**
   * Per-channel split of this day's activity, channelId ->
   * { messages, vcSeconds }. Optional: files written before the map
   * existed have no `channels` key and count as empty. The map lives
   * inside the role's day bucket for storage, but every read sums
   * across roles — a user's top channels are theirs, not a crew's.
   */
  channels?: Record<string, ChannelActivity>;
}

export interface OpenVcSession {
  roleId: string;
  channelId: string;
  startedAt: number;
  lastHeartbeatAt: number;
  /**
   * VC time already credited for this session, up to this timestamp.
   * Every heartbeat tick credits [creditedUntilMs, now] and advances
   * it; a close credits only the remainder after it — so time is
   * never counted twice. Sessions saved before this field existed
   * load with creditedUntilMs = startedAt (nothing credited yet).
   */
  creditedUntilMs: number;
}

interface GuildActivity {
  /** roleId -> userId -> YYYY-MM-DD (UTC) -> activity. */
  days: Record<string, Record<string, Record<string, DayActivity>>>;
  /** Message ids already counted, oldest first, capped. */
  seenMessageIds: string[];
  /** userId -> open VC session. */
  sessions: Record<string, OpenVcSession>;
}

interface PersistedActivity {
  version: 1;
  guilds: Record<string, GuildActivity>;
}

export interface CrewTotals {
  roleId: string;
  messages: number;
  vcSeconds: number;
  points: number;
}

export interface UserTotals {
  messages: number;
  vcSeconds: number;
  points: number;
}

/** 1 counted message = 1 point, 1 VC minute = 2 points (whole minutes only). */
export function pointsFor(messages: number, vcSeconds: number): number {
  return messages + Math.floor(vcSeconds / 60) * VC_POINTS_PER_MINUTE;
}

/** UTC date key, YYYY-MM-DD. All buckets and ranges use UTC. */
export function utcDateString(timeMs: number): string {
  return new Date(timeMs).toISOString().slice(0, 10);
}

/** Start of the UTC day containing timeMs. */
function utcDayStart(timeMs: number): number {
  const date = new Date(timeMs);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
}

/**
 * Date keys for a window ending today (UTC): `dayCount` days back
 * from `endMs`, inclusive — dayCount 1 is today only, 7 is the last
 * 7 days, 30 is the last 30 days.
 */
export function rangeDates(endMs: number, dayCount: number): string[] {
  const dates: string[] = [];
  const todayStart = utcDayStart(endMs);
  for (let i = dayCount - 1; i >= 0; i--) {
    dates.push(utcDateString(todayStart - i * 24 * 60 * 60 * 1_000));
  }
  return dates;
}

/** "45 min", "2h 10m", "3h" — VC time for display. */
export function formatVcDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** Bleed-style leaderboard windows (all UTC days, like the buckets). */
export type LeaderboardTimeframe = "daily" | "weekly" | "monthly";

/**
 * Date keys for a Bleed-style window ending today (UTC): daily is
 * today only, weekly is Monday through today, monthly is the 1st
 * through today.
 */
export function datesForTimeframe(
  nowMs: number,
  timeframe: LeaderboardTimeframe,
): string[] {
  const todayStart = utcDayStart(nowMs);
  if (timeframe === "daily") return [utcDateString(todayStart)];
  let start: number;
  if (timeframe === "weekly") {
    // Monday 00:00 UTC: getUTCDay is 0 (Sunday) .. 6 (Saturday).
    const daysSinceMonday = (new Date(todayStart).getUTCDay() + 6) % 7;
    start = todayStart - daysSinceMonday * DAY_MS;
  } else {
    const date = new Date(todayStart);
    start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  }
  const dayCount = Math.round((todayStart - start) / DAY_MS) + 1;
  return rangeDates(nowMs, dayCount);
}

/**
 * Unix ms when the current Bleed-style window ends — the reset
 * moment the board footer counts down to: next UTC midnight (daily),
 * next Monday 00:00 UTC (weekly), or the 1st of next month 00:00 UTC
 * (monthly).
 */
export function timeframeResetMs(
  nowMs: number,
  timeframe: LeaderboardTimeframe,
): number {
  const todayStart = utcDayStart(nowMs);
  if (timeframe === "daily") return todayStart + DAY_MS;
  if (timeframe === "weekly") {
    const daysSinceMonday = (new Date(todayStart).getUTCDay() + 6) % 7;
    return todayStart - daysSinceMonday * DAY_MS + 7 * DAY_MS;
  }
  const date = new Date(todayStart);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/** "1,510" — Bleed-style counts use comma separators, not k-suffixes. */
export function formatCountCommas(value: number): string {
  return value.toLocaleString("en-US");
}

/** Bleed-style voice time, number only with one decimal: "12.5" (the board row adds " hours"). */
export function formatHoursOneDecimal(vcSeconds: number): string {
  return (vcSeconds / 3600).toFixed(1);
}

/**
 * Compact voice hours for the minimalist display: at most 1
 * decimal, trailing ".0" trimmed, short "h" unit — "0h", "2h",
 * "12.5h". Display only: the store still keeps whole seconds,
 * credited per minute on the 60s heartbeat.
 */
export function formatHoursCompact(vcSeconds: number): string {
  // Floor to one decimal, never round up: 59m59s of voice is "0.9h",
  // not "1h" — rounding up would credit an hour not yet earned.
  const floored = Math.floor((vcSeconds / 3600) * 10) / 10;
  return `${floored.toFixed(1).replace(/\.0$/, "")}h`;
}

/** "1 message" / "29 messages" — comma-separated, correct singular/plural. */
export function formatMessageCount(count: number): string {
  return `${formatCountCommas(count)} ${count === 1 ? "message" : "messages"}`;
}

/**
 * Rank badges for the Bleed-style leaderboards: 🥇🥈🥉 for 1st–3rd,
 * keycap digits for 4th–10th. This is a deliberate, documented
 * exception to Wild's no-emoji rule — the badges ARE the Bleed look.
 * Wild cannot use Bleed's custom rank emojis (different bot, no
 * access to those emoji ids — they would render as broken text), so
 * Unicode badges stand in. There is no custom-rank-emote config.
 */
export const RANK_BADGES = [
  "🥇",
  "🥈",
  "🥉",
  "4️⃣",
  "5️⃣",
  "6️⃣",
  "7️⃣",
  "8️⃣",
  "9️⃣",
  "🔟",
];

/**
 * Statbot-style count: plain below 1000, then "1.51k" for 1510,
 * "1.5k" for 1500, "3.34k" for 3340, "1M" past a million.
 * Trailing zeroes are trimmed, so 1000 is "1k", not "1.00k".
 */
export function formatCount(value: number): string {
  const trim = (n: number): string => n.toFixed(2).replace(/\.?0+$/, "");
  if (value < 1000) return `${value}`;
  if (value < 1_000_000) return `${trim(value / 1000)}k`;
  return `${trim(value / 1_000_000)}M`;
}

/** Statbot-style voice time: "6.05 hours", always two decimals. */
export function formatHours(vcSeconds: number): string {
  return `${(vcSeconds / 3600).toFixed(2)} hours`;
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** "October 7, 2020" — UTC, so the date never shifts with the host. */
export function formatStatbotDate(date: Date): string {
  return `${MONTH_NAMES[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

/** Block characters for the text sparklines, lowest to highest. */
export const SPARKLINE_BLOCKS = "▁▂▃▄▅▆▇█";

/**
 * One block character per value, oldest day left, newest right,
 * scaled so the largest value is █. All-zero data is a flat ▁ line,
 * never an error. This is the boards' stand-in for Statbot's drawn
 * line chart — Discord embeds cannot draw a chart image.
 */
export function sparkline(values: number[]): string {
  if (values.length === 0) return "";
  const max = Math.max(...values);
  if (max <= 0) return SPARKLINE_BLOCKS[0].repeat(values.length);
  return values
    .map(
      (value) =>
        SPARKLINE_BLOCKS[
          Math.min(
            SPARKLINE_BLOCKS.length - 1,
            Math.round((value / max) * (SPARKLINE_BLOCKS.length - 1)),
          )
        ],
    )
    .join("");
}

function emptyGuildActivity(): GuildActivity {
  return { days: {}, seenMessageIds: [], sessions: {} };
}

function emptyActivity(): PersistedActivity {
  return { version: 1, guilds: {} };
}

function isSnowflake(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,25}$/.test(value);
}

function isDateKey(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseDayActivity(value: unknown): DayActivity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("FG activity day entry is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (
    !isNonNegativeInteger(candidate.messages) ||
    !isNonNegativeInteger(candidate.vcSeconds)
  ) {
    throw new Error("FG activity day entry is invalid.");
  }
  const day: DayActivity = {
    messages: candidate.messages,
    vcSeconds: candidate.vcSeconds,
  };
  // The per-channel map is optional: files written before it existed
  // have no `channels` key and load as empty.
  if (candidate.channels !== undefined) {
    if (
      typeof candidate.channels !== "object" ||
      candidate.channels === null ||
      Array.isArray(candidate.channels)
    ) {
      throw new Error("FG activity day entry is invalid.");
    }
    const channels: Record<string, ChannelActivity> = {};
    for (const [channelId, entry] of Object.entries(
      candidate.channels as Record<string, unknown>,
    )) {
      if (!isSnowflake(channelId)) {
        throw new Error("FG activity day entry is invalid.");
      }
      if (
        typeof entry !== "object" ||
        entry === null ||
        Array.isArray(entry) ||
        !isNonNegativeInteger((entry as Record<string, unknown>).messages) ||
        !isNonNegativeInteger((entry as Record<string, unknown>).vcSeconds)
      ) {
        throw new Error("FG activity day entry is invalid.");
      }
      channels[channelId] = {
        messages: (entry as Record<string, number>).messages,
        vcSeconds: (entry as Record<string, number>).vcSeconds,
      };
    }
    day.channels = channels;
  }
  return day;
}

function parseSession(value: unknown): OpenVcSession {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("FG activity VC session is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (
    !isSnowflake(candidate.roleId) ||
    !isSnowflake(candidate.channelId) ||
    typeof candidate.startedAt !== "number" ||
    !Number.isFinite(candidate.startedAt) ||
    candidate.startedAt <= 0 ||
    typeof candidate.lastHeartbeatAt !== "number" ||
    !Number.isFinite(candidate.lastHeartbeatAt) ||
    candidate.lastHeartbeatAt <= 0 ||
    (candidate.creditedUntilMs !== undefined &&
      (typeof candidate.creditedUntilMs !== "number" ||
        !Number.isFinite(candidate.creditedUntilMs) ||
        candidate.creditedUntilMs <= 0))
  ) {
    throw new Error("FG activity VC session is invalid.");
  }
  return {
    roleId: candidate.roleId,
    channelId: candidate.channelId,
    startedAt: candidate.startedAt,
    lastHeartbeatAt: candidate.lastHeartbeatAt,
    // Sessions saved before creditedUntilMs existed have credited
    // nothing yet: credit from the session start.
    creditedUntilMs:
      typeof candidate.creditedUntilMs === "number"
        ? candidate.creditedUntilMs
        : candidate.startedAt,
  };
}

function parseGuildActivity(value: unknown): GuildActivity {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("FG activity for a server is invalid.");
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.days !== "object" ||
    candidate.days === null ||
    Array.isArray(candidate.days) ||
    !Array.isArray(candidate.seenMessageIds) ||
    !candidate.seenMessageIds.every((id) => typeof id === "string") ||
    typeof candidate.sessions !== "object" ||
    candidate.sessions === null ||
    Array.isArray(candidate.sessions)
  ) {
    throw new Error("FG activity for a server is invalid.");
  }
  const days: GuildActivity["days"] = {};
  for (const [roleId, byUser] of Object.entries(
    candidate.days as Record<string, unknown>,
  )) {
    if (!isSnowflake(roleId) || typeof byUser !== "object" || byUser === null || Array.isArray(byUser)) {
      throw new Error("FG activity for a server is invalid.");
    }
    const userDays: Record<string, Record<string, DayActivity>> = {};
    for (const [userId, byDate] of Object.entries(
      byUser as Record<string, unknown>,
    )) {
      if (!isSnowflake(userId) || typeof byDate !== "object" || byDate === null || Array.isArray(byDate)) {
        throw new Error("FG activity for a server is invalid.");
      }
      const dateDays: Record<string, DayActivity> = {};
      for (const [date, activity] of Object.entries(
        byDate as Record<string, unknown>,
      )) {
        if (!isDateKey(date)) {
          throw new Error("FG activity for a server is invalid.");
        }
        dateDays[date] = parseDayActivity(activity);
      }
      userDays[userId] = dateDays;
    }
    days[roleId] = userDays;
  }
  const sessions: Record<string, OpenVcSession> = {};
  for (const [userId, session] of Object.entries(
    candidate.sessions as Record<string, unknown>,
  )) {
    if (!isSnowflake(userId)) {
      throw new Error("FG activity for a server is invalid.");
    }
    sessions[userId] = parseSession(session);
  }
  return {
    days,
    seenMessageIds: [...(candidate.seenMessageIds as string[])],
    sessions,
  };
}

function parseActivity(value: unknown): PersistedActivity {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("version" in value) ||
    value.version !== 1 ||
    !("guilds" in value) ||
    typeof value.guilds !== "object" ||
    value.guilds === null ||
    Array.isArray(value.guilds)
  ) {
    throw new Error("FG activity data has an unsupported format.");
  }
  const guilds: Record<string, GuildActivity> = {};
  for (const [guildId, guildActivity] of Object.entries(
    value.guilds as Record<string, unknown>,
  )) {
    if (!isSnowflake(guildId)) {
      throw new Error("FG activity data contains an invalid server ID.");
    }
    guilds[guildId] = parseGuildActivity(guildActivity);
  }
  return { version: 1, guilds };
}

export class ActivityStore {
  private data: PersistedActivity = emptyActivity();
  private writeQueue: Promise<void> = Promise.resolve();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * False when the file on disk was unreadable: the store runs
   * in-memory only and never overwrites the corrupt file, so the
   * data can still be recovered by hand. A restart re-reads it.
   */
  private savesEnabled = true;
  private readonly filePath: string | null;

  /**
   * `filePath`: explicit path (tests use a temp file); null means
   * memory-only, no disk writes at all. Omitted: WILD_ACTIVITY_PATH
   * or data/fg-activity.json, like ConfigStore's WILD_CONFIG_PATH.
   */
  constructor(filePath?: string | null) {
    this.filePath =
      filePath === undefined
        ? path.resolve(
            process.env.WILD_ACTIVITY_PATH ?? "data/fg-activity.json",
          )
        : filePath === null
          ? null
          : path.resolve(filePath);
  }

  async load(): Promise<void> {
    if (!this.filePath) return;
    let source: string;
    try {
      source = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        this.savesEnabled = true;
        return;
      }
      throw error;
    }
    try {
      this.data = parseActivity(JSON.parse(source));
      this.savesEnabled = true;
    } catch {
      // Activity data is scores, not settings: a corrupt file must
      // never brick the guard bot. Start empty, keep the file
      // untouched, and never save over it until a restart loads clean.
      console.error(
        "[wild] FG activity data is unreadable — starting with empty activity. The file was left untouched; fix or delete it to resume saving.",
      );
      this.data = emptyActivity();
      this.savesEnabled = false;
    }
  }

  private guildActivity(guildId: string): GuildActivity {
    const existing = this.data.guilds[guildId];
    if (existing) return existing;
    const created = emptyGuildActivity();
    this.data.guilds[guildId] = created;
    return created;
  }

  private dayBucket(
    guildId: string,
    roleId: string,
    userId: string,
    date: string,
  ): DayActivity {
    const guildActivity = this.guildActivity(guildId);
    const byUser = (guildActivity.days[roleId] ??= {});
    const byDate = (byUser[userId] ??= {});
    return (byDate[date] ??= { messages: 0, vcSeconds: 0 });
  }

  /** Has this message id already been counted in this server? */
  hasSeenMessage(guildId: string, messageId: string): boolean {
    return (this.data.guilds[guildId]?.seenMessageIds ?? []).includes(
      messageId,
    );
  }

  /**
   * Count one message. Returns false when the message id was already
   * counted (never double-count). The caller enforces every other
   * rule; this is the final dedupe guard. `channelId` credits the
   * message to the day's per-channel map too (omitted when unknown —
   * a message with no channel still counts for the crew).
   */
  recordMessage(
    guildId: string,
    roleId: string,
    userId: string,
    nowMs: number,
    messageId: string,
    channelId?: string | null,
  ): boolean {
    const guildActivity = this.guildActivity(guildId);
    if (guildActivity.seenMessageIds.includes(messageId)) return false;
    guildActivity.seenMessageIds.push(messageId);
    if (guildActivity.seenMessageIds.length > MAX_SEEN_MESSAGE_IDS) {
      guildActivity.seenMessageIds.splice(
        0,
        guildActivity.seenMessageIds.length - MAX_SEEN_MESSAGE_IDS,
      );
    }
    const bucket = this.dayBucket(guildId, roleId, userId, utcDateString(nowMs));
    bucket.messages += 1;
    if (channelId) {
      const entry = ((bucket.channels ??= {})[channelId] ??= {
        messages: 0,
        vcSeconds: 0,
      });
      entry.messages += 1;
    }
    this.scheduleSave();
    return true;
  }

  /**
   * Credit VC seconds for [startMs, endMs), split across UTC day
   * boundaries so a session spanning midnight lands in both days.
   * Whole seconds only; a sub-second remainder is dropped, never
   * rounded up. `channelId` credits the seconds to that channel's
   * per-channel map too — the channel the session was in.
   */
  creditVc(
    guildId: string,
    roleId: string,
    userId: string,
    startMs: number,
    endMs: number,
    channelId?: string | null,
  ): void {
    if (endMs <= startMs) return;
    let cursor = startMs;
    while (cursor < endMs) {
      const nextDay = utcDayStart(cursor) + 24 * 60 * 60 * 1_000;
      const chunkEnd = Math.min(endMs, nextDay);
      const seconds = Math.floor((chunkEnd - cursor) / 1_000);
      if (seconds > 0) {
        const bucket = this.dayBucket(
          guildId,
          roleId,
          userId,
          utcDateString(cursor),
        );
        bucket.vcSeconds += seconds;
        if (channelId) {
          const entry = ((bucket.channels ??= {})[channelId] ??= {
            messages: 0,
            vcSeconds: 0,
          });
          entry.vcSeconds += seconds;
        }
      }
      cursor = chunkEnd;
    }
    this.scheduleSave();
  }

  getSession(guildId: string, userId: string): OpenVcSession | null {
    return this.data.guilds[guildId]?.sessions[userId] ?? null;
  }

  setSession(
    guildId: string,
    userId: string,
    session: OpenVcSession,
  ): void {
    this.guildActivity(guildId).sessions[userId] = { ...session };
    this.scheduleSave();
  }

  clearSession(guildId: string, userId: string): void {
    const sessions = this.data.guilds[guildId]?.sessions;
    if (sessions && userId in sessions) {
      delete sessions[userId];
      this.scheduleSave();
    }
  }

  sessionsForGuild(guildId: string): Array<{
    userId: string;
    session: OpenVcSession;
  }> {
    return Object.entries(this.data.guilds[guildId]?.sessions ?? {}).map(
      ([userId, session]) => ({ userId, session: { ...session } }),
    );
  }

  /** Guild ids that have at least one open VC session. */
  guildIdsWithSessions(): string[] {
    return Object.entries(this.data.guilds)
      .filter(([, guildActivity]) => Object.keys(guildActivity.sessions).length > 0)
      .map(([guildId]) => guildId);
  }

  private sumDays(
    days: Record<string, DayActivity> | undefined,
    dates: string[] | null,
  ): { messages: number; vcSeconds: number } {
    let messages = 0;
    let vcSeconds = 0;
    if (!days) return { messages, vcSeconds };
    const wanted = dates === null ? null : new Set(dates);
    for (const [date, activity] of Object.entries(days)) {
      if (wanted && !wanted.has(date)) continue;
      messages += activity.messages;
      vcSeconds += activity.vcSeconds;
    }
    return { messages, vcSeconds };
  }

  /** One user's totals for a role over the given dates (null = all time). */
  getUserRangeStats(
    guildId: string,
    roleId: string,
    userId: string,
    dates: string[] | null,
  ): { messages: number; vcSeconds: number } {
    return this.sumDays(
      this.data.guilds[guildId]?.days[roleId]?.[userId],
      dates,
    );
  }

  /** One user's all-time totals for a role, with points. */
  getTotals(guildId: string, roleId: string, userId: string): UserTotals {
    const { messages, vcSeconds } = this.getUserRangeStats(
      guildId,
      roleId,
      userId,
      null,
    );
    return { messages, vcSeconds, points: pointsFor(messages, vcSeconds) };
  }

  /** Every user's all-time points for a role, highest first. */
  private userPointsForRole(
    guildId: string,
    roleId: string,
  ): Array<{ userId: string; points: number }> {
    const byUser = this.data.guilds[guildId]?.days[roleId] ?? {};
    return Object.entries(byUser)
      .map(([userId, days]) => {
        const { messages, vcSeconds } = this.sumDays(days, null);
        return { userId, points: pointsFor(messages, vcSeconds) };
      })
      .filter((entry) => entry.points > 0)
      .sort((a, b) => b.points - a.points || a.userId.localeCompare(b.userId));
  }

  /**
   * Rank inside a crew by all-time total points (competition ranking:
   * equal scores share a rank). Null when the user has no activity
   * for the role — they are not ranked yet.
   */
  getCrewRank(
    guildId: string,
    roleId: string,
    userId: string,
  ): { rank: number; of: number } | null {
    const ranked = this.userPointsForRole(guildId, roleId);
    const mine = ranked.find((entry) => entry.userId === userId);
    if (!mine) return null;
    const rank = 1 + ranked.filter((entry) => entry.points > mine.points).length;
    return { rank, of: ranked.length };
  }

  /**
   * Top crews by all-time total points. Only crews with activity
   * appear. Ties break on messages, then role id (deterministic).
   */
  getTopCrews(
    guildId: string,
    roleIds: string[],
    limit: number,
  ): CrewTotals[] {
    return this.topCrews(guildId, roleIds, limit, null);
  }

  /**
   * Top crews by total points over the given UTC dates (e.g. the
   * last 7 days for the FG voice channel rotation). Same scoring,
   * same tie-breaks as getTopCrews; crews with zero points in the
   * window do not appear.
   */
  getTopCrewsInRange(
    guildId: string,
    roleIds: string[],
    limit: number,
    dates: string[],
  ): CrewTotals[] {
    return this.topCrews(guildId, roleIds, limit, dates);
  }

  private topCrews(
    guildId: string,
    roleIds: string[],
    limit: number,
    dates: string[] | null,
  ): CrewTotals[] {
    const totals: CrewTotals[] = [];
    for (const roleId of roleIds) {
      const byUser = this.data.guilds[guildId]?.days[roleId] ?? {};
      let messages = 0;
      let vcSeconds = 0;
      for (const days of Object.values(byUser)) {
        const sum = this.sumDays(days, dates);
        messages += sum.messages;
        vcSeconds += sum.vcSeconds;
      }
      const points = pointsFor(messages, vcSeconds);
      if (points > 0) totals.push({ roleId, messages, vcSeconds, points });
    }
    totals.sort(
      (a, b) =>
        b.points - a.points ||
        b.messages - a.messages ||
        a.roleId.localeCompare(b.roleId),
    );
    return totals.slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Boards (/fg top, /fg me): per-person totals, ranks, top channels
  // ---------------------------------------------------------------------------

  /**
   * One user's totals over the given dates, summed across ALL their
   * FG roles — a person has one message count, not one per crew.
   * (The crew-scoped version is getUserRangeStats, above.)
   */
  getUserRangeStatsAllRoles(
    guildId: string,
    userId: string,
    dates: string[],
  ): { messages: number; vcSeconds: number } {
    let messages = 0;
    let vcSeconds = 0;
    const byRole = this.data.guilds[guildId]?.days ?? {};
    for (const byUser of Object.values(byRole)) {
      const sum = this.sumDays(byUser[userId], dates);
      messages += sum.messages;
      vcSeconds += sum.vcSeconds;
    }
    return { messages, vcSeconds };
  }

  /**
   * One user's per-day totals over `dates` (same order, oldest
   * first), summed across all their FG roles — the sparkline series
   * for /fg me.
   */
  getUserDailySeries(
    guildId: string,
    userId: string,
    dates: string[],
  ): Array<{ messages: number; vcSeconds: number }> {
    return dates.map((date) => {
      let messages = 0;
      let vcSeconds = 0;
      const byRole = this.data.guilds[guildId]?.days ?? {};
      for (const byUser of Object.values(byRole)) {
        const day = byUser[userId]?.[date];
        if (!day) continue;
        messages += day.messages;
        vcSeconds += day.vcSeconds;
      }
      return { messages, vcSeconds };
    });
  }

  /** Merge one user's (or one role's) day buckets into a channel map. */
  private sumChannelMap(
    days: Record<string, DayActivity> | undefined,
    dates: string[] | null,
  ): Record<string, ChannelActivity> {
    const out: Record<string, ChannelActivity> = {};
    if (!days) return out;
    const wanted = dates === null ? null : new Set(dates);
    for (const [date, activity] of Object.entries(days)) {
      if (wanted && !wanted.has(date)) continue;
      for (const [channelId, entry] of Object.entries(activity.channels ?? {})) {
        const total = (out[channelId] ??= { messages: 0, vcSeconds: 0 });
        total.messages += entry.messages;
        total.vcSeconds += entry.vcSeconds;
      }
    }
    return out;
  }

  /** Pick the top entry of a channel map by one stat (ties: lowest channel id). */
  private topChannelEntry(
    map: Record<string, ChannelActivity>,
    stat: "messages" | "vcSeconds",
  ): { channelId: string; messages: number; vcSeconds: number } | null {
    let best: { channelId: string; messages: number; vcSeconds: number } | null = null;
    for (const [channelId, entry] of Object.entries(map)) {
      if (entry[stat] <= 0) continue;
      if (
        !best ||
        entry[stat] > best[stat] ||
        (entry[stat] === best[stat] && channelId < best.channelId)
      ) {
        best = { channelId, messages: entry.messages, vcSeconds: entry.vcSeconds };
      }
    }
    return best;
  }

  /**
   * One user's top channels over the given dates, summed across all
   * their FG roles: the text channel with the most messages, and the
   * voice channel with the most VC time. Null when the user has no
   * activity of that kind in the window.
   */
  getUserTopChannels(
    guildId: string,
    userId: string,
    dates: string[],
  ): {
    text: { channelId: string; messages: number; vcSeconds: number } | null;
    voice: { channelId: string; messages: number; vcSeconds: number } | null;
  } {
    const merged: Record<string, ChannelActivity> = {};
    const byRole = this.data.guilds[guildId]?.days ?? {};
    for (const byUser of Object.values(byRole)) {
      for (const [channelId, entry] of Object.entries(
        this.sumChannelMap(byUser[userId], dates),
      )) {
        const total = (merged[channelId] ??= { messages: 0, vcSeconds: 0 });
        total.messages += entry.messages;
        total.vcSeconds += entry.vcSeconds;
      }
    }
    return {
      text: this.topChannelEntry(merged, "messages"),
      voice: this.topChannelEntry(merged, "vcSeconds"),
    };
  }

  /**
   * Server-wide top channels over the given dates, across all
   * tracked users and all FG roles: top text channels by messages
   * and top voice channels by VC time. Ties break on the lowest
   * channel id (deterministic). Channels with zero of the ranked
   * stat never appear.
   */
  getTopChannels(
    guildId: string,
    dates: string[],
    limit: number,
  ): {
    text: Array<{ channelId: string; messages: number; vcSeconds: number }>;
    voice: Array<{ channelId: string; messages: number; vcSeconds: number }>;
  } {
    const merged: Record<string, ChannelActivity> = {};
    const byRole = this.data.guilds[guildId]?.days ?? {};
    for (const byUser of Object.values(byRole)) {
      for (const days of Object.values(byUser)) {
        for (const [channelId, entry] of Object.entries(
          this.sumChannelMap(days, dates),
        )) {
          const total = (merged[channelId] ??= { messages: 0, vcSeconds: 0 });
          total.messages += entry.messages;
          total.vcSeconds += entry.vcSeconds;
        }
      }
    }
    const sortBy = (stat: "messages" | "vcSeconds") =>
      Object.entries(merged)
        .filter(([, entry]) => entry[stat] > 0)
        .map(([channelId, entry]) => ({
          channelId,
          messages: entry.messages,
          vcSeconds: entry.vcSeconds,
        }))
        .sort(
          (a, b) => b[stat] - a[stat] || (a.channelId < b.channelId ? -1 : 1),
        )
        .slice(0, limit);
    return { text: sortBy("messages"), voice: sortBy("vcSeconds") };
  }

  /**
   * Top crews by one stat over the given dates — the /fg top
   * overview lists. "messages" ranks by 14d messages (ties: more VC
   * time, then role id); "vcSeconds" ranks by 14d voice time (ties:
   * more messages, then role id). Crews with zero of the ranked stat
   * never appear.
   */
  getTopCrewsByStat(
    guildId: string,
    roleIds: string[],
    limit: number,
    dates: string[],
    stat: "messages" | "vcSeconds",
  ): CrewTotals[] {
    const totals: CrewTotals[] = [];
    for (const roleId of roleIds) {
      const byUser = this.data.guilds[guildId]?.days[roleId] ?? {};
      let messages = 0;
      let vcSeconds = 0;
      for (const days of Object.values(byUser)) {
        const sum = this.sumDays(days, dates);
        messages += sum.messages;
        vcSeconds += sum.vcSeconds;
      }
      const points = pointsFor(messages, vcSeconds);
      if (stat === "messages" ? messages <= 0 : vcSeconds <= 0) continue;
      totals.push({ roleId, messages, vcSeconds, points });
    }
    totals.sort((a, b) =>
      stat === "messages"
        ? b.messages - a.messages ||
          b.vcSeconds - a.vcSeconds ||
          a.roleId.localeCompare(b.roleId)
        : b.vcSeconds - a.vcSeconds ||
          b.messages - a.messages ||
          a.roleId.localeCompare(b.roleId),
    );
    return totals.slice(0, limit);
  }

  /**
   * One user's server rank by 14d messages and by 14d voice, among
   * all tracked FG holders — Statbot's Server Ranks. Competition
   * ranking, same as the crew rank: equal scores share a rank (1 +
   * the count of users strictly ahead). Each pool only counts users
   * with activity of that kind in the window: a voice-only user is
   * ranked for voice but not for messages, and a user with no
   * activity at all gets null for both.
   */
  getServerRanks(
    guildId: string,
    userId: string,
    dates: string[],
  ): {
    message: { rank: number; of: number } | null;
    voice: { rank: number; of: number } | null;
  } {
    const totals = new Map<string, { messages: number; vcSeconds: number }>();
    const byRole = this.data.guilds[guildId]?.days ?? {};
    for (const byUser of Object.values(byRole)) {
      for (const [id, days] of Object.entries(byUser)) {
        const sum = this.sumDays(days, dates);
        const entry = totals.get(id) ?? { messages: 0, vcSeconds: 0 };
        entry.messages += sum.messages;
        entry.vcSeconds += sum.vcSeconds;
        totals.set(id, entry);
      }
    }
    const rankBy = (
      stat: "messages" | "vcSeconds",
    ): { rank: number; of: number } | null => {
      const mine = totals.get(userId);
      if (!mine || mine[stat] <= 0) return null;
      const pool = [...totals.values()].filter((entry) => entry[stat] > 0);
      const rank =
        1 + pool.filter((entry) => entry[stat] > mine[stat]).length;
      return { rank, of: pool.length };
    };
    return { message: rankBy("messages"), voice: rankBy("vcSeconds") };
  }

  /** Queue a save ~1s out, coalescing bursts (chatty servers). */
  scheduleSave(): void {
    if (!this.filePath || !this.savesEnabled) return;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save().catch((error: unknown) => {
        console.error(
          "[wild] failed to save FG activity:",
          describeDiscordError(error),
        );
      });
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref?.();
  }

  /** Write the current snapshot now. No-op when memory-only or disabled. */
  async save(): Promise<void> {
    if (!this.filePath || !this.savesEnabled) return;
    const serialized = `${JSON.stringify(this.data, null, 2)}\n`;
    const filePath = this.filePath;
    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        await copyFile(filePath, `${filePath}.bak`).catch(() => undefined);
        await mkdir(path.dirname(filePath), { recursive: true });
        const temporaryPath = `${filePath}.${process.pid}.tmp`;
        await writeFile(temporaryPath, serialized, { mode: 0o600 });
        await rename(temporaryPath, filePath);
      });
    await this.writeQueue;
  }

  /** Flush any pending debounced save right now (shutdown, tests). */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.save();
  }
}

/**
 * Resolve a member's credited FG role AND the main that should be
 * stored for them — the ONE helper every main repair site uses, so
 * the resolution lives in exactly one place.
 *
 * A member may hold several FG roles (and be authorised to share
 * more), but their messages and VC time count toward exactly one
 * crew, in this order:
 * - their stored main, when they still hold it;
 * - otherwise the FG role they OWN, if they hold it;
 * - otherwise the held FG role with the lowest role ID (deterministic
 *   and stable — snowflakes compare numerically);
 * - nothing at all when they hold no FG role. Being authorised to
 *   share a role is sharing power, not membership, and credits
 *   nothing.
 * The returned `main` is the value to store: when it differs from the
 * stored main, the stored main is stale (role deleted, unregistered,
 * or no longer held) and the caller should write the new value back,
 * so the data heals itself. Points never move between crews — only
 * future activity credits the new main.
 * Every credit site (messages, VC open, re-evaluation, reconcile,
 * heartbeat) resolves through here, so a member's activity can never
 * land in two crews at once. When the credited role changes mid-call
 * (they switch mains, say), the open session closes and a fresh one
 * opens for the new role — time is never double-counted. Exported so
 * /fg me shows the same role the stats were credited to.
 */
export function resolveMainFgRole(
  member: {
    id: string;
    roles: { cache: { has: (roleId: string) => boolean } };
  } | null | undefined,
  settings: GuildSettings,
): { roleId: string | null; main: string | null } {
  if (!member) return { roleId: null, main: null };
  const held: string[] = [];
  for (const roleId of Object.keys(settings.fgRoles)) {
    try {
      if (member.roles.cache.has(roleId)) held.push(roleId);
    } catch {
      return { roleId: null, main: null };
    }
  }
  if (held.length === 0) return { roleId: null, main: null };
  const stored = settings.fgMains?.[member.id] ?? null;
  if (stored && held.includes(stored)) return { roleId: stored, main: stored };
  const owned = held.find((roleId) => settings.fgRoleOwners[roleId] === member.id);
  if (owned) return { roleId: owned, main: owned };
  held.sort(compareSnowflakes);
  return { roleId: held[0], main: held[0] };
}

/** The ONE FG role a member's activity credits (see resolveMainFgRole). */
export function creditedFgRoleId(
  member: {
    id: string;
    roles: { cache: { has: (roleId: string) => boolean } };
  } | null | undefined,
  settings: GuildSettings,
): string | null {
  return resolveMainFgRole(member, settings).roleId;
}

/** Numeric order for snowflake id strings (length first, then lexicographic). */
function compareSnowflakes(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

function otherHumansInChannel(
  state: VoiceState,
  userId: string,
): number {
  const members = (
    state.channel as unknown as { members?: unknown } | null | undefined
  )?.members;
  if (!members) return 0;
  let values: unknown[];
  if (
    typeof (members as { values?: unknown }).values === "function"
  ) {
    values = [...(members as Map<string, unknown>).values()];
  } else if (Array.isArray(members)) {
    values = members;
  } else if (typeof members === "object") {
    values = Object.values(members as Record<string, unknown>);
  } else {
    return 0;
  }
  let count = 0;
  for (const entry of values) {
    const member = entry as { id?: string; user?: { bot?: boolean } | null };
    if (member?.id && member.id !== userId && member.user?.bot !== true) {
      count += 1;
    }
  }
  return count;
}

/**
 * Does this voice state accrue VC time? Human, holds an FG role,
 * unmuted AND undeafened, not in the AFK channel, and at least one
 * other human in the same voice channel. Anything unverifiable
 * (no channel member list) counts as not qualifying — time is never
 * invented.
 */
function voiceStateQualifies(
  state: VoiceState,
  guild: Guild,
  roleId: string | null,
  userId: string,
): boolean {
  if (!roleId) return false;
  if (!state.channelId) return false;
  if (state.channelId === guild.afkChannelId) return false;
  if (state.mute || state.deaf) return false;
  return otherHumansInChannel(state, userId) >= 1;
}

/**
 * The live tracker: turns MessageCreate / VoiceStateUpdate events
 * into store writes, owns the VC heartbeat, and reconciles open
 * sessions after a restart. In-memory state is authoritative; the
 * store is durability. Never throws — a failure is logged and the
 * event is skipped, so tracking can never break the guard or a
 * command.
 */
export class ActivityTracker {
  private readonly store: ActivityStore;
  private readonly settingsStore: ConfigStore;
  private readonly now: () => number;
  /** guildId:userId -> last counted message, for the 10s cooldown. */
  private readonly lastCountedAt = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    store: ActivityStore,
    settingsStore: ConfigStore,
    now: () => number = Date.now,
  ) {
    this.store = store;
    this.settingsStore = settingsStore;
    this.now = now;
  }

  /**
   * Credit-time main repair: when a member's stored main no longer
   * resolves (role deleted, unregistered, or no longer held), write
   * the resolved main back so the data heals itself. A no-op when
   * the stored main is already right — no save, no work. Never
   * throws, and tolerates a settings store without `set` (tests).
   */
  private async repairMain(
    guildId: string,
    member: {
      id: string;
      roles: { cache: { has: (roleId: string) => boolean } };
    },
    settings: GuildSettings,
  ): Promise<void> {
    try {
      const stored = settings.fgMains?.[member.id] ?? null;
      const resolved = resolveMainFgRole(member, settings);
      if (resolved.main === stored) return;
      if (typeof this.settingsStore.set !== "function") return;
      const next = this.settingsStore.get(guildId);
      if ((next.fgMains?.[member.id] ?? null) === resolved.main) return;
      if (resolved.main === null) delete next.fgMains[member.id];
      else next.fgMains[member.id] = resolved.main;
      await this.settingsStore.set(guildId, next);
    } catch (error) {
      console.error(
        "[wild] activity main repair failed:",
        describeDiscordError(error),
      );
    }
  }

  /**
   * Count one guild message when every message rule holds. Returns
   * true when the message was counted. The cooldown timestamp moves
   * only on a counted message, and the store dedupes by message id,
   * so a message delivered twice is never counted twice.
   */
  async handleMessage(message: Message, settingsStore: ConfigStore): Promise<boolean> {
    try {
      if (message.author?.bot) return false;
      const guild = message.guild;
      if (!guild) return false;
      const channel = message.channel as unknown as {
        isTextBased?: () => boolean;
      } | null;
      if (channel && typeof channel.isTextBased === "function" && !channel.isTextBased()) {
        return false;
      }
      const content = (message.content ?? "").trim();
      if (content.length < MIN_MESSAGE_LENGTH) return false;
      if (content.startsWith(",") || content.startsWith("/")) return false;
      const settings = settingsStore.get(guild.id);
      if (Object.keys(settings.fgRoles).length === 0) return false;
      const member =
        message.member ?? (await fetchMemberFresh(guild, message.author.id));
      const roleId = creditedFgRoleId(member, settings);
      if (member) await this.repairMain(guild.id, member, settings);
      if (!roleId) return false;
      const now = this.now();
      const cooldownKey = `${guild.id}:${message.author.id}`;
      const last = this.lastCountedAt.get(cooldownKey);
      if (last !== undefined && now - last < MESSAGE_COOLDOWN_MS) return false;
      const counted = this.store.recordMessage(
        guild.id,
        roleId,
        message.author.id,
        now,
        message.id,
        message.channelId ?? null,
      );
      if (!counted) return false;
      this.lastCountedAt.set(cooldownKey, now);
      return true;
    } catch (error) {
      console.error(
        "[wild] activity message tracking failed:",
        describeDiscordError(error),
      );
      return false;
    }
  }

  /**
   * Open, close, or move a VC session on a voice state change.
   * Closing is exact (the event time); moving closes the old session
   * and opens a new one at the same instant, never double-counting.
   * After the member whose state changed, everyone else in the two
   * channels this change touched is re-evaluated too: a member who
   * was alone gains a session when someone joins, and loses it when
   * the last other human leaves — their own voice state never fires
   * for that, so without this their time would be lost or inflated.
   */
  async handleVoiceState(
    oldState: VoiceState,
    newState: VoiceState,
    settingsStore: ConfigStore,
  ): Promise<void> {
    try {
      const guild = newState.guild ?? oldState.guild;
      if (!guild) return;
      const member = newState.member ?? oldState.member;
      const userId = member?.id ?? newState.id;
      if (!userId) return;
      if (member?.user?.bot) {
        // Bots never accrue; drop any session defensively. A bot
        // joining or leaving changes nobody's qualification (bots
        // never count as the "other human"), so nothing else to do.
        this.closeSession(guild.id, userId, this.now(), false);
        return;
      }
      const resolvedMember =
        member ?? (await fetchMemberFresh(guild, userId));
      if (!resolvedMember) return;
      const settings = settingsStore.get(guild.id);
      const roleId = creditedFgRoleId(resolvedMember, settings);
      await this.repairMain(guild.id, resolvedMember, settings);
      const now = this.now();
      const session = this.store.getSession(guild.id, userId);
      const qualifies = voiceStateQualifies(newState, guild, roleId, userId);
      let hasSession = Boolean(session);
      if (session) {
        // Same channel, still qualifying, same role: the event itself
        // is a heartbeat — the session stays provably alive.
        if (
          qualifies &&
          newState.channelId === session.channelId &&
          roleId === session.roleId
        ) {
          this.store.setSession(guild.id, userId, {
            ...session,
            lastHeartbeatAt: now,
          });
        } else {
          // Channel moved, role changed, or no longer qualifying:
          // close the old session exactly at the event time.
          this.closeSession(guild.id, userId, now, true);
          hasSession = false;
        }
      }
      if (!hasSession && qualifies && roleId && newState.channelId) {
        this.store.setSession(guild.id, userId, {
          roleId,
          channelId: newState.channelId,
          startedAt: now,
          lastHeartbeatAt: now,
          creditedUntilMs: now,
        });
      }
      // Re-evaluate the other humans in both touched channels.
      const touched = new Set<string>();
      if (oldState.channelId) touched.add(oldState.channelId);
      if (newState.channelId) touched.add(newState.channelId);
      for (const channelId of touched) {
        await this.reevaluateChannel(guild, channelId, settings, now);
      }
    } catch (error) {
      console.error(
        "[wild] activity voice tracking failed:",
        describeDiscordError(error),
      );
    }
  }

  /**
   * Re-check every human in one voice channel against the live
   * voice states: open sessions for members who newly qualify (a
   * second human just joined), close sessions for members who no
   * longer qualify (the last other human just left, or they muted).
   * Closing here is exact — the voice event that caused it is now.
   */
  private async reevaluateChannel(
    guild: Guild,
    channelId: string,
    settings: GuildSettings,
    now: number,
  ): Promise<void> {
    const channel = (
      guild.channels as unknown as {
        cache?: { get?: (id: string) => unknown };
      }
    ).cache?.get?.(channelId) as
      | { members?: unknown }
      | null
      | undefined;
    const members = channel?.members;
    if (!members) return;
    let values: unknown[];
    if (typeof (members as { values?: unknown }).values === "function") {
      values = [...(members as Map<string, unknown>).values()];
    } else if (Array.isArray(members)) {
      values = members;
    } else if (typeof members === "object") {
      values = Object.values(members as Record<string, unknown>);
    } else {
      return;
    }
    for (const entry of values) {
      const member = entry as {
        id?: string;
        user?: { bot?: boolean } | null;
        roles?: { cache?: { has?: (roleId: string) => boolean } };
      };
      const userId = member?.id;
      if (!userId || member.user?.bot) continue;
      try {
        const voiceState = guild.voiceStates.cache.get(userId);
        if (!voiceState?.channelId) continue;
        const roleId = creditedFgRoleId(
          member as {
            id: string;
            roles: { cache: { has: (roleId: string) => boolean } };
          },
          settings,
        );
        const session = this.store.getSession(guild.id, userId);
        const qualifies = voiceStateQualifies(
          voiceState,
          guild,
          roleId,
          userId,
        );
        if (session) {
          if (
            !qualifies ||
            voiceState.channelId !== session.channelId ||
            roleId !== session.roleId
          ) {
            this.closeSession(guild.id, userId, now, true);
          } else {
            this.store.setSession(guild.id, userId, {
              ...session,
              lastHeartbeatAt: now,
            });
          }
        } else if (qualifies && roleId && voiceState.channelId) {
          this.store.setSession(guild.id, userId, {
            roleId,
            channelId: voiceState.channelId,
            startedAt: now,
            lastHeartbeatAt: now,
            creditedUntilMs: now,
          });
        }
      } catch (error) {
        console.error(
          "[wild] activity voice re-evaluation failed:",
          describeDiscordError(error),
        );
      }
    }
  }

  /**
   * Close an open session, crediting its time. Event-driven closes
   * credit to `now` (exact); heartbeat/reconcile closes credit only
   * to the last heartbeat (conservative — time after that is
   * unproven, never invented). Either way only the remainder since
   * the session's last credit point is added — the heartbeat ticks
   * already credited everything before it.
   */
  private closeSession(
    guildId: string,
    userId: string,
    closeMs: number,
    exact: boolean,
  ): void {
    const session = this.store.getSession(guildId, userId);
    if (!session) return;
    const endMs = exact ? closeMs : Math.min(closeMs, session.lastHeartbeatAt);
    // The channel the session was in gets the seconds in its
    // per-channel map — a move opens a fresh session for the new
    // channel, so each channel is credited only its own time.
    this.store.creditVc(
      guildId,
      session.roleId,
      userId,
      session.creditedUntilMs ?? session.startedAt,
      endMs,
      session.channelId,
    );
    this.store.clearSession(guildId, userId);
  }

  /**
   * After a restart: every open session is credited only up to its
   * last saved heartbeat, then a fresh session starts if the member
   * is still in VC and still qualifies. A session whose state cannot
   * be verified is left open with its old heartbeat — the heartbeat
   * resolves it within 60 seconds, and its unproven time is never
   * credited early.
   */
  async reconcile(client: Client): Promise<void> {
    const now = this.now();
    // Guilds the bot left (or never sees) still hold open sessions:
    // credit them to the last heartbeat and drop them — their time
    // after that is unproven, and no fresh session can start there.
    for (const guildId of this.store.guildIdsWithSessions()) {
      if (client.guilds.cache.has(guildId)) continue;
      for (const { userId } of this.store.sessionsForGuild(guildId)) {
        this.closeSession(guildId, userId, now, false);
      }
    }
    for (const guild of client.guilds.cache.values()) {
      try {
        const settingsGuildId = guild.id;
        for (const { userId, session } of this.store.sessionsForGuild(
          settingsGuildId,
        )) {
          try {
            this.closeSession(settingsGuildId, userId, now, false);
            const voiceState = guild.voiceStates.cache.get(userId);
            if (!voiceState?.channelId) continue;
            const member =
              guild.members.cache.get(userId) ??
              (await fetchMemberFresh(guild, userId));
            if (!member) continue;
            const roleId = creditedFgRoleId(member, this.settingsStore.get(settingsGuildId));
            if (!roleId) continue;
            if (!voiceStateQualifies(voiceState, guild, roleId, userId)) continue;
            this.store.setSession(settingsGuildId, userId, {
              roleId,
              channelId: voiceState.channelId,
              startedAt: now,
              lastHeartbeatAt: now,
              creditedUntilMs: now,
            });
          } catch (error) {
            console.error(
              "[wild] activity reconcile failed for a session:",
              describeDiscordError(error),
            );
          }
        }
      } catch (error) {
        console.error(
          "[wild] activity reconcile failed for a server:",
          describeDiscordError(error),
        );
      }
    }
    await this.store.flush().catch(() => undefined);
  }

  /**
   * Every 60s, re-check every open session against the live voice
   * state: a member who left, muted, deafened, went AFK, ended up
   * alone, or lost their FG role since the last event has their
   * session closed, credited only to the last heartbeat. A session
   * that still qualifies gets its time credited incrementally — the
   * minutes since the last credit point land in the buckets now, so
   * the boards show them within about a minute — and its heartbeat
   * bumped. Unverifiable sessions are left open — the next tick
   * resolves them.
   */
  startHeartbeat(client: Client): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatTick(client).catch((error: unknown) => {
        console.error(
          "[wild] activity heartbeat failed:",
          describeDiscordError(error),
        );
      });
    }, HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * One heartbeat tick: re-check every open session against the live
   * voice state (see startHeartbeat). Public so tests can drive it
   * without waiting on the real 60-second interval.
   */
  async heartbeatTick(client: Client): Promise<void> {
    const now = this.now();
    for (const guild of client.guilds.cache.values()) {
      const settings = this.settingsStore.get(guild.id);
      for (const { userId, session } of this.store.sessionsForGuild(guild.id)) {
        try {
          const voiceState = guild.voiceStates.cache.get(userId);
          if (!voiceState?.channelId) {
            // Not in VC (or no voice state cached): close, credited
            // only to the last heartbeat.
            this.closeSession(guild.id, userId, now, false);
            continue;
          }
          const member =
            guild.members.cache.get(userId) ??
            (await fetchMemberFresh(guild, userId));
          if (!member) continue;
          const roleId = creditedFgRoleId(member, settings);
          await this.repairMain(guild.id, member, settings);
          if (!voiceStateQualifies(voiceState, guild, roleId, userId)) {
            this.closeSession(guild.id, userId, now, false);
            continue;
          }
          // Still qualifying: credit the time since the last credit
          // point now (the tick just proved the member is live in
          // VC), then bump the heartbeat. A channel move without an
          // event closes the old session at the last heartbeat and
          // opens a fresh one now.
          if (
            voiceState.channelId !== session.channelId ||
            roleId !== session.roleId
          ) {
            this.closeSession(guild.id, userId, now, false);
            if (roleId) {
              this.store.setSession(guild.id, userId, {
                roleId,
                channelId: voiceState.channelId,
                startedAt: now,
                lastHeartbeatAt: now,
                creditedUntilMs: now,
              });
            }
          } else {
            this.store.creditVc(
              guild.id,
              session.roleId,
              userId,
              session.creditedUntilMs ?? session.startedAt,
              now,
              session.channelId,
            );
            this.store.setSession(guild.id, userId, {
              ...session,
              lastHeartbeatAt: now,
              creditedUntilMs: now,
            });
          }
        } catch (error) {
          console.error(
            "[wild] activity heartbeat failed for a session:",
            describeDiscordError(error),
          );
        }
      }
    }
  }

  /** Flush pending saves now (shutdown, tests). */
  async flush(): Promise<void> {
    await this.store.flush();
  }
}
