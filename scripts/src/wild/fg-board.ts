import { Client, EmbedBuilder, Guild } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import {
  ActivityStore,
  datesForTimeframe,
  formatCountCommas,
  formatHoursOneDecimal,
  RANK_BADGES,
  timeframeResetMs,
  type LeaderboardTimeframe,
} from "./activity.js";
import { wildFieldEmbed } from "./embeds.js";
import { describeDiscordError } from "./reply.js";

/**
 * FG leaderboards, Bleed-style: top 10 FG crews by messages and by
 * voice, daily / weekly / monthly windows, posted as two embeds.
 *
 * What is copied from Bleed's activity leaderboards (see the user's
 * screenshots of Bleed in Isha):
 * - One board per type: "Daily Message Leaderboard" / "Daily Voice
 *   Leaderboard" (title changes with the timeframe), a thin divider
 *   under the title, then ranked rows, then a "Reset ..." footer line.
 * - Rows: rank badge + @role mention + " - **<count>** messages"
 *   (count bold, unit plain) or " - **<hours>** hours" (1 decimal).
 * - Top 10 rows. Three timeframes: Daily / Weekly / Monthly.
 * - Boards auto-update every 10 minutes, posted in a channel and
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
 *   look. There is no custom-rank-emote config (Bleed's emotes
 *   modal) — that piece is skipped.
 * - Bleed ranks individual members; Wild's FG leaderboards rank FG
 *   CREWS (roles) — the FG board stays crew-based.
 *
 * Rank badges are Unicode by default (🥇🥈🥉, then keycap digits).
 * Admins can set custom rank emotes per board type with
 * /fg board emotes (a modal, slash only): one emoji per line, 1st–
 * 10th place, blank line = default for that rank. A custom emoji
 * must come from a server Wild is in, otherwise it renders as
 * broken text — validation checks the format only, never the cache.
 * There is no way to set custom emotes from a `,fg` prefix command
 * (modals need an interaction); the prefix version just says so.
 *
 * The /fg me personal card is untouched by this restyle — it stays
 * the Statbot-style card.
 */

/** How often the auto-posted boards refresh (Bleed: every 10 minutes). */
export const FG_BOARD_REFRESH_INTERVAL_MS = 10 * 60 * 1_000;

export type LeaderboardType = "messages" | "voice";

/** Thin divider under the board title, like Bleed's board. */
export const LEADERBOARD_DIVIDER = "─".repeat(24);

