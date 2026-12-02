import assert from "node:assert/strict";
import test from "node:test";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { ConfigStore, GuildSettings } from "./config-store.js";
import { ActivityStore } from "./activity.js";
import { handleFgCommand } from "./fg-booster.js";
import { ADMIN_ROLE_IDS } from "./authorization.js";
import {
  isFgVcRotationDue,
  rotateDueGuilds,
  rotateFgVcs,
  setupFgVcs,
} from "./fg-vc.js";

const GUILD_ID = "111111111111111111";
const GUILD_B_ID = "121212121212121212";
const GUILD_C_ID = "131313131313131313";
const OWNER_ID = "999999999999999999";
const MEMBER_ID = "222222222222222222";
const CAT_ID = "444444444444444444";
const LOG_CHANNEL_ID = "555555555555555555";
const DAY_MS = 24 * 60 * 60 * 1_000;
/** Noon UTC today: seeded activity never crosses a UTC midnight. */
const NOON_TODAY = Date.now() - (Date.now() % DAY_MS) + 12 * 60 * 60 * 1_000;

function fgRoleAccess(): GuildSettings["fgRoles"][string] {
  return { assignUserIds: [], assignRoleIds: [], shareUserIds: [], shareRoleIds: [] };
}

function makeSettings(partial: Partial<GuildSettings> = {}): GuildSettings {
  return {
    protectedRoleIds: [],
    allowedUserIds: [],
    allowedRoleIds: [],
    fgStaffUserIds: [],
    fgStaffRoleIds: [],
    fgRoles: {},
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

function createStore(initialSettings: GuildSettings = makeSettings()) {
  let settings = initialSettings;
  const store = {
    get: (guildId: string) => {
      assert.equal(guildId, GUILD_ID);
      return JSON.parse(JSON.stringify(settings)) as GuildSettings;
    },
    set: async (guildId: string, next: GuildSettings) => {
      assert.equal(guildId, GUILD_ID);
      settings = JSON.parse(JSON.stringify(next)) as GuildSettings;
    },
  } as unknown as ConfigStore;
  return { store, getSettings: () => settings };
}

interface MockOverwrite {
  id: string;
  allow: Set<bigint>;
  deny: Set<bigint>;
}

interface MockChannel {
  id: string;
  name: string;
  type: number;
  parentId: string | null;
  members: { size: number };
  deleted: boolean;
  isTextBased?: () => boolean;
  send?: (options: Record<string, unknown>) => Promise<unknown>;
  delete: () => Promise<void>;
  setName: (name: string) => Promise<MockChannel>;
  permissionOverwrites: {
    cache: Map<string, MockOverwrite>;
    /** Every edit call, in order (for "untouched when already correct" tests). */
    edits: Array<{ id: string; allow?: bigint[]; deny?: bigint[] }>;
    edit: (
      id: string,
      options: { allow?: bigint[]; deny?: bigint[] },
    ) => Promise<void>;
  };
}

function roleId(index: number): string {
  return `7000000000000000${String(index).padStart(2, "0")}`;
}

function createMockGuild(options: {
  id?: string;
  canManageChannels?: boolean;
  fgRoleNames?: Record<string, string>;
  includeAdminRole?: boolean;
} = {}) {
  const guildId = options.id ?? GUILD_ID;
  const channels = new Map<string, MockChannel>();
  const roles = new Map<string, { id: string; name: string }>();
  for (const [id, name] of Object.entries(options.fgRoleNames ?? {})) {
    roles.set(id, { id, name });
  }
  if (options.includeAdminRole !== false) {
    roles.set(ADMIN_ROLE_IDS[0], { id: ADMIN_ROLE_IDS[0], name: "Staff" });
  }
  const created: Array<Record<string, unknown>> = [];
  const logSends: Array<Record<string, unknown>> = [];
  let channelCounter = 0;
  const makeChannel = (init: {
    id?: string;
    name: string;
    type: number;
    parentId?: string | null;
    memberCount?: number;
    isLogChannel?: boolean;
    /** Seed the permission-overwrite cache (old-rule channels use this). */
    overwrites?: Array<{ id: string; allow?: bigint[]; deny?: bigint[] }>;
  }): MockChannel => {
    const overwritesCache = new Map<string, MockOverwrite>();
    for (const entry of init.overwrites ?? []) {
      overwritesCache.set(entry.id, {
        id: entry.id,
        allow: new Set(entry.allow ?? []),
        deny: new Set(entry.deny ?? []),
      });
    }
    const edits: Array<{ id: string; allow?: bigint[]; deny?: bigint[] }> = [];
    const channel: MockChannel = {
      id: init.id ?? `8000000000000000${String(channelCounter++).padStart(2, "0")}`,
      name: init.name,
      type: init.type,
      parentId: init.parentId ?? null,
      members: { size: init.memberCount ?? 0 },
      deleted: false,
      delete: async () => {
        channel.deleted = true;
        channels.delete(channel.id);
      },
      setName: async (name: string) => {
        channel.name = name;
        return channel;
      },
      permissionOverwrites: {
        cache: overwritesCache,
        edits,
        edit: async (
          id: string,
          options: { allow?: bigint[]; deny?: bigint[] },
        ) => {
          edits.push({ id, ...options });
          overwritesCache.set(id, {
            id,
            allow: new Set(options.allow ?? []),
            deny: new Set(options.deny ?? []),
          });
        },
      },
    };
    if (init.isLogChannel) {
      channel.isTextBased = () => true;
      channel.send = async (sendOptions: Record<string, unknown>) => {
        logSends.push(sendOptions);
        return { id: "900000000000000000" };
      };
    }
    channels.set(channel.id, channel);
    return channel;
  };
  const memberById = (id: string) => ({
    id,
    permissions: { has: () => false },
    roles: { cache: { has: () => false, some: () => false } },
  });
  const guild = {
    id: guildId,
    ownerId: OWNER_ID,
    roles: {
      cache: roles,
      everyone: { id: guildId },
    },
    channels: {
      cache: channels,
      create: async (createOptions: Record<string, unknown>) => {
        created.push(createOptions);
        return makeChannel({
          name: createOptions.name as string,
          type: createOptions.type as number,
          parentId: (createOptions.parent as string | undefined) ?? null,
          overwrites: createOptions.permissionOverwrites as Array<{
            id: string;
            allow?: bigint[];
            deny?: bigint[];
          }>,
        });
      },
      fetch: async (id: string) => channels.get(id) ?? null,
    },
    members: {
      me: {
        permissions: {
          has: (permission: bigint) =>
            options.canManageChannels !== false &&
            permission === PermissionFlagsBits.ManageChannels,
        },
      },
      fetchMe: async () => guild.members.me,
      fetch: async (arg: string | { user: string }) => {
        const id = typeof arg === "string" ? arg : arg.user;
        return memberById(id);
      },
    },
  };
  return { guild, channels, roles, created, logSends, makeChannel };
}

function seedMessages(
  activity: ActivityStore,
  roleIdValue: string,
  count: number,
  atMs: number = NOON_TODAY,
): void {
  for (let i = 0; i < count; i++) {
    activity.recordMessage(GUILD_ID, roleIdValue, MEMBER_ID, atMs, `vc-${roleIdValue}-${i}`);
  }
}

function seedMessagesForGuild(
  activity: ActivityStore,
  guildId: string,
  roleIdValue: string,
  count: number,
  atMs: number = NOON_TODAY,
): void {
  for (let i = 0; i < count; i++) {
    activity.recordMessage(guildId, roleIdValue, MEMBER_ID, atMs, `vc-${guildId}-${roleIdValue}-${i}`);
  }
}

function fgRolesFor(count: number): {
  fgRoles: GuildSettings["fgRoles"];
  fgRoleOwners: Record<string, string>;
  fgRoleNames: Record<string, string>;
} {
  const fgRoles: GuildSettings["fgRoles"] = {};
  const fgRoleOwners: Record<string, string> = {};
  const fgRoleNames: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    fgRoles[roleId(i)] = fgRoleAccess();
    fgRoleOwners[roleId(i)] = OWNER_ID;
    fgRoleNames[roleId(i)] = `Crew ${i}`;
  }
  return { fgRoles, fgRoleOwners, fgRoleNames };
}

// ---------------------------------------------------------------------------
// Ranking + creation
// ---------------------------------------------------------------------------

test("rotation gives VCs to the top 7 by last-7-days score and none to the rest", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(10);
  const { guild, channels, makeChannel } = createMockGuild({ fgRoleNames });
  makeChannel({ id: CAT_ID, name: "FG VCs", type: ChannelType.GuildCategory });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcCategoryId: CAT_ID,
      fgVcEnabled: true,
    }),
  );
  const activity = new ActivityStore(null);
  // Crew i gets (9 - i) messages: Crew 0 leads, Crew 8 trails, Crew 9 has none.
  for (let i = 0; i < 9; i++) seedMessages(activity, roleId(i), 9 - i);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(result.ok, true);
  assert.equal(result.created.length, 7);
  assert.deepEqual(
    result.created.map((entry) => entry.roleName),
    ["Crew 0", "Crew 1", "Crew 2", "Crew 3", "Crew 4", "Crew 5", "Crew 6"],
  );
  assert.equal(result.deleted.length, 0);
  // Every new VC sits under the stored category.
  for (const entry of result.created) {
    const channel = channels.get(entry.channelId!);
    assert.equal(channel?.parentId, CAT_ID);
    assert.equal(channel?.name, entry.roleName);
    assert.equal(channel?.type, ChannelType.GuildVoice);
  }
  // Crew 7 (2 pts), Crew 8 (1 pt), Crew 9 (0 pts): no VC.
  assert.equal(Object.keys(config.getSettings().fgVcChannels).length, 7);
  assert.equal(config.getSettings().fgVcLastRotationMs, NOON_TODAY);
});

