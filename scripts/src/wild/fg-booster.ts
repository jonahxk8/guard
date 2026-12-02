import { randomInt } from "node:crypto";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  ChannelType,
  ChatInputCommandInteraction,
  ComponentType,
  Constants,
  EmbedBuilder,
  Guild,
  GuildMember,
  InteractionCollector,
  Message,
  ModalBuilder,
  ModalSubmitInteraction,
  PermissionFlagsBits,
  Role,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import {
  ActivityStore,
  creditedFgRoleId,
  formatHoursCompact,
  formatMessageCount,
  rangeDates,
  resolveMainFgRole,
  type LeaderboardTimeframe,
} from "./activity.js";
import {
  DEFAULT_AVATAR_COLOR,
  getMemberAvatarDominantColor,
} from "./avatar-color.js";
import {
  wildEmbed,
  wildFieldEmbed,
  wildMessageEmbed,
  type WildField,
} from "./embeds.js";
import {
  canAuthFgRole,
  fetchMemberFresh,
  isBotAdmin,
  isFgSharer,
  isWhitelisted,
  listAllGuildMembers,
} from "./authorization.js";
import { memberDisplayName, roleDisplayName, roleMention } from "./names.js";
import {
  WILD_ERROR_REPLY,
  WILD_KEEP_REPLY,
  describeDiscordError,
  ignoreUnauthorized,
  isRetryableDiscordError,
  isUnknownMemberError,
} from "./reply.js";
import { isDangerousRole } from "./role-guard.js";
import {
  disableFgVcs,
  rotateFgVcs,
  setupFgVcs,
  type FgVcRotationResult,
  type FgVcSetupResult,
} from "./fg-vc.js";
import {
  buildLeaderboardEmbed,
  disableFgBoards,
  parseBoardEmotes,
  setupFgBoards,
} from "./fg-board.js";

/**
 * FG roles, Bleed booster-role style.
 *
 * Bleed's booster roles are unique, personal, cosmetic roles that a member
 * customises themselves (name, color, icon) and that sit under one base
 * role. Wild copies that model, with Wild adaptations (labelled as such
 * in the docs, NOT Bleed behaviour):
 *  - Eligibility is being whitelisted, not boosting the server.
 *  - One OWNED FG role per member (Wild rule); several may be held.
 *  - /fg share is Wild-only. Bleed documents no share command.
 *
 * Sharing, Wild-only share + auth model (the award role system was
 * removed — it confused people — and so was /fg assign, which did the
 * same thing as /fg create): the server owner, staff admins, or
 * whitelisted staff create FG roles for people with /fg create. An FG
 * role is given to the person it was made for right away; if giving it
 * fails, the just-created role is deleted again so no orphan FG role
 * is left recorded that nobody actually has. It is shared with /fg share — the bot works out which FG role from
 * the caller (their own role, or the one role they are authorised to
 * share) — and the target taps Approve to accept. When someone other than
 * the owner shares the role and the target accepts, the owner gets a
 * one-line DM about it. A holder can give a shared role back with
 * /fg drop, and the owner (or an authorised sharer) can see who holds
 * the role with /fg members. The FG role's owner can authorise other people to share their role with /fg auth add — auth
 * is permission to share only, they do not get the role itself. Only
 * the server owner, staff admins, whitelisted staff, the FG role
 * owner, and people authed for that role may share it.
 *
 * One FG role per member is GONE (Wild rule, changed): a member may
 * hold several FG roles at once — owned or shared. Ownership stays
 * singular: one OWNED FG role per user. Each member has one main FG
 * role, the crew their stats count toward: their first FG role
 * becomes their main automatically, accepting a shared role offers
 * a chooser when they already have a main, and they can switch it
 * later with /fg main (or ,main).
 *
 * FG activity leaderboards are Bleed-style, not Statbot: /fg top
 * shows one combined daily / weekly / monthly crew board ("FG
 * Leaderboard", top 10 by combined messages + voice score, each
 * row showing both numbers, rank badges, plain "Reset in a day /
 * week / month" footer), and /fg board setup posts that one board
 * in a channel where it refreshes every 30 seconds — weekly by
 * default, switchable with a timeframe on setup. Admins
 * can set custom rank emotes with /fg board emotes (one list for
 * the one board; a modal, slash only — the prefix version just
 * says to use the slash command). /fg me is a small paged
 * personal card: one page per 1d / 7d / 14d window, Prev/Next
 * buttons, no sparklines, no top channels, no Created/Joined
 * dates.
 *
 * All slash replies are ephemeral embeds (short text in the description
 * of a colorless embed), except /fg list (colorless field embeds, no
 * footer/timestamp) and the public share offer, which is Bleed-style:
 * the target is pinged in the message content, then a colorless embed
 * follows in the same message with the role and the question. Errors
 * are never public.
 */

const SHARE_TIMEOUT_MS = 5 * 60 * 1_000;
const MAX_FG_NAME_LENGTH = 90;
/** Most listed sharers one FG role may have (the owner never counts). */
const MAX_AUTH_SHARERS = 5;

/**
 * Parse a color: a hex code only — #rrggbb, rrggbb, #rgb, rgb, or
 * 0xrrggbb (strictly 3 or 6 hex digits). Color names do not exist here:
 * "blue", "red", "crimson" and every other name is invalid. Returns a
 * lowercase "#rrggbb" string, or null when the input is not a hex color.
 */
export function parseFgColor(input: string): string | null {
  let hex = input.trim().toLowerCase();
  if (hex.startsWith("0x")) hex = hex.slice(2);
  else if (hex.startsWith("#")) hex = hex.slice(1);
  if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
  if (/^[0-9a-f]{3}$/.test(hex)) {
    return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
  }
  return null;
}

/** Split color input on whitespace and commas; empty pieces dropped. */
export function splitColorTokens(input: string): string[] {
  return input
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

/** A random hex color, "#rrggbb". */
export function randomFgColor(): string {
  return `#${randomInt(0, 0x1000000).toString(16).padStart(6, "0")}`;
}

/**
 * Discord's fixed holographic preset, straight from discord.js
 * (Constants.HolographicStyle: Primary 11127295, Secondary 16759788,
 * Tertiary 16761760). The API enforces these exact values whenever a
 * tertiary color is sent, so a holographic role is always these three
 * colors — it can't be recolored.
 */
export const HOLOGRAPHIC_COLORS = {
  primary: `#${Constants.HolographicStyle.Primary.toString(16).padStart(6, "0")}`,
  secondary: `#${Constants.HolographicStyle.Secondary.toString(16).padStart(6, "0")}`,
  tertiary: `#${Constants.HolographicStyle.Tertiary.toString(16).padStart(6, "0")}`,
} as const;

export type FgColorKind = "solid" | "gradient" | "holographic" | "dominant";

export interface FgColorChoice {
  kind: FgColorKind;
  /**
   * Lowercase "#rrggbb". For holographic, the preset primary. For
   * dominant, "" until the handler resolves it from the avatar.
   */
  primary: string;
  /** Lowercase "#rrggbb", or null for solid. Holographic stores its preset secondary here. */
  secondary: string | null;
}

interface MatchedColor {
  /** Lowercase "#rrggbb", or null for holographic / dominant. */
  hex: string | null;
  holographic: boolean;
  dominant: boolean;
  /** How many tokens this color used. */
  length: number;
}

/**
 * Try to match one color at tokens[start]: `holographic`/`holo`,
 * `random`, `dominant` (the caller's avatar color, resolved later),
 * or a single hex code. Null when the token there isn't a color.
 * Hex codes are one token; color names do not exist.
 */
function matchOneColor(tokens: string[], start: number): MatchedColor | null {
  const token = tokens[start]?.toLowerCase();
  if (!token) return null;
  if (token === "holographic" || token === "holo") {
    return { hex: null, holographic: true, dominant: false, length: 1 };
  }
  if (token === "random") {
    return { hex: randomFgColor(), holographic: false, dominant: false, length: 1 };
  }
  if (token === "dominant") {
    return { hex: null, holographic: false, dominant: true, length: 1 };
  }
  const parsed = parseFgColor(token);
  if (parsed) {
    return { hex: parsed, holographic: false, dominant: false, length: 1 };
  }
  return null;
}

export type FgColorParseError = "invalid" | "too-many";

export type FgColorParseResult =
  | { choice: FgColorChoice; consumed: number; colorText: string }
  | { error: FgColorParseError };

/**
 * Parse Greed/Bleed-style colors from the front of a token list: one
 * color = solid, two = gradient, `holographic`/`holo` on its own,
 * `random` = a random hex, `dominant` = the caller's avatar color
 * (resolved by the handler, not here). Colors are hex codes only —
 * `#rrggbb`, `rrggbb`, `#rgb`, `rgb`, `0xrrggbb` — separated by spaces
 * or commas. Returns how many tokens the colors used, so the caller
 * knows where the rest starts. More than two colors is an error
 * ("too-many"), never silently ignored.
 */
export function parseFgColorTokens(tokens: string[]): FgColorParseResult {
  const first = matchOneColor(tokens, 0);
  if (!first) return { error: "invalid" };
  if (first.holographic) {
    return {
      choice: {
        kind: "holographic",
        primary: HOLOGRAPHIC_COLORS.primary,
        secondary: HOLOGRAPHIC_COLORS.secondary,
      },
      consumed: 1,
      colorText: tokens.slice(0, 1).join(" "),
    };
  }
  if (first.dominant) {
    if (matchOneColor(tokens, 1)) return { error: "too-many" };
    return {
      choice: { kind: "dominant", primary: "", secondary: null },
      consumed: 1,
      colorText: tokens.slice(0, 1).join(" "),
    };
  }
  const colors: string[] = [first.hex!];
  let pos = first.length;
  const second = matchOneColor(tokens, pos);
  if (second) {
    if (second.holographic || second.dominant) return { error: "too-many" };
    colors.push(second.hex!);
    pos += second.length;
    if (matchOneColor(tokens, pos)) return { error: "too-many" };
  }
  const choice: FgColorChoice =
    colors.length === 1
      ? { kind: "solid", primary: colors[0], secondary: null }
      : { kind: "gradient", primary: colors[0], secondary: colors[1] };
  return { choice, consumed: pos, colorText: tokens.slice(0, pos).join(" ") };
}

/**
 * Parse a whole color spec string ("#ff0000 #0000ff", "#ff0000,#0000ff",
 * "random", "holographic", "dominant"). Returns null unless the ENTIRE
 * string is one or two hex colors (or holographic / dominant on its own).
 */
export function parseFgColorSpec(input: string): FgColorChoice | null {
  const tokens = splitColorTokens(input);
  if (tokens.length === 0) return null;
  const parsed = parseFgColorTokens(tokens);
  if ("error" in parsed) return null;
  if (parsed.consumed !== tokens.length) return null;
  return parsed.choice;
}

function isValidFgName(name: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed.length >= 1 &&
    trimmed.length <= MAX_FG_NAME_LENGTH &&
    !trimmed.includes("@everyone") &&
    !trimmed.includes("@here")
  );
}

