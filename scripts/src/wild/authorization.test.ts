import assert from "node:assert/strict";
import test from "node:test";
import { Guild, GuildMember } from "discord.js";
import {
  ADMIN_ROLE_IDS,
  BUILT_IN_WHITELIST_ROLE_IDS,
  BUILT_IN_WHITELIST_USER_IDS,
  canAssignFgRole,
  canAuthFgRole,
  canShareFgRole,
  effectiveWhitelistRoleIds,
  effectiveWhitelistUserIds,
  fetchMemberFresh,
  isBotAdmin,
  isFgSharer,
  isFgStaff,
  isWhitelisted,
} from "./authorization.js";
import { FgRoleAccess, GuildSettings } from "./config-store.js";

const FG_ROLE_ID = "333333333333333333";
const ASSIGNER_ROLE_ID = "444444444444444444";
const SHARER_ROLE_ID = "555555555555555555";
const MEMBER_ID = "666666666666666666";

function makeMember(id: string, roleIds: string[] = []): GuildMember {
  return {
    id,
    roles: {
      cache: {
        has: (roleId: string) => roleIds.includes(roleId),
        some: (predicate: (role: { id: string }) => boolean) =>
          roleIds.some((roleId) => predicate({ id: roleId })),
      },
    },
  } as unknown as GuildMember;
}

function makeSettings(access: FgRoleAccess): GuildSettings {
  return {
    protectedRoleIds: [FG_ROLE_ID],
    allowedUserIds: [],
    allowedRoleIds: [],
    fgStaffUserIds: [],
    fgStaffRoleIds: [],
    fgRoles: { [FG_ROLE_ID]: access },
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
    fgBoardMessageIds: { message: null, voice: null },
    boardEmotesMessages: [],
    boardEmotesVoice: [],
    fgMains: {},
  };
}

test("FG assignment requires FG staff or a per-role assign whitelist", () => {
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [ASSIGNER_ROLE_ID],
    shareUserIds: [],
    shareRoleIds: [],
  });

  assert.equal(canAssignFgRole(makeMember(MEMBER_ID, [ASSIGNER_ROLE_ID]), FG_ROLE_ID, settings), true);
  assert.equal(canAssignFgRole(makeMember(MEMBER_ID), FG_ROLE_ID, settings), false);

  settings.fgStaffUserIds.push(MEMBER_ID);
  assert.equal(canAssignFgRole(makeMember(MEMBER_ID), FG_ROLE_ID, settings), true);
  assert.equal(isFgStaff(makeMember(MEMBER_ID), settings), true);
});

test("FG sharing requires holding and being whitelisted for that FG role", () => {
  const access = {
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [MEMBER_ID],
    shareRoleIds: [],
  };

  assert.equal(canShareFgRole(makeMember(MEMBER_ID, [FG_ROLE_ID]), FG_ROLE_ID, access), true);
  assert.equal(canShareFgRole(makeMember(MEMBER_ID), FG_ROLE_ID, access), false);
  assert.equal(canShareFgRole(makeMember(MEMBER_ID, [FG_ROLE_ID]), FG_ROLE_ID, {
    ...access,
    shareUserIds: [],
  }), false);
});

test("isFgSharer: FG owner, whitelisted, and listed sharers pass; holding alone fails", () => {
  const ownerId = "777777777777777777";
  const listedId = "888888888888888888";
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  settings.fgRoleOwners = { [FG_ROLE_ID]: ownerId };
  settings.fgRoleSharers = { [FG_ROLE_ID]: [listedId] };
  settings.allowedUserIds = [MEMBER_ID];

  // FG owner is always authorised, even without holding the role.
  assert.equal(isFgSharer(makeMember(ownerId), FG_ROLE_ID, settings), true);
  // Whitelisted staff are always authorised.
  assert.equal(isFgSharer(makeMember(MEMBER_ID), FG_ROLE_ID, settings), true);
  // A listed sharer is authorised, with or without the role.
  assert.equal(isFgSharer(makeMember(listedId), FG_ROLE_ID, settings), true);
  // Holding the role alone is NOT enough.
  assert.equal(
    isFgSharer(makeMember("999999999999999999", [FG_ROLE_ID]), FG_ROLE_ID, settings),
    false,
  );
  assert.equal(isFgSharer(makeMember("999999999999999999"), FG_ROLE_ID, settings), false);
});