test("a VC created for a top-7 role has the right overwrites", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, created } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({ fgRoles, fgRoleOwners, fgVcEnabled: true }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 3);

  await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(created.length, 1);
  const overwrites = created[0].permissionOverwrites as Array<{
    id: string;
    allow?: bigint[];
    deny?: bigint[];
  }>;
  const everyone = overwrites.find((entry) => entry.id === GUILD_ID);
  // Everyone can see the channel and who's in it, but cannot join:
  // View Channel allowed, Connect explicitly denied (a neutral
  // Connect would still let @everyone join through the server-wide
  // base permission). View is never denied.
  assert.ok(everyone?.allow?.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(everyone?.deny?.includes(PermissionFlagsBits.Connect));
  assert.ok(!everyone?.deny?.includes(PermissionFlagsBits.ViewChannel));
  const fgRole = overwrites.find((entry) => entry.id === roleId(0));
  assert.ok(fgRole?.allow?.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(fgRole?.allow?.includes(PermissionFlagsBits.Connect));
  assert.ok(fgRole?.allow?.includes(PermissionFlagsBits.Speak));
  const admin = overwrites.find((entry) => entry.id === ADMIN_ROLE_IDS[0]);
  assert.ok(admin?.allow?.includes(PermissionFlagsBits.ViewChannel));
  assert.ok(admin?.allow?.includes(PermissionFlagsBits.Connect));
  assert.ok(!admin?.allow?.includes(PermissionFlagsBits.Speak));
});

