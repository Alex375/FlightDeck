# Changelog

What's new in each version, **shown in the app** when it updates.

Convention: one `## vX.Y.Z` section per version (most recent on top), with short,
**user-oriented** bullets — no internal technical details. The `/release` skill
automatically adds the new version's section from the commits; `release.yml` reads
that section and uses it as the GitHub release description, which the app displays
as-is. The install instructions block (after the `<!-- gh-only -->` marker) is added
by `release.yml` and stays **only** on the GitHub page — it does not appear in the app.

## v2.26.0

- **Flight Deck follows your TOSSE tasks**: each task in progress gets its own card with its conversation, and the tasks about to start are listed below. The conversation opens with a short briefing when a task starts, and closes once the task is done, postponed or blocked. Settings → Flight Deck to turn either off, or to go back to one card per conversation. Without a TOSSE connection, nothing changes.
- **Opus 5.6 and Sonnet 5.6**: they are now the default Opus and Sonnet (Claude Code 2.1.354 or later). Opus 5.5 and Sonnet 5.5 stay available in Settings → Display → Models.
- **Artifacts show up again**: pages published with a recent Claude Code get their card, their chip and their place in the side panel.
- **Clearer waits and warnings**: a lost connection, an overloaded API or a usage limit now says what is happening and when Claude continues, and Claude Code's own warnings appear in the thread.
- **Code Mode**: remote control now works in it, and the app says so when a conversation isn't running in Code Mode after all.
- **macOS Keychain**: after this version, updates no longer ask for your Keychain password. This update may still ask once.

## v2.25.0

- **New Extensions screen**: MCP servers and connectors, skills, sub-agents and plugins now live in one place — the same screen from a conversation, a repository or Settings, with each item's details alongside.
- **Plugins and skills from the Claude app**: what you added in the Claude app or on claude.ai is now listed too, with the status of the MCP servers that plugins bring.
- **On or off at the level you want**: turn any MCP server, plugin, skill or sub-agent on or off everywhere, for one repository or for a single conversation.
- **Continue after a stop**: when you stop an agent, the stop button becomes a play button — one click sends "Continue". Can be turned off in Settings → Display → Composer.
- **Soft is the new default thread layout**: conversations in Classic move to Soft once with this update. To go back: Settings → Display → Thread → Thread layout.

## v2.24.0

- **Thread layouts**: pick how a conversation looks — Classic, Soft or Instrument. Settings → General → Display → Thread → Layout.
- **Smooth streaming** (toggle): Claude's replies now reveal at an even pace instead of jumping in chunks, and the thread follows smoothly as it grows.
- **Live activity line**: the step the agent is on (reading, editing, running a command…) is named above the composer and rolls as it changes.
- **Instrument layout**: timing bars per step, a turn trace and a waterfall show where each turn spent its time, permission waits included.
- **Sub-agent and workflow cards**: compact "dossier" cards, one square per workflow agent; failures stay visible after the run.

## v2.23.0

