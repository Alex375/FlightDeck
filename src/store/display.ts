// User preferences for how the conversation transcript is displayed. Pure UI prefs,
// persisted to localStorage (same lightweight pattern as notifications.ts) rather
// than the Rust core — they are not domain data, so they don't belong in the SQLite
// metadata store.
import { create } from "zustand";
import { useConversationsStore } from "./conversationsStore";
import { DEFAULT_ZOOM, sanitizeZoom } from "../ui/zoom";
import { DEFAULT_READING_WIDTH, sanitizeReadingWidth } from "../ui/readingWidth";

const STORAGE_KEY = "tosse:display";
/** Revision of the stored prefs blob, written into it as `v` (a blob without one is revision 1).
 *  Bump it to run a one-shot step of {@link migratePrefs} on every existing install at its next
 *  launch — the way to change what users HAVE, where changing {@link DEFAULTS} only reaches the
 *  prefs a blob does not mention yet.
 *  ⚠️ Declared above `load()`, which runs while the module initialises: a constant declared below
 *  it would not exist yet, and load()'s catch would silently drop every stored pref. */
const PREFS_REVISION = 2;

/** How Markdown is rendered everywhere it appears (conversation thread, sub-agent
 *  transcripts, and the `.md` file preview — all go through {@link StreamMarkdown}).
 *  - `classic`: the historical GitHub-flavoured look (boxed, full-grid tables).
 *  - `warm`   : soft/on-brand — coral accents, card code blocks, salient filenames.
 *  - `minimal`: neutral/typographic — airy, hairline chrome, uppercase section heads.
 *  A single GLOBAL setting (not per-conversation): one look across the whole app. */
export type MarkdownMode = "classic" | "warm" | "minimal";

/** How the conversation thread is laid out around the Markdown (which keeps its own mode).
 *  - `classic`   : the historical look — avatars on every message, full-width bubbles.
 *  - `soft`      : chat-like — your messages as right-aligned bubbles (mid-turn ones too),
 *                  no avatars, the Claude mark signing each answer next to its duration.
 *  - `instrument`: a time rail — every element a measure of the turn: step bars on their
 *                  group's time axis, the folded work as a step count, the turn's trace.
 *  A single GLOBAL setting. See `ui/conductor-layouts.css`. */
export type ThreadLayout = "classic" | "soft" | "instrument";

/** What the message minimap shows when a bar is hovered.
 *  - `summary`: one line — the summary saved for that message when it was sent, or a
 *    truncation for the messages that were never summarized (short ones and slash
 *    commands, where the truncation already IS the message).
 *  - `full`   : the message as sent, in a scrollable preview.
 *  See {@link MessageMinimap}. */
export type MinimapHoverMode = "summary" | "full";

/** How the folder browser lays a folder out: `columns`, each opened folder in a column to
 *  the right of its parent, as the Finder's column view does; `list`, the folder you are in
 *  as one list. Switched from the browser's own toolbar. */
export type FolderBrowserView = "columns" | "list";

export interface DisplayPrefs {
  /** The GLOBAL DEFAULT for "clean output" — folding an assistant response's intermediate
   *  work (tool runs, thinking, in-between narration, sub-agents) into ONE collapsible
   *  "Claude's work — N steps" block, so only the response's CONCLUDING message stays
   *  in clear. Per response, not per app: each response keeps its own block + concluding
   *  message. When a response spans several turns, only its LAST message stays in clear.
   *  See ConductorThread/CleanBlocks.
   *
   *  This is the DEFAULT applied to any conversation that has not set its OWN preference:
   *  clean output is a per-conversation setting (persisted in SQLite as `Conversation.cleanOutput`,
   *  a tristate where null = "inherit this default"). The Settings → General toggle writes THIS
   *  default; the composer chip writes the current conversation's explicit override. The
   *  effective value for a conversation is resolved by {@link useEffectiveCleanOutput}. */
  cleanOutput: boolean;

  /** The Markdown rendering look, applied globally to every surface that renders
   *  Markdown. See {@link MarkdownMode}. Set from Settings → Conversation. */
  markdownMode: MarkdownMode;

  /** The conversation thread's layout. See {@link ThreadLayout}. Set from Settings →
   *  Display → Thread. */
  threadLayout: ThreadLayout;

  /** Smooth the live thread: reveal streamed text at a steady pace (a short lag rather than
   *  bursts), glide to the bottom instead of jumping, fade in what arrives. Off → every update
   *  shows the moment it lands, as before. Set from Settings → Display → Thread. */
  smoothStreaming: boolean;

  /** How much the WHOLE interface is scaled — conversation, Flight Deck, editor, terminal,
   *  popovers, everything — as a factor on the {@link ZOOM_STEPS} ladder (1 = 100 %, the
   *  default). Set from Settings → General → Display, or from anywhere with ⌘+ / ⌘− / ⌘0.
   *
   *  Applied by the OS webview rather than by CSS (see `ui/zoom.ts` for why), so this value
   *  is pushed to the Rust side by {@link ZoomHost} — nothing reads it to render with. It is
   *  {@link sanitizeZoom}d on load AND on write: a corrupted entry that reached the webview
   *  could leave the window unreadable with no way back through the UI. */
  uiZoom: number;

