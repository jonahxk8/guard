import { Collection, Guild, GuildMember } from "discord.js";
import { FgRoleAccess, GuildSettings } from "./config-store.js";

/**
 * Fetch a guild member fresh from the Discord API, bypassing the cache.
 *
 * This matters: `guild.members.fetch(id)` without `force: true` returns
 * the cached member when one exists (discord.js `GuildMemberManager`
 * `_fetchSingle` returns the cache entry with no API call), and the bot
 * does NOT subscribe to the GuildMembers intent, so it never receives
 * `GuildMemberUpdate` events — a cached member's roles and permissions
 * are frozen from the moment the member was first cached until the bot
 * restarts. A member who HAD a staff admin role when cached still looks
 * like an admin after it is removed, and the guard would let their
 * grants stand. Every authorisation decision must use this helper, never
 * a plain fetch and never a cached member. Returns null when the member
 * cannot be fetched: callers treat that as "not authorised" (fail closed).
 */
export async function fetchMemberFresh(
  guild: Guild,
  userId: string,
): Promise<GuildMember | null> {
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    return (member as GuildMember | null) ?? null;
  } catch {
    return null;
  }
}

/**
 * List every member of a guild over REST, 1000 per page.
 *
 * This is the only correct way to enumerate a guild's members here:
 * `guild.members.fetch()` with no arguments does NOT use REST — it
 * sends a gateway RequestGuildMembers and waits for member chunks,
 * which Discord only dispatches when the bot subscribes to the Guild
 * Members privileged intent. This bot does not request that intent, so
 * the gateway fetch hangs until its 120-second timeout and fails —
 * which is exactly how /fg members ended up reporting "Nobody holds
 * the role" for a role people actually hold. The REST list endpoint
 * needs no privileged intent, so it works with the intents the bot
 * has. Returns null when a page fails: callers must treat null as
 * "could not list members", never as "nobody holds the role".
 */
export async function listAllGuildMembers(
  guild: Guild,
): Promise<Collection<string, GuildMember> | null> {
  // Defensive: a manager without list (older discord.js, a test
  // double) cannot enumerate members at all.
  if (typeof guild.members.list !== "function") return null;
  const all = new Collection<string, GuildMember>();
  let after: string | undefined;
  for (;;) {
    const page = await guild.members
      .list({ limit: 1000, after })
      .catch(() => null);
    if (!page) return null;
    let lastId: string | undefined;
    for (const [id, member] of page) {
      all.set(id, member);
      lastId = id;
    }
    if (page.size < 1000) break;
    after = lastId;
  }
  return all;
}

/**
 * Fetch the bot's own member fresh from the API. Same staleness problem
 * as `fetchMemberFresh`: `guild.members.me` is cached. On API failure,
 * fall back to the cached member — this only feeds hierarchy checks
 * (can the bot manage a role), never an authorisation decision about
 * another member.
 */
export async function fetchBotMemberFresh(
  guild: Guild,
): Promise<GuildMember | null> {
  try {
    const member = await guild.members.fetchMe({ force: true });
    return (member as GuildMember | null) ?? guild.members.me ?? null;
  } catch {
    return guild.members.me ?? null;
  }
}

export function memberMatchesWhitelist(
  member: GuildMember,
  userIds: string[],
  roleIds: string[],
): boolean {
  return (
    userIds.includes(member.id) ||
    member.roles.cache.some((role) => roleIds.includes(role.id))
  );
}

export function isFgStaff(member: GuildMember, settings: GuildSettings): boolean {
  return memberMatchesWhitelist(
    member,
    settings.fgStaffUserIds,
    settings.fgStaffRoleIds,
  );
}

/**
 * The staff admin role, by role ID. This is the user's staff role,
 * baked into the bot: a member holding it is a bot admin in every
 * server where the role exists. In a server without this role, only
 * the server owner is a bot admin. The Discord Administrator
 * permission alone grants NOTHING — a member with Administrator but
 * no admin role (and not the owner) is an ordinary member. There is
 * no command to change this list (a future option).
 */
export const ADMIN_ROLE_IDS: readonly string[] = [
  "1572935769931255808",
];

/**
 * Whitelist entries baked into the bot, the same way ADMIN_ROLE_IDS
 * is. The user asked for these two to be coded in (2026-12-01)
 * instead of relying on the live /whitelist command: user
 * 763299524789141525 (1umk) and role 1574497192390033438. They count
 * as whitelisted in EVERY server the bot is in, survive any change
 * to the saved config, and can only be removed by a code change plus
 * a push. /whitelist in Discord still works for everything else.
 * Removing one of these ids from the saved config removes nothing:
 * every check below goes through the effective lists, never the raw
 * config lists.
 */
export const BUILT_IN_WHITELIST_USER_IDS: readonly string[] = [
  "763299524789141525",
];

export const BUILT_IN_WHITELIST_ROLE_IDS: readonly string[] = [
  "1574497192390033438",
];

