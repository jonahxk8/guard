import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { LeaderboardTimeframe } from "./activity.js";

export interface GuildSettings {
  protectedRoleIds: string[];
  allowedUserIds: string[];
  allowedRoleIds: string[];
  fgStaffUserIds: string[];
  fgStaffRoleIds: string[];
  fgRoles: Record<string, FgRoleAccess>;
  /** Role all FG roles sit under (Bleed-style base role). Null = not set. */
  fgBaseRoleId: string | null;
  /** FG role id -> owner user id. One OWNED FG role per member (Wild rule); several may be held. */
  fgRoleOwners: Record<string, string>;
  /**
   * Main FG role: user id -> role id. One main per member — the crew
   * their messages and VC time count toward. Set automatically to a
   * member's first FG role; switchable with /fg main (or ,main).
   */
  fgMains: Record<string, string>;
  /**
   * FG role id -> user ids authorised to share that role. The FG role
   * owner, the server owner, and whitelisted staff are always authorised
   * and are not listed here. A member gets listed by /fg auth add
   * (permission to share only — they do not get the role itself). The
   * old /fg assign command also listed members here; it was removed,
   * and the lists are kept so old configs still load.
   */
  fgRoleSharers: Record<string, string[]>;
  /**
   * Blacklist: user id -> protected role ids that user may never be given.
   * A blacklisted grant is removed instantly, whoever gave it (except the
   * server owner). Works for any protected role, not just one role.
   */
  blacklist: Record<string, string[]>;
  logChannelId: string | null;
  enforcementEnabled: boolean;
  /**
   * FG voice channels: FG role id -> voice channel id. Only ids in
   * this map are ever deleted by the weekly rotation — the bot never
   * deletes a channel it did not create for this feature (the one
   * exception is /fg vc setup's cleanup, which deletes any voice
   * channel named after an FG role, occupied or not).
   */
  fgVcChannels: Record<string, string>;
  /** Category the FG voice channels live under. Null = not set up. */
  fgVcCategoryId: string | null;
  /** Weekly FG VC rotation on/off. */
  fgVcEnabled: boolean;
  /** When the FG VC rotation last ran (ms since epoch). Null = never. */
  fgVcLastRotationMs: number | null;
  /**
   * Auto-posted FG leaderboard (Bleed-style): whether the 30-second
   * refresh is on, which channel the board lives in, the posted
   * message id (one message), and which window it shows — weekly
   * by default (configs without the field are treated as weekly).
   * The message is left in place when the board is turned off, and
   * re-posted when it was deleted by hand. Old configs stored two
   * ids (fgBoardMessageIds { message, voice }) — those are ignored;
   * the refresh re-posts a single board message.
   */
  fgBoardEnabled: boolean;
  /** Channel the auto-posted board lives in. Null = not set up. */
  fgBoardChannelId: string | null;
  /** Posted board message id. Null = not posted yet. */
  fgBoardMessageId: string | null;
  /** Which window the auto-posted board shows. Weekly by default. */
  fgBoardTimeframe: LeaderboardTimeframe;
  /**
   * Custom rank emotes for the auto-posted board and /fg top, one
   * string per rank (1st–10th). Empty string = the Unicode default
   * for that rank; an empty array = all defaults. Set with
   * /fg board emotes (a modal, slash only). A custom emoji must
   * come from a server Wild is in, otherwise it renders as broken
   * text — validation checks the format only.
   *
   * One list now, not one per board type: old configs stored two
   * lists (boardEmotesMessages / boardEmotesVoice). On load the
   * messages list wins when it is non-empty, else the voice list.
   */
  boardEmotes: string[];
}

export interface FgRoleAccess {
  assignUserIds: string[];
  assignRoleIds: string[];
  shareUserIds: string[];
  shareRoleIds: string[];
}

interface PersistedConfig {
  version: 1;
  guilds: Record<string, GuildSettings>;
}

const emptySettings = (): GuildSettings => ({
  protectedRoleIds: [],
  allowedUserIds: [],
  allowedRoleIds: [],
  fgStaffUserIds: [],
  fgStaffRoleIds: [],
  fgRoles: {},
  fgBaseRoleId: null,
  fgRoleOwners: {},
  fgMains: {},
  fgRoleSharers: {},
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
});

function parseOptionalSnowflake(
  value: unknown,
  fieldName: string,
  guildId: string,
): string | null {
  if (value === undefined || value === null) return null;
  if (!isSnowflake(value)) {
    throw new Error(`Wild settings field ${fieldName} for server ${guildId} is invalid.`);
  }
  return value;
}