  /** The widest the conversation's reading column may get, px — the thread's text and the
   *  composer, which share it. 840 by default — the column's historical width, so nothing
   *  changes until someone narrows it; stepped by 40 between 560 and 1080 and
   *  {@link sanitizeReadingWidth}d on load and on write. A CAP: a pane narrower than it keeps
   *  its usual 26px either side. Read by {@link ConversationPane}. */
  conversationWidth: number;

  /** Show the "Fleet readout" banner (the adaptive "N Running · N Review · …" stage
   *  counts across the whole fleet) at the TOP of the FlightDeck. On by default. Set
   *  from Settings → General. Independent of {@link fleetBannerConversation}. */
  fleetBannerFlightDeck: boolean;

  /** Show the compact "Fleet readout" box at the BOTTOM of the conversation sidebar.
   *  On by default. Set from Settings → General. Independent of
   *  {@link fleetBannerFlightDeck}. */
  fleetBannerConversation: boolean;

  /** Show the CLI-injected `<task-notification>` messages (a background task/agent
   *  finished) in the conversation thread. OFF by default — they're machine-injected
   *  noise that clutters the transcript, especially on reload / history import. The
   *  clean render (SpecialMessageCard) is kept, just gated: flip this on to see them
   *  again. Read by {@link SpecialMessageCard}. */
  showTaskNotifications: boolean;

  /** Show, on each background command of the pinned BashBar, the time left before Claude
   *  Code stops it at its background time limit (CLI 2.1.285+: 30 min unless Claude asked
   *  for longer, 2 h at most). OFF by default. The thread line saying WHY a command was
   *  stopped is not gated by this (zero silent error). Read by `BashBar`. */
  showBashTimeLeft: boolean;

  /** Pop an in-app toast when one conversation messages another through the flightdeck
   *  `send_message` tool ("A → B", each name jumping to its side of the exchange). ON by
   *  default. Set from Settings → Notifications → Channels. Read by `pushAgentMessageToast`. */
  agentMessageToasts: boolean;

  /** Pop an in-app toast when one conversation creates another through the flightdeck
   *  `create_conversation` tool ("A created B", both names clickable). ON by default. Set
   *  from Settings → Notifications → Channels. Read by `pushConversationCreatedToast`. */
  agentCreationToasts: boolean;

  /** Show the floating "last message you sent" pin at the TOP of the conversation view
   *  — the same preview shown on the Flight Deck (the message verbatim when short, else
   *  its ≤6-word Haiku summary). Clicking it scrolls the thread to that message. On by
   *  default. Read by {@link LastMessagePin}. */
  showLastMessagePreview: boolean;

  /** Prompt suggestions: after each turn Claude predicts your next message, shown greyed
   *  out in the empty composer — Tab takes it. ON by default, like the terminal. Read at
   *  SPAWN (the opt-in rides the process's `initialize`), so turning it on reaches a running
   *  conversation only once it restarts; turning it off hides them at once. Claude only.
   *  Set from Settings → Display → Composer. */
  promptSuggestions: boolean;

  /** After you stop a turn, the composer's stop button becomes a small play button that sends
   *  "Continue" (empty box only — typing brings the send button back). ON by default.
   *  Set from Settings → Display → Composer. */
  continueAfterStop: boolean;

  /** Above the composer of a new, still empty conversation on this Mac: offer to run it on a
   *  paired server instead (the server launch moves the repository's exact state there). ON
   *  by default; off hides the offer everywhere. Claude only. Set from Settings → Conversation
   *  → Composer. Read by {@link RunOnServerInvite}. */
  serverLaunchInvite: boolean;

  /** Gather the conversation's STATE (its TOSSE task, goal, todo list, artifacts, stream and
   *  worktree) into a side panel at the far right, leaving the header with actions only. ON
   *  by default. Off → the previous layout: those chips back in the header and the composer,
   *  the todo list pinned above the composer. Read by {@link ConversationSidePanel} and every
   *  surface it replaces. */
  conversationSidePanel: boolean;

  // (The telemetry deck's switch is no longer here: it became one of the side panel's widgets —
  // store/sidePanelWidgetsStore.ts, which carries an old `conversationTelemetry: true` over once.)

  /** Shape the conversation side panel to what it holds: a sheet at the top right, only as
   *  tall as its sections, that grows (animated) when a TOSSE task, a goal, todos or an
   *  artifact arrive and shrinks when they go — scrolling inside once it reaches the bottom of
   *  the window. OFF by default (the full-height column); opt-in. Read by
   *  {@link ConversationSidePanel} (see useFitHeight). */
  sidePanelFitContent: boolean;

