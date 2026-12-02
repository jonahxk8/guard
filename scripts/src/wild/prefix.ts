import {
  ChatInputCommandInteraction,
  GuildMember,
  Message,
} from "discord.js";
import { ConfigStore } from "./config-store.js";
import { fetchMemberFresh } from "./authorization.js";
import { handleGuardCommand } from "./commands.js";
import { handleFgCommand, parseFgColorTokens, splitColorTokens } from "./fg-booster.js";
import { ActivityStore } from "./activity.js";
import { handleHelpCommand } from "./help.js";
import { wildMessageEmbed } from "./embeds.js";
import {
  AUTO_DELETE_DELAY_MS,
  WILD_ERROR_REPLY,
  WILD_KEEP_REPLY,
  describeDiscordError,
} from "./reply.js";

/**
 * Prefix (",") commands. Every slash command also works with ","
 * (one per line):
 *
 *   ,guard @role
 *   ,whitelist @user / @role
 *   ,status
 *   ,logchannel #channel (or "off")
 *   ,fg ...
 *   ,main <FG role name>
 *   ,blacklist ...
 *   ,help
 *
 * The prefix names for two commands differ from their slash names on
 * purpose: Greed owns ,protect and ,setup, so Wild's prefix versions
 * are ,guard and ,logchannel instead. The slash commands /protect and
 * /setup are unchanged, and the prefix handler maps ,guard -> protect
 * and ,logchannel -> setup before calling the shared slash handlers.
 * The prefix path does NOT duplicate any guard/FG/blacklist logic. It
 * parses the message into the same arguments the slash commands take and
 * calls the same handlers (handleGuardCommand / handleFgCommand) through
 * a thin adapter that pretends to be a ChatInputCommandInteraction.
 * Slash and prefix therefore cannot drift apart.
 *
 * Greed no-clash note: Greed also uses the "," prefix, and it owns
 * ,protect (marks a member/role off-limits to Greed moderation) and
 * ,setup (auto-creates its imute/rmute/jailed roles and a mod
 * category). Wild never registers those two names — its prefix
 * versions are ,guard and ,logchannel instead (see above). Wild also
 * never uses Greed's ,boosterrole (alias ,br), ,autorole, or bare
 * ,role. Whether Greed also has ,whitelist, ,status, ,fg, or
 * ,blacklist was NOT verified — check in a test channel with both
 * bots present before relying on those four (see WILD_BOT.md).
 *
 * Ephemeral limit (Discord, not a bug): a prefix reply is always visible
 * in the channel — Discord has no invisible message replies. Mitigation:
 * the user's prefix command message is deleted after handling
 * (best-effort), and error replies auto-delete after 10 seconds
 * (best-effort). Other public replies auto-delete after 90 seconds,
 * unless they are interactive (share offers, confirmations, paged
 * help and blacklist lists). Anyone who needs invisible errors
 * should use the slash versions.
 */

export const PREFIX = ",";
export const PREFIX_COMMANDS = [
  "guard",
  "whitelist",
  "status",
  "logchannel",
  "fg",
  "main",
  "blacklist",
  "help",
] as const;

/** Prefix names that map to a differently-named slash command. */
const SLASH_COMMAND_NAME: Record<string, string> = {
  guard: "protect",
  logchannel: "setup",
  main: "fg",
};

/** Error replies auto-delete after this long (best-effort). */
export const ERROR_DELETE_DELAY_MS = 10_000;

// Discord snowflakes are 17-19 digits. A shorter number-like token
// is a word, not an id — `,fg create Crew 12345` is a role named
// "Crew 12345", not a role for member 12345 (which does not exist).
const SNOWFLAKE = /^\d{17,25}$/;

interface PrefixArgs {
  roles: Record<string, string>;
  users: Record<string, string>;
  channels: Record<string, string>;
  strings: Record<string, string>;
  subcommand: string;
  subcommandGroup: string | null;
}

interface ParsedPrefix {
  command: string;
  args: PrefixArgs;
}