function parseFgRoleOwners(value: unknown, guildId: string): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`FG role owners for server ${guildId} are invalid.`);
  }
  const owners: Record<string, string> = {};
  for (const [roleId, userId] of Object.entries(value)) {
    if (!isSnowflake(roleId) || !isSnowflake(userId)) {
      throw new Error(`FG role owners for server ${guildId} are invalid.`);
    }
    owners[roleId] = userId;
  }
  return owners;
}

/** Main FG role: user id -> role id. Both sides must be snowflakes. */
function parseFgMains(value: unknown, guildId: string): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`FG main roles for server ${guildId} are invalid.`);
  }
  const mains: Record<string, string> = {};
  for (const [userId, roleId] of Object.entries(value)) {
    if (!isSnowflake(userId) || !isSnowflake(roleId)) {
      throw new Error(`FG main roles for server ${guildId} are invalid.`);
    }
    mains[userId] = roleId;
  }
  return mains;
}

/** FG role id -> voice channel id. Both sides must be snowflakes. */
function parseFgVcChannels(value: unknown, guildId: string): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`FG voice channels for server ${guildId} are invalid.`);
  }
  const channels: Record<string, string> = {};
  for (const [roleId, channelId] of Object.entries(value)) {
    if (!isSnowflake(roleId) || !isSnowflake(channelId)) {
      throw new Error(`FG voice channels for server ${guildId} are invalid.`);
    }
    channels[roleId] = channelId;
  }
  return channels;
}

/** Auto-posted board message id. Undefined = not posted. Old configs stored fgBoardMessageIds { message, voice } — ignored, never read. */
function parseFgBoardMessageId(
  value: unknown,
  guildId: string,
): string | null {
  return parseOptionalSnowflake(value, "fgBoardMessageId", guildId);
}

/**
 * Which window the auto-posted board shows. Undefined = weekly:
 * configs from before the timeframe existed, and fresh configs,
 * both show the weekly board. Anything else is invalid config.
 */
function parseBoardTimeframe(
  value: unknown,
  guildId: string,
): LeaderboardTimeframe {
  if (value === undefined) return "weekly";
  if (value === "daily" || value === "weekly" || value === "monthly") {
    return value;
  }
  throw new Error(`fgBoardTimeframe for server ${guildId} is invalid.`);
}

/**
 * The single custom-rank-emote list. A new-style `boardEmotes`
 * list wins when present; otherwise migrate the old per-type
 * lists — messages when non-empty, else voice. Old lists are
 * never written back.
 */
function parseBoardEmotes(
  candidate: Record<string, unknown>,
  guildId: string,
): string[] {
  if (candidate.boardEmotes !== undefined) {
    return parseOptionalStringArray(
      candidate.boardEmotes,
      "boardEmotes",
      guildId,
    );
  }
  const messages = parseOptionalStringArray(
    candidate.boardEmotesMessages,
    "boardEmotesMessages",
    guildId,
  );
  if (messages.length > 0) return messages;
  return parseOptionalStringArray(
    candidate.boardEmotesVoice,
    "boardEmotesVoice",
    guildId,
  );
}