  /** Show the message minimap: a column of small bars floating over the RIGHT edge of the
   *  conversation, one per message you sent — hover previews it, click scrolls to it. ON by
   *  default. Read by {@link MessageMinimap}. */
  messageMinimap: boolean;

  /** What a minimap bar shows on hover — a one-line summary or the whole message.
   *  See {@link MinimapHoverMode}. Only has an effect while {@link messageMinimap} is on. */
  minimapHoverMode: MinimapHoverMode;

  /** Choose a folder on THIS Mac with Flight Deck's own folder browser — the one a server's
   *  folders are chosen with — instead of the system's folder picker: a new conversation,
   *  a folder opened in the IDE, a folder added to search, a TOSSE project's folder. ON by
   *  default. Off → the system picker, as before. Read by `chooseFolder`. */
  folderBrowser: boolean;

  /** The folder browser's layout — see {@link FolderBrowserView}. Columns by default; a
   *  stored value that is neither reads as columns (see `FolderBrowserDialog`). */
  folderBrowserView: FolderBrowserView;

  /** Show a RUNNING workflow's live readout on its Flight Deck card — the current phase, how
   *  many of its agents are in the air, and how far along the run is, read from the run's
   *  on-disk journal. ON by default. Off → the card falls back to what it showed before: the
   *  generic "⚙ N background tasks" chip, which counts tasks, not a workflow's inner agents.
   *  Only ever visible while a workflow runs. Read by {@link WorkflowPeek}. */
  workflowLiveCard: boolean;

  /** In the workflow detail modal's LIVE view, break each phase open into the individual
   *  agents running under it — their script labels, a running/done/failed dot, and a one-line
   *  "doing X now" read from each agent's transcript — the closest we get to Claude Code's own
   *  `/workflows` per-agent readout. ON by default. Off → the live view falls back to the
   *  compact counts (launched/running/done/failed), the in-flight agents (by label, or by short
   *  id on an older journal) and the step list. Only affects a RUNNING workflow (the finished run
   *  has the exact manifest view). Labels and phases come from the run's journal — exact on
   *  recent claude versions; for an older journal (ids only) they are matched by spawn order and
   *  the view says it is approximate. Read by {@link WorkflowDetail}. */
  workflowAgentDetail: boolean;

  /** Animate the Flight Deck's reply modal open and closed: the panel GROWS out of the card
   *  that was clicked and SHRINKS back into it, the way Finder's Quick Look previews a file —
   *  so the modal reads as that card enlarged rather than as a dialog from nowhere. ON by
   *  default; ~0.2 s to open, ~0.15 s to close. Off → it appears and disappears instantly, as
   *  it did before. The OS "reduce motion" setting overrides this whichever way it is set.
   *  Read by {@link FlightDeckReplyModal}. */
  flightdeckModalZoom: boolean;

  /** Animate a side panel opening and closing: the panel pushes its way in from the edge and
   *  the region beside it gives way over the same fraction of a second, instead of the layout
   *  jumping in one frame. Covers the conversation's right-hand region (editor / terminal /
   *  artifact viewer / a TOSSE task), the terminal's own split inside it, and the TOSSE view's
   *  task panel. ON by default (~0.19 s in, ~0.14 s out). Off → panels appear and disappear
   *  instantly, as they did before. The OS "reduce motion" setting overrides this whichever way
   *  it is set. Read by {@link panelSlideAllowed}. */
  panelAnimations: boolean;

  /** Animate the conversation thread itself: a tool section or work block opens and closes as a
   *  movement rather than a cut, and — under clean output — a finished item slides up into the
   *  work block instead of being swapped between the two render sites in one frame. ON by
   *  default (~0.11 s for a disclosure, ~0.18 s for the travel). Off → the thread jumps between
   *  states exactly as it did before, which is also the cheapest it can be. The OS "reduce
   *  motion" setting overrides this whichever way it is set.
   *
   *  Deliberately SEPARATE from {@link panelAnimations}: this one plays on every single turn,
   *  right where the text being read is, so the person who wants the thread still is not
   *  necessarily the person who wants panels to stop sliding. */
  conversationAnimations: boolean;

  /** Animate the title bar: the current view's underline SLIDES to the tab you pick instead
   *  of jumping there, a panel button's "open" dot grows in and out, and the system switches
   *  give under the click. ON by default (~0.18 s for the slide, ~0.14 s for the rest). Off →
   *  the bar changes state in one frame. The OS "reduce motion" setting overrides this
   *  whichever way it is set (CSS media query). Read by App → {@link Win}'s `motion` flag. */
  titleBarAnimations: boolean;

  /** Show the hover controls on conversation messages — "resume from here" (rewind
   *  the conversation in place) and "fork" (branch a new conversation at this message),
   *  offered on both the user's and Claude's messages. ON by default. Off → messages have no
   *  hover controls. Read by {@link MessageActions} (via the conversation thread). */
  messageControls: boolean;

