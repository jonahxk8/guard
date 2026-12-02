# Wild — Discord Role Guard Bot

Wild protects selected server roles. When a protected role is added, it
checks Discord's audit log for who assigned it. If the assigner isn't
whitelisted, the bot removes the role, DMs the assigner to explain why,
and logs the removal. If it can't verify who assigned the role, it
removes the role by default (fail closed) instead of allowing an
unverified assignment.

The server owner and holders of the staff admin role (see
"Who is an admin" below) bypass the guard — their grants are never
reverted. The Discord Administrator permission alone grants nothing:
a member with Administrator but no staff admin role is treated like
any ordinary member. Repeat offenders (3+ unauthorized assignments)
are flagged in the log. Grants by whitelisted users are logged too
("Authorized role assignment", same alert channel, role stays, no DM)
— so the log shows who handed out watched roles, not just who tried
and failed. Owner, staff-admin, FG-owner and authorized-sharer grants
stay silent.

Wild is simple on purpose: seven slash commands, each with a "," prefix
version that works the same way. Most replies are embeds — confirmations
and errors are short invisible (ephemeral) embeds, only you can see them.
The FG share offer is an embed too: its message content pings the
friend it is for, and the embed holds the role and the question (see
below).
All embeds use no color at all (no accent bar, so they blend into the
chat background and look invisible), no footer, no timestamp. Prefix
replies are public (Discord has no invisible prefix replies): error
replies auto-delete after 10 seconds, other public replies after
1 minute 30 seconds. Interactive messages — share offers, the /fg
remove confirmation, paged help and blacklist lists — stay until
their buttons expire (5 minutes).

## Discord setup

1. Create a Discord application and bot in the Discord Developer Portal.
2. Set `DISCORD_BOT_TOKEN` in your host's secrets / environment variables.
   Never paste the token into chat or commit it.
3. Enable **Message Content Intent** in the Developer Portal (Bot >
   Privileged Gateway Intents). Wild needs it to read "," prefix
   commands. It was not needed when Wild was slash-only.
4. Invite the bot with Manage Roles, Manage Messages, View Audit Log,
   View Channel, Send Messages, and Embed Links. Manage Messages lets
   it delete your "," command message after handling it.
5. Move the bot's role above every role it needs to manage.
6. Run `/whitelist @member` (or `@role`) to authorize assigners, then
   `/protect @role` for each role to protect.
7. Optionally set alerts with `/setup #mod-logs`.

Administrator roles can never be protected or assigned through the bot.
The server owner and holders of the staff admin role can use the
bot fully, exactly like each other. Who can use what: the guard
commands (`/protect`, `/whitelist`, `/status`, `/setup`,
`/blacklist add`, `/blacklist remove`, `/blacklist list`) need the
server owner, a staff admin role, or a whitelisted member.
`/fg base` and `/fg cleanup` need the server owner or a staff admin
role. `/fg list` needs the
server owner, a staff admin role, or a whitelisted member. `/fg create` and `/fg add` need the server owner, a
staff admin role, or a whitelisted member. `/fg color` needs an FG
role of your own. `/fg rename`, `/fg icon`, `/fg remove`,
`/fg share`, `/fg kick`, `/fg drop`, `/fg members`, and `/fg auth` work on your
own FG role (or one you can share). The Discord Administrator
permission alone grants nothing anywhere — see \"Who is an admin\"
below.

### Silent ignore