- **Auto-compact window setting**: choose when Claude Code summarizes a long conversation — Auto (Anthropic's size, now near 400k on most 1M models), 200k, 400k, 600k or the full 1M. Settings → Claude Code → Behavior. Applies to conversations started afterwards.
- **Accurate context ring**: the ring now measures against the size at which Claude Code really compacts, and shows where auto-compaction will kick in — no more surprise compaction at 36 %.

## v2.22.0

- **Code Mode** (experimental, opt-in): new conversations can start in Claude Code's Code Mode, where the model chains several tool calls in one step. Turn it on in Settings → Claude Code → Behavior.
- **Long MCP calls in the background** (opt-in): a slow MCP tool call can move to the background with its own bar above the composer — server, progress and a Stop button — instead of holding the turn. Settings → Claude Code → Behavior.
- **Smoother activity orbs**: the orb now morphs dot by dot from one shape to the next, a stopped agent's orb breathes gently instead of freezing, and the thinking orb is lighter.

## v2.21.0

- **New activity orbs**: the "agent is working" indicators (thread, Flight Deck cards, sidebar, background-task bars, workflow views) are now an animated orb whose shape shows what the agent is doing — thinking, writing, reading, editing, running a command, delegating — and morphs as it moves from one to the next.

## v2.20.0

- **Send now**: a message you send while the agent is working can now be pushed through right away — the running turn takes it in, or stops so it runs next. Nothing queued is lost and background work keeps going.
- MCP tool steps from well-known services (Gmail, Google Calendar, GitHub, Notion, Slack, Linear, Figma, Stripe…) now show the service's logo and name. You can turn this off in Settings → Thread.

## v2.19.0

- New models: **Fable 5.2** and **Haiku 5.5** are now the defaults of their lines (Fable 5.1 and Haiku 4.5 stay available in Settings), and **Mythos 5.2** can be turned on in the model list.
- When Claude declines a request and retries with another model, the thread now says so and the refused attempt disappears instead of staying on screen.
- New setting in Claude Code → Behavior: **Refuse tools instead of asking** — tools that would need your approval are refused automatically (off by default).
- New setting in Claude Code → Helpers: choose the default effort of sub-agents.

## v2.18.1

- Fix: on macOS 27, the app no longer crashes when the system shows its Writing Tools / Siri button over selected text.
- Fix: with Night Watch, a Mac whose lid was already closed now goes back to sleep when sleep is re-enabled, instead of staying awake all night.

## v2.18.0

- New: **weekly delta on your plan usage** — a marker shows where an even spend of the week would be by now, and **Δ** tells you how far you are from it: green below (budget to spare), red above (at this rate the week runs out before it resets). In the context popover, the panel's Plan usage and Settings → Accounts; it can be turned off in Display → Durations & timing.
- Ultra plans no longer have a 5-hour limit: only the weekly limit is shown, and Settings → Accounts now names the plan correctly ("Ultra plan").

## v2.17.0

- New: **Flight Deck on Linux** — an AppImage and a `.deb` for x86_64 (Ubuntu 22.04 or newer), both updating themselves.
- New: **start a conversation on a server from a local repository** — your exact work (unpushed commits, uncommitted and untracked changes) is moved there first.
- New: **keep a server aligned with this Mac** — same `claude` version, up-to-date daemon and your `~/.claude` setup, synced automatically or with "Sync now".
- New: **History finds the conversations that live on your servers** — list, search and reopen them.
- New: conversations running on a server can now use the Flight Deck agent tools, like the ones on this Mac.
- On Linux, the app says "computer" instead of "Mac", and the "+" in help texts shows in every font.

## v2.16.0

- New: **pick the sound of each notification**, including a Seatbelt sign that sounds like the real cabin chime.
- Fix: searching a server's repositories found nothing — it now lists them.
- Fix: the message box no longer scrolls both ways when the app is zoomed above 100 %.

## v2.15.0

- New: **a real folder browser** to pick where a conversation starts — on a server and on this Mac, with a Finder-like column view.
- New: **conversations can watch and wait for each other**, and a conversation shows who is watching or waiting for it.
- Server conversations: much sturdier stop, resume, reconnect and replay — no lost messages, no duplicate sessions, and clear reasons when something fails.
- Server pairing: host keys are checked before any connection, and a removed server stays removed.
- Fix: ⌘Z restores a deleted conversation again.
- Updates are now signed in an isolated step, with a passphrase-protected key.

## v2.14.0

- New: **a sturdier link to your servers' relay** — refusals, replays and idle links are handled cleanly, secrets are sealed and tokens rotate.
- New: when a server link drops, the conversation always says what the Mac is doing, and a flapping link leaves a single line instead of a stream of notices.
- Phone notifications: a push subscription the relay reports as gone is dropped automatically.
- Fix: an offline Mac no longer blames the server, and a failed link no longer reads as "off".
- Fix: a server's "phone access" setting shows the encrypted phones once the legacy pairing is retired.
- Fix: a server conversation no longer shows empty space where rewind/fork would be.

## v2.13.0

- New: **encrypted phone pairing** — pair, list and revoke phones from Settings → Phones; the Tarmac app talks to your Mac and servers over an end-to-end sealed channel, with a key per device.
- New: **diff viewer** — `.diff`/`.patch` files open as a rendered preview, side by side or inline, and agents can open a comparison in the editor.
- New: **Claude usage overview** in Settings — main agents vs helpers, by model and by folder, measured in output tokens or API cost.
- New: reassign a TOSSE task straight from the board row or the task panel.
- Fix: a response that runs background work folds as one round in clean output, and Flight Deck's own MCP tools show as clean step rows.
- Fix: the window no longer renders at the wrong size after moving to a display with a different scale.

## v2.12.0

- New: **Flight Deck runs on Intel Macs** — each release now ships one app for Apple Silicon and one for Intel, and each keeps itself up to date.
- On Intel Macs the wake word is not available (its on-device speech engine doesn't run there): Settings greys the switch and says why. The voice agent and push-to-talk work as usual.

## v2.11.0

- New: **a conversation on a server opens with its history** and comes back in its real state after a relaunch or wake — those still at work are re-attached automatically.
- New: **remote sessions survive link drops** — your controls and messages are held and sent once the link is back, and a message lost in a dead link is detected.
- New: **Flight Deck's server daemon can be deployed to a macOS server** (LaunchAgent), with updates handled from the app.
- Fix: a remote conversation's background output, sub-agent transcripts, workflow progress and /goal are read on its server, and features it can't offer are disabled with the reason.
- Fix: ⌘Z restores a conversation deleted with its × again.

## v2.10.0

- New: **two closed-lid Caffeinate modes** — Night Watch keeps the Mac awake for your agents even with the lid shut, Insomnia never lets it sleep (one-time admin approval, with a battery floor in Settings).
- New: **one glyph per Caffeinate mode**, also shown on the title-bar button.
- Fix: a **remote session runs the permission mode its composer shows**, and a phone approval runs exactly the tool call it displayed.
- Fix: **safer server pairing** — a new server's host key is confirmed before any password is sent, and phone access tokens are revoked reliably.
- Fix: a remote conversation's side editor, terminal and Git view no longer open a local folder that happens to share the server's path.

## v2.9.0

- New: **find anywhere** — ⌘F searches inside the panel you're in, ⌘⇧F opens a global search.
- New: **start a TOSSE task on a paired server** — Start's drop-down lets you pick this Mac or a server.
- New: **connect an existing server**, with a diagnosis that understands macOS servers.
- New: **MCP servers can ask you questions** (forms or links) instead of being refused.
- New: a **sub-agent's report** shows as a discreet line that opens its transcript; background commands show their time limit and why they stopped.
- Fix: **stopping a turn** no longer shows an "Error during execution" box; Esc dismisses the prompt suggestion.

## v2.8.0

- New: **prompt suggestions** in the composer — Claude proposes your likely next message as ghost text, press Tab to accept it.
- New: **Ultracode is its own toggle**, independent of the effort level.
- New: **context compaction is shown in the thread**, so you can see when the conversation was summarized.
- New: **Sonnet 5.5** in the model picker (Sonnet 5 stays available).
- Fix: **Stop no longer kills background agents and workflows**; foreground tasks are no longer counted as background work, and live workflows name and count all their agents.
- Fix: a **remote repository's Extensions panel** shows its server's own skills, sub-agents, plugins and MCP servers instead of this Mac's; the model picker no longer lags one click behind.

## v2.7.0

- New: a **customizable conversation side panel** — choose its widgets (git status, stats with the total tokens of every agent, linked conversations, plan usage, the machine it runs on…), reorder and fold them, or start from a preset. It can be resized, and can fit its content.
- New: an opt-in **telemetry deck** in the side panel — live gauges, clocks and the token mix of the running agent.
- New: a cleaner **title bar** — underlined view tabs and one tray for voice, sound and Caffeinate.
- New: an adjustable **conversation width**, and Display settings sorted into clearer cards.
- Fix: the **turn duration** now times the whole run, background tasks included, instead of resetting.
- Fix: **artifact icons** show again and older versions are reachable; **less battery drain** at rest (idle wake-ups, remote servers, wake word).

## v2.6.0

- New: **per-tool permissions for MCP tools** — Allow / Ask / Block each tool, and choose where it applies (this conversation, the repository, or everywhere). Extensions now live under Settings → Claude Code.
- New: the **newest model of each family is offered by default** (Opus 5.5, and the newest Codex model of each line); a default the installed CLI can't run is never picked.
- New: the sidebar **shows which machine a repository lives on**, and says clearly when a server can't be reached, and why.
- New: a repository on a server is **matched to its TOSSE repository** just like a local one.
- New: **TOSSE CRM calls show up as readable actions** in the conversation instead of anonymous MCP steps.
- Fix: a conversation no longer **replays its history over the turns running live**.

## v2.5.0

- New: **run your agents on a remote server** — a Settings wizard sets up a Linux machine end to end (install, service, Claude sign-in), and conversations keep running there even when the Mac is closed. Your phone can be paired to each server.
- New: an **IDE view** — folders opened as workspaces, with a dock holding your terminals and conversations, and closable tabs; an agent can open a file there without moving what you were looking at.
- New: **artifacts designed by Claude (typed artifacts) display inside the app**, no longer only as a link.
- New: **drag files from the Finder** straight onto a conversation or a Flight Deck card to attach them.
- New: a **side panel on the right of a conversation** (⌘I) gathers its state in one place — its TOSSE task with status, assignee and tickable subtasks, its goal, its todo list and its artifacts, plus the stream and worktree controls. The header keeps actions only.
- Changed: a conversation's **state is now the colour of its row** in the sidebar, with a live counter of how long the turn has run, and its status moved from a full-width bar into the composer itself.
- Fix: a **background task that fails** shows up as a discreet inline notice instead of a full error bubble.

## v2.4.0

- New: an agent can **link its conversation to a TOSSE task** itself (e.g. after a `/pickup` run by hand), so the task chip and status tracking follow; a link can also be removed from the task panel.
- New (Tarmac, the phone remote): the phone now sees **background tasks while the agent is still working**, not only once it goes idle — and no longer counts the agent's own foreground sub-agents as background work.
- New (Tarmac): each background task shows **what the desktop bars show** — a sub-agent's type and model, a workflow's current step, a command without a name as its `$ command`.
- Fix (Tarmac): a long answer ending on a question now pings the phone under **Questions** instead of "Ready for review".

## v2.3.1

- Fix: **artifacts published by Claude open again** — inline artifact cards no longer show "Unavailable", and artifact links in Claude's replies are back to clickable cards (Claude Code 2.1.272 changed the artifact link format).
- Fix: with Caffeinate in **Light** mode, the Mac no longer falls asleep in the short gap between a background task finishing and Claude picking the work back up — it now waits 60 s before letting the Mac sleep.
- Change: **Settings have fewer tabs** — **General** (Accounts · System), a new **Display** tab (appearance, thread, durations, composer, models, ordering) and **Claude Code** (instructions, behavior, helpers). Nothing changes in what the settings do; use the settings search to find one that moved.

## v2.3.0

- New: **messages between conversations are readable** — the receiving conversation shows which conversation sent a message, and the sender shows a compact "Message to …" line with its delivery status.
- New: click a conversation's name on either side to **jump straight to the other side** of the exchange.
- New: a conversation started by another one shows who created it, and its first message is attributed the same way.
- New: **in-app toasts** when a conversation messages or creates another — each can be turned off in Settings → Notifications.

## v2.2.0

- New: **multiple Claude accounts** — add several accounts, pick one per conversation or let the app switch automatically; each account is named by its own address.
- New: **redesigned Settings** — regrouped panel with sub-tabs and search, Accounts shown as tiles, and a new Claude Code tab (sub-agent routing, spend dashboard, instructions).
- New: **terser Ground Control** — radio-style voice agent with an editable brief, a voice picker, and questions from agents read aloud and answerable by voice.
- Improved: the wake word is much more reliable — fewer false triggers, and it only wakes on confirmed speech.
- Changed: Ground Control no longer lets background noise cut it off — interrupting it is off by default, and it now detects the end of your turn by meaning rather than loudness.
- Fixed: the open conversation stays visible in the sidebar, TOSSE panel buttons no longer wrap, and wide cards in clean output no longer make the thread scroll sideways.

## v2.1.0

- New: **one-click status ladder** in the TOSSE task detail panel — move a task forward without leaving the app.
- New: **GPT-6 Astra** available in the Codex model picker.
- Fixed: the context ring in the composer stays clickable before the window size is known.
- Fixed: Codex conversations reload correctly with the newest app-server (0.153.4).

## v2.0.0

- New: **built-in voice agent** — talk to your agents in push-to-talk (Right ⌘), have the app read out your fleet's status, and browse folders or end the call by voice.
- New: **"Ground Control" wake word** — wake the voice agent hands-free, with fully on-device detection (openWakeWord + VAD) that listens continuously.
- New: **remote access from your phone** — pair the app from Settings and drive your conversations remotely (outbound relay, execution controls, answering pending requests).
- New: **run a conversation on a remote server over SSH** — start it from the usual "+ new conversation" flow, pair your servers, browse their folders, and keep the session alive through network cuts (daemon-attach).
- New: **pick Claude's output style** directly in the app.
- New: **live workflow view** aligned with the finished view (3-column layout).
- Improved: you can now **cancel a pending message** even in clean-output mode; refreshed model labels (Fable 5.1).

## v1.10.0

- New: agents can now pilot the app itself. Each conversation gets a `flightdeck` MCP server — ask your agent to open the file it just wrote at the right line, switch views or panels, create conversations in other repos, message and read the other agents, or notify you. Toggle in Settings → Control (on by default; nothing destructive is ever exposed, and the usual permission prompts apply).
- New: Voice bridge — an opt-in local MCP server (Settings → Control) that lets an external assistant follow your fleet: list conversations, read the latest exchanges, send prompts, and get woken up the moment a turn finishes or an agent needs input.
- New: the model catalogue is now configurable, with Opus 4.8 available and set as the default model for new conversations.

## v1.9.0

- Improved: the conversation minimap now tells a pointer passing by from one that came to read — it stays calm when your pointer lands on it, and previews follow instantly once you start scanning.
- Fixed: starting or discussing a TOSSE task now equips the conversation with the TOSSE plugin in both cases, so the task actually moves in the CRM.

## v1.8.0

- Improved: side panels (editor, terminal, Git) now slide open and closed instead of snapping into place.
- Improved: in clean output mode, work folds and unfolds smoothly as the turn goes on, instead of jumping between states. Both animations can be turned off in Settings → General.
- Improved: the TOSSE view colors tasks by their CRM status and gained a "Waiting" section, so what is blocked stands out at a glance.
- Fixed: a tool section no longer closes on its own while the agent works — expanded steps stay expanded for the whole turn.
- Fixed: the TOSSE view now says when it could not load your waiting or backlog tasks, instead of showing the sections as empty.

## v1.7.0

- New: the TOSSE Tasks view is now live — tasks, statuses and projects update by themselves as the CRM changes, without a refresh.
- New: projects fold and unfold like clients do, and the app remembers what you left open.
- Fixed: the deletion warning now only appears for a TOSSE task that is genuinely running, and its pop-up is lighter.

## v1.6.0

- New: zoom the whole interface — a Settings slider plus ⌘+ / ⌘− / ⌘0, working on French AZERTY keyboards too.
- New: a minimap of your own messages down the side of a conversation — hover to preview, click to jump. It follows you into the History panel and the Flight Deck modal.
- New: customize the composer bar — choose which controls it shows and in which order, so it carries what you actually use.
- Improved: the Flight Deck reply modal now zooms out of its card and back into it, so you never lose track of which conversation you opened.
- Improved: Stop is unambiguous again — it interrupts the turn, and a queued message can be deleted straight from its own bubble instead of being silently swept along.
- Improved: in the TOSSE view, "Start" no longer throws you out of the task list, tasks in Review gained a one-click "Done", and running workflows now show their live progress.
- Changed: client logos fetched from the web are now ON by default. Clients with no logo in the CRM are marked with their website's favicon, which means asking Google for that domain — switch it off in Settings → TOSSE to stay fully local.
- Fixed: no more "done" chime when the conversation picks straight back up on its own.

## v1.5.0

- New: connect the app to your TOSSE CRM — sign in from Settings → TOSSE, and link each local folder to its TOSSE repository.
- New: a "TOSSE Tasks" view listing your projects by client and their tasks, readable and editable from the app — with a Backlog section folded by default and an "Open in TOSSE" shortcut.
- New: start working on a task straight from the TOSSE view — it opens a conversation on the right repository.
- New: a setting to unlock the "Bypass permissions" mode, for when you deliberately want the agent to run without asking.
- New: an off-by-default setting to fetch client logos from the web. Clients without a logo in the CRM show their initials; switch it on and Flight Deck asks Google for their website's favicon instead — which means telling Google their domain, so it is your call to make.
- Improved: sub-agent text now streams live. Drilling into a running sub-agent shows its prose and reasoning as it happens, instead of only its tool calls; a reconnection indicator tells you when the link is being re-established.
- Fixed: a permission request withdrawn by the CLI no longer leaves a dead card that swallows your next click.

## v1.4.0

- New: Opus 5 and Sonnet 5 in the model menu, and Sonnet 5 now offers the "Extra" reasoning effort — and with it Ultra code — which the previous Sonnet didn't accept.
- New: keep the Claude Code CLI up to date from inside the app. A banner tells you when a newer `claude` binary is published, and Settings → Updates gained a "Claude Code CLI" card: installed version, one-click update, and a switch for the CLI's own background auto-updater. The tab now shows both updaters side by side — Flight Deck, and the CLI it drives.
- New: when you set a goal with `/goal`, it now shows up in the thread as its own card instead of being sent silently — so you can see the goal you just set.
- Improved: when the agent asks you a multiple-choice question, the question and the answer you picked now appear as their own card in the thread — the exchange stays readable instead of being folded away with the intermediate work.

## v1.3.0

- New: arrange your conversations and repositories by hand — drag them anywhere (the whole row or card, no handle) in the sidebar or on the Flight Deck. A new "Reordering" settings tab lets you freeze the automatic order per view; new items still land on top and your order is kept across restarts.
- Fixed: file paths stay clickable everywhere — the "clickable file paths" setting now only controls the filename on Read/Write/Edit rows, not paths in text, file links or snippet headers.
- Fixed: any open tab — text, image or PDF — now stays in sync when an agent rewrites the file on disk.
- Fixed: content the CLI injects into a conversation no longer appears as a message you sent.

## v1.2.0

- New: the active goal (`/goal`) is now displayed — on Flight Deck cards and at the top of the conversation — so you always see what an agent is working toward.
- New: artifacts published by Claude are collected per conversation — an "Artifacts" chip in the composer lists them, and each one shows up inline in the thread.
- New: usage limits that apply to a single model (such as Fable's weekly allowance) now appear in the usage popover, next to the 5-hour and weekly limits.

## v1.1.2

- Fixed: Claude usage now shows both the 5-hour and weekly limits whenever they exist, instead of only one at a time.

## v1.1.1

- Fixed: file links Codex writes in a conversation are now reliably clickable — a click opens the file at the right line, independent of the "clickable file paths" setting.

## v1.1.0

- New anti-sleep control: keep your Mac awake while agents work, with Light and Hard modes, from a toolbar button.
- The "Thinking…" indicator now uses playful, escalating words the longer an agent thinks.
- Open files now refresh correctly when you come back to a conversation.
- Markdown file links from Codex are now clickable.
- The disabled 5-hour window no longer shows up in Claude usage.

## v1.0.0

Flight Deck reaches 1.0 — the headline is Codex.

- Codex (OpenAI) is now supported. When you create a conversation you pick the model between Claude and Codex; the conversation stays on that backend, with its background tasks, sub-agents, and History panel entries all handled just like Claude.
- The whole app is now in English.
- New on Flight Deck cards: delete a conversation straight from its card, stream controls (clean output, start/restart/stop) in the reply modal, and an importance rail that surfaces the cards needing a look.
- AI provider account management: sign in to your OpenAI and Claude accounts from the app and see each one's connection status at a glance.

## v0.28.0

- New PDF viewer built into the editor: zoom, fit-to-width, open in read-only mode.
- Web and markdown links are now clickable in the Flight Deck preview.
- In the conversation, a screenshot read by the agent shows as an image preview instead of its base64 code.
- New "clickable file paths" setting (on by default).
- The background-tasks setting has moved to the General tab of Settings.

## v0.27.0

- Turn duration shown in the conversation, with a live counter while the agent works and a per-item breakdown (model, thinking, tools).
- Interactive Flight Deck cards: task list, context, effort, and to-do stacks viewable directly.
- Plugins and slash-commands of active conversations reload automatically when you enable/disable them.
- An agent that finishes while a background task is running now turns green ("background task running") instead of a misleading "to review" state.
- Fix: sub-agents' internal prompts no longer show up as your own messages in the thread.

## v0.26.0

- More reliable sound notifications: the agent-finished chime fires again even after watching a video or changing the Mac's audio output.
- A new installer renames the bundle to **Flight Deck.app** on first launch.

## v0.25.0

- The app is now called **Flight Deck** and sports a new logo.
- New on-hover message controls: rewind the conversation from a message, or branch off into a new one (fork).
- A floating pin shows your last sent message at the top of the thread.
- Messages keep their line breaks, and the last-message preview ignores internal notifications.
- Fix: a stale usage token no longer hides the balance from the Keychain.

## v0.24.0

- Flight Deck: clickable cards with pop-ups (conversation, last message, to-do) and an enriched overview of the agent fleet.
- Alert when an agent has finished, even if it was running in the background; internal task notifications no longer clutter the thread.
- Composer "+" button: attach files and images to a message.
- Redesigned Settings page, with a keyboard-shortcuts summary (and new shortcuts).
- Confirmation before deleting a **running** conversation (inactive conversations still delete in one click, undoable with ⌘Z).
- Reworked update page: readable version highlights, and a clear warning before restart — including the number of running conversations that will be interrupted.