  /** Make the filename on a tool STEP ROW (the "Edit foo.ts" row that also expands the card)
   *  clickable. ON by default. Off → that row is a plain expander and its filename is plain
   *  text. DELIBERATELY NARROW: it gates that one dual-purpose surface and NOTHING else —
   *  paths in prose, Markdown file links and the filename in the expanded diff/snippet header
   *  stay clickable everywhere (conversation, Flight Deck…) whatever this pref says. Read by
   *  {@link FileMentionProvider} (surfaced as its `stepRowInert`). */
  clickableFileMentions: boolean;

  /** Render the TOSSE (CRM) MCP calls as CRM actions instead of anonymous MCP steps: a write
   *  (task filed, status moved, context updated) becomes its own card carrying the CRM's rose,
   *  the exact tool, the status it moved from → to and the assignee mark, and a lookup keeps
   *  its step row but reads "Read tasks · 12 tasks" with the rose instead of "claude ai TOSSE :
   *  get_tasks" with a plug. ON by default. Off → every TOSSE call renders exactly as it did
   *  before the feature, grouped in its run.
   *
   *  ⚠️ Only ever MATTERS while signed in to TOSSE: the effective value ANDs this with the CRM
   *  session ({@link useTosseToolCards}), because the toggle lives in Settings → TOSSE, a tab
   *  that does not exist while signed out — leaving the rendering on there would hand someone
   *  cards with no switch to turn them off. Signed out, TOSSE calls render as plain MCP steps.
   *  Read by the conversation thread and the off-thread transcript. */
  tosseToolCards: boolean;

  /** Give an MCP call to a well-known service (Gmail, Google Calendar, Qonto, Playwright…,
   *  registry in src/agent/mcpServices.ts) that service's logo instead of the anonymous plug,
   *  and its product name instead of the transport's spelling — "Gmail : search_threads",
   *  "Gmail · 3 tools" rather than "claude ai Gmail : …". ON by default. Off → those calls
   *  render exactly as before. The marks are bundled SVG: nothing is fetched. Read by the
   *  step rows and run headers of the conversation thread and the off-thread transcript. */
  mcpServiceLogos: boolean;

  /** Show an artifact's claude.ai-HOSTED page inside Flight Deck (the side region's native
   *  webview) rather than in the browser. ON by default. It is the only way to see a TYPED
   *  artifact (Claude Design…) in-app — its page exists only on claude.ai — and the fallback for
   *  any artifact without a local file. Off → those open in the browser, as they did before;
   *  page artifacts with their local file still preview in-app either way. Read by
   *  {@link openArtifactView} and the {@link ArtifactViewer}'s missing-file fallback. */
  artifactsInApp: boolean;

  /** Put the conversation side panel away while an artifact preview is open, and bring it back
   *  when the preview closes. ON by default: the panel and the preview are both "what this
   *  conversation produced", and side by side they leave the thread a sliver. It only ever
   *  HIDES a panel that was on screen — an artifact never opens one that was closed, so closing
   *  the preview can't reveal something nobody asked for. Off → both stay up, the panel floating
   *  over the right edge when the row runs out of room. Read by {@link openArtifactView}. */
  artifactHidesSidePanel: boolean;

  /** Show the TOSSE mark on a repository's sidebar header — solid when the folder is
   *  associated with a CRM repository, hollow-on-hover when it is not (an invitation to
   *  associate it by hand). Clicking it opens that repository's TOSSE card. ON by default.
   *  Off → the header looks exactly as it did before the feature, and the association is
   *  not even computed (no repository list fetched, no git remote read). Nothing shows in
   *  either case when TOSSE is not connected. Read by {@link TosseRepoBadge}. */
  tosseRepoBadge: boolean;

  /** Warn before deleting a conversation that is linked to a TOSSE task in « En cours »
   *  or « Review ». ON by default — the delete is otherwise friction-free (one click,
   *  ⌘Z to undo), and dropping the conversation someone's live task is being worked in
   *  deserves a question. Off → linked conversations delete like any other (a RUNNING
   *  conversation still asks: that guard is about killing a live session, not about
   *  TOSSE). Read by {@link deleteReason}; the status compared is the one stored ON the
   *  conversation, so the warning still works offline. */
  tosseTaskDeleteWarning: boolean;

  /** Show the TOSSE tasks view — the third top-level view (⌘3), listing the CRM's projects
   *  by client. ON by default. Off → the tab disappears and the view is never mounted, so
   *  the briefing is not fetched either. Note this preference only ever MATTERS while
   *  signed in to TOSSE: signed out, the tab is absent regardless (an empty shell would be
   *  worse than no tab, per the feature's spec). Read by {@link App}. */
  tosseTasksView: boolean;

  /** Offer the IDE view — the top-level view (⌘4) that opens a folder as a workspace, and
   *  every "Open in IDE" entry point leading to it (sidebar, title bar, composer action,
   *  ⌘⇧I). ON by default. Off → the tab and those entry points disappear and the view is
   *  never mounted; open workspaces are kept for when it comes back. Read by {@link App}. */
  ideView: boolean;

