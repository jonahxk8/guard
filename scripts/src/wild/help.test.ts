import assert from "node:assert/strict";
import test from "node:test";
import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  EmbedBuilder,
  PermissionFlagsBits,
  PermissionsBitField,
} from "discord.js";
import {
  ALL_CAPS,
  CANNOT_USE_COMMAND_ERROR,
  HELP_CATEGORIES,
  NO_FG_ROLE_NOTE,
  buildHelpComponents,
  computeHelpCapabilities,
  deriveCaps,
  handleHelpButton,
  handleHelpCommand,
  isHelpPrivileged,
  parseHelpButton,
  resolveHelpTarget,
  resolveHelpTopic,
  type HelpContext,
  type HelpPage,
} from "./help.js";
import type { ConfigStore, GuildSettings } from "./config-store.js";
import { ADMIN_ROLE_IDS, BUILT_IN_WHITELIST_ROLE_IDS, BUILT_IN_WHITELIST_USER_IDS } from "./authorization.js";

// Personas: FULL sees everything; OWNER is the server owner; ADMIN holds
// a staff admin role; WHITELISTED is whitelisted staff; FG_OWNER owns an FG
// role; HOLDER was assigned an FG role (and can share it); SHARER was
// authed to share a role they do not hold; NORMAL is a plain member.
const FULL: HelpContext = { caps: ALL_CAPS, mode: "slash" };
const FULL_PREFIX: HelpContext = { caps: ALL_CAPS, mode: "prefix" };
const NORMAL: HelpContext = { caps: deriveCaps({}), mode: "slash" };
const NORMAL_PREFIX: HelpContext = { caps: deriveCaps({}), mode: "prefix" };
const OWNER: HelpContext = {
  caps: deriveCaps({ owner: true, admin: true, manageServer: true }),
  mode: "slash",
};
const ADMIN: HelpContext = {
  caps: deriveCaps({ admin: true, manageServer: true }),
  mode: "slash",
};
const WHITELISTED: HelpContext = {
  caps: deriveCaps({ whitelisted: true }),
  mode: "slash",
};
const FG_OWNER: HelpContext = {
  caps: deriveCaps({ ownsFgRole: true, holdsFgRole: true }),
  mode: "slash",
};
const HOLDER: HelpContext = {
  caps: deriveCaps({ holdsFgRole: true, listedSharer: true }),
  mode: "slash",
};
const HOLDER_PREFIX: HelpContext = {
  caps: deriveCaps({ holdsFgRole: true, listedSharer: true }),
  mode: "prefix",
};
const SHARER: HelpContext = {
  caps: deriveCaps({ listedSharer: true }),
  mode: "slash",
};

interface Reply {
  content?: string;
  embeds?: EmbedBuilder[];
  components?: unknown[];
  ephemeral?: boolean;
}

function createInteraction(
  topic?: string | null,
  options: {
    userId?: string;
    member?: unknown;
    guild?: { ownerId?: string } | null;
    guildId?: string | null;
    store?: ConfigStore;
  } = {},
) {
  const replies: Reply[] = [];
  const interaction = {
    commandName: "help",
    user: { id: options.userId ?? "111111111111111111" },
    guildId: options.guildId ?? null,
    guild: options.guild ?? null,
    member: options.member ?? null,
    options: {
      getString: (_name: string) => topic ?? null,
    },
    reply: async (reply: Reply) => {
      replies.push(reply);
    },
    // No fetchReply on the test double: the help collector is
    // best-effort and must skip it without throwing.
    fetchReply: async () => {
      throw new Error("no reply message in tests");
    },
  } as unknown as ChatInputCommandInteraction;
  return { interaction, replies, store: options.store };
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
    fgBoardMessageIds: { message: null, voice: null },
    boardEmotesMessages: [],
    boardEmotesVoice: [],
    fgMains: {},
    ...partial,
  };
}

function makeStore(settings: GuildSettings): ConfigStore {
  return { get: () => settings } as unknown as ConfigStore;
}

function normalMember(id = "111111111111111111") {
  return {
    id,
    permissions: { has: () => false },
    roles: { cache: { some: () => false } },
  };
}

function embedJson(reply: Reply) {
  return reply.embeds?.[0].toJSON();
}

function fieldText(reply: Reply): string {
  const embed = embedJson(reply);
  return (embed?.fields ?? [])
    .map((field) => `${field.name}\n${field.value}`)
    .join("\n");
}

function embedText(reply: Reply): string {
  const embed = embedJson(reply);
  return [embed?.title ?? "", embed?.description ?? "", fieldText(reply)]
    .filter(Boolean)
    .join("\n");
}

/** No emoji anywhere in help output: pictographs, dingbats, arrows, etc. */
const EMOJI_PATTERN =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{25A0}-\u{25FF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{FE0F}\u{200D}]/u;

function assertNoEmoji(text: string): void {
  assert.doesNotMatch(text, EMOJI_PATTERN);
}

function assertUniformEmbed(reply: Reply): void {
  const embed = embedJson(reply);
  // No color set at all: the embed blends into the chat background.
  assert.equal(embed?.color, undefined);
  assert.equal(embed?.footer, undefined);
  assert.equal(embed?.timestamp, undefined);
  assertNoEmoji(embedText(reply));
}