function emptyArgs(): PrefixArgs {
  return {
    roles: {},
    users: {},
    channels: {},
    strings: {},
    subcommand: "",
    subcommandGroup: null,
  };
}

/** "<@123>", "<@!123>", or a raw id -> user id. "<@&...>" is a role, not a user. */
function parseUserToken(token: string | undefined): string | null {
  if (!token) return null;
  const mention = token.match(/^<@!?(\d+)>$/);
  if (mention) return mention[1];
  if (SNOWFLAKE.test(token)) return token;
  return null;
}

/** "<@&123>" or a raw id -> role id. */
function parseRoleToken(token: string | undefined): string | null {
  if (!token) return null;
  const mention = token.match(/^<@&(\d+)>$/);
  if (mention) return mention[1];
  if (SNOWFLAKE.test(token)) return token;
  return null;
}

/** "<#123>" or a raw id -> channel id. */
function parseChannelToken(token: string | undefined): string | null {
  if (!token) return null;
  const mention = token.match(/^<#(\d+)>$/);
  if (mention) return mention[1];
  if (SNOWFLAKE.test(token)) return token;
  return null;
}

/**
 * Parse a "," message into a command + args, or null when the message is
 * not a Wild prefix command. Unknown "," commands return null on purpose:
 * the bot stays silent (no error spam), and the message is left alone —
 * it may belong to Greed or another bot.
 */
export function parsePrefixMessage(
  content: string,
): ParsedPrefix | { command: string; error: string } | null {
  const text = content.trim();
  if (!text.startsWith(PREFIX)) return null;
  const tokens = text.slice(PREFIX.length).trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const [command, ...rest] = tokens;
  if (!(PREFIX_COMMANDS as readonly string[]).includes(command)) return null;

  const args = emptyArgs();
  const usage = (message: string): { command: string; error: string } => ({
    command,
    error: message,
  });

  switch (command) {
    case "guard": {
      const roleId = parseRoleToken(rest[0]);
      if (!roleId) return usage("Usage: ,guard @role");
      args.roles.role = roleId;
      return { command, args };
    }
    case "whitelist": {
      // A role mention is a role; a user mention is a user; a raw id is a
      // role when it matches a role id, otherwise a user. The caller
      // resolves raw ids against the guild; here we keep the token.
      if (!rest[0]) return usage("Usage: ,whitelist @user or @role");
      const roleId = parseRoleToken(rest[0]);
      const userId = parseUserToken(rest[0]);
      if (roleId && rest[0].startsWith("<@&")) {
        args.roles.role = roleId;
      } else if (userId) {
        args.users.user = userId;
        // Keep the raw token so the adapter can check the guild's role
        // cache for a raw id that is actually a role id.
        args.strings.__rawTarget = rest[0];
      } else {
        return usage("Usage: ,whitelist @user or @role");
      }
      return { command, args };
    }
    case "status":
      return { command, args };
    case "logchannel": {
      // No argument, or "off", turns alerts off — same as /setup.
      if (!rest[0] || rest[0].toLowerCase() === "off") return { command, args };
      const channelId = parseChannelToken(rest[0]);
      if (!channelId) return usage("Usage: ,logchannel #channel or ,logchannel off");
      args.channels.channel = channelId;
      return { command, args };
    }
    case "fg":
      return parseFgPrefix(rest, args, usage);
    case "main": {
      // ,main <FG role name> — the name may contain spaces, so the
      // whole tail is the name. The slash form is /fg main <name>.
      const name = rest.join(" ").trim();
      if (!name) return usage("Usage: ,main <FG role name>");
      args.subcommand = "main";
      args.strings.name = name;
      return { command, args };
    }
    case "help": {
      // ,help, ,help fg, ,help fg create — the topic is everything after.
      args.strings.topic = rest.join(" ").trim();
      return { command, args };
    }
    case "blacklist": {
      const action = rest[0];
      if (action === "list") {
        args.subcommand = "list";
        return { command, args };
      }
      if (action === "add" || action === "remove") {
        const userId = parseUserToken(rest[1]);
        const roleId = parseRoleToken(rest[2]);
        if (!userId || !roleId) {
          return usage(`Usage: ,blacklist ${action} @user @role`);
        }
        args.subcommand = action;
        args.users.user = userId;
        args.roles.role = roleId;
        return { command, args };
      }
      return usage("Use ,help blacklist to see blacklist commands.");
    }
    default:
      return null;
  }
}

function parseFgPrefix(
  rest: string[],
  args: PrefixArgs,
  usage: (message: string) => { command: string; error: string },
): ParsedPrefix | { command: string; error: string } {
  const [action, ...tail] = rest;
  switch (action) {
    case "base": {
      const roleId = parseRoleToken(tail[0]);
      if (!roleId) return usage("Usage: ,fg base @role");
      args.subcommand = "base";
      args.roles.role = roleId;
      return { command: "fg", args };
    }
    case "color": {
      // ,fg color <color> [second_color] — recolor your own FG role.
      // No name anymore: the whole tail is the color spec. One hex =
      // solid, two = gradient (separated by a space or a comma),
      // `random`, `holographic`/`holo`, or `dominant` (your avatar's
      // color) on its own.
      const tokens = splitColorTokens(tail.join(" "));
      if (tokens.length === 0) {
        return usage("Usage: ,fg color <color> [second_color]");
      }
      const parsed = parseFgColorTokens(tokens);
      if ("error" in parsed) {
        return usage(
          parsed.error === "too-many"
            ? "Too many colors — give one color, or two for a gradient."
            : "Usage: ,fg color <color> [second_color]",
        );
      }
      if (parsed.consumed !== tokens.length) {
        return usage("Usage: ,fg color <color> [second_color]");
      }
      args.subcommand = "color";
      // The whole spec goes in the one color string; the shared
      // handler parses it (two colors in one option is supported).
      args.strings.color = parsed.colorText;
      return { command: "fg", args };
    }
    case "add": {
      // ,fg add @role @member — both are required; the role belongs to
      // whoever is named, never to the caller by default.
      const roleId = parseRoleToken(tail[0]);
      if (!roleId) return usage("Usage: ,fg add @role @member");
      const memberId = tail[1] ? parseUserToken(tail[1]) : null;
      if (!memberId) {
        return usage("Say who the role belongs to: ,fg add @role @member");
      }
      args.subcommand = "add";
      args.roles.role = roleId;
      args.users.member = memberId;
      return { command: "fg", args };
    }
    case "create": {
      // ,fg create <name> [@member] — name may contain spaces; a
      // trailing @mention or raw user id is the member the role is
      // for. No color anymore: the role takes the member's avatar color.
      const tokens = tail;
      const last = tokens[tokens.length - 1];
      const memberId = parseUserToken(last);
      let nameTokens = tokens;
      if (memberId && last) {
        args.users.member = memberId;
        nameTokens = tokens.slice(0, -1);
      }
      const name = nameTokens.join(" ").trim();
      if (!name) return usage("Usage: ,fg create <name> [@member]");
      args.subcommand = "create";
      args.strings.name = name;
      return { command: "fg", args };
    }
    case "rename": {
      const name = tail.join(" ").trim();
      if (!name) return usage("Usage: ,fg rename <name>");
      args.subcommand = "rename";
      args.strings.name = name;
      return { command: "fg", args };
    }
    case "icon": {
      if (!tail[0]) return usage("Usage: ,fg icon <url>");
      args.subcommand = "icon";
      args.strings.url = tail[0];
      return { command: "fg", args };
    }
    case "remove":
    case "drop":
    case "members":
    case "list":
    case "cleanup":
      args.subcommand = action;
      return { command: "fg", args };
    case "top": {
      // ,fg top [daily|weekly|monthly] — one optional word, a
      // timeframe only. The messages|voice words are gone: the
      // board is one combined leaderboard now.
      const word = tail[0]?.toLowerCase();
      if (tail[1] !== undefined) {
        return usage("Use ,help fg to see FG commands.");
      }
      if (word === "daily" || word === "weekly" || word === "monthly") {
        args.strings.timeframe = word;
      } else if (word !== undefined) {
        return usage("Use ,help fg to see FG commands.");
      }
      args.subcommand = "top";
      return { command: "fg", args };
    }
    case "me": {
      // ,fg me [@user] — no argument means your own card.
      const memberId = parseUserToken(tail[0]);
      if (tail[0] !== undefined && !memberId) {
        return usage("Usage: ,fg me [@user]");
      }
      if (tail[1] !== undefined) {
        return usage("Use ,help fg to see FG commands.");
      }
      args.subcommand = "me";
      if (memberId) args.users.member = memberId;
      return { command: "fg", args };
    }
    case "share": {
      // ,fg share @member — the bot works out which FG role from the
      // caller (their own role, or the one role they can share).
      const memberId = parseUserToken(tail[0]);
      if (!memberId) {
        return usage("Usage: ,fg share @member");
      }
      if (tail[1] !== undefined) {
        return usage("Use ,help fg to see FG commands.");
      }
      args.subcommand = "share";
      args.users.member = memberId;
      return { command: "fg", args };
    }
    case "kick": {
      // ,fg kick @member — the bot works out which FG role from the
      // caller (their own role, or the one role they can share).
      const memberId = parseUserToken(tail[0]);
      if (!memberId) {
        return usage("Usage: ,fg kick @member");
      }
      if (tail[1] !== undefined) {
        return usage("Use ,help fg to see FG commands.");
      }
      args.subcommand = "kick";
      args.users.member = memberId;
      return { command: "fg", args };
    }
    case "vc": {
      const vcAction = tail[0];
      if (vcAction === "rotate" || vcAction === "off") {
        if (tail[1] !== undefined) {
          return usage("Use ,help fg to see FG commands.");
        }
        args.subcommandGroup = "vc";
        args.subcommand = vcAction;
        return { command: "fg", args };
      }
      if (vcAction === "setup") {
        // ,fg vc setup [#category] — the category is optional.
        if (tail[2] !== undefined) {
          return usage("Use ,help fg to see FG commands.");
        }
        const channelId = parseChannelToken(tail[1]);
        if (tail[1] !== undefined && !channelId) {
          return usage("Usage: ,fg vc setup [#category]");
        }
        args.subcommandGroup = "vc";
        args.subcommand = "setup";
        if (channelId) args.channels.category = channelId;
        return { command: "fg", args };
      }
      return usage("Use ,help fg to see FG commands.");
    }
    case "board": {
      const boardAction = tail[0];
      if (boardAction === "off") {
        if (tail[1] !== undefined) {
          return usage("Use ,help fg to see FG commands.");
        }
        args.subcommandGroup = "board";
        args.subcommand = "off";
        return { command: "fg", args };
      }
      if (boardAction === "setup") {
        // ,fg board setup [#channel] [daily|weekly|monthly] — both
        // optional, in that order. No timeframe keeps the stored
        // one (weekly when nothing is stored).
        if (tail[3] !== undefined) {
          return usage("Use ,help fg to see FG commands.");
        }
        const isTimeframeWord = (
          word: string | undefined,
        ): word is "daily" | "weekly" | "monthly" =>
          word === "daily" || word === "weekly" || word === "monthly";
        const channelId = parseChannelToken(tail[1]);
        let timeframe: "daily" | "weekly" | "monthly" | undefined;
        if (tail[1] !== undefined && !channelId) {
          if (!isTimeframeWord(tail[1].toLowerCase())) {
            return usage("Usage: ,fg board setup [#channel] [daily|weekly|monthly]");
          }
          timeframe = tail[1].toLowerCase() as "daily" | "weekly" | "monthly";
        }
        if (tail[2] !== undefined) {
          if (!channelId || !isTimeframeWord(tail[2].toLowerCase())) {
            return usage("Usage: ,fg board setup [#channel] [daily|weekly|monthly]");
          }
          timeframe = tail[2].toLowerCase() as "daily" | "weekly" | "monthly";
        }
        args.subcommandGroup = "board";
        args.subcommand = "setup";
        if (channelId) args.channels.channel = channelId;
        if (timeframe) args.strings.timeframe = timeframe;
        return { command: "fg", args };
      }
      if (boardAction === "emotes") {
        // Modals need an interaction, so a prefix message cannot open
        // one — the shared handler replies with the slash-only note
        // instead. Extra words are ignored: there is no prefix form.
        args.subcommandGroup = "board";
        args.subcommand = "emotes";
        return { command: "fg", args };
      }
      return usage("Use ,help fg to see FG commands.");
    }
    case "auth": {
      const authAction = tail[0];
      if (authAction === "list") {
        // Role is optional: omitted means the bot works out which FG
        // role from the caller, like ,fg share.
        if (tail[2] !== undefined) {
          return usage("Use ,help fg to see FG commands.");
        }
        const roleId = parseRoleToken(tail[1]);
        if (tail[1] !== undefined && !roleId) {
          return usage("Usage: ,fg auth list [@role]");
        }
        args.subcommandGroup = "auth";
        args.subcommand = "list";
        if (roleId) args.roles.role = roleId;
        return { command: "fg", args };
      }
      if (authAction === "add" || authAction === "remove") {
        // ,fg auth add/remove @member — the bot works out which FG
        // role from the caller; a role argument is no longer taken.
        const memberId = parseUserToken(tail[1]);
        if (!memberId) {
          return usage(`Usage: ,fg auth ${authAction} @member`);
        }
        if (tail[2] !== undefined) {
          return usage("Use ,help fg to see FG commands.");
        }
        args.subcommandGroup = "auth";
        args.subcommand = authAction;
        args.users.member = memberId;
        return { command: "fg", args };
      }
      return usage("Use ,help fg to see FG commands.");
    }
    default:
      // Bare ,fg or an unknown subcommand: point at the help page,
      // never dump every usage variant as a wall.
      return usage("Use ,help fg to see FG commands.");
  }
}

/**
 * Build a fake ChatInputCommandInteraction around a prefix message, so
 * the slash handlers run unchanged. The fake reply sends a plain message
 * to the channel (prefix replies cannot be ephemeral); error replies —
 * flagged by the handlers with WILD_ERROR_REPLY — auto-delete after 10
 * seconds, best-effort, and other public replies after 90 seconds
 * unless flagged WILD_KEEP_REPLY (interactive messages with a live
 * collector).
 *
 * The fake also implements deferReply / editReply / followUp /
 * deleteReply, so handlers that do slow work (a full member list,
 * channel creation, posting a board, sending a share offer) behave on
 * prefix exactly as on slash: the defer sends a short "Checking…"
 * message immediately and editReply replaces it with the real result,
 * so prefix users see something instantly instead of waiting in
 * silence while the work runs. A follow-up after a defer deletes the
 * interim first, so the user sees one message, not two.
 */
function buildFakeInteraction(
  message: Message,
  commandName: string,
  args: PrefixArgs,
  member: GuildMember | null,
): ChatInputCommandInteraction {
  let lastSent: Message | null = null;
  // Is lastSent the interim "Checking…" message from a defer, not
  // yet replaced by an edit? A follow-up deletes it first so the
  // user never sees the interim and the real reply side by side.
  let interimPending = false;
  // The pending auto-delete timer for lastSent, so an edit that
  // marks the reply as keepable can cancel it.
  let pendingDelete: ReturnType<typeof setTimeout> | null = null;

  const clearPendingDelete = (): void => {
    if (pendingDelete !== null) {
      clearTimeout(pendingDelete);
      pendingDelete = null;
    }
  };

  // Auto-delete delay for a sent message: errors 10 seconds, other
  // public replies 90 seconds, interactive messages never. A delete
  // that fails because the message is already gone is swallowed — it
  // must never throw.
  const scheduleDelete = (
    sent: Message,
    options: Record<string | symbol, unknown>,
  ): void => {
    const deleteMs = options[WILD_ERROR_REPLY]
      ? ERROR_DELETE_DELAY_MS
      : options[WILD_KEEP_REPLY]
        ? null
        : AUTO_DELETE_DELAY_MS;
    if (deleteMs === null) return;
    const timer = setTimeout(() => {
      sent.delete().catch(() => undefined);
    }, deleteMs);
    timer.unref?.();
    pendingDelete = timer;
  };

  const sendMessage = async (options: Record<string | symbol, unknown>) => {
    const channel = message.channel;
    if (!("send" in channel)) {
      throw new Error("Cannot send messages in this channel.");
    }
    const sent = await channel.send({
      content: options.content as string | undefined,
      embeds: options.embeds as never,
      components: options.components as never,
      allowedMentions: options.allowedMentions as never,
    });
    lastSent = sent;
    scheduleDelete(sent, options);
    return sent;
  };

  const reply = async (options: Record<string | symbol, unknown>) => {
    // The real interaction sets .replied on reply — the fake must
    // too, or any code branching on it misbehaves on prefix.
    fake.replied = true;
    return sendMessage(options);
  };

  const deferReply = async (): Promise<void> => {
    fake.deferred = true;
    // The interim is never auto-deleted: a slow operation could take
    // longer than the 90 seconds, and the edit would then throw
    // editing a deleted message. The timer starts fresh on editReply
    // instead, so the result is visible for its full lifetime.
    await sendMessage({
      embeds: [wildMessageEmbed("Checking…")],
      [WILD_KEEP_REPLY]: true,
    });
    interimPending = true;
  };

  const editReply = async (options: Record<string | symbol, unknown>) => {
    if (!lastSent) return sendMessage(options);
    // The interim is only replaced once the edit succeeds: if the
    // edit throws (a failed offer send that will be retried), the
    // interim is still the pending message and a later follow-up
    // must still delete it first.
    const edited = await lastSent.edit({
      content: options.content as string | undefined,
      embeds: options.embeds as never,
      components: options.components as never,
      allowedMentions: options.allowedMentions as never,
    });
    interimPending = false;
    // The timer starts fresh on the edited message: errors get 10
    // seconds, other public replies 90, interactive messages (a
    // live collector) never.
    clearPendingDelete();
    if (!options[WILD_KEEP_REPLY]) {
      scheduleDelete(edited, options);
    }
    return edited;
  };

  const followUp = async (options: Record<string | symbol, unknown>) => {
    // The interim "Checking…" message is replaced, not kept next to
    // the real reply: delete it first, then send the follow-up.
    if (interimPending && lastSent) {
      clearPendingDelete();
      interimPending = false;
      const interim = lastSent;
      lastSent = null;
      await interim.delete().catch(() => undefined);
    }
    return sendMessage(options);
  };

  const deleteReply = async (): Promise<void> => {
    if (!lastSent) return;
    clearPendingDelete();
    interimPending = false;
    const sent = lastSent;
    lastSent = null;
    await sent.delete().catch(() => undefined);
  };

  // A raw id in ,whitelist may be a role id, not a user id. Check the
  // guild's role cache first, like the slash path's role option would.
  const resolveWhitelistTarget = (): { user: string | null; role: string | null } => {
    const raw = args.strings.__rawTarget;
    if (raw && SNOWFLAKE.test(raw) && message.guild?.roles.cache.has(raw)) {
      return { user: null, role: raw };
    }
    return {
      user: args.users.user ?? null,
      role: args.roles.role ?? null,
    };
  };

  // The fake interaction's member drives every permission gate the
  // shared handlers run (owner/admin-role/whitelist). It is passed in
  // already fetched fresh from the API by handlePrefixMessage:
  // `message.member` is cached and can be stale — a member who lost
  // an admin role still looks like one.
  const fake = {
    commandName,
    guild: message.guild,
    guildId: message.guild?.id ?? null,
    // The channel the prefix command was sent in: /fg board setup
    // with no channel posts the boards here.
    channelId: message.channel.id,
    user: message.author,
    member,
    memberPermissions:
      member?.permissions ?? { has: () => false },
    options: {
      getRole: (name: string) => {
        if (commandName === "whitelist") {
          const roleId = resolveWhitelistTarget().role;
          return roleId ? { id: roleId } : null;
        }
        const id = args.roles[name];
        return id ? { id } : null;
      },
      getUser: (name: string) => {
        if (commandName === "whitelist") {
          const userId = resolveWhitelistTarget().user;
          return userId ? { id: userId } : null;
        }
        const id = args.users[name];
        return id ? { id } : null;
      },
      getChannel: (name: string) => {
        const id = args.channels[name];
        return id ? { id } : null;
      },
      getString: (name: string) => args.strings[name] ?? null,
      getSubcommand: () => args.subcommand,
      getSubcommandGroup: () => args.subcommandGroup,
    },
    reply,
    deferReply,
    editReply,
    followUp,
    deleteReply,
    fetchReply: async () => lastSent,
    replied: false,
    deferred: false,
  };
  return fake as unknown as ChatInputCommandInteraction;
}

async function replyPrefixError(message: Message, content: string): Promise<void> {
  const channel = message.channel;
  if (!("send" in channel)) return;
  const sent = await channel
    .send({ embeds: [wildMessageEmbed(content)], allowedMentions: { parse: [] } })
    .catch(() => null);
  if (!sent) return;
  const timer = setTimeout(() => {
    sent.delete().catch(() => undefined);
  }, ERROR_DELETE_DELAY_MS);
  timer.unref?.();
}

/**
 * Handle one message as a possible prefix command. Returns true when the
 * message was a Wild prefix command (known name, even with bad usage);
 * false when it was not one — the caller must leave such messages alone,
 * since they may belong to Bleed or another bot. Only call this for
 * non-bot messages in guilds; DMs are ignored.
 */
export async function handlePrefixMessage(
  message: Message,
  store: ConfigStore,
  activity: ActivityStore = new ActivityStore(),
): Promise<boolean> {
  if (message.author.bot || !message.guild) return false;
  const parsed = parsePrefixMessage(message.content);
  if (!parsed) return false;

  if ("error" in parsed) {
    await replyPrefixError(message, parsed.error);
    await message.delete().catch(() => undefined);
    return true;
  }

  const { command, args } = parsed;
  // ,guard and ,logchannel are prefix-only names for the /protect and
  // /setup slash commands — map them back so the shared handler routes.
  const slashCommand = SLASH_COMMAND_NAME[command] ?? command;
  // Fetch the author fresh from the API: `message.member` is cached and
  // can be stale (a member who lost an admin role still looks like one),
  // and the fake interaction's member drives every permission gate.
  // Fall back to the cached member only when the fetch fails.
  const freshMember = message.guild
    ? await fetchMemberFresh(message.guild, message.author.id)
    : null;
  const interaction = buildFakeInteraction(
    message,
    slashCommand,
    args,
    (freshMember ?? message.member ?? null) as GuildMember | null,
  );
  try {
    if (slashCommand === "fg") {
      await handleFgCommand(interaction, store, activity);
    } else if (slashCommand === "help") {
      await handleHelpCommand(interaction, store, "prefix");
    } else {
      await handleGuardCommand(interaction, store);
    }
  } catch (error) {
    // Log the real error: without this, a throw anywhere in a prefix
    // handler was swallowed silently and the only evidence was the
    // generic reply in the channel — which is how the ,fg share
    // failures stayed undiagnosed. Railway logs now name the cause.
    console.error(
      "[wild] prefix command failed:",
      describeDiscordError(error),
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    await replyPrefixError(
      message,
      "The bot couldn't complete that command. Check its permissions and try again.",
    );
  }

  // Prefix replies cannot be ephemeral, so the command itself is removed
  // (best-effort) to keep the channel tidy. Unknown "," commands are
  // never deleted — they may be Greed's.
  await message.delete().catch(() => undefined);
  return true;
}