export const fgCommand = new SlashCommandBuilder()
  .setName("fg")
  .setDescription("Your own FG role — color, name, icon, and sharing")
  .addSubcommand((command) =>
    command
      .setName("base")
      .setDescription("Set the base role FG roles sit under")
      .addRoleOption((option) =>
        option.setName("role").setDescription("Base role").setRequired(true),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("color")
      .setDescription("Recolor your own FG role")
      .addStringOption((option) =>
        option.setName("color").setDescription("Hex color, random, holographic, or dominant").setRequired(true),
      )
      .addStringOption((option) =>
        option.setName("second_color").setDescription("Second hex color for a gradient"),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("create")
      .setDescription("Create an FG role for yourself or a member")
      .addStringOption((option) =>
        option
          .setName("name")
          .setDescription("Name for the FG role")
          .setMinLength(1)
          .setMaxLength(MAX_FG_NAME_LENGTH)
          .setRequired(true),
      )
      .addUserOption((option) =>
        option.setName("member").setDescription("Member the FG role is for (default: you)"),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("add")
      .setDescription("Add an existing role as an FG role")
      .addRoleOption((option) =>
        option.setName("role").setDescription("Existing role to make an FG role").setRequired(true),
      )
      .addUserOption((option) =>
        option.setName("member").setDescription("Member the FG role is for").setRequired(true),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("rename")
      .setDescription("Rename your own FG role")
      .addStringOption((option) =>
        option
          .setName("name")
          .setDescription("New name for your FG role")
          .setMinLength(1)
          .setMaxLength(MAX_FG_NAME_LENGTH)
          .setRequired(true),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("icon")
      .setDescription("Set your FG role's icon")
      .addStringOption((option) =>
        option
          .setName("url")
          .setDescription("Image link, emoji, or custom emoji")
          .setRequired(true),
      ),
  )
  .addSubcommand((command) =>
    command.setName("remove").setDescription("Delete your own FG role"),
  )
  .addSubcommand((command) =>
    command
      .setName("drop")
      .setDescription("Give back an FG role someone shared with you"),
  )
  .addSubcommand((command) =>
    command
      .setName("members")
      .setDescription("List the members of your FG role"),
  )
  .addSubcommand((command) =>
    command.setName("list").setDescription("List all FG roles"),
  )
  .addSubcommand((command) =>
    command
      .setName("cleanup")
      .setDescription("Remove FG roles whose owners left the server"),
  )
  .addSubcommand((command) =>
    command
      .setName("share")
      .setDescription("Offer your FG role to a member")
      .addUserOption((option) =>
        option.setName("member").setDescription("Member to offer the role to").setRequired(true),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("kick")
      .setDescription("Remove a member from your FG role")
      .addUserOption((option) =>
        option.setName("member").setDescription("Member to remove from the role").setRequired(true),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName("auth")
      .setDescription("Who may share an FG role")
      .addSubcommand((command) =>
        command
          .setName("add")
          .setDescription("Let a member share an FG role (they don't get the role)")
          .addUserOption((option) =>
            option.setName("member").setDescription("Member to authorise").setRequired(true),
          ),
      )
      .addSubcommand((command) =>
        command
          .setName("remove")
          .setDescription("Stop a member sharing an FG role")
          .addUserOption((option) =>
            option.setName("member").setDescription("Member to remove").setRequired(true),
          ),
      )
      .addSubcommand((command) =>
        command
          .setName("list")
          .setDescription("List who may share an FG role")
          .addRoleOption((option) =>
            option.setName("role").setDescription("FG role (default: your FG role)"),
          ),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName("vc")
      .setDescription("Voice channels for the most active FG roles")
      .addSubcommand((command) =>
        command
          .setName("setup")
          .setDescription("Enable weekly FG voice channels")
          .addChannelOption((option) =>
            option
              .setName("category")
              .setDescription("Category for the FG voice channels (default: create FG VCs)")
              .addChannelTypes(ChannelType.GuildCategory),
          ),
      )
      .addSubcommand((command) =>
        command
          .setName("rotate")
          .setDescription("Run the FG voice channel rotation now"),
      )
      .addSubcommand((command) =>
        command
          .setName("off")
          .setDescription("Stop the weekly FG voice channel rotation"),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName("board")
      .setDescription("Auto-posted FG leaderboards, Bleed-style")
      .addSubcommand((command) =>
        command
          .setName("setup")
          .setDescription("Post the FG leaderboards in a channel")
          .addChannelOption((option) =>
            option
              .setName("channel")
              .setDescription("Channel for the leaderboards (default: this channel)")
              .addChannelTypes(ChannelType.GuildText),
          )
          .addStringOption((option) =>
            option
              .setName("timeframe")
              .setDescription("Which window the posted board shows (default: weekly)")
              .addChoices(
                { name: "Daily", value: "daily" },
                { name: "Weekly", value: "weekly" },
                { name: "Monthly", value: "monthly" },
              ),
          ),
      )
      .addSubcommand((command) =>
        command
          .setName("off")
          .setDescription("Stop auto-updating the posted FG leaderboards"),
      )
      .addSubcommand((command) =>
        command
          .setName("emotes")
          .setDescription("Set custom rank emotes for the leaderboard"),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("top")
      .setDescription("Top FG crews by messages and voice, Bleed-style")
      .addStringOption((option) =>
        option
          .setName("timeframe")
          .setDescription("Which window to show (default: daily)")
          .addChoices(
            { name: "Daily", value: "daily" },
            { name: "Weekly", value: "weekly" },
            { name: "Monthly", value: "monthly" },
          ),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("me")
      .setDescription("Your activity card, or another member's")
      .addUserOption((option) =>
        option.setName("member").setDescription("Member to show (default: you)"),
      ),
  )
  .addSubcommand((command) =>
    command
      .setName("main")
      .setDescription("Switch your main FG role (the crew your stats count toward)")
      .addStringOption((option) =>
        option
          .setName("name")
          .setDescription("Name of the FG role to main")
          .setMinLength(1)
          .setMaxLength(MAX_FG_NAME_LENGTH)
          .setRequired(true),
      ),
  );

async function replyText(
  interaction: ChatInputCommandInteraction,
  content: string,
  isError = true,
): Promise<void> {
  // Small replies are embeds, not plain text: the short message goes in
  // the description of a colorless embed with no title (see embeds.ts).
  // Most replies from the FG commands are errors, so the default is
  // error. Success replies pass false explicitly (see saveSettings and
  // the color/rename/icon confirmations). The flag is a symbol-keyed
  // property: discord.js builds the reply payload from named fields
  // only, so it never reaches Discord. The prefix adapter reads it to
  // auto-delete visible error replies.
  //
  // Deferred-aware: handlers that defer first (create, color
  // dominant) reply by EDITING the deferred reply, since Discord
  // refuses a second reply after a defer. Every deferred handler
  // replies exactly once per path, so editReply is the right call.
  const options = {
    embeds: [wildMessageEmbed(content)],
    ephemeral: true,
    [WILD_ERROR_REPLY]: isError,
  } as Parameters<ChatInputCommandInteraction["reply"]>[0];
  if (interaction.deferred) {
    await interaction.editReply(
      options as Parameters<ChatInputCommandInteraction["editReply"]>[0],
    );
  } else {
    await interaction.reply(options);
  }
}

function hasManageServer(interaction: ChatInputCommandInteraction): boolean {
  // Discord sends the member's *effective* permissions in the slash
  // interaction payload, and ADMINISTRATOR expands to ALL permissions
  // there — so `has(ManageGuild, false)` is TRUE for any Administrator
  // on the slash path, even though checkAdmin=false. (The checkAdmin
  // defence only works against GuildMember.permissions, which holds
  // literal role bits — the payload does not.) A raw Administrator
  // must never pass through the Manage Server bit, so exclude them
  // explicitly. The same conjunction works on the prefix path, where
  // the fake interaction carries the member's literal role bits
  // (Administrator is just the 0x8 bit there, so ManageGuild is false
  // already). Literal Manage Server without Administrator is still a
  // staff signal.
  try {
    const permissions = interaction.memberPermissions;
    if (!permissions) return false;
    return Boolean(
      permissions.has(PermissionFlagsBits.ManageGuild, false) &&
        !permissions.has(PermissionFlagsBits.Administrator, false),
    );
  } catch {
    return false;
  }
}

/**
 * Gate for /fg base and /fg cleanup: the server owner, a holder of
 * the staff admin role, or a member with literal Manage Server.
 * The Discord Administrator permission alone grants nothing (see
 * hasManageServer). Fetch the member fresh: a cached member could still
 * show a staff admin role that was already removed. (Whitelisted
 * members are NOT admitted here. Note the help/handler mismatch, left
 * as is on purpose: help shows fg base and fg cleanup to owner/admin
 * only, but this handler also admits literal Manage Server holders,
 * so they can run commands help does not list them — that is a known
 * open question, not a bug to fix here.)
 *
 * An authorisation failure is SILENTLY IGNORED — no reply at all, not
 * even an ephemeral error (see ignoreUnauthorized). The gate is still
 * enforced server-side: ignoring is reply-only and nothing happens.
 */
async function requireManageServer(
  interaction: ChatInputCommandInteraction,
): Promise<boolean> {
  const guild = interaction.guild!;
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (member && isBotAdmin(member, guild.ownerId)) return true;
  if (hasManageServer(interaction)) return true;
  await ignoreUnauthorized(interaction);
  return false;
}

async function saveSettings(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  settings: GuildSettings,
  successMessage: string,
): Promise<void> {
  // A handler that deferred first (cleanup) must answer by editing
  // the deferred reply, not by replying again — replying again would
  // throw "already acknowledged". Handlers that never deferred reply
  // as before. Errors after a defer go out as follow-ups.
  const savedReply = async (content: string, isError: boolean): Promise<void> => {
    if (interaction.deferred) {
      if (isError) {
        await interaction.followUp({
          embeds: [wildMessageEmbed(content)],
          ephemeral: true,
          [WILD_ERROR_REPLY]: true,
        } as Parameters<ChatInputCommandInteraction["followUp"]>[0]);
      } else {
        await interaction.editReply({
          embeds: [wildMessageEmbed(content)],
        });
      }
    } else {
      await replyText(interaction, content, isError);
    }
  };
  // Save and reply are separate steps: if the save succeeds but the
  // success reply throws, the settings are still saved — reporting
  // "Couldn't save that" would be a lie. A failed success reply is
  // just a lost confirmation.
  let saved = true;
  try {
    await store.set(interaction.guildId!, settings);
  } catch {
    saved = false;
  }
  if (!saved) {
    await savedReply(
      "Couldn't save that. Check the bot's settings storage and try again.",
      true,
    ).catch(() => undefined);
    return;
  }
  await savedReply(successMessage, false).catch(() => undefined);
}

/** The caller's own FG role, if they have one that still exists. */
function findOwnFgRole(
  guild: Guild,
  settings: GuildSettings,
  userId: string,
): { roleId: string; role: Role } | null {
  for (const [roleId, ownerId] of Object.entries(settings.fgRoleOwners)) {
    if (ownerId !== userId) continue;
    const role = guild.roles.cache.get(roleId);
    if (role) return { roleId, role };
  }
  return null;
}

/**
 * Does this member hold ANY FG role (owned or shared)? Holding
 * several is allowed now — this only tells a first FG role from a
 * later one (a first role auto-mains, a later one offers a chooser).
 */
function memberHoldsAnyFgRole(
  member: { roles: { cache: { has: (roleId: string) => boolean } } },
  settings: GuildSettings,
): boolean {
  return Object.keys(settings.fgRoles).some((roleId) =>
    member.roles.cache.has(roleId),
  );
}

/** Roles (other than `exceptRoleId`) the user is listed to share. */
function otherAuthRoles(
  settings: GuildSettings,
  userId: string,
  exceptRoleId: string,
): string[] {
  const roles: string[] = [];
  for (const [roleId, sharerIds] of Object.entries(settings.fgRoleSharers ?? {})) {
    if (roleId === exceptRoleId) continue;
    if (sharerIds.includes(userId)) roles.push(roleId);
  }
  return roles;
}

/** Truncate a button label to Discord's 80-character limit. */
function truncateButtonLabel(label: string): string {
  return label.length > 80 ? `${label.slice(0, 77)}...` : label;
}

/**
 * Repair one member's stored main after a role loss: resolve the
 * credited role from what they still hold (see resolveMainFgRole)
 * and store it — or clear it when they hold nothing. Best-effort:
 * a failed save is logged, and the live resolution heals itself at
 * the next credit anyway.
 */
async function repairMemberMain(
  store: ConfigStore,
  guild: Guild,
  userId: string,
): Promise<void> {
  const member = await guild.members.fetch(userId).catch(() => null);
  if (!member) return;
  const settings = store.get(guild.id);
  const stored = settings.fgMains?.[userId] ?? null;
  const resolved = resolveMainFgRole(member, settings);
  if (resolved.main === stored) return;
  const next = store.get(guild.id);
  if (resolved.main === null) delete next.fgMains[userId];
  else next.fgMains[userId] = resolved.main;
  await store.set(guild.id, next).catch((error) => {
    console.error("[wild] fg main repair failed:", describeDiscordError(error));
  });
}

/**
 * Repair the mains of every member whose stored main is one of the
 * removed roles (their main role was deleted). Members are fetched
 * once; only affected mains are rewritten, in a single save. A
 * member who cannot be fetched keeps their stale main — the live
 * resolution heals it at their next credit.
 */
async function repairMainsForRemovedRoles(
  store: ConfigStore,
  guild: Guild,
  removedRoleIds: readonly string[],
): Promise<void> {
  if (removedRoleIds.length === 0) return;
  const settings = store.get(guild.id);
  const affected = Object.entries(settings.fgMains ?? {}).filter(([, roleId]) =>
    removedRoleIds.includes(roleId),
  );
  if (affected.length === 0) return;
  const members = await listAllGuildMembers(guild);
  if (!members) return;
  const next = store.get(guild.id);
  for (const [userId] of affected) {
    const member = members.get(userId);
    if (!member) continue;
    const resolved = resolveMainFgRole(member, next);
    if (resolved.main === null) delete next.fgMains[userId];
    else next.fgMains[userId] = resolved.main;
  }
  await store.set(guild.id, next).catch((error) => {
    console.error("[wild] fg main repair failed:", describeDiscordError(error));
  });
}

async function handleBaseCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  if (!(await requireManageServer(interaction))) return;
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const selectedRole = interaction.options.getRole("role", true);
  const role = guild.roles.cache.get(selectedRole.id);
  if (!role) {
    await replyText(interaction, "That role is no longer available in this server.");
    return;
  }
  if (role.id === guild.id || role.managed) {
    await replyText(interaction, "That role can't be the FG base role.");
    return;
  }

  const botMember =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  const warning =
    botMember && botMember.roles.highest.comparePositionTo(role) <= 0
      ? " Warning: move the bot's role above the base role, or FG roles may not sit under it."
      : "";
  await saveSettings(
    interaction,
    store,
    { ...settings, fgBaseRoleId: role.id },
    `${roleDisplayName(role)} is now the FG base role. FG roles sit just under it.${warning}`,
  );
}

/**
 * Shared FG-role creation, used only by /fg create (for yourself or a
 * named member). The caller must already have passed the
 * owner-or-whitelisted gate. A base role must be set. The role's color
 * is the dominant color of the assignee's profile picture (Bleed-style);
 * when the avatar can't be read, the role is made in the default color
 * instead and the reply says so — creation never fails over the color.
 */
async function createFgRole(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  targetId: string,
  nameInput: string,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const forSelf = targetId === interaction.user.id;
  const target = await guild.members.fetch(targetId).catch(() => null);
  if (!target) {
    await replyText(interaction, "That person must be a member of this server first.");
    return;
  }
  // Ownership stays singular: one OWNED FG role per user. Merely
  // holding a shared role is fine — they may hold several.
  const alreadyOwns = Object.values(settings.fgRoleOwners).some(
    (ownerId) => ownerId === targetId,
  );
  if (alreadyOwns) {
    await replyText(
      interaction,
      forSelf
        ? "You already own an FG role — use /fg rename or /fg remove first."
        : "They already own an FG role — use /fg remove first.",
    );
    return;
  }
  // A first FG role auto-mains: this role becomes their main when
  // they held no FG role before. A member who already holds roles
  // keeps their current main (the chooser on share accept, or /fg
  // main, changes it).
  const hadFgRoleBefore = memberHoldsAnyFgRole(target, settings);

  const name = nameInput.trim();
  if (!isValidFgName(name)) {
    await replyText(interaction, "Pick a name between 1 and 90 characters.");
    return;
  }

  const botMember =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    await replyText(interaction, "The bot needs Manage Roles to create FG roles.");
    return;
  }

  if (!settings.fgBaseRoleId) {
    await replyText(interaction, "Set an FG base role first with /fg base @role.");
    return;
  }
  const baseRole = settings.fgBaseRoleId
    ? guild.roles.cache.get(settings.fgBaseRoleId)
    : undefined;
  if (
    baseRole &&
    botMember.roles.highest.comparePositionTo(baseRole) <= 0
  ) {
    await replyText(
      interaction,
      "Move the bot's role above the FG base role first.",
    );
    return;
  }

  // The role takes the color of the assignee's profile picture. When
  // the avatar can't be read, use the default color and say so. The
  // avatar fetch hits the CDN with no timeout, and the role create
  // that follows is another REST round-trip — defer first, so a slow
  // avatar doesn't blow Discord's 3-second slash window. The prefix
  // adapter answers the defer immediately with a "Checking…" message
  // and edits it with the result.
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply({ ephemeral: true });
  }
  const avatarColor = await getMemberAvatarDominantColor(target);
  const primary = avatarColor ?? DEFAULT_AVATAR_COLOR;
  const colorNote = avatarColor
    ? " Its color matches their profile picture."
    : ` The bot couldn't read their profile picture, so it used ${DEFAULT_AVATAR_COLOR} instead.`;

  const createOptions = {
    name,
    colors: { primaryColor: primary as `#${string}` },
    permissions: [],
    hoist: false,
    mentionable: false,
    position: baseRole ? Math.max(0, baseRole.position - 1) : undefined,
    reason: `FG role created by ${interaction.user.id} for ${targetId}`,
  };
  let role: Role;
  try {
    role = await guild.roles.create(createOptions);
  } catch {
    await replyText(
      interaction,
      "The bot couldn't create that FG role. Check its permissions and role order and try again.",
    );
    return;
  }

  // Give the new role to the person it was made for, right away.
  // If that fails (e.g. the bot's role sits below the new role, or it
  // lost Manage Roles), delete the just-created role instead of
  // leaving an orphan FG role recorded that nobody actually has.
  try {
    await target.roles.add(
      role,
      `FG role created by ${interaction.user.id} for ${targetId}`,
    );
  } catch {
    await role
      .delete("FG role could not be given to its owner")
      .catch(() => undefined);
    await replyText(
      interaction,
      `The bot couldn't give the FG role to ${memberDisplayName(target)} — check the bot's role is above the FG base role and that it has Manage Roles.`,
    );
    return;
  }

  const nextSettings = store.get(guild.id);
  nextSettings.fgRoles[role.id] = {
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  };
  nextSettings.fgRoleOwners[role.id] = targetId;
  if (!hadFgRoleBefore) nextSettings.fgMains[targetId] = role.id;
  if (!nextSettings.protectedRoleIds.includes(role.id)) {
    nextSettings.protectedRoleIds.push(role.id);
  }
  try {
    await store.set(guild.id, nextSettings);
  } catch {
    await role.delete("FG role configuration could not be saved").catch(() => undefined);
    await replyText(
      interaction,
      "The bot couldn't save that FG role. Try again.",
    );
    return;
  }

  await replyText(
    interaction,
    forSelf
      ? `${roleDisplayName(role)} is your FG role now.${colorNote} It's protected, so only whitelisted people can give it to anyone else.`
      : `Created FG role ${roleDisplayName(role)} for ${memberDisplayName(target)}.${colorNote} It's protected, so only whitelisted people can give it to anyone else.`,
    false,
  );
}

/**
 * Resolve a recolor spec from /fg color's options: one hex = solid,
 * two = gradient, `holographic`/`holo` on its own, `random` = a random
 * hex, `dominant` = the caller's avatar color (resolved by the caller).
 * Returns an error message when the spec is invalid.
 */
function resolveRecolorChoice(
  colorInput: string,
  secondColorInput: string | null,
): { choice: FgColorChoice } | { error: string } {
  const spec = parseFgColorSpec(colorInput);
  if (!spec) {
    return {
      error:
        "That isn't a hex color. Use a hex color like #ff0000, random, holographic, or dominant.",
    };
  }
  if (spec.kind === "dominant") {
    if (secondColorInput) {
      return { error: "Dominant can't be used with a second color." };
    }
    return { choice: spec };
  }
  if (secondColorInput) {
    if (spec.kind !== "solid") {
      return { error: "Too many colors — give one color, or two for a gradient." };
    }
    const second = parseFgColorSpec(secondColorInput);
    if (!second || second.kind !== "solid") {
      return {
        error:
          second?.kind === "holographic"
            ? "Holographic can't be a second color — use it on its own."
            : second?.kind === "dominant"
              ? "Dominant can't be a second color — use it on its own."
              : "That second color isn't a hex color.",
      };
    }
    return {
      choice: { kind: "gradient", primary: spec.primary, secondary: second.primary },
    };
  }
  return { choice: spec };
}

type RoleColorSet = {
  primaryColor: `#${string}`;
  secondaryColor?: `#${string}`;
  tertiaryColor?: `#${string}`;
};

/** The Discord color set for a choice (gradient / holographic / solid). */
function roleColorsForChoice(choice: FgColorChoice): RoleColorSet {
  return choice.kind === "holographic"
    ? {
        primaryColor: HOLOGRAPHIC_COLORS.primary,
        secondaryColor: HOLOGRAPHIC_COLORS.secondary,
        tertiaryColor: HOLOGRAPHIC_COLORS.tertiary,
      }
    : choice.kind === "gradient"
      ? {
          primaryColor: choice.primary as `#${string}`,
          secondaryColor: choice.secondary! as `#${string}`,
        }
      : { primaryColor: choice.primary as `#${string}` };
}

/** Short description of a choice for the reply, e.g. "now #ff0000". */
function describeRecolor(choice: FgColorChoice): string {
  if (choice.kind === "holographic") return "now holographic";
  if (choice.kind === "gradient") {
    return `now a gradient from ${choice.primary} to ${choice.secondary}`;
  }
  return `now ${choice.primary}`;
}

/** Owner-or-whitelisted gate for FG creation. Returns the caller or null. */
async function requireFgCreator(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<GuildMember | null> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (!member) {
    await replyText(interaction, "You need to be a member of this server first.");
    return null;
  }
  // Wild rule: eligibility is being whitelisted (or the server owner
  // or a staff admin), not boosting. Bleed gates this on boosting
  // instead. An authorisation failure is silently ignored — no reply
  // at all, not even an ephemeral error (see ignoreUnauthorized). The
  // gate is still enforced server-side: ignoring is reply-only and
  // nothing happens.
  if (!isBotAdmin(member, guild.ownerId) && !isWhitelisted(member, settings)) {
    await ignoreUnauthorized(interaction);
    return null;
  }
  return member;
}

/**
 * /fg color — recolor your own FG role. It never creates a role: if
 * you don't have one yet, it tells you to make one with /fg create.
 * Any FG owner may recolor their own role (whitelisted or not — like
 * Bleed, the owner customises their own role).
 */
async function handleColorCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const own = findOwnFgRole(guild, settings, interaction.user.id);
  if (!own) {
    await replyText(
      interaction,
      "You don't have an FG role yet — make one with /fg create first.",
    );
    return;
  }
  const resolved = resolveRecolorChoice(
    interaction.options.getString("color", true),
    interaction.options.getString("second_color"),
  );
  if ("error" in resolved) {
    await replyText(interaction, resolved.error);
    return;
  }
  let choice = resolved.choice;
  let avatarNote = "";
  if (choice.kind === "dominant") {
    // The role takes the color of your profile picture. The avatar
    // fetch hits the CDN with no timeout — defer first, so a slow
    // fetch doesn't blow Discord's 3-second slash window.
    if (typeof interaction.deferReply === "function") {
      await interaction.deferReply({ ephemeral: true });
    }
    const member = await guild.members
      .fetch(interaction.user.id)
      .catch(() => null);
    const avatarColor = member
      ? await getMemberAvatarDominantColor(member)
      : null;
    choice = {
      kind: "solid",
      primary: avatarColor ?? DEFAULT_AVATAR_COLOR,
      secondary: null,
    };
    avatarNote = avatarColor
      ? " It matches your profile picture."
      : ` The bot couldn't read your profile picture, so it used ${DEFAULT_AVATAR_COLOR} instead.`;
  }

  // Gradients and holographic are Discord's Enhanced Role Styles. If
  // the server hasn't unlocked the perk (3 server boosts on it),
  // Discord rejects the style — like Greed, fall back to a solid role
  // in the first color and say why, instead of failing.
  let styleNote = "";
  try {
    await own.role.setColors(
      roleColorsForChoice(choice),
      `FG role recolored by ${interaction.user.id}`,
    );
  } catch {
    if (choice.kind === "solid") {
      await replyText(
        interaction,
        "The bot couldn't recolor that role. Check its permissions and try again.",
      );
      return;
    }
    try {
      await own.role.setColors(
        { primaryColor: choice.primary as `#${string}` },
        `FG role recolored by ${interaction.user.id}`,
      );
    } catch {
      await replyText(
        interaction,
        "The bot couldn't recolor that role. Check its permissions and try again.",
      );
      return;
    }
    styleNote =
      choice.kind === "holographic"
        ? ` Holographic needs the Enhanced Role Styles perk (3 server boosts on it), so your role is solid ${choice.primary} for now.`
        : ` Gradients need the Enhanced Role Styles perk (3 server boosts on it), so your role is solid ${choice.primary} for now.`;
  }
  await replyText(
    interaction,
    `Your FG role is ${describeRecolor(choice)}.${avatarNote}${styleNote}`,
    false,
  );
}

async function handleCreateCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  if (!(await requireFgCreator(interaction, store))) return;
  const target = interaction.options.getUser("member");
  await createFgRole(
    interaction,
    store,
    target?.id ?? interaction.user.id,
    interaction.options.getString("name", true),
  );
}

/**
 * /fg add — register an EXISTING role as an FG role, for yourself or a
 * named member. No base role is needed: the role keeps its position,
 * the base only places newly created roles. The role is given to the
 * owner first, and only registered once the add has succeeded — if the
 * add fails, nothing is registered.
 */
async function handleAddCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  if (!(await requireFgCreator(interaction, store))) return;
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const selectedRole = interaction.options.getRole("role", true);
  const role = guild.roles.cache.get(selectedRole.id);
  if (!role) {
    await replyText(interaction, "That role is no longer available in this server.");
    return;
  }
  if (settings.fgRoles[role.id]) {
    await replyText(interaction, `${roleDisplayName(role)} is already an FG role.`);
    return;
  }
  if (role.id === guild.id || role.managed) {
    await replyText(interaction, "That role can't be an FG role.");
    return;
  }
  // An Administrator role must never become an FG role: whoever holds
  // it holds the whole server, and /fg share would hand that out.
  // Same refusal as /protect.
  if (isDangerousRole(role)) {
    await replyText(
      interaction,
      "That role has Administrator, so it can't be an FG role.",
    );
    return;
  }
  if (role.id === settings.fgBaseRoleId) {
    await replyText(interaction, "The FG base role can't be an FG role itself.");
    return;
  }
  // The member is required: the role belongs to whoever is named,
  // never to the caller by default. Holding other FG roles is fine
  // now — a member may hold several; ownership stays singular, and
  // the target's main is unchanged by an add (a first role auto-mains).
  const targetUser = interaction.options.getUser("member", true);
  const targetId = targetUser.id;
  const forSelf = targetId === interaction.user.id;
  const target = await guild.members.fetch(targetId).catch(() => null);
  if (!target) {
    await replyText(interaction, "That person must be a member of this server first.");
    return;
  }
  // Ownership stays singular: one OWNED FG role per user. Merely
  // holding a shared role is fine.
  if (Object.values(settings.fgRoleOwners).some((ownerId) => ownerId === targetId)) {
    await replyText(
      interaction,
      forSelf
        ? "You already own an FG role — use /fg rename or /fg remove first."
        : "They already own an FG role — use /fg remove first.",
    );
    return;
  }
  const hadFgRoleBefore = memberHoldsAnyFgRole(target, settings);
  const botMember =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    await replyText(interaction, "The bot needs Manage Roles to give FG roles.");
    return;
  }
  if (botMember.roles.highest.comparePositionTo(role) <= 0) {
    await replyText(
      interaction,
      "The bot's role must be above that role to give it out.",
    );
    return;
  }
  // Give the role to the owner first; only register it once the add
  // has succeeded. If they already hold it, just register it.
  const alreadyHas = target.roles.cache.has(role.id);
  if (!alreadyHas) {
    try {
      await target.roles.add(
        role,
        `FG role added by ${interaction.user.id} for ${targetId}`,
      );
    } catch {
      await replyText(
        interaction,
        `The bot couldn't give ${roleDisplayName(role)} to ${memberDisplayName(target)} — check the bot's role is above it and that it has Manage Roles.`,
      );
      return;
    }
  }
  const nextSettings = store.get(guild.id);
  nextSettings.fgRoles[role.id] = {
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  };
  nextSettings.fgRoleOwners[role.id] = targetId;
  if (!hadFgRoleBefore) nextSettings.fgMains[targetId] = role.id;
  if (!nextSettings.protectedRoleIds.includes(role.id)) {
    nextSettings.protectedRoleIds.push(role.id);
  }
  try {
    await store.set(guild.id, nextSettings);
  } catch {
    // Registration failed: take the role back so nobody holds an FG
    // role the bot doesn't know about. If they already held it before,
    // leave it alone — it was theirs already.
    if (!alreadyHas) {
      await target.roles
        .remove(role, "FG role registration could not be saved")
        .catch(() => undefined);
    }
    await replyText(
      interaction,
      "The bot couldn't save that FG role. Try again.",
    );
    return;
  }
  await replyText(
    interaction,
    forSelf
      ? `${roleDisplayName(role)} is your FG role now. It's protected, so only whitelisted people can give it to anyone else.`
      : `${roleDisplayName(role)} is now ${memberDisplayName(target)}'s FG role. It's protected, so only whitelisted people can give it to anyone else.`,
    false,
  );
}

async function handleRenameCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const own = findOwnFgRole(guild, settings, interaction.user.id);
  if (!own) {
    await replyText(
      interaction,
      "You don't have an FG role yet — make one with /fg create first.",
    );
    return;
  }
  const name = interaction.options.getString("name", true).trim();
  if (!isValidFgName(name)) {
    await replyText(interaction, "Pick a name between 1 and 90 characters.");
    return;
  }
  try {
    await own.role.setName(name, `FG role renamed by ${interaction.user.id}`);
  } catch {
    await replyText(
      interaction,
      "The bot couldn't rename that role. Check its permissions and try again.",
    );
    return;
  }
  await replyText(interaction, `Your FG role is now called ${roleDisplayName(own.role)}.`, false);
}

async function handleIconCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const own = findOwnFgRole(guild, settings, interaction.user.id);
  if (!own) {
    await replyText(
      interaction,
      "You don't have an FG role yet — make one with /fg create first.",
    );
    return;
  }
  const input = interaction.options.getString("url", true).trim();
  const customEmoji = input.match(/^<a?:\w+:(\d+)>$/);
  try {
    if (customEmoji) {
      const extension = input.startsWith("<a:") ? "gif" : "png";
      await own.role.setIcon(
        `https://cdn.discordapp.com/emojis/${customEmoji[1]}.${extension}`,
        `FG role icon set by ${interaction.user.id}`,
      );
    } else if (/^https?:\/\//.test(input)) {
      await own.role.setIcon(input, `FG role icon set by ${interaction.user.id}`);
    } else {
      // A Unicode emoji: Discord stores it as the role's emoji, not an image.
      await own.role.setUnicodeEmoji(
        input,
        `FG role icon set by ${interaction.user.id}`,
      );
    }
  } catch {
    await replyText(
      interaction,
      "That icon didn't work. Use an image link, an emoji, or a custom emoji.",
    );
    return;
  }
  // Role icons only show on Boost Level 2+ servers.
  const tierNote =
    (guild.premiumTier ?? 0) < 2
      ? " Note: role icons only show on Boost Level 2+ servers, so yours may not show yet."
      : "";
  await replyText(interaction, `Your FG role icon is set.${tierNote}`, false);
}

async function handleRemoveCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const own = findOwnFgRole(guild, settings, interaction.user.id);
  const ownedRoleId = Object.entries(settings.fgRoleOwners).find(
    ([, ownerId]) => ownerId === interaction.user.id,
  )?.[0];
  if (!own && !ownedRoleId) {
    await replyText(interaction, "You don't have an FG role to remove.");
    return;
  }
  const roleId = own?.roleId ?? ownedRoleId!;
  const role = own?.role ?? guild.roles.cache.get(roleId);
  const roleName = role ? roleDisplayName(role) : "your FG role";

  // Ask first, delete after — Yes/No confirmation with its own buttons.
  // Slash: ephemeral. Prefix: public (the fake interaction ignores the
  // ephemeral flag and sends to the channel).
  await interaction.reply({
    embeds: [
      wildEmbed("Remove FG role", `Delete ${roleName} for good? Tap Yes to delete it.`),
    ],
    components: [buildDecisionButtons("fg-remove")],
    ephemeral: true,
    allowedMentions: { parse: [] },
    // Confirmation with a live collector: never auto-delete.
    [WILD_KEEP_REPLY]: true,
  } as Parameters<ChatInputCommandInteraction["reply"]>[0]);
  // Best-effort only: if the reply can't be fetched, there is no
  // message to attach the collector to. The confirmation stays up
  // but its buttons won't work — far better than the catch-all
  // sending a spurious "couldn't complete that" next to a live
  // confirmation.
  let confirm: Message | null = null;
  try {
    confirm = await interaction.fetchReply();
  } catch {
    confirm = null;
  }
  if (!confirm) return;
  const collector = confirm.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: SHARE_TIMEOUT_MS,
  });

  let finishing = false;
  collector.on("collect", async (button) => {
    if (button.customId !== "fg-remove:yes" && button.customId !== "fg-remove:no") {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    if (button.user.id !== interaction.user.id) {
      await button
        .reply({
          embeds: [wildMessageEmbed("This confirmation isn't for you.")],
          ephemeral: true,
        })
        .catch(() => undefined);
      return;
    }
    if (finishing) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    finishing = true;
    try {
      if (button.customId === "fg-remove:no") {
        await button.update({
          embeds: [wildMessageEmbed("Your FG role was kept.")],
          components: [],
          allowedMentions: { parse: [] },
        });
      } else {
        // Re-check at click time: the role may already be gone, or no
        // longer theirs (removed by staff, or cleanup ran).
        const fresh = store.get(guild.id);
        const stillOwns =
          fresh.fgRoleOwners[roleId] === interaction.user.id &&
          Boolean(fresh.fgRoles[roleId]);
        const liveRole = guild.roles.cache.get(roleId);
        if (!stillOwns) {
          await button.update({
            embeds: [wildMessageEmbed("That FG role is already gone.")],
            components: [],
            allowedMentions: { parse: [] },
          });
        } else {
          // Delete the Discord role first; only unregister it once the
          // delete has succeeded. If the delete fails (role order,
          // permissions), say so and KEEP the registration — claiming
          // "gone" while the role still exists would strand it.
          let deleteFailed = false;
          if (liveRole) {
            deleteFailed = await liveRole
              .delete(`FG role removed by ${interaction.user.id}`)
              .then(() => false)
              .catch(() => true);
          }
          if (deleteFailed) {
            await button.update({
              embeds: [
                wildMessageEmbed(
                  "The bot couldn't delete that role. Check its role order and permissions, then try again.",
                ),
              ],
              components: [],
              allowedMentions: { parse: [] },
            });
          } else {
            const nextSettings = store.get(guild.id);
            delete nextSettings.fgRoles[roleId];
            delete nextSettings.fgRoleOwners[roleId];
            delete nextSettings.fgRoleSharers[roleId];
            // fgMains is keyed by user, not role: mains pointing at
            // this role are repaired below, not deleted here.
            const mainsToRepair = Object.entries(nextSettings.fgMains ?? {})
              .filter(([, mainRoleId]) => mainRoleId === roleId)
              .map(([userId]) => userId);
            nextSettings.protectedRoleIds = nextSettings.protectedRoleIds.filter(
              (id) => id !== roleId,
            );
            try {
              await store.set(guild.id, nextSettings);
            } catch {
              await button.update({
                embeds: [
                  wildMessageEmbed("The bot couldn't save that change. Try again."),
                ],
                components: [],
                allowedMentions: { parse: [] },
              });
              collector.stop("answered");
              return;
            }
            if (mainsToRepair.length > 0) {
              await repairMainsForRemovedRoles(store, guild, [roleId]);
            }
            await button.update({
              embeds: [wildMessageEmbed("Your FG role is gone.")],
              components: [],
              allowedMentions: { parse: [] },
            });
          }
        }
      }
    } catch {
      if (!button.replied && !button.deferred) {
        await button
          .reply({
            embeds: [
              wildMessageEmbed("The bot couldn't finish removing that FG role."),
            ],
            ephemeral: true,
          })
          .catch(() => undefined);
      }
    }
    collector.stop("answered");
  });

  collector.on("end", async (_collected, reason) => {
    if (reason !== "time") return;
    await confirm
      .edit({
        embeds: [
          wildMessageEmbed("FG role removal expired — your FG role was kept."),
        ],
        components: [buildDecisionButtons("fg-remove", true)],
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
  });
}

async function handleListCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  // Fresh fetch: a cached member could still show an admin role
  // or whitelisted role that was already removed.
  // NOTE: /fg list is deliberately NOT part of the silent-ignore rule
  // (its authorisation failure still replies with this error), and it
  // is gated to owner / staff admin / Manage Server / whitelisted —
  // it is not open to everyone. If /fg list is meant to be open to
  // everyone, that is a separate change to this gate and to help.
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (
    !isBotAdmin(member, guild.ownerId) &&
    !hasManageServer(interaction) &&
    !(member && isWhitelisted(member, settings))
  ) {
    await replyText(
      interaction,
      "Only Manage Server members or whitelisted members can list FG roles.",
    );
    return;
  }
  const entries = Object.entries(settings.fgRoleOwners).slice(0, 25);
  // Defer FIRST: the owner fetches below are up to 25 parallel REST
  // round-trips, which can outlast Discord's 3-second slash window
  // on a slow connection. The list is sent by editing the deferred
  // reply; the prefix adapter answers the defer immediately with a
  // "Checking…" message and edits it with the list.
  let deferred = false;
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply({ ephemeral: true });
    deferred = true;
  }
  // One line per FG role in the DESCRIPTION: the role as an @mention,
  // then the owner's plain display name as text, never an @ mention.
  // (Discord does not render mentions in embed field NAMES — they show
  // as raw "<@&id>" text — which is why the list used to show numbers.)
  // An owner who cannot be fetched shows as their plain user ID, also
  // never a mention. The list never pings anyone.
  const lines = await Promise.all(
    entries.map(async ([roleId, ownerId]) => {
      const role = guild.roles.cache.get(roleId);
      const owner = await guild.members.fetch(ownerId).catch(() => null);
      const ownerName =
        owner?.displayName ?? owner?.user?.username ?? ownerId;
      const roleText = role
        ? roleMention(role)
        : `Deleted role \`${roleId}\``;
      return `${roleText} — Owner: ${ownerName}`;
    }),
  );
  const extra = Object.keys(settings.fgRoleOwners).length - entries.length;
  const description =
    lines.length === 0
      ? "No FG roles yet."
      : lines.join("\n") +
        (extra > 0
          ? `\nShowing ${lines.length} of ${Object.keys(settings.fgRoleOwners).length} FG roles.`
          : "");
  const listOptions = {
    embeds: [wildEmbed("FG roles", description)],
    ephemeral: true,
    allowedMentions: { parse: [] },
  } as Parameters<ChatInputCommandInteraction["reply"]>[0];
  if (deferred) {
    await interaction.editReply(
      listOptions as Parameters<ChatInputCommandInteraction["editReply"]>[0],
    );
  } else {
    await interaction.reply(listOptions);
  }
}