function fieldTextFromPage(page: HelpPage): string {
  return page.fields.map((field) => `${field.name}\n${field.value}`).join("\n");
}

test("main help page lists the 3 categories as fields, with category buttons", () => {
  const result = resolveHelpTopic(null);
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help");
  assert.equal(result.page.kind, "main");
  assert.deepEqual(
    result.page.fields.map((field) => field.name),
    ["Guard", "FG", "Blacklist"],
  );
  assert.match(result.page.fields[0].value, /Protect roles/);
  assert.match(result.page.fields[1].value, /25 commands/);
  assert.match(result.page.description ?? "", /\/help <command>/);
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Guard", "FG", "Blacklist"],
  );
  assert.doesNotMatch(
    result.page.fields.map((field) => field.value).join("\n"),
    /\|/,
  );
});

test("/help fg page 1 has 7 commands and a Next button", () => {
  const result = resolveHelpTopic("fg");
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - FG (1/4)");
  assert.equal(result.page.fields.length, 7);
  assert.equal(result.page.fields[0].name, "`/fg base @role`");
  assert.equal(result.page.fields[0].value, "Set the FG base role");
  assert.equal(result.page.fields[1].name, "`/fg color <color> [second_color]`");
  assert.equal(
    result.page.fields[2].name,
    "`/fg create <name> [@member]`",
  );
  assert.equal(result.page.fields[3].name, "`/fg add @role @member`");
  assert.equal(result.page.fields[6].name, "`/fg remove`");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Next", "Back"],
  );
  assert.doesNotMatch(fieldTextFromPage(result.page), /\|/);
  assert.doesNotMatch(fieldTextFromPage(result.page), /,fg /);
});

test("/help fg page 2 has drop, members, list, cleanup, share, kick, and auth add, and Prev/Next buttons", () => {
  const result = resolveHelpTarget("category:fg:2");
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - FG (2/4)");
  assert.equal(result.page.fields.length, 7);
  assert.equal(result.page.fields[0].name, "`/fg drop`");
  assert.equal(result.page.fields[1].name, "`/fg members`");
  assert.equal(result.page.fields[2].name, "`/fg list`");
  assert.equal(result.page.fields[3].name, "`/fg cleanup`");
  assert.equal(result.page.fields[4].name, "`/fg share @member`");
  assert.equal(result.page.fields[5].name, "`/fg kick @member`");
  assert.equal(result.page.fields[6].name, "`/fg auth add @member`");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Prev", "Next", "Back"],
  );
});

test("/help fg page 3 has auth remove, auth list, top, me, main, and vc setup and rotate, and a Prev button", () => {
  const result = resolveHelpTarget("category:fg:3");
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - FG (3/4)");
  assert.equal(result.page.fields.length, 7);
  assert.equal(result.page.fields[0].name, "`/fg auth remove @member`");
  assert.equal(result.page.fields[1].name, "`/fg auth list [@role]`");
  assert.equal(result.page.fields[2].name, "`/fg top [type] [timeframe]`");
  assert.equal(result.page.fields[3].name, "`/fg me [@user]`");
  assert.equal(result.page.fields[4].name, "`/fg main <name>`");
  assert.equal(result.page.fields[5].name, "`/fg vc setup [#category]`");
  assert.equal(result.page.fields[6].name, "`/fg vc rotate`");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Prev", "Next", "Back"],
  );
});

test("/help fg page 4 has vc off and the board commands, and a Prev button", () => {
  const result = resolveHelpTarget("category:fg:4");
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - FG (4/4)");
  assert.equal(result.page.fields.length, 4);
  assert.equal(result.page.fields[0].name, "`/fg vc off`");
  assert.equal(result.page.fields[1].name, "`/fg board setup [#channel]`");
  assert.equal(result.page.fields[2].name, "`/fg board off`");
  assert.equal(result.page.fields[3].name, "`/fg board emotes [type]`");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Prev", "Back"],
  );
});

test("/help guard is one page with a Back button only", () => {
  const result = resolveHelpTopic("guard");
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - Guard");
  assert.equal(result.page.fields.length, 4);
  assert.equal(result.page.fields[0].name, "`/protect @role`");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Back"],
  );
  assert.doesNotMatch(fieldTextFromPage(result.page), /\/fg /);
  assert.doesNotMatch(fieldTextFromPage(result.page), /\/blacklist/);
});

test("/help blacklist is one page with 3 commands", () => {
  const result = resolveHelpTopic("blacklist");
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - Blacklist");
  assert.equal(result.page.fields.length, 3);
  assert.equal(result.page.fields[0].name, "`/blacklist add @user @role`");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Back"],
  );
});

test("/help fg create shows syntax, purpose, gate, and example in fields", async () => {
  const { interaction, replies } = createInteraction("fg create");
  await handleHelpCommand(interaction);

  assert.equal(replies[0].ephemeral, true);
  assertUniformEmbed(replies[0]);
  const embed = embedJson(replies[0]);
  assert.equal(embed?.title, "fg create");
  const fields = embed?.fields ?? [];
  assert.deepEqual(
    fields.map((field) => field.name),
    ["Syntax", "What it does", "Example"],
  );
  assert.match(fields[0].value, /\/fg create <name> \[@member\]/);
  assert.doesNotMatch(fields[0].value, /,fg create/);
  assert.match(fields[2].value, /\/fg create My Role @Alex/);
  assert.doesNotMatch(embedText(replies[0]), /Who:/);
});