/**
 * Discord's overwrite resolution, simplified to the three bits
 * this feature cares about: a role allow beats an @everyone deny,
 * and an @everyone deny blocks anyone without a role allow.
 * Used to assert joinability from the overwrite objects alone.
 */
function canConnect(
  channel: MockChannel,
  memberRoleIds: string[],
): boolean {
  const everyone = channel.permissionOverwrites.cache.get(GUILD_ID);
  const roleAllows = memberRoleIds.some((roleIdValue) =>
    channel.permissionOverwrites.cache
      .get(roleIdValue)
      ?.allow.has(PermissionFlagsBits.Connect),
  );
  const everyoneDenies = everyone?.deny.has(PermissionFlagsBits.Connect) ?? false;
  return roleAllows || !everyoneDenies;
}

test("a rotation VC is visible to everyone but joinable only by holders", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, channels } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({ fgRoles, fgRoleOwners, fgVcEnabled: true }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 3);
  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );
  assert.equal(result.created.length, 1);
  const channel = channels.get(result.created[0].channelId!);
  assert.ok(channel);
  // @everyone can see the channel (View allowed) but not join it.
  assert.equal(
    channel.permissionOverwrites.cache
      .get(GUILD_ID)
      ?.allow.has(PermissionFlagsBits.ViewChannel),
    true,
  );
  assert.equal(canConnect(channel, []), false);
  // A holder can connect; a staff admin can too.
  assert.equal(canConnect(channel, [roleId(0)]), true);
  assert.equal(canConnect(channel, [ADMIN_ROLE_IDS[0]]), true);
});

test("rotate fixes the overwrites on a managed channel made under the old hidden rule", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  // Old rule: @everyone denied View Channel entirely; the FG role
  // and staff admin overwrites are already as the new rule wants.
  const oldChannel = makeChannel({
    name: "Crew 0",
    type: ChannelType.GuildVoice,
    overwrites: [
      { id: GUILD_ID, allow: [], deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: roleId(0),
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.Connect,
          PermissionFlagsBits.Speak,
        ],
        deny: [],
      },
      {
        id: ADMIN_ROLE_IDS[0],
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
        deny: [],
      },
    ],
  });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: oldChannel.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 3);
  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.deepEqual(
    result.updated.map((entry) => entry.roleName),
    ["Crew 0"],
  );
  assert.equal(result.created.length, 0);
  // Only the @everyone overwrite needed an edit; the FG role and
  // staff admin overwrites already matched and were untouched.
  assert.equal(oldChannel.permissionOverwrites.edits.length, 1);
  assert.equal(oldChannel.permissionOverwrites.edits[0].id, GUILD_ID);
  const everyone = oldChannel.permissionOverwrites.cache.get(GUILD_ID);
  assert.equal(everyone?.allow.has(PermissionFlagsBits.ViewChannel), true);
  assert.equal(everyone?.deny.has(PermissionFlagsBits.Connect), true);
  assert.equal(everyone?.deny.has(PermissionFlagsBits.ViewChannel), false);
  // The FG role and staff admin overwrites are unchanged.
  const fgRole = oldChannel.permissionOverwrites.cache.get(roleId(0));
  assert.equal(fgRole?.allow.has(PermissionFlagsBits.ViewChannel), true);
  assert.equal(fgRole?.allow.has(PermissionFlagsBits.Connect), true);
  assert.equal(fgRole?.allow.has(PermissionFlagsBits.Speak), true);
  const admin = oldChannel.permissionOverwrites.cache.get(ADMIN_ROLE_IDS[0]);
  assert.equal(admin?.allow.has(PermissionFlagsBits.ViewChannel), true);
  assert.equal(admin?.allow.has(PermissionFlagsBits.Connect), true);
  // And a non-holder still cannot connect after the fix.
  assert.equal(canConnect(oldChannel, []), false);
  assert.equal(canConnect(oldChannel, [roleId(0)]), true);
});

