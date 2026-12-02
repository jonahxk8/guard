import { Client, EmbedBuilder, Guild } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import {
  ActivityStore,
  datesForTimeframe,
  formatCountCommas,
  formatHoursCompact,
  RANK_BADGES,
  type LeaderboardTimeframe,
} from "./activity.js";
import { wildFieldEmbed } from "./embeds.js";
import { describeDiscordError, isUnknownMessageError } from "./reply.js";

/**
 * The FG leaderboard, Bleed-style: ONE board for both voice and
 * chat, top 10 FG crews by combined score (messages + voice: 1 pt
 * per counted message, 2 pts per VC minute — the same score the VC
 * rotation uses). Each row shows both numbers.
 *
 * What is copied from Bleed's activity leaderboards (see the user's
 * screenshots of Bleed in Isha):
 * - One board: title "FG Leaderboard", a thin divider under the
 *   title, then ranked rows, then a "Reset ..." footer line. The
 *   timeframe is conveyed by the footer only ("Reset in a day" =
 *   daily, "Reset in a week" = weekly, "Reset in a month" =
 *   monthly) — never by the title, and never as a Discord timestamp:
 *   embed footers are plain text and never parse <t:...> markdown,
 *   so the old "Reset <t:unix:R>" footer rendered literally.
 * - Rows: rank badge + @role mention + " - **<count>** msgs ·
 *   **<hours>h**" (counts comma-formatted, voice hours compact:
 *   at most 1 decimal, ".0" trimmed, "h" unit — "0h", "2h",
 *   "12.5h"; "1 msg" for a single message).
 * - Top 10 rows. Three timeframes: Daily / Weekly / Monthly.
 * - Boards auto-update every 30 seconds, posted in a channel and
 *   edited in place.
 *
 * What is NOT copied:
 * - Streaming Hours: Wild does not track streaming, and there is no
 *   streaming board or code path at all. Only Messages and Voice.
 * - Bleed's custom rank emojis: Wild cannot use them (different bot,
 *   no access to those emoji ids — they would render as broken
 *   text). Unicode badges stand in instead: 🥇🥈🥉 for 1st–3rd,
 *   keycap digits for 4th–10th. This is a deliberate, documented
 *   exception to Wild's no-emoji rule — the badges ARE the Bleed
 *   look. Admins can set custom rank emotes with /fg board emotes
 *   (one list for the one board, a modal, slash only).
 * - Bleed ranks individual members; Wild's FG leaderboard ranks FG
 *   CREWS (roles) — the board stays crew-based.
 *
 * Rank badges are Unicode by default (🥇🥈🥉, then keycap digits).
 * Admins can set custom rank emotes with /fg board emotes (a modal,
 * slash only): one emoji per line, 1st–10th place, blank line =
 * default for that rank. A custom emoji must come from a server
 * Wild is in, otherwise it renders as broken text — validation
 * checks the format only, never the cache. There is no way to set
 * custom emotes from a `,fg` prefix command (modals need an
 * interaction); the prefix version just says so.
 *
 * The /fg me personal card is a separate, paged card — see
 * fg-booster.ts.
 */

/** How often the auto-posted board refreshes (one edit per guild per 30s). */
export const FG_BOARD_REFRESH_INTERVAL_MS = 30 * 1_000;

/** The one board's title — the timeframe lives in the footer, never here. */
export const LEADERBOARD_TITLE = "FG Leaderboard";

/** Thin divider under the board title, like Bleed's board. */
export const LEADERBOARD_DIVIDER = "─".repeat(24);

/**
 * The board's plain-text reset line: footers never parse timestamp
 * markdown, so this is words only — "Reset in a day" (daily),
 * "Reset in a week" (weekly), "Reset in a month" (monthly).
 */
export function resetFooterText(timeframe: LeaderboardTimeframe): string {
  return timeframe === "daily"
    ? "Reset in a day"
    : timeframe === "weekly"
      ? "Reset in a week"
      : "Reset in a month";
}