  /** Fade the HIDDEN entries of the file explorer — every name starting with a dot
   *  (`.git`, `.claude`, `.DS_Store`, `.editorconfig`…): paler text, a desaturated icon.
   *  They stay listed and fully usable; they just stop competing with the files you came
   *  for. ON by default. Applies to every file tree (IDE view and the conversation's side
   *  editor). Read by `FileTree`. */
  explorerDimHidden: boolean;

  /** Keep the window on the TASKS view after pressing « Start » on a task — the conversation
   *  opens and its first message goes out, but the app does not follow it. ON by default:
   *  starting is a HAND-OFF (the agent picks the task up on its own), so being thrown into a
   *  thread that has nothing to show yet only costs the place in the list one was reading.
   *  Off → the window switches to the new conversation, as it did before.
   *
   *  Deliberately « Start » only. « Discuss » always hands over whatever this says: that
   *  button exists to ASK something, and the answer is the point of pressing it.
   *
   *  Nothing is lost either way — the task row gains its « Open » button as soon as the
   *  conversation is linked. Read via {@link launchFocusesConversation}. */
  tosseStartStaysOnTasks: boolean;

  /** Fetch a client's mark from Google's favicon service when the CRM holds no uploaded
   *  logo for it.
   *
   *  ⚠️ **ON by default since 2026-08-07, reversing the default it shipped with.** What it
   *  sends has not changed and is still the reason this is a SWITCH at all: every such
   *  client's DOMAIN — i.e. a slice of Tosse's client list — plus this machine's IP go to
   *  `google.com/s2/favicons`, one request per client shown.
   *
   *  It is not the app's only call to that service ({@link webResultFaviconUrl} resolves
   *  one per web-search result chip, and always has). What is different here is the DATA:
   *  a search result is a public site the model just visited, whereas these domains are
   *  who Tosse works for. The CRM's own web page resolves them the same way, so the app is
   *  matching a call the browser already makes for the same person looking at the same
   *  list — which is what settled the default: shipped off, the marks looked broken (they
   *  read as "the logos don't work"), and the privacy question stays answerable by one
   *  visible toggle in Settings → TOSSE.
   *
   *  Off → the cascade stops at the CRM's uploaded logo, then the client's initials on a
   *  colour derived from its name (no network at all).
   *  Read by {@link ClientAvatar}. */
  tosseClientFavicons: boolean;

  /** Show a prompt's RUN timing in the conversation thread, counted from the user's Enter
   *  (see `agent/runClock.ts`). Gates two surfaces: the timing line under a run's latest
   *  result — main-answer time, then a live "background task running" counter or the total
   *  once its background work is done — {@link TurnResultRow}; AND the LIVE elapsed counter
   *  while the agent works past the threshold — {@link LiveElapsed}. ON by default. Off →
   *  neither is rendered. */
  showTurnDuration: boolean;

  /** Show the "· N s of model" breakdown (the per-turn share of the CLI's cumulative
   *  `result.duration_api_ms`, summed over the run) next to the run's time in the footer.
   *  Rides the footer, so only visible when {@link showTurnDuration} is also on. ON by
   *  default. Read by {@link TurnResultRow}. */
  showModelTime: boolean;

  /** Show the reflection time on each thinking block — a live counter while thinking, frozen
   *  once settled. ON by default. Off → thinking blocks render without a duration. */
  showThinkingTime: boolean;

  /** Show the per-tool duration on each tool row — a live counter while the tool runs, frozen
   *  once its result lands. ON by default. Off → tool rows render without a duration. Read by
   *  {@link LiveToolStep}. */
  showToolTime: boolean;

  /** Show the weekly DELTA on every plan-usage surface (the context popover, the side panel's
   *  Plan usage widget, Settings → Accounts): a marker on the weekly bar where an even spend
   *  would be now, and the gap in points (« Δ +12 pts » red, « Δ −8 pts » green). See
   *  `ui/planPace.ts`. ON by default. Off → the bars read exactly as before. */
  showUsagePace: boolean;

  /** Re-alert at a clean turn end when the ONLY background work still running is a background
   *  Bash command. OFF by default (the calm green `backgrounding` state — no ping — applies to
   *  every background tool, the shipped behaviour). ON adds a ONE-TIME alert FOR BASH COMMANDS
   *  ONLY: a turn that finishes while a background Bash command is the sole remaining background
   *  task fires the "done" notification and surfaces the blue "to review" (`review`) state instead
   *  of silently going green. It is a one-shot "go look": as soon as the user marks the turn seen,
   *  the conversation falls back to today's green `backgrounding` while the Bash keeps running.
   *  Scope is strict: the moment any non-Bash background work (sub-agent / workflow / Monitor) is
   *  also running, the finish stays green (the agent resumes on its own). Read by the status
   *  derivation ({@link deriveAgentStatus} via {@link AgentSignals.reAlertOnBackgroundBash}) and
   *  the notification suppression. */
  alertOnBackgroundBash: boolean;