test("rotate leaves a managed channel untouched when its overwrites already match", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const channel = makeChannel({
    name: "Crew 0",
    type: ChannelType.GuildVoice,
    overwrites: [
      {
        id: GUILD_ID,
        allow: [PermissionFlagsBits.ViewChannel],
        deny: [PermissionFlagsBits.Connect],
      },
      {
        id: roleId(0),
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.Connect,
          PermissionFlagsBits.Speak,
        ],
        deny: [],
      },
      {
        id: ADMIN_ROLE_IDS[0],
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
        deny: [],
      },
    ],
  });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: channel.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 3);
  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );
  assert.equal(result.updated.length, 0);
  assert.equal(channel.permissionOverwrites.edits.length, 0);
});

test("activity older than 7 days does not earn a VC", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({ fgRoles, fgRoleOwners, fgVcEnabled: true }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 50, NOON_TODAY - 10 * DAY_MS);
  seedMessages(activity, roleId(1), 1, NOON_TODAY);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.deepEqual(
    result.created.map((entry) => entry.roleName),
    ["Crew 1"],
  );
});

test("ties break deterministically: more messages first, then role id", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(8);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({ fgRoles, fgRoleOwners, fgVcEnabled: true }),
  );
  const activity = new ActivityStore(null);
  // Crew 0..6 get 10 messages each (10 pts). Crew 7 gets 5 messages
  // + 150 VC seconds (5 + 5 = 10 pts) — tied on points, fewer
  // messages, so it loses the 7th slot to Crew 6.
  for (let i = 0; i < 7; i++) seedMessages(activity, roleId(i), 10);
  seedMessages(activity, roleId(7), 5);
  activity.creditVc(GUILD_ID, roleId(7), MEMBER_ID, NOON_TODAY, NOON_TODAY + 150_000);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.deepEqual(
    result.created.map((entry) => entry.roleName),
    ["Crew 0", "Crew 1", "Crew 2", "Crew 3", "Crew 4", "Crew 5", "Crew 6"],
  );
});

// ---------------------------------------------------------------------------
// Deletion, rename, keeping
// ---------------------------------------------------------------------------

test("a role that drops out of the top 7 loses its VC even when occupied", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const doomed = makeChannel({
    name: "Crew 1",
    type: ChannelType.GuildVoice,
    memberCount: 3,
  });
  const kept = makeChannel({ name: "Crew 0", type: ChannelType.GuildVoice });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: kept.id, [roleId(1)]: doomed.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 5);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(doomed.deleted, true);
  assert.deepEqual(
    result.deleted.map((entry) => entry.roleName),
    ["Crew 1"],
  );
  assert.equal(kept.deleted, false);
  assert.deepEqual(config.getSettings().fgVcChannels, { [roleId(0)]: kept.id });
});

test("a top-7 VC with nobody in it is kept", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const empty = makeChannel({
    name: "Crew 0",
    type: ChannelType.GuildVoice,
    memberCount: 0,
  });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: empty.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 2);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(empty.deleted, false);
  assert.equal(result.created.length, 0);
  assert.equal(result.deleted.length, 0);
  assert.deepEqual(config.getSettings().fgVcChannels, { [roleId(0)]: empty.id });
});

test("a deleted FG role's VC is removed on rotation instead of surviving forever", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  // roleId(1) was deleted from Discord: it is still registered in
  // settings and still has recent activity, so it still ranks in the
  // top 7 — but the guild no longer has the role.
  const { guild, makeChannel } = createMockGuild({
    fgRoleNames: { [roleId(0)]: fgRoleNames[roleId(0)] },
  });
  const doomed = makeChannel({ name: "Crew 1", type: ChannelType.GuildVoice });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(1)]: doomed.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(1), 5);
  seedMessages(activity, roleId(0), 2);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(doomed.deleted, true);
  assert.deepEqual(
    result.deleted.map((entry) => entry.roleId),
    [roleId(1)],
  );
  // The rotation handled it, so it is NOT skipped — and a clean
  // rotation advances the schedule.
  assert.deepEqual(result.skipped, []);
  assert.equal(config.getSettings().fgVcLastRotationMs, NOON_TODAY);
  assert.deepEqual(Object.keys(config.getSettings().fgVcChannels), [roleId(0)]);
  // The registration itself stays: /fg cleanup owns stale FG roles.
  assert.ok(config.getSettings().fgRoles[roleId(1)]);
});