When someone who is not allowed uses an admin command, the bot sends
no reply at all — not even an ephemeral error. On slash it briefly
shows \"thinking\" (it defers, then deletes the deferred reply) and
then nothing; on prefix it simply never replies, and your command
message is still deleted as usual. This covers only authorization
failures on admin commands (`/protect`, `/whitelist`, `/status`,
`/setup`, `/blacklist`, `/fg base`, `/fg create`, `/fg add`,
`/fg cleanup`, `/fg auth`). Functional errors still reply as before
(wrong usage, \"you don't have an FG role\", \"that role isn't an FG
role\", \"that member already owns an FG role\", ...), and FG-owner
commands used by someone who qualifies for them still work — a
non-whitelisted admin who owns an FG role can still `/fg share` /
`/fg color` / `/fg auth` for their own role. Ignoring is reply-only:
the gates are still enforced server-side and nothing happens.

## Who is an admin

Bot admin access is the server owner, or a member holding this
staff role (baked into the bot, by role ID):

- 1572935769931255808

That role grants admin access wherever it exists. A server without
them has owner-only admin access. The Discord Administrator permission
alone grants nothing — a member with Administrator but no staff admin
role (and not the owner) is an ordinary member: their unauthorized
grants are reverted, they are silently ignored on admin commands (see
\"Silent ignore\" above), and they see only the plain-member help. There is
no command to change the six roles (a future option).

## Commands

Every command works as a slash command and as a "," prefix command —
same behavior, same handler. Prefix examples use mentions or raw IDs.

- `/protect @role` / `,guard @role` — protect a role, or stop
  protecting it (tap again). The prefix is `,guard`, not `,protect`,
  because Greed owns `,protect` (see "No clash with Greed" below).
- `/whitelist @user` or `@role` / `,whitelist @user` or `@role` —
  whitelist someone, or remove them (tap again). Two entries are
  coded into the bot instead of the saved config: user
  763299524789141525 (1umk) and role 1574497192390033438. They count
  as whitelisted in every server, survive config changes, and are
  hidden from `/status` (not listed or counted). `/whitelist` on one of them refuses —
  it can only be removed by a code change. Whitelisted members can
  share and kick from any FG role (see `/fg kick` below), so a
  whitelisted role hands that power to everyone holding it.
- `/status` / `,status` — view protection status, including any
  protected or FG roles the bot can't manage.
- `/setup #channel` / `,logchannel #channel` or `,logchannel off` —
  set the alert channel. Run it with no channel (or `off`) to turn
  alerts off. The prefix is `,logchannel`, not `,setup`, because
  Greed owns `,setup`. Logs go out through a "Wild Logs" webhook in
  that channel, like Bleed's logs — not as the bot itself. The bot
  creates the webhook itself, so it needs Manage Webhooks in the
  channel; without it, logs fall back to sending as the bot.
- `/fg base @role` / `,fg base @role` — set the base role FG roles sit
  under (owner or staff admin).
- `/fg color <color> [second_color]` / `,fg color <color> [second_color]` —
  recolor your own FG role. One hex = solid, two = gradient, separated
  by a space or a comma. Colors are hex codes only: `#rrggbb`, `rrggbb`,
  `#rgb`, `rgb`, or `0xrrggbb` — any hex code works, so 16,777,216 colors
  are possible, no names. `random` picks a random color, `holographic`
  (alias `holo`) gives the role Discord's holographic style, and
  `dominant` uses the color of your profile picture. More than two
  colors is rejected. Gradients and holographic need the Enhanced Role
  Styles perk (3 server boosts on it); without it the role is made solid
  in the first color instead, and the bot says so. Anyone who owns an FG
  role can use it.
- `/fg create <name> [@member]` / `,fg create <name> [@member]` —
  create an FG role for yourself, or for a named member, and give it
  to them right away. The role takes
  the color of that member's profile picture; if the picture can't be
  read, it uses a default color instead. Needs an FG base role set
  first. Only the server owner, staff admins, or whitelisted members
  can use it.
- `/fg add @role @member` / `,fg add @role @member` — add an
  existing role as an FG role for a named member, and give it to them
  right away. The member is required: the role belongs to whoever is
  named, never to the caller by default. No base role is needed. Same
  gates as `/fg create`.
- `/fg rename <name>` / `,fg rename <name>` — rename your own FG role.
- `/fg icon <url>` / `,fg icon <url>` — set your own FG role's icon
  (image link, emoji, or custom emoji).
- `/fg remove` / `,fg remove` — delete your own FG role. Asks for
  confirmation first with one line ("Delete @$ for good? Tap Yes to
  delete it.") and Yes/No buttons; nothing is deleted until you tap
  Yes.
- `/fg drop` / `,fg drop` — give back an FG role someone shared with
  you. No arguments; owners can't drop their own role (use `/fg remove`
  to delete it). Dropping frees your one-FG-role slot, so you can make
  your own afterwards.
- `/fg members` / `,fg members` — list the members of your FG role,
  owner first, plain names, one per line (25 max with a "+N more"
  line). The role is worked out from you, like `/fg share`.
- `/fg list` / `,fg list` — list all FG roles and their owners, one
  line per role: the role itself, then the owner's name (owner, staff admin, or whitelisted).
- `/fg cleanup` / `,fg cleanup` — remove FG roles whose owners left
  the server (owner or staff admin).
- `/fg share @member` / `,fg share @member` — offer an FG role to a
  member (see "Sharing FG roles" below). The role is picked for you:
  your own FG role first, otherwise the one FG role you can share.
  The offer pings the member it is for, so they see it.
- `/fg kick @member` / `,fg kick @member` — remove a member from an
  FG role. The FG role's owner, or someone authorised to share that
  role, can kick; the role is worked out from you, like `/fg share`.
  The server owner and staff admins cannot kick from a role they
  neither own nor are authed to share. Kicking removes the role only
  — the member keeps any authorisation to share it — and their points
  stay with the crew, like when they drop the role. The kicked member
  gets a one-line DM naming the role and who removed them. No
  confirmation: kicking is reversible by sharing the role again.
- `/fg auth add @member` / `,fg auth add @member` — let
  someone share one of your FG roles, without giving them the role
  (the FG role's owner, the server owner, staff admins, or whitelisted
  only). The role is worked out from you: your own FG role, or the one
  FG role you can share. An FG owner can only ever share their own
  role, so someone who already owns an FG role can't be authorised
  to share someone else's. A non-owner can be authorised for only one
  FG role at a time: if they are already authorised for another role,
  the bot asks first — Yes moves them to your role, No leaves them
  where they are. At most 5 authorised sharers per FG role (the owner
  never counts); a full role refuses new adds until one is removed.
- `/fg auth remove @member` / `,fg auth remove @member` —
  take someone's permission to share an FG role away (same gate as
  auth add; the FG role owner themself can never be removed).
- `/fg auth list [@role]` / `,fg auth list [@role]` — list who can share
  an FG role, owner first (same gate as auth add). The role is optional:
  leave it out and the bot uses your FG role.
- `/fg top [timeframe]` / `,fg top [daily|weekly|monthly]` — the FG leaderboard, Bleed-style: one embed in one reply, titled "FG Leaderboard", top 10 FG crews by combined score (messages + voice: 1 point per counted message, 2 points per VC minute), rank badges (🥇🥈🥉, then keycap digits), each row showing both numbers — " - **29** msgs · **12.5h**" (counts comma-formatted, "1 msg" for one, voice hours compact: at most 1 decimal, ".0" trimmed, "h" unit — "0h", "2h", "12.5h") — and a plain-text footer that says the window: "Reset in a day" (daily), "Reset in a week" (weekly), "Reset in a month" (monthly). The footer is plain text, never a Discord timestamp: embed footers never parse `<t:...>` markdown, so the old "Reset <t:unix:R>" footer rendered literally. Daily = today (UTC), weekly = Monday through today, monthly = the 1st through today. Slash takes an optional `timeframe` (daily by default); prefix takes one optional word, a timeframe only — the old messages|voice words are usage errors now. Empty boards say "No activity yet." Open to everyone. The old Statbot board is gone from `/fg top` — no top-3 lists, no top channels, no sparklines, no all-time top-10 — and the old two-board layout (separate message and voice boards, picked with a `type` option) is gone too: one board shows both. Rank badges are Unicode emojis — a deliberate exception to Wild's no-emoji rule, because the badges ARE the Bleed look.
- `/fg me [@user]` / `,fg me [@user]` — your activity card, or
  someone else's: a small, sleek paged card, three pages with
  Prev/Next buttons (caller-only, buttons disable after 5 minutes
  and leave the last page visible). Page 1 = last 1 day, page 2 =
  last 7 days, page 3 = last 14 days; each page shows only that
  window's Messages and Voice Activity, plus Rank in crew
  (all-time) — the rank covers all recorded activity and never
  resets, so it reads the same on all three pages, and a member
  with no activity at all shows "Not ranked yet". The header stays Statbot-style: author = the
  member's server display name, title = their credited FG role,
  thumbnail = their avatar; the footer labels the page ("1d — Page
  1/3", and so on). Numbers are minimalist: messages
  comma-separated with correct singular/plural ("1 message", "29
  messages"), voice as compact hours ("0h", "2h", "12.5h"). Cut
  from the old card: the sparklines/charts, Top Channels, Created
  On / Joined On, the "Server Lookback" footer, and the Server
  Ranks. Open to everyone. Someone with no FG role gets a plain
  error. It has no Applications & Emoji section (Wild does not
  track app or emoji usage).
- `/fg main <name>` / `,main <name>` — switch your main FG role,
  the crew your stats count toward (anyone holding an FG role).
  The name must match an FG role exactly. A Yes/No confirmation
  explains that future messages and voice time count toward the new
  role, and the old role's points stay with the old role — points
  never move.
- `/fg vc setup [#category]` / `,fg vc setup [#category]` — enable
  weekly FG voice channels (owner or staff admin).
  See "FG voice channels" below.
- `/fg vc rotate` / `,fg vc rotate` — run the FG voice channel
  rotation now (owner or staff admin).
- `/fg vc off` / `,fg vc off` — stop the weekly FG voice channel
  rotation. Existing voice channels are left in place (owner or staff admin).
- `/fg board setup [#channel] [timeframe]` / `,fg board setup [#channel] [timeframe]` — post the FG leaderboard as one public message in a channel (or this channel), weekly by default, and refresh it every 30 seconds (owner or staff admin). An optional timeframe switches the window — daily, weekly, or monthly; re-running setup with no timeframe keeps the stored one. Re-running setup in another channel moves the board. See "FG leaderboards" below.
- `/fg board off` / `,fg board off` — stop auto-updating the posted leaderboard. The posted message is left in place (owner or staff admin).
- `/fg board emotes` — set custom rank emotes for the leaderboard, via a pop-up form: one emoji per line, 1st to 10th place, blank line = the default badge for that rank. An empty form resets the board to the defaults. A custom emoji must come from a server Wild is in, otherwise it renders as broken text. Slash only — `,fg board emotes` just tells you to use the slash command, because a prefix message cannot open a pop-up form (owner or staff admin).
- `/blacklist add @user @role` / `,blacklist add @user @role` —
  blacklist a member from a protected role (owner, staff admin, or whitelisted).
- `/blacklist remove @user @role` / `,blacklist remove @user @role` —
  unblacklist them (owner, staff admin, or whitelisted).
- `/blacklist list` / `,blacklist list` — list the blacklist, 10 users
  per page with Prev/Next buttons (owner, staff admin, or whitelisted).
- `/help` / `,help` — show all commands, grouped by category.
  `/help fg` (or `,help fg`) shows one category; `/help fg create`
  shows just that command. A bare `,fg` or `,blacklist` just points at
  the help page now — no usage wall.

## Help

`/help` / `,help` opens a paged help menu — one colorless embed per
page, one field per command, plain text only, no emojis. Help shows
only the syntax for the form it was opened with: `/help` shows slash
forms, `,help` shows prefix forms. Each command is one field: the
syntax in backticks, then a short purpose line. There are no "Who:"
lines — help only ever shows the commands *you* can actually use,
worked out from your roles, your FG roles, and whether you are
whitelisted or an admin. Discord permissions never count: a member
with the Discord Administrator permission (or Manage Server) who is
not the owner, holds no staff admin role, and is not whitelisted sees
exactly what a plain member sees. If you cannot use a command, it is not on
your menu at all.

Who sees what: the server owner, holders of a staff admin role,
and whitelisted users / roles see the full menu (Guard, FG,
Blacklist). A member with the Discord Administrator permission but no
staff admin role and not whitelisted sees exactly what a plain member
sees — the FG category with the no-FG-role note when they hold no FG
role, no Guard, no Blacklist, and no fg base / fg cleanup / fg list;
if they hold an FG role or are a listed sharer, they see exactly what
a plain member holding that FG role sees, nothing more. An FG owner sees only FG — their own role's commands
(color, rename, icon, remove, drop), sharing, members, and auth. Someone
holding a shared FG role sees FG share, FG drop, and FG members;
someone authed to share one sees FG share and FG members. A normal member with no FG
role sees the FG category with the note "You don't have an FG role
yet — ask an admin or whitelisted member to create one for you." and no
commands they can't touch. Asking for a command you can't use gets
the short error "You can't use that command.", never the command's
syntax. Buttons re-check what you can do on every press, so a menu
opened before you lost a role or whitelist can't reach pages you no
longer qualify for.

The main page lists the visible categories with buttons to jump to
each one, with command counts for you, not the total:

```
Help
  Guard — Protect roles and whitelist assigners
          4 commands
  FG — Personal FG roles
       15 commands
  Blacklist — Block members from roles
              3 commands
  [Guard] [FG] [Blacklist]
```

Each category page lists its commands the same way — one field per
command, one purpose line:

```
Help - FG (1/3)
  `/fg base @role`
  Set the FG base role
  ...
  [Next] [Back]
```

FG has 15 subcommands, so it splits into 3 pages of 7, 7, and 1
("Help - FG (1/3)", "(2/3)", and "(3/3)") with Prev/Next buttons; the
page count is recomputed after filtering, so an FG owner sees their
10 commands across 2 pages. Guard and Blacklist fit on one page each.
`/help fg create` or `/help blacklist add` (`,help fg create` and so
on) shows just that one command: Syntax, What it does, and an
Example, with a Back button to its category page. Unknown topics get
a short error pointing at `/help`. Only the person who ran /help can
use its buttons — anyone else gets told to run /help for their own
menu — and the buttons stop working after 5 minutes.

Every other Wild embed uses the same style: no color, plain
title, no footer, no timestamp, one field per item — /status (one
field per section), /fg list (one line per FG role, with its owner),
and the guard log embed (Role / Assigned by / Reason fields). The
guard DM is an embed in the same style (Role / Member / Server /
Reason fields) that states what was removed and why — it never asks
you to get whitelisted. The FG remove confirmation is the exception:
a single one-line embed with no fields ("Delete @role for good? Tap
Yes to delete it."). The FG share offer is an embed in the same
invisible style (no title, no color, no footer, no timestamp): the
message content pings the friend ("@member"), and the embed's
description has two lines — the role ("@role") then "Would you like
to accept @owner's FG role?" (the owner's server display name — their
nickname if they have one), with green Approve and red Decline
buttons.

## Prefix commands — read this first

Prefix replies **cannot be invisible**: Discord has no ephemeral
message replies, so a `,` reply is always visible in the channel.
That is a Discord limitation, not a bug. Wild mitigates it two ways:
your `,` command message is deleted after handling (best-effort), and
error replies auto-delete after 10 seconds (best-effort). Success
replies auto-delete after 1 minute 30 seconds (best-effort).
Interactive messages — share offers, the /fg remove confirmation,
paged help and blacklist lists — stay until their buttons expire
(5 minutes). Every other reply is an embed, in the same colorless style as
the slash replies. If you need invisible errors, use the slash versions
instead. Unauthorized use of an admin `,` command gets no reply at
all (see \"Silent ignore\" above) — the command message is still
deleted.

Unknown `,` commands get no reply at all — the bot stays silent, so
it never spams errors and never deletes a message that belongs to
another bot.

## Blacklist

The blacklist blocks a **member** from a **protected role**: if that
role is ever given to them, Wild removes it instantly, whoever gave
it — even a whitelisted giver or FG staff. It works for any protected
role, not just one ("pic" was only an example). Set it with
`/blacklist add @user @role` (the role must already be protected —
otherwise the bot answers "Protect that role first with
/protect @role"). Remove it with `/blacklist remove @user @role`, and
see the whole list with `/blacklist list`. `/status` shows how many
blacklist entries there are.

The exceptions are the **server owner** and **staff admins**: their
grants are never reverted, same as the rest of the guard. If the audit
log cannot say who gave the role, the grant is still removed (fail
closed).

## No clash with Greed

Greed also uses the "," prefix, and it owns two names Wild would
otherwise want: `,protect` (marks a member/role off-limits to Greed
moderation) and `,setup` (auto-creates Greed's imute/rmute/jailed
roles and a mod category). Typing either with both bots in the server
fires Greed's action, not Wild's — so Wild's prefix versions are
renamed: `,guard` does what `/protect` does, and `,logchannel` does
what `/setup` does. The slash commands `/protect` and `/setup` are
unchanged; only the prefix names differ.

Wild also never uses Greed's `,boosterrole` (alias `,br`), `,autorole`,
or bare `,role`, and no `,fg boosterrole` subcommand.

Not verified: whether Greed also has `,whitelist`, `,status`, `,fg`,
or `,blacklist`. No full Greed command index was checked, so before
relying on those four, type them in a test channel with both bots
present and confirm Wild answers and Greed stays silent.

## Works side by side with Bleed and Greed

Wild guards roles granted through Bleed and Greed the same way as any
other grant. When either bot adds a role, Discord's audit log shows
that bot as the executor — but the bot passes a reason naming the
human who asked for it, so Wild reads that reason, checks that person
against the whitelist, and if they aren't authorized the role is
removed, they are DM'd, and it is logged — for FG and protected roles
alike. The reason formats Wild understands:

- Bleed: "added role by <user>" for one role, "added role(s) by
  <user>" when several are added at once.
- Greed: "Role update by <name> (<user id>)".
- Bleed antinuke: "antinuke: <name> gave or removed dangerous
  roles" and "antinuke permissions: dangerous permissions given by
  <name>". These name the *offender* whose actions made Bleed act,
  not someone who asked Bleed to add the role — Wild still treats the
  named person as the giver of the grant being examined, so the
  whitelist check, the DM, and the offence all land on them. (If a
  Bleed antinuke action itself should ever stand untouched, that is a
  policy change, not a parser fix.)
- Wild itself: "FG role created by <user id> for <target>" and
  "FG role added by <user id> for <target>" — for when another
  Wild-family bot is the executor. "FG role accepted by <target>"
  deliberately does not parse: it names the recipient, not the giver.

Wild uses the ID when one is present — it is authoritative, since
usernames can change or be reused — and falls back to the name. A
reason naming a bot attributes to nobody: the guard never DMs a bot
or records an offence against one. If the reason is missing, Wild
falls back to attributing the grant to the FG role's owner (only when
that owner is a real human member still in the server); if there is
no one to attribute it to, the role is still removed and logged, with
no DM and no offence.

Bot-executed grants, in short: the reason is what identifies the
human giver. When no human can be identified, the grant is still
reverted (fail closed) — but the log says so plainly, naming the bot
that performed it and what could not be established: "Audit log could
not be read — assigner unverified", "No audit reason on the entry",
or "No requester found in the audit reason". Wild itself is never
named as the assigner: a grant Wild made is allowed by id, and a log
entry that would name Wild as the assigner is treated as unknown
instead.

Corroboration: each audit-log event is checked against the guild's
recent audit log (up to 50 entries). The entry itself is matched by
id; failing that, the best fuzzy match — same target, overlapping
added roles, timestamp within 60 seconds — scored exact role-set
match first, then most overlapping roles, then closest timestamp.
Two equally good matches naming different executors fall back to the
entry's own executor instead of guessing, and a match executed by
Wild itself is never used as corroboration (Wild's own grants are
allowed by id, so matching one would let an unwhitelisted grant
stand). If the entry is not in the first page at all, the audit log
is re-read once after half a second, in case it had not landed yet.
If the audit log cannot be read (missing View Audit Log, network
error), the grant is still reverted and the log says the audit log
could not be read.

A giver who left the server is still reverted and named in the log
(the audit entry names them), but is never DM'd and never counted as
an offender. A bulk update that both adds and removes roles only ever
acts on the added roles.

## FG roles — Bleed booster-role style

FG roles work like Bleed's booster roles: each member makes their own
unique, personal, cosmetic role that sits under one base role, and
customizes it themselves (name, color, icon). Set the base once with
`/fg base`.

Wild adaptations (these are Wild rules, not Bleed behavior):

- **Eligibility is being whitelisted, not boosting.** Bleed gates FG
  roles on boosting the server; Wild gates them on `/whitelist`
  instead.
- **One owned FG role per member, several held.** A member can
  own at most one FG role, but may hold several (shared ones plus
  their own). Each member has one main FG role — the crew their
  stats count toward. A first FG role becomes the main
  automatically; accepting another shared role offers a choice
  between maining the new role or keeping the current main
  (`/fg main <name>` / `,main <name>` switches it later). Points
  never move between crews — only future activity credits the new
  main.
- **No award role.** Wild used to have one shared "award" role given
  on FG creation; it was removed because it was confusing.
- **Sharing FG roles.** Only these people can share an FG role: the
  server owner, staff admins, whitelisted members, the FG role's owner, and anyone the
  owner or staff authorized to share it. `/fg share @member` offers
  the role automatically: your own FG role first, otherwise the one
  FG role you can share. If you can share more than one and own
  none, the bot says so and names them — it can't pick one for you.
  An FG owner lets someone else share their role with
  `/fg auth add` — auth is permission to share, not the role itself.
  The old `/fg assign` command was removed: sharing is the only way
  to give someone an existing FG role.
- **Share is Wild-only.** Bleed documents no share command. In Wild,
  `/fg share @member` lets someone authorized to share an FG role
  offer it to a friend — the role is auto-detected from the sharer,
  there is no role argument. The offer is Bleed-style: the message
  content pings the friend ("@member"), and an embed in the invisible
  style follows in the same message — its description is the role
  ("@role") then "Would you like to accept @owner's FG role?" (the
  owner's server display name — their nickname if they have one),
  with green **Approve** and red **Decline** buttons below. Approve adds the role; Decline adds
  nothing. A member may already hold other FG roles — a share to them
  still works, and if they already had a main FG role, accepting
  pops up a private choice: main the new role, or keep maining the
  current one. The offer lasts 5 minutes, then it expires. On slash the
  bot defers first, so the offer can never be cut off by the
  3-second interaction window. All share errors are invisible
  (ephemeral) — only the offer itself is public, because the friend
  needs to see it, and the offer pings them (the accepted/declined/
  expired message pings them too). When someone other than the
  owner shares the role and the friend accepts, the owner gets a
  one-line DM about it ("Sam shared your FG role My FG to Alex.").

FG roles are created with no permissions, are automatically protected,
and the audit-log guard applies to them like any other protected role —
even when an FG role is not listed under `/protect` (for example it was
made before auto-protect existed): any
grant by someone who is not the server owner, a staff admin,
whitelisted, the FG role's owner, or an authorized sharer is removed
instantly, including self-grants. Having Manage Roles alone never
authorizes a grant. `/protect` cannot unprotect an FG role — FG roles
are always protected. If the bot cannot remove a role (its own role sits
below it, or it lost Manage Roles), the giver is DM'd that the removal
failed instead of being told the role was removed.
Role icons only show on Boost Level 2+ servers.

## FG activity tracking

The bot tracks chat and voice activity for FG-role holders,
automatically — no setup. Scoring: 1 counted message = 1 point,
1 minute in voice = 2 points. A crew's score is the sum of its
members' points.

What counts as a message: the author is human, holds an FG role at
that moment, the message is in a guild text channel (never DMs), it
is at least 4 characters after trimming, at most one counted message
per user per 10 seconds, and it is not a bot command (does not start
with `,` or `/`). Messages sent while holding no FG role count for
nothing. A message is never counted twice, even if the handler runs
twice.

One member's activity counts toward exactly one crew, even if they
hold several FG roles: their main FG role when they hold it, else the
FG role they own if they hold it, otherwise the held FG role with the
lowest role ID. Holding no FG role credits nothing, even if they are
authorised to share roles (authorisation is sharing power, not
membership). When a main role is dropped, deleted, or cleaned up, the
main repairs itself to the next role in that order (or clears when
there is none).

What counts as voice time: the member is human, holds an FG role,
is unmuted and undeafened, is not in the AFK channel, and at least
one other human is in the same voice channel. Moving channels closes
the old session and opens a new one (never double-counted);
disconnecting closes the session.

Accuracy: open voice sessions are saved to disk (start time + a
heartbeat every 60 seconds), so a restart mid-call neither loses the
session nor double-counts it. Voice time lands within about a
minute: each heartbeat tick credits the minutes since the last credit
point, so someone sitting in VC for hours already shows those hours
on the boards — they never have to leave for it to appear.
Disconnecting, moving, or losing qualification credits only the
remainder since the last tick, never double-counted. On startup the
bot credits each open session only up to its last saved heartbeat,
then starts a fresh session if the member is still in voice.
Messages are credited the moment they are counted. The boards read
the store fresh on every invocation — there is no cache — so running
`/fg top` or `/fg me` again shows the fresh numbers. A `/fg top`
reply never auto-refreshes — run it again; the auto-posted board
(`/fg board setup`) refreshes every 30 seconds instead.

Points stay with the crew: when a holder drops or loses an FG role,
their points stay with that crew; they stop accruing for it from
that moment. A member who joins a crew starts at 0 for that crew.

Data lives in `data/fg-activity.json` by default, or wherever
`WILD_ACTIVITY_PATH` points — a separate file from the settings,
never inside it. Daily buckets per user per role (date → messages,
voice seconds, plus a per-channel map of messages and voice seconds
per channel — still recorded, though no board shows top channels
anymore), so any time window can be computed later. No season is
baked in. Tracking starts automatically with no setup, and data
counts only from when tracking starts.

Chat tracking needs the Message Content intent (declared in the bot
and enabled in the Developer Portal, Bot > Privileged Gateway
Intents — the same intent the `,` prefix commands need). If it is
off, chat counts nothing and the bot logs one clear `[wild]` warning
on startup. Voice tracking needs the Guild Voice States intent
(not privileged).

## FG leaderboards

The activity tracking above is shown Bleed-style: ONE board ranking
FG crews (roles) — never individual members — by combined score
(messages + voice). The board is an embed titled "FG Leaderboard"
(the title never changes with the timeframe), a thin divider under
the title, then ranked rows: rank badge + the FG role +
" - **29** msgs · **12.5h**" (counts comma-formatted and bold,
"1 msg" for one; voice hours compact — at most 1 decimal, ".0"
trimmed, "h" unit), and a plain-text footer saying the window:
"Reset in a day", "Reset in a week", or "Reset in a month"
(Bleed's "Reset in a day"). The footer is plain text, never a
Discord timestamp — embed footers never parse `<t:...>` markdown,
so the old "Reset <t:unix:R>" footer showed up literally as
"Reset <t:1796256000:R>". Top 10 rows. Three timeframes: daily
(today, UTC), weekly (Monday 00:00 UTC through today), monthly (the
1st through today). Empty boards say "No activity yet."

Rank badges are Unicode by default: 🥇🥈🥉 for 1st–3rd, keycap digits
4️⃣–🔟 for 4th–10th. That is a deliberate, documented exception to
Wild's no-emoji rule — the badges ARE the Bleed look. Wild cannot use
Bleed's custom rank emojis (different bot, no access to those emoji
ids — they would render as broken text). There is one
custom-rank-emote list for the one board, set with `/fg board emotes`
(see below) — the old per-type lists (messages / voice) are gone; an
old config's messages list migrates over when it is non-empty, else
its voice list.

What is NOT copied from Bleed: Streaming Hours — Wild does not track
streaming, and there is no streaming board or code path at all. Only
Messages and Voice.

On demand: `/fg top [timeframe]` (slash) or `,fg top [word]`
(prefix, one optional word, a timeframe only) — ephemeral, open to
everyone. The reply does not auto-refresh; run it again for fresh
numbers.

Auto-posted: `/fg board setup [#channel] [timeframe]` posts the board as
one public message in a channel (or the current channel when none is
given) and refreshes it every 30 seconds, editing the posted message
in place — one edit per guild per 30s, far under Discord's rate
limits. The board shows the stored window — weekly by default; an
optional timeframe on setup switches it (daily, weekly, or monthly),
and re-running setup with no timeframe keeps the stored one. Configs
from before the timeframe existed are treated as weekly: the live
board becomes the weekly board on the next refresh after redeploy,
reusing the stored message id — no re-setup needed. Re-running setup
in another channel, or with a different timeframe, moves the board
(the old message is deleted first). `/fg board off` stops the refresh and
leaves the posted message in place. If a posted message is deleted by
hand, the next refresh re-posts it and stores the new id. If the
channel is gone or the bot cannot send there, the bot logs a `[wild]`
warning and keeps the config — it never crashes and never deletes
the config. A Railway restart resumes the refresh from the stored
channel + message id. Old configs stored two board message ids — those are
ignored; the refresh re-posts a single board message.

Custom rank emotes: `/fg board emotes` (slash only, admin-gated like
setup) opens a pop-up form with one paragraph field, prefilled with
the current custom emotes, one per line. Each non-blank line must be
exactly one emoji — a custom emoji string `<:name:id>` /
`<a:name:id>` or a single Unicode emoji — at most 10 lines. A bad
line rejects the whole submit (the error names the line number) and
nothing is saved. An empty form (or all blank lines) resets the board
to the defaults; fewer than 10 lines pad the rest with defaults. The
emotes apply to both `/fg top` and the auto-posted board. A custom
emoji must come from a server Wild is in, otherwise it renders as
broken text — validation checks the format only, never the cache.
`,fg board emotes` cannot open the form (modals need an interaction,
a prefix message has none), so it replies telling you to use
`/fg board emotes` instead.

## FG voice channels

Only the most active FG crews get a custom voice channel, re-decided
weekly from the activity tracking above. Purely rank-based —
occupancy plays no role anywhere.

- `/fg vc setup [#category]` enables the weekly rotation. With no
  category, the bot creates one named "FG VCs" (or reuses the stored
  one when it still exists). Before enabling, setup deletes every
  voice channel named after an FG role (case-insensitive), occupied
  or not — anyone sitting in a deleted channel gets disconnected —
  and lists what was deleted in the reply. Channels the rotation
  itself manages are left alone. The first rotation runs immediately.
- Each week (or `/fg vc rotate`), the top 7 FG roles by last-7-days
  score get a voice channel named exactly after the role, under the
  stored category. Everyone can see the channel and who's in it, but
  only holders (and staff admins) can join: @everyone is allowed View
  Channel and explicitly denied Connect (the deny is explicit — a
  neutral Connect would still let @everyone join through the
  server-wide base permission); the FG role is allowed View Channel +
  Connect + Speak; each staff admin role is allowed View Channel +
  Connect. No user limit, default bitrate. On rotation the bot also
  fixes the overwrites on channels it already manages, so a VC made
  under the old hidden rule becomes visible on the next rotation
  instead of staying hidden (the reply says "Visibility fixed").
- A role outside the top 7 loses its voice channel on rotation,
  occupied or not. A top-7 voice channel is never deleted for being
  empty — it stays until the role drops out of the top 7.
- A renamed role gets its voice channel renamed on the next rotation
  (channels are matched by stored channel id, not by name). A voice
  channel deleted by hand is treated as missing and recreated if the
  role is still top 7. A role deleted from Discord has its voice
  channel removed on the next rotation too — its registration stays
  until `/fg cleanup` unregisters it.
- `/fg vc off` stops the weekly rotation and leaves existing voice
  channels in place.
- The rotation runs on an hourly check: a guild rotates when 7 days
  have passed since its last rotation (or it never ran — setup
  rotates immediately). The timestamp is persisted, so a restart
  never resets the schedule. If a rotation can't finish a channel
  (create, rename, or delete fails), the schedule does not advance —
  the hourly check retries instead of waiting a full week. Creates,
  deletes, and renames are logged
  to the alert channel.
- The bot never deletes a channel it did not create for this feature
  — only ids in `fgVcChannels`, plus the setup cleanup above. If the
  bot lacks Manage Channels, the rotation logs a `[wild]` warning and
  replies with a clear error instead of crashing.

## Run it

Requires Node 24+ and pnpm 10.

```sh
pnpm install
pnpm --filter @workspace/scripts run wild        # run from TypeScript
pnpm run build:wild                              # compile
pnpm run start:wild                              # run the compiled bot
pnpm --filter @workspace/scripts run typecheck   # check types
pnpm --filter @workspace/scripts run test        # run bot tests
```

Settings live in `data/wild-config.json` by default, or wherever
`WILD_CONFIG_PATH` points. A `wild-config.json.bak` backup of the
previous settings is written on every save.

## Railway deployment

Deploy as a long-running worker service from the repository root:

- Build command: `pnpm run build:wild`
- Start command: `pnpm run start:wild`
- Add `DISCORD_BOT_TOKEN` as a Railway variable.
- Add a Railway volume mounted at `/data` and set
  `WILD_CONFIG_PATH=/data/wild-config.json` so settings survive redeploys.
  Set `WILD_ACTIVITY_PATH=/data/fg-activity.json` too, so FG activity
  survives redeploys as well.
- One replica only, with restart on failure. No public domain or HTTP
  port is needed.

## Notes

- Slash commands are registered globally with a full overwrite on
  startup: the bot registers exactly `/protect`, `/whitelist`,
  `/status`, `/setup`, `/fg`, `/blacklist`, and `/help`, and removes any
  stale commands Discord still lists from older versions (`/wild`,
  `/roles`, `/watch`, `/enforcement`, `/logs`, `/commands`, `/fg staff`,
  `/fg access`, `/fg award`). The new list can take up to an hour to
  appear in Discord after a redeploy — and nothing updates until you
  redeploy the bot on Railway. The old `/logs` commands are gone,
  replaced by `/setup` and `,logchannel`. Prefix commands work as soon
  as the bot is online and Message Content Intent is enabled — no wait.
- The bot code lives in `scripts/src/`. The other workspace packages
  (`artifacts/`, `lib/`) are unrelated Replit scaffold and are not used
  by the bot.
- Permission checks always fetch the member fresh from Discord, never
  from the bot's cache — so removing a staff admin role (or a whitelisted
  role) from someone takes effect immediately, with no restart. The bot
  does not need the Server Members privileged intent for this.
- On startup the bot re-checks the last 10 minutes of role-change audit
  entries, so a grant made while it was down (e.g. during a redeploy)
  is still caught. If the role is already gone by then, nothing happens
  — no DM, no log, no offence.
- If the guard ever ignores a role you expect it to watch, check that
  the bot actually knows it: `/fg list` shows the FG roles it knows.
  An FG role made by another bot is not an FG role to Wild until you
  add it with `/fg add @role @member` — `/protect` refuses FG roles.
- If a prefix command answers "The bot couldn't complete that command",
  check the Railway logs for `[wild] prefix command failed:` — the log
  line names the real error, with its Discord error code and HTTP
  status. `,fg share` is now Bleed-style: the message content pings
  the friend, and an embed follows in the same message — the role,
  then "Would you like to accept @owner's FG role?" naming the
  owner's server display name — with green Approve and red Decline
  buttons, and on slash the bot defers first so slow fetches can't
  expire the interaction. The failures seen before the rebuild were
  a Discord 50035 rejection: the offer's allowedMentions combined
  `parse: ["users"]` with an explicit `users` list, which Discord
  rejects. The offer send is now retried once for retryable
  errors (a 4xx is never retried), and the share path names the failed
  step in its own reply instead ("Couldn't send the FG role offer...")
  and logs `[wild] fg share: ...` with the error code. Nothing on the
  live bot changes until you redeploy, so do still redeploy after a
  push to get the new build — but redeploying alone does not fix a
  share failure.

Full setup and troubleshooting: see `scripts/WILD_BOT.md`.
