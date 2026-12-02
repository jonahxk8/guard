import {
  AuditLogEvent,
  EmbedBuilder,
  Guild,
  GuildAuditLogsEntry,
  GuildMember,
  PermissionFlagsBits,
  Role,
  TextChannel,
} from "discord.js";
import { ConfigStore, GuildSettings, isBlacklisted } from "./config-store.js";
import {
  memberDisplayName,
  roleDisplayName,
} from "./names.js";
import { wildFieldEmbed } from "./embeds.js";
import { describeDiscordError } from "./reply.js";
import { canAssignFgRole, effectiveWhitelistRoleIds, effectiveWhitelistUserIds, fetchBotMemberFresh, fetchMemberFresh, isBotAdmin, isFgSharer, memberMatchesWhitelist } from "./authorization.js";
import {
  REPEAT_OFFENDER_THRESHOLD,
  getOffenseCount,
  recordOffense,
} from "./offenders.js";

const handledAuditEntryIds = new Set<string>();
const MAX_HANDLED_AUDIT_ENTRIES = 500;

/** A role is dangerous to hand out if it carries the Administrator permission. */
export function isDangerousRole(role: Role): boolean {
  return role.permissions.has(PermissionFlagsBits.Administrator);
}

/**
 * Role IDs the bot cannot manage: it lacks Manage Roles, or its highest role
 * is not above the role. A role the bot cannot see in the cache counts as
 * unmanageable (fail closed). A bot member with no role hierarchy to inspect
 * also counts as unable to manage.
 */
export function getUnmanageableRoleIds(
  guild: Guild,
  botMember: GuildMember | null,
  roleIds: string[],
): string[] {
  if (!botMember) return [...roleIds];
  if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return [...roleIds];
  }
  const highest = botMember.roles?.highest;
  if (!highest || typeof highest.comparePositionTo !== "function") {
    return [...roleIds];
  }
  return roleIds.filter((roleId) => {
    const role = guild.roles.cache.get(roleId);
    return !role || highest.comparePositionTo(role) <= 0;
  });
}

/**
 * The $add role IDs in an audit entry. Only $add is read: a bulk
 * update can both add and remove roles in one entry, and the guard
 * must only ever act on the roles that were ADDED. Defensive about
 * malformed entries — a missing or non-array `changes` (or a bare
 * string ID instead of a role object) yields no roles instead of
 * throwing, so one odd entry can never take the guard down with it
 * and leave the grant standing.
 */
function getAddedRoleIds(entry: GuildAuditLogsEntry): string[] {
  const roleIds = new Set<string>();
  const changes = (entry as { changes?: unknown }).changes;
  if (!Array.isArray(changes)) return [];
  for (const change of changes) {
    if (!change || typeof change !== "object") continue;
    if ((change as { key?: unknown }).key !== "$add") continue;
    const values = (change as { new?: unknown }).new;
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      if (typeof value === "string") {
        roleIds.add(value);
        continue;
      }
      if (
        typeof value === "object" &&
        value !== null &&
        "id" in value &&
        typeof (value as { id?: unknown }).id === "string"
      ) {
        roleIds.add((value as { id: string }).id);
      }
    }
  }
  return [...roleIds];
}

function auditLogCandidates(logs: unknown): GuildAuditLogsEntry[] {
  const entries = (logs as { entries?: unknown } | null)?.entries;
  if (Array.isArray(entries)) return entries as GuildAuditLogsEntry[];
  if (
    entries &&
    typeof (entries as { values?: unknown }).values === "function"
  ) {
    return [...(entries as Map<string, GuildAuditLogsEntry>).values()];
  }
  return [];
}

/** How the executor of an audit entry was established. */
export interface ExecutorVerification {
  /** The executor id, or null when no executor is known anywhere. */
  actorId: string | null;
  /**
   * True when the audit-log read itself failed (missing View Audit
   * Log, network error) — the actor above is then the entry's own
   * executor, uncorroborated. The guard still fails closed on it;
   * the log entry says the audit log could not be read.
   */
  fetchFailed: boolean;
}

/** Corroboration reads this many recent entries: a burst of role
 * activity (an antinuke firing, several grants in one minute) can
 * push the entry being checked out of a 10-entry page. */
const VERIFY_FETCH_LIMIT = 50;

/**
 * One re-read when the entry itself is missing from the first page:
 * Discord's audit-log read path can lag the gateway event that
 * delivered the entry. Only fires when the first page holds no match
 * at all — never on a fetch error, which a retry cannot fix.
 */
const VERIFY_RETRY_MS = 500;

/**
 * Corroborate an audit-log entry against the guild's audit log.
 *
 * Reads up to 50 recent MemberRoleUpdate entries and looks for the
 * entry itself by id; failing that, for the best fuzzy match — same
 * target, overlapping added roles, timestamp within 60 seconds —
 * scored exact $add-set match first, then most overlapping roles,
 * then closest timestamp. Two equally good candidates naming
 * different executors are ambiguous, so the entry's own executor is
 * used instead of guessing: a guessed executor can DM and punish
 * the wrong person.
 *
 * A candidate executed by Wild itself is never a corroboration:
 * Wild only adds roles through its own FG flows (which are allowed
 * by id), so matching one would let an unwhitelisted human's grant
 * stand on Wild's name — a fail-open. The entry's own id-match may
 * still return Wild: that entry IS Wild's own grant, and it is
 * allowed.
 *
 * Returns the corroborating entry's executor, or this entry's own
 * executor when no corroboration is available (the event itself is
 * still the best evidence we have). Returns null only when no
 * executor is known anywhere — callers must treat that as
 * unverified and fail closed.
 *
 * Never throws, and tolerates guild objects without fetchAuditLogs
 * (mocks and partial guilds): in that case the event's executor is
 * returned as-is, with no fetch failure recorded.
 */
