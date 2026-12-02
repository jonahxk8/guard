import {
  ChannelType,
  Client,
  Guild,
  PermissionFlagsBits,
} from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import {
  ActivityStore,
  rangeDates,
  type CrewTotals,
} from "./activity.js";
import { ADMIN_ROLE_IDS } from "./authorization.js";
import { wildFieldEmbed } from "./embeds.js";
import { sendLog } from "./role-guard.js";
import { describeDiscordError } from "./reply.js";

/**
 * FG voice channels: only the most active FG crews get a custom
 * voice channel, re-decided weekly from activity tracking.
 *
 * Rules (the user's words, purely rank-based — occupancy plays NO
 * role anywhere):
 * - Top 7 FG roles by last-7-days score get a VC, named exactly
 *   after the role. A top-7 VC is NEVER deleted for being empty;
 *   it stays until the role drops out of the top 7.
 * - A role outside the top 7 loses its VC on rotation, occupied
 *   or not. Anyone sitting in a deleted VC gets disconnected.
 * - /fg vc setup also deletes every voice channel named after an
 *   FG role (case-insensitive), occupied or not — the pile of
 *   hand-made VCs is cleared before the rotation starts. Channels
 *   the rotation itself manages are left alone (the rotation owns
 *   them); anything else named after an FG role goes.
 * - A VC is matched to its role by stored channel id, not by name,
 *   so renaming a role renames its VC on the next rotation.
 * - Visibility: everyone can SEE a rotation VC and who's in it,
 *   but only holders (and staff admins) can join — @everyone gets
 *   View Channel allowed and Connect explicitly denied (the deny
 *   must be explicit: a neutral Connect would still let @everyone
 *   join through the server-wide base permission). On rotation the
 *   bot also fixes the overwrites on channels it already manages,
 *   so a VC made under the old hidden rule becomes visible on the
 *   next rotation instead of staying hidden.
 * - Only channels in fgVcChannels are ever deleted by the rotation.
 *   The bot never deletes a channel it did not create for this
 *   feature, except the setup cleanup above.
 */

export const FG_VC_TOP_COUNT = 7;
export const FG_VC_ROTATION_INTERVAL_MS = 7 * 24 * 60 * 60 * 1_000;
export const FG_VC_CATEGORY_NAME = "FG VCs";
/** How often the bot checks whether a guild's FG VC rotation is due. */
export const FG_VC_CHECK_INTERVAL_MS = 60 * 60 * 1_000;
/** Last 7 days, same window as /fg me's "Last 7 days" card. */
export const FG_VC_WINDOW_DAYS = 7;

export interface FgVcChange {
  roleId: string;
  roleName: string;
  channelId?: string;
}

export interface FgVcRotationResult {
  ok: boolean;
  /** Plain error when the rotation could not run at all. */
  error?: string;
  created: FgVcChange[];
  deleted: FgVcChange[];
  renamed: FgVcChange[];
  /** Managed VCs whose overwrites were fixed to the current rule. */
  updated: FgVcChange[];
  /** Roles the rotation could not handle (create/rename/delete failed). */
  skipped: Array<{ roleId: string; roleName: string; reason: string }>;
  /**
   * How many FG crews had activity in the last 7 days (the top 7
   * list's length). The rotation summary uses it to tell "no FG role
   * has activity" apart from "the channels already match the top 7".
   */
  topCount?: number;
}

export interface FgVcSetupResult {
  ok: boolean;
  /** Plain error when setup could not run at all. */
  error?: string;
  categoryId: string | null;
  categoryName: string | null;
  /** Names of the pre-existing VCs the setup cleanup deleted. */
  cleaned: string[];
  rotation: FgVcRotationResult | null;
}

/** Top FG crews by last-7-days score. Only crews with score > 0. */
export function rankWeeklyFgCrews(
  activity: ActivityStore,
  guildId: string,
  settings: GuildSettings,
  nowMs: number,
): CrewTotals[] {
  return activity.getTopCrewsInRange(
    guildId,
    Object.keys(settings.fgRoles),
    FG_VC_TOP_COUNT,
    rangeDates(nowMs, FG_VC_WINDOW_DAYS),
  );
}

