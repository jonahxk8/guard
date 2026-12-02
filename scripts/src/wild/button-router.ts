import type { ButtonInteraction } from "discord.js";
import { wildMessageEmbed } from "./embeds.js";

/**
 * Button prefixes owned by a per-message collector. Clicks on these
 * are answered by the collector attached when the message was sent —
 * never by the global button handler in wild.ts, or the click would
 * be answered twice and the collector could no longer act on it
 * (Discord rejects a second acknowledgement of one interaction).
 *
 * Every prefix below must stay in sync with the buttons the bot
 * actually sends:
 * - wild-help: — help pager (help.ts)
 * - fg-share: — FG share Approve/Decline (fg-booster.ts)
 * - fg-me: — /fg me pager (fg-booster.ts)
 * - wild-blacklist: — /blacklist list pager (commands.ts)
 * - fg-remove: — /fg remove Yes/No (fg-booster.ts)
 * - fg-auth-move: — /fg auth move Yes/No (fg-booster.ts)
 * - fg-main: — /fg main Yes/No (fg-booster.ts)
 * - fg-main-choose: — share-accept main chooser (fg-booster.ts)
 *   ("fg-main-choose:" does NOT start with "fg-main:", so it needs
 *   its own entry.)
 */
const COLLECTOR_BUTTON_PREFIXES = [
  "wild-help:",
  "fg-share:",
  "fg-me:",
  "wild-blacklist:",
  "fg-remove:",
  "fg-auth-move:",
  "fg-main:",
  "fg-main-choose:",
] as const;

/** True when a button click belongs to a per-message collector. */
export function isCollectorOwnedButton(customId: string): boolean {
  return COLLECTOR_BUTTON_PREFIXES.some((prefix) =>
    customId.startsWith(prefix),
  );
}

/**
 * Global fallback for button clicks: collector-owned buttons are
 * left alone (returns false, never replies); anything else is a
 * button this bot no longer owns — e.g. from an old message — and
 * gets the stale-button reply instead of timing out (returns true).
 */
export async function handleGlobalButtonInteraction(
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (isCollectorOwnedButton(interaction.customId)) {
    return false;
  }
  await interaction
    .reply({
      embeds: [wildMessageEmbed("That button isn't available anymore.")],
      ephemeral: true,
    })
    .catch(() => undefined);
  return true;
}