async function handleCleanupCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  if (!(await requireManageServer(interaction))) return;
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const nextSettings = store.get(guild.id);
  // Defer FIRST: cleanup force-fetches every FG role's owner one by
  // one before replying, which outlasts Discord's 3-second slash
  // window with more than a handful of FG roles. The reply is sent
  // by editing the deferred reply (see saveSettings and cleanupReply
  // below); the prefix adapter answers the defer immediately with a
  // "Checking…" message and edits it with the result.
  let deferred = false;
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply({ ephemeral: true });
    deferred = true;
  }
  const cleanupReply = async (content: string, isError = false): Promise<void> => {
    if (deferred) {
      if (isError) {
        await interaction.followUp({
          embeds: [wildMessageEmbed(content)],
          ephemeral: true,
          [WILD_ERROR_REPLY]: true,
        } as Parameters<ChatInputCommandInteraction["followUp"]>[0]);
      } else {
        await interaction.editReply({
          embeds: [wildMessageEmbed(content)],
        });
      }
    } else {
      await replyText(interaction, content, isError);
    }
  };
  let removed = 0;
  let unregistered = 0;
  const removedRoleIds: string[] = [];
  const failedDeletes: string[] = [];
  for (const [roleId, ownerId] of Object.entries(settings.fgRoleOwners)) {
    const role = guild.roles.cache.get(roleId);
    if (!role) {
      delete nextSettings.fgRoles[roleId];
      delete nextSettings.fgRoleOwners[roleId];
      delete nextSettings.fgRoleSharers[roleId];
      nextSettings.protectedRoleIds = nextSettings.protectedRoleIds.filter(
        (id) => id !== roleId,
      );
      unregistered += 1;
      removedRoleIds.push(roleId);
      continue;
    }
    // Fetch forcefully (never the cache — see fetchMemberFresh). Only
    // a 10007 Unknown Member means the owner left; a fetch that resolves
    // to null (test doubles model a missing member that way) counts
    // too. Any other failure is transient — the role is left alone for
    // a later cleanup run, never deleted on a blip.
    let ownerGone = false;
    try {
      const owner = await guild.members.fetch({ user: ownerId, force: true });
      ownerGone = owner === null;
    } catch (error) {
      if (isUnknownMemberError(error)) {
        ownerGone = true;
      } else {
        console.error(
          "[wild] fg cleanup: could not fetch owner, skipping role:",
          describeDiscordError(error),
        );
        continue;
      }
    }
    if (ownerGone) {
      // Only unregister (and count) the role when Discord actually
      // deleted it: if the delete fails (role order / permissions),
      // the role still exists and is still held, so it stays
      // registered and guarded — and the failure is reported instead
      // of counted as cleaned up.
      const deleted = await role
        .delete("FG role owner left the server")
        .then(() => true)
        .catch(() => false);
      if (!deleted) {
        failedDeletes.push(roleDisplayName(role));
        continue;
      }
      delete nextSettings.fgRoles[roleId];
      delete nextSettings.fgRoleOwners[roleId];
      delete nextSettings.fgRoleSharers[roleId];
      nextSettings.protectedRoleIds = nextSettings.protectedRoleIds.filter(
        (id) => id !== roleId,
      );
      removed += 1;
      removedRoleIds.push(roleId);
    }
  }
  // FG roles with no owner record whose Discord role is gone.
  for (const roleId of Object.keys(settings.fgRoles)) {
    if (settings.fgRoleOwners[roleId]) continue;
    if (!guild.roles.cache.get(roleId)) {
      delete nextSettings.fgRoles[roleId];
      delete nextSettings.fgRoleSharers[roleId];
      nextSettings.protectedRoleIds = nextSettings.protectedRoleIds.filter(
        (id) => id !== roleId,
      );
      unregistered += 1;
      removedRoleIds.push(roleId);
    }
  }
  // Cross-role authorisations are invalid: an FG owner can only ever
  // share their own role, so drop sharers who own a different FG
  // role (stale listings from before that rule). Sharers who left
  // the server are NOT pruned here — that is a separate approved
  // item, and needs a member fetch per sharer.
  let prunedSharers = 0;
  const ownedRoleByUser = new Map<string, string>();
  for (const [roleId, ownerId] of Object.entries(nextSettings.fgRoleOwners)) {
    ownedRoleByUser.set(ownerId, roleId);
  }
  for (const [roleId, sharerIds] of Object.entries(nextSettings.fgRoleSharers)) {
    const kept = sharerIds.filter((sharerId) => {
      const ownedRoleId = ownedRoleByUser.get(sharerId);
      return !ownedRoleId || ownedRoleId === roleId;
    });
    prunedSharers += sharerIds.length - kept.length;
    if (kept.length === 0) delete nextSettings.fgRoleSharers[roleId];
    else nextSettings.fgRoleSharers[roleId] = kept;
  }
  const changed = removed > 0 || unregistered > 0 || prunedSharers > 0;
  if (!changed && failedDeletes.length === 0) {
    await cleanupReply("Nothing to clean up — every FG role has an owner here.", false);
    return;
  }
  const parts: string[] = [];
  if (changed) {
    parts.push(
      `Cleaned up ${removed} FG role${removed === 1 ? "" : "s"} whose owner left, and removed ${unregistered} stale entr${unregistered === 1 ? "y" : "ies"}.`,
    );
    if (prunedSharers > 0) {
      parts.push(
        `Also removed ${prunedSharers} authorisation${prunedSharers === 1 ? "" : "s"} for FG owners who were listed to share someone else's role.`,
      );
    }
  }
  if (failedDeletes.length > 0) {
    parts.push(
      `Couldn't delete ${failedDeletes.length} FG role${failedDeletes.length === 1 ? "" : "s"} (${failedDeletes.join(", ")}) — the bot couldn't manage ${failedDeletes.length === 1 ? "it" : "them"}. ${failedDeletes.length === 1 ? "It is" : "They are"} still registered and guarded; check the bot's role position and try again.`,
    );
  }
  const cleanupMessage = parts.join(" ");
  if (!changed) {
    // Nothing to save — only the failures to report. Informational,
    // not an error reply, so it is not auto-deleted after 10 seconds
    // on prefix.
    await cleanupReply(cleanupMessage, false);
    return;
  }
  await saveSettings(
    interaction,
    store,
    nextSettings,
    cleanupMessage,
  );
  // Mains pointing at a removed role repair to the next credited
  // role (or clear). Runs after the cleanup save, against the live
  // settings; if the save above failed it is a no-op.
  await repairMainsForRemovedRoles(store, guild, removedRoleIds);
}