export async function verifyExecutor(
  entry: GuildAuditLogsEntry,
  guild: Guild,
): Promise<ExecutorVerification> {
  const fallback = entry.executorId ?? null;
  const fetchAuditLogs = (
    guild as unknown as { fetchAuditLogs?: unknown }
  ).fetchAuditLogs;
  if (typeof fetchAuditLogs !== "function") {
    return { actorId: fallback, fetchFailed: false };
  }
  const botId = guild.client?.user?.id ?? null;

  const readPage = async (): Promise<
    GuildAuditLogsEntry[] | "failed"
  > => {
    let logs: unknown;
    try {
      logs = await (
        fetchAuditLogs as (
          options: { type: AuditLogEvent; limit: number },
        ) => Promise<unknown>
      ).call(guild, {
        type: AuditLogEvent.MemberRoleUpdate,
        limit: VERIFY_FETCH_LIMIT,
      });
    } catch (error) {
      console.error(
        `[wild] guard: could not read the audit log to corroborate entry ${
          entry.id ?? "(no id)"
        }: ${describeDiscordError(error)}`,
      );
      return "failed";
    }
    return auditLogCandidates(logs);
  };

  const scoreCandidate = (
    candidate: GuildAuditLogsEntry,
    entryAdded: Set<string>,
  ): { exact: boolean; overlap: number; deltaMs: number } | null => {
    if (candidate.targetId !== entry.targetId) return null;
    if (!candidate.executorId) return null;
    if (botId && candidate.executorId === botId) return null;
    const candidateAdded = getAddedRoleIds(candidate);
    const overlap = candidateAdded.filter((id) =>
      entryAdded.has(id),
    ).length;
    if (overlap === 0) return null;
    const entryTime = entry.createdTimestamp;
    const candidateTime = candidate.createdTimestamp;
    if (
      typeof entryTime !== "number" ||
      typeof candidateTime !== "number" ||
      Math.abs(candidateTime - entryTime) > 60_000
    ) {
      return null;
    }
    const exact =
      candidateAdded.length === entryAdded.size &&
      candidateAdded.every((id) => entryAdded.has(id));
    return { exact, overlap, deltaMs: Math.abs(candidateTime - entryTime) };
  };

  // Returns undefined when nothing matches at all (the caller
  // decides: retry once, then fall back to the entry's own executor).
  const corroborate = (
    candidates: GuildAuditLogsEntry[],
  ): string | null | undefined => {
    for (const candidate of candidates) {
      if (candidate.id === entry.id) {
        return candidate.executorId ?? null;
      }
    }
    const entryAdded = new Set(getAddedRoleIds(entry));
    let best: {
      executorId: string;
      exact: boolean;
      overlap: number;
      deltaMs: number;
    } | null = null;
    let ambiguous = false;
    for (const candidate of candidates) {
      const score = scoreCandidate(candidate, entryAdded);
      if (!score || !candidate.executorId) continue;
      if (!best) {
        best = { executorId: candidate.executorId, ...score };
        ambiguous = false;
        continue;
      }
      const better =
        (score.exact && !best.exact) ||
        (score.exact === best.exact && score.overlap > best.overlap) ||
        (score.exact === best.exact &&
          score.overlap === best.overlap &&
          score.deltaMs < best.deltaMs);
      const tied =
        score.exact === best.exact &&
        score.overlap === best.overlap &&
        score.deltaMs === best.deltaMs &&
        candidate.executorId !== best.executorId;
      if (better) {
        best = { executorId: candidate.executorId, ...score };
        ambiguous = false;
      } else if (tied) {
        ambiguous = true;
      }
    }
    if (ambiguous) return fallback;
    return best ? best.executorId : undefined;
  };

  let page = await readPage();
  if (page === "failed") return { actorId: fallback, fetchFailed: true };
  let matched = corroborate(page);
  if (matched === undefined) {
    await new Promise((resolve) => setTimeout(resolve, VERIFY_RETRY_MS));
    page = await readPage();
    if (page === "failed") return { actorId: fallback, fetchFailed: true };
    matched = corroborate(page);
  }
  if (matched === undefined) {
    return { actorId: fallback, fetchFailed: false };
  }
  return { actorId: matched, fetchFailed: false };
}

/** Name of the webhook the bot's logs go out through, like Bleed's logs. */
const LOG_WEBHOOK_NAME = "Wild Logs";

interface LogWebhookLike {
  name?: string | null;
  owner?: { id?: string | null } | null;
  send: (options: {
    embeds: EmbedBuilder[];
    allowedMentions: { parse: [] };
  }) => Promise<unknown>;
}

/**
 * Find or create the "Wild Logs" webhook in the log channel. Logs go
 * out through the webhook, not as the bot itself, like Bleed's logs.
 * The webhook is found by name among the channel's webhooks (and,
 * when the bot's own id is known, only one owned by the bot is
 * adopted); a missing one is created with the bot's avatar. Returns
 * null when webhooks are unavailable at all — no Manage Webhooks
 * permission, or a channel without them — and the caller then sends
 * as the bot. Never throws.
 */
async function getLogWebhook(
  channel: TextChannel,
): Promise<LogWebhookLike | null> {
  const fetchWebhooks = (
    channel as unknown as { fetchWebhooks?: unknown }
  ).fetchWebhooks;
  if (typeof fetchWebhooks !== "function") return null;
  let webhooks: unknown;
  try {
    webhooks = await (
      fetchWebhooks as () => Promise<unknown>
    ).call(channel);
  } catch {
    return null;
  }
  const list: LogWebhookLike[] = Array.isArray(webhooks)
    ? (webhooks as LogWebhookLike[])
    : typeof (webhooks as { values?: unknown }).values === "function"
      ? [...(webhooks as Map<string, LogWebhookLike>).values()]
      : [];
  const botId =
    (
      channel as unknown as { client?: { user?: { id?: string } } }
    ).client?.user?.id ?? null;
  const existing =
    list.find(
      (hook) =>
        hook.name === LOG_WEBHOOK_NAME &&
        (!botId || hook.owner?.id === botId),
    ) ??
    list.find((hook) => botId !== null && hook.owner?.id === botId);
  if (existing) return existing;
  const createWebhook = (
    channel as unknown as { createWebhook?: unknown }
  ).createWebhook;
  if (typeof createWebhook !== "function") return null;
  const avatar =
    typeof (
      channel as unknown as {
        client?: { user?: { displayAvatarURL?: unknown } };
      }
    ).client?.user?.displayAvatarURL === "function"
      ? (
          channel as unknown as {
            client: { user: { displayAvatarURL: () => string } };
          }
        ).client.user.displayAvatarURL()
      : undefined;
  const create = createWebhook as (options: {
    name: string;
    avatar?: string;
  }) => Promise<unknown>;
  try {
    const created = await create.call(
      channel,
      avatar ? { name: LOG_WEBHOOK_NAME, avatar } : { name: LOG_WEBHOOK_NAME },
    );
    return created as LogWebhookLike;
  } catch {
    // The avatar URL may not be accepted — retry without it.
    try {
      const created = await create.call(channel, {
        name: LOG_WEBHOOK_NAME,
      });
      return created as LogWebhookLike;
    } catch {
      return null;
    }
  }
}

export async function sendLog(
  guild: Guild,
  settings: GuildSettings,
  embed: EmbedBuilder,
): Promise<void> {
  if (!settings.logChannelId) return;
  const channel = await guild.channels.fetch(settings.logChannelId).catch(() => null);
  if (!channel?.isTextBased() || !("send" in channel)) return;
  const textChannel = channel as TextChannel;

  // Logs go out through the "Wild Logs" webhook, not as the bot
  // itself. If webhooks are unavailable, or the webhook send fails,
  // the log is sent as the bot instead — a log is never lost because
  // the webhook failed.
  const webhook = await getLogWebhook(textChannel);
  if (webhook) {
    const sent = await webhook
      .send({ embeds: [embed], allowedMentions: { parse: [] } })
      .catch((error) => {
        console.error(
          "[wild] failed to send log via webhook:",
          describeDiscordError(error),
        );
        return null;
      });
    if (sent !== null) return;
  }

  // A failed alert send must not vanish silently: the log channel is
  // the bot's only record of reverts, so log the failure where the
  // operator will see it. (DM-send swallows elsewhere are different:
  // closed DMs fail routinely and are expected.)
  await textChannel
    .send({ embeds: [embed], allowedMentions: { parse: [] } })
    .catch((error) => {
      console.error(
        "[wild] failed to send log to alerts channel:",
        describeDiscordError(error),
      );
    });
}