test("/help blacklist add shows one command with its syntax and gate", async () => {
  const { interaction, replies } = createInteraction("blacklist add");
  await handleHelpCommand(interaction);

  assertUniformEmbed(replies[0]);
  const text = embedText(replies[0]);
  assert.match(text, /\/blacklist add @user @role/);
  assert.doesNotMatch(text, /,blacklist add/);
  assert.doesNotMatch(text, /Who:/);
  assert.doesNotMatch(text, /\/blacklist remove/);
});

test("/help with an unknown topic errors with a pointer to /help", async () => {
  const { interaction, replies } = createInteraction("nonsense");
  await handleHelpCommand(interaction);

  assert.equal(replies[0].embeds?.length, 1);
  assert.equal(replies[0].ephemeral, true);
  assert.match(embedText(replies[0]), /No help for "nonsense"/);
  assert.match(embedText(replies[0]), /Use \/help to see all commands/);
  assert.doesNotMatch(embedText(replies[0]), /\|/);
});

test("normal user main help shows FG only, with the activity commands", () => {
  // A plain member can use /fg top and /fg me (everyone gate), so the
  // FG field carries the command count now, not the no-FG-role note.
  const result = resolveHelpTopic(null, NORMAL);
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.deepEqual(
    result.page.fields.map((field) => field.name),
    ["FG"],
  );
  assert.match(result.page.fields[0].value, /2 commands/);
  assert.match(result.page.description ?? "", /\/help <command>/);
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["FG"],
  );
  assert.doesNotMatch(fieldTextFromPage(result.page), /Guard|Blacklist/);
  assert.doesNotMatch(fieldTextFromPage(result.page), /Who:/);
});

test("normal user FG page shows top and me only", () => {
  const result = resolveHelpTopic("fg", NORMAL);
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.title, "Help - FG");
  assert.equal(result.page.fields.length, 2);
  assert.equal(result.page.fields[0].name, "`/fg top [type] [timeframe]`");
  assert.equal(result.page.fields[1].name, "`/fg me [@user]`");
  assert.equal(result.page.description, "Personal FG roles");
  assert.deepEqual(
    result.page.buttons.map((button) => button.label),
    ["Back"],
  );
  assert.doesNotMatch(fieldTextFromPage(result.page), /base|auth|cleanup|share/);
});

test("normal user asking for a command they can't use gets an error, never its syntax", () => {
  for (const topic of ["fg base", "fg add", "fg list", "fg cleanup", "fg color", "fg create", "fg rename", "fg share", "fg auth add", "protect", "blacklist add", "status"]) {
    const result = resolveHelpTopic(topic, NORMAL);
    assert.equal(result.kind, "error", topic);
    if (result.kind !== "error") continue;
    assert.equal(result.message, CANNOT_USE_COMMAND_ERROR);
  }
  const category = resolveHelpTopic("guard", NORMAL);
  assert.equal(category.kind, "error");
  if (category.kind === "error") {
    assert.equal(category.message, CANNOT_USE_COMMAND_ERROR);
  }
  const blacklist = resolveHelpTopic("blacklist", NORMAL);
  assert.equal(blacklist.kind, "error");
});