/**
 * Custom rank emotes, from /fg board emotes: one emoji per line,
 * 1st–10th place, blank line = default for that rank. An empty
 * field (or all blank lines) resets the list to defaults; fewer
 * than 10 lines pad the rest with defaults. All-or-nothing: any
 * bad line rejects the whole submit and nothing is saved.
 *
 * A line is valid when it is exactly one emoji: a custom emoji
 * string `<:name:id>` / `<a:name:id>`, or a single Unicode emoji
 * (one grapheme cluster containing something pictographic — a
 * keycap's combining U+20E3 counts too, so pasting a keycap digit
 * works). At most 10 lines; the 11th line is rejected as line 11.
 */
export type BoardEmotesParse =
  | { ok: true; emotes: string[] }
  | { ok: false; line: number };

const CUSTOM_EMOJI_PATTERN = /^<a?:\w{2,32}:\d+>$/;
const graphemeSegmenter = new Intl.Segmenter("en", {
  granularity: "grapheme",
});

function isSingleUnicodeEmoji(line: string): boolean {
  const segments = [...graphemeSegmenter.segment(line)];
  if (segments.length !== 1) return false;
  return /[\p{Extended_Pictographic}\u20E3]/u.test(segments[0].segment);
}

export function parseBoardEmotes(value: string): BoardEmotesParse {
  const lines = value.split("\n").map((line) => line.trim());
  // Trailing blank lines are just a trailing newline, not ranks.
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length > 10) return { ok: false, line: 11 };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "") continue; // blank line = default for that rank
    if (
      !CUSTOM_EMOJI_PATTERN.test(line) &&
      !isSingleUnicodeEmoji(line)
    ) {
      return { ok: false, line: i + 1 };
    }
  }
  return { ok: true, emotes: lines };
}

/** The badge for a rank: the stored custom string verbatim when set, else the Unicode default. */
export function rankBadge(
  customEmotes: readonly string[] | undefined,
  index: number,
): string {
  const custom = customEmotes?.[index];
  return custom ? custom : (RANK_BADGES[index] ?? `${index + 1}.`);
}

function roleMentionOrFallback(guild: Guild, roleId: string): string {
  const role = guild.roles.cache.get(roleId);
  return role ? `<@&${role.id}>` : `Deleted role \`${roleId}\``;
}

/**
 * The one Bleed-style board embed: title "FG Leaderboard", divider,
 * ranked rows by combined crew score, and a plain-text "Reset in a
 * day / week / month" footer. Rows use the role mention — callers
 * send with allowedMentions { parse: [] } so it never pings anyone.
 * Empty boards say "No activity yet." instead of showing no rows.
 */
export function buildLeaderboardEmbed(
  guild: Guild,
  activity: ActivityStore,
  roleIds: string[],
  timeframe: LeaderboardTimeframe,
  nowMs: number = Date.now(),
  customEmotes: readonly string[] = [],
): EmbedBuilder {
  const dates = datesForTimeframe(nowMs, timeframe);
  const entries = activity.getTopCrewsInRange(
    guild.id,
    roleIds,
    10,
    dates,
  );
  const rows = entries.map((entry, index) => {
    const badge = rankBadge(customEmotes, index);
    const role = roleMentionOrFallback(guild, entry.roleId);
    const messages =
      entry.messages === 1 ? "msg" : "msgs";
    return `${badge} ${role} - **${formatCountCommas(entry.messages)}** ${messages} · **${formatHoursCompact(entry.vcSeconds)}**`;
  });
  const description =
    rows.length > 0
      ? `${LEADERBOARD_DIVIDER}\n${rows.join("\n")}`
      : "No activity yet.";
  return wildFieldEmbed(
    LEADERBOARD_TITLE,
    [],
    description,
    { footerText: resetFooterText(timeframe) },
  );
}