test("isFgSharer: an FG owner can only share their own role", () => {
  const ownerA = "777777777777777777";
  const ownerB = "888888888888888888";
  const otherRoleId = "999999999999999999";
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  settings.fgRoleOwners = { [FG_ROLE_ID]: ownerA, [otherRoleId]: ownerB };
  // Owner B is listed for role A AND whitelisted — still not a sharer
  // for A, because they own a different FG role.
  settings.fgRoleSharers = { [FG_ROLE_ID]: [ownerB] };
  settings.allowedUserIds = [ownerB, MEMBER_ID];

  assert.equal(isFgSharer(makeMember(ownerB), FG_ROLE_ID, settings), false);
  // The owner of the role itself still passes.
  assert.equal(isFgSharer(makeMember(ownerA), FG_ROLE_ID, settings), true);
  // And owner B can still share their own role.
  assert.equal(isFgSharer(makeMember(ownerB), otherRoleId, settings), true);
  // A whitelisted non-owner still passes.
  assert.equal(isFgSharer(makeMember(MEMBER_ID), FG_ROLE_ID, settings), true);
});

test("canAuthFgRole: FG owner and whitelisted pass; holder and random member fail", () => {
  const ownerId = "777777777777777777";
  const holderId = "888888888888888888";
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  settings.fgRoleOwners = { [FG_ROLE_ID]: ownerId };
  settings.allowedUserIds = [MEMBER_ID];

  assert.equal(canAuthFgRole(makeMember(ownerId), FG_ROLE_ID, settings), true);
  assert.equal(canAuthFgRole(makeMember(MEMBER_ID), FG_ROLE_ID, settings), true);
  // Holding the role (assigned, not owner) is not enough to auth others.
  assert.equal(canAuthFgRole(makeMember(holderId, [FG_ROLE_ID]), FG_ROLE_ID, settings), false);
  assert.equal(canAuthFgRole(makeMember("999999999999999999"), FG_ROLE_ID, settings), false);
});

/** Bot admin is the server owner, or a holder of the staff admin
 * role. The Discord Administrator permission alone grants
 * nothing. */

test("isBotAdmin: owner, the staff admin role, and neither", () => {
  const ownerId = "999999999999999999";
  const ownerMember = makeMember(ownerId);
  // The staff admin role grants admin on its own.
  for (const roleId of ADMIN_ROLE_IDS) {
    assert.equal(
      isBotAdmin(makeMember("222222222222222222", [roleId]), ownerId),
      true,
      `expected admin role ${roleId} to grant admin`,
    );
  }
  // With a single admin role, holding two of them is not a case
  // that can happen — one role, one grant.
  assert.equal(isBotAdmin(ownerMember, ownerId), true);
  assert.equal(isBotAdmin(makeMember("222222222222222222"), ownerId), false);
  assert.equal(isBotAdmin(null, ownerId), false);
  assert.equal(isBotAdmin(undefined, ownerId), false);
  // A member with no roles object is not an admin (unless owner).
  assert.equal(
    isBotAdmin({ id: "222222222222222222" } as unknown as GuildMember, ownerId),
    false,
  );
});

test("isBotAdmin: the Discord Administrator permission alone grants nothing", () => {
  // A member whose permissions carry Administrator but who holds no
  // staff admin role is an ordinary member.
  const ownerId = "999999999999999999";
  const discordAdmin = {
    id: "222222222222222222",
    permissions: { has: () => true },
    roles: { cache: { some: () => false } },
  } as unknown as GuildMember;
  assert.equal(isBotAdmin(discordAdmin, ownerId), false);
});