/** Is a rotation due for this guild right now? */
export function isFgVcRotationDue(
  settings: GuildSettings,
  nowMs: number,
): boolean {
  if (!settings.fgVcEnabled) return false;
  if (settings.fgVcLastRotationMs === null) return true;
  return nowMs - settings.fgVcLastRotationMs >= FG_VC_ROTATION_INTERVAL_MS;
}

function logVcWarning(message: string, error: unknown): void {
  console.error("[wild] FG voice channels:", message, describeDiscordError(error));
}

/** Does the bot have Manage Channels in this guild? */
async function botCanManageChannels(guild: Guild): Promise<boolean> {
  const botMember =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!botMember) return false;
  try {
    return botMember.permissions.has(PermissionFlagsBits.ManageChannels);
  } catch {
    return false;
  }
}

/** The overwrites every FG voice channel must have, per target id. */
interface FgVcOverwriteSpec {
  id: string;
  allow: bigint[];
  deny: bigint[];
}

/**
 * Permission overwrites for an FG voice channel: @everyone can see
 * the channel and who's in it but cannot join — View Channel
 * allowed, Connect EXPLICITLY denied (a neutral Connect would still
 * let @everyone join through the server-wide base permission). The
 * FG role can view, connect, and speak; each staff admin role that
 * actually exists in this server can view and connect. (An overwrite
 * for a role that does not exist would make Discord reject the whole
 * create, so admin roles are filtered to ones in the role cache.)
 * Used both when creating a channel and when fixing an existing
 * managed channel's overwrites on rotation.
 */
function desiredFgVcOverwrites(guild: Guild, roleId: string): FgVcOverwriteSpec[] {
  const overwrites: FgVcOverwriteSpec[] = [
    {
      id: guild.roles.everyone.id,
      allow: [PermissionFlagsBits.ViewChannel],
      deny: [PermissionFlagsBits.Connect],
    },
    {
      id: roleId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.Connect,
        PermissionFlagsBits.Speak,
      ],
      deny: [],
    },
  ];
  for (const adminRoleId of ADMIN_ROLE_IDS) {
    if (!guild.roles.cache.has(adminRoleId)) continue;
    overwrites.push({
      id: adminRoleId,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
      deny: [],
    });
  }
  return overwrites;
}

/** The bits this rule cares about on any overwrite. */
const FG_VC_RULE_BITS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.Connect,
  PermissionFlagsBits.Speak,
];

/**
 * Fix a managed channel's overwrites to the current rule, editing
 * only the overwrites the rotation owns (@everyone, the FG role,
 * staff admin roles) — any other overwrite on the channel is left
 * alone. Returns true when anything changed. A channel whose
 * overwrites already match is untouched. Never throws: a channel
 * without a permission-overwrites API is left as-is and reported as
 * unchanged, and an edit Discord rejects is rethrown for the caller
 * to record as skipped — the rotation never fails on one channel.
 */
async function ensureFgVcOverwrites(
  channel: unknown,
  guild: Guild,
  roleId: string,
): Promise<boolean> {
  const overwrites = (
    channel as {
      permissionOverwrites?: {
        cache?: { get?: (id: string) => unknown };
        edit?: (
          id: string,
          options: { allow?: bigint[]; deny?: bigint[] },
        ) => Promise<unknown>;
      };
    } | null
  )?.permissionOverwrites;
  if (!overwrites || typeof overwrites.edit !== "function") return false;
  const desired = desiredFgVcOverwrites(guild, roleId);
  let changed = false;
  for (const spec of desired) {
    const current = overwrites.cache?.get?.(spec.id) as
      | {
          allow?: { has?: (bit: bigint) => boolean };
          deny?: { has?: (bit: bigint) => boolean };
        }
      | null
      | undefined;
    // Compare only the bits this rule cares about: the overwrite
    // matches when each rule bit is allowed/denied exactly as the
    // rule says. Anything else on the overwrite is out of scope.
    const matches = (side: "allow" | "deny", wanted: bigint[]): boolean => {
      const field = current?.[side];
      for (const bit of FG_VC_RULE_BITS) {
        const want = wanted.includes(bit);
        const has =
          field && typeof field.has === "function" ? field.has(bit) : false;
        if (want !== has) return false;
      }
      return true;
    };
    if (matches("allow", spec.allow) && matches("deny", spec.deny)) {
      continue;
    }
    await overwrites.edit(spec.id, { allow: spec.allow, deny: spec.deny });
    changed = true;
  }
  return changed;
}