/**
 * Parse the human behind a bot-executed role grant, from the audit
 * entry's reason. Discord stores the reason on the audit entry.
 *
 * - Greed: "Role update by <name> (<id>)" — username, plus the user
 *   ID in parentheses.
 * - Bleed: "added role by <name>" for one role, "added role(s) by
 *   <name>" when several roles are added at once.
 * - Bleed antinuke: "antinuke: <name> gave or removed dangerous
 *   roles" and "antinuke permissions: dangerous permissions given by
 *   <name>" (also "dangerous roles given by <name>", and the "gave"
 *   / "removed" verb variants). The named person here is the
 *   OFFENDER whose actions made Bleed act — not a human who asked
 *   Bleed to add the role. For the grant being examined, Wild still
 *   treats the named person as the giver: the grant exists because
 *   of them, so the whitelist check, the DM, and the offence all
 *   land on them. If a Bleed antinuke action itself should ever
 *   stand untouched, that is a policy change, not a parser fix.
 * - Wild itself: "FG role created by <id> for <target>" and
 *   "FG role added by <id> for <target>" — the giver's user ID.
 *   "FG role accepted by <target>" deliberately does NOT parse: it
 *   names the member who received the role, not the giver, and
 *   treating the target as the giver would DM and punish the wrong
 *   person.
 *
 * The ID, when present, is authoritative: usernames can change or be
 * reused, IDs cannot. Tolerates surrounding text and case; a trailing
 * "#1234" discriminator or trailing punctuation is stripped from the
 * username. Returns null when the reason names no requester.
 */
export interface AuditReasonRequester {
  /** User ID when the reason carries one (Greed's parenthesised ID, or a bare ID). */
  id: string | null;
  /** Username when the reason carries one. */
  username: string | null;
  /** The exact matched portion of the reason, for the log entry. */
  matched: string;
}

function cleanReasonUsername(token: string): string {
  return token.replace(/#\d{4}$/, "").replace(/[.,;:!?]+$/, "");
}

/**
 * One token from a reason into a requester: a bare 17–19 digit token
 * is a user ID, anything else is a username (with an optional
 * parenthesised ID alongside it, which wins when present).
 */
function requesterFromToken(
  token: string,
  id: string | undefined,
  matched: string,
): AuditReasonRequester | null {
  if (/^\d{17,19}$/.test(token)) {
    return { id: token, username: null, matched };
  }
  const username = cleanReasonUsername(token);
  if (!username && !id) return null;
  return {
    id: id ?? null,
    username: username.length > 0 ? username : null,
    matched,
  };
}

export function parseAuditReasonRequester(
  reason: string | null | undefined,
): AuditReasonRequester | null {
  if (!reason) return null;
  // Greed first: "Role update by <name> (<id>)" — the ID in
  // parentheses is authoritative, the name is the fallback. Tolerate
  // a plural "(s)" in case several roles are updated at once.
  const greed = /role updates?(?:\(s\))?\s+by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,19})\s*\))?/i.exec(
    reason,
  );
  if (greed) {
    return requesterFromToken(greed[1], greed[2], greed[0]);
  }
  // Bleed: "added role by <token>" for one role, "added role(s) by
  // <token>" when several roles are added at once — a bare 17–19
  // digit token is a user ID, anything else is a username.
  const bleed = /added roles?(?:\(s\))?\s+by\s+([^\s,;]+)/i.exec(reason);
  if (bleed) {
    return requesterFromToken(bleed[1], undefined, bleed[0]);
  }
  // Bleed antinuke: the reason names the offender, not a requester —
  // see the doc comment above for why the offender is treated as the
  // giver. Two shapes, from live audit entries (2026-12-02):
  // "antinuke: <name> gave or removed dangerous roles" and
  // "antinuke permissions: dangerous permissions given by <name>".
  // The verb varies ("gave", "gave or removed", "removed"), and the
  // passive shape covers both permissions and roles.
  const antinukeActive =
    /antinuke\b[^:]*:\s*([^\s,;()]+)(?:\s*\(\s*(\d{17,19})\s*\))?\s+(?:gave(?:\s+or\s+removed)?|removed)\s+dangerous\s+roles/i.exec(
      reason,
    );
  if (antinukeActive) {
    return requesterFromToken(
      antinukeActive[1],
      antinukeActive[2],
      antinukeActive[0],
    );
  }
  const antinukePassive =
    /antinuke\b[^:]*:\s*dangerous\s+(?:permissions|roles)\s+given\s+by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,19})\s*\))?/i.exec(
      reason,
    );
  if (antinukePassive) {
    return requesterFromToken(
      antinukePassive[1],
      antinukePassive[2],
      antinukePassive[0],
    );
  }
  // Wild's own FG grants: "FG role created by <id> for <target>"
  // and "FG role added by <id> for <target>" — the giver's ID, for
  // when another Wild-family bot (a second copy in the server) is
  // the executor. "FG role accepted by <target>" is deliberately
  // not matched: it names the recipient, not the giver.
  const wildFg =
    /FG role (?:created|added) by\s+([^\s,;()]+)(?:\s*\(\s*(\d{17,19})\s*\))?/i.exec(
      reason,
    );
  if (wildFg) {
    return requesterFromToken(wildFg[1], wildFg[2], wildFg[0]);
  }
  return null;
}

/**
 * Resolve a parsed audit-reason requester to a guild member. A user
 * ID in the reason wins: it is fetched directly, even when the
 * username in the same reason would resolve to someone else. Only
 * when the ID does not resolve does the username get tried: exact
 * match (case-insensitive) against the member cache, then a REST
 * member search. Exactly one exact username match is required —
 * zero or several matches means the username does not resolve.
 *
 * Only a HUMAN member is ever returned: a reason naming a bot (its
 * ID, or a username that belongs to a bot) attributes to nobody.
 * Otherwise the guard would DM a bot, record offences against it,
 * and the log could flag a bot as a repeat offender. When the ID
 * resolves to a bot, the username in the same reason is NOT tried —
 * the ID is authoritative, and the namesake human is a different
 * person.
 */