test("a rotation with anything skipped does not advance the schedule", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcLastRotationMs: NOON_TODAY - 8 * DAY_MS,
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 3);
  // Creating the VC fails: Discord refuses.
  (guild.channels as { create: unknown }).create = async () => {
    throw new Error("Missing Permissions");
  };

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(result.skipped.length, 1);
  // The old timestamp stands, so the hourly check retries instead
  // of waiting a full week.
  assert.equal(
    config.getSettings().fgVcLastRotationMs,
    NOON_TODAY - 8 * DAY_MS,
  );
  assert.equal(isFgVcRotationDue(config.getSettings(), NOON_TODAY), true);
});

test("a renamed role gets its VC renamed on rotation", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel, roles } = createMockGuild({ fgRoleNames });
  const channel = makeChannel({ name: "Crew 0", type: ChannelType.GuildVoice });
  roles.set(roleId(0), { id: roleId(0), name: "Crew Alpha" });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: channel.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 2);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(channel.name, "Crew Alpha");
  assert.deepEqual(
    result.renamed.map((entry) => entry.roleName),
    ["Crew Alpha"],
  );
  assert.equal(result.created.length, 0);
});

test("a VC deleted by hand is recreated when the role is still top 7", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: "800000000000000099" },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 2);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(result.created.length, 1);
  assert.equal(result.created[0].channelId, config.getSettings().fgVcChannels[roleId(0)]);
});

// ---------------------------------------------------------------------------
// Setup cleanup (corrected rule: occupancy plays no role)
// ---------------------------------------------------------------------------

test("setup deletes every voice channel named after an FG role, occupied or not", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(3);
  const { guild, channels, makeChannel, created } = createMockGuild({ fgRoleNames });
  const occupied = makeChannel({
    name: "Crew 0",
    type: ChannelType.GuildVoice,
    memberCount: 3,
  });
  const lowerCase = makeChannel({ name: "crew 1", type: ChannelType.GuildVoice });
  const duplicate = makeChannel({ name: "Crew 0", type: ChannelType.GuildVoice });
  const unrelated = makeChannel({
    name: "General Chat",
    type: ChannelType.GuildVoice,
    memberCount: 2,
  });
  const managed = makeChannel({ name: "Crew 2", type: ChannelType.GuildVoice });
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 5);
  // Crew 2 also has activity, so the rotation keeps its managed VC —
  // the test is about the cleanup, not the rotation.
  seedMessages(activity, roleId(2), 3);
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcChannels: { [roleId(2)]: managed.id },
    }),
  );

  const result = await setupFgVcs(
    guild as unknown as Parameters<typeof setupFgVcs>[0],
    config.store,
    activity,
    null,
    NOON_TODAY,
  );

  assert.equal(result.ok, true);
  // Occupied, empty, and duplicate name-matches all go.
  assert.equal(occupied.deleted, true);
  assert.equal(lowerCase.deleted, true);
  assert.equal(duplicate.deleted, true);
  assert.deepEqual([...result.cleaned].sort(), ["Crew 0", "Crew 0", "crew 1"]);
  // Unrelated VCs and the rotation's own VC stay.
  assert.equal(unrelated.deleted, false);
  assert.equal(managed.deleted, false);
  // No category given: one named "FG VCs" was created.
  const categories = created.filter(
    (entry) => entry.type === ChannelType.GuildCategory,
  );
  assert.equal(categories.length, 1);
  assert.equal(categories[0].name, "FG VCs");
  assert.equal(config.getSettings().fgVcEnabled, true);
  const categoryChannels = [...channels.values()].filter(
    (channel) => channel.type === ChannelType.GuildCategory,
  );
  assert.equal(categoryChannels.length, 1);
  assert.equal(categoryChannels[0].name, "FG VCs");
  assert.equal(config.getSettings().fgVcCategoryId, categoryChannels[0].id);
  // First rotation ran immediately: Crew 0 is top 7, so it got a VC.
  assert.equal(result.rotation?.created.length, 1);
});

test("setup with a given category uses it instead of creating one", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel, created } = createMockGuild({ fgRoleNames });
  const given = makeChannel({ name: "My Category", type: ChannelType.GuildCategory });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const activity = new ActivityStore(null);

  const result = await setupFgVcs(
    guild as unknown as Parameters<typeof setupFgVcs>[0],
    config.store,
    activity,
    given.id,
    NOON_TODAY,
  );

  assert.equal(result.ok, true);
  assert.equal(result.categoryId, given.id);
  assert.equal(result.categoryName, "My Category");
  assert.equal(
    created.filter((entry) => entry.type === ChannelType.GuildCategory).length,
    0,
  );
  assert.equal(config.getSettings().fgVcCategoryId, given.id);
});