test("personas see exactly the FG commands they can use", () => {
  const seen = (ctx: HelpContext): string[] => {
    const fields: string[] = [];
    const first = resolveHelpTarget("category:fg:1", ctx);
    if (first.kind !== "embed") return fields;
    fields.push(...first.page.fields.map((field) => field.name));
    // Only fetch later pages when the filtered list actually spans
    // more than one page (FG can span 4 now).
    const pageCount = Number(first.page.title.match(/\((\d+)\/(\d+)\)/)?.[2] ?? "1");
    for (let page = 2; page <= pageCount; page += 1) {
      const next = resolveHelpTarget(`category:fg:${page}`, ctx);
      if (next.kind === "embed") {
        fields.push(...next.page.fields.map((field) => field.name));
      }
    }
    return fields;
  };
  // Server owner: everything except rename/icon/remove/drop (needs to
  // hold a role). Holders is visible: owners can share. Everyone also
  // sees the activity commands (top, me).
  assert.deepEqual(seen(OWNER), [
    "`/fg base @role`",
    "`/fg color <color> [second_color]`",
    "`/fg create <name> [@member]`",
    "`/fg add @role @member`",
    "`/fg members`",
    "`/fg list`",
    "`/fg cleanup`",
    "`/fg share @member`",
    "`/fg kick @member`",
    "`/fg auth add @member`",
    "`/fg auth remove @member`",
    "`/fg auth list [@role]`",
    "`/fg top [type] [timeframe]`",
    "`/fg me [@user]`",
    "`/fg vc setup [#category]`",
    "`/fg vc rotate`",
    "`/fg vc off`",
    "`/fg board setup [#channel]`",
    "`/fg board off`",
    "`/fg board emotes [type]`",
  ]);
  // Staff admin (not whitelisted, owns no FG role): like the owner for
  // FG — creation, sharing, and auth included — except rename/icon/remove
  // (needs to own a role).
  assert.deepEqual(seen(ADMIN), [
    "`/fg base @role`",
    "`/fg color <color> [second_color]`",
    "`/fg create <name> [@member]`",
    "`/fg add @role @member`",
    "`/fg members`",
    "`/fg list`",
    "`/fg cleanup`",
    "`/fg share @member`",
    "`/fg kick @member`",
    "`/fg auth add @member`",
    "`/fg auth remove @member`",
    "`/fg auth list [@role]`",
    "`/fg top [type] [timeframe]`",
    "`/fg me [@user]`",
    "`/fg vc setup [#category]`",
    "`/fg vc rotate`",
    "`/fg vc off`",
    "`/fg board setup [#channel]`",
    "`/fg board off`",
    "`/fg board emotes [type]`",
  ]);
  // Whitelisted staff: creation, listing, sharing, and auth.
  assert.deepEqual(seen(WHITELISTED), [
    "`/fg color <color> [second_color]`",
    "`/fg create <name> [@member]`",
    "`/fg add @role @member`",
    "`/fg members`",
    "`/fg list`",
    "`/fg share @member`",
    "`/fg kick @member`",
    "`/fg auth add @member`",
    "`/fg auth remove @member`",
    "`/fg auth list [@role]`",
    "`/fg top [type] [timeframe]`",
    "`/fg me [@user]`",
  ]);
  // FG owner: their own role, sharing, and auth — nothing admin-only.
  assert.deepEqual(seen(FG_OWNER), [
    "`/fg color <color> [second_color]`",
    "`/fg rename <name>`",
    "`/fg icon <url>`",
    "`/fg remove`",
    "`/fg drop`",
    "`/fg members`",
    "`/fg share @member`",
    "`/fg kick @member`",
    "`/fg auth add @member`",
    "`/fg auth remove @member`",
    "`/fg auth list [@role]`",
    "`/fg top [type] [timeframe]`",
    "`/fg me [@user]`",
    "`/fg main <name>`",
  ]);
  // Assigned holder and authed sharer (no role of their own): the
  // holder can also drop the role they hold; both can view members,
  // since members is visible to anyone who can share.
  assert.deepEqual(seen(HOLDER), [
    "`/fg drop`",
    "`/fg members`",
    "`/fg share @member`",
    "`/fg kick @member`",
    "`/fg top [type] [timeframe]`",
    "`/fg me [@user]`",
    "`/fg main <name>`",
  ]);
  assert.deepEqual(seen(SHARER), ["`/fg members`", "`/fg share @member`", "`/fg kick @member`", "`/fg top [type] [timeframe]`", "`/fg me [@user]`"]);
  // Plain member: only the activity commands.
  assert.deepEqual(seen(NORMAL), ["`/fg top [type] [timeframe]`", "`/fg me [@user]`"]);
});

test("personas see the right categories on the main page", () => {
  const categories = (ctx: HelpContext): string[] => {
    const result = resolveHelpTopic(null, ctx);
    return result.kind === "embed"
      ? result.page.fields.map((field) => field.name)
      : [];
  };
  assert.deepEqual(categories(FULL), ["Guard", "FG", "Blacklist"]);
  assert.deepEqual(categories(OWNER), ["Guard", "FG", "Blacklist"]);
  assert.deepEqual(categories(WHITELISTED), ["Guard", "FG", "Blacklist"]);
  assert.deepEqual(categories(ADMIN), ["Guard", "FG", "Blacklist"]);
  assert.deepEqual(categories(FG_OWNER), ["FG"]);
  assert.deepEqual(categories(HOLDER), ["FG"]);
  assert.deepEqual(categories(SHARER), ["FG"]);
  assert.deepEqual(categories(NORMAL), ["FG"]);
  // Command counts are per-user, not totals.
  const fgOwnerMain = resolveHelpTopic(null, FG_OWNER);
  assert.equal(fgOwnerMain.kind, "embed");
  if (fgOwnerMain.kind === "embed") {
    assert.match(fgOwnerMain.page.fields[0]?.value ?? "", /14 commands/);
  }
  const holderMain = resolveHelpTopic(null, HOLDER);
  assert.equal(holderMain.kind, "embed");
  if (holderMain.kind === "embed") {
    assert.match(holderMain.page.fields[0]?.value ?? "", /7 commands/);
  }
});

test("prefix-invoked help shows prefix syntax only", () => {
  const result = resolveHelpTopic("fg", FULL_PREFIX);
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.equal(result.page.fields[0].name, "`,fg base @role`");
  assert.doesNotMatch(fieldTextFromPage(result.page), /\/fg /);
  assert.match(result.page.description ?? "", /Personal FG roles/);

  const single = resolveHelpTopic("fg create", FULL_PREFIX);
  assert.equal(single.kind, "embed");
  if (single.kind !== "embed") return;
  const fields = single.page.fields;
  assert.match(fields[0].value, /,fg create <name> \[@member\]/);
  assert.doesNotMatch(fields[0].value, /\/fg create/);
  assert.match(fields[2].value, /,fg create My Role @Alex/);
  assert.doesNotMatch(fieldTextFromPage(single.page), /Who:/);

  const main = resolveHelpTopic(null, FULL_PREFIX);
  assert.equal(main.kind, "embed");
  if (main.kind === "embed") {
    assert.match(main.page.description ?? "", /,help <command>/);
  }
});

