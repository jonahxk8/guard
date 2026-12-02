import {
  AuditLogEvent,
  Client,
  Events,
  GatewayIntentBits,
  GuildAuditLogsEntry,
  Guild,
  PermissionFlagsBits,
} from "discord.js";
import {
  handleGuardCommand,
  blacklistCommand,
  protectCommand,
  setupCommand,
  statusCommand,
  whitelistCommand,
} from "./wild/commands.js";
import { wildMessageEmbed } from "./wild/embeds.js";
import { fgCommand, handleBoardEmotesSubmit, handleFgCommand } from "./wild/fg-booster.js";
import { handleHelpCommand, helpCommand } from "./wild/help.js";
import { handlePrefixMessage } from "./wild/prefix.js";
import { ConfigStore } from "./wild/config-store.js";
import { ActivityStore, ActivityTracker } from "./wild/activity.js";
import {
  FG_VC_CHECK_INTERVAL_MS,
  rotateDueGuilds,
} from "./wild/fg-vc.js";
import {
  FG_BOARD_REFRESH_INTERVAL_MS,
  refreshFgBoards,
} from "./wild/fg-board.js";
import { describeDiscordError } from "./wild/reply.js";
import { handleGlobalButtonInteraction } from "./wild/button-router.js";
import { getUnmanageableRoleIds, guardAuditLogEntry, sweepMissedGrants } from "./wild/role-guard.js";

function log(message: string): void {
  process.stdout.write(`[Bot] ${message}\n`);
}