interface PostableChannel {
  id: string;
  send: (options: {
    embeds: EmbedBuilder[];
    allowedMentions: { parse: string[] };
  }) => Promise<{ id: string }>;
  messages: {
    fetch: (id: string) => Promise<{
      id: string;
      edit: (options: {
        embeds: EmbedBuilder[];
        allowedMentions: { parse: string[] };
      }) => Promise<unknown>;
      delete: () => Promise<unknown>;
    }>;
  };
}

/**
 * The channel a board can be posted in: found in the guild cache,
 * text-based, with send + messages.fetch. Anything else (missing
 * channel, voice channel, no send permission surface) is null —
 * callers log a warning and keep the config instead of crashing.
 */
function resolvePostableChannel(
  guild: Guild,
  channelId: string,
): PostableChannel | null {
  const channel = guild.channels.cache.get(channelId) as unknown;
  if (!channel || typeof channel !== "object") return null;
  const candidate = channel as {
    id?: unknown;
    send?: unknown;
    messages?: { fetch?: unknown } | null;
    isTextBased?: () => boolean;
  };
  if (typeof candidate.id !== "string") return null;
  if (typeof candidate.send !== "function") return null;
  if (
    !candidate.messages ||
    typeof candidate.messages.fetch !== "function"
  ) {
    return null;
  }
  if (
    typeof candidate.isTextBased === "function" &&
    !candidate.isTextBased()
  ) {
    return null;
  }
  return candidate as unknown as PostableChannel;
}

function logBoardWarning(message: string, error?: unknown): void {
  console.error(
    "[wild] FG leaderboard:",
    message,
    error === undefined ? "" : describeDiscordError(error),
  );
}

export interface FgBoardSetupResult {
  ok: boolean;
  /** Plain error when the board could not be posted. */
  error?: string;
  channelId: string | null;
  messageId?: string;
  /** The window the posted board shows. */
  timeframe?: LeaderboardTimeframe;
}

/**
 * Post the board in a channel and store its id and timeframe,
 * turning the 30-second refresh on. The timeframe defaults to
 * weekly — the board the user asked for. Re-running setup in
 * another channel, or with a different timeframe, moves the
 * board: the old posted message is deleted best-effort, then a
 * fresh one is posted. A failed post stores nothing — the old
 * config stays as it was.
 */
