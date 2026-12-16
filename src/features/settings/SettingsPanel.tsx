// Settings modal — a left-rail tabbed panel. The active section is shared state so
// deep-links (e.g. the update banner, the auth warning bar) can open it straight onto a
// given tab and sub-tab.
//
// The rail is deliberately SHORT: a tab is a top-level CONCERN, not a single page.
// Everything the app shows lives under "Display"; everything Claude-specific under
// "Claude Code"; who you are signed in as and what the app may do to this machine under
// "General". Sub-tabs carry the rest — growing the rail is the wrong axis.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import {
  demoteBypassConversations,
  useConversationsStore,
  wipeAllData,
} from "../../store/conversationsStore";
import { useSidePanelLayout } from "../../store/sidePanelWidgetsStore";
import { useEditorStore } from "../editor/editorStore";
import { openConversationAt } from "../../store/threadJump";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { usePermissionPrefs } from "../../store/permissions";
import { useClaudeCliUpdate } from "../../store/claudeCliUpdate";
import { cliAtLeast } from "../conversation/models";
import { useSettingsUi, type SettingsSection } from "../../store/settingsUi";
import { useDisplay, type MinimapHoverMode, type ThreadLayout } from "../../store/display";
import {
  BATTERY_FLOOR_MAX,
  BATTERY_FLOOR_MIN,
  CAFFEINATE_MODES,
  CAFFEINATE_MODE_META,
  openLidTwin,
  resistsLid,
  useCaffeinate,
} from "../../store/caffeinate";
import {
  lidModesAvailable,
  lidModesBlockedReason,
  sleepLockStale,
  useSleepLock,
} from "../../store/sleepLock";
import { useKeepAwakeUnavailable } from "../../store/platformLimits";
import { useIdeStore, type DockPosition } from "../ide/ideStore";
import { Ico, TosseCrmMark } from "../../ui/kit";
import { TosseMark } from "../../ui/TosseMark";
import { DEFAULT_ZOOM, MAX_ZOOM, MIN_ZOOM, formatZoom, nextZoom, prevZoom } from "../../ui/zoom";
import {
  DEFAULT_READING_WIDTH,
  MAX_READING_WIDTH,
  MIN_READING_WIDTH,
  READING_WIDTH_STEP,
} from "../../ui/readingWidth";
import { UpdateSection } from "./UpdateSection";
import { ClaudeCliSection } from "./ClaudeCliSection";
import { NotificationsSection } from "./NotificationsSection";
import { ConversationSection } from "./ConversationSection";
import { ModelsSection } from "./ModelsSection";
import { ClaudeCodeHelpers, ClaudeCodeInstructions } from "./claudecode/ClaudeCodeSection";
import { ClaudeCodeOverview } from "./claudecode/UsageOverview";
import { GlobalExtensions } from "../extensions/ExtensionsManager";
import { useClaudeAccount } from "../../ipc/useAccounts";
import { commands } from "../../ipc/client";
import { AccountsSection } from "./AccountsSection";
import { TosseSection } from "./TosseSection";
import { FlightDeckSection } from "./FlightDeckSection";
import { ShortcutsSection } from "./ShortcutsSection";
import {
  AgentControlGroup,
  RemoteAccessGroup,
  RemoteServersGroup,
  VoiceBridgeGroup,
} from "./ControlSection";
import { VoiceAgentSection } from "./VoiceAgentSection";
import { ComposerSection } from "./ComposerSection";
import { OutputStylePrefs } from "./OutputStyleSection";
import { AutoCompactPrefs } from "./AutoCompactSection";
import { OptionCardRail, PageHead, SettingsGroup, SubTabs, ToggleRow } from "./SettingsKit";
import { SETTINGS_INDEX, searchSettings, type SettingEntry } from "./settingsSearch";
import { CONVERSATION_PANEL_CHORD } from "../../ui/shortcuts";
import { chordLabel, MACHINE } from "../../ui/platform";
import styles from "./SettingsPanel.module.css";

// `mark` overrides `icon` for a tab that carries a BRAND logo rather than a kit glyph —
// the rest of the rail stays on the shared icon set.
const TABS: Array<{
  id: SettingsSection;
  label: string;
  icon: string;
  mark?: ReactNode;
  /** Hidden until a Claude account is connected. */
  needsClaude?: boolean;
}> = [
  // You and this machine: the accounts the agents sign in with, and the anti-sleep hold.
  { id: "general", label: "General", icon: "cog" },
  // TOSSE sits next to the accounts (both are "connect to a service") but stays its own
  // tab: General → Accounts signs the AGENTS in to their model providers, this signs YOU
  // in to the CRM.
  { id: "tosse", label: "TOSSE", icon: "list", mark: <TosseCrmMark className="sm" /> },
  // The deck that follows TOSSE tasks: its switches and the prompt each task's
  // conversation opens with (which agents can also change).
  { id: "flightdeck", label: "Flight Deck", icon: "grid" },
  // Everything the app SHOWS, behind this tab's sub-tabs: the app's look and motion, the
  // thread (Markdown included), timings, the composer bar, the model picker, and the
  // manual order of conversations and cards. Was a General sub-tab plus two top-level
  // tabs of its own (Conversation, Reordering).
  { id: "display", label: "Display", icon: "sidebar" },
  // Backend-specific by design, and only present while that backend is CONNECTED: the
  // page is Claude model names, Claude file layout and Claude-only CLI flags end to end,
  // so an abstraction over both backends would have to speak in euphemisms. A Codex twin
  // would be its own tab. Holds what used to be the top-level "Behavior" tab (output
  // style, bypass permissions) — both are Claude-only and do nothing for Codex — and the
  // global extensions page (its "Extensions" sub-tab).
  { id: "claudeCode", label: "Claude Code", icon: "code", needsClaude: true },
  { id: "shortcuts", label: "Shortcuts", icon: "key" },
  // Agents piloting the app: the in-process MCP server, the voice agent, the bridge.
  { id: "control", label: "Control", icon: "wand" },
  // OS channels + the fleet readout + background-task alerts, behind this tab's sub-tabs.
  { id: "notifications", label: "Notifications", icon: "bell" },
  { id: "updates", label: "Updates", icon: "refresh" },
  { id: "data", label: "Data", icon: "trash" },
];

/** The tabs that split their cards behind a pill row instead of stacking them all. The
 *  ids are mirrored by `settingsSearch.SETTINGS_SUBS` (a unit test keeps the search index
 *  from pointing at a sub-tab that doesn't exist). */
const GENERAL_SUBS = [
  { id: "accounts", label: "Accounts", icon: "users" },
  { id: "system", label: "System", icon: "cog" },
] as const;

/** One tab for everything the app shows, split by the SURFACE each pref acts on rather
 *  than by the store it lives in — so "where do I turn that off?" has one answer per
 *  surface: the app itself (Appearance), the conversation (Thread / Durations), the
 *  composer bar, the model picker, and the order things are listed in. */
const DISPLAY_SUBS = [
  { id: "appearance", label: "Appearance", icon: "eye" },
  { id: "thread", label: "Thread", icon: "chat" },
  { id: "timing", label: "Durations", icon: "clock" },
  { id: "composer", label: "Composer", icon: "wand" },
  { id: "models", label: "Models", icon: "spark" },
  { id: "ide", label: "IDE", icon: "ide" },
  { id: "order", label: "Order", icon: "reorder" },
] as const;

/** Claude Code opens on its usage overview — how much Claude has worked, main agents vs
 *  helpers. Then the settings, widest scope first: the instructions every conversation
 *  starts from, how Claude itself behaves, the helpers it delegates to and what they cost,
 *  the extensions (connectors, plugins, skills, sub-agents) every conversation starts with.
 *  Extensions lives here because it is Claude's — Codex's own stay in its ⌘E panel. */
const CLAUDE_CODE_SUBS = [
  { id: "overview", label: "Overview", icon: "gauge" },
  { id: "instructions", label: "Instructions", icon: "file" },
  { id: "behavior", label: "Behavior", icon: "shield" },
  { id: "helpers", label: "Helpers", icon: "bot" },
  { id: "extensions", label: "Extensions", icon: "layers" },
] as const;

const CONTROL_SUBS = [
  { id: "agents", label: "In-app agents", icon: "wand" },
  { id: "voice", label: "Voice agent", icon: "mic" },
  { id: "remote", label: "Remote", icon: "globe" },
  { id: "bridge", label: "Bridge", icon: "bell" },
] as const;

const NOTIFICATIONS_SUBS = [
  { id: "channels", label: "Channels", icon: "bell" },
  { id: "fleet", label: "Fleet", icon: "grid" },
  { id: "background", label: "Background", icon: "term" },
] as const;

type GeneralSub = (typeof GENERAL_SUBS)[number]["id"];
type DisplaySub = (typeof DISPLAY_SUBS)[number]["id"];
type ClaudeCodeSub = (typeof CLAUDE_CODE_SUBS)[number]["id"];
type ControlSub = (typeof CONTROL_SUBS)[number]["id"];
type NotificationsSub = (typeof NOTIFICATIONS_SUBS)[number]["id"];

/** The rail label of a section, for a search result's breadcrumb. */
function tabLabel(section: SettingsSection): string {
  return TABS.find((t) => t.id === section)?.label ?? section;
}