async function resolveReasonRequester(
  guild: Guild,
  parsed: AuditReasonRequester,
): Promise<GuildMember | null> {
  if (parsed.id) {
    const byId = await fetchMemberFresh(guild, parsed.id);
    if (byId) return byId.user?.bot ? null : byId;
    // The ID did not resolve — fall back to the username in the same
    // reason, if there is one.
  }
  if (!parsed.username) return null;
  const lower = parsed.username.toLowerCase();
  const cache = (
    guild.members as unknown as {
      cache?: {
        find?: (
          predicate: (member: GuildMember) => boolean,
        ) => GuildMember | undefined;
      };
    }
  ).cache;
  const cached = cache?.find?.(
    (member) => member.user?.username?.toLowerCase() === lower,
  );
  if (cached) return cached.user?.bot ? null : cached;
  const results = await guild.members
    .fetch({ query: parsed.username, limit: 10 })
    .catch(() => null);
  if (!results) return null;
  const exact = [...results.values()].filter(
    (member) => member.user?.username?.toLowerCase() === lower,
  );
  if (exact.length !== 1) return null;
  return exact[0].user?.bot ? null : exact[0];
}

/**
 * Id-only authorisation: no member fetch. Covers Wild itself, the
 * server owner, whitelisted users, FG staff, FG owners and sharers.
 * Used for the fast path in guardAuditLogEntry (an id-authorised giver
 * costs no fetch) and by isAllowedForRole below.
 */
function isAllowedById(
  actorId: string | null,
  guild: Guild,
  settings: GuildSettings,
  roleId: string,
): boolean {
  if (!actorId) return false;
  if (actorId === guild.client?.user?.id) return true;
  // The server owner — and holders of a staff admin role — bypass
  // the guard: their grants are never reverted. Only a VERIFIED giver is
  // trusted; an unverified actor never reaches this check (fail closed).
  if (actorId === guild.ownerId) return true;

  const fgAccess = settings.fgRoles[roleId];
  if (fgAccess) {
    // FG roles: whitelisted staff, the FG role's owner, and authorised
    // sharers may all grant the role — by id, before any member fetch.
    // Manage Roles alone authorises nothing: it is never checked here.
    // The whitelist check is the effective list, so a coded-in
    // whitelisted user counts on this id-only fast path too.
    return (
      settings.fgStaffUserIds.includes(actorId) ||
      fgAccess.assignUserIds.includes(actorId) ||
      effectiveWhitelistUserIds(settings).includes(actorId) ||
      settings.fgRoleOwners[roleId] === actorId ||
      (settings.fgRoleSharers[roleId] ?? []).includes(actorId)
    );
  }
  return effectiveWhitelistUserIds(settings).includes(actorId);
}

async function isAllowedForRole(
  actorId: string | null,
  guild: Guild,
  settings: GuildSettings,
  roleId: string,
): Promise<boolean> {
  if (isAllowedById(actorId, guild, settings, roleId)) return true;
  if (!actorId) return false;

  // Only now fetch the member — FRESH from the API, never the cache:
  // a plain fetch returns the cached member, whose roles and
  // permissions are frozen from when the member was first cached (the bot
  // has no GuildMembers intent, so nothing ever refreshes the cache).
  // A giver who lost an admin role must not keep passing this check.
  const actor = await fetchMemberFresh(guild, actorId);
  if (actor && isBotAdmin(actor, guild.ownerId)) return true;

  if (!actor) return false;
  const fgAccess = settings.fgRoles[roleId];
  if (fgAccess) {
    // Role-based whitelist, FG staff, assign lists, owner, sharers.
    return (
      isFgSharer(actor, roleId, settings) ||
      canAssignFgRole(actor, roleId, settings)
    );
  }
  return memberMatchesWhitelist(actor, [], effectiveWhitelistRoleIds(settings));
}

function createBlockedAssignmentEmbed(
  memberId: string,
  roleIds: string[],
  actorId: string | null,
  actionNeeded: string | null,
  offenseCount?: number,
  // "only": the removal is purely a blacklist hit (giver was authorised).
  // "also": the giver was unauthorised AND the member is blacklisted.
  blacklistNote?: "only" | "also",
  // How a bot executor's grant was attributed to a human (audit reason
  // or FG role owner). Human executors get the normal entry, no field.
  attributionNote?: string | null,
): EmbedBuilder {
  const roleMentions = roleIds.map((roleId) => `<@&${roleId}>`).join(", ");
  const actor = actorId
    ? `<@${actorId}>`
    : "Unknown (audit log has no assigner)";

  let reason: string;
  if (blacklistNote === "only") {
    reason = "The member is blacklisted from this role.";
  } else if (blacklistNote === "also") {
    reason = actorId
      ? "The assigner is not on the whitelist. The member is also blacklisted from this role."
      : "Bot could not verify the assigner. The member is also blacklisted from this role.";
  } else {
    reason = actorId
      ? "The assigner is not on the whitelist."
      : "Bot could not verify the assigner.";
  }

  const fields: { name: string; value: string; inline?: boolean }[] = [
    { name: "Role(s)", value: roleMentions },
    { name: "Assigned by", value: actor, inline: true },
    { name: "Reason", value: reason, inline: true },
  ];
  if (attributionNote) {
    fields.push({ name: "Attribution", value: attributionNote });
  }
  if (
    typeof offenseCount === "number" &&
    offenseCount >= REPEAT_OFFENDER_THRESHOLD
  ) {
    fields.push({
      name: "Repeat offender",
      value: "3+ unauthorised assignments",
    });
  }
  if (actionNeeded) {
    fields.push({ name: "Action needed", value: actionNeeded });
  }
  // The description must not claim a removal that didn't happen: when
  // actionNeeded is set the role is STILL on the member (removal
  // failed, or the member couldn't be fetched to remove it).
  return wildFieldEmbed(
    blacklistNote === "only"
      ? "Blacklisted role assignment"
      : "Unauthorized role assignment",
    fields,
    actionNeeded
      ? `Watched role(s) are still on <@${memberId}> — see Action needed above.`
      : `Bot removed watched role(s) from <@${memberId}>.`,
  );
}

/**
 * Log entry for a grant that was ALLOWED: a whitelisted user gave a
 * watched role and it stayed. Mirrors the blocked embed's fields so
 * the two are easy to tell apart at a glance — same channel, same
 * shape, different title, and a reason that says why it stood. No DM
 * and no offence ever go with this entry.
 */
function createAuthorizedAssignmentEmbed(
  memberId: string,
  roleIds: string[],
  actorId: string,
  // The bot the grant came through (Bleed/Greed), when the executor
  // was another bot and a human was attributed from its audit reason.
  viaBotName: string | null,
): EmbedBuilder {
  const roleMentions = roleIds.map((roleId) => `<@&${roleId}>`).join(", ");
  const fields: { name: string; value: string; inline?: boolean }[] = [
    { name: "Role(s)", value: roleMentions },
    { name: "Assigned by", value: `<@${actorId}>`, inline: true },
    {
      name: "Reason",
      value: "The assigner is on the whitelist.",
      inline: true,
    },
  ];
  if (viaBotName) {
    fields.push({ name: "Via", value: `via ${viaBotName}` });
  }
  return wildFieldEmbed(
    "Authorized role assignment",
    fields,
    `Bot kept watched role(s) for <@${memberId}>.`,
  );
}