test("normal prefix user sees FG only, with prefix syntax", () => {
  const result = resolveHelpTopic(null, NORMAL_PREFIX);
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  assert.deepEqual(
    result.page.fields.map((field) => field.name),
    ["FG"],
  );
  const fg = resolveHelpTopic("fg", NORMAL_PREFIX);
  assert.equal(fg.kind, "embed");
  if (fg.kind === "embed") {
    // The activity commands are open to everyone, prefix form.
    assert.equal(fg.page.fields.length, 2);
    assert.equal(fg.page.fields[0].name, "`,fg top [messages|voice|daily|weekly|monthly]`");
    assert.equal(fg.page.fields[1].name, "`,fg me [@user]`");
    assert.equal(fg.page.description, "Personal FG roles");
  }
});

test("single-word help topics resolve for fg add, fg list, fg drop, fg members, fg top, fg me, fg main, fg kick, and fg vc setup", () => {
  // /help add and /help list used to fall through to "No help for ..."
  // because FG_SINGLE_WORDS had no entries for them.
  for (const topic of ["add", "list", "drop", "members", "top", "me", "main", "kick"]) {
    const result = resolveHelpTopic(topic);
    assert.equal(result.kind, "embed", topic);
    if (result.kind !== "embed") continue;
    assert.match(result.page.title, new RegExp(`fg ${topic}`, "i"));
  }
  const vc = resolveHelpTopic("vc");
  assert.equal(vc.kind, "embed", "vc");
  if (vc.kind === "embed") {
    assert.match(vc.page.title, /fg vc setup/i);
  }
  for (const topic of ["fg add", "fg list", "fg drop", "fg members", "fg top", "fg me", "fg main", "fg kick", "fg vc setup", "fg vc rotate", "fg vc off", "fg board setup", "fg board off", "fg board emotes"]) {
    const result = resolveHelpTopic(topic);
    assert.equal(result.kind, "embed", topic);
  }
});

test("/help fg main shows slash syntax in slash mode and ,main in prefix mode", async () => {
  // The single-command page shows the syntax for the current mode.
  const slash = resolveHelpTopic("fg main");
  assert.equal(slash.kind, "embed");
  if (slash.kind !== "embed") return;
  const slashText = fieldTextFromPage(slash.page);
  assert.match(slashText, /\/fg main <name>/);
  assert.match(slashText, /Switch your main FG role/);
  assert.doesNotMatch(slashText, /,main/);

  const prefix = resolveHelpTopic("fg main", FULL_PREFIX);
  assert.equal(prefix.kind, "embed");
  if (prefix.kind !== "embed") return;
  const prefixText = fieldTextFromPage(prefix.page);
  assert.match(prefixText, /,main <name>/);
  assert.match(prefixText, /,main My Role/);
  assert.doesNotMatch(prefixText, /\/fg main/);
});

test("prefix help for a holder shows ,main with prefix syntax", () => {
  const result = resolveHelpTopic("fg", HOLDER_PREFIX);
  assert.equal(result.kind, "embed");
  if (result.kind !== "embed") return;
  const names = result.page.fields.map((field) => field.name);
  assert.ok(names.includes("`,main <name>`"));
  assert.doesNotMatch(fieldTextFromPage(result.page), /\/fg main/);
});

test("isHelpPrivileged: owner, staff admin, and whitelisted pass; Discord Administrator and normal fail", () => {
  const settings = makeSettings({ allowedUserIds: ["111111111111111111"] });
  const settingsByRole = makeSettings({ allowedRoleIds: ["444444444444444444"] });
  const empty = makeSettings();

  assert.equal(
    isHelpPrivileged(normalMember(), "111111111111111111", empty),
    true,
    "owner",
  );
  assert.equal(
    isHelpPrivileged(
      {
        id: "222222222222222222",
        permissions: { has: () => false },
        roles: {
          cache: {
            some: (predicate: (role: { id: string }) => boolean) =>
              predicate({ id: ADMIN_ROLE_IDS[0] }),
          },
        },
      },
      "999999999999999999",
      empty,
    ),
    true,
    "staff admin",
  );
  assert.equal(
    isHelpPrivileged(
      { id: "222222222222222222", permissions: { has: () => true }, roles: { cache: { some: () => false } } },
      "999999999999999999",
      empty,
    ),
    false,
    "Discord Administrator alone",
  );
  assert.equal(isHelpPrivileged(normalMember(), "999999999999999999", settings), true, "whitelisted user");
  assert.equal(
    isHelpPrivileged(
      { ...normalMember(), roles: { cache: { some: (predicate: (role: { id: string }) => boolean) => predicate({ id: "444444444444444444" }) } } },
      "999999999999999999",
      settingsByRole,
    ),
    true,
    "whitelisted role",
  );
  // Built-in entries count with an empty config: the coded-in user,
  // and a member holding the coded-in role, both see the full menu.
  assert.equal(
    isHelpPrivileged(
      { id: BUILT_IN_WHITELIST_USER_IDS[0], permissions: { has: () => false }, roles: { cache: { some: () => false } } },
      "999999999999999999",
      empty,
    ),
    true,
    "built-in whitelisted user",
  );
  assert.equal(
    isHelpPrivileged(
      { ...normalMember(), roles: { cache: { some: (predicate: (role: { id: string }) => boolean) => predicate({ id: BUILT_IN_WHITELIST_ROLE_IDS[0] }) } } },
      "999999999999999999",
      empty,
    ),
    true,
    "built-in whitelisted role",
  );
  assert.equal(isHelpPrivileged(normalMember(), "999999999999999999", empty), false, "normal user");
  assert.equal(isHelpPrivileged(null, "999999999999999999", empty), true, "no member to check");
});