test("setup rejects a channel that is not a category", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const voice = makeChannel({ name: "Not a category", type: ChannelType.GuildVoice });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const activity = new ActivityStore(null);

  const result = await setupFgVcs(
    guild as unknown as Parameters<typeof setupFgVcs>[0],
    config.store,
    activity,
    voice.id,
    NOON_TODAY,
  );

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /isn't a category/i);
  assert.equal(config.getSettings().fgVcEnabled, false);
});

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

test("rotation timing: not due before 7 days, due when overdue or never run", () => {
  const base = makeSettings({ fgVcEnabled: true });
  assert.equal(isFgVcRotationDue(base, NOON_TODAY), true);
  assert.equal(
    isFgVcRotationDue({ ...base, fgVcLastRotationMs: NOON_TODAY - 6 * DAY_MS }, NOON_TODAY),
    false,
  );
  assert.equal(
    isFgVcRotationDue({ ...base, fgVcLastRotationMs: NOON_TODAY - 7 * DAY_MS }, NOON_TODAY),
    true,
  );
  assert.equal(
    isFgVcRotationDue({ ...base, fgVcLastRotationMs: NOON_TODAY - 8 * DAY_MS }, NOON_TODAY),
    true,
  );
  assert.equal(
    isFgVcRotationDue({ ...base, fgVcEnabled: false, fgVcLastRotationMs: null }, NOON_TODAY),
    false,
  );
});

test("rotateDueGuilds rotates only due guilds", async () => {
  const settingsById: Record<string, GuildSettings> = {};
  const guildA = createMockGuild({
    id: GUILD_ID,
    fgRoleNames: { [roleId(0)]: "Crew 0" },
  });
  const guildB = createMockGuild({
    id: GUILD_B_ID,
    fgRoleNames: { [roleId(0)]: "Crew 0" },
  });
  const guildC = createMockGuild({
    id: GUILD_C_ID,
    fgRoleNames: { [roleId(0)]: "Crew 0" },
  });
  const access = fgRoleAccess();
  settingsById[GUILD_ID] = makeSettings({
    fgRoles: { [roleId(0)]: access },
    fgRoleOwners: { [roleId(0)]: OWNER_ID },
    fgVcEnabled: true,
    fgVcLastRotationMs: NOON_TODAY - 8 * DAY_MS,
  });
  settingsById[GUILD_B_ID] = makeSettings({
    fgRoles: { [roleId(0)]: access },
    fgRoleOwners: { [roleId(0)]: OWNER_ID },
    fgVcEnabled: true,
    fgVcLastRotationMs: NOON_TODAY - 1 * DAY_MS,
  });
  settingsById[GUILD_C_ID] = makeSettings({
    fgRoles: { [roleId(0)]: access },
    fgRoleOwners: { [roleId(0)]: OWNER_ID },
    fgVcEnabled: false,
    fgVcLastRotationMs: null,
    fgBoardEnabled: false,
    fgBoardChannelId: null,
    fgBoardMessageId: null,
    fgBoardTimeframe: "weekly",
    boardEmotes: [],
    fgMains: {},
  });
  const store = {
    get: (guildId: string) =>
      JSON.parse(JSON.stringify(settingsById[guildId])) as GuildSettings,
    set: async (guildId: string, next: GuildSettings) => {
      settingsById[guildId] = JSON.parse(JSON.stringify(next)) as GuildSettings;
    },
  } as unknown as ConfigStore;
  const activity = new ActivityStore(null);
  seedMessagesForGuild(activity, GUILD_ID, roleId(0), 4);
  seedMessagesForGuild(activity, GUILD_B_ID, roleId(0), 4);
  seedMessagesForGuild(activity, GUILD_C_ID, roleId(0), 4);
  const client = {
    guilds: {
      cache: new Map([
        [GUILD_ID, guildA.guild],
        [GUILD_B_ID, guildB.guild],
        [GUILD_C_ID, guildC.guild],
      ]),
    },
  };

  await rotateDueGuilds(
    client as unknown as Parameters<typeof rotateDueGuilds>[0],
    store,
    activity,
    NOON_TODAY,
  );

  assert.equal(guildA.created.length, 1);
  assert.equal(guildB.created.length, 0);
  assert.equal(guildC.created.length, 0);
  assert.equal(settingsById[GUILD_ID].fgVcLastRotationMs, NOON_TODAY);
  assert.equal(settingsById[GUILD_B_ID].fgVcLastRotationMs, NOON_TODAY - 1 * DAY_MS);
});

// ---------------------------------------------------------------------------
// Fail-safe: no Manage Channels
// ---------------------------------------------------------------------------