  /** Auto-reorder the conversation SIDEBAR's conversations by recency (most-recent first,
   *  the historical behaviour). ON by default. OFF → the sidebar keeps a MANUAL, drag-and-drop
   *  order that never reshuffles on its own (new conversations still land on top). Read by
   *  {@link useConversationsByRepo}. Independent of the repo-level toggle below. */
  autoOrderSidebarConvs: boolean;

  /** Auto-reorder the conversation SIDEBAR's repositories by recency. ON by default. OFF →
   *  the repo groups keep a MANUAL, drag-and-drop order. Read by {@link useConversationsByRepo}. */
  autoOrderSidebarRepos: boolean;

  /** Auto-reorder the FLIGHT DECK's cards by status-then-recency (the historical behaviour —
   *  action-required/error → review → running → idle → off). ON by default. OFF → the cards in
   *  each swimlane keep a MANUAL, drag-and-drop order that never reshuffles, so even a card that
   *  needs attention stays put (new conversations still land at the very start). Read by
   *  {@link useFleetLanes}. */
  autoOrderFleetConvs: boolean;

  /** Auto-reorder the FLIGHT DECK's swimlanes (repositories) by status-then-recency. ON by
   *  default. OFF → the swimlanes keep a MANUAL, drag-and-drop order. Read by {@link useFleetLanes}. */
  autoOrderFleetRepos: boolean;

  /** Show the TIME on a sidebar conversation row's second line — ticking while the agent
   *  works, frozen on how long the turn took once it stopped on a state. ON by default.
   *  Off → the working dots alone. */
  sidebarRowTimer: boolean;

  /** Whether the sidebar and the Flight Deck SHARE one manual order (drag in one reorders both)
   *  or keep independent arrangements. ON by default (one canonical order). Only affects levels
   *  that are in manual mode. Read via {@link slotFor}. */
  sharedManualOrder: boolean;
}

// Off by default: the transcript shows everything inline as before. The user opts in
// (Settings → General, or the composer chip) when they want the condensed reading view.
// markdownMode defaults to `warm` — the on-brand, cleaner look (the whole point of the
// feature); users can switch to `minimal` or back to `classic` in Settings → Conversation.
const DEFAULTS: DisplayPrefs = {
  cleanOutput: false,
  markdownMode: "warm",
  // Soft since revision 2 (see migratePrefs); Classic and Instrument are in Settings → Display → Thread.
  threadLayout: "soft",
  smoothStreaming: true,
  uiZoom: DEFAULT_ZOOM,
  conversationWidth: DEFAULT_READING_WIDTH,
  fleetBannerFlightDeck: true,
  fleetBannerConversation: true,
  showTaskNotifications: false,
  showBashTimeLeft: false,
  agentMessageToasts: true,
  agentCreationToasts: true,
  showLastMessagePreview: true,
  promptSuggestions: true,
  continueAfterStop: true,
  serverLaunchInvite: true,
  conversationSidePanel: true,
  sidePanelFitContent: false,
  // The minimap is quiet at rest (it only comes forward on hover) and hides itself below
  // two messages, so it costs nothing on the short conversations where it has nothing to
  // map. Summary hover by default: one line reads at a glance; "full" is a click away in
  // Settings for whoever prefers the message verbatim.
  messageMinimap: true,
  minimapHoverMode: "summary",
  folderBrowser: true,
  folderBrowserView: "columns",
  workflowLiveCard: true,
  workflowAgentDetail: true,
  flightdeckModalZoom: true,
  panelAnimations: true,
  conversationAnimations: true,
  titleBarAnimations: true,
  messageControls: true,
  clickableFileMentions: true,
  tosseToolCards: true,
  mcpServiceLogos: true,
  artifactsInApp: true,
  artifactHidesSidePanel: true,
  tosseRepoBadge: true,
  tosseTasksView: true,
  ideView: true,
  explorerDimHidden: true,
  tosseStartStaysOnTasks: true,
  tosseTaskDeleteWarning: true,
  // ON, though it is the only preference here that sends CRM data to a third party: the
  // CRM's own page makes the same call for the same person, and off, the marks read as
  // broken rather than as a choice. Switchable in Settings → TOSSE (see its doc).
  tosseClientFavicons: true,
  showTurnDuration: true,
  showModelTime: true,
  showThinkingTime: true,
  showToolTime: true,
  showUsagePace: true,
  alertOnBackgroundBash: false,
  // Ordering defaults to today's automatic behaviour (recency / status-first); the user
  // opts into a frozen, drag-ordered layout per surface+level. Shared order on by default.
  autoOrderSidebarConvs: true,
  autoOrderSidebarRepos: true,
  autoOrderFleetConvs: true,
  autoOrderFleetRepos: true,
  sharedManualOrder: true,
  sidebarRowTimer: true,
};