/**
 * /fg drop — give back an FG role someone shared with you. No
 * arguments: the bot drops the FG role the caller currently holds.
 * Owners cannot drop their own role — /fg remove is the owner path.
 * No config change: the role still exists, owned by someone else;
 * the caller simply no longer holds it. Dropping their main repairs
 * it to the next credited role (see resolveMainFgRole). The guard
 * cannot interfere: it only watches role GRANTS (audit entries with
 * "$add" changes), never removals.
 */
async function handleDropCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (!member) {
    await replyText(interaction, "You need to be a member of this server first.");
    return;
  }
  // The first FG role the caller holds (a member who already holds
  // more than one keeps them; dropping one at a time is enough).
  const heldRoleId = Object.keys(settings.fgRoles).find((roleId) =>
    member.roles.cache.has(roleId),
  );
  if (!heldRoleId) {
    await replyText(interaction, "You don't have an FG role to drop.");
    return;
  }
  if (settings.fgRoleOwners[heldRoleId] === interaction.user.id) {
    await replyText(
      interaction,
      "That's your own FG role — use /fg remove to delete it.",
    );
    return;
  }
  const role = guild.roles.cache.get(heldRoleId);
  try {
    await member.roles.remove(
      role ?? heldRoleId,
      `FG role dropped by ${interaction.user.id}`,
    );
  } catch {
    await replyText(
      interaction,
      "The bot couldn't drop that FG role. Ask server staff to check its role order and permissions.",
    );
    return;
  }
  // Dropping their main repairs it to the next credited role.
  if (settings.fgMains?.[interaction.user.id] === heldRoleId) {
    await repairMemberMain(store, guild, interaction.user.id);
  }
  await replyText(
    interaction,
    `Dropped ${role ? roleMention(role) : "your FG role"}.`,
    false,
  );
}

/**
 * /fg kick @member — remove a holder from an FG role. The FG role's
 * owner, or a member authorised to share that role (isFgSharer),
 * may kick; the role is worked out from the caller exactly like
 * /fg share. Server admins and whitelisted members who neither own
 * the role nor are authed to share it cannot use it, and the failure
 * replies with an ephemeral error, like /fg share — it is not
 * silently ignored (kick is an owner/auth command, not an admin one).
 * No Yes/No confirmation: kicking is reversible by re-sharing the
 * role, so it is direct like /fg auth remove (unlike /fg remove,
 * which deletes the whole role and confirms first). Kick removes the
 * ROLE only — the target keeps any authorisation to share it
 * (symmetric with /fg auth remove, which keeps the role). Points
 * stay with the crew, exactly as when a holder drops or loses the
 * role: past activity is never rewritten, and a kicked member's main
 * is repaired to the next credited role, like drop. The kicked
 * member gets a one-line DM naming the role and who removed them; a
 * failed DM (closed DMs) is logged and never fails the kick.
 */
async function handleKickCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  // Fresh fetch for the requester: kick access is an authorisation
  // decision, so a cached member could still show a whitelisted role
  // that was already removed.
  const requester = await fetchMemberFresh(guild, interaction.user.id);
  if (!requester) {
    await replyText(interaction, "You need to be a member of this server first.");
    return;
  }
  const resolved = resolveKickRole(guild, requester, settings);
  if ("error" in resolved) {
    await replyText(interaction, resolved.error);
    return;
  }
  const role = resolved.role;
  const memberUser = interaction.options.getUser("member", true);
  // Fresh fetch: whether the target holds the role is the decision
  // here, and a cached member could still show a role already
  // removed (or miss one just granted).
  const target = await fetchMemberFresh(guild, memberUser.id);
  if (!target) {
    await replyText(interaction, "That person must be a member of this server first.");
    return;
  }
  if (settings.fgRoleOwners[role.id] === target.id) {
    await replyText(interaction, "You can't kick the FG role owner.");
    return;
  }
  if (target.id === interaction.user.id) {
    await replyText(interaction, "Use /fg drop to give back your own role.");
    return;
  }
  if (!target.roles.cache.has(role.id)) {
    await replyText(
      interaction,
      `${memberDisplayName(target)} doesn't have ${roleDisplayName(role)}.`,
    );
    return;
  }
  try {
    await target.roles.remove(role, `FG role kicked by ${interaction.user.id}`);
  } catch {
    await replyText(
      interaction,
      "The bot couldn't remove that FG role. Ask server staff to check its role order and permissions.",
    );
    return;
  }
  // Kicking their main repairs it to the next credited role, like drop.
  if (settings.fgMains?.[target.id] === role.id) {
    await repairMemberMain(store, guild, target.id);
  }
  // The kicked member hears about it in one line — the role, and who
  // removed them (the kicker's server display name). A failed DM
  // (closed DMs) is logged and never breaks the kick.
  await target
    .send({
      embeds: [
        wildMessageEmbed(
          `${requester.displayName} removed you from the FG role ${roleDisplayName(role)}.`,
        ),
      ],
      allowedMentions: { parse: [] },
    })
    .catch((error: unknown) => {
      console.error(
        "[wild] fg kick: could not DM the kicked member:",
        describeDiscordError(error),
      );
    });
  await replyText(
    interaction,
    `${memberDisplayName(target)} no longer has ${roleDisplayName(role)}.`,
    false,
  );
}