async function logVcChange(
  guild: Guild,
  settings: GuildSettings,
  title: string,
  roleName: string,
): Promise<void> {
  await sendLog(guild, settings, wildFieldEmbed(title, [{ name: "Role", value: roleName }]));
}

/**
 * Run one rotation for a guild: top 7 by last-7-days score get a VC,
 * every other mapped VC is deleted (occupied or not), renamed roles
 * get their VC renamed. A VC deleted by hand is treated as missing
 * and recreated if the role is still top 7. A role deleted from
 * Discord still has its mapped VC deleted (its registration stays —
 * /fg cleanup owns stale registrations). The timestamp advances only
 * when the rotation ran cleanly; a rotation with anything skipped
 * leaves the old timestamp, so the hourly check retries instead of
 * waiting a full week.
 */
export async function rotateFgVcs(
  guild: Guild,
  store: ConfigStore,
  activity: ActivityStore,
  nowMs: number = Date.now(),
): Promise<FgVcRotationResult> {
  const settings = store.get(guild.id);
  const empty: FgVcRotationResult = {
    ok: false,
    created: [],
    deleted: [],
    renamed: [],
    updated: [],
    skipped: [],
  };
  if (!settings.fgVcEnabled) {
    return { ...empty, error: "FG voice channels are not enabled. Run /fg vc setup first." };
  }
  if (!(await botCanManageChannels(guild))) {
    logVcWarning(
      `cannot rotate FG voice channels in server ${guild.id}: bot lacks Manage Channels.`,
      null,
    );
    return {
      ...empty,
      error: "The bot needs the Manage Channels permission to manage FG voice channels.",
    };
  }

  const result: FgVcRotationResult = {
    ok: true,
    created: [],
    deleted: [],
    renamed: [],
    updated: [],
    skipped: [],
    topCount: 0,
  };
  // Drop mappings whose channel is gone (deleted by hand): treated
  // as missing, recreated below when the role is top 7.
  const channels: Record<string, string> = { ...(settings.fgVcChannels ?? {}) };
  for (const [roleId, channelId] of Object.entries(channels)) {
    if (!guild.channels.cache.has(channelId)) {
      delete channels[roleId];
    }
  }

  const top = rankWeeklyFgCrews(activity, guild.id, settings, nowMs);
  const topIds = new Set(top.map((entry) => entry.roleId));
  result.topCount = top.length;

  // Roles that fell out of the top 7 lose their VC, occupied or not.
  for (const [roleId, channelId] of Object.entries(channels)) {
    if (topIds.has(roleId)) continue;
    const channel = guild.channels.cache.get(channelId);
    const role = guild.roles.cache.get(roleId);
    const roleName = role?.name ?? roleId;
    if (!channel || typeof (channel as { delete?: unknown }).delete !== "function") {
      // Already gone (deleted by hand): drop the mapping.
      delete channels[roleId];
      continue;
    }
    try {
      await (channel as { delete: () => Promise<unknown> }).delete();
      delete channels[roleId];
      result.deleted.push({ roleId, roleName, channelId });
      await logVcChange(guild, settings, "FG voice channel removed", roleName);
    } catch (error) {
      // Delete failed: keep the mapping, so the next rotation tries
      // again instead of orphaning the channel.
      logVcWarning(`could not delete FG voice channel for ${roleName}:`, error);
      result.skipped.push({ roleId, roleName, reason: "could not delete its voice channel" });
    }
  }

  // Top 7: rename a VC whose role was renamed, create one that is
  // missing. A top-7 VC is never deleted for being empty.
  const categoryId = settings.fgVcCategoryId ?? undefined;
  for (const entry of top) {
    const role = guild.roles.cache.get(entry.roleId);
    if (!role) {
      // The role is gone from Discord but still has recent activity,
      // so it still ranks in the top 7 — its VC must go with it, or
      // it would survive forever (the fell-out loop above skips
      // anything still in the top 7). The registration itself stays:
      // /fg cleanup owns stale FG roles. When the VC is deleted (or
      // there was none), the rotation handled it — no skipped entry.
      const mappedId = channels[entry.roleId];
      const mapped = mappedId ? guild.channels.cache.get(mappedId) : undefined;
      if (mapped && typeof (mapped as { delete?: unknown }).delete === "function") {
        try {
          await (mapped as { delete: () => Promise<unknown> }).delete();
          delete channels[entry.roleId];
          result.deleted.push({ roleId: entry.roleId, roleName: entry.roleId, channelId: mapped.id });
          await logVcChange(guild, settings, "FG voice channel removed", entry.roleId);
        } catch (error) {
          logVcWarning(`could not delete FG voice channel for deleted role ${entry.roleId}:`, error);
          result.skipped.push({ roleId: entry.roleId, roleName: entry.roleId, reason: "could not delete its voice channel" });
        }
      } else {
        // No channel to delete — just drop the stale mapping.
        delete channels[entry.roleId];
      }
      continue;
    }
    const existingId = channels[entry.roleId];
    const existing = existingId
      ? guild.channels.cache.get(existingId)
      : undefined;
    if (existing) {
      if (existing.name !== role.name) {
        try {
          await (existing as { setName: (name: string) => Promise<unknown> }).setName(role.name);
          result.renamed.push({ roleId: role.id, roleName: role.name, channelId: existing.id });
          await logVcChange(guild, settings, "FG voice channel renamed", role.name);
        } catch (error) {
          logVcWarning(`could not rename FG voice channel for ${role.name}:`, error);
          result.skipped.push({ roleId: role.id, roleName: role.name, reason: "could not rename its voice channel" });
        }
      }
      // Ensure the overwrites match the current rule, so a channel
      // created under the old hidden rule becomes visible on the
      // next rotation instead of staying hidden. A channel that
      // already matches is untouched.
      try {
        const fixed = await ensureFgVcOverwrites(existing, guild, role.id);
        if (fixed) {
          result.updated.push({ roleId: role.id, roleName: role.name, channelId: existing.id });
          await logVcChange(guild, settings, "FG voice channel visibility fixed", role.name);
        }
      } catch (error) {
        logVcWarning(`could not fix FG voice channel overwrites for ${role.name}:`, error);
        result.skipped.push({ roleId: role.id, roleName: role.name, reason: "could not fix its voice channel overwrites" });
      }
      continue;
    }
    try {
      const created = await guild.channels.create({
        name: role.name,
        type: ChannelType.GuildVoice,
        parent: categoryId,
        permissionOverwrites: desiredFgVcOverwrites(guild, role.id),
      });
      channels[role.id] = created.id;
      result.created.push({ roleId: role.id, roleName: role.name, channelId: created.id });
      await logVcChange(guild, settings, "FG voice channel created", role.name);
    } catch (error) {
      logVcWarning(`could not create FG voice channel for ${role.name}:`, error);
      result.skipped.push({ roleId: role.id, roleName: role.name, reason: "could not create its voice channel" });
    }
  }

  await store.set(guild.id, {
    ...settings,
    fgVcChannels: channels,
    // Only advance the schedule when the rotation ran cleanly. A
    // rotation with anything skipped leaves the old timestamp, so
    // the hourly check retries instead of waiting a full week —
    // otherwise one failed channel would stall the rotation for
    // seven days.
    fgVcLastRotationMs:
      result.skipped.length === 0 ? nowMs : settings.fgVcLastRotationMs,
  });
  return result;
}