function load(): DisplayPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    // Merge over defaults so a newly-added pref defaults sanely for users who already
    // have a stored (older, smaller) prefs object. The zoom is the one pref a bad stored
    // value could make the app unusable with (see `sanitizeZoom`), so it is re-checked
    // here rather than trusted from storage.
    // The revision marker is storage bookkeeping, not a pref: kept out of the state.
    const { v, ...stored } = JSON.parse(raw) as Partial<DisplayPrefs> & { v?: unknown };
    const prefs: DisplayPrefs = {
      ...DEFAULTS,
      ...stored,
      uiZoom: sanitizeZoom(stored.uiZoom ?? DEFAULT_ZOOM),
      conversationWidth: sanitizeReadingWidth(stored.conversationWidth),
      threadLayout: sanitizeThreadLayout(stored.threadLayout),
    };
    const revision = typeof v === "number" ? v : 1;
    if (revision >= PREFS_REVISION) return prefs;
    // Written back at once, so the step runs ONCE: what the user picks afterwards sticks.
    const migrated = migratePrefs(prefs, revision);
    save(migrated);
    return migrated;
  } catch {
    return DEFAULTS;
  }
}

function save(prefs: DisplayPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...prefs, v: PREFS_REVISION }));
  } catch {
    /* quota / disabled storage — best-effort, ignore */
  }
}

interface DisplayState extends DisplayPrefs {
  /** Patch one or more prefs and persist. */
  set: (patch: Partial<DisplayPrefs>) => void;
}

export const useDisplay = create<DisplayState>((set) => ({
  ...load(),
  set: (patch) =>
    set((s) => {
      const next: DisplayPrefs = {
        cleanOutput: patch.cleanOutput ?? s.cleanOutput,
        markdownMode: patch.markdownMode ?? s.markdownMode,
        threadLayout: sanitizeThreadLayout(patch.threadLayout ?? s.threadLayout),
        smoothStreaming: patch.smoothStreaming ?? s.smoothStreaming,
        uiZoom: sanitizeZoom(patch.uiZoom ?? s.uiZoom),
        conversationWidth: sanitizeReadingWidth(patch.conversationWidth ?? s.conversationWidth),
        fleetBannerFlightDeck: patch.fleetBannerFlightDeck ?? s.fleetBannerFlightDeck,
        fleetBannerConversation: patch.fleetBannerConversation ?? s.fleetBannerConversation,
        showTaskNotifications: patch.showTaskNotifications ?? s.showTaskNotifications,
        showBashTimeLeft: patch.showBashTimeLeft ?? s.showBashTimeLeft,
        agentMessageToasts: patch.agentMessageToasts ?? s.agentMessageToasts,
        agentCreationToasts: patch.agentCreationToasts ?? s.agentCreationToasts,
        showLastMessagePreview: patch.showLastMessagePreview ?? s.showLastMessagePreview,
        promptSuggestions: patch.promptSuggestions ?? s.promptSuggestions,
        continueAfterStop: patch.continueAfterStop ?? s.continueAfterStop,
        serverLaunchInvite: patch.serverLaunchInvite ?? s.serverLaunchInvite,
        conversationSidePanel: patch.conversationSidePanel ?? s.conversationSidePanel,
        sidePanelFitContent: patch.sidePanelFitContent ?? s.sidePanelFitContent,
        messageMinimap: patch.messageMinimap ?? s.messageMinimap,
        minimapHoverMode: patch.minimapHoverMode ?? s.minimapHoverMode,
        folderBrowser: patch.folderBrowser ?? s.folderBrowser,
        folderBrowserView: patch.folderBrowserView ?? s.folderBrowserView,
        workflowLiveCard: patch.workflowLiveCard ?? s.workflowLiveCard,
        workflowAgentDetail: patch.workflowAgentDetail ?? s.workflowAgentDetail,
        flightdeckModalZoom: patch.flightdeckModalZoom ?? s.flightdeckModalZoom,
        panelAnimations: patch.panelAnimations ?? s.panelAnimations,
        conversationAnimations: patch.conversationAnimations ?? s.conversationAnimations,
        titleBarAnimations: patch.titleBarAnimations ?? s.titleBarAnimations,
        messageControls: patch.messageControls ?? s.messageControls,
        clickableFileMentions: patch.clickableFileMentions ?? s.clickableFileMentions,
        tosseToolCards: patch.tosseToolCards ?? s.tosseToolCards,
        mcpServiceLogos: patch.mcpServiceLogos ?? s.mcpServiceLogos,
        artifactsInApp: patch.artifactsInApp ?? s.artifactsInApp,
        artifactHidesSidePanel: patch.artifactHidesSidePanel ?? s.artifactHidesSidePanel,
        tosseRepoBadge: patch.tosseRepoBadge ?? s.tosseRepoBadge,
        tosseTasksView: patch.tosseTasksView ?? s.tosseTasksView,
        ideView: patch.ideView ?? s.ideView,
        explorerDimHidden: patch.explorerDimHidden ?? s.explorerDimHidden,
        tosseStartStaysOnTasks: patch.tosseStartStaysOnTasks ?? s.tosseStartStaysOnTasks,
        tosseTaskDeleteWarning: patch.tosseTaskDeleteWarning ?? s.tosseTaskDeleteWarning,
        tosseClientFavicons: patch.tosseClientFavicons ?? s.tosseClientFavicons,
        showTurnDuration: patch.showTurnDuration ?? s.showTurnDuration,
        showModelTime: patch.showModelTime ?? s.showModelTime,
        showThinkingTime: patch.showThinkingTime ?? s.showThinkingTime,
        showToolTime: patch.showToolTime ?? s.showToolTime,
        showUsagePace: patch.showUsagePace ?? s.showUsagePace,
        alertOnBackgroundBash: patch.alertOnBackgroundBash ?? s.alertOnBackgroundBash,
        autoOrderSidebarConvs: patch.autoOrderSidebarConvs ?? s.autoOrderSidebarConvs,
        autoOrderSidebarRepos: patch.autoOrderSidebarRepos ?? s.autoOrderSidebarRepos,
        autoOrderFleetConvs: patch.autoOrderFleetConvs ?? s.autoOrderFleetConvs,
        autoOrderFleetRepos: patch.autoOrderFleetRepos ?? s.autoOrderFleetRepos,
        sharedManualOrder: patch.sharedManualOrder ?? s.sharedManualOrder,
        sidebarRowTimer: patch.sidebarRowTimer ?? s.sidebarRowTimer,
      };
      save(next);
      return next;
    }),
}));