/**
 * /fg members — who currently holds the caller's FG role, owner
 * first (marked), then the other members, plain display names, one
 * per line. The role is worked out from the caller, exactly like
 * /fg share. Members are listed over REST (listAllGuildMembers,
 * 1000 per page, no privileged intent needed) so the list is the
 * real holders, not just whoever happens to be in the bot's member
 * cache — and so it works at all: the old gateway full fetch needs
 * the Guild Members intent this bot does not request, hung until
 * its 120-second timeout, and then reported "Nobody holds the
 * role" for a role people actually hold. A failed list is now an
 * error reply, never an empty list. Capped at 25 names with a
 * "+N more" line; never pings anyone.
 */
async function handleMembersCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  // Defer FIRST: listing holders needs a full-server member list
  // (listAllGuildMembers, paged REST), which takes longer than
  // Discord's 3-second slash window on any real server — the
  // interaction expired before the list was ready, so the bot showed
  // nothing at all. The defer is ephemeral, like the reply, and the
  // list is sent by editing it. The prefix adapter answers the
  // defer immediately with a "Checking…" message and edits it with
  // the list, so prefix users see something instantly too.
  let deferred = false;
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply({ ephemeral: true });
    deferred = true;
  }
  // Errors after the defer (slash) must be follow-ups: replying again
  // would throw "already acknowledged". Before the defer, or on prefix,
  // replyText works as before.
  const membersError = async (content: string): Promise<void> => {
    if (deferred) {
      await interaction.followUp({
        embeds: [wildMessageEmbed(content)],
        ephemeral: true,
        [WILD_ERROR_REPLY]: true,
      } as Parameters<ChatInputCommandInteraction["followUp"]>[0]);
    } else {
      await replyText(interaction, content);
    }
  };
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (!member) {
    await membersError("You need to be a member of this server first.");
    return;
  }
  const resolved = resolveShareRole(guild, member, settings);
  if ("error" in resolved) {
    await membersError(resolved.error);
    return;
  }
  const role = resolved.role;
  const ownerId = settings.fgRoleOwners[role.id];
  const allMembers = await listAllGuildMembers(guild);
  if (!allMembers) {
    await membersError(
      "Couldn't list the server's members right now — try again in a moment.",
    );
    return;
  }
  const holders: GuildMember[] = [];
  for (const holder of allMembers.values()) {
    if (holder.roles.cache.has(role.id)) holders.push(holder);
  }
  const ownerFirst = [...holders].sort((a, b) => {
    if (a.id === ownerId) return -1;
    if (b.id === ownerId) return 1;
    return 0;
  });
  const shown = ownerFirst.slice(0, 25);
  const extra = ownerFirst.length - shown.length;
  const lines = shown.map((holder) =>
    holder.id === ownerId
      ? `${memberDisplayName(holder)} — Owner`
      : memberDisplayName(holder),
  );
  let description: string;
  if (lines.length === 0) {
    description = `Nobody holds ${roleDisplayName(role)} right now.`;
  } else if (lines.length === 1 && ownerFirst[0]?.id === ownerId) {
    description = `Only ${memberDisplayName(ownerFirst[0])} holds ${roleDisplayName(role)}.`;
  } else {
    description = lines.join("\n") + (extra > 0 ? `\n+${extra} more` : "");
  }
  const embed = wildEmbed(`Members of ${roleDisplayName(role)}`, description);
  if (deferred) {
    await interaction.editReply({ embeds: [embed] });
  } else {
    await interaction.reply({
      embeds: [embed],
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  }
}

/**
 * Work out which FG role an auth command is about, from the caller
 * alone — /fg auth add and /fg auth remove take only @member now, no
 * role argument (same auto-detection as /fg share: the caller's own FG
 * role, or the one role they are authorised to share, or an error
 * naming the roles when they can share several). /fg auth list takes
 * an optional @role: when one is given it is used as-is, otherwise it
 * auto-detects the same way. Returns the role, or null after replying
 * with an error.
 */
async function resolveAuthRole(
  interaction: ChatInputCommandInteraction,
  requester: GuildMember,
  settings: GuildSettings,
  action: string,
): Promise<Role | null> {
  const guild = interaction.guild!;
  if (action === "list") {
    const selectedRole = interaction.options.getRole("role", false);
    if (selectedRole) {
      const role = guild.roles.cache.get(selectedRole.id);
      if (!role || !settings.fgRoles[role.id]) {
        await replyText(
          interaction,
          "That isn't an FG role. Make one with /fg create first.",
        );
        return null;
      }
      return role;
    }
  }
  const resolved = resolveShareRole(guild, requester, settings);
  if ("error" in resolved) {
    await replyText(interaction, resolved.error);
    return null;
  }
  return resolved.role;
}

/**
 * /fg auth add/remove @member — the FG role is worked out from the
 * caller (see resolveAuthRole); /fg auth list [@role] — the role is
 * optional and auto-detected when omitted. The FG role's owner, the
 * server owner, or a whitelisted member. Auth is permission to share
 * only: the member does NOT get the role itself.
 */
async function handleAuthCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  action: string,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  // Fresh fetch: a cached member could still show an admin role
  // or whitelisted role that was already removed.
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (!member) {
    await replyText(interaction, "You need to be a member of this server first.");
    return;
  }
  // Authorisation first, before resolving which role this is about:
  // the caller must be the server owner, a staff admin, whitelisted,
  // or own an FG role — otherwise they cannot auth for any role, and
  // the failure is silently ignored (no reply at all, not even an
  // ephemeral error — see ignoreUnauthorized). The gate is still
  // enforced server-side: ignoring is reply-only and nothing happens.
  // Functional errors below (that role isn't an FG role, a target who
  // already shares it, ...) still reply as before.
  const ownsAnyFgRole = Object.values(settings.fgRoleOwners ?? {}).includes(
    member.id,
  );
  if (
    !isBotAdmin(member, guild.ownerId) &&
    !isWhitelisted(member, settings) &&
    !ownsAnyFgRole
  ) {
    await ignoreUnauthorized(interaction);
    return;
  }
  const role = await resolveAuthRole(interaction, member, settings, action);
  if (!role) return;
  if (
    !isBotAdmin(member, guild.ownerId) &&
    !canAuthFgRole(member, role.id, settings)
  ) {
    await ignoreUnauthorized(interaction);
    return;
  }

  if (action === "list") {
    const ownerId = settings.fgRoleOwners[role.id];
    const sharerIds = settings.fgRoleSharers[role.id] ?? [];
    const lines: string[] = [];
    if (ownerId) {
      const owner = await guild.members.fetch(ownerId).catch(() => null);
      // Plain user ID when the owner can't be fetched — never a
      // mention of someone who isn't here, same rule as /fg list.
      lines.push(`Owner: ${owner ? memberDisplayName(owner) : ownerId}`);
    }
    for (const userId of sharerIds.slice(0, 24)) {
      const sharer = await guild.members.fetch(userId).catch(() => null);
      if (!sharer) {
        lines.push(userId);
        continue;
      }
      // Stale authorisations are hidden, not deleted here: an FG
      // owner can only share their own role, so a sharer who now
      // owns a different FG role no longer counts (isFgSharer
      // returns false for them). /fg cleanup prunes the listing.
      if (!isFgSharer(sharer, role.id, settings)) continue;
      lines.push(memberDisplayName(sharer));
    }
    await interaction.reply({
      embeds: [
        wildFieldEmbed(
          `Who can share ${roleDisplayName(role)}`,
          [{ name: "Authorised sharers", value: lines.join("\n") || "Nobody yet." }],
        ),
      ],
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
    return;
  }

  const targetUser = interaction.options.getUser("member", true);
  const target = await guild.members.fetch(targetUser.id).catch(() => null);
  if (!target) {
    await replyText(interaction, "That person must be a member of this server first.");
    return;
  }
  const nextSettings = store.get(guild.id);
  const sharers = nextSettings.fgRoleSharers[role.id] ?? [];

  if (action === "add") {
    if (settings.fgRoleOwners[role.id] === target.id) {
      await replyText(
        interaction,
        `${memberDisplayName(target)} already owns ${roleDisplayName(role)}, so they can already share it.`,
      );
      return;
    }
    // An FG owner can only ever share their own role: if the target
    // owns any FG role (a different one — the same-role case is
    // handled above), they cannot be authorised for someone else's.
    if (Object.values(settings.fgRoleOwners ?? {}).includes(target.id)) {
      await replyText(
        interaction,
        `${memberDisplayName(target)} already owns their own FG role, so they can't be authorised to share someone else's.`,
      );
      return;
    }
    if (sharers.includes(target.id)) {
      await replyText(
        interaction,
        `${memberDisplayName(target)} is already authorised to share ${roleDisplayName(role)}.`,
      );
      return;
    }
    // At most 5 listed sharers per role (the owner never counts —
    // they are always authorised and never listed). Lists over 5 from
    // before this cap are grandfathered: they stay, but no new adds
    // until the role is back under 5. Checked before the move
    // confirm below — no point offering a move into a full role.
    if (sharers.length >= MAX_AUTH_SHARERS) {
      await replyText(
        interaction,
        `${roleDisplayName(role)} already has 5 authorised sharers. Remove one first.`,
      );
      return;
    }
    // A non-owner may be authorised for only ONE role at a time. When
    // the target is already authorised elsewhere, ask first: Yes
    // moves them (old listing removed, new one added), No leaves
    // everything as it is.
    const otherRoles = otherAuthRoles(nextSettings, target.id, role.id);
    if (otherRoles.length > 0) {
      await askAuthMove(interaction, store, role, target, otherRoles);
      return;
    }
    nextSettings.fgRoleSharers[role.id] = [...sharers, target.id];
    await saveSettings(
      interaction,
      store,
      nextSettings,
      `${memberDisplayName(target)} can now share ${roleDisplayName(role)}. They don't get the role itself.`,
    );
    return;
  }

  // action === "remove"
  if (settings.fgRoleOwners[role.id] === target.id) {
    await replyText(
      interaction,
      "You can't remove the FG role owner from sharing their own role.",
    );
    return;
  }
  if (!sharers.includes(target.id)) {
    await replyText(
      interaction,
      `${memberDisplayName(target)} isn't authorised to share ${roleDisplayName(role)}.`,
    );
    return;
  }
  nextSettings.fgRoleSharers[role.id] = sharers.filter((id) => id !== target.id);
  await saveSettings(
    interaction,
    store,
    nextSettings,
    `${memberDisplayName(target)} can no longer share ${roleDisplayName(role)}. They keep the role itself if they have it.`,
  );
}

/**
 * Ask before moving a member's authorisation: they are already
 * authorised to share other FG role(s), and a non-owner may be
 * authorised for only one role at a time. Yes removes the old
 * listing(s) and authorises them for the new role; No (or timeout)
 * changes nothing. Only the caller may click. Same Yes/No pattern
 * as the /fg remove confirmation.
 */
async function askAuthMove(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  role: Role,
  target: GuildMember,
  otherRoleIds: string[],
): Promise<void> {
  const guild = interaction.guild!;
  const otherNames = otherRoleIds
    .map((id) => {
      const other = guild.roles.cache.get(id);
      return other ? roleDisplayName(other) : `Deleted role \`${id}\``;
    })
    .join(", ");
  await interaction.reply({
    embeds: [
      wildEmbed(
        "Move authorisation?",
        `${memberDisplayName(target)} is already authorised to share ${otherNames}. Tap Yes to remove them from ${otherNames} and authorise them for ${roleDisplayName(role)} instead.`,
      ),
    ],
    components: [buildDecisionButtons("fg-auth-move")],
    ephemeral: true,
    allowedMentions: { parse: [] },
    // Confirmation with a live collector: never auto-delete.
    [WILD_KEEP_REPLY]: true,
  } as Parameters<ChatInputCommandInteraction["reply"]>[0]);
  // Best-effort only: if the reply can't be fetched, there is no
  // message to attach the collector to (same pattern as /fg remove).
  let confirm: Message | null = null;
  try {
    confirm = await interaction.fetchReply();
  } catch {
    confirm = null;
  }
  if (!confirm) return;
  const collector = confirm.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: SHARE_TIMEOUT_MS,
  });

  let finishing = false;
  collector.on("collect", async (button) => {
    if (button.customId !== "fg-auth-move:yes" && button.customId !== "fg-auth-move:no") {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    if (button.user.id !== interaction.user.id) {
      await button
        .reply({
          embeds: [wildMessageEmbed("This confirmation isn't for you.")],
          ephemeral: true,
        })
        .catch(() => undefined);
      return;
    }
    if (finishing) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    finishing = true;
    try {
      if (button.customId === "fg-auth-move:no") {
        await button.update({
          embeds: [
            wildMessageEmbed(
              `${memberDisplayName(target)} is still authorised to share ${otherNames}.`,
            ),
          ],
          components: [],
          allowedMentions: { parse: [] },
        });
      } else {
        // Re-check at click time: the listings (and the cap) may
        // have changed since the confirm went out.
        const fresh = store.get(guild.id);
        const currentSharers = fresh.fgRoleSharers[role.id] ?? [];
        if (currentSharers.includes(target.id)) {
          await button.update({
            embeds: [
              wildMessageEmbed(
                `${memberDisplayName(target)} is already authorised to share ${roleDisplayName(role)}.`,
              ),
            ],
            components: [],
            allowedMentions: { parse: [] },
          });
        } else if (currentSharers.length >= MAX_AUTH_SHARERS) {
          await button.update({
            embeds: [
              wildMessageEmbed(
                `${roleDisplayName(role)} already has 5 authorised sharers. Remove one first.`,
              ),
            ],
            components: [],
            allowedMentions: { parse: [] },
          });
        } else {
          const next = store.get(guild.id);
          for (const id of otherRoleIds) {
            const list = (next.fgRoleSharers[id] ?? []).filter(
              (userId) => userId !== target.id,
            );
            if (list.length === 0) delete next.fgRoleSharers[id];
            else next.fgRoleSharers[id] = list;
          }
          next.fgRoleSharers[role.id] = [...currentSharers, target.id];
          try {
            await store.set(guild.id, next);
            await button.update({
              embeds: [
                wildMessageEmbed(
                  `${memberDisplayName(target)} can now share ${roleDisplayName(role)}. They are no longer authorised to share ${otherNames}.`,
                ),
              ],
              components: [],
              allowedMentions: { parse: [] },
            });
          } catch {
            await button.update({
              embeds: [
                wildMessageEmbed("The bot couldn't save that change. Try again."),
              ],
              components: [],
              allowedMentions: { parse: [] },
            });
          }
        }
      }
    } catch {
      if (!button.replied && !button.deferred) {
        await button
          .reply({
            embeds: [wildMessageEmbed("The bot couldn't finish that.")],
            ephemeral: true,
          })
          .catch(() => undefined);
      }
    }
    collector.stop("answered");
  });

  collector.on("end", async (_collected, reason) => {
    if (reason !== "time") return;
    await confirm
      .edit({
        embeds: [wildMessageEmbed("Authorisation move expired — nothing changed.")],
        components: [buildDecisionButtons("fg-auth-move", true)],
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
  });
}

/**
 * The share offer's buttons, Greed-style: green Approve, red Decline.
 * (The /fg remove confirmation keeps its own Yes/No buttons — see
 * buildDecisionButtons below.)
 */
function buildShareButtons(disabled = false): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("fg-share:approve")
      .setLabel("Approve")
      .setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId("fg-share:decline")
      .setLabel("Decline")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled),
  );
}

/**
 * Work out which FG role a caller is sharing, from the caller alone —
 * /fg share takes only @member now, no role argument.
 * (a) If the caller owns an FG role, share that one.
 * (b) Else if the caller is authorised to share exactly one FG role,
 *     share that one.
 * (c) Else (authorised to share several and owns none) the bot cannot
 *     pick one — the caller gets an error naming the roles.
 * Returns the role, or an error message to reply with.
 */