/**
 * Log authorised grants by WHITELISTED users — user ID or whitelisted
 * role — to the same alerts channel as the unauthorised logs. The
 * roles stay; this is logging only, never a removal, a DM, or an
 * offence. Scope is exactly the whitelist:
 *
 * - The server owner, staff admins, and Wild itself stay silent.
 * - An FG role's owner sharing their own role, and an authorised
 *   sharer sharing a role they are authed for, stay silent — even if
 *   they also happen to be whitelisted, the owner/sharer rule wins
 *   for that role. (FG staff who are not on the whitelist are silent
 *   too: they are authorised by a different list, not the whitelist.)
 * - A grant with no human to attribute it to is never logged here.
 *
 * One log entry per whitelisted actor, covering that actor's kept
 * roles. If no alerts channel is configured, sendLog skips silently —
 * the same behaviour as the unauthorised logs.
 */
async function logAuthorizedGrants(
  guild: Guild,
  settings: GuildSettings,
  targetId: string,
  roleIds: string[],
  effectiveActorByRole: Map<string, string | null>,
  executorIsOtherBot: boolean,
  viaBotName: string | null,
): Promise<void> {
  const groups = new Map<string, string[]>();
  for (const roleId of roleIds) {
    const actorId = effectiveActorByRole.get(roleId) ?? null;
    if (!actorId) continue;
    const list = groups.get(actorId) ?? [];
    list.push(roleId);
    groups.set(actorId, list);
  }
  for (const [actorId, groupRoleIds] of groups) {
    // The server owner and Wild itself never log.
    if (actorId === guild.ownerId) continue;
    if (actorId === guild.client?.user?.id) continue;
    // One fresh fetch per actor: the admin-role check and the
    // whitelisted-role check both need current roles/permissions —
    // the bot has no GuildMembers intent, so the cache is stale by
    // design. A bot executor attributed to nobody, or a member who
    // cannot be fetched, is skipped (fail silent, never fail loud).
    const actor = await fetchMemberFresh(guild, actorId);
    if (!actor) continue;
    if (actor.user?.bot) continue;
    if (isBotAdmin(actor, guild.ownerId)) continue;
    // Roles this actor holds by FG ownership or authorised sharing
    // stay silent — only roles granted purely on the whitelist log.
    const loggable = groupRoleIds.filter((roleId) => {
      const fgAccess = settings.fgRoles[roleId];
      if (!fgAccess) return true;
      if (settings.fgRoleOwners[roleId] === actorId) return false;
      if ((settings.fgRoleSharers[roleId] ?? []).includes(actorId)) return false;
      if (fgAccess.assignUserIds.includes(actorId)) return false;
      return true;
    });
    if (loggable.length === 0) continue;
    // Strictly the whitelist: allowedUserIds, or a whitelisted role.
    // FG staff is a different list and does not count here. Effective
    // lists, so a coded-in whitelisted giver's grant logs as
    // authorised too.
    const whitelisted =
      effectiveWhitelistUserIds(settings).includes(actorId) ||
      memberMatchesWhitelist(actor, [], effectiveWhitelistRoleIds(settings));
    if (!whitelisted) continue;
    await sendLog(
      guild,
      settings,
      createAuthorizedAssignmentEmbed(
        targetId,
        loggable,
        actorId,
        executorIsOtherBot ? viaBotName : null,
      ),
    );
  }
}

/**
 * DM the giver about a removal. The actor is fetched fresh (never
 * the cache — see fetchMemberFresh) and never DM'd when they are a
 * bot or cannot be fetched (left the server, deleted): there is
 * nobody to tell, and a bot must never be DM'd about a grant. A
 * failed DM (closed DMs) is swallowed — it never breaks the guard.
 */
async function notifyActor(
  guild: Guild,
  actorId: string,
  memberId: string,
  roleIds: string[],
): Promise<void> {
  const actor = await fetchMemberFresh(guild, actorId);
  if (!actor || actor.user?.bot || typeof actor.send !== "function") return;
  const target = await fetchMemberFresh(guild, memberId);
  const roleNames = roleIds
    .map((roleId) =>
      roleDisplayName(
        guild.roles.cache.get(roleId) as { id: string; name?: string | null } | undefined,
      ),
    )
    .join(", ");
  const embed = wildFieldEmbed("Role removed", [
    { name: "Role", value: roleNames },
    { name: "Member", value: memberDisplayName(target, null) },
    { name: "Server", value: guild.name },
    {
      name: "Reason",
      value: "You aren't whitelisted to assign protected roles.",
    },
  ]);
  await actor
    .send({ embeds: [embed], allowedMentions: { parse: [] } })
    .catch(() => undefined);
}

/**
 * Tell a giver the bot could NOT remove the role(s) — e.g. its own role
 * sits below the watched role, or it lost Manage Roles. Sent instead of
 * the "Role removed" DM, never as well as it, so the giver is never
 * told a removal happened when it did not.
 */
async function notifyRemovalFailed(
  guild: Guild,
  actorId: string,
  memberId: string,
  roleIds: string[],
  actionNeeded: string,
): Promise<void> {
  const actor = await fetchMemberFresh(guild, actorId);
  if (!actor || actor.user?.bot || typeof actor.send !== "function") return;
  const target = await fetchMemberFresh(guild, memberId);
  const roleNames = roleIds
    .map((roleId) =>
      roleDisplayName(
        guild.roles.cache.get(roleId) as { id: string; name?: string | null } | undefined,
      ),
    )
    .join(", ");
  const embed = wildFieldEmbed("Role could not be removed", [
    { name: "Role", value: roleNames },
    { name: "Member", value: memberDisplayName(target, null) },
    { name: "Server", value: guild.name },
    {
      name: "Reason",
      value: "The bot couldn't remove the role.",
    },
    { name: "Action needed", value: actionNeeded },
  ]);
  await actor
    .send({ embeds: [embed], allowedMentions: { parse: [] } })
    .catch(() => undefined);
}

/**
 * Tell an authorised giver that the grant was removed anyway because the
 * target is blacklisted from that role. The blacklist blocks the target,
 * not the giver — so this fires even for whitelisted / FG staff givers.
 */