test("without Manage Channels the rotation errors, deletes nothing, and does not crash", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames, canManageChannels: false });
  const doomed = makeChannel({ name: "Crew 1", type: ChannelType.GuildVoice });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(1)]: doomed.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 5);

  const result = await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Manage Channels/i);
  assert.equal(doomed.deleted, false);
  assert.equal(result.created.length, 0);
  assert.deepEqual(config.getSettings().fgVcChannels, { [roleId(1)]: doomed.id });
});

test("without Manage Channels setup errors before creating or deleting anything", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel, created } = createMockGuild({ fgRoleNames, canManageChannels: false });
  const named = makeChannel({ name: "Crew 0", type: ChannelType.GuildVoice });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const activity = new ActivityStore(null);

  const result = await setupFgVcs(
    guild as unknown as Parameters<typeof setupFgVcs>[0],
    config.store,
    activity,
    null,
    NOON_TODAY,
  );

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /Manage Channels/i);
  assert.equal(created.length, 0);
  assert.equal(named.deleted, false);
  assert.equal(config.getSettings().fgVcEnabled, false);
});

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

test("creates and deletes are logged to the log channel", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  const { guild, makeChannel, logSends } = createMockGuild({ fgRoleNames });
  const logChannel = makeChannel({
    id: LOG_CHANNEL_ID,
    name: "logs",
    type: ChannelType.GuildText,
    isLogChannel: true,
  });
  const doomed = makeChannel({ name: "Crew 1", type: ChannelType.GuildVoice });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(1)]: doomed.id },
      logChannelId: LOG_CHANNEL_ID,
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 5);

  await rotateFgVcs(
    guild as unknown as Parameters<typeof rotateFgVcs>[0],
    config.store,
    activity,
    NOON_TODAY,
  );

  assert.equal(logChannel.deleted, false);
  const titles = logSends.map((send) => {
    const embed = (send.embeds as Array<{ toJSON: () => { title?: string } }>)[0];
    return embed.toJSON().title;
  });
  assert.ok(titles.includes("FG voice channel created"));
  assert.ok(titles.includes("FG voice channel removed"));
});

// ---------------------------------------------------------------------------
// Slash + prefix handlers (through handleFgCommand)
// ---------------------------------------------------------------------------

interface FakeReply {
  content?: string;
  embeds?: Array<{ toJSON: () => Record<string, unknown> }>;
  ephemeral?: boolean;
}

function replyTextOf(reply: FakeReply): string {
  const embed = reply.embeds?.[0]?.toJSON() as { description?: string } | undefined;
  return embed?.description ?? reply.content ?? "";
}

function createVcInteraction(
  guild: ReturnType<typeof createMockGuild>["guild"],
  options: {
    action: "setup" | "rotate" | "off";
    categoryId?: string | null;
    userId?: string;
  },
) {
  const replies: FakeReply[] = [];
  const edits: FakeReply[] = [];
  const followUps: FakeReply[] = [];
  const defers: Array<Record<string, unknown>> = [];
  const interaction = {
    commandName: "fg",
    guild,
    guildId: GUILD_ID,
    user: { id: options.userId ?? OWNER_ID },
    memberPermissions: { has: () => false },
    options: {
      getSubcommand: () => options.action,
      getSubcommandGroup: () => "vc",
      getChannel: (name: string) =>
        name === "category" && options.categoryId ? { id: options.categoryId } : null,
      getRole: () => null,
      getUser: () => null,
      getString: () => null,
    },
    reply: async (replyOptions: FakeReply) => {
      replies.push(replyOptions);
    },
    deferReply: async (deferOptions: Record<string, unknown>) => {
      defers.push(deferOptions);
    },
    editReply: async (editOptions: FakeReply) => {
      edits.push(editOptions);
    },
    followUp: async (followUpOptions: FakeReply) => {
      followUps.push(followUpOptions);
    },
    deleteReply: async () => {},
    replied: false,
    deferred: false,
  };
  return { interaction, replies, edits, followUps, defers };
}

test("/fg vc setup enables the rotation, creates the category, and lists the cleanup", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  const { guild, makeChannel, created } = createMockGuild({ fgRoleNames });
  makeChannel({ name: "Crew 0", type: ChannelType.GuildVoice, memberCount: 2 });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 4);
  const { interaction, edits, defers } = createVcInteraction(guild, {
    action: "setup",
  });

  await handleFgCommand(
    interaction as never,
    config.store,
    activity,
  );

  assert.equal(defers.length, 1);
  assert.equal(edits.length, 1);
  const text = replyTextOf(edits[0]);
  assert.match(text, /FG voice channels are on in FG VCs/);
  assert.match(text, /Cleaned up: Crew 0/);
  assert.match(text, /Created: Crew 0/);
  assert.equal(config.getSettings().fgVcEnabled, true);
  assert.equal(
    created.filter((entry) => entry.type === ChannelType.GuildCategory).length,
    1,
  );
});