function resolveShareRole(
  guild: Guild,
  requester: GuildMember,
  settings: GuildSettings,
): { role: Role } | { error: string } {
  const own = findOwnFgRole(guild, settings, requester.id);
  if (own) return { role: own.role };
  const admin = isBotAdmin(requester, guild.ownerId);
  const shareable: Role[] = [];
  for (const roleId of Object.keys(settings.fgRoles)) {
    const role = guild.roles.cache.get(roleId);
    if (!role) continue;
    if (admin || isFgSharer(requester, roleId, settings)) {
      shareable.push(role);
    }
  }
  if (shareable.length === 1) return { role: shareable[0] };
  if (shareable.length === 0) {
    return {
      error:
        "You aren't authorised to share an FG role. Only the server owner, staff admins, whitelisted members, the FG role owner, and people authed for it can share it.",
    };
  }
  const names = shareable.slice(0, 10).map((role) => roleMention(role));
  const extra = shareable.length - names.length;
  return {
    error:
      `You can share more than one FG role: ${names.join(", ")}` +
      (extra > 0 ? `, and ${extra} more` : "") +
      ". The bot can't pick one for you.",
  };
}

/**
 * Which FG role a kick is about: the caller's own role first,
 * otherwise the one FG role they are authorised to share
 * (isFgSharer). Deliberately stricter than resolveShareRole: the
 * server owner and staff admins are NOT admitted here — kicking
 * someone out of a crew is that crew's business, not a server-admin
 * power, so an admin who neither owns the role nor is authed to
 * share it cannot kick from it. (A whitelisted member IS an
 * authorised sharer for every role — isFgSharer says so — unless
 * they own a different FG role, in which case they share nothing
 * else.) Zero roles and several roles fail exactly like share.
 */
function resolveKickRole(
  guild: Guild,
  requester: GuildMember,
  settings: GuildSettings,
): { role: Role } | { error: string } {
  const own = findOwnFgRole(guild, settings, requester.id);
  if (own) return { role: own.role };
  const kickable: Role[] = [];
  for (const roleId of Object.keys(settings.fgRoles)) {
    const role = guild.roles.cache.get(roleId);
    if (!role) continue;
    if (isFgSharer(requester, roleId, settings)) {
      kickable.push(role);
    }
  }
  if (kickable.length === 1) return { role: kickable[0] };
  if (kickable.length === 0) {
    return {
      error:
        "You aren't authorised to kick anyone from an FG role. Only the FG role owner and people authed to share it can kick members.",
    };
  }
  const names = kickable.slice(0, 10).map((role) => roleMention(role));
  const extra = kickable.length - names.length;
  return {
    error:
      `You can kick from more than one FG role: ${names.join(", ")}` +
      (extra > 0 ? `, and ${extra} more` : "") +
      ". The bot can't pick one for you.",
  };
}

function buildDecisionButtons(prefix: string, disabled = false): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${prefix}:yes`)
      .setLabel("Yes")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId(`${prefix}:no`)
      .setLabel("No")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );
}

async function finishShareOffer(
  button: ButtonInteraction,
  guild: Guild,
  requesterId: string,
  targetId: string,
  roleId: string,
  store: ConfigStore,
): Promise<boolean> {
  if (button.user.id !== targetId) {
    // A failed reply here must never throw: this branch is called
    // from a collector listener, and an unhandled rejection inside
    // one would crash the process (Node has no unhandledRejection
    // handler of its own for this — see wild.ts).
    await button
      .reply({
        embeds: [wildMessageEmbed("This FG role offer is for the mentioned member.")],
        ephemeral: true,
      })
      .catch(() => undefined);
    return false;
  }

  // Every end state edits the offer message to a plain one-line message
  // (no buttons) and clears the offer embed — without `embeds: []`
  // the embed (role + question) would stay under the end-state text.
  // The target is the only person ever pinged. NOTE: never combine
  // `parse: ["users"]` with an explicit `users` list — Discord rejects
  // that combination as mutually exclusive (50035
  // MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE), so the end state must
  // list the target user and nothing else.
  const endOffer = (content: string) =>
    button.update({
      content,
      components: [],
      embeds: [],
      allowedMentions: { users: [targetId] },
    });

  const role = guild.roles.cache.get(roleId);
  const settings = store.get(guild.id);
  if (!role || !settings.fgRoles[roleId]) {
    await endOffer("This FG role is no longer available.");
    return true;
  }

  if (button.customId === "fg-share:decline") {
    await endOffer(`<@${targetId}> declined <@&${roleId}>.`);
    return true;
  }

  const requester = await fetchMemberFresh(guild, requesterId);
  if (
    !requester ||
    (!isBotAdmin(requester, guild.ownerId) && !isFgSharer(requester, roleId, settings))
  ) {
    await endOffer("The person who shared this role no longer has share access.");
    return true;
  }

  const target = await fetchMemberFresh(guild, targetId);
  const botMember = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (
    !target ||
    !botMember?.permissions.has(PermissionFlagsBits.ManageRoles) ||
    botMember.roles.highest.comparePositionTo(role) <= 0
  ) {
    await endOffer(
      "The bot can't manage this role right now. Ask server staff to check its role order and permissions.",
    );
    return true;
  }

  // Holding FG roles is fine now — a member may hold several, and
  // the accept step offers a main chooser when they already have one.
  try {
    // The target's main BEFORE the role lands: a first FG role
    // auto-mains below; an existing main fires the chooser instead.
    const mainBefore = resolveMainFgRole(target, store.get(guild.id));
    await target.roles.add(role, `FG role accepted by ${targetId}`);
    // The FG role's owner hears about it when someone ELSE shares
    // their role and the target accepts — one line, no log entry.
    // The owner sharing their own role gets no DM about their own
    // action. A failed DM (closed DMs) never breaks the share.
    const ownerId = settings.fgRoleOwners[roleId];
    if (ownerId && ownerId !== requesterId) {
      const owner = await guild.members.fetch(ownerId).catch(() => null);
      if (owner) {
        await owner
          .send({
            embeds: [
              wildMessageEmbed(
                `${memberDisplayName(requester)} shared your FG role ${roleDisplayName(role)} to ${memberDisplayName(target)}.`,
              ),
            ],
            allowedMentions: { parse: [] },
          })
          .catch(() => undefined);
      }
    }
    await endOffer(`<@${targetId}> accepted <@&${roleId}>.`);
    // Main role: a first FG role auto-mains, silently — this was
    // their first FG role, so it becomes their main. When they
    // already had a main, they choose: main the new role, or keep
    // maining the current one. The chooser is a private follow-up
    // to the acceptor only — it never pings anyone.
    if (!mainBefore.roleId) {
      const postSettings = store.get(guild.id);
      if (!postSettings.fgMains?.[targetId]) {
        postSettings.fgMains[targetId] = roleId;
        await store.set(guild.id, postSettings).catch((error) => {
          console.error(
            "[wild] fg main auto-assign failed:",
            describeDiscordError(error),
          );
        });
      }
    } else if (mainBefore.roleId !== roleId) {
      await sendMainChooser(
        button,
        guild,
        store,
        targetId,
        roleId,
        mainBefore.roleId,
      );
    }
  } catch {
    await endOffer(
      "The bot couldn't give them this role. Ask server staff to check its permissions.",
    );
  }
  return true;
}

/** The main chooser's two buttons: main the new role, or keep the current main. */
function buildMainChooserButtons(
  newLabel: string,
  keepLabel: string,
  disabled = false,
): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId("fg-main-choose:new")
      .setLabel(truncateButtonLabel(newLabel))
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder()
      .setCustomId("fg-main-choose:keep")
      .setLabel(truncateButtonLabel(keepLabel))
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
  );
}

/**
 * After a share accept by someone who already had a main: a private
 * follow-up asking which FG role their stats should count toward —
 * the new role, or the main they already had. Only the acceptor may
 * click. On timeout the buttons disable and the main stays as-is.
 * Points never move: only future activity credits the new main.
 */
async function sendMainChooser(
  button: ButtonInteraction,
  guild: Guild,
  store: ConfigStore,
  targetId: string,
  newRoleId: string,
  currentMainRoleId: string,
): Promise<void> {
  const newRole = guild.roles.cache.get(newRoleId);
  const currentRole = guild.roles.cache.get(currentMainRoleId);
  const newName = newRole ? roleDisplayName(newRole) : `Deleted role \`${newRoleId}\``;
  const currentName = currentRole
    ? roleDisplayName(currentRole)
    : `Deleted role \`${currentMainRoleId}\``;
  const newLabel = `Main ${newRole?.name ?? "new role"}`;
  const keepLabel = `Keep ${currentRole?.name ?? "current"}`;
  const chooser = await button
    .followUp({
      embeds: [
        wildEmbed(
          "Choose your main FG role",
          `You accepted ${newName}. You already main ${currentName}. Which one should your stats count toward?`,
        ),
      ],
      components: [buildMainChooserButtons(newLabel, keepLabel)],
      ephemeral: true,
      allowedMentions: { parse: [] },
    })
    .catch(() => null);
  if (!chooser) return;
  const collector = chooser.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: SHARE_TIMEOUT_MS,
  });

  let finishing = false;
  collector.on("collect", async (choice) => {
    if (
      choice.customId !== "fg-main-choose:new" &&
      choice.customId !== "fg-main-choose:keep"
    ) {
      await choice.deferUpdate().catch(() => undefined);
      return;
    }
    if (choice.user.id !== targetId) {
      await choice
        .reply({
          embeds: [wildMessageEmbed("This choice isn't for you.")],
          ephemeral: true,
        })
        .catch(() => undefined);
      return;
    }
    if (finishing) {
      await choice.deferUpdate().catch(() => undefined);
      return;
    }
    finishing = true;
    try {
      const pickedNew = choice.customId === "fg-main-choose:new";
      const chosenRoleId = pickedNew ? newRoleId : currentMainRoleId;
      const chosenName = pickedNew ? newName : currentName;
      const next = store.get(guild.id);
      next.fgMains[targetId] = chosenRoleId;
      try {
        await store.set(guild.id, next);
      } catch {
        await choice.update({
          embeds: [
            wildMessageEmbed("The bot couldn't save that change. Try again."),
          ],
          components: [],
          allowedMentions: { parse: [] },
        });
        collector.stop("answered");
        return;
      }
      await choice.update({
        embeds: [
          wildMessageEmbed(
            pickedNew
              ? `Your main FG role is now ${chosenName}. Your stats count toward ${chosenName}.`
              : `Your main FG role stays ${chosenName}. Your stats count toward ${chosenName}.`,
          ),
        ],
        components: [],
        allowedMentions: { parse: [] },
      });
    } catch {
      if (!choice.replied && !choice.deferred) {
        await choice
          .reply({
            embeds: [wildMessageEmbed("The bot couldn't finish that.")],
            ephemeral: true,
          })
          .catch(() => undefined);
      }
    }
    collector.stop("answered");
  });

  collector.on("end", async (_collected, reason) => {
    if (reason !== "time") return;
    await chooser
      .edit({
        embeds: [
          wildMessageEmbed(
            `Main choice expired — your main FG role is still ${currentName}.`,
          ),
        ],
        components: [buildMainChooserButtons(newLabel, keepLabel, true)],
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
  });
}

/** Delay before the one retry of a failed offer send. */
const OFFER_SEND_RETRY_DELAY_MS = 1_000;

/**
 * Send the share offer, retrying once when the failure may be
 * transient. The offer POST is the one Discord API call in the share
 * path with no retry of its own beyond the REST layer's built-in
 * retries (5xx retried 3 times, 429s waited out, 4xx thrown at once)
 * — and it failed intermittently live (worked once, failed three
 * times) with a payload that resolves cleanly through discord.js and
 * full permissions, so the failure is on that one POST, not in the
 * code around it. A 4xx Discord error is deterministic (bad payload,
 * missing permission, unknown interaction) and is never retried.
 * A retry can double-send the offer if the first POST actually went
 * through but its response was lost; the second accept is a no-op
 * (adding a role the member already has), so the worst case is a
 * duplicate offer message.
 */
async function sendOfferWithRetry(
  interaction: ChatInputCommandInteraction,
  options: Parameters<ChatInputCommandInteraction["reply"]>[0],
  deferred: boolean,
): Promise<void> {
  // After a public defer the offer is sent by editing the deferred
  // reply; otherwise it is a fresh reply (prefix, or slash when the
  // defer was skipped). The retry is unchanged: one retry for
  // retryable errors, never for a 4xx.
  const send = async (): Promise<void> => {
    if (deferred) {
      await interaction.editReply(
        options as Parameters<ChatInputCommandInteraction["editReply"]>[0],
      );
    } else {
      await interaction.reply(options);
    }
  };
  try {
    await send();
  } catch (error) {
    if (!isRetryableDiscordError(error)) throw error;
    await new Promise((resolve) =>
      setTimeout(resolve, OFFER_SEND_RETRY_DELAY_MS),
    );
    await send();
  }
}

async function handleShareCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  // Wild-only extra: Bleed documents no share command. /fg share takes
  // only @member — the bot works out which FG role from the caller
  // (their own role, or the one role they are authorised to share).
  // All errors here are ephemeral embeds; only the offer itself is public.
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const memberUser = interaction.options.getUser("member", true);
  if (memberUser.id === interaction.user.id) {
    await replyText(interaction, "You can't share a role with yourself.");
    return;
  }

  // Slash defer-first: answer the interaction immediately, before the
  // three pre-send REST fetches below (requester, target, bot member).
  // Discord gives a slash interaction 3 seconds before it expires, and
  // those fetches can exceed that on a slow connection. The defer is
  // public, not ephemeral: the offer itself is a public message, so it
  // is sent by editing the deferred reply. The prefix adapter answers
  // the defer immediately with a "Checking…" message and edits it with
  // the offer, so prefix users see something instantly too.
  let deferred = false;
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply();
    deferred = true;
  }
  // Errors after the defer (slash) must be follow-ups: replying again
  // would throw "already acknowledged". Before the defer, or on prefix,
  // replyText works as before.
  const shareError = async (content: string): Promise<void> => {
    if (deferred) {
      await interaction.followUp({
        embeds: [wildMessageEmbed(content)],
        ephemeral: true,
        [WILD_ERROR_REPLY]: true,
      } as Parameters<ChatInputCommandInteraction["followUp"]>[0]);
    } else {
      await replyText(interaction, content);
    }
  };

  // Fresh fetch for the requester: their share access is an
  // authorisation decision, so a cached member could still show an
  // admin role or whitelisted role that was already removed.
  const requester = await fetchMemberFresh(guild, interaction.user.id);
  const target = await guild.members.fetch(memberUser.id).catch(() => null);
  if (!requester || !target) {
    await shareError("Both people need to be members of this server.");
    return;
  }
  const resolved = resolveShareRole(guild, requester, settings);
  if ("error" in resolved) {
    await shareError(resolved.error);
    return;
  }
  const role = resolved.role;
  // Holding FG roles is fine now — a member may hold several, and
  // the accept step offers a main chooser when they already have one.

  const botMember =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (
    !botMember?.permissions.has(PermissionFlagsBits.ManageRoles) ||
    botMember.roles.highest.comparePositionTo(role) <= 0
  ) {
    await shareError(
      "The bot can't manage that FG role. Move its role above it first.",
    );
    return;
  }

  // The offer names the FG role's OWNER by server display name — not
  // the sharer, and not their username: an authorised sharer may be
  // offering someone else's role, as in Greed's screenshot, where
  // isabell shares ss0bs's role and the question names ss0bs.
  // GuildMember.displayName is the server nickname when set, else the
  // global display name, else the username. Fallback chain when the
  // owner can't be fetched: the requester's display name when the
  // requester IS the owner, else the owner's plain user ID (their
  // username is only known when the member object exists — and then
  // displayName already falls back to it).
  const ownerId = settings.fgRoleOwners[role.id];
  const ownerMember = ownerId
    ? await guild.members.fetch(ownerId).catch(() => null)
    : null;
  const ownerName =
    ownerMember?.displayName ??
    ownerMember?.user?.username ??
    (ownerId && ownerId !== requester.id ? ownerId : requester.displayName);

  // Bleed-style offer: the target is pinged in the message content,
  // then the embed follows in the same message. The embed holds the
  // role mention (line 1) and the question naming the owner's server
  // display name (line 2), in Wild's invisible style (no colour, no
  // footer, no timestamp). No emoji (standing rule). Only the target
  // user is pinged — never the role, never @everyone.
  const offerContent = `<@${target.id}>`;
  const offerEmbed = wildMessageEmbed(
    `<@&${role.id}>\nWould you like to accept ${ownerName}'s FG role?`,
  );

  // Sending the offer is the one Discord API call in this handler with
  // no specific reply of its own. It failed deterministically live
  // until the allowedMentions were fixed: the offer combined
  // `parse: ["users"]` with an explicit `users` list, which Discord
  // rejects as mutually exclusive (50035
  // MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE). The offer is therefore
  // sent with one retry for retryable errors (see sendOfferWithRetry),
  // and the failure is named here, in the reply and in the Railway
  // logs, so the cause is visible. Every other step in this handler
  // already has its own reply (no FG role, already has one, bot
  // cannot manage the role).
  // Did the offer actually go out before the failure? If the reply
  // succeeded but fetchReply failed, the offer is in the channel with
  // dead buttons — say that, not that it couldn't be sent.
  let offer: Message;
  let replied = false;
  try {
    await sendOfferWithRetry(
      interaction,
      {
        content: offerContent,
        embeds: [offerEmbed],
        components: [buildShareButtons()],
        // The target is the only person ever pinged: list them
        // explicitly and nothing else. Do NOT add `parse: ["users"]` —
        // Discord rejects parse + an explicit users list as mutually
        // exclusive (50035 MESSAGE_ALLOWED_MENTIONS_PARSE_EXCLUSIVE),
        // which failed every share offer send deterministically.
        allowedMentions: { users: [target.id] },
        // Offer with a live collector (5 minutes): never auto-delete.
        [WILD_KEEP_REPLY]: true,
      } as Parameters<ChatInputCommandInteraction["reply"]>[0],
      deferred,
    );
    replied = true;
    offer = await interaction.fetchReply();
  } catch (error) {
    console.error(
      "[wild] fg share: could not send the offer:",
      describeDiscordError(error),
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    await shareError(
      replied
        ? "The offer went out but its buttons couldn't be set up. Try again."
        : "Couldn't send the FG role offer. Check the bot can send messages in this channel and try again.",
    ).catch(() => undefined);
    return;
  }
  let collector: InteractionCollector<ButtonInteraction>;
  try {
    collector = offer.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: SHARE_TIMEOUT_MS,
    });
  } catch (error) {
    console.error(
      "[wild] fg share: could not set up the offer buttons:",
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    await shareError(
      "The offer went out but its buttons couldn't be set up. Try again.",
    ).catch(() => undefined);
    return;
  }

  let finishing = false;
  collector.on("collect", async (button) => {
    if (
      button.customId !== "fg-share:approve" &&
      button.customId !== "fg-share:decline"
    ) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    if (button.user.id !== target.id) {
      // Wrong-user clicks get a polite ephemeral note. Guarded: the
      // reply inside can fail (deleted message, lost interaction),
      // and a throw here would be an unhandled rejection inside a
      // collector listener.
      try {
        await finishShareOffer(button, guild, requester.id, target.id, role.id, store);
      } catch {
        // Nothing to do — the clicker simply gets no note.
      }
      return;
    }
    if (finishing) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    finishing = true;
    let answered = false;
    try {
      answered = await finishShareOffer(
        button,
        guild,
        requester.id,
        target.id,
        role.id,
        store,
      );
    } catch {
      if (!button.replied && !button.deferred) {
        await button
          .reply({
            embeds: [wildMessageEmbed("The bot couldn't complete this FG role offer.")],
            ephemeral: true,
          })
          .catch(() => undefined);
      }
      answered = true;
    }
    if (answered) {
      collector.stop("answered");
    } else {
      finishing = false;
    }
  });

  collector.on("end", async (_collected, reason) => {
    if (reason !== "time") return;
    await offer
      .edit({
        content: `<@${requester.id}>'s offer of <@&${role.id}> to <@${target.id}> expired without a response.`,
        components: [],
        // Clear the offer embed with the end state, same as endOffer.
        embeds: [],
        // Same rule as the offer itself: explicit users list only,
        // never parse + users (Discord 50035).
        allowedMentions: { users: [target.id] },
      })
      .catch(() => undefined);
  });
}