/** "Daily Message Leaderboard", "Weekly Voice Leaderboard", ... */
export function leaderboardTitle(
  timeframe: LeaderboardTimeframe,
  type: LeaderboardType,
): string {
  const frame =
    timeframe === "daily"
      ? "Daily"
      : timeframe === "weekly"
        ? "Weekly"
        : "Monthly";
  return `${frame} ${type === "messages" ? "Message" : "Voice"} Leaderboard`;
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
 * One Bleed-style board embed: title, divider, ranked rows, and a
 * "Reset <t:unix:R>" footer counting down to the window's end
 * (Bleed's "Reset in a day"). Rows use the role mention — callers
 * send with allowedMentions { parse: [] } so it never pings anyone.
 * Empty boards say "No activity yet." instead of showing no rows.
 */
export function buildLeaderboardEmbed(
  guild: Guild,
  activity: ActivityStore,
  roleIds: string[],
  timeframe: LeaderboardTimeframe,
  type: LeaderboardType,
  nowMs: number = Date.now(),
  customEmotes: readonly string[] = [],
): EmbedBuilder {
  const dates = datesForTimeframe(nowMs, timeframe);
  const entries = activity.getTopCrewsByStat(
    guild.id,
    roleIds,
    10,
    dates,
    type === "messages" ? "messages" : "vcSeconds",
  );
  const rows = entries.map((entry, index) => {
    const badge = rankBadge(customEmotes, index);
    const role = roleMentionOrFallback(guild, entry.roleId);
    return type === "messages"
      ? `${badge} ${role} - **${formatCountCommas(entry.messages)}** messages`
      : `${badge} ${role} - **${formatHoursOneDecimal(entry.vcSeconds)}** hours`;
  });
  const description =
    rows.length > 0
      ? `${LEADERBOARD_DIVIDER}\n${rows.join("\n")}`
      : "No activity yet.";
  const resetUnix = Math.floor(timeframeResetMs(nowMs, timeframe) / 1000);
  return wildFieldEmbed(
    leaderboardTitle(timeframe, type),
    [],
    description,
    { footerText: `Reset <t:${resetUnix}:R>` },
  );
}

/** Both boards for a timeframe: message first, then voice. Pass each type's custom emotes (or none for defaults). */
export function buildLeaderboardEmbeds(
  guild: Guild,
  activity: ActivityStore,
  roleIds: string[],
  timeframe: LeaderboardTimeframe,
  nowMs: number = Date.now(),
  emotes: {
    message: readonly string[];
    voice: readonly string[];
  } = { message: [], voice: [] },
): { message: EmbedBuilder; voice: EmbedBuilder } {
  return {
    message: buildLeaderboardEmbed(
      guild,
      activity,
      roleIds,
      timeframe,
      "messages",
      nowMs,
      emotes.message,
    ),
    voice: buildLeaderboardEmbed(
      guild,
      activity,
      roleIds,
      timeframe,
      "voice",
      nowMs,
      emotes.voice,
    ),
  };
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
    "[wild] FG leaderboards:",
    message,
    error === undefined ? "" : describeDiscordError(error),
  );
}

export interface FgBoardSetupResult {
  ok: boolean;
  /** Plain error when the boards could not be posted. */
  error?: string;
  channelId: string | null;
  messageIds?: { message: string; voice: string };
}

/**
 * Post the daily boards in a channel and store their ids, turning
 * the 10-minute refresh on. Re-running setup in another channel
 * moves the boards: the old posted messages are deleted
 * best-effort, then fresh ones are posted. A failed post stores
 * nothing — the old config stays as it was.
 */
export async function setupFgBoards(
  guild: Guild,
  store: ConfigStore,
  activity: ActivityStore,
  channelId: string,
  nowMs: number = Date.now(),
): Promise<FgBoardSetupResult> {
  const settings = store.get(guild.id);
  const channel = resolvePostableChannel(guild, channelId);
  if (!channel) {
    return {
      ok: false,
      error:
        "Couldn't post the leaderboards in that channel. Check the bot can send messages there and try again.",
      channelId: null,
    };
  }

  // Move, not duplicate: delete the old posted boards best-effort.
  const old = settings.fgBoardMessageIds ?? { message: null, voice: null };
  if (settings.fgBoardChannelId) {
    const oldChannel = resolvePostableChannel(guild, settings.fgBoardChannelId);
    if (oldChannel) {
      for (const id of [old.message, old.voice]) {
        if (!id) continue;
        await oldChannel.messages
          .fetch(id)
          .then((message) => message.delete())
          .catch(() => undefined);
      }
    }
  }

  const embeds = buildLeaderboardEmbeds(
    guild,
    activity,
    Object.keys(settings.fgRoles),
    "daily",
    nowMs,
    {
      message: settings.boardEmotesMessages ?? [],
      voice: settings.boardEmotesVoice ?? [],
    },
  );
  let postedMessage: { id: string } | null = null;
  try {
    postedMessage = await channel.send({
      embeds: [embeds.message],
      allowedMentions: { parse: [] },
    });
    const postedVoice = await channel.send({
      embeds: [embeds.voice],
      allowedMentions: { parse: [] },
    });
    const messageIds = { message: postedMessage.id, voice: postedVoice.id };
    await store.set(guild.id, {
      ...settings,
      fgBoardEnabled: true,
      fgBoardChannelId: channel.id,
      fgBoardMessageIds: messageIds,
    });
    return { ok: true, channelId: channel.id, messageIds };
  } catch (error) {
    // A half-posted pair is worse than none: remove the first
    // message best-effort and store nothing.
    if (postedMessage) {
      await channel.messages
        .fetch(postedMessage.id)
        .then((message) => message.delete())
        .catch(() => undefined);
    }
    logBoardWarning(
      `could not post the leaderboards in server ${guild.id}:`,
      error,
    );
    return {
      ok: false,
      error:
        "Couldn't post the leaderboards in that channel. Check the bot can send messages there and try again.",
      channelId: null,
    };
  }
}

/** Stop the 10-minute refresh. Posted boards are left in place. */
export async function disableFgBoards(
  store: ConfigStore,
  guildId: string,
): Promise<void> {
  const settings = store.get(guildId);
  if (!settings.fgBoardEnabled) return;
  await store.set(guildId, { ...settings, fgBoardEnabled: false });
}

/**
 * Refresh one guild's posted boards: edit both stored messages with
 * fresh daily boards. A message deleted by hand is re-posted and the
 * new id stored. A missing/unpostable channel logs a warning and
 * keeps the config — the next refresh retries. Never throws.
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
      `channel ${channelId} is gone or not sendable in server ${guild.id} — boards kept, will retry next refresh.`,
    );
    return;
  }
  const embeds = buildLeaderboardEmbeds(
    guild,
    activity,
    Object.keys(settings.fgRoles),
    "daily",
    nowMs,
    {
      message: settings.boardEmotesMessages ?? [],
      voice: settings.boardEmotesVoice ?? [],
    },
  );
  const nextIds = { ...(settings.fgBoardMessageIds ?? { message: null, voice: null }) };
  let changed = false;
  for (const key of ["message", "voice"] as const) {
    const embed = embeds[key];
    const storedId = nextIds[key];
    if (storedId) {
      try {
        const message = await channel.messages.fetch(storedId);
        await message.edit({
          embeds: [embed],
          allowedMentions: { parse: [] },
        });
        continue;
      } catch (error) {
        // Deleted by hand (or the edit was rejected): fall through
        // and re-post below, storing the new id.
        logBoardWarning(
          `re-posting the ${key} board in server ${guild.id} (stored message ${storedId} could not be edited):`,
          error,
        );
      }
    }
    try {
      const sent = await channel.send({
        embeds: [embed],
        allowedMentions: { parse: [] },
      });
      nextIds[key] = sent.id;
      changed = true;
    } catch (error) {
      logBoardWarning(
        `could not post the ${key} board in server ${guild.id}:`,
        error,
      );
      // Keep the old (possibly stale) id — the next refresh retries.
    }
  }
  if (changed) {
    await store.set(guild.id, { ...settings, fgBoardMessageIds: nextIds });
  }
}

/**
 * Refresh every guild whose boards are enabled. Best-effort per
 * guild: one guild's failure never blocks the others. Called once
 * at startup (for overdue guilds / after a Railway restart) and
 * every 10 minutes from wild.ts.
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