test("handleHelpCommand gates by member: normal sees FG only, whitelisted sees all", async () => {
  const guildId = "111111111111111111";
  const guild = { ownerId: "999999999999999999" };

  const normal = createInteraction(null, {
    guildId,
    guild,
    member: normalMember(),
    store: makeStore(makeSettings()),
  });
  await handleHelpCommand(normal.interaction, normal.store);
  assertUniformEmbed(normal.replies[0]);
  assert.deepEqual(
    (embedJson(normal.replies[0])?.fields ?? []).map(
      (field: { name: string }) => field.name,
    ),
    ["FG"],
  );

  const privileged = createInteraction(null, {
    guildId,
    guild,
    member: normalMember(),
    store: makeStore(makeSettings({ allowedUserIds: ["111111111111111111"] })),
  });
  await handleHelpCommand(privileged.interaction, privileged.store);
  assert.deepEqual(
    (embedJson(privileged.replies[0])?.fields ?? []).map(
      (field: { name: string }) => field.name,
    ),
    ["Guard", "FG", "Blacklist"],
  );

  const normalTopic = createInteraction("fg base", {
    guildId,
    guild,
    member: normalMember(),
    store: makeStore(makeSettings()),
  });
  await handleHelpCommand(normalTopic.interaction, normalTopic.store);
  assert.equal(normalTopic.replies[0].embeds?.length, 1);
  assert.equal(embedText(normalTopic.replies[0]), CANNOT_USE_COMMAND_ERROR);
});

test("help buttons: parse round-trips the owner and target", () => {
  const page = resolveHelpTopic("fg");
  assert.equal(page.kind, "embed");
  if (page.kind !== "embed") return;
  const rows = buildHelpComponents(page.page, "111111111111111111");
  assert.equal(rows.length, 1);
  const customIds = rows[0].components.map(
    (button) => (button.toJSON() as { custom_id?: string }).custom_id,
  );
  assert.deepEqual(customIds, [
    "wild-help:111111111111111111:category:fg:2",
    "wild-help:111111111111111111:main",
  ]);
  assert.deepEqual(parseHelpButton(customIds[0]!), {
    ownerId: "111111111111111111",
    target: "category:fg:2",
  });
  assert.equal(parseHelpButton("fg-share:approve"), null);
  assert.equal(parseHelpButton("wild-help:bad"), null);
});

function createButton(customId: string, userId: string) {
  const calls: { kind: string; data?: unknown }[] = [];
  const button = {
    customId,
    user: { id: userId },
    member: normalMember(userId),
    update: async (data: unknown) => {
      calls.push({ kind: "update", data });
    },
    reply: async (data: unknown) => {
      calls.push({ kind: "reply", data });
    },
    deferUpdate: async () => {
      calls.push({ kind: "deferUpdate" });
    },
  } as unknown as ButtonInteraction;
  return { button, calls };
}