/**
 * /fg top [timeframe] — the FG leaderboard, Bleed-style: one
 * embed in one reply, "FG Leaderboard", top 10 FG crews by
 * combined messages + voice score in the window, rank badges,
 * each row showing both numbers ("**29** msgs · **12.5h**"),
 * and a plain "Reset in a day / week / month" footer. Daily =
 * today (UTC), weekly = Monday through today, monthly = the 1st
 * through today. Timeframe defaults to daily. Open to everyone,
 * ephemeral. Empty boards say "No activity yet." — there is no
 * error for an empty window. Custom rank emotes (set with
 * /fg board emotes) render verbatim when set for a rank, else
 * the Unicode defaults. The old Statbot board is gone from
 * /fg top: no top-3 lists, no top channels, no sparklines, no
 * "Server Lookback" footer, no all-time top-10 — and the old
 * two-board layout (separate message and voice boards, picked
 * with a `type` option) is gone too: one board shows both.
 * The reply does not auto-refresh; run the command again for
 * fresh numbers.
 */
async function handleTopCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  activity: ActivityStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const timeframe = (interaction.options.getString("timeframe") ??
    "daily") as LeaderboardTimeframe;
  const embed = buildLeaderboardEmbed(
    guild,
    activity,
    Object.keys(settings.fgRoles),
    timeframe,
    Date.now(),
    settings.boardEmotes ?? [],
  );
  await interaction.reply({
    embeds: [embed],
    ephemeral: true,
    allowedMentions: { parse: [] },
  });
}

/** Modal custom id for /fg board emotes: "fg-board-emotes" (one list, no type suffix). */
const FG_BOARD_EMOTES_MODAL_ID = "fg-board-emotes";
/** Text-input custom id inside that modal. */
const FG_BOARD_EMOTES_INPUT_ID = "fg-board-emotes-input";

/**
 * /fg board emotes — opens the custom-rank-emotes modal for the
 * one leaderboard. One paragraph field, prefilled with the current
 * custom emotes, one per line; placeholder explains one emoji per
 * line, 1st–10th place, blank = default, and that a custom emoji
 * must come from a server Wild is in (otherwise it renders as
 * broken text).
 *
 * Admin-gated exactly like /fg board setup. The gate runs BEFORE
 * any response: showModal has to be the interaction's first
 * response, so this cannot defer first like setup/off — an
 * unauthorised caller is silently ignored via requireManageServer.
 */
async function handleBoardEmotesCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  if (!(await requireManageServer(interaction))) return;
  const guild = interaction.guild!;
  // Modals need an interaction: a prefix message has none, so the
  // prefix version (,fg board emotes) cannot open one. The fake
  // interaction has no showModal — reply with a plain note telling
  // the caller to use the slash command instead.
  if (typeof interaction.showModal !== "function") {
    await replyText(
      interaction,
      "Custom rank emotes need a pop-up form — use /fg board emotes instead.",
      false,
    );
    return;
  }
  const settings = store.get(guild.id);
  const current = settings.boardEmotes ?? [];
  const modal = new ModalBuilder()
    .setCustomId(FG_BOARD_EMOTES_MODAL_ID)
    .setTitle("FG Leaderboard Emotes");
  const input = new TextInputBuilder()
    .setCustomId(FG_BOARD_EMOTES_INPUT_ID)
    .setLabel("Emotes (one per line)")
    .setStyle(TextInputStyle.Paragraph)
    .setPlaceholder(
      "One emoji per line, 1st-10th. Blank = default. Custom emoji must be from a server Wild is in.",
    )
    .setRequired(false);
  const prefilled = current.join("\n");
  if (prefilled) input.setValue(prefilled);
  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(input),
  );
  await interaction.showModal(modal);
}

/**
 * Modal submit for /fg board emotes (routed from wild.ts).
 * Validates every line first — each non-blank line must be exactly
 * one emoji (custom `<:name:id>` / `<a:name:id>` or a single
 * Unicode emoji), at most 10 lines — and saves NOTHING when any
 * line is bad: the ephemeral error names the bad line number. An
 * empty field (or all blank lines) resets the list to the
 * defaults. Fewer than 10 lines pad the rest with defaults at
 * render time. On success, an ephemeral confirm; the board picks
 * the new emotes up at the next 30-second refresh.
 */
export async function handleBoardEmotesSubmit(
  interaction: ModalSubmitInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      embeds: [wildMessageEmbed("FG commands are only available inside a server.")],
      ephemeral: true,
    });
    return;
  }
  if (interaction.customId !== FG_BOARD_EMOTES_MODAL_ID) return;
  const value = interaction.fields.getTextInputValue(
    FG_BOARD_EMOTES_INPUT_ID,
  );
  const parsed = parseBoardEmotes(value);
  if (!parsed.ok) {
    await interaction.reply({
      embeds: [
        wildMessageEmbed(
          `Line ${parsed.line} isn't a single emoji. Fix that line and try again — nothing was saved.`,
        ),
      ],
      ephemeral: true,
    });
    return;
  }
  const settings = store.get(guild.id);
  settings.boardEmotes = parsed.emotes;
  try {
    await store.set(guild.id, settings);
  } catch {
    await interaction.reply({
      embeds: [
        wildMessageEmbed("Couldn't save the emotes. Try again."),
      ],
      ephemeral: true,
    });
    return;
  }
  await interaction.reply({
    embeds: [
      wildMessageEmbed(
        parsed.emotes.length === 0
          ? "Leaderboard emotes reset to the defaults."
          : "Leaderboard emotes saved. They'll show on the board at the next refresh.",
      ),
    ],
    ephemeral: true,
  });
}

/**
 * /fg board setup [#channel] [timeframe] / /fg board off — the
 * auto-posted leaderboard (Bleed's automation, minimal version:
 * one message, weekly by default). Admin-gated exactly like /fg
 * base: owner, staff admin role, or literal Manage Server.
 * Unauthorised callers are silently ignored. Setup posts the board
 * as one public message in the given channel (or this channel),
 * stores its id and timeframe, and turns the 30-second refresh
 * on; re-running setup in another channel, or with a different
 * timeframe, moves the board. No timeframe on re-setup keeps the
 * stored one (weekly when nothing is stored). Off stops the
 * refresh and leaves the posted message in place. Posting can take
 * longer than Discord's 3-second slash window — defer first
 * (slash), reply by edit. The prefix adapter answers the defer
 * immediately with a "Checking…" message and edits it with the
 * result, so prefix users see something instantly too.
 */
async function handleBoardCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  activity: ActivityStore,
): Promise<void> {
  if (!(await requireManageServer(interaction))) return;
  const guild = interaction.guild!;
  const action = interaction.options.getSubcommand();
  // The emotes modal must be the interaction's first response, so
  // it branches off before the defer below.
  if (action === "emotes") {
    await handleBoardEmotesCommand(interaction, store);
    return;
  }
  let deferred = false;
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply({ ephemeral: true });
    deferred = true;
  }
  const boardReply = async (
    content: string,
    isError = false,
  ): Promise<void> => {
    if (deferred) {
      if (isError) {
        await interaction.followUp({
          embeds: [wildMessageEmbed(content)],
          ephemeral: true,
          [WILD_ERROR_REPLY]: true,
        } as Parameters<ChatInputCommandInteraction["followUp"]>[0]);
      } else {
        await interaction.editReply({ embeds: [wildMessageEmbed(content)] });
      }
    } else {
      await replyText(interaction, content, isError);
    }
  };

  if (action === "off") {
    await disableFgBoards(store, guild.id);
    await boardReply(
      "FG leaderboard is off. The posted board was left in place.",
      false,
    );
    return;
  }
  if (action === "setup") {
    const channel = interaction.options.getChannel("channel");
    const channelId = channel ? channel.id : (interaction.channelId ?? null);
    if (!channelId) {
      await boardReply("Pick a channel: /fg board setup #channel.", true);
      return;
    }
    // No timeframe on the command keeps the stored one — weekly
    // when nothing is stored (configs from before the timeframe
    // existed, and the user's live board, all become weekly).
    const settings = store.get(guild.id);
    const timeframe = (interaction.options.getString("timeframe") ??
      settings.fgBoardTimeframe ??
      "weekly") as LeaderboardTimeframe;
    const result = await setupFgBoards(
      guild,
      store,
      activity,
      channelId,
      timeframe,
    );
    if (!result.ok) {
      await boardReply(result.error ?? "Setup couldn't run.", true);
      return;
    }
    await boardReply(
      `FG leaderboard posted in <#${result.channelId}> — ${timeframe}, refreshing every 30 seconds.`,
      false,
    );
    return;
  }
  await boardReply("Use /help fg to see FG commands.", true);
}

/**
 * /fg me [@user] — a small, sleek personal activity card, three
 * pages, one per window: page 1 = 1d, page 2 = 7d, page 3 = 14d.
 * Prev/Next buttons flip pages (help-pager pattern, caller-only
 * clicks, buttons disable after 5 minutes and leave the last
 * page visible). Each page shows ONLY that window: Messages,
 * Voice Activity, and Rank in crew.
 * No argument = your own card; with @user = that person's card.
 * Messages and voice are per-person across all their FG roles
 * (one person, one count); the FG role shown and the rank inside
 * the crew stay tied to the crew their activity credits (their
 * main FG role). Plain names, no pings. Open to everyone; a person
 * with no FG role gets the plain error — there is nothing to track
 * for them.
 *
 * Cut from the old Statbot-style card: the sparklines/charts,
 * Top Channels, Created On / Joined On, the "Server Lookback"
 * footer, and the Server Ranks — the page itself says the window
 * ("1d — Page 1/3"). Header stays as it was: author = the
 * member's server display name, title = their credited FG role
 * name, thumbnail = avatar. Numbers are minimalist: messages
 * comma-separated with correct singular/plural ("1 message",
 * "29 messages"), voice as compact hours ("0h", "2h", "12.5h").
 */
const FG_ME_PAGE_TIMEOUT_MS = 5 * 60 * 1_000;
const FG_ME_BUTTON_PREFIX = "fg-me:";
const FG_ME_WINDOWS = [
  { days: 1, label: "1d" },
  { days: 7, label: "7d" },
  { days: 14, label: "14d" },
] as const;

/** The Prev/Next row for one /fg me page; disabled once the pager times out. */
function buildMePageButtons(
  page: number,
  ownerId: string,
  disabled = false,
): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();
  if (page > 0) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${FG_ME_BUTTON_PREFIX}${ownerId}:prev`)
        .setLabel("Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled),
    );
  }
  if (page < FG_ME_WINDOWS.length - 1) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`${FG_ME_BUTTON_PREFIX}${ownerId}:next`)
        .setLabel("Next")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(disabled),
    );
  }
  return row;
}

/** Parse an /fg me pager button: its owner and direction. */
function parseMePageButton(
  customId: string,
): { ownerId: string; direction: "prev" | "next" } | null {
  if (!customId.startsWith(FG_ME_BUTTON_PREFIX)) return null;
  const rest = customId.slice(FG_ME_BUTTON_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const direction = rest.slice(separator + 1);
  if (direction !== "prev" && direction !== "next") return null;
  return { ownerId: rest.slice(0, separator), direction };
}

/** One /fg me page: the window's counts and crew rank. */
function buildMePageEmbed(
  roleName: string,
  authorName: string,
  avatarUrl: string | undefined,
  page: number,
  stats: { messages: number; vcSeconds: number },
  crewRank: { rank: number; of: number } | null,
): EmbedBuilder {
  const window = FG_ME_WINDOWS[page];
  const fields: WildField[] = [
    { name: "Messages", value: formatMessageCount(stats.messages) },
    { name: "Voice Activity", value: formatHoursCompact(stats.vcSeconds) },
    {
      name: "Rank in crew",
      value: crewRank ? `#${crewRank.rank} of ${crewRank.of}` : "Not ranked yet",
    },
  ];
  return wildFieldEmbed(roleName, fields, undefined, {
    authorName,
    thumbnailUrl: avatarUrl,
    footerText: `${window.label} — Page ${page + 1}/${FG_ME_WINDOWS.length}`,
  });
}