async function notifyBlacklistedActor(
  guild: Guild,
  actorId: string,
  memberId: string,
  roleIds: string[],
): Promise<void> {
  const actor = await fetchMemberFresh(guild, actorId);
  if (!actor || actor.user?.bot || typeof actor.send !== "function") return;
  const target = await fetchMemberFresh(guild, memberId);
  const roleNames = roleIds
    .map((roleId) =>
      roleDisplayName(
        guild.roles.cache.get(roleId) as { id: string; name?: string | null } | undefined,
      ),
    )
    .join(", ");
  const embed = wildFieldEmbed("Role removed", [
    { name: "Role", value: roleNames },
    { name: "Member", value: memberDisplayName(target, null) },
    { name: "Server", value: guild.name },
    {
      name: "Reason",
      value: "The member is blacklisted from this role.",
    },
  ]);
  await actor
    .send({ embeds: [embed], allowedMentions: { parse: [] } })
    .catch(() => undefined);
}

export async function guardAuditLogEntry(
  entry: GuildAuditLogsEntry,
  guild: Guild,
  store: ConfigStore,
): Promise<void> {
  if (
    entry.action !== AuditLogEvent.MemberRoleUpdate ||
    !entry.targetId ||
    handledAuditEntryIds.has(entry.id)
  ) {
    return;
  }

  const settings = store.get(guild.id);
  // Watched roles are protected roles AND every FG role. FG roles are
  // guarded even when they are not in protectedRoleIds — an FG role can
  // sit outside that list when it was made before auto-protect existed,
  // restored from an old config, or unprotected with /protect (which
  // toggles). The guard must never silently ignore an FG role.
  const watchedIds = new Set([
    ...settings.protectedRoleIds,
    ...Object.keys(settings.fgRoles),
  ]);
  if (watchedIds.size === 0) return;

  // Captured here: narrowing on entry.targetId does not survive awaits.
  const targetId = entry.targetId;

  // Note: enforcementEnabled is still parsed from old configs, but there is
  // no pause command anymore, so the guard always enforces. A legacy paused
  // config must not silently turn the guard off with no way to turn it on.

  const addedRoleIds = getAddedRoleIds(entry).filter((id) => watchedIds.has(id));
  if (addedRoleIds.length === 0) return;

  handledAuditEntryIds.add(entry.id);
  if (handledAuditEntryIds.size > MAX_HANDLED_AUDIT_ENTRIES) {
    const oldestEntryId = handledAuditEntryIds.values().next().value;
    if (oldestEntryId) handledAuditEntryIds.delete(oldestEntryId);
  }

  // Corroborate the executor against the audit log. When no corroborating
  // entry is found and the executor is unknown, actorId stays null and the
  // grant is still removed below (fail closed). When the audit-log read
  // itself failed, auditLogReadFailed is true — the executor above is
  // the entry's own, uncorroborated, and the log entry says so.
  const { actorId, fetchFailed: auditLogReadFailed } = await verifyExecutor(
    entry,
    guild,
  );

  // Fast path, no fetch: the executor is authorised by id for every
  // added role (server owner, Wild itself, whitelisted user, FG owner
  // or sharer). An id-authorised giver costs no member fetch — and no
  // bot attribution either, since the grant stands whoever asked for it.
  const executorAllowedById =
    actorId !== null &&
    addedRoleIds.every((roleId) =>
      isAllowedById(actorId, guild, settings, roleId),
    );

  // Bot-executed grants (policy): when the executor is NOT authorised
  // by id, work out whether it is another bot (Bleed, Greed, or any
  // bot — not Wild itself). The audit log names the bot, never the
  // human who asked it to assign the role — but the bot passes a
  // reason naming that human: Bleed writes "added role by weak3",
  // Greed writes "Role update by 1umk (763299524789141525)", Bleed
  // antinuke writes "antinuke: iincarcerated gave or removed
  // dangerous roles". Only a fetch can tell a bot executor from a
  // human one (the member cache is stale by design — no GuildMembers
  // intent), so this costs one force-fetch for non-id-authorised
  // executors. When the reason names no human, the grant is still
  // reverted (fail closed) — the log says who performed it and that
  // no assigner could be established, and nobody is DM'd or counted
  // as an offender. Wild's own grants never reach this block: they
  // are id-authorised above.
  const botId = guild.client?.user?.id ?? null;
  let executorIsOtherBot = false;
  let executorBotName: string | null = null;
  let reasonActorId: string | null = null;
  let reasonAttributionNote: string | null = null;
  // True when the executor could not be fetched as a member at all
  // (left the server, deleted): the audit entry still names them, so
  // the grant is reverted and the log names them — but no offence is
  // recorded against an id the guard cannot confirm is a human who
  // can be warned, and nobody is DM'd. A bot that was removed from
  // the server lands here too, and must never accrue strikes.
  let executorUnresolvable = false;
  if (!executorAllowedById && actorId && actorId !== botId) {
    const executorMember = await fetchMemberFresh(guild, actorId);
    executorUnresolvable = !executorMember;
    executorIsOtherBot = Boolean(executorMember?.user?.bot);
    if (executorIsOtherBot) {
      executorBotName = executorMember?.user?.username ?? null;
      const parsed = parseAuditReasonRequester(entry.reason);
      if (parsed) {
        const requester = await resolveReasonRequester(guild, parsed);
        if (requester) {
          reasonActorId = requester.id;
          reasonAttributionNote = `Audit reason: ${parsed.matched}`;
        }
      }
    }
  }

  // Effective actor per role: the executor, or for a bot executor the
  // human from the audit reason, or (FG roles only) the FG role's
  // owner — in Bleed only the owner of a booster role can share it.
  // null = no human to attribute the grant to.
  const effectiveActorByRole = new Map<string, string | null>();
  for (const roleId of addedRoleIds) {
    if (!executorIsOtherBot) {
      effectiveActorByRole.set(roleId, actorId);
      continue;
    }
    if (reasonActorId) {
      effectiveActorByRole.set(roleId, reasonActorId);
      continue;
    }
    const ownerId = settings.fgRoles[roleId]
      ? settings.fgRoleOwners[roleId]
      : undefined;
    // The owner only attributes the grant when they are a real human
    // member who is still in the server: a bot, or someone who left,
    // attributes to nobody (fail closed, log-only).
    if (ownerId) {
      const owner = await fetchMemberFresh(guild, ownerId);
      effectiveActorByRole.set(
        roleId,
        owner && !owner.user?.bot ? ownerId : null,
      );
      continue;
    }
    effectiveActorByRole.set(roleId, null);
  }

  // Roles grouped by the human they are attributed to (null = no
  // human: a bot grant with no requester in the reason and no FG owner
  // to fall back to). Only attributed humans are DM'd or counted as
  // offenders; unattributed roles are removed and logged only.
  const groupRolesByActor = (
    roleIds: string[],
  ): Map<string | null, string[]> => {
    const groups = new Map<string | null, string[]>();
    for (const roleId of roleIds) {
      const attributed = effectiveActorByRole.get(roleId) ?? null;
      const list = groups.get(attributed) ?? [];
      list.push(roleId);
      groups.set(attributed, list);
    }
    return groups;
  };

  /**
   * Who the log names as the assigner for one group of roles. Wild
   * itself is NEVER named: when the only "actor" would be Wild,
   * there is no human assigner to name (Wild's own grants are
   * id-authorised and never logged as blocked — but defence in
   * depth means a caller can still reach here with Wild's id, and
   * the log must not present the bot as the assigner). A group with
   * exactly one attributed human names them; a multi-actor group
   * names the executor when known, so the entry still says who
   * performed the grant; otherwise null, which the embed renders
   * as "Unknown (audit log has no assigner)".
   */
  const resolveLogActorId = (roleIds: string[]): string | null => {
    const actors = [
      ...new Set(
        roleIds.map((roleId) => effectiveActorByRole.get(roleId) ?? null),
      ),
    ];
    if (actors.length === 1 && actors[0]) {
      if (actors[0] === botId) {
        console.error(
          `[wild] guard: refusing to log Wild itself as the assigner for roles ${roleIds.join(", ")}`,
        );
        return null;
      }
      return actors[0];
    }
    if (actorId && actorId !== botId) return actorId;
    return null;
  };

  // Which attribution path was taken, for the log entry (bot executors
  // only; human executors get the normal entry, no field). Per role
  // group: the reason text when the human came from the audit reason,
  // the FG-owner note when the owner attributed it, and — when nobody
  // could be named — what the guard could not establish, so the entry
  // stays truthful instead of implying a requester was found. A known
  // bot executor is named as the performer.
  const attributionNoteFor = (roleIds: string[]): string | null => {
    if (!executorIsOtherBot) return null;
    const actors = [
      ...new Set(
        roleIds.map((roleId) => effectiveActorByRole.get(roleId) ?? null),
      ),
    ];
    if (
      actors.length === 1 &&
      actors[0] &&
      actors[0] === reasonActorId &&
      reasonAttributionNote
    ) {
      return reasonAttributionNote;
    }
    if (actors.length === 1 && actors[0]) {
      return "Attributed to the FG role owner (no requester in the audit reason)";
    }
    const performer = executorBotName
      ? ` (performed by ${executorBotName})`
      : "";
    if (auditLogReadFailed) {
      return `Audit log could not be read — assigner unverified${performer}`;
    }
    if (!entry.reason) {
      return `No audit reason on the entry${performer}`;
    }
    return `No requester found in the audit reason${performer}`;
  };

  // Blacklist check, on the same flow as the unauthorised-giver check:
  // a protected role granted to a user blacklisted from THAT role is
  // removed even when the giver was authorised — the blacklist blocks the
  // target, not the giver. The exemption is per role: the effective
  // actor (the executor, or the human attributed to a bot executor's
  // grant) being the server owner or a staff admin bypasses it. The
  // actor is only fetched when the target is actually blacklisted, so
  // an id-whitelisted giver costs no member fetch.
  const targetIsBlacklisted = addedRoleIds.some((roleId) =>
    isBlacklisted(settings, targetId, roleId),
  );
  const exemptByRole = new Map<string, boolean>();
  if (targetIsBlacklisted) {
    for (const roleId of addedRoleIds) {
      const effective = effectiveActorByRole.get(roleId);
      let exempt = effective === guild.ownerId;
      if (!exempt && effective) {
        const member = await fetchMemberFresh(guild, effective);
        exempt = isBotAdmin(member, guild.ownerId);
      }
      exemptByRole.set(roleId, exempt);
    }
  }
  const blacklistedRoleIds = addedRoleIds.filter(
    (roleId) => !exemptByRole.get(roleId) && isBlacklisted(settings, targetId, roleId),
  );

  let watchedRoleIds: string[] = [];
  for (const roleId of addedRoleIds) {
    if (
      !(await isAllowedForRole(
        effectiveActorByRole.get(roleId) ?? null,
        guild,
        settings,
        roleId,
      ))
    ) {
      watchedRoleIds.push(roleId);
    }
  }
  if (watchedRoleIds.length === 0 && blacklistedRoleIds.length === 0) {
    // Nothing was removed: every watched role was allowed and kept.
    // Log grants by whitelisted users (and only those — owner,
    // staff admins, FG owners and authorised sharers stay silent),
    // then return. A grant that was removed anywhere above never
    // reaches this branch, so an entry never produces both an
    // authorised and an unauthorised log.
    await logAuthorizedGrants(
      guild,
      settings,
      targetId,
      addedRoleIds,
      effectiveActorByRole,
      executorIsOtherBot,
      executorBotName,
    );
    return;
  }

  // Fetch the target fresh: the still-holds check below needs current
  // roles, and a cached member could claim roles it no longer has.
  const member = await fetchMemberFresh(guild, targetId);
  if (!member) {
    // The target left the server (or was deleted) before the guard
    // could act: the grant still fails closed — the roles are logged
    // as blocked, and each attributed human is told the removal
    // could not happen. One log per attributed actor group, so each
    // group's actor, offence count, and attribution stay correct
    // instead of being merged into a single "max" count and one
    // shared actor.
    const unionRoleIds = [...new Set([...watchedRoleIds, ...blacklistedRoleIds])];
    const actionNeeded =
      "Bot could not fetch the member to remove the role. Check its server permissions.";
    for (const [attributed, roles] of groupRolesByActor(unionRoleIds)) {
      const watchedInGroup = roles.filter((roleId) =>
        watchedRoleIds.includes(roleId),
      );
      const blacklistedInGroup = roles.filter((roleId) =>
        blacklistedRoleIds.includes(roleId),
      );
      const offenseCount =
        attributed &&
        watchedInGroup.length > 0 &&
        !(attributed === actorId && executorUnresolvable)
          ? recordOffense(guild.id, attributed)
          : 0;
      await sendLog(
        guild,
        settings,
        createBlockedAssignmentEmbed(
          targetId,
          roles,
          resolveLogActorId(roles),
          actionNeeded,
          offenseCount,
          blacklistedInGroup.length > 0
            ? watchedInGroup.length > 0
              ? "also"
              : "only"
            : undefined,
          attributionNoteFor(roles),
        ),
      );
      if (attributed) {
        await notifyRemovalFailed(
          guild,
          attributed,
          targetId,
          roles,
          actionNeeded,
        );
      }
    }
    return;
  }

  // Idempotency: only act on roles the target still holds right now.
  // This makes re-processing an entry safe (e.g. the startup sweep
  // re-seeing an entry the bot already handled before a restart): a
  // role that is already gone produces no DM, no log, and no offence.
  const held = (roleId: string) => member.roles.cache.has(roleId);
  watchedRoleIds = watchedRoleIds.filter(held);
  const heldBlacklistedRoleIds = blacklistedRoleIds.filter(held);
  // Exactly one removal path: the union of both checks.
  const removalRoleIds = [...new Set([...watchedRoleIds, ...heldBlacklistedRoleIds])];
  if (removalRoleIds.length === 0) return;
  const blacklistNote: "only" | "also" | undefined =
    heldBlacklistedRoleIds.length > 0
      ? watchedRoleIds.length > 0
        ? "also"
        : "only"
      : undefined;

  // Record the offence first, once per attributed human. The owner,
  // staff admins, and the bot never reach this path (bypassed).
  // A blacklist-only removal is not an offence by the giver — they were
  // allowed to assign roles — so no offence is recorded for it.
  // The giver is told why only AFTER the removal is attempted, so the
  // DM never claims a removal that did not happen: success gets the
  // "Role removed" DM, failure gets a "could not be removed" DM.
  // Each attributed human is DM'd about their own roles only; a grant
  // with no human to attribute it to is never DM'd.
  // Record the offence once per attributed human, keyed by actor so
  // each group's log carries its own count — never a "max" count
  // that belongs to nobody. The owner, staff admins, and the bot
  // never reach this path (bypassed). A blacklist-only removal is
  // not an offence by the giver — they were allowed to assign roles
  // — so no offence is recorded for it.
  const offenseCountByActor = new Map<string, number>();
  for (const [attributed] of groupRolesByActor(watchedRoleIds)) {
    if (!attributed) continue;
    if (attributed === actorId && executorUnresolvable) continue;
    offenseCountByActor.set(
      attributed,
      recordOffense(guild.id, attributed),
    );
  }

  const botMember = await fetchBotMemberFresh(guild);
  const removableRoleIds = removalRoleIds.filter((roleId) => {
    const role = guild.roles.cache.get(roleId);
    return Boolean(
      role &&
        botMember?.permissions.has(PermissionFlagsBits.ManageRoles) &&
        botMember.roles.highest.comparePositionTo(role) > 0,
    );
  });

  let actionNeeded: string | null = null;
  if (removableRoleIds.length > 0) {
    try {
      await member.roles.remove(
        removableRoleIds,
        blacklistNote === "only"
          ? "Bot: member is blacklisted from this role"
          : "Bot: role assigner is not whitelisted",
      );
    } catch {
      actionNeeded = "Bot could not remove the role. Check Manage Roles and role order.";
    }
  }
  if (removableRoleIds.length !== removalRoleIds.length) {
    actionNeeded ??=
      "Bot cannot manage one or more watched roles. Check Manage Roles and role order.";
  }

  for (const [dmActor, dmRoles] of groupRolesByActor(removalRoleIds)) {
    if (!dmActor) continue;
    const dmWatched = dmRoles.filter((roleId) =>
      watchedRoleIds.includes(roleId),
    );
    const dmBlacklisted = dmRoles.filter((roleId) =>
      heldBlacklistedRoleIds.includes(roleId),
    );
    if (actionNeeded) {
      await notifyRemovalFailed(
        guild,
        dmActor,
        targetId,
        dmRoles,
        actionNeeded,
      );
    } else if (dmWatched.length > 0) {
      await notifyActor(guild, dmActor, targetId, dmWatched);
    } else {
      await notifyBlacklistedActor(
        guild,
        dmActor,
        targetId,
        dmBlacklisted,
      );
    }
  }

  // One log per attributed actor group: each group's actor, offence
  // count, blacklist note, and attribution stay correct. A single
  // merged log would name the wrong actor for half the roles and
  // report a "max" offence count that belongs to nobody.
  for (const [groupActor, groupRoles] of groupRolesByActor(
    removalRoleIds,
  )) {
    const groupWatched = groupRoles.filter((roleId) =>
      watchedRoleIds.includes(roleId),
    );
    const groupBlacklisted = groupRoles.filter((roleId) =>
      heldBlacklistedRoleIds.includes(roleId),
    );
    const groupBlacklistNote: "only" | "also" | undefined =
      groupBlacklisted.length > 0
        ? groupWatched.length > 0
          ? "also"
          : "only"
        : undefined;
    await sendLog(
      guild,
      settings,
      createBlockedAssignmentEmbed(
        member.id,
        groupRoles,
        resolveLogActorId(groupRoles),
        actionNeeded,
        groupActor ? offenseCountByActor.get(groupActor) ?? 0 : 0,
        groupBlacklistNote,
        attributionNoteFor(groupRoles),
      ),
    );
  }
}