/** Optional list of strings (custom rank emotes). Undefined = []. Non-strings throw; extra entries past 10 are dropped. */
function parseOptionalStringArray(
  value: unknown,
  field: string,
  guildId: string,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${field} for server ${guildId} is invalid.`);
  }
  return (value as string[]).slice(0, 10);
}

/** Optional boolean flag. Undefined = false. */
function parseOptionalBoolean(
  value: unknown,
  fieldName: string,
  guildId: string,
): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new Error(`Wild settings field ${fieldName} for server ${guildId} is invalid.`);
  }
  return value;
}

/** Optional ms-since-epoch timestamp. Undefined = never. */
function parseOptionalTimestamp(
  value: unknown,
  fieldName: string,
  guildId: string,
): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw new Error(`Wild settings field ${fieldName} for server ${guildId} is invalid.`);
  }
  return value;
}

function isSnowflake(value: unknown): value is string {
  return typeof value === "string" && /^\d{5,25}$/.test(value);
}

function isSnowflakeArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isSnowflake);
}

function parseOptionalSnowflakeArray(
  value: unknown,
  fieldName: string,
  guildId: string,
): string[] {
  if (value === undefined) return [];
  if (!isSnowflakeArray(value)) {
    throw new Error(`Wild settings field ${fieldName} for server ${guildId} is invalid.`);
  }
  return [...value];
}

function parseFgRoleSharers(value: unknown, guildId: string): Record<string, string[]> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`FG role sharers for server ${guildId} are invalid.`);
  }
  const map: Record<string, string[]> = {};
  for (const [roleId, userIds] of Object.entries(value)) {
    if (!isSnowflake(roleId) || !isSnowflakeArray(userIds)) {
      throw new Error(`FG role sharers for server ${guildId} are invalid.`);
    }
    map[roleId] = [...new Set(userIds)];
  }
  return map;
}

function parseBlacklist(value: unknown, guildId: string): Record<string, string[]> {
  if (value === undefined) return {};
  // Lenient: also accept an array of { userId, roleId } pairs.
  if (Array.isArray(value)) {
    const map: Record<string, string[]> = {};
    for (const entry of value) {
      if (typeof entry !== "object" || entry === null) {
        throw new Error(`Blacklist settings for server ${guildId} are invalid.`);
      }
      const { userId, roleId } = entry as Record<string, unknown>;
      if (!isSnowflake(userId) || !isSnowflake(roleId)) {
        throw new Error(`Blacklist settings for server ${guildId} are invalid.`);
      }
      const list = map[userId] ?? (map[userId] = []);
      if (!list.includes(roleId)) list.push(roleId);
    }
    return map;
  }
  if (typeof value !== "object" || value === null) {
    throw new Error(`Blacklist settings for server ${guildId} are invalid.`);
  }
  const map: Record<string, string[]> = {};
  for (const [userId, roleIds] of Object.entries(value)) {
    if (!isSnowflake(userId) || !isSnowflakeArray(roleIds)) {
      throw new Error(`Blacklist settings for server ${guildId} are invalid.`);
    }
    map[userId] = [...new Set(roleIds)];
  }
  return map;
}

function parseFgRoles(value: unknown, guildId: string): Record<string, FgRoleAccess> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`FG role settings for server ${guildId} are invalid.`);
  }

  const roles: Record<string, FgRoleAccess> = {};
  for (const [roleId, rawAccess] of Object.entries(value)) {
    if (!isSnowflake(roleId) || typeof rawAccess !== "object" || rawAccess === null) {
      throw new Error(`FG role settings for server ${guildId} are invalid.`);
    }
    const access = rawAccess as Record<string, unknown>;
    roles[roleId] = {
      assignUserIds: parseOptionalSnowflakeArray(
        access.assignUserIds,
        "assignUserIds",
        guildId,
      ),
      assignRoleIds: parseOptionalSnowflakeArray(
        access.assignRoleIds,
        "assignRoleIds",
        guildId,
      ),
      shareUserIds: parseOptionalSnowflakeArray(
        access.shareUserIds,
        "shareUserIds",
        guildId,
      ),
      shareRoleIds: parseOptionalSnowflakeArray(
        access.shareRoleIds,
        "shareRoleIds",
        guildId,
      ),
    };
  }
  return roles;
}

function parseSettings(value: unknown, guildId: string): GuildSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Wild settings for server ${guildId} are invalid.`);
  }

  const candidate = value as Record<string, unknown>;
  // Only the enforcement flag is strictly validated here.
  // protectedRoleIds / allowedUserIds default to [] when absent (an
  // old or hand-edited config without them loads as "nothing
  // protected yet", instead of refusing to start the whole bot).
  // A present-but-malformed value still throws — and load() skips
  // just that guild instead of bricking every guild.
  if (
    !(
      candidate.enforcementEnabled === undefined ||
      typeof candidate.enforcementEnabled === "boolean"
    )
  ) {
    throw new Error(`Wild settings for server ${guildId} are invalid.`);
  }

  return {
    protectedRoleIds: parseOptionalSnowflakeArray(
      candidate.protectedRoleIds,
      "protectedRoleIds",
      guildId,
    ),
    allowedUserIds: parseOptionalSnowflakeArray(
      candidate.allowedUserIds,
      "allowedUserIds",
      guildId,
    ),
    allowedRoleIds: parseOptionalSnowflakeArray(
      candidate.allowedRoleIds,
      "allowedRoleIds",
      guildId,
    ),
    fgStaffUserIds: parseOptionalSnowflakeArray(
      candidate.fgStaffUserIds,
      "fgStaffUserIds",
      guildId,
    ),
    fgStaffRoleIds: parseOptionalSnowflakeArray(
      candidate.fgStaffRoleIds,
      "fgStaffRoleIds",
      guildId,
    ),
    fgRoles: parseFgRoles(candidate.fgRoles, guildId),
    fgBaseRoleId: parseOptionalSnowflake(
      candidate.fgBaseRoleId,
      "fgBaseRoleId",
      guildId,
    ),
    // fgAwardRoleId was removed (the award system is gone). Old configs
    // may still have it stored — it is ignored here, never read back,
    // and never written again, so those configs still load fine.
    fgRoleOwners: parseFgRoleOwners(candidate.fgRoleOwners, guildId),
    fgMains: parseFgMains(candidate.fgMains, guildId),
    fgRoleSharers: parseFgRoleSharers(candidate.fgRoleSharers, guildId),
    blacklist: parseBlacklist(candidate.blacklist, guildId),
    logChannelId: parseOptionalSnowflake(
      candidate.logChannelId,
      "logChannelId",
      guildId,
    ),
    enforcementEnabled: candidate.enforcementEnabled ?? true,
    fgVcChannels: parseFgVcChannels(candidate.fgVcChannels, guildId),
    fgVcCategoryId: parseOptionalSnowflake(
      candidate.fgVcCategoryId,
      "fgVcCategoryId",
      guildId,
    ),
    fgVcEnabled: parseOptionalBoolean(
      candidate.fgVcEnabled,
      "fgVcEnabled",
      guildId,
    ),
    fgVcLastRotationMs: parseOptionalTimestamp(
      candidate.fgVcLastRotationMs,
      "fgVcLastRotationMs",
      guildId,
    ),
    fgBoardEnabled: parseOptionalBoolean(
      candidate.fgBoardEnabled,
      "fgBoardEnabled",
      guildId,
    ),
    fgBoardChannelId: parseOptionalSnowflake(
      candidate.fgBoardChannelId,
      "fgBoardChannelId",
      guildId,
    ),
    fgBoardMessageId: parseFgBoardMessageId(
      candidate.fgBoardMessageId,
      guildId,
    ),
    fgBoardTimeframe: parseBoardTimeframe(
      candidate.fgBoardTimeframe,
      guildId,
    ),
    boardEmotes: parseBoardEmotes(candidate, guildId),
  };
}