async function handleMeCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  activity: ActivityStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const targetUser = interaction.options.getUser("member", false);
  const targetId = targetUser?.id ?? interaction.user.id;
  const isSelf = targetId === interaction.user.id;
  const target = await fetchMemberFresh(guild, targetId);
  if (!target) {
    await replyText(
      interaction,
      isSelf
        ? "You need to be a member of this server first."
        : "That person must be a member of this server first.",
    );
    return;
  }
  // The board shows the role the member's activity credits: their
  // main FG role (see resolveMainFgRole) — the same rule the tracker
  // uses, so the board and the stats never disagree.
  const roleId = creditedFgRoleId(target, settings);
  if (!roleId) {
    await replyText(
      interaction,
      isSelf
        ? "You don't have an FG role yet — ask an admin or whitelisted member to create one for you."
        : "They don't have an FG role to track.",
    );
    return;
  }
  const role = guild.roles.cache.get(roleId);
  const roleName = role
    ? roleDisplayName(role)
    : `Deleted role \`${roleId}\``;
  const now = Date.now();
  const crewRank = activity.getCrewRank(guild.id, roleId, targetId);
  const avatarUrl =
    typeof target.displayAvatarURL === "function"
      ? target.displayAvatarURL()
      : undefined;
  const authorName = memberDisplayName(target);
  // All three pages are computed up front, so flipping pages never
  // re-reads the store mid-pager.
  const pages = FG_ME_WINDOWS.map((window, page) => {
    const dates = rangeDates(now, window.days);
    return buildMePageEmbed(
      roleName,
      authorName,
      avatarUrl,
      page,
      activity.getUserRangeStatsAllRoles(guild.id, targetId, dates),
      crewRank,
    );
  });
  let currentPage = 0;
  await interaction.reply({
    embeds: [pages[currentPage]],
    components: [buildMePageButtons(currentPage, interaction.user.id)],
    ephemeral: true,
    allowedMentions: { parse: [] },
    // Paged card with a live collector: never auto-delete.
    [WILD_KEEP_REPLY]: true,
  } as Parameters<ChatInputCommandInteraction["reply"]>[0]);

  // Greed-style navigation: buttons live for 5 minutes, then
  // disable, leaving the last page visible. Best-effort only —
  // test doubles and channels without a fetchable reply simply
  // skip the collector (the first page stays up).
  let message: Message | null = null;
  try {
    const fetched = await interaction.fetchReply();
    if (
      fetched &&
      typeof (fetched as Message).createMessageComponentCollector === "function"
    ) {
      message = fetched as Message;
    }
  } catch {
    message = null;
  }
  if (!message) return;

  const collector = message.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: FG_ME_PAGE_TIMEOUT_MS,
  });
  collector.on("collect", async (button) => {
    const parsed = parseMePageButton(button.customId);
    if (!parsed) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    if (button.user.id !== parsed.ownerId) {
      await button
        .reply({
          embeds: [wildMessageEmbed("This board isn't for you.")],
          ephemeral: true,
        })
        .catch(() => undefined);
      return;
    }
    const nextPage =
      parsed.direction === "next"
        ? Math.min(currentPage + 1, pages.length - 1)
        : Math.max(currentPage - 1, 0);
    if (nextPage === currentPage) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    currentPage = nextPage;
    await button
      .update({
        embeds: [pages[currentPage]],
        components: [buildMePageButtons(currentPage, parsed.ownerId)],
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
  });
  collector.on("end", async (_collected, reason) => {
    if (reason !== "time") return;
    await message
      ?.edit({
        components: [buildMePageButtons(currentPage, interaction.user.id, true)],
      })
      .catch(() => undefined);
  });
}

/**
 * /fg main <name> — switch your main FG role, the crew your stats
 * count toward. The name must match an FG role exactly (case
 * insensitive). The caller must hold the role. A Yes/No confirmation
 * explains that future messages and VC time count toward the new
 * role, and the old role's points stay with the old role — points
 * never move. Only the caller may click. Same Yes/No pattern as the
 * /fg remove confirmation.
 */
async function handleMainCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
): Promise<void> {
  const guild = interaction.guild!;
  const settings = store.get(guild.id);
  const input = (interaction.options.getString("name", true) ?? "").trim();
  if (!input) {
    await replyText(interaction, "Say which FG role to main: /fg main <name>.");
    return;
  }
  const matches = Object.keys(settings.fgRoles)
    .map((roleId) => guild.roles.cache.get(roleId))
    .filter((role): role is Role => Boolean(role))
    .filter((role) => role.name.toLowerCase() === input.toLowerCase());
  if (matches.length === 0) {
    await replyText(
      interaction,
      `No FG role called "${input}" — check the name and try again.`,
    );
    return;
  }
  if (matches.length > 1) {
    await replyText(
      interaction,
      `More than one FG role is called "${input}": ${matches.map((role) => roleDisplayName(role)).join(", ")}. Give a clearer name.`,
    );
    return;
  }
  const role = matches[0];
  const member = await fetchMemberFresh(guild, interaction.user.id);
  if (!member) {
    await replyText(interaction, "You need to be a member of this server first.");
    return;
  }
  if (!member.roles.cache.has(role.id)) {
    await replyText(
      interaction,
      `You don't hold ${roleDisplayName(role)} — you can only main an FG role you have.`,
    );
    return;
  }
  const resolved = resolveMainFgRole(member, settings);
  const currentRoleId = resolved.roleId;
  if (currentRoleId === role.id) {
    // Already their main in effect — repair the stored main if it
    // was stale, silently.
    if ((settings.fgMains?.[interaction.user.id] ?? null) !== role.id) {
      const next = store.get(guild.id);
      next.fgMains[interaction.user.id] = role.id;
      await store.set(guild.id, next).catch(() => undefined);
    }
    await replyText(
      interaction,
      `${roleDisplayName(role)} is already your main FG role.`,
      false,
    );
    return;
  }
  const currentRole = currentRoleId
    ? guild.roles.cache.get(currentRoleId)
    : null;
  const currentName = currentRole
    ? roleDisplayName(currentRole)
    : "your FG role";
  await interaction.reply({
    embeds: [
      wildEmbed(
        "Switch main FG role",
        `Make ${roleDisplayName(role)} your main FG role?\nYour messages and VC time will count toward ${roleDisplayName(role)} from now on. ${currentName}'s points stay with ${currentName} — points never move.`,
      ),
    ],
    components: [buildDecisionButtons("fg-main")],
    ephemeral: true,
    allowedMentions: { parse: [] },
    // Confirmation with a live collector: never auto-delete.
    [WILD_KEEP_REPLY]: true,
  } as Parameters<ChatInputCommandInteraction["reply"]>[0]);
  // Best-effort only: if the reply can't be fetched, there is no
  // message to attach the collector to (same pattern as /fg remove).
  let confirm: Message | null = null;
  try {
    confirm = await interaction.fetchReply();
  } catch {
    confirm = null;
  }
  if (!confirm) return;
  const collector = confirm.createMessageComponentCollector({
    componentType: ComponentType.Button,
    time: SHARE_TIMEOUT_MS,
  });

  let finishing = false;
  collector.on("collect", async (button) => {
    if (button.customId !== "fg-main:yes" && button.customId !== "fg-main:no") {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    if (button.user.id !== interaction.user.id) {
      await button
        .reply({
          embeds: [wildMessageEmbed("This confirmation isn't for you.")],
          ephemeral: true,
        })
        .catch(() => undefined);
      return;
    }
    if (finishing) {
      await button.deferUpdate().catch(() => undefined);
      return;
    }
    finishing = true;
    try {
      if (button.customId === "fg-main:no") {
        await button.update({
          embeds: [
            wildMessageEmbed(
              `Nothing changed — your main FG role is still ${currentName}.`,
            ),
          ],
          components: [],
          allowedMentions: { parse: [] },
        });
      } else {
        // Re-check at click time: they may have dropped the role
        // since the confirm went out.
        const freshMember = await fetchMemberFresh(guild, interaction.user.id);
        if (!freshMember || !freshMember.roles.cache.has(role.id)) {
          await button.update({
            embeds: [
              wildMessageEmbed(
                `You don't hold ${roleDisplayName(role)} anymore, so your main didn't change.`,
              ),
            ],
            components: [],
            allowedMentions: { parse: [] },
          });
        } else {
          const next = store.get(guild.id);
          next.fgMains[interaction.user.id] = role.id;
          try {
            await store.set(guild.id, next);
            await button.update({
              embeds: [
                wildMessageEmbed(
                  `Your main FG role is now ${roleDisplayName(role)}. Your stats count toward ${roleDisplayName(role)}.`,
                ),
              ],
              components: [],
              allowedMentions: { parse: [] },
            });
          } catch {
            await button.update({
              embeds: [
                wildMessageEmbed("The bot couldn't save that change. Try again."),
              ],
              components: [],
              allowedMentions: { parse: [] },
            });
          }
        }
      }
    } catch {
      if (!button.replied && !button.deferred) {
        await button
          .reply({
            embeds: [wildMessageEmbed("The bot couldn't finish that.")],
            ephemeral: true,
          })
          .catch(() => undefined);
      }
    }
    collector.stop("answered");
  });

  collector.on("end", async (_collected, reason) => {
    if (reason !== "time") return;
    await confirm
      .edit({
        embeds: [
          wildMessageEmbed(
            `Main switch expired — your main FG role is still ${currentName}.`,
          ),
        ],
        components: [buildDecisionButtons("fg-main", true)],
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
  });
}

/** One-line summary of a rotation, for the reply. Plain names, no pings. */
function vcRotationSummary(result: FgVcRotationResult): string {
  const lines = ["FG voice channels rotated."];
  const names = (changes: Array<{ roleName: string }>) =>
    changes.map((change) => change.roleName).join(", ");
  if (result.created.length > 0) lines.push(`Created: ${names(result.created)}`);
  if (result.deleted.length > 0) lines.push(`Removed: ${names(result.deleted)}`);
  if (result.renamed.length > 0) lines.push(`Renamed: ${names(result.renamed)}`);
  if (result.updated.length > 0) {
    lines.push(`Visibility fixed: ${names(result.updated)}`);
  }
  if (result.skipped.length > 0) {
    lines.push(
      `Skipped: ${result.skipped.map((entry) => `${entry.roleName} (${entry.reason})`).join(", ")}`,
    );
  }
  if (
    result.created.length === 0 &&
    result.deleted.length === 0 &&
    result.renamed.length === 0 &&
    result.updated.length === 0 &&
    result.skipped.length === 0
  ) {
    // "No changes" has two very different meanings: nothing to do
    // because no FG role has activity, or nothing to do because the
    // channels already match the top 7. The rotation reports how
    // many crews had activity, so the reply says which one it is.
    lines.push(
      (result.topCount ?? 0) > 0
        ? "No changes — the voice channels already match the top 7."
        : "No changes — no FG role has activity in the last 7 days.",
    );
  }
  return lines.join("\n");
}

function vcSetupSummary(result: FgVcSetupResult): string {
  const lines = [
    `FG voice channels are on in ${result.categoryName ?? "FG VCs"}. The top 7 FG roles by last-7-days activity get a voice channel, re-decided weekly.`,
  ];
  lines.push(
    result.cleaned.length > 0
      ? `Cleaned up: ${result.cleaned.join(", ")}`
      : "Cleaned up: nothing — no voice channels were named after an FG role.",
  );
  if (result.rotation) lines.push(vcRotationSummary(result.rotation));
  return lines.join("\n");
}

async function handleVcCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  activity: ActivityStore,
): Promise<void> {
  // Admin-gated exactly like /fg base: owner, staff admin role, or
  // literal Manage Server. Unauthorised callers are silently ignored.
  if (!(await requireManageServer(interaction))) return;
  const guild = interaction.guild!;
  const action = interaction.options.getSubcommand();
  // Creating/deleting channels can take longer than Discord's
  // 3-second slash window — defer first (slash), reply by edit.
  // The prefix adapter answers the defer immediately with a
  // "Checking…" message and edits it with the result, so prefix
  // users see something instantly too.
  let deferred = false;
  if (typeof interaction.deferReply === "function") {
    await interaction.deferReply({ ephemeral: true });
    deferred = true;
  }
  const vcReply = async (content: string, isError = false): Promise<void> => {
    if (deferred) {
      if (isError) {
        await interaction.followUp({
          embeds: [wildMessageEmbed(content)],
          ephemeral: true,
          [WILD_ERROR_REPLY]: true,
        } as Parameters<ChatInputCommandInteraction["followUp"]>[0]);
      } else {
        await interaction.editReply({ embeds: [wildMessageEmbed(content)] });
      }
    } else {
      await replyText(interaction, content, isError);
    }
  };

  if (action === "off") {
    await disableFgVcs(store, guild.id);
    await vcReply(
      "Weekly FG voice channel rotation is off. The existing voice channels were left in place.",
      false,
    );
    return;
  }
  if (action === "rotate") {
    const result = await rotateFgVcs(guild, store, activity);
    if (!result.ok) {
      await vcReply(result.error ?? "The rotation couldn't run.", true);
      return;
    }
    await vcReply(vcRotationSummary(result), false);
    return;
  }
  if (action === "setup") {
    const category = interaction.options.getChannel("category");
    const result = await setupFgVcs(
      guild,
      store,
      activity,
      category ? category.id : null,
    );
    if (!result.ok) {
      await vcReply(result.error ?? "Setup couldn't run.", true);
      return;
    }
    await vcReply(vcSetupSummary(result), false);
    return;
  }
  await vcReply("Use /help fg to see FG commands.", true);
}

export async function handleFgCommand(
  interaction: ChatInputCommandInteraction,
  store: ConfigStore,
  activity: ActivityStore = new ActivityStore(),
): Promise<void> {
  if (interaction.commandName !== "fg") return;
  if (!interaction.guild) {
    await replyText(interaction, "FG commands are only available inside a server.");
    return;
  }

  const group = interaction.options.getSubcommandGroup(false);
  const action = interaction.options.getSubcommand();
  if (group === "auth") {
    await handleAuthCommand(interaction, store, action);
    return;
  }
  if (group === "vc") {
    await handleVcCommand(interaction, store, activity);
    return;
  }
  if (group === "board") {
    await handleBoardCommand(interaction, store, activity);
    return;
  }
  switch (action) {
    case "base":
      await handleBaseCommand(interaction, store);
      return;
    case "color":
      await handleColorCommand(interaction, store);
      return;
    case "create":
      await handleCreateCommand(interaction, store);
      return;
    case "add":
      await handleAddCommand(interaction, store);
      return;
    case "rename":
      await handleRenameCommand(interaction, store);
      return;
    case "icon":
      await handleIconCommand(interaction, store);
      return;
    case "remove":
      await handleRemoveCommand(interaction, store);
      return;
    case "drop":
      await handleDropCommand(interaction, store);
      return;
    case "members":
      await handleMembersCommand(interaction, store);
      return;
    case "list":
      await handleListCommand(interaction, store);
      return;
    case "cleanup":
      await handleCleanupCommand(interaction, store);
      return;
    case "share":
      await handleShareCommand(interaction, store);
      return;
    case "kick":
      await handleKickCommand(interaction, store);
      return;
    case "top":
      await handleTopCommand(interaction, store, activity);
      return;
    case "me":
      await handleMeCommand(interaction, store, activity);
      return;
    case "main":
      await handleMainCommand(interaction, store);
      return;
    default:
      await replyText(interaction, "Use /help fg to see FG commands.");
  }
}