/**
 * Re-check recent role grants after the bot (re)starts.
 *
 * `GuildAuditLogEntryCreate` only fires while the bot is online, so a
 * grant made while the bot is down — e.g. during a Railway redeploy —
 * is never seen live. On startup, sweep the last 10 minutes of
 * MemberRoleUpdate audit entries through the normal guard path. The
 * still-holds check inside `guardAuditLogEntry` makes this safe to
 * re-run: an entry already handled before the restart is skipped
 * because the target no longer holds the role.
 *
 * Pages through the audit log (50 per page, up to 3 pages / 150
 * entries) so a burst of grants during the downtime is not cut off
 * at 10: paging stops once the oldest fetched entry is older than
 * the window, since entries arrive newest first. The 10-minute
 * window itself is unchanged — a deliberate tradeoff against
 * re-checking grants the bot already handled before the restart. A
 * failed read is logged loudly and the sweep gives up — silently
 * skipping would leave grants unchecked with nobody knowing.
 * Never throws.
 */
const SWEEP_WINDOW_MS = 10 * 60 * 1000;
const SWEEP_PAGE_LIMIT = 50;
const SWEEP_MAX_PAGES = 3;

export async function sweepMissedGrants(
  guild: Guild,
  store: ConfigStore,
  now: number = Date.now(),
): Promise<void> {
  const fetchAuditLogs = (
    guild as unknown as { fetchAuditLogs?: unknown }
  ).fetchAuditLogs;
  if (typeof fetchAuditLogs !== "function") return;

  let before: string | undefined;
  for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
    let logs: unknown;
    try {
      logs = await (
        fetchAuditLogs as (
          options: { type: AuditLogEvent; limit: number; before?: string },
        ) => Promise<unknown>
      ).call(guild, {
        type: AuditLogEvent.MemberRoleUpdate,
        limit: SWEEP_PAGE_LIMIT,
        ...(before ? { before } : {}),
      });
    } catch (error) {
      console.error(
        `[wild] guard: startup sweep could not read the audit log: ${describeDiscordError(error)}`,
      );
      return;
    }
    const entries = auditLogCandidates(logs);
    if (entries.length === 0) return;
    for (const entry of entries) {
      if (
        typeof entry.createdTimestamp === "number" &&
        now - entry.createdTimestamp > SWEEP_WINDOW_MS
      ) {
        continue;
      }
      await guardAuditLogEntry(entry, guild, store).catch(() => undefined);
    }
    // Entries arrive newest first: once the oldest entry on a page
    // is outside the window, no later page can hold anything
    // in-window.
    const oldest = entries[entries.length - 1];
    if (
      typeof oldest?.createdTimestamp === "number" &&
      now - oldest.createdTimestamp > SWEEP_WINDOW_MS
    ) {
      return;
    }
    if (!oldest?.id) return;
    before = oldest.id;
  }
}

export { getOffenseCount };