/** What the panel shows instead of a tab while the search box has text. */
function SearchResults({
  query,
  sections,
  onPick,
}: {
  query: string;
  /** The tabs currently in the rail — a result in a hidden tab (Claude Code while no
   *  Claude account is signed in) would bounce the user back to General. */
  sections: ReadonlySet<SettingsSection>;
  onPick: (entry: SettingEntry) => void;
}) {
  const results = useMemo(
    () =>
      searchSettings(
        query,
        SETTINGS_INDEX.filter((e) => sections.has(e.section)),
      ),
    [query, sections],
  );
  if (results.length === 0) {
    return (
      <div>
        <PageHead title="Search" subtitle={`Nothing matches “${query}”.`} />
        <div className={styles.desc}>
          Try a word from the setting&rsquo;s name (“zoom”, “wake”, “bypass”), or browse the tabs
          on the left.
        </div>
      </div>
    );
  }
  return (
    <div>
      <PageHead
        title="Search"
        subtitle={`${results.length} setting${results.length > 1 ? "s" : ""} matching “${query}”.`}
      />
      <div className={styles.results}>
        {results.map((r) => (
          <button
            key={`${r.section}/${r.sub ?? ""}/${r.title}`}
            type="button"
            className={styles.result}
            onClick={() => onPick(r)}
          >
            <span className={styles.resultTitle}>{r.title}</span>
            <span className={styles.resultPath}>
              {tabLabel(r.section)} › {r.group}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function SettingsPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  const section = useSettingsUi((s) => s.section);
  const setSection = useSettingsUi((s) => s.setSection);
  // Set by `ServerBootstrapWizard` while paused on a blocking `needs_input` (the
  // sudo-password prompt) — see the store field's own doc. Non-null → closing must
  // confirm first instead of silently abandoning that install.
  const bootstrapGuard = useSettingsUi((s) => s.bootstrapGuard);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  // The Claude tab follows the last SUCCESSFUL status read: it appears on a positive
  // "logged in", goes away on a successful "signed out", and does NOT disappear on a
  // failed read — a Keychain hiccup must not evaporate a tab the user is standing in
  // (react-query keeps the last good `data` through an error).
  // `claudeSeen` is that last-known-good latch (same discipline as the artifact header).
  const claudeAccount = useClaudeAccount(open);
  const [claudeSeen, setClaudeSeen] = useState(false);
  const claudeLoggedIn = claudeAccount.data?.loggedIn;
  useEffect(() => {
    if (claudeLoggedIn !== undefined) setClaudeSeen(claudeLoggedIn);
  }, [claudeLoggedIn]);
  const visibleTabs = useMemo(
    () => TABS.filter((t) => !t.needsClaude || claudeSeen),
    [claudeSeen],
  );
  const visibleSections = useMemo(
    () => new Set<SettingsSection>(visibleTabs.map((t) => t.id)),
    [visibleTabs],
  );
  // Standing on a tab that just became unavailable (signed out) — fall back rather than
  // render an empty pane.
  useEffect(() => {
    if (!visibleTabs.some((t) => t.id === section)) setSection("general");
  }, [visibleTabs, section, setSection]);
  const subs = useSettingsUi((s) => s.subs);
  const setSub = useSettingsUi((s) => s.setSub);
  const revealSetting = useSettingsUi((s) => s.revealSetting);
  const generalSub = (subs.general ?? "accounts") as GeneralSub;
  const displaySub = (subs.display ?? "appearance") as DisplaySub;
  const claudeCodeSub = (subs.claudeCode ?? "overview") as ClaudeCodeSub;
  const controlSub = (subs.control ?? "agents") as ControlSub;
  const notificationsSub = (subs.notifications ?? "channels") as NotificationsSub;
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // App version, read from the bundle (tauri.conf.json — the runtime source of
  // truth, kept in sync by `pnpm bump`). Null outside the Tauri webview (e.g. a
  // plain browser dev server), in which case we just hide the chip.
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    getVersion()
      .then(setVersion)
      .catch(() => setVersion(null));
  }, [open]);

  // Close on Escape, but never mid-wipe. The app-wide capture guard (App.tsx) always
  // preventDefaults Escape, so gating on `defaultPrevented` here would mean the panel
  // NEVER closes — that signal is now the guard's, not a "higher layer consumed it"
  // marker. One-Escape-one-layer is upheld instead by any ConfirmDialog mounted inside
  // calling stopPropagation, so its Escape never reaches this window-level handler
  // (including the "close while a bootstrap install is paused" one rendered below).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || busy) return;
      // One Escape, one layer: a search in progress is the innermost one, so it
      // clears first and the panel stays open.
      if (query.trim().length > 0) {
        setQuery("");
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, busy, query, bootstrapGuard]);

  if (!open) return null;

  async function dropAll() {
    setBusy(true);
    try {
      await wipeAllData();
      onClose();
    } catch (e) {
      console.error("wipeAllData failed:", e);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  /** Actually closes — bypasses the bootstrap-paused guard, since by the time this
   *  runs the guard has either been cleared or the user already confirmed through it. */
  function finishClose() {
    setConfirmCloseOpen(false);
    setConfirming(false);
    onClose();
  }

  /** Every close affordance (✕, Escape, the scrim) goes through this — never
   *  `finishClose`/`onClose` directly — so none of them can bypass the confirm. */
  function requestClose() {
    if (busy) return;
    if (bootstrapGuard) {
      setConfirmCloseOpen(true);
      return;
    }
    finishClose();
  }

  return (
    <div className={styles.scrim} onClick={requestClose}>
      <div className={styles.panel} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal>
        <div className={styles.head}>
          <span className={styles.headIcon}>
            <Ico name="cog" className="sm" />
          </span>
          <span className={styles.title}>Settings</span>
          <span className={styles.searchBox}>
            <Ico name="search" className="sm" />
            <input
              className={styles.searchInput}
              type="search"
              value={query}
              placeholder="Search settings…"
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search settings"
            />
          </span>
          <button className={styles.close} onClick={requestClose} title="Close" aria-label="Close">
            ✕
          </button>
        </div>

        <div className={styles.layout}>
          <nav className={styles.rail} aria-label="Settings sections">
            <div className={styles.railCap}>Settings</div>
            {visibleTabs.map((t) => (
              <button
                key={t.id}
                type="button"
                className={styles.railItem}
                data-on={!searching && section === t.id ? "" : undefined}
                onClick={() => {
                  setQuery("");
                  setSection(t.id);
                }}
              >
                {t.mark ?? <Ico name={t.icon} className="sm" />}
                <span>{t.label}</span>
              </button>
            ))}
          </nav>

          <div className={styles.content}>
            {searching && (
              <SearchResults
                query={query}
                sections={visibleSections}
                onPick={(entry) => {
                  setQuery("");
                  revealSetting({
                    section: entry.section,
                    sub: entry.sub,
                    title: entry.flash ?? entry.title,
                  });
                }}
              />
            )}

            {!searching && section === "general" && (
              <div>
                <PageHead
                  title="General"
                  subtitle="Who your agents sign in as, and what the app may do to this machine."
                />

                <div className={styles.about}>
                  <span className={styles.aboutMark}>
                    <TosseMark />
                  </span>
                  <div>
                    <div className={styles.appName}>Flight Deck</div>
                    <div className={styles.appTag}>
                      Desktop app to drive Claude Code.
                    </div>
                  </div>
                  {version && <span className={styles.version}>v{version}</span>}
                </div>

                <SubTabs
                  tabs={GENERAL_SUBS}
                  active={generalSub}
                  onSelect={(id) => setSub("general", id)}
                  ariaLabel="General settings"
                />
                {/* Accounts was a top-level tab; it is the first thing this one is about. */}
                {generalSub === "accounts" && <AccountsSection embedded />}
                {/* "Bypass permissions" is NOT here — it is a Claude-only CLI flag and
                    lives in Claude Code → Behavior. System is the machine card. */}
                {generalSub === "system" && <CaffeinatePrefs />}
              </div>
            )}

            {!searching && section === "tosse" && <TosseSection />}

            {!searching && section === "flightdeck" && <FlightDeckSection />}

            {!searching && section === "display" && (
              <div>
                <PageHead
                  title="Display"
                  subtitle="What the app shows and how it reads — its look and motion, the conversation, the composer bar, the model picker, and the order things are listed in."
                />
                {/* One sub-page at a time. Appearance and Motion share a page (both are
                    "how the app itself looks"); Markdown sits with the rest of the thread
                    rather than on a page of its own. */}
                <SubTabs
                  tabs={DISPLAY_SUBS}
                  active={displaySub}
                  onSelect={(id) => setSub("display", id)}
                  ariaLabel="Display settings"
                />
                {displaySub === "appearance" && (
                  <>
                    <AppearancePrefs />
                    <MotionPrefs />
                  </>
                )}
                {displaySub === "thread" && (
                  <>
                    <ThreadPrefs />
                    <ConversationSection embedded />
                  </>
                )}
                {displaySub === "timing" && <TimingPrefs />}
                {displaySub === "composer" && <ComposerSection embedded />}
                {displaySub === "models" && <ModelsSection embedded />}
                {displaySub === "ide" && <IdePrefs />}
                {displaySub === "order" && <OrderingPrefs />}
              </div>
            )}

            {!searching && section === "claudeCode" && (
              <div>
                <PageHead
                  title="Claude Code"
                  subtitle={
                    claudeCodeSub === "extensions"
                      ? "What every Claude conversation starts with — connectors and their tool permissions, plugins, skills, sub-agents. A repository or a conversation can override any of it from its own panel (" + chordLabel("⌘E") + "), in either direction."
                      : claudeCodeSub === "overview"
                        ? `How much Claude has worked on this ${MACHINE}, and how it splits between the main agent of each conversation and the helpers it delegates to.`
                        : "The instructions Claude works from, how it behaves, which model each of its helpers runs on, and the extensions it starts with."
                  }
                />
                {/* Claude-only, all of it: the output style and the bypass-permissions
                    unlock came from the old top-level "Behavior" tab — one writes
                    `~/.claude/settings.json`, the other arms a `claude` CLI flag. Neither
                    does anything for a Codex conversation, which is why they follow this
                    tab's visibility. */}
                <SubTabs
                  tabs={CLAUDE_CODE_SUBS}
                  active={claudeCodeSub}
                  onSelect={(id) => setSub("claudeCode", id)}
                  ariaLabel="Claude Code settings"
                />
                {claudeCodeSub === "overview" && (
                  <ClaudeCodeOverview onOpenHelpers={() => setSub("claudeCode", "helpers")} />
                )}
                {claudeCodeSub === "instructions" && <ClaudeCodeInstructions />}
                {claudeCodeSub === "behavior" && (
                  <>
                    <OutputStylePrefs />
                    <AutoCompactPrefs />
                    <PermissionPrefs />
                    <LongRunningWorkPrefs />
                    <CodeModePrefs />
                  </>
                )}
                {claudeCodeSub === "helpers" && <ClaudeCodeHelpers />}
                {claudeCodeSub === "extensions" && <GlobalExtensions />}
              </div>
            )}

            {!searching && section === "shortcuts" && <ShortcutsSection />}

            {!searching && section === "control" && (
              <div className={styles.page}>
                <PageHead
                  title="Control"
                  subtitle="Let agents pilot the app — from inside a conversation, by voice, from your phone, or from an external client."
                />
                {/* Order: in-app control, the built-in voice agent, remote access
                    (SSH hosts + phone), then the bridge for EXTERNAL clients (most
                    niche last). One sub-page at a time — these are five unrelated
                    systems and stacking them made the tab a scroll. */}
                <SubTabs
                  tabs={CONTROL_SUBS}
                  active={controlSub}
                  onSelect={(id) => setSub("control", id)}
                  ariaLabel="Control settings"
                />
                {controlSub === "agents" && <AgentControlGroup />}
                {controlSub === "voice" && <VoiceAgentSection />}
                {controlSub === "remote" && (
                  <>
                    <RemoteServersGroup />
                    <RemoteAccessGroup />
                  </>
                )}
                {controlSub === "bridge" && <VoiceBridgeGroup />}
              </div>
            )}

            {!searching && section === "notifications" && (
              <div className={styles.page}>
                <PageHead
                  title="Notifications"
                  subtitle="When and how the app signals you — the OS channels, the fleet readout, and the background-task alert."
                />
                {/* The fleet readout and the background-task alert moved here from the old
                    General → Alerts, next to the OS channels: all of it is "how the app
                    signals you", and it was split across two places before. */}
                <SubTabs
                  tabs={NOTIFICATIONS_SUBS}
                  active={notificationsSub}
                  onSelect={(id) => setSub("notifications", id)}
                  ariaLabel="Notifications settings"
                />
                {notificationsSub === "channels" && <NotificationsSection embedded />}
                {notificationsSub === "fleet" && <FleetBannerPrefs />}
                {notificationsSub === "background" && <BackgroundTaskPrefs />}
              </div>
            )}

            {/* Two updaters, one tab: the app itself, then the `claude` binary it drives.
                One page heading covers both — each has its own titled card below. */}
            {!searching && section === "updates" && (
              <div>
                <PageHead
                  title="Updates"
                  subtitle="Flight Deck and the Claude Code CLI it drives."
                />
                <UpdateSection />
                <ClaudeCliSection />
              </div>
            )}

            {!searching && section === "data" && (
              <div>
                <PageHead
                  title="Data"
                  subtitle="Manage the app's local data."
                />
                <div className={styles.desc}>
                  Deletes all saved conversations and repositories, and wipes the local database.
                  Claude's on-disk transcripts are not touched. This cannot be undone.
                </div>

                {confirming ? (
                  <div className={styles.row}>
                    <button
                      className={`${styles.btn} ${styles.danger}`}
                      onClick={() => void dropAll()}
                      disabled={busy}
                    >
                      {busy ? "Deleting…" : "Confirm deletion"}
                    </button>
                    <button
                      className={`${styles.btn} ${styles.ghost}`}
                      onClick={() => setConfirming(false)}
                      disabled={busy}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    className={`${styles.btn} ${styles.danger}`}
                    onClick={() => setConfirming(true)}
                  >
                    Delete all…
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmCloseOpen}
        title="A server install is paused"
        confirmLabel="Close anyway"
        cancelLabel="Keep installing"
        onCancel={() => setConfirmCloseOpen(false)}
        onConfirm={finishClose}
      >
        {bootstrapGuard ?? "This server needs a sudo password to finish setting up."} Closing Settings now
        abandons that install — you&apos;ll need to start over from Control → Remote.
      </ConfirmDialog>
    </div>
  );
}

const MINIMAP_HOVER_MODES: Array<{ id: MinimapHoverMode; label: string; desc: string }> = [
  {
    id: "summary",
    label: "Summary",
    desc: "One line: the summary of that message, or its first line when it never needed one. Reads at a glance and never covers the conversation.",
  },
  {
    id: "full",
    label: "Whole message",
    desc: "The message as you sent it, in a preview that can span several lines (long ones are clipped). Faithful, but it takes up more of the thread.",
  },
];

/** The "Appearance" and "Workflows" cards of Display → Appearance: the app's global look,
 *  and how a running workflow shows on its Flight Deck card and in its detail view. Shares
 *  its sub-page with {@link MotionPrefs} — all answer "how does the app itself look", as
 *  opposed to the thread ({@link ThreadPrefs}). */
function AppearancePrefs() {
  const uiZoom = useDisplay((s) => s.uiZoom);
  const workflowLiveCard = useDisplay((s) => s.workflowLiveCard);
  const workflowAgentDetail = useDisplay((s) => s.workflowAgentDetail);
  const folderBrowser = useDisplay((s) => s.folderBrowser);
  const set = useDisplay((s) => s.set);
  return (
    <>
      <SettingsGroup title="Appearance" icon="eye">
        <ToggleRow
          title="Interface zoom"
          hint={
            <>
              Scales the <strong>whole app</strong> — conversation, Flight Deck, editor and
              terminal — like a browser's zoom. <strong>100% by default.</strong> Also on{" "}
              <strong>{chordLabel("⌘+")}</strong> / <strong>{chordLabel("⌘−")}</strong>, and <strong>{chordLabel("⌘0")}</strong> to come back
              to 100%.
            </>
          }
          control={<ZoomStepper zoom={uiZoom} onChange={(v) => set({ uiZoom: v })} />}
        />
      </SettingsGroup>

      <SettingsGroup title="Folder picker" icon="folder">
        <ToggleRow
          title={`Flight Deck's folder browser on this ${MACHINE}`}
          hint={
            <>
              Choose a folder on this {MACHINE} — for a new conversation, the IDE, search or a TOSSE
              project — with the <strong>same browser as a server's folders</strong>: places,
              repositories, a filter that also takes a path, keyboard first. A{" "}
              <strong>System picker…</strong> button in it still opens the system's own. Off →
              the system's folder picker, as before. <strong>On by default.</strong>
            </>
          }
          checked={folderBrowser}
          onChange={(v) => set({ folderBrowser: v })}
          label={`Use Flight Deck's folder browser on this ${MACHINE}`}
        />
      </SettingsGroup>

      <SettingsGroup title="Workflows" icon="grid">
        <ToggleRow
          title="Live workflow on the Flight Deck card"
          hint={
            <>
              While a <strong>workflow</strong> is running, shows its live progress on the card:
              current phase, <strong>how many of its agents are working</strong>, and how far along
              the run is — read from the run's own journal, so the counts are exact. The wire
              reports a whole run as a single task, so without this the card only shows the
              generic background-task chip. <strong>On by default.</strong>
            </>
          }
          checked={workflowLiveCard}
          onChange={(v) => set({ workflowLiveCard: v })}
          label="Show live workflow progress on cards"
        />
        <ToggleRow
          title="Per-agent detail in the workflow view"
          hint={
            <>
              In a running workflow's detail view, break each phase open into its individual{" "}
              <strong>agents</strong> — their script labels, a running/done/failed dot, and a
              one-line <strong>“doing X now”</strong> read from each agent's transcript — the
              closest we get to Claude Code's own <code>/workflows</code> readout. Labels and
              phases come from the run's own journal (exact on recent Claude Code versions; on
              older ones they are matched by spawn order, approximately, and stated as such).
              Off → the launched/running/done/failed counts, the in-flight agents (by label, or by
              short id on older Claude Code) and the step list. <strong>On by default.</strong>
            </>
          }
          checked={workflowAgentDetail}
          onChange={(v) => set({ workflowAgentDetail: v })}
          label="Show each agent under its phase, live"
        />
      </SettingsGroup>

    </>
  );
}

/** Bottom vs right for the IDE dock (Display → IDE → "Panel position"): the same "pick
 *  one" shape as Caffeinate's mode and the minimap's hover mode, rendered through the
 *  shared {@link OptionCardRail}. */
const IDE_DOCK_POSITIONS: Array<{ id: DockPosition; label: string; desc: string }> = [
  {
    id: "bottom",
    label: "Bottom",
    desc: "Under the editor, like an IDE's terminal panel.",
  },
  {
    id: "right",
    label: "Right",
    desc: "Beside the editor, as a right-hand margin — taller, better for reading a conversation.",
  },
];

/** The "IDE" card of Display → IDE: the IDE view's own home. Holds the toggle that used
 *  to sit in Appearance (unrelated to "how the app itself looks" — it is its own
 *  feature), where its dock sits, and the hidden-file dimming it shares with the
 *  conversation's side editor. `dockPosition` lives in the IDE store, not `useDisplay`
 *  — see ideStore's `Layout` — because it is IDE layout, not a global display default. */
function IdePrefs() {
  const ideView = useDisplay((s) => s.ideView);
  const explorerDimHidden = useDisplay((s) => s.explorerDimHidden);
  const set = useDisplay((s) => s.set);
  const dockPosition = useIdeStore((s) => s.dockPosition);
  const setDockPosition = useIdeStore((s) => s.setDockPosition);
  return (
    <SettingsGroup title="IDE" icon="ide">
      <ToggleRow
        title="IDE view"
        hint={
          <>
            A top-level <strong>IDE</strong> tab (<strong>{chordLabel("⌘4")}</strong>) that opens a folder the
            way an IDE does: file explorer, editor, and a bottom panel that flips between{" "}
            <strong>several terminals</strong> and the folder's <strong>conversations</strong>{" "}
            — each tab showing where its agent is at. Also adds the <strong>Open in IDE</strong>{" "}
            buttons (repository header in the sidebar, title bar, <strong>{chordLabel("⌘⇧I")}</strong>). Off →
            the tab and those buttons disappear; your open folders are kept for when you turn
            it back on. <strong>On by default.</strong>
          </>
        }
        checked={ideView}
        onChange={(v) => set({ ideView: v })}
        label="Show the IDE view"
      />
      {/* Not a ToggleRow: the IDE dock's own layout, not a display default, so it reads
          from useIdeStore rather than useDisplay. Greyed out (rather than hidden) while
          the IDE view is off — the reason lives in the always-visible note below, since a
          disabled control's tooltip never shows. Guarding `onSelect` too: opacity + the
          wrapper's `pointerEvents` block the mouse, but a Tab-focused card could still be
          activated by the keyboard. */}
      <div className={styles.modeBlock}>
        <div className={styles.ttitle} style={ideView ? undefined : { opacity: 0.5 }}>
          Panel position
        </div>
        <div
          style={ideView ? undefined : { opacity: 0.5, pointerEvents: "none" }}
          aria-disabled={ideView ? undefined : true}
        >
          <OptionCardRail
            options={IDE_DOCK_POSITIONS}
            selected={dockPosition}
            onSelect={(id) => {
              if (ideView) setDockPosition(id);
            }}
            ariaLabel="IDE dock position"
          />
        </div>
        <div className={styles.note}>
          {ideView ? (
            <>
              Can also be changed by dragging the grip at the left of the panel's header, or
              with the button in that header.
            </>
          ) : (
            <>Turn on “IDE view” above to change where the panel sits.</>
          )}
        </div>
      </div>
      <ToggleRow
        title="Dim hidden files in the explorer"
        hint={
          <>
            Fades every name starting with a dot (<code>.git</code>, <code>.claude</code>,{" "}
            <code>.DS_Store</code>…) in the file explorer: paler text, a desaturated icon. The
            entries stay <strong>listed and fully usable</strong> — they just stop competing
            with the files you came for. Applies to <strong>every file tree</strong>: the IDE
            view and the conversation's side editor. <strong>On by default.</strong>
          </>
        }
        checked={explorerDimHidden}
        onChange={(v) => set({ explorerDimHidden: v })}
        label="Dim hidden files in the explorer"
      />
    </SettingsGroup>
  );
}

/** The thread layouts (Display → Thread → "Layout"). Each only re-arranges what is already in
 *  the thread — the Markdown keeps its own mode. See {@link ThreadLayout}. */
const THREAD_LAYOUTS: Array<{ id: ThreadLayout; label: string; desc: string }> = [
  {
    id: "classic",
    label: "Classic",
    desc: "An avatar on every message, your messages as full-width bubbles.",
  },
  {
    id: "soft",
    label: "Soft",
    desc: "Your messages as bubbles on the right, Claude without a frame — its mark signs each answer.",
  },
  {
    id: "instrument",
    label: "Instrument",
    desc: "A time rail: each step a bar on its group's time axis, the turn's trace under the answer.",
  },
];

/** The cards of Display → Thread, one per thing the user is looking at: how the thread
 *  reads, how to move around it, the side panel beside it, and artifact previews. Every
 *  toggle here is a GLOBAL default — e.g. "clean output" folds each round's work behind a
 *  "Work" block, and a conversation's composer chip can still override its own. Rendered
 *  above the Markdown card (`ConversationSection`), which is the same subject. The telemetry
 *  deck has no switch here: it is a panel widget, chosen in the panel's Customize view. */
function ThreadPrefs() {
  const threadLayout = useDisplay((s) => s.threadLayout);
  const smoothStreaming = useDisplay((s) => s.smoothStreaming);
  const cleanOutput = useDisplay((s) => s.cleanOutput);
  const showTaskNotifications = useDisplay((s) => s.showTaskNotifications);
  const showBashTimeLeft = useDisplay((s) => s.showBashTimeLeft);
  const showLastMessagePreview = useDisplay((s) => s.showLastMessagePreview);
  const conversationSidePanel = useDisplay((s) => s.conversationSidePanel);
  const sidePanelFitContent = useDisplay((s) => s.sidePanelFitContent);
  const activeConvId = useConversationsStore((s) => s.activeId);
  const messageMinimap = useDisplay((s) => s.messageMinimap);
  const minimapHoverMode = useDisplay((s) => s.minimapHoverMode);
  const messageControls = useDisplay((s) => s.messageControls);
  const clickableFileMentions = useDisplay((s) => s.clickableFileMentions);
  const mcpServiceLogos = useDisplay((s) => s.mcpServiceLogos);
  const artifactsInApp = useDisplay((s) => s.artifactsInApp);
  const artifactHidesSidePanel = useDisplay((s) => s.artifactHidesSidePanel);
  const conversationWidth = useDisplay((s) => s.conversationWidth);
  const set = useDisplay((s) => s.set);
  return (
    <>
      <SettingsGroup title="Layout" icon="chat">
        <div className={styles.modeBlock}>
          <div className={styles.ttitle}>Thread layout</div>
          <OptionCardRail
            options={THREAD_LAYOUTS}
            selected={threadLayout}
            onSelect={(id) => set({ threadLayout: id })}
            ariaLabel="Thread layout"
          />
          <div className={styles.note}>
            How the conversation is laid out around the answers — your messages, the folded work,
            the steps, the turn's timing. The answers themselves follow the Markdown mode below.{" "}
            <strong>Soft by default.</strong>
          </div>
        </div>
        <ToggleRow
          title="Smooth streaming"
          hint={
            <>
              Claude Code sends its text in bursts. With this on, the thread writes what arrived at a
              steady pace (a fraction of a second behind), glides to the bottom instead of jumping, and
              fades in each step, message and card as it arrives. Off → everything shows the moment it
              lands. <strong>On by default.</strong>
            </>
          }
          checked={smoothStreaming}
          onChange={(v) => set({ smoothStreaming: v })}
          label="Smooth the live thread"
        />
      </SettingsGroup>
      <SettingsGroup title="Reading" icon="chat">
        <ToggleRow
          title="Conversation width"
          hint={
            <>
              The widest the conversation's <strong>text column</strong> gets — the thread and
              the composer share it. Narrower leaves more margin on both sides — handy with both
              side bars open, where the default runs almost edge to edge.{" "}
              <strong>{DEFAULT_READING_WIDTH} px by default.</strong>
            </>
          }
          control={
            <WidthStepper width={conversationWidth} onChange={(v) => set({ conversationWidth: v })} />
          }
        />
        <ToggleRow
          title="Clean output (default)"
          hint={
            <>
              Shows only the final message of each response; tools, thinking, and intermediate
              steps are folded behind a "Work" block that expands on demand.{" "}
              <strong>Default</strong> setting: each conversation can override it via its
              "Clean output" button.
            </>
          }
          checked={cleanOutput}
          onChange={(v) => set({ cleanOutput: v })}
          label="Clean output by default"
        />
        <ToggleRow
          title="Background task notifications"
          hint={
            <>
              Shows <code>&lt;task-notification&gt;</code> messages (injected by the CLI when a
              background task or sub-agent finishes) in the thread. <strong>Off by
              default</strong>: they clutter the conversation, especially on reload or when importing
              from history.
            </>
          }
          checked={showTaskNotifications}
          onChange={(v) => set({ showTaskNotifications: v })}
          label="Show background task notifications"
        />
        <ToggleRow
          title="Time left on background commands"
          hint={
            <>
              Claude Code stops a command running in the background once it reaches its time
              limit — <strong>30 min</strong>, unless Claude asked for longer when launching it
              (2 h at most). Shows the time left on each command of the background bar.{" "}
              <strong>Off by default.</strong> A command stopped this way is always reported in
              the thread, whatever this setting.
            </>
          }
          checked={showBashTimeLeft}
          onChange={(v) => set({ showBashTimeLeft: v })}
          label="Show time left on background commands"
        />
        <ToggleRow
          title="Service logos on MCP steps"
          hint={
            <>
              Gives a call to a well-known service — <strong>Gmail</strong>,{" "}
              <strong>Google Calendar</strong>, <strong>Drive</strong>, <strong>Qonto</strong>,{" "}
              <strong>Playwright</strong>, <strong>GitHub</strong>, <strong>Notion</strong>… — that
              service&apos;s logo instead of the generic plug, and its name in place of the
              connector&apos;s spelling (<strong>&quot;Gmail · 3 tools&quot;</strong> rather than
              &quot;claude ai Gmail · 3 tools&quot;). <strong>On by default.</strong> The logos ship
              with the app: nothing is fetched. Off → those steps look as they did before.
            </>
          }
          checked={mcpServiceLogos}
          onChange={(v) => set({ mcpServiceLogos: v })}
          label="Show service logos on MCP steps"
        />
      </SettingsGroup>

      <SettingsGroup title="Navigation & controls" icon="list">
        <ToggleRow
          title="Preview of the last sent message"
          hint={
            <>
              Pins a <strong>floating</strong> preview of the last message you sent to the top of the
              conversation (the message itself if short, otherwise a brief summary) — the same one
              shown on the Flight Deck. Clicking it <strong>scrolls</strong> to the message.{" "}
              <strong>On by default.</strong>
            </>
          }
          checked={showLastMessagePreview}
          onChange={(v) => set({ showLastMessagePreview: v })}
          label="Preview of the last sent message"
        />
        <ToggleRow
          title="Message minimap"
          hint={
            <>
              Adds a compact block of thin marks at the <strong>right edge</strong> of the
              conversation — one per message you sent. <strong>Hovering</strong> one previews that
              message, <strong>clicking</strong> it scrolls to it, and the mark of the message
              you're reading stays lit. The whole conversation always fits: on a long thread the
              marks tighten instead of scrolling. <strong>On by default</strong>; hidden below two
              messages.
            </>
          }
          checked={messageMinimap}
          onChange={(v) => set({ messageMinimap: v })}
          label="Show the message minimap"
        />
        {messageMinimap ? (
          <div className={styles.modeBlock}>
            <div className={styles.ttitle}>Minimap hover</div>
            <OptionCardRail
              options={MINIMAP_HOVER_MODES}
              selected={minimapHoverMode}
              onSelect={(id) => set({ minimapHoverMode: id })}
              ariaLabel="Message minimap hover preview"
            />
            <div className={styles.note}>
              Summaries are the ones already generated when each message was sent, and are kept
              from one run to the next. Messages that never got one — short messages and slash
              commands, where the text is already its own summary — show their first line.
            </div>
          </div>
        ) : null}
        <ToggleRow
          title="Message controls"
          hint={
            <>
              Shows controls on hover over messages (yours and Claude's):
              <strong> "resume from here"</strong> (rewinds the conversation to that point) and
              <strong> "fork"</strong> (branches a new conversation from that point).{" "}
              <strong>On by default.</strong>
            </>
          }
          checked={messageControls}
          onChange={(v) => set({ messageControls: v })}
          label="Show message controls"
        />
        <ToggleRow
          title="Clickable filename on Read/Write rows"
          hint={
            <>
              On a <strong>Read/Write/Edit</strong> row, makes the filename{" "}
              <strong>open the file</strong> instead of just expanding the row.{" "}
              <strong>On by default.</strong> Off → the row only expands; the file stays one click
              away from the filename above its snippet. Paths elsewhere (text, links, snippet
              headers) are always clickable.
            </>
          }
          checked={clickableFileMentions}
          onChange={(v) => set({ clickableFileMentions: v })}
          label="Make the filename on Read/Write rows clickable"
        />
      </SettingsGroup>

      <SettingsGroup title="Side panel" icon="sidebar">
        <ToggleRow
          title="Conversation side panel"
          hint={
            <>
              Gathers the conversation's <strong>state</strong> — its TOSSE task, goal, todo
              list, artifacts, stream and worktree — into a panel at the <strong>right</strong>,
              so the header only holds actions. Open or close it with its header button or{" "}
              <strong>{chordLabel(CONVERSATION_PANEL_CHORD)}</strong>; while it is closed, a one-line goal and todo summary stays
              above the composer. Off → the previous layout: those chips in the header and the
              composer, the todo list above the composer. <strong>On by default.</strong>
            </>
          }
          checked={conversationSidePanel}
          onChange={(v) => set({ conversationSidePanel: v })}
          label="Show the conversation side panel"
        />
        <ToggleRow
          title="Side panel fits its content"
          hint={
            <>
              The conversation panel sits at the <strong>top right</strong>, only as tall as what
              it holds, and <strong>grows</strong> — animated — when a TOSSE task, a goal, todos
              or an artifact show up (and shrinks when they go). Past the bottom of the window it
              scrolls. Off → a full-height column. <strong>Off by default.</strong>
              {conversationSidePanel ? null : (
                <> It shapes the conversation panel, so turn that on first.</>
              )}
            </>
          }
          checked={sidePanelFitContent}
          onChange={(v) => set({ sidePanelFitContent: v })}
          label="Fit the conversation panel to its content"
          disabled={!conversationSidePanel}
        />
        <ToggleRow
          title="Conversation panel widgets"
          hint={
            <>
              Choose what the conversation panel shows — its task, goal, todo list, artifacts,
              linked conversations, stats, context, git status, plan usage, the{" "}
              <strong>telemetry deck</strong>, and the stream, worktree and machine rows at the
              bottom — in what order, and whether its sections fold. Opens the panel's{" "}
              <strong>Customize</strong> view (also its header button), with presets from{" "}
              <strong>Essentials</strong> (the default) to <strong>Cockpit</strong>. A widget
              switched off gives its old place back (the header chip, the composer chip, the todo
              bar).
              {/* The reason goes in the text, not a tooltip: a disabled control never shows one. */}
              {!conversationSidePanel ? (
                <> It needs the conversation panel, so turn that on first.</>
              ) : !activeConvId ? (
                <> Open a conversation first.</>
              ) : null}
            </>
          }
          control={
            <button
              type="button"
              className={`${styles.btn} ${styles.ghost}`}
              disabled={!conversationSidePanel || !activeConvId}
              onClick={() => {
                if (!activeConvId) return;
                // Into the conversation (which also closes Settings), its panel open, in its
                // customize view.
                useEditorStore.getState().setConvPanelOpen(true);
                useSidePanelLayout.getState().setCustomizing(true);
                openConversationAt(activeConvId, null);
              }}
            >
              Customize…
            </button>
          }
        />
      </SettingsGroup>

      <SettingsGroup title="Artifacts" icon="artifact">
        <ToggleRow
          title="Show hosted artifacts in Flight Deck"
          hint={
            <>
              Opens an artifact&apos;s <strong>claude.ai page</strong> in the side panel instead of
              the browser — the only way to see a <strong>Claude Design</strong> (or any other
              typed) artifact in the app, and the fallback when an artifact&apos;s local file is
              gone. The first time, sign in to claude.ai inside the panel.{" "}
              <strong>On by default.</strong> Off → those open in the browser; HTML/Markdown
              artifacts with a local file still preview in the app.
            </>
          }
          checked={artifactsInApp}
          onChange={(v) => set({ artifactsInApp: v })}
          label="Show claude.ai-hosted artifacts in the side panel"
        />
        <ToggleRow
          title="Hide the conversation panel while previewing an artifact"
          hint={
            <>
              Puts the <strong>conversation panel</strong> away while an artifact preview is open,
              and brings it back when you close the preview — side by side they leave the thread a
              sliver. <strong>On by default.</strong> It only ever hides a panel that was already
              on screen, so an artifact never opens one you had closed. Off → both stay up.
            </>
          }
          checked={artifactHidesSidePanel}
          onChange={(v) => set({ artifactHidesSidePanel: v })}
          label="Hide the conversation panel while an artifact is open"
        />
      </SettingsGroup>

    </>
  );
}

/** The "Motion" card of Display → Appearance: the optional animations, each of which the
 *  system's "reduce motion" always overrides. */
function MotionPrefs() {
  const flightdeckModalZoom = useDisplay((s) => s.flightdeckModalZoom);
  const panelAnimations = useDisplay((s) => s.panelAnimations);
  const conversationAnimations = useDisplay((s) => s.conversationAnimations);
  const titleBarAnimations = useDisplay((s) => s.titleBarAnimations);
  const set = useDisplay((s) => s.set);
  return (
    <>
      <SettingsGroup title="Motion" icon="play">
        <ToggleRow
          title="Zoom when opening a card"
          hint={
            <>
              On the Flight Deck, opening a card makes the conversation{" "}
              <strong>grow out of that card</strong> and shrink back into it when closed — like
              Finder's Quick Look. <strong>On by default</strong> (about a fifth of a second).
              Off → the conversation appears and disappears instantly. Your system's{" "}
              <strong>"reduce motion"</strong> setting always wins over this.
            </>
          }
          checked={flightdeckModalZoom}
          onChange={(v) => set({ flightdeckModalZoom: v })}
          label="Zoom the conversation out of its card"
        />
        <ToggleRow
          title="Slide side panels open"
          hint={
            <>
              A side panel <strong>pushes its way in</strong> from the edge and the view beside
              it gives way over the same fraction of a second, instead of the layout jumping in
              one frame. Covers the conversation's <strong>editor, terminal, artifact viewer</strong>{" "}
              and task panel, and the <strong>Tasks</strong> view's panel.{" "}
              <strong>On by default</strong> (about a fifth of a second). The panel's contents
              are held at their final size while it travels, so nothing inside re-lays-out on the
              way. Off → panels appear and disappear instantly. Your system's{" "}
              <strong>"reduce motion"</strong> setting always wins over this.
            </>
          }
          checked={panelAnimations}
          onChange={(v) => set({ panelAnimations: v })}
          label="Animate side panels opening and closing"
        />
        <ToggleRow
          title="Animate the conversation"
          hint={
            <>
              A tool section or work block <strong>opens and closes as a movement</strong> rather
              than a cut, and in <strong>clean output</strong> a finished step{" "}
              <strong>slides up into the work block</strong> instead of being swapped between the
              two in one frame. <strong>On by default</strong> (about a tenth of a second).
              Unlike the side panels, this one plays on <strong>every turn</strong>, right where
              you are reading. Off → the thread jumps between states as it did before. Your
              system's <strong>"reduce motion"</strong> setting always wins over this.
            </>
          }
          checked={conversationAnimations}
          onChange={(v) => set({ conversationAnimations: v })}
          label="Animate work folding and unfolding"
        />
        <ToggleRow
          title="Animate the title bar"
          hint={
            <>
              The underline under the current view <strong>slides to the tab you pick</strong>,
              a panel button's <strong>open dot grows in and out</strong>, and the system
              switches give under the click. <strong>On by default</strong> (under a fifth of a
              second). Off → the bar changes state in one frame. Your system's{" "}
              <strong>"reduce motion"</strong> setting always wins over this.
            </>
          }
          checked={titleBarAnimations}
          onChange={(v) => set({ titleBarAnimations: v })}
          label="Animate the title bar"
        />
      </SettingsGroup>
    </>
  );
}

/** The zoom control of the "Interface zoom" row: −, the current percentage, +, and a Reset
 *  back to 100%. Steps through the shared {@link ZOOM_STEPS} ladder, so clicking here and
 *  pressing ⌘+ land on exactly the same levels.
 *
 *  Reset stays in place (disabled at 100%) rather than appearing only when zoomed: a button
 *  that comes and goes would shift the row's layout on every step. The −/+ buttons disable at
 *  the ends of the ladder for the same reason — the state is visible in the percentage next
 *  to them, so nothing needs a tooltip a disabled control could never show. */
function ZoomStepper({ zoom, onChange }: { zoom: number; onChange: (next: number) => void }) {
  const atMin = zoom <= MIN_ZOOM;
  const atMax = zoom >= MAX_ZOOM;
  return (
    <div className={styles.zoomCtl}>
      <button
        type="button"
        className={styles.zoomBtn}
        onClick={() => onChange(prevZoom(zoom))}
        disabled={atMin}
        aria-label="Zoom out"
      >
        −
      </button>
      <span className={styles.zoomVal} aria-live="polite">
        {formatZoom(zoom)}
      </span>
      <button
        type="button"
        className={styles.zoomBtn}
        onClick={() => onChange(nextZoom(zoom))}
        disabled={atMax}
        aria-label="Zoom in"
      >
        +
      </button>
      <button
        type="button"
        className={styles.zoomReset}
        onClick={() => onChange(DEFAULT_ZOOM)}
        disabled={zoom === DEFAULT_ZOOM}
      >
        Reset
      </button>
    </div>
  );
}

/** The conversation width's − / value / + / Reset — the zoom stepper's shape and styles, one
 *  {@link READING_WIDTH_STEP} per click (the store snaps anything else onto that grid). */
function WidthStepper({ width, onChange }: { width: number; onChange: (next: number) => void }) {
  return (
    <div className={styles.zoomCtl}>
      <button
        type="button"
        className={styles.zoomBtn}
        onClick={() => onChange(width - READING_WIDTH_STEP)}
        disabled={width <= MIN_READING_WIDTH}
        aria-label="Narrower"
      >
        −
      </button>
      <span className={`${styles.zoomVal} ${styles.widthVal}`} aria-live="polite">
        {width} px
      </span>
      <button
        type="button"
        className={styles.zoomBtn}
        onClick={() => onChange(width + READING_WIDTH_STEP)}
        disabled={width >= MAX_READING_WIDTH}
        aria-label="Wider"
      >
        +
      </button>
      <button
        type="button"
        className={styles.zoomReset}
        onClick={() => onChange(DEFAULT_READING_WIDTH)}
        disabled={width === DEFAULT_READING_WIDTH}
      >
        Reset
      </button>
    </div>
  );
}

/** Ordering prefs (Display → Order), split so each surface is its own clear section:
 *  the conversation sidebar, the Flight Deck, then whether they share one order. Each toggle
 *  turns the AUTOMATIC reorder on/off for one surface + level. Off = a frozen drag-and-drop
 *  order that never reshuffles on its own (drag a conversation/card anywhere; repos/swimlanes
 *  by their header). New items still appear on top; the order survives quit/relaunch. */
function OrderingPrefs() {
  const autoSidebarConvs = useDisplay((s) => s.autoOrderSidebarConvs);
  const autoSidebarRepos = useDisplay((s) => s.autoOrderSidebarRepos);
  const autoFleetConvs = useDisplay((s) => s.autoOrderFleetConvs);
  const autoFleetRepos = useDisplay((s) => s.autoOrderFleetRepos);
  const sharedOrder = useDisplay((s) => s.sharedManualOrder);
  const set = useDisplay((s) => s.set);
  return (
    <>
      <SettingsGroup title="Conversation order" icon="chat">
        <ToggleRow
          title="Conversations"
          hint={
            <>
              On → most recently active first. Off → the order you set by <strong>dragging</strong>{" "}
              a conversation (anywhere on its row); it never reshuffles on its own and new
              conversations appear on top. <strong>On by default.</strong>
            </>
          }
          checked={autoSidebarConvs}
          onChange={(v) => set({ autoOrderSidebarConvs: v })}
          label="Auto-order sidebar conversations by recency"
        />
        <ToggleRow
          title="Repositories"
          hint={
            <>
              On → by most recent activity. Off → <strong>drag</strong> repositories (by their
              header) into a fixed order. <strong>On by default.</strong>
            </>
          }
          checked={autoSidebarRepos}
          onChange={(v) => set({ autoOrderSidebarRepos: v })}
          label="Auto-order sidebar repositories by recency"
        />
      </SettingsGroup>

      <SettingsGroup title="Flight Deck order" icon="grid">
        <ToggleRow
          title="Cards"
          hint={
            <>
              On → attention first (<strong>status then recency</strong>). Off → the fixed order
              you set by <strong>dragging</strong> a card (anywhere on it); even a card needing
              attention stays put and new ones appear at the start. <strong>On by default.</strong>
            </>
          }
          checked={autoFleetConvs}
          onChange={(v) => set({ autoOrderFleetConvs: v })}
          label="Auto-order Flight Deck cards by status"
        />
        <ToggleRow
          title="Swimlanes"
          hint={
            <>
              On → attention first. Off → <strong>drag</strong> swimlanes (by their header) into a
              fixed order. <strong>On by default.</strong>
            </>
          }
          checked={autoFleetRepos}
          onChange={(v) => set({ autoOrderFleetRepos: v })}
          label="Auto-order Flight Deck swimlanes by status"
        />
      </SettingsGroup>

      <SettingsGroup title="Shared order" icon="link">
        <ToggleRow
          title="Share order between the two views"
          hint={
            <>
              On → the sidebar and the Flight Deck use the <strong>same</strong> manual order
              (dragging in one reorders the other). Off → each view keeps its own arrangement. Only
              affects levels set to manual. <strong>On by default.</strong>
            </>
          }
          checked={sharedOrder}
          onChange={(v) => set({ sharedManualOrder: v })}
          label="Share manual order across sidebar and Flight Deck"
        />
      </SettingsGroup>
    </>
  );
}

/** The timing toggles — one per family of time shown in the conversation, so each can be
 *  hidden on its own. All on by default (see store/display DEFAULTS). */
function TimingPrefs() {
  const showTurnDuration = useDisplay((s) => s.showTurnDuration);
  const showModelTime = useDisplay((s) => s.showModelTime);
  const showThinkingTime = useDisplay((s) => s.showThinkingTime);
  const showToolTime = useDisplay((s) => s.showToolTime);
  const sidebarRowTimer = useDisplay((s) => s.sidebarRowTimer);
  const showUsagePace = useDisplay((s) => s.showUsagePace);
  const set = useDisplay((s) => s.set);
  return (
    <SettingsGroup title="Durations & timing" icon="clock">
      <ToggleRow
        title="Time on sidebar rows"
        hint={
          <>
            On a conversation's row in the sidebar, next to the working dots: a{" "}
            <strong>live counter</strong> while the agent works, then the time{" "}
            <strong>frozen</strong> on how long the turn took once it stops on a state
            (ready to review, a question, an error). Off → the dots alone.{" "}
            <strong>On by default.</strong>
          </>
        }
        checked={sidebarRowTimer}
        onChange={(v) => set({ sidebarRowTimer: v })}
        label="Show the time on conversation rows"
      />
      <ToggleRow
        title="Turn duration"
        hint={
          <>
            Under each answer, the <strong>time since your message</strong> — and, when
            background tasks outlive the answer, a live counter until they finish, then the{" "}
            <strong>total</strong>. Plus a <strong>live counter</strong> while the agent works
            past 40&nbsp;s. <strong>On by default.</strong>
          </>
        }
        checked={showTurnDuration}
        onChange={(v) => set({ showTurnDuration: v })}
        label="Show turn duration"
      />
      <ToggleRow
        title="Model time"
        hint={
          <>
            Next to the turn duration, the <strong>time spent on the model side</strong>{" "}
            ("· 18s model"). Visible only if "Turn duration" is on.{" "}
            <strong>On by default.</strong>
          </>
        }
        checked={showModelTime}
        onChange={(v) => set({ showModelTime: v })}
        label="Show model time"
      />
      <ToggleRow
        title="Thinking time"
        hint={
          <>
            On each thinking block, the time spent thinking — a{" "}
            <strong>live counter</strong> during thinking, then frozen.{" "}
            <strong>On by default.</strong>
          </>
        }
        checked={showThinkingTime}
        onChange={(v) => set({ showThinkingTime: v })}
        label="Show thinking time"
      />
      <ToggleRow
        title="Tool time"
        hint={
          <>
            On each tool (Read, Bash, Edit…), its <strong>run time</strong> — a
            live counter while it runs, then frozen.{" "}
            <strong>On by default.</strong>
          </>
        }
        checked={showToolTime}
        onChange={(v) => set({ showToolTime: v })}
        label="Show tool time"
      />
      <ToggleRow
        title="Weekly delta on plan usage"
        hint={
          <>
            On the <strong>weekly</strong> limit (context popover, the panel&rsquo;s Plan usage,
            Accounts): a marker where an <strong>even spend</strong> of the week would be now, and
            the gap in points. <em>Δ −8 pts</em> (green) = below it, budget to spare;{" "}
            <em>Δ +12 pts</em> (red) = at this rate the week fills before it resets.{" "}
            <strong>On by default.</strong>
          </>
        }
        checked={showUsagePace}
        onChange={(v) => set({ showUsagePace: v })}
        label="Show the weekly delta on plan usage"
      />
    </SettingsGroup>
  );
}

/** The two independent toggles for the "Fleet readout" banner — the adaptive stage
 *  counts ("N Running · N Review · …") across the whole fleet. One controls the wide
 *  bar at the top of the FlightDeck, the other the compact box at the bottom of the
 *  conversation sidebar; they're deliberately separate so either surface can be hidden
 *  on its own. Both on by default (see store/display DEFAULTS). */
function FleetBannerPrefs() {
  const flightDeck = useDisplay((s) => s.fleetBannerFlightDeck);
  const conversation = useDisplay((s) => s.fleetBannerConversation);
  const set = useDisplay((s) => s.set);
  return (
    <SettingsGroup title="Fleet banner" icon="grid">
      <ToggleRow
        title="Show in the Flight Deck"
        hint="The fleet readout (Running · Review · Need Attention · Idle) at the top of the Flight Deck."
        checked={flightDeck}
        onChange={(v) => set({ fleetBannerFlightDeck: v })}
        label="Fleet banner in the Flight Deck"
      />
      <ToggleRow
        title="Show in the Conversation"
        hint="The same readout, in a compact version, at the bottom of the conversation sidebar."
        checked={conversation}
        onChange={(v) => set({ fleetBannerConversation: v })}
        label="Fleet banner in the Conversation"
      />
    </SettingsGroup>
  );
}

/** Background-task behaviour toggles. Today: re-alert at a clean turn end when the sole
 *  background work still running is a background Bash command (see store/display
 *  `alertOnBackgroundBash`). Off by default — a lone background Bash command otherwise stays
 *  in the silent green `backgrounding` state like every other background tool. */
function BackgroundTaskPrefs() {
  const alertOnBackgroundBash = useDisplay((s) => s.alertOnBackgroundBash);
  const set = useDisplay((s) => s.set);
  return (
    <SettingsGroup title="Background tasks" icon="term">
      <ToggleRow
        title="Alert for background shell commands"
        hint={
          <>
            At the end of a turn, if the <strong>only</strong> background task still running is a
            Bash command launched in the background, fires a notification and moves the conversation
            to <strong>"to review"</strong> (blue) instead of the silent green state. Once the
            conversation is marked as seen, it returns to green "background task" while the command
            runs. Sub-agents and workflows keep the green state.{" "}
            <strong>Off by default.</strong>
          </>
        }
        checked={alertOnBackgroundBash}
        onChange={(v) => set({ alertOnBackgroundBash: v })}
        label="Alert for background shell commands"
      />
    </SettingsGroup>
  );
}

/** The first `claude` that honours `permissions.denyInsteadOfPrompting`. */
const DENY_INSTEAD_MIN_CLI = "2.1.319";

/** Permission prefs (Claude Code → Behavior): unlock "Bypass permissions" as a mode a
 *  conversation may be switched to. The unlock is a SPAWN flag
 *  (`--allow-dangerously-skip-permissions`), so it only reaches sessions started after
 *  it — the composer's menu says so when a running session can't honour it.
 *
 *  Turning it off demotes every conversation still in Bypass back to Default, live ones
 *  included: withdrawing the permission has to bite immediately, not at the next spawn. */
function PermissionPrefs() {
  const allowBypass = usePermissionPrefs((s) => s.allowBypassPermissions);
  const denyInstead = usePermissionPrefs((s) => s.denyInsteadOfPrompting);
  const set = usePermissionPrefs((s) => s.set);
  const installedCli = useClaudeCliUpdate((s) => s.status?.installed_version ?? null);
  // An older `claude` ignores the setting, so the switch would promise something it can't do.
  const denyUnsupported = !!installedCli && cliAtLeast(installedCli, DENY_INSTEAD_MIN_CLI) === false;
  return (
    <SettingsGroup title="Permissions" icon="shield">
      <ToggleRow
        title="Allow Bypass permissions mode"
        hint={
          <>
            Makes <strong>Bypass permissions</strong> selectable in a conversation's permission
            menu. In that mode the agent runs every tool — edits, shell commands, network calls —{" "}
            <strong>without ever asking</strong>. Unlocking is not enabling: nothing changes until
            a conversation is explicitly switched to it, and only conversations started afterwards
            can use it (restart a running one). Turning this back off returns every conversation
            still in Bypass to <strong>Default</strong> right away. <strong>Off by default.</strong>
          </>
        }
        checked={allowBypass}
        onChange={(v) => {
          set({ allowBypassPermissions: v });
          if (!v) demoteBypassConversations();
        }}
        label="Allow Bypass permissions mode"
      />
      <ToggleRow
        title="Refuse tools instead of asking"
        hint={
          <>
            A tool call that would need your approval is <strong>refused at once</strong> and the
            agent carries on, so a run never sits waiting for you. No approval cards appear
            anywhere, phone and voice included. Claude also{" "}
            <strong>can't ask you questions or use plan mode</strong>, and an MCP server's request
            for input is cancelled. Allow rules and the permission mode still decide first. Only
            conversations started afterwards are affected (restart a running one).{" "}
            <strong>Off by default.</strong>
            {denyUnsupported
              ? ` Needs Claude Code ${DENY_INSTEAD_MIN_CLI} or later; this Mac runs ${installedCli}.`
              : null}
          </>
        }
        checked={denyInstead}
        onChange={(v) => set({ denyInsteadOfPrompting: v })}
        disabled={denyUnsupported && !denyInstead}
        label="Refuse tools instead of asking"
      />
    </SettingsGroup>
  );
}

/** Long-running work (Claude Code → Behavior): let a long MCP tool call — or a job the MCP
 *  server runs as a task — and a long sub-agent move to the background instead of holding the
 *  turn. A SPAWN setting (`CLAUDE_AUTO_BACKGROUND_TASKS` in the `--settings` token), so it
 *  reaches conversations started afterwards. The CLI ties sub-agents and MCP calls to the one
 *  variable: the hint says both, so turning it on never surprises. */
function LongRunningWorkPrefs() {
  const autoBackground = usePermissionPrefs((s) => s.autoBackgroundTasks);
  const set = usePermissionPrefs((s) => s.set);
  return (
    <SettingsGroup title="Long-running work" icon="clock">
      <ToggleRow
        title="Move long tasks to the background"
        hint={
          <>
            An <strong>MCP tool call</strong> still running after 2 minutes — or a job the MCP
            server runs as a task — moves to the background, so the agent keeps working instead of
            waiting. It shows above the composer with the server's progress and a Stop button, and
            the agent picks up its result when it ends. A <strong>sub-agent</strong> still running
            after about 2 minutes moves to the background the same way (Claude Code ties the two
            together). Only conversations started afterwards are affected (restart a running
            one). <strong>Off by default.</strong>
          </>
        }
        checked={autoBackground}
        onChange={(v) => set({ autoBackgroundTasks: v })}
        label="Move long tasks to the background"
      />
    </SettingsGroup>
  );
}

/** The first `claude` with Code Mode. */
const CODE_MODE_MIN_CLI = "2.1.323";

/** Code Mode (Claude Code → Behavior, experimental): start NEW conversations in the CLI's mode
 *  where Claude writes JavaScript that makes several tool calls in one step. Read at a fresh
 *  spawn only — the mode is fixed by a session's first run (the core follows the transcript on
 *  a resume), so turning it on or off never touches a conversation that already ran. */
function CodeModePrefs() {
  const codeMode = usePermissionPrefs((s) => s.codeMode);
  const set = usePermissionPrefs((s) => s.set);
  const installedCli = useClaudeCliUpdate((s) => s.status?.installed_version ?? null);
  // An older `claude` has no Code Mode: the switch would promise something it can't do.
  const unsupported = !!installedCli && cliAtLeast(installedCli, CODE_MODE_MIN_CLI) === false;
  return (
    <SettingsGroup title="Code Mode (experimental)" icon="code">
      <ToggleRow
        title="Start new conversations in Code Mode"
        hint={
          <>
            Claude writes <strong>JavaScript that makes several tool calls in one step</strong>{" "}
            (search, filter, edit, run the tests) instead of one call at a time. You still see each
            call and approve it as usual. A conversation keeps the mode it started in for its whole
            life, so this only affects conversations started afterwards, on this Mac. Needs Opus,
            Sonnet or Haiku 5.5, or Fable 5.2. In Code Mode there is{" "}
            <strong>no remote control and no Artifact tool</strong>, and Claude Code may change or
            remove the mode in any release. <strong>Off by default.</strong>
            {unsupported ? ` Needs Claude Code ${CODE_MODE_MIN_CLI} or later; this Mac runs ${installedCli}.` : null}
          </>
        }
        checked={codeMode}
        onChange={(v) => set({ codeMode: v })}
        disabled={unsupported && !codeMode}
        label="Start new conversations in Code Mode"
      />
    </SettingsGroup>
  );
}

/** The battery-floor choices (%), coarse on purpose: the policy has a 5-point re-arm margin. */
const BATTERY_FLOOR_STEPS = Array.from(
  { length: (BATTERY_FLOOR_MAX - BATTERY_FLOOR_MIN) / 5 + 1 },
  (_, i) => BATTERY_FLOOR_MIN + i * 5,
);

/** Caffeinate prefs (General → System): arm/disarm "keep the Mac awake" (same store as the
 *  title-bar coffee button), pick the mode, and — for the closed-lid modes — install the
 *  one-time admin authorization and set the battery floor. The mode cards spell out what each
 *  mode actually does, since the labels alone aren't self-explanatory; the closed-lid cards
 *  stay greyed WITH the reason until the authorization is in place (a mode the app cannot
 *  deliver is never offered as if it could). The authorization row shows the REAL state read
 *  from the OS, never the intent. */
function CaffeinatePrefs() {
  const enabled = useCaffeinate((s) => s.enabled);
  const mode = useCaffeinate((s) => s.mode);
  const batteryFloor = useCaffeinate((s) => s.batteryFloor);
  const set = useCaffeinate((s) => s.set);
  const toggle = useCaffeinate((s) => s.toggleEnabled);
  const status = useSleepLock((s) => s.status);
  const lastError = useSleepLock((s) => s.lastError);
  const power = useSleepLock((s) => s.power);
  const powerError = useSleepLock((s) => s.powerError);
  const refresh = useSleepLock((s) => s.refresh);
  const [busy, setBusy] = useState<"install" | "remove" | null>(null);
  const keepAwakeUnavailable = useKeepAwakeUnavailable();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // A platform with no keep-awake at all (Linux, for now): one greyed switch that says why,
  // and none of the mode / authorization / battery controls, which could only mislead.
  if (keepAwakeUnavailable) {
    return (
      <SettingsGroup title="Caffeinate" icon="coffee">
        <ToggleRow
          title={`Keep the ${MACHINE} awake`}
          hint={keepAwakeUnavailable}
          checked={false}
          onChange={() => {}}
          label="Caffeinate"
          disabled
        />
      </SettingsGroup>
    );
  }

  const lidOk = lidModesAvailable(status);
  const lidReason = lidModesBlockedReason(status);
  const options = CAFFEINATE_MODES.map((id) => {
    const meta = CAFFEINATE_MODE_META[id];
    return {
      id,
      label: meta.label,
      desc: meta.desc,
      icon: meta.icon,
      warning: meta.warning,
      disabled: meta.lid && !lidOk,
      reason: meta.lid && !lidOk ? lidReason : null,
    };
  });

  const runGrant = async (kind: "install" | "remove") => {
    setBusy(kind);
    // Removing the authorization while a closed-lid mode is picked would leave a mode the app
    // can no longer deliver: drop to its open-lid twin FIRST, so the flag is released through
    // the normal path while the sheet is still open (arming is refused meanwhile anyway).
    if (kind === "remove" && resistsLid(mode)) set({ mode: openLidTwin(mode) });
    try {
      const res =
        kind === "install" ? await commands.installSleepLockGrant() : await commands.removeSleepLockGrant();
      const lock = useSleepLock.getState();
      if (res.status === "ok") {
        lock.setStatus(res.data);
        lock.setError(null);
        // Removing the authorization while a closed-lid mode is picked would leave a mode
        // the app can no longer deliver: fall back to its open-lid twin.
      } else {
        lock.setError(res.error);
      }
    } finally {
      setBusy(null);
    }
  };

  const stale = sleepLockStale(status);
  const grantState = !status ? (
    <>Checking…</>
  ) : !status.supported ? (
    <>Not available: closed-lid modes need macOS.</>
  ) : status.granted ? (
    <>
      <strong>Installed</strong> for <span className={styles.mono}>{status.user}</span>.
      {status.system_sleep_disabled
        ? status.owned
          ? " Sleep is disabled system-wide right now (by Flight Deck)."
          : " Sleep is disabled system-wide right now — set outside Flight Deck, left untouched."
        : " Sleep is enabled right now."}
    </>
  ) : (
    <>
      <strong>Not installed.</strong>
      {status.probe_error ? ` Couldn't check: ${status.probe_error}` : ""}
    </>
  );

  return (
    <SettingsGroup title="Caffeinate" icon="coffee">
      <ToggleRow
        title={`Keep the ${MACHINE} awake`}
        hint={
          <>
            Prevents the {MACHINE} from sleeping while agents work (long or background runs) and for
            Scheduled Tasks. The screen may still turn off or lock — only the machine stays awake.
            Same switch as the <strong>coffee button</strong> in the title bar.{" "}
            <strong>Off by default.</strong>
          </>
        }
        checked={enabled}
        onChange={() => toggle()}
        label="Caffeinate"
      />
      <div className={styles.modeBlock}>
        <div className={styles.ttitle}>Mode</div>
        <OptionCardRail
          options={options}
          selected={mode}
          onSelect={(id) => set({ mode: id })}
          ariaLabel="Caffeinate mode"
        />
        <div className={styles.note}>
          Light and Hard hold a <span className={styles.mono}>caffeinate</span> assertion: no idle
          sleep, but macOS still sleeps when the <strong>lid closes</strong>. Night Watch and
          Insomnia disable sleep <strong>system-wide</strong> instead (the Apple-menu Sleep item
          greys out too) — the only switch macOS honours with the lid shut. They need the
          authorization below, and they pause under the battery floor.
        </div>
      </div>
      <ToggleRow
        title="Closed-lid authorization"
        hint={
          <>
            Disabling sleep system-wide needs root. Rather than ask for your password at every
            toggle, a one-time rule lets your account run <strong>exactly these two commands</strong>{" "}
            without a password — nothing else, no wildcard:
            <div className={styles.mono} style={{ margin: "6px 0", whiteSpace: "normal", wordBreak: "break-all" }}>
              {status?.sudoers_line || "<user> ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0, /usr/bin/pmset -a disablesleep 1"}
            </div>
            written to <span className={styles.mono}>{status?.sudoers_path ?? "/etc/sudoers.d/flightdeck"}</span>.
            macOS asks for your admin password once to install it, and once to remove it. Sleep
            is always re-enabled when Flight Deck quits, if it crashes (a watchdog process does
            it), and at launch if a previous run died with it disabled. The rule stays if you
            delete the app — remove it here first.
            <div style={{ marginTop: 6 }}>{grantState}</div>
            {stale ? (
              <div className={styles.dangerText}>
                ⚠️ Sleep is still disabled from a previous run and the authorization is gone — install
                it again, or run <span className={styles.mono}>sudo pmset -a disablesleep 0</span>.
              </div>
            ) : null}
            {status?.reconcile_error && !stale ? (
              <div className={styles.dangerText}>
                ⚠️ Sleep was left disabled by a previous run and couldn't be re-enabled at launch
                ({status.reconcile_error}) — retrying every 30 s.
              </div>
            ) : null}
            {lastError ? <div className={styles.dangerText}>⚠️ {lastError}</div> : null}
          </>
        }
        control={
          status?.granted ? (
            <button
              type="button"
              className={styles.btn}
              disabled={busy !== null || !status.supported}
              onClick={() => void runGrant("remove")}
            >
              {busy === "remove" ? "Removing…" : "Remove"}
            </button>
          ) : (
            <button
              type="button"
              className={styles.btn}
              disabled={busy !== null || !status || !status.supported}
              onClick={() => void runGrant("install")}
            >
              {busy === "install" ? "Waiting for the password…" : "Install"}
            </button>
          )
        }
      />
      <ToggleRow
        title="Battery floor"
        hint={
          <>
            On battery, a closed-lid mode stops disabling sleep at or under this charge (the Mac is
            then only kept awake as Light / Hard would, lid open) and re-arms 5 points above it, or
            as soon as it is plugged in. Night Watch and Insomnia only.
            {power
              ? ` Now: ${power.percent != null ? `${power.percent}%` : "charge unknown"}, ${power.on_battery ? "on battery" : "on power"}${power.low_power_mode ? ", Low Power Mode" : ""}.`
              : ""}
            {powerError ? (
              <div className={styles.dangerText}>
                ⚠️ Couldn't read the battery ({powerError}) — the floor isn't enforced until a read
                succeeds{power ? "; the charge above is the last good reading" : ""}.
              </div>
            ) : null}
          </>
        }
        control={
          <select
            className={styles.field}
            style={{ width: 90 }}
            value={batteryFloor}
            onChange={(e) => set({ batteryFloor: Number(e.target.value) })}
            aria-label="Battery floor"
          >
            {BATTERY_FLOOR_STEPS.map((n) => (
              <option key={n} value={n}>
                {n} %
              </option>
            ))}
          </select>
        }
      />
    </SettingsGroup>
  );
}