/** Is this user blacklisted from this protected role? */
export function isBlacklisted(
  settings: GuildSettings,
  userId: string,
  roleId: string,
): boolean {
  return (settings.blacklist?.[userId] ?? []).includes(roleId);
}

/** Total number of blacklist pairs (user, role) in this server. */
export function blacklistCount(settings: GuildSettings): number {
  return Object.values(settings.blacklist ?? {}).reduce(
    (total, roleIds) => total + roleIds.length,
    0,
  );
}

/** Every blacklist pair, as { userId, roleId }. */
export function blacklistEntries(settings: GuildSettings): Array<{
  userId: string;
  roleId: string;
}> {
  return Object.entries(settings.blacklist ?? {}).flatMap(([userId, roleIds]) =>
    roleIds.map((roleId) => ({ userId, roleId })),
  );
}

export class ConfigStore {
  private readonly settings = new Map<string, GuildSettings>();
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly filePath = path.resolve(
    process.env.WILD_CONFIG_PATH ?? "data/wild-config.json",
  );

  async load(): Promise<void> {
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
        return;
      }
      throw error;
    }

    const parsed: unknown = JSON.parse(source);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      !("version" in parsed) ||
      parsed.version !== 1 ||
      !("guilds" in parsed) ||
      typeof parsed.guilds !== "object" ||
      parsed.guilds === null ||
      Array.isArray(parsed.guilds)
    ) {
      throw new Error("Wild's saved settings file has an unsupported format.");
    }

    // One bad guild must never brick the whole bot: skip it, log
    // why, and keep the rest. That guild starts with empty settings
    // (nothing protected, nobody whitelisted) until it is set up
    // again — a loud log line, not a crash loop on Railway.
    for (const [guildId, settings] of Object.entries(parsed.guilds)) {
      if (!isSnowflake(guildId)) {
        console.error(
          `[wild] skipping saved settings for invalid server ID ${guildId}.`,
        );
        continue;
      }
      try {
        this.settings.set(guildId, parseSettings(settings, guildId));
      } catch (error) {
        console.error(
          `[wild] skipping saved settings for server ${guildId}: ` +
            `${error instanceof Error ? error.message : String(error)} ` +
            `That server starts with empty settings — run /protect and /whitelist again to re-set it up.`,
        );
      }
    }
  }

  get(guildId: string): GuildSettings {
    const current = this.settings.get(guildId);
    return current
      ? {
          protectedRoleIds: [...current.protectedRoleIds],
          allowedUserIds: [...current.allowedUserIds],
          allowedRoleIds: [...current.allowedRoleIds],
          fgStaffUserIds: [...current.fgStaffUserIds],
          fgStaffRoleIds: [...current.fgStaffRoleIds],
          fgRoles: Object.fromEntries(
            Object.entries(current.fgRoles).map(([roleId, access]) => [
              roleId,
              {
                assignUserIds: [...access.assignUserIds],
                assignRoleIds: [...access.assignRoleIds],
                shareUserIds: [...access.shareUserIds],
                shareRoleIds: [...access.shareRoleIds],
              },
            ]),
          ),
          fgBaseRoleId: current.fgBaseRoleId ?? null,
          fgRoleOwners: { ...current.fgRoleOwners },
          fgMains: { ...(current.fgMains ?? {}) },
          fgRoleSharers: Object.fromEntries(
            Object.entries(current.fgRoleSharers ?? {}).map(([roleId, userIds]) => [
              roleId,
              [...userIds],
            ]),
          ),
          blacklist: Object.fromEntries(
            Object.entries(current.blacklist ?? {}).map(([userId, roleIds]) => [
              userId,
              [...roleIds],
            ]),
          ),
          logChannelId: current.logChannelId,
          enforcementEnabled: current.enforcementEnabled,
          fgVcChannels: { ...(current.fgVcChannels ?? {}) },
          fgVcCategoryId: current.fgVcCategoryId ?? null,
          fgVcEnabled: current.fgVcEnabled ?? false,
          fgVcLastRotationMs: current.fgVcLastRotationMs ?? null,
          fgBoardEnabled: current.fgBoardEnabled ?? false,
          fgBoardChannelId: current.fgBoardChannelId ?? null,
          fgBoardMessageId: current.fgBoardMessageId ?? null,
          fgBoardTimeframe: current.fgBoardTimeframe ?? "weekly",
          boardEmotes: [...(current.boardEmotes ?? [])],
        }
      : emptySettings();
  }

  async set(guildId: string, next: GuildSettings): Promise<void> {
    const previous = this.settings.get(guildId);
    this.settings.set(guildId, {
      protectedRoleIds: [...next.protectedRoleIds],
      allowedUserIds: [...next.allowedUserIds],
      allowedRoleIds: [...next.allowedRoleIds],
      fgStaffUserIds: [...next.fgStaffUserIds],
      fgStaffRoleIds: [...next.fgStaffRoleIds],
      fgRoles: Object.fromEntries(
        Object.entries(next.fgRoles).map(([roleId, access]) => [
          roleId,
          {
            assignUserIds: [...access.assignUserIds],
            assignRoleIds: [...access.assignRoleIds],
            shareUserIds: [...access.shareUserIds],
            shareRoleIds: [...access.shareRoleIds],
          },
        ]),
      ),
      fgBaseRoleId: next.fgBaseRoleId ?? null,
      fgRoleOwners: { ...(next.fgRoleOwners ?? {}) },
      fgMains: { ...(next.fgMains ?? {}) },
      fgRoleSharers: Object.fromEntries(
        Object.entries(next.fgRoleSharers ?? {}).map(([roleId, userIds]) => [
          roleId,
          [...userIds],
        ]),
      ),
      blacklist: Object.fromEntries(
        Object.entries(next.blacklist ?? {}).map(([userId, roleIds]) => [
          userId,
          [...roleIds],
        ]),
      ),
      logChannelId: next.logChannelId,
      enforcementEnabled: next.enforcementEnabled,
      fgVcChannels: { ...(next.fgVcChannels ?? {}) },
      fgVcCategoryId: next.fgVcCategoryId ?? null,
      fgVcEnabled: next.fgVcEnabled ?? false,
      fgVcLastRotationMs: next.fgVcLastRotationMs ?? null,
      fgBoardEnabled: next.fgBoardEnabled ?? false,
      fgBoardChannelId: next.fgBoardChannelId ?? null,
      fgBoardMessageId: next.fgBoardMessageId ?? null,
      fgBoardTimeframe: next.fgBoardTimeframe ?? "weekly",
      boardEmotes: [...(next.boardEmotes ?? [])],
    });

    const snapshot: PersistedConfig = {
      version: 1,
      guilds: Object.fromEntries(this.settings),
    };
    const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;

    this.writeQueue = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        // Best-effort backup of the previous settings before overwriting.
        await copyFile(this.filePath, `${this.filePath}.bak`).catch(() => undefined);
        await mkdir(path.dirname(this.filePath), { recursive: true });
        const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(temporaryPath, serialized, { mode: 0o600 });
        await rename(temporaryPath, this.filePath);
      });

    try {
      await this.writeQueue;
    } catch (error) {
      if (previous) {
        this.settings.set(guildId, previous);
      } else {
        this.settings.delete(guildId);
      }
      throw error;
    }
  }
}