/**
 * Enable the weekly rotation. If no category is given, reuse the
 * stored one when it still exists, otherwise create a category
 * named "FG VCs". Then the setup cleanup: every voice channel named
 * after an FG role (case-insensitive) that the rotation does not
 * already manage is deleted — occupied or not, anyone sitting in
 * one gets disconnected. The first rotation then runs immediately.
 */
export async function setupFgVcs(
  guild: Guild,
  store: ConfigStore,
  activity: ActivityStore,
  categoryId: string | null,
  nowMs: number = Date.now(),
): Promise<FgVcSetupResult> {
  const settings = store.get(guild.id);
  const failed: FgVcSetupResult = {
    ok: false,
    categoryId: null,
    categoryName: null,
    cleaned: [],
    rotation: null,
  };
  if (!(await botCanManageChannels(guild))) {
    logVcWarning(
      `cannot set up FG voice channels in server ${guild.id}: bot lacks Manage Channels.`,
      null,
    );
    return {
      ...failed,
      error: "The bot needs the Manage Channels permission to manage FG voice channels.",
    };
  }

  let resolvedCategoryId: string | null = null;
  let resolvedCategoryName: string | null = null;
  if (categoryId) {
    const channel = guild.channels.cache.get(categoryId);
    if (!channel || channel.type !== ChannelType.GuildCategory) {
      return { ...failed, error: "That channel isn't a category. Pick a category, or leave it out." };
    }
    resolvedCategoryId = channel.id;
    resolvedCategoryName = channel.name;
  } else if (settings.fgVcCategoryId) {
    const stored = guild.channels.cache.get(settings.fgVcCategoryId);
    if (stored && stored.type === ChannelType.GuildCategory) {
      resolvedCategoryId = stored.id;
      resolvedCategoryName = stored.name;
    }
  }
  if (!resolvedCategoryId) {
    try {
      const created = await guild.channels.create({
        name: FG_VC_CATEGORY_NAME,
        type: ChannelType.GuildCategory,
      });
      resolvedCategoryId = created.id;
      resolvedCategoryName = created.name;
    } catch (error) {
      logVcWarning(`could not create the ${FG_VC_CATEGORY_NAME} category:`, error);
      return { ...failed, error: `The bot couldn't create the ${FG_VC_CATEGORY_NAME} category. Check its permissions and try again.` };
    }
  }

  // Cleanup: every voice channel named after an FG role, occupied or
  // not — except the ones the rotation already manages (those are
  // the rotation's own; the rotation below decides their fate).
  const managedIds = new Set(Object.values(settings.fgVcChannels ?? {}));
  const fgNames = new Set(
    Object.keys(settings.fgRoles)
      .map((roleId) => guild.roles.cache.get(roleId)?.name)
      .filter((name): name is string => typeof name === "string")
      .map((name) => name.toLowerCase()),
  );
  const cleaned: string[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildVoice) continue;
    if (managedIds.has(channel.id)) continue;
    if (!fgNames.has(channel.name.toLowerCase())) continue;
    try {
      await (channel as { delete: () => Promise<unknown> }).delete();
      cleaned.push(channel.name);
    } catch (error) {
      logVcWarning(`could not delete voice channel ${channel.name} during FG VC setup:`, error);
    }
  }

  const enabled: GuildSettings = {
    ...settings,
    fgVcCategoryId: resolvedCategoryId,
    fgVcEnabled: true,
  };
  await store.set(guild.id, enabled);
  const rotation = await rotateFgVcs(guild, store, activity, nowMs);
  return {
    ok: rotation.ok,
    error: rotation.error,
    categoryId: resolvedCategoryId,
    categoryName: resolvedCategoryName,
    cleaned,
    rotation,
  };
}

/** Stop the weekly rotation. Existing VCs are left in place. */
export async function disableFgVcs(
  store: ConfigStore,
  guildId: string,
): Promise<void> {
  const settings = store.get(guildId);
  if (!settings.fgVcEnabled) return;
  await store.set(guildId, { ...settings, fgVcEnabled: false });
}

/**
 * Rotate every guild whose weekly rotation is due. Best-effort per
 * guild: one guild's failure never blocks the others. Called once
 * at startup (for overdue guilds) and once an hour from wild.ts.
 * The timestamp is persisted, so a Railway restart just resumes
 * the hourly check — it never resets the schedule.
 */
export async function rotateDueGuilds(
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
    if (!isFgVcRotationDue(settings, nowMs)) continue;
    await rotateFgVcs(guild, store, activity, nowMs).catch((error: unknown) => {
      logVcWarning(`weekly FG voice channel rotation failed in server ${guild.id}:`, error);
    });
  }
}
