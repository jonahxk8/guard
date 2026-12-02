import assert from "node:assert/strict";
import test from "node:test";
import type { ButtonInteraction } from "discord.js";
import {
  handleGlobalButtonInteraction,
  isCollectorOwnedButton,
} from "./button-router.js";

/** Minimal fake button interaction: only customId + reply. */
function makeButtonInteraction(customId: string) {
  const replies: Array<{ embeds?: Array<{ toJSON: () => unknown }> }> = [];
  const interaction = {
    customId,
    reply: async (options: {
      embeds?: Array<{ toJSON: () => unknown }>;
    }) => {
      replies.push(options);
    },
  };
  return { interaction, replies };
}

/**
 * Every button this bot sends, with realistic full customIds — each
 * one belongs to a per-message collector, so the global handler must
 * stay silent (no reply) and let the collector answer the click.
 */
const COLLECTOR_OWNED_IDS = [
  // Help pager (help.ts).
  "wild-help:111111111111111111:main",
  "wild-help:111111111111111111:category:fg:2",
  "wild-help:111111111111111111:command:fg_create",
  // FG share Approve/Decline (fg-booster.ts).
  "fg-share:approve",
  "fg-share:decline",
  // /fg me pager (fg-booster.ts).
  "fg-me:111111111111111111:prev",
  "fg-me:111111111111111111:next",
  // /blacklist list pager (commands.ts).
  "wild-blacklist:111111111111111111:2",
  // /fg remove Yes/No (fg-booster.ts).
  "fg-remove:yes",
  "fg-remove:no",
  // /fg auth move Yes/No (fg-booster.ts).
  "fg-auth-move:yes",
  "fg-auth-move:no",
  // /fg main Yes/No (fg-booster.ts).
  "fg-main:yes",
  "fg-main:no",
  // Share-accept main chooser (fg-booster.ts).
  "fg-main-choose:new",
  "fg-main-choose:keep",
] as const;

for (const customId of COLLECTOR_OWNED_IDS) {
  test(`global button handler stays silent for collector-owned ${customId}`, async () => {
    assert.equal(isCollectorOwnedButton(customId), true);
    const { interaction, replies } = makeButtonInteraction(customId);
    assert.equal(
      await handleGlobalButtonInteraction(
        interaction as unknown as ButtonInteraction,
      ),
      false,
    );
    assert.equal(replies.length, 0);
  });
}

test("fg-main-choose: is its own prefix, not fg-main:", () => {
  // "fg-main-choose:new" does not start with "fg-main:" (the next
  // char is "-", not ":"), so it needs its own bypass entry — a
  // startsWith("fg-main:") check alone would miss it.
  assert.equal("fg-main-choose:new".startsWith("fg-main:"), false);
  assert.equal(isCollectorOwnedButton("fg-main-choose:new"), true);
});

const STALE_IDS = [
  "fg-nope:yes",
  "wild-help2:main",
  "fg-main2:yes",
  "random-button",
  "",
] as const;

for (const customId of STALE_IDS) {
  test(`global button handler answers stale button ${JSON.stringify(customId)}`, async () => {
    assert.equal(isCollectorOwnedButton(customId), false);
    const { interaction, replies } = makeButtonInteraction(customId);
    assert.equal(
      await handleGlobalButtonInteraction(
        interaction as unknown as ButtonInteraction,
      ),
      true,
    );
    assert.equal(replies.length, 1);
    const embed = replies[0].embeds?.[0]?.toJSON() as {
      description?: string;
    };
    assert.equal(embed.description, "That button isn't available anymore.");
  });
}