test("fetchMemberFresh bypasses the cache with force: true", async () => {
  const fresh = makeMember(MEMBER_ID, []);
  const stale = makeMember(MEMBER_ID, []);
  const calls: unknown[] = [];
  const guild = {
    members: {
      // Simulates discord.js: without force the cached member comes
      // back, with force the API (fresh) member comes back.
      fetch: async (arg: unknown) => {
        calls.push(arg);
        const force =
          typeof arg === "object" &&
          arg !== null &&
          (arg as { force?: boolean }).force === true;
        return force ? fresh : stale;
      },
    },
  } as unknown as Guild;

  assert.equal(await fetchMemberFresh(guild, MEMBER_ID), fresh);
  assert.deepEqual(calls, [{ user: MEMBER_ID, force: true }]);
});

test("fetchMemberFresh returns null when the fetch fails", async () => {
  const guild = {
    members: {
      fetch: async () => {
        throw new Error("API down");
      },
    },
  } as unknown as Guild;

  assert.equal(await fetchMemberFresh(guild, MEMBER_ID), null);
});

test("built-in whitelist: coded-in user and role count with an empty config", () => {
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  // The built-in user is whitelisted even with nothing in the config.
  assert.equal(
    isWhitelisted(makeMember(BUILT_IN_WHITELIST_USER_IDS[0]), settings),
    true,
  );
  // So is a member holding the built-in role.
  assert.equal(
    isWhitelisted(
      makeMember(MEMBER_ID, [...BUILT_IN_WHITELIST_ROLE_IDS]),
      settings,
    ),
    true,
  );
  // Anyone else is not.
  assert.equal(isWhitelisted(makeMember(MEMBER_ID), settings), false);
  // The effective lists include the built-ins.
  assert.deepEqual(effectiveWhitelistUserIds(settings), [
    ...BUILT_IN_WHITELIST_USER_IDS,
  ]);
  assert.deepEqual(effectiveWhitelistRoleIds(settings), [
    ...BUILT_IN_WHITELIST_ROLE_IDS,
  ]);
  // De-duplicated when the config already lists them: removing the
  // config copy must not remove the access.
  settings.allowedUserIds.push(BUILT_IN_WHITELIST_USER_IDS[0]);
  settings.allowedRoleIds.push(BUILT_IN_WHITELIST_ROLE_IDS[0]);
  assert.deepEqual(effectiveWhitelistUserIds(settings), [
    ...BUILT_IN_WHITELIST_USER_IDS,
  ]);
  assert.deepEqual(effectiveWhitelistRoleIds(settings), [
    ...BUILT_IN_WHITELIST_ROLE_IDS,
  ]);
  settings.allowedUserIds = [];
  settings.allowedRoleIds = [];
  assert.equal(
    isWhitelisted(makeMember(BUILT_IN_WHITELIST_USER_IDS[0]), settings),
    true,
  );
  assert.equal(
    isWhitelisted(
      makeMember(MEMBER_ID, [...BUILT_IN_WHITELIST_ROLE_IDS]),
      settings,
    ),
    true,
  );
});

test("built-in whitelisted user can share an FG role they do not own", () => {
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  assert.equal(
    isFgSharer(makeMember(BUILT_IN_WHITELIST_USER_IDS[0]), FG_ROLE_ID, settings),
    true,
  );
});

test("built-in whitelist does not override the FG-owner rule", () => {
  const settings = makeSettings({
    assignUserIds: [],
    assignRoleIds: [],
    shareUserIds: [],
    shareRoleIds: [],
  });
  // The built-in user owns an FG role: they share only that role, even
  // though the whitelist would otherwise let them share any role.
  settings.fgRoleOwners = { [FG_ROLE_ID]: BUILT_IN_WHITELIST_USER_IDS[0] };
  const otherRoleId = "777777777777777777";
  assert.equal(
    isFgSharer(makeMember(BUILT_IN_WHITELIST_USER_IDS[0]), otherRoleId, settings),
    false,
  );
  assert.equal(
    isFgSharer(makeMember(BUILT_IN_WHITELIST_USER_IDS[0]), FG_ROLE_ID, settings),
    true,
  );
});