test("/fg vc rotate replies with a summary of the changes", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(2);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const doomed = makeChannel({ name: "Crew 1", type: ChannelType.GuildVoice });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(1)]: doomed.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 4);
  const { interaction, edits } = createVcInteraction(guild, {
    action: "rotate",
  });

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(edits.length, 1);
  const text = replyTextOf(edits[0]);
  assert.match(text, /FG voice channels rotated/);
  assert.match(text, /Created: Crew 0/);
  assert.match(text, /Removed: Crew 1/);
});

test("/fg vc rotate with no activity says no FG role has activity", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(
    makeSettings({ fgRoles, fgRoleOwners, fgVcEnabled: true }),
  );
  const activity = new ActivityStore(null);
  const { interaction, edits } = createVcInteraction(guild, {
    action: "rotate",
  });

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(edits.length, 1);
  const text = replyTextOf(edits[0]);
  assert.match(text, /FG voice channels rotated/);
  assert.match(text, /no FG role has activity in the last 7 days/);
  assert.doesNotMatch(text, /already match the top 7/);
});

test("/fg vc rotate with channels already matching says so instead of claiming no activity", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  // The channel already matches the top 7, with the current
  // overwrites — so the rotation changes nothing, even though the
  // role has activity.
  const channel = makeChannel({
    name: "Crew 0",
    type: ChannelType.GuildVoice,
    overwrites: [
      {
        id: GUILD_ID,
        allow: [PermissionFlagsBits.ViewChannel],
        deny: [PermissionFlagsBits.Connect],
      },
      {
        id: roleId(0),
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.Connect,
          PermissionFlagsBits.Speak,
        ],
        deny: [],
      },
      {
        id: ADMIN_ROLE_IDS[0],
        allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
        deny: [],
      },
    ],
  });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: channel.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 3);
  const { interaction, edits } = createVcInteraction(guild, {
    action: "rotate",
  });

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(edits.length, 1);
  const text = replyTextOf(edits[0]);
  assert.match(text, /FG voice channels rotated/);
  assert.match(text, /already match the top 7/);
  assert.doesNotMatch(text, /no FG role has activity/);
});

test("/fg vc rotate reply mentions a managed channel whose visibility was fixed", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const hidden = makeChannel({
    name: "Crew 0",
    type: ChannelType.GuildVoice,
    overwrites: [
      { id: GUILD_ID, allow: [], deny: [PermissionFlagsBits.ViewChannel] },
    ],
  });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: hidden.id },
    }),
  );
  const activity = new ActivityStore(null);
  seedMessages(activity, roleId(0), 4);
  const { interaction, edits } = createVcInteraction(guild, {
    action: "rotate",
  });

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(edits.length, 1);
  const text = replyTextOf(edits[0]);
  assert.match(text, /FG voice channels rotated/);
  assert.match(text, /Visibility fixed: Crew 0/);
});

test("/fg vc rotate without setup replies with the setup error", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const activity = new ActivityStore(null);
  const { interaction, followUps } = createVcInteraction(guild, {
    action: "rotate",
  });

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(followUps.length, 1);
  assert.match(replyTextOf(followUps[0]), /not enabled/i);
});

test("/fg vc off stops the rotation and leaves the VCs in place", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild, makeChannel } = createMockGuild({ fgRoleNames });
  const channel = makeChannel({ name: "Crew 0", type: ChannelType.GuildVoice });
  const config = createStore(
    makeSettings({
      fgRoles,
      fgRoleOwners,
      fgVcEnabled: true,
      fgVcChannels: { [roleId(0)]: channel.id },
    }),
  );
  const activity = new ActivityStore(null);
  const { interaction, edits } = createVcInteraction(guild, {
    action: "off",
  });

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(config.getSettings().fgVcEnabled, false);
  assert.equal(channel.deleted, false);
  assert.deepEqual(config.getSettings().fgVcChannels, { [roleId(0)]: channel.id });
  assert.match(replyTextOf(edits[0]), /rotation is off/i);
  assert.match(replyTextOf(edits[0]), /left in place/i);
});

test("/fg vc commands silently ignore a non-admin caller", async () => {
  const { fgRoles, fgRoleOwners, fgRoleNames } = fgRolesFor(1);
  const { guild } = createMockGuild({ fgRoleNames });
  const config = createStore(makeSettings({ fgRoles, fgRoleOwners }));
  const activity = new ActivityStore(null);
  const { interaction, replies, edits, followUps } = createVcInteraction(
    guild,
    { action: "rotate", userId: MEMBER_ID },
  );

  await handleFgCommand(interaction as never, config.store, activity);

  assert.equal(replies.length, 0);
  assert.equal(edits.length, 0);
  assert.equal(followUps.length, 0);
});