export function isBuiltInWhitelistedUser(userId: string): boolean {
  return BUILT_IN_WHITELIST_USER_IDS.includes(userId);
}

export function isBuiltInWhitelistedRole(roleId: string): boolean {
  return BUILT_IN_WHITELIST_ROLE_IDS.includes(roleId);
}

/**
 * The whitelist as the bot actually enforces it: the saved config
 * lists plus the built-in entries, de-duplicated. Every access
 * check in the bot must use these (or isWhitelisted, which does)
 * instead of reading settings.allowedUserIds / allowedRoleIds
 * directly — that is how a coded-in entry survives being removed
 * from the config, and how it counts in the guard's id-only fast
 * path as well as in the member-based checks.
 */
export function effectiveWhitelistUserIds(
  settings: GuildSettings,
): string[] {
  return [...new Set([...settings.allowedUserIds, ...BUILT_IN_WHITELIST_USER_IDS])];
}

export function effectiveWhitelistRoleIds(
  settings: GuildSettings,
): string[] {
  return [...new Set([...settings.allowedRoleIds, ...BUILT_IN_WHITELIST_ROLE_IDS])];
}

/**
 * Server owner OR a holder of the staff admin role.
 * Admin-role holders can use the bot fully, exactly like the server
 * owner. Tolerant of partial/mock members: a member whose roles cannot
 * be read is not an admin unless their id is the owner's.
 */
export function isBotAdmin(
  member: GuildMember | null | undefined,
  ownerId: string | null | undefined,
): boolean {
  if (!member) return false;
  if (ownerId && member.id === ownerId) return true;
  const cache = (
    member as unknown as {
      roles?: { cache?: { some?: unknown; has?: unknown } };
    }
  ).roles?.cache;
  if (!cache) return false;
  try {
    if (typeof cache.some === "function") {
      return (cache.some as (predicate: (role: { id: string }) => boolean) => boolean)(
        (role) => ADMIN_ROLE_IDS.includes(role.id),
      );
    }
    if (typeof cache.has === "function") {
      return ADMIN_ROLE_IDS.some((id) =>
        (cache.has as (roleId: string) => boolean)(id),
      );
    }
  } catch {
    return false;
  }
  return false;
}

/** Whitelisted directly, or via a whitelisted role, or legacy FG staff. */
export function isWhitelisted(member: GuildMember, settings: GuildSettings): boolean {
  return (
    memberMatchesWhitelist(
      member,
      effectiveWhitelistUserIds(settings),
      effectiveWhitelistRoleIds(settings),
    ) || isFgStaff(member, settings)
  );
}

/**
 * Can this member share an FG role? Authorised when they own the FG
 * role, are whitelisted (user or role), or are listed in that role's
 * fgRoleSharers (shared with by staff, or authed by the FG owner).
 * Holding the role alone is NOT enough, and the server owner is
 * handled by callers (owner bypasses the guard). Auth is permission
 * to share only — an authed member need not hold the role at all.
 * The old /fg assign lists are still read here for backwards
 * compatibility: anyone listed there can share too.
 *
 * One rule overrides everything else: an FG owner can only ever
 * share their OWN role. If they own a different FG role, they share
 * nothing else — even when whitelisted or listed in this role's
 * sharers. (A stale listing from before this rule still sits in the
 * settings; it grants nothing here, and /fg cleanup prunes it.)
 */
export function isFgSharer(
  member: GuildMember,
  roleId: string,
  settings: GuildSettings,
): boolean {
  if (settings.fgRoleOwners[roleId] === member.id) return true;
  if (Object.values(settings.fgRoleOwners ?? {}).includes(member.id)) {
    return false;
  }
  if (isWhitelisted(member, settings)) return true;
  return (settings.fgRoleSharers[roleId] ?? []).includes(member.id);
}

/**
 * Can this member authorise others to share an FG role? The FG role's
 * owner, a whitelisted member, or the server owner (handled by callers).
 */
export function canAuthFgRole(
  member: GuildMember,
  roleId: string,
  settings: GuildSettings,
): boolean {
  return (
    settings.fgRoleOwners[roleId] === member.id ||
    isWhitelisted(member, settings)
  );
}

export function canAssignFgRole(
  member: GuildMember,
  roleId: string,
  settings: GuildSettings,
): boolean {
  const access = settings.fgRoles[roleId];
  return (
    Boolean(access) &&
    (isFgStaff(member, settings) ||
      memberMatchesWhitelist(
        member,
        access.assignUserIds,
        access.assignRoleIds,
      ))
  );
}

export function canShareFgRole(
  member: GuildMember,
  roleId: string,
  access: FgRoleAccess | undefined,
): boolean {
  return Boolean(
    access &&
      member.roles.cache.has(roleId) &&
      memberMatchesWhitelist(
        member,
        access.shareUserIds,
        access.shareRoleIds,
      ),
  );
}