async function main(): Promise<void> {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) {
    throw new Error("DISCORD_BOT_TOKEN is not set. Add it in Railway Variables.");
  }

  // One bad promise must never kill the bot: Node's default is to
  // crash the process on an unhandled rejection, which would take
  // every guild down for one failed reply. Log it and keep going.
  process.on("unhandledRejection", (reason: unknown) => {
    console.error("[wild] unhandled rejection:", describeDiscordError(reason));
  });

  const store = new ConfigStore();
  await store.load();

  // FG activity tracking (chat + VC for FG-role holders): its own
  // data file, never inside the config. A corrupt activity file
  // starts empty and is never overwritten — see activity.ts.
  const activity = new ActivityStore();
  await activity.load();
  const tracker = new ActivityTracker(activity, store);

  // Shut down cleanly on a Railway redeploy: flush any unsaved
  // activity first, so the last seconds of chat/VC are not lost.
  const flushAndExit = (): void => {
    const forceTimer = setTimeout(() => process.exit(0), 2_000);
    forceTimer.unref?.();
    void tracker
      .flush()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.once("SIGTERM", flushAndExit);
  process.once("SIGINT", flushAndExit);

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildModeration,
      // Needed for the "," prefix commands (reading message content).
      // Enable Message Content Intent in the Developer Portal too
      // (Bot > Privileged Gateway Intents), or prefix commands won't fire.
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      // Needed for VC tracking (VoiceStateUpdate). Not privileged.
      GatewayIntentBits.GuildVoiceStates,
    ],
  });

  client.once(Events.ClientReady, async (readyClient) => {
    // A registration failure must NOT leave the bot half-alive: the
    // old code returned here, so the activity heartbeat, VC rotation
    // timer, board refresh timer, missed-grant sweep, and hierarchy
    // check never started — while the bot stayed logged in and kept
    // answering commands. Log it and keep starting: prefix commands
    // still work, and slash commands register on the next restart.
    let slashRegistered = false;
    try {
      // Full bulk overwrite of the global slash commands: this both
      // registers the current commands AND removes stale ones Discord
      // still lists from older versions (/logs, /wild, /roles, /watch,
      // /enforcement, /commands, /fg staff, /fg access). Discord can
      // still take up to an hour to show the new list, and nothing
      // updates until the bot is redeployed with this code.
      await readyClient.application.commands.set([
        protectCommand.toJSON(),
        whitelistCommand.toJSON(),
        statusCommand.toJSON(),
        setupCommand.toJSON(),
        fgCommand.toJSON(),
        blacklistCommand.toJSON(),
        helpCommand.toJSON(),
      ]);
      slashRegistered = true;
    } catch (error) {
      log(`Could not register slash commands: ${describeDiscordError(error)}`);
      log("Slash commands are not registered — prefix (,) commands still work, and the bot keeps running. Fix the registration and restart.");
    }

    const requiredPermissions =
      PermissionFlagsBits.ManageRoles |
      PermissionFlagsBits.ManageMessages |
      PermissionFlagsBits.ViewAuditLog |
      PermissionFlagsBits.ViewChannel |
      PermissionFlagsBits.SendMessages |
      PermissionFlagsBits.EmbedLinks;
    const installUrl = new URL("https://discord.com/oauth2/authorize");
    installUrl.searchParams.set("client_id", readyClient.application.id);
    installUrl.searchParams.set("scope", "bot applications.commands");
    installUrl.searchParams.set("permissions", requiredPermissions.toString());

    log(`Connected as ${readyClient.user.tag}.`);
    log(`Invite the bot to a server: ${installUrl.toString()}`);
    if (slashRegistered) {
      log("Global /protect, /whitelist, /status, /setup, /fg, /blacklist, and /help commands are registered.");
    }
    log("Prefix commands also work: ,guard ,whitelist ,status ,logchannel ,fg ,blacklist ,help");

    // FG activity tracking starts automatically, no setup: chat
    // counting needs the Message Content intent (declared above and
    // in the Developer Portal — without it, message content arrives
    // empty and nothing counts, so tracking fails safe); VC tracking
    // needs Guild Voice States. If either is ever missing from the
    // client's intents, say so once instead of tracking silently.
    if (!readyClient.options.intents.has(GatewayIntentBits.MessageContent)) {
      log("[wild] warning: Message Content intent is not enabled — chat tracking is off (VC tracking still works).");
    }
    if (!readyClient.options.intents.has(GatewayIntentBits.GuildVoiceStates)) {
      log("[wild] warning: Guild Voice States intent is not enabled — VC tracking is off (chat tracking still works).");
    }

    // A restart mid-call must neither lose a VC session nor
    // double-count it: reconcile open sessions (credit to the last
    // heartbeat, reopen when still in VC), then start the 60-second
    // heartbeat that keeps sessions honest. Best-effort; a failure
    // here never blocks startup.
    await tracker.reconcile(readyClient).catch(() => undefined);
    tracker.startHeartbeat(readyClient);
    log("FG activity tracking is on: chat + VC for FG-role holders (/fg top, /fg me).");

    // FG voice channels: rotate guilds whose weekly rotation is due
    // — once now (for overdue guilds) and once an hour after. The
    // timestamp is persisted, so a Railway restart never resets the
    // schedule; it just resumes the hourly check.
    await rotateDueGuilds(readyClient, store, activity).catch(() => undefined);
    const vcTimer = setInterval(() => {
      void rotateDueGuilds(readyClient, store, activity).catch(() => undefined);
    }, FG_VC_CHECK_INTERVAL_MS);
    vcTimer.unref?.();
    log("FG voice channels: weekly rotation checks hourly (/fg vc setup).");

    // Auto-posted FG leaderboard (Bleed-style): refresh guilds
    // whose board is enabled — once now (for overdue guilds / a
    // Railway restart) and every 30 seconds after. Channel + message
    // id are persisted, so a restart just resumes the refresh.
    await refreshFgBoards(readyClient, store, activity).catch(() => undefined);
    const boardTimer = setInterval(() => {
      void refreshFgBoards(readyClient, store, activity).catch(() => undefined);
    }, FG_BOARD_REFRESH_INTERVAL_MS);
    boardTimer.unref?.();
    log("FG leaderboard: auto-posted board refreshes every 30 seconds (/fg board setup).");

    // Grants made while the bot was down (e.g. during a Railway
    // redeploy) never fire GuildAuditLogEntryCreate — sweep the last
    // 10 minutes of role grants so they are still caught. Best-effort;
    // a failure here never blocks startup.
    for (const guild of readyClient.guilds.cache.values()) {
      await sweepMissedGrants(guild, store).catch(() => undefined);
    }

    // Best-effort hierarchy check: warn per server about protected/FG roles
    // the bot cannot manage. Never let this crash startup.
    for (const guild of readyClient.guilds.cache.values()) {
      try {
        const settings = store.get(guild.id);
        const roleIds = [
          ...settings.protectedRoleIds,
          ...Object.keys(settings.fgRoles),
        ];
        if (roleIds.length === 0) continue;
        const botMember =
          guild.members.me ??
          (await guild.members.fetchMe().catch(() => null));
        const unmanageable = getUnmanageableRoleIds(guild, botMember, roleIds);
        if (unmanageable.length > 0) {
          log(
            `Warning in server ${guild.id} (${guild.name}): bot cannot manage ` +
              `${unmanageable.map((id) => `<@&${id}>`).join(", ")} — ` +
              `move the bot's role above these roles.`,
          );
        }
      } catch (error) {
        log(
          `Could not check role hierarchy in server ${guild.id}: ${describeDiscordError(error)}`,
        );
      }
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isButton()) {
      // Buttons owned by a per-message collector are answered by
      // that collector (see button-router.ts) — never here, or the
      // click would be answered twice and the collector could no
      // longer act on it. Anything else is a button this bot no
      // longer owns (e.g. from an old message): the router answers
      // it instead of leaving it to fail.
      await handleGlobalButtonInteraction(interaction);
      return;
    }
    if (!interaction.isChatInputCommand()) {
      // /fg board emotes: the only modal this bot opens. Anything
      // else is a modal from an old message — answer it instead of
      // leaving it to fail.
      if (interaction.isModalSubmit()) {
        if (interaction.customId !== "fg-board-emotes") {
          await interaction
            .reply({
              embeds: [wildMessageEmbed("That form isn't available anymore.")],
              ephemeral: true,
            })
            .catch(() => undefined);
          return;
        }
        try {
          await handleBoardEmotesSubmit(interaction, store);
        } catch (error) {
          log(`Modal submit failed: ${describeDiscordError(error)}`);
          const response = {
            embeds: [
              wildMessageEmbed(
                "The bot couldn't complete that. Try again.",
              ),
            ],
            ephemeral: true,
          };
          if (interaction.replied || interaction.deferred) {
            await interaction.followUp(response).catch(() => undefined);
          } else {
            await interaction.reply(response).catch(() => undefined);
          }
        }
        return;
      }
      return;
    }
    // Slash registration is a full bulk overwrite (see ClientReady
    // above), so a command Discord still lists but this code no longer
    // knows — e.g. /logs from an older version — must never be left
    // unanswered. Answer it instead of timing out.
    const knownCommands = new Set([
      "protect",
      "whitelist",
      "status",
      "setup",
      "fg",
      "blacklist",
      "help",
    ]);
    if (!knownCommands.has(interaction.commandName)) {
      await interaction
        .reply({
          embeds: [
            wildMessageEmbed(
              "That command isn't available anymore. Use /help to see the current commands.",
            ),
          ],
          ephemeral: true,
        })
        .catch(() => undefined);
      return;
    }
    try {
      if (interaction.commandName === "fg") {
        await handleFgCommand(interaction, store, activity);
      } else if (interaction.commandName === "help") {
        await handleHelpCommand(interaction, store);
      } else {
        await handleGuardCommand(interaction, store);
      }
    } catch (error) {
      log(`Command failed: ${describeDiscordError(error)}`);
      const response = {
        embeds: [
          wildMessageEmbed(
            "The bot couldn't complete that command. Check its permissions and try again.",
          ),
        ],
        ephemeral: true,
      };
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp(response).catch(() => undefined);
      } else {
        await interaction.reply(response).catch(() => undefined);
      }
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    // Prefix commands: only non-bot messages in guilds. Unknown ","
    // commands are ignored silently (they may belong to Bleed).
    if (message.author.bot || !message.guild) return;
    // FG activity tracking runs on every guild message, before the
    // prefix check — only counted messages accrue, per the rules in
    // activity.ts. It never throws and never blocks prefix handling.
    await tracker.handleMessage(message, store);
    if (!message.content.startsWith(",")) return;
    try {
      await handlePrefixMessage(message, store, activity);
    } catch (error) {
      log(`Prefix command failed: ${describeDiscordError(error)}`);
      await message.channel
        .send({
          embeds: [
            wildMessageEmbed(
              "The bot couldn't complete that command. Check its permissions and try again.",
            ),
          ],
          allowedMentions: { parse: [] },
        })
        .then((sent) => {
          const timer = setTimeout(() => {
            sent.delete().catch(() => undefined);
          }, 10_000);
          timer.unref?.();
        })
        .catch(() => undefined);
    }
  });

  client.on(
    Events.GuildAuditLogEntryCreate,
    (entry: GuildAuditLogsEntry, guild: Guild) => {
      if (entry.action !== AuditLogEvent.MemberRoleUpdate) return;
      void guardAuditLogEntry(entry, guild, store).catch((error: unknown) => {
        log(`Guard failed in server ${guild.id}: ${describeDiscordError(error)}`);
      });
    },
  );

  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    // FG activity tracking: VC sessions open/close/move here. Never
    // throws and never touches the guard path.
    void tracker.handleVoiceState(oldState, newState, store).catch((error: unknown) => {
      log(`[wild] activity voice tracking failed: ${describeDiscordError(error)}`);
    });
  });

  client.on(Events.Error, (error) => {
    log(`Discord connection error: ${describeDiscordError(error)}`);
  });

  await client.login(token);
}

main().catch((error: unknown) => {
  log(`Startup failed: ${describeDiscordError(error)}`);
  process.exitCode = 1;
});