test("help buttons: the owner navigates to FG page 2, a stranger is rejected", async () => {
  const owner = createButton(
    "wild-help:111111111111111111:category:fg:2",
    "111111111111111111",
  );
  const page = await handleHelpButton(owner.button);
  assert.equal(page?.title, "Help - FG (2/4)");
  assert.equal(owner.calls[0]?.kind, "update");
  const update = owner.calls[0]?.data as { embeds?: EmbedBuilder[] };
  assert.equal(update.embeds?.[0].toJSON().title, "Help - FG (2/4)");

  const stranger = createButton(
    "wild-help:111111111111111111:category:fg:2",
    "222222222222222222",
  );
  const rejected = await handleHelpButton(stranger.button);
  assert.equal(rejected, null);
  assert.equal(stranger.calls[0]?.kind, "reply");
  const reply = stranger.calls[0]?.data as Reply;
  assert.equal(reply.ephemeral, true);
  assert.match(embedText(reply), /isn't yours/);
});

test("help buttons: a normal user pressing a Guard button is rejected", async () => {
  const { button, calls } = createButton(
    "wild-help:111111111111111111:category:guard:1",
    "111111111111111111",
  );
  const page = await handleHelpButton(button, { caps: deriveCaps({}), mode: "slash" });
  assert.equal(page, null);
  assert.equal(calls[0]?.kind, "reply");
  const reply = calls[0]?.data as Reply;
  assert.equal(reply.ephemeral, true);
  assert.equal(embedText(reply as Reply), CANNOT_USE_COMMAND_ERROR);
});

test("help buttons: Back from a command page returns to its category page", async () => {
  const resolved = resolveHelpTopic("fg share");
  assert.equal(resolved.kind, "embed");
  if (resolved.kind !== "embed") return;
  // fg share sits on FG page 2, so its Back button targets category:fg:2.
  assert.deepEqual(
    resolved.page.buttons.map((button) => button.id),
    ["category:fg:2"],
  );
  const { button, calls } = createButton(
    "wild-help:111111111111111111:category:fg:2",
    "111111111111111111",
  );
  const page = await handleHelpButton(button);
  assert.equal(page?.title, "Help - FG (2/4)");
  assert.equal(calls[0]?.kind, "update");
});

test("no help page, category, or entry contains an emoji or a usage wall", () => {
  for (const category of HELP_CATEGORIES) {
    for (const page of [1, 2]) {
      const result = resolveHelpTarget(`category:${category.key}:${page}`);
      if (result.kind !== "embed") continue;
      assertNoEmoji(
        [result.page.title, result.page.description ?? "", fieldTextFromPage(result.page)].join("\n"),
      );
      assert.doesNotMatch(fieldTextFromPage(result.page), / \| /);
    }
  }
  const main = resolveHelpTopic(null);
  assert.equal(main.kind, "embed");
  if (main.kind === "embed") {
    assertNoEmoji(
      [main.page.title, main.page.description ?? "", fieldTextFromPage(main.page)].join("\n"),
    );
  }
  // Normal-user pages too, in both modes.
  for (const ctx of [NORMAL, NORMAL_PREFIX]) {
    const normalMain = resolveHelpTopic(null, ctx);
    assert.equal(normalMain.kind, "embed");
    if (normalMain.kind === "embed") {
      assertNoEmoji(fieldTextFromPage(normalMain.page));
    }
    const normalFg = resolveHelpTopic("fg", ctx);
    assert.equal(normalFg.kind, "embed");
    if (normalFg.kind === "embed") {
      assertNoEmoji(fieldTextFromPage(normalFg.page));
    }
  }
});

// Admin help is the server owner or a holder of the staff admin
// role. Discord permissions grant NOTHING in help — not even
// Manage Server: a member with the Discord Administrator permission
// (or Manage Server) who is not the owner, holds no staff admin role,
// and is not whitelisted sees exactly what a plain member sees.
// (Discord sends the member's *effective* permissions in the
// interaction payload, and ADMINISTRATOR expands to ALL permissions
// there, so any permission check would leak fg base, fg cleanup, and
// fg list to them — that is how the leak in his screenshot happened.)

function helpMember(roleIds: string[]): unknown {
  return {
    id: "222222222222222222",
    roles: {
      cache: {
        has: (roleId: string) => roleIds.includes(roleId),
        some: (predicate: (role: { id: string }) => boolean) =>
          roleIds.some((roleId) => predicate({ id: roleId })),
      },
    },
  };
}

/**
 * A Discord-Admin-only member: no staff admin role, not whitelisted,
 * but carrying a real expanded Administrator bitfield — exactly what
 * Discord sends in the interaction payload for a Discord
 * Administrator. Help must ignore those permissions entirely.
 */
function adminOnlyMember(roleIds: string[] = []): unknown {
  return {
    id: "222222222222222222",
    permissions: new PermissionsBitField(PermissionsBitField.All),
    roles: {
      cache: {
        has: (roleId: string) => roleIds.includes(roleId),
        some: (predicate: (role: { id: string }) => boolean) =>
          roleIds.some((roleId) => predicate({ id: roleId })),
      },
    },
  };
}

test("holdsFgRole follows fgRoles, not fgRoleOwners", () => {
  // An FG role recorded in fgRoles but with no owner record (e.g. the
  // owner entry was removed) is still a role the member holds — the
  // handlers check fgRoles keys, so help must too, or a holder would
  // lose /fg drop from their help while the command still works.
  const FG_ROLE_ID = "666666666666666666";
  const settings = makeSettings({
    fgRoles: {
      [FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
    },
  });
  const caps = computeHelpCapabilities(
    helpMember([FG_ROLE_ID]),
    "999999999999999999",
    settings,
  );
  assert.equal(caps.holdsFgRole, true);
  assert.equal(caps.ownsFgRole, false);
  const fg = resolveHelpTopic("fg", { caps, mode: "slash" });
  assert.equal(fg.kind, "embed");
  if (fg.kind === "embed") {
    assert.match(fieldTextFromPage(fg.page), /fg drop/i);
    assert.doesNotMatch(fieldTextFromPage(fg.page), /no FG role yet/i);
  }
});

test("computeHelpCapabilities: the staff admin role grants admin help", () => {
  for (const roleId of ADMIN_ROLE_IDS) {
    const caps = computeHelpCapabilities(
      helpMember([roleId]),
      "999999999999999999",
      null,
    );
    assert.equal(caps.admin, true, `role ${roleId} should grant admin`);
    assert.equal(caps.privileged, true);
  }
});

test("computeHelpCapabilities: the Discord Administrator permission alone grants no admin help", () => {
  const caps = computeHelpCapabilities(
    adminOnlyMember(),
    "999999999999999999",
    null,
  );
  assert.equal(caps.admin, false);
  assert.equal(caps.privileged, false);
  // And the Administrator bit must not leak into Manage Server either.
  assert.equal(caps.manageServer, false);
});

test("computeHelpCapabilities: the server owner is an admin, and real Manage Server alone grants nothing", () => {
  const ownerCaps = computeHelpCapabilities(
    { id: "999999999999999999", roles: { cache: { has: () => false, some: () => false } } },
    "999999999999999999",
    null,
  );
  assert.equal(ownerCaps.admin, true);
  assert.equal(ownerCaps.privileged, true);

  // A member with literal Manage Server — but no staff admin role and
  // not whitelisted — gets nothing in help: manageServer is owner or
  // staff admin role only, never derived from Discord permissions.
  // (Their permissions bitfield is ignored entirely, so it is modelled
  // with a real expanded ManageGuild bitfield here.)
  const managerCaps = computeHelpCapabilities(
    {
      id: "222222222222222222",
      permissions: new PermissionsBitField(PermissionFlagsBits.ManageGuild),
      roles: { cache: { has: () => false, some: () => false } },
    },
    "999999999999999999",
    null,
  );
  assert.equal(managerCaps.admin, false);
  assert.equal(managerCaps.privileged, false);
  assert.equal(managerCaps.manageServer, false);
});

test("a Discord-Admin-only member's help is identical to a plain member's help", () => {
  // Same member id, same (empty) settings: the only difference is the
  // expanded Administrator bitfield, which help must ignore.
  const settings = makeSettings();
  const adminCaps = computeHelpCapabilities(
    adminOnlyMember(),
    "999999999999999999",
    settings,
  );
  const plainCaps = computeHelpCapabilities(
    helpMember([]),
    "999999999999999999",
    settings,
  );
  assert.deepEqual(adminCaps, plainCaps);

  for (const mode of ["slash", "prefix"] as const) {
    for (const topic of [null, "fg"] as const) {
      const adminResult = resolveHelpTopic(topic, { caps: adminCaps, mode });
      const plainResult = resolveHelpTopic(topic, { caps: plainCaps, mode });
      assert.equal(adminResult.kind, "embed", `${mode} ${topic}`);
      assert.equal(plainResult.kind, "embed", `${mode} ${topic}`);
      if (adminResult.kind !== "embed" || plainResult.kind !== "embed") {
        continue;
      }
      assert.deepEqual(
        adminResult.page,
        plainResult.page,
        `${mode} ${topic} must be identical`,
      );
    }
    // No admin FG commands anywhere: no fg base, no fg cleanup, no
    // fg list — just the FG category with the activity commands.
    const main = resolveHelpTopic(null, { caps: adminCaps, mode });
    assert.equal(main.kind, "embed");
    if (main.kind === "embed") {
      assert.deepEqual(
        main.page.fields.map((field) => field.name),
        ["FG"],
      );
      assert.match(main.page.fields[0]?.value ?? "", /2 commands/);
      assert.doesNotMatch(fieldTextFromPage(main.page), /fg base/i);
      assert.doesNotMatch(fieldTextFromPage(main.page), /fg cleanup/i);
      assert.doesNotMatch(fieldTextFromPage(main.page), /fg list/i);
      assert.doesNotMatch(fieldTextFromPage(main.page), /Guard|Blacklist/);
    }
    const fg = resolveHelpTopic("fg", { caps: adminCaps, mode });
    assert.equal(fg.kind, "embed");
    if (fg.kind === "embed") {
      assert.equal(fg.page.description, "Personal FG roles");
      assert.doesNotMatch(fieldTextFromPage(fg.page), /fg base/i);
      assert.doesNotMatch(fieldTextFromPage(fg.page), /fg cleanup/i);
      assert.doesNotMatch(fieldTextFromPage(fg.page), /fg list/i);
    }
  }
});

test("a Discord-Admin-only member holding an FG role sees exactly what a plain holder sees", () => {
  const FG_ROLE_ID = "666666666666666666";
  const OTHER_ID = "333333333333333333";
  const settings = makeSettings({
    // A real FG role always has an fgRoles entry alongside its owner
    // entry (both are written together at /fg create and /fg add).
    fgRoles: {
      [FG_ROLE_ID]: {
        assignUserIds: [],
        assignRoleIds: [],
        shareUserIds: [],
        shareRoleIds: [],
      },
    },
    fgRoleOwners: { [FG_ROLE_ID]: OTHER_ID },
    fgRoleSharers: { [FG_ROLE_ID]: ["222222222222222222"] },
  });
  const adminCaps = computeHelpCapabilities(
    adminOnlyMember([FG_ROLE_ID]),
    "999999999999999999",
    settings,
  );
  const plainCaps = computeHelpCapabilities(
    helpMember([FG_ROLE_ID]),
    "999999999999999999",
    settings,
  );
  assert.deepEqual(adminCaps, plainCaps);
  // Same as a plain holder: can drop, see members, and share — and
  // nothing admin (no fg base, no fg cleanup, no fg list).
  assert.equal(adminCaps.holdsFgRole, true);
  assert.equal(adminCaps.listedSharer, true);
  assert.equal(adminCaps.manageServer, false);
  assert.equal(adminCaps.privileged, false);

  for (const mode of ["slash", "prefix"] as const) {
    for (const topic of [null, "fg"] as const) {
      const adminResult = resolveHelpTopic(topic, { caps: adminCaps, mode });
      const plainResult = resolveHelpTopic(topic, { caps: plainCaps, mode });
      assert.equal(adminResult.kind, "embed", `${mode} ${topic}`);
      assert.equal(plainResult.kind, "embed", `${mode} ${topic}`);
      if (adminResult.kind !== "embed" || plainResult.kind !== "embed") {
        continue;
      }
      assert.deepEqual(
        adminResult.page,
        plainResult.page,
        `${mode} ${topic} must be identical`,
      );
    }
  }
});