export async function setupFgBoards(
  guild: Guild,
  store: ConfigStore,
  activity: ActivityStore,
  channelId: string,
  timeframe: LeaderboardTimeframe = "weekly",
  nowMs: number = Date.now(),
): Promise<FgBoardSetupResult> {
  const settings = store.get(guild.id);
  const channel = resolvePostableChannel(guild, channelId);
  if (!channel) {
    return {
      ok: false,
      error:
        "Couldn't post the leaderboard in that channel. Check the bot can send messages there and try again.",
      channelId: null,
    };
  }

  // Move, not duplicate: delete the old posted board best-effort.
  const oldMessageId = settings.fgBoardMessageId ?? null;
  if (settings.fgBoardChannelId && oldMessageId) {
    const oldChannel = resolvePostableChannel(guild, settings.fgBoardChannelId);
    if (oldChannel) {
      await oldChannel.messages
        .fetch(oldMessageId)
        .then((message) => message.delete())
        .catch(() => undefined);
    }
  }

  const embed = buildLeaderboardEmbed(
    guild,
    activity,
    Object.keys(settings.fgRoles),
    timeframe,
    nowMs,
    settings.boardEmotes ?? [],
  );
  let postedMessage: { id: string } | null = null;
  try {
    postedMessage = await channel.send({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
    await store.set(guild.id, {
      ...settings,
      fgBoardEnabled: true,
      fgBoardChannelId: channel.id,
      fgBoardMessageId: postedMessage.id,
      fgBoardTimeframe: timeframe,
    });
    return {
      ok: true,
      channelId: channel.id,
      messageId: postedMessage.id,
      timeframe,
    };
  } catch (error) {
    logBoardWarning(
      `could not post the leaderboard in server ${guild.id}:`,
      error,
    );
    return {
      ok: false,
      error:
        "Couldn't post the leaderboard in that channel. Check the bot can send messages there and try again.",
      channelId: null,
    };
  }
}

/** Stop the 30-second refresh. The posted board is left in place. */
export async function disableFgBoards(
  store: ConfigStore,
  guildId: string,
): Promise<void> {
  const settings = store.get(guildId);
  if (!settings.fgBoardEnabled) return;
  await store.set(guildId, { ...settings, fgBoardEnabled: false });
}

/**
 * Refresh one guild's posted board: edit the stored message with
 * a fresh board in the stored timeframe (weekly when nothing is
 * stored — configs from before the timeframe existed). A message
 * deleted by hand is re-posted and the new id stored. A
 * missing/unpostable channel logs a warning and keeps the config
 * — the next refresh retries. Never throws.
 */
async function refreshOneGuild(
  guild: Guild,
  settings: GuildSettings,
  store: ConfigStore,
  activity: ActivityStore,
  nowMs: number,
): Promise<void> {
  const channelId = settings.fgBoardChannelId;
  if (!channelId) return;
  const channel = resolvePostableChannel(guild, channelId);
  if (!channel) {
    logBoardWarning(
      `channel ${channelId} is gone or not sendable in server ${guild.id} — board kept, will retry next refresh.`,
    );
    return;
  }
  const embed = buildLeaderboardEmbed(
    guild,
    activity,
    Object.keys(settings.fgRoles),
    settings.fgBoardTimeframe ?? "weekly",
    nowMs,
    settings.boardEmotes ?? [],
  );
  const storedId = settings.fgBoardMessageId ?? null;
  if (storedId) {
    try {
      const message = await channel.messages.fetch(storedId);
      await message.edit({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
      return;
    } catch (error) {
      // Only a deleted message (10008 Unknown Message) means the
      // board is gone and must be re-posted. Any other failure —
      // a transient fetch blip, an edit rejected for permissions —
      // keeps the stored id and retries on the next 30-second tick:
      // re-posting on those would orphan the old board and post a
      // duplicate every refresh.
      if (!isUnknownMessageError(error)) {
        logBoardWarning(
          `board edit failed in server ${guild.id} (stored message ${storedId} kept, will retry next refresh):`,
          error,
        );
        return;
      }
      logBoardWarning(
        `re-posting the board in server ${guild.id} (stored message ${storedId} was deleted):`,
        error,
      );
    }
  }
  try {
    const sent = await channel.send({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
    await store.set(guild.id, {
      ...settings,
      fgBoardMessageId: sent.id,
    });
  } catch (error) {
    logBoardWarning(
      `could not post the board in server ${guild.id}:`,
      error,
    );
    // Keep the old (possibly stale) id — the next refresh retries.
  }
}

/**
 * Refresh every guild whose board is enabled. Best-effort per
 * guild: one guild's failure never blocks the others. Called once
 * at startup (for overdue guilds / after a Railway restart) and
 * every 30 seconds from wild.ts. One message edit per guild per
 * 30s is far under Discord's rate limits.
 */
export async function refreshFgBoards(
  client: Client,
  store: ConfigStore,
  activity: ActivityStore,
  nowMs: number = Date.now(),
): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    let settings: GuildSettings;
    try {
      settings = store.get(guild.id);
    } catch {
      continue;
    }
    if (!settings.fgBoardEnabled || !settings.fgBoardChannelId) continue;
    try {
      await refreshOneGuild(guild, settings, store, activity, nowMs);
    } catch (error) {
      logBoardWarning(
        `refresh failed in server ${guild.id}:`,
        error,
      );
    }
  }
}