/** The one-shot steps that bring a blob stored at revision `from` up to {@link PREFS_REVISION}.
 *  Pure. Each step is keyed on the revision that introduced it, so a blob several revisions
 *  behind runs every step it missed, in order.
 *  ⚠️ Called from `load()` while the module initialises: no module-level constant declared
 *  below `load()` may be read here (see {@link sanitizeThreadLayout}). */
export function migratePrefs(prefs: DisplayPrefs, from: number): DisplayPrefs {
  let next = prefs;
  // Revision 2 — Soft became the default thread layout, and every install moves onto it once.
  // A stored "classic" moves too: save() writes the whole blob on any change, so it cannot be
  // told apart from the old default. A user who picked Instrument keeps it.
  if (from < 2 && next.threadLayout === "classic") next = { ...next, threadLayout: "soft" };
  return next;
}

/** A stored layout this build does not know (a newer build's, or garbage) falls back to
 *  the default, Soft, rather than leaving the thread with no layout at all. Pure.
 *  ⚠️ No module-level constant here: `load()` runs while the module initialises (the store's
 *  initial state), before any `const` declared below it exists — reading one would throw,
 *  and `load()`'s catch would silently drop EVERY stored pref back to its default. */
export function sanitizeThreadLayout(value: unknown): ThreadLayout {
  return value === "classic" || value === "instrument" ? value : "soft";
}

/** The global thread layout, stamped as `data-layout` on the thread root. */
export function useThreadLayout(): ThreadLayout {
  return useDisplay((s) => s.threadLayout);
}

/** The global Markdown rendering mode. Read by {@link StreamMarkdown} (which stamps it
 *  as `data-md-mode` on its root and provides it via context to CodeBlock). */
export function useMarkdownMode(): MarkdownMode {
  return useDisplay((s) => s.markdownMode);
}

/**
 * Collapse the per-conversation clean-output tristate onto a concrete boolean: an
 * explicit override (`true`/`false`) wins; `null` inherits the global default. Pure
 * so the semantics are locked in a test — crucially, an explicit `false` override
 * MUST beat a `true` global default (that is the whole point of per-conversation:
 * one conversation can opt OUT even when the default is on).
 */
export function resolveCleanOutput(override: boolean | null, globalDefault: boolean): boolean {
  return override ?? globalDefault;
}

/**
 * The EFFECTIVE "clean output" for a conversation: its own explicit choice when it
 * has one, else the global default. This is the single resolver every renderer reads
 * — the thread ({@link AssistantBlocks}), the composer chip, and the scroll-preserve
 * key ({@link ConversationPane}) — so a per-conversation override and the global
 * default never disagree.
 *
 * `Conversation.cleanOutput` is a tristate: `true`/`false` is an explicit override,
 * `null` means "inherit the global default" (the state every conversation starts in,
 * and the state pre-existing rows migrate to — so behaviour is unchanged until the
 * user flips the chip on a specific conversation).
 */
export function useEffectiveCleanOutput(convId: string): boolean {
  const globalDefault = useDisplay((s) => s.cleanOutput);
  const override = useConversationsStore(
    (s) => s.conversations.find((c) => c.id === convId)?.cleanOutput ?? null,
  );
  return resolveCleanOutput(override, globalDefault);
}
