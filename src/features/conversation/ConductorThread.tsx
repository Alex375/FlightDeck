import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import type {
  BackgroundTaskStatus,
  ConversationItem,
  FileReadError,
  JsonValue,
  NormalizedBlock,
  PermissionRequestPayload,
} from "../../ipc/client";
import { commands } from "../../ipc/client";
import { useAnswerPermission, useCancelQueuedMessage, useSendQueuedNow } from "../../ipc/useCommands";
import { classifyAsk, field } from "../../agent/ask";
import { isElicitation } from "../../agent/elicitation";
import { useActivityLabel, useActivityIsThought, useSubAgentActivity } from "../../store/activity";
import { RollText } from "../../ui/RollText";
import { ActivityOrb, useHeldUntilSwap } from "../../ui/orbs/ActivityOrb";
import { useOrbStateOf } from "../../ui/orbs/useOrbStateOf";
import {
  coalesceCleanRounds,
  noticeFoldKind,
  useConversationStore,
  useError,
  useBackgroundAgentIds,
  useNotice,
  usePendingPermissions,
  useSessionState,
  useSubThread,
  useRunErrored,
  useTimelineRender,
  useToolResult,
  useTurn,
  useTurnResult,
  useRunFooter,
  useRunStartedAt,
  useCompactingSince,
  useThinkingStartedAt,
  useThinkingDuration,
} from "../../store/conversationStore";
import type { RoundMarker, UserTurnImage } from "../../store/types";
import type { RunFooter } from "../../agent/runClock";
import { imageDataUrl } from "./composerAttachments";
import { useConversationsStore, rewindConversation, forkConversation } from "../../store/conversationsStore";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import {
  launchTask,
  useBackgroundTasksStore,
  useLaunchTask,
  useRunningTaskCount,
} from "../../store/backgroundTasksStore";
import {
  fmtDuration,
  isBackgroundAgentInput,
  isWokenRunLive,
  launchAgentId,
  shortModel,
} from "../../agent/subagentMeta";
import { fmtTokens } from "../../store/contextData";
import { Avatar, Dot, Ico, UserMark, type StreamState } from "../../ui/kit";
import {
  AiAvatar,
  ConvKindProvider,
  ConvSignature,
  useConvMachineId,
  useConvServer,
  useConvStreaming,
  useIsCodex,
  useRowIsCodex,
} from "./ConvMark";
import { fileReadErrorText } from "./remoteRead";
import { DossierCard } from "./DossierCard";
import { useNow } from "../../ui/useNow";
import { QuestionCard, QuestionnaireAsk } from "./QuestionnaireAsk";
import { ElicitationAsk } from "./ElicitationAsk";
import { PlanCard } from "./PlanCard";
import { SubAgentTranscript } from "./SubAgentTranscript";
import { ThinkingBlock } from "./ThinkingBlock";
import {
  atomsToSegments,
  atomStillRunning,
  countWorkSteps,
  flattenWork,
  groupBlocks,
  interleaveMarkers,
  isDecisionKind,
  liveVisibleStart,
  runHeader,
  sentMessageIds,
  splitFinalMessage,
  workStepIds,
  type GroupInput,
  type Segment,
  type ToolStep,
} from "./toolGroup";
import { useEffectiveCleanOutput, useDisplay, useThreadLayout } from "../../store/display";
import { RunAxisScope, ThreadLayoutContext, TurnTrace, useLayout } from "./stepTimingViews";
import { QuietMount, SmoothMarkdown, useEnterFlag } from "./smoothReveal";
import { useWorkFold } from "../../store/workFold";
import { NO_SLOTS, exitDelayMs, useWorkExit } from "./cleanExit";
import { LIVE_HOLD_MS, useHeldTrue } from "./useHeldTrue";

/** How long the activity line outlives a drop of "running" (ms) — covers a permission granted
 *  the moment it is asked, a turn the CLI picks back up at once. */
const ACTIVITY_HOLD_MS = 350;
/** How long the activity line takes to close once the run is over (ms). Mirrors the CSS. */
const ACTIVITY_CLOSE_MS = 280;
import { ClaudeWorkBlock, LiveToolStep, ToolSection, useFlightdeckLabelContext } from "./ToolSection";
import { SkillChip, UserText } from "./userText";
import { isCliWake, parseSpecialMessage } from "./specialMessage";
import { parseAgentMessage } from "./agentMessage";
import { SpecialMessageCard } from "./SpecialMessageCard";
import { ErrorBlock, NoticeBlock } from "./noticeView";
import { RemoteLinkLine } from "./RemoteLinkLine";
import { useRemoteLinkView } from "../../agent/useRemoteLinkView";
import { useShallow } from "zustand/react/shallow";
import { LiveSubThread } from "./LiveSubThread";
import { WorkflowCard } from "./WorkflowCard";
import { ArtifactCard } from "./ArtifactCard";
import { AgentMessageSentCard } from "./AgentMessageCards";
import { TosseToolCard, useTosseToolCards } from "./TosseToolCard";
import { resolveTranscriptSource } from "./transcriptSource";
import type { StickToBottom } from "./useStickToBottom";
import styles from "./ConductorThread.module.css";


const EMPTY_BLOCKS: NormalizedBlock[] = [];

/**
 * A stable key for matching a LIVE user turn's text against an on-disk human prompt when
 * locating a rewind/fork target by text (a live turn's front id isn't on disk). MUST mirror
 * the Rust `prompt_match_key` (supervisor/history.rs): a slash command reduces to its command
 * token (so the raw "/foo bar" typed live and the persisted "…<command-name>/foo…" header
 * agree), the image placeholder stays itself, a plain prompt maps to itself. Used both to
 * find the target and to count identical prior prompts (the occurrence disambiguator).
 */
function promptMatchKey(text: string): string {
  const t = text.trim();
  const m = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (m) return m[1].trim();
  if (t.startsWith("/")) return t.split(/\s+/)[0];
  return t;
}

/**
 * Discreet hover controls at the BOTTOM of a conversation message — bare icons (no frame,
 * no background), on both the user's and Claude's messages. Revealed on hover of the parent
 * `.cv-msg` (see conductor-conversation.css). Two actions, each gated INDEPENDENTLY by the
 * caller (the handler is `undefined` → its icon doesn't render):
 *  - rewind ("resume here"): rewind the conversation IN PLACE (destructive, confirmed);
 *  - fork ("fork here"): branch a NEW conversation at this message (non-destructive).
 * Both are hidden entirely when the `messageControls` pref is off, the agent is busy, or the
 * conversation runs on a paired server (its history lives there) — nothing in their place.
 */
function MessageActions({
  onRewind,
  onFork,
  forkBusy,
}: {
  onRewind?: () => void;
  onFork?: () => void;
  /** The fork for this message is in flight — spin its icon and block re-clicks. */
  forkBusy?: boolean;
}) {
  if (!onRewind && !onFork) return null;
  return (
    <div className="cv-msg-actions">
      {onRewind && (
        <button
          type="button"
          className="cv-msg-action"
          title="Resume the conversation from here (rewind)"
          aria-label="Resume the conversation from here"
          onClick={onRewind}
        >
          <Ico name="restart" />
        </button>
      )}
      {onFork && (
        <button
          type="button"
          className={"cv-msg-action" + (forkBusy ? " is-busy" : "")}
          title="Fork a new conversation from here"
          aria-label="Fork a new conversation from here"
          onClick={onFork}
          disabled={forkBusy}
        >
          <Ico name={forkBusy ? "refresh" : "pr"} />
        </button>
      )}
    </div>
  );
}

/** What "Send now" does, said where it is offered: not a Stop, but it may end the current step. */
const SEND_NOW_TITLE =
  "Send this message now instead of waiting — the agent takes it in right away, stopping its current step if it has to";

/** Whether the running binary can deliver a pending message now ("Send now"): a live, not
 *  ended session whose `system/init` advertised it. Codex never does (no command queue). */
function useSendNowAvailable(session: string): boolean {
  return useConversationStore((s) => {
    const state = s.sessions[session]?.state;
    return !!state && !state.ended && state.send_now_available === true;
  });
}

/** A "Send now" in flight, or already accepted by the binary: pressing again would only
 *  re-ask for what is under way. An error frees the control (the message is still pending,
 *  the user may try again). */
function sendNowIsBusy(m: { isPending: boolean; isSuccess: boolean }): boolean {
  return m.isPending || m.isSuccess;
}

export function MsgUser({
  text,
  session,
  turnId,
  queued,
  onCancelQueued,
  onSendNow,
  sendNowBusy,
  images,
  onRewind,
  onFork,
  forkBusy,
  goalAware,
}: {
  text: string;
  /** The live conversation's store key — lets a special card (a sub-agent's report) read the
   *  thread around it. Absent on surfaces outside the live thread. */
  session?: string;
  /** Stamped as `data-user-turn` so the message minimap can scroll to this bubble.
   *  Absent on surfaces that render a user message outside the live thread. */
  turnId?: string;
  queued?: boolean;
  /** When set, offer to drop this still-pending message from the binary's queue. Only
   *  passed for a message we sent in THIS session (a restored or remote turn carries no
   *  wire uuid, and nothing that already ran can be taken out of the queue). */
  onCancelQueued?: () => void;
  /** When set, offer "Send now": deliver this pending message without waiting for the
   *  running turn to reach it. Same reach as `onCancelQueued`, plus a running binary that
   *  advertises the feature (see `useSendQueuedNow`). */
  onSendNow?: () => void;
  /** The "Send now" for this message is in flight or already accepted: the control stays
   *  shown (the badge is still up until the message is taken in) but cannot be pressed twice. */
  sendNowBusy?: boolean;
  images?: UserTurnImage[];
  /** When set, show the rewind hover control on this message. */
  onRewind?: () => void;
  /** When set, show the fork hover control on this message. */
  onFork?: () => void;
  /** The fork on this message is in flight (spin its icon). */
  forkBusy?: boolean;
  /** False on a backend that has no `/goal` command (Codex) — see `UserText`. */
  goalAware?: boolean;
}) {
  // A `<task-notification>` (and other CLI-injected markers) reaches us AS a user turn,
  // but the human didn't type it — render the clean card instead of a raw user bubble.
  // MsgUser is also the disk transcript's bubble (no session there → never an entrance).
  const enter = useEnterFlag(session ?? "");
  const special = parseSpecialMessage(text);
  if (special) return <SpecialMessageCard data={special} queued={queued} session={session} turnId={turnId} />;
  return (
    <div className={"cv-msg cv-user" + (queued ? " is-queued" : "")} data-user-turn={turnId} data-enter={enter ? "" : undefined}>
      <Avatar user><UserMark /></Avatar>
      <div className="cv-bubble">
        {queued ? (
          <span className="cv-queued-tag" title="Sent while the agent is working — will be handled along the way">
            <Ico name="clock" />
            pending
            {/* Only offered while the message is genuinely still droppable: it needs the
                wire uuid that addresses it in the binary's queue (see `onCancelQueued`).
                Removing it here is the EXPLICIT counterpart to the stop button, which
                deliberately leaves queued messages alone and stops the agent instead. */}
            {onSendNow ? (
              <button
                className="cv-queued-now"
                title={SEND_NOW_TITLE}
                aria-label="Send this pending message now"
                onClick={onSendNow}
                disabled={sendNowBusy}
              >
                <Ico name="send" />
                {sendNowBusy ? "sending" : "send now"}
              </button>
            ) : null}
            {onCancelQueued ? (
              <button
                className="cv-queued-del"
                title="Remove this pending message — it hasn't been read yet"
                aria-label="Remove this pending message"
                onClick={onCancelQueued}
              >
                <Ico name="x" />
              </button>
            ) : null}
          </span>
        ) : null}
        {images && images.length ? (
          <div className="cv-user-images">
            {images.map((img, i) => (
              <img
                key={i}
                className="cv-user-image"
                src={imageDataUrl(img)}
                alt={img.name ?? "attached image"}
                title={img.name}
              />
            ))}
          </div>
        ) : null}
        {text.trim() ? <UserText text={text} goalAware={goalAware} /> : null}
        <MessageActions onRewind={onRewind} onFork={onFork} forkBusy={forkBusy} />
      </div>
    </div>
  );
}

/**
 * A message the user injected WHILE Claude was working ("while you were working"), rendered
 * inline inside the assistant round in clean output — a light note, not a full user bubble,
 * so it sits at its chronological place WITHOUT cutting the work fold (see coalesceCleanRounds).
 */
export function InlineUserMarker({ session, turnId }: { session: string; turnId: string }) {
  const turn = useTurn(session, turnId);
  // Read BEFORE the early returns below, so the hook order stays stable. Row-scoped reader:
  // one marker per injected message, and the answer is the same for the whole thread.
  const isCodex = useRowIsCodex(session);
  // Same hook order rule: mount the cancel mutation before any early return. Clean output
  // must offer the SAME drop-this-pending-message affordance as the expanded bubble
  // (MsgUser) — a message injected mid-turn renders ONLY here.
  const cancelQueued = useCancelQueuedMessage(session);
  // …and the same "Send now" as the full bubble, mounted before the early returns too.
  const sendNow = useSendQueuedNow(session);
  const sendNowAvailable = useSendNowAvailable(session);
  const enter = useEnterFlag(session);
  const text = turn?.streamingText ?? "";
  const images = turn?.images;
  const hasImages = !!(images && images.length);
  // Nothing to show only when there is neither text nor a joined image.
  if (!text.trim() && !hasImages) return null;
  // A CLI-injected special message (e.g. a `<task-notification>`) reaches us as a user turn
  // too — render its clean card, exactly like a standalone user turn (MsgUser), never raw XML.
  const special = text.trim() ? parseSpecialMessage(text) : null;
  if (special)
    return (
      <SpecialMessageCard data={special} queued={turn?.queued ?? false} session={session} turnId={turnId} />
    );
  // Mirror MsgUser's affordance: while the message is still QUEUED (not yet delivered to the
  // CLI) show "pending", switching to "Message sent" once the badge clears on delivery.
  const queued = turn?.queued ?? false;
  // Droppable only while it is BOTH still pending and addressable on the wire (our uuid) —
  // exact mirror of MsgUser/TurnRow: a turn restored from disk, typed remotely, or on Codex
  // carries no uuid of ours, and nothing already running can be pulled back out of the queue.
  const wireUuid = queued ? turn?.wireUuid : undefined;
  return (
    // Same `data-user-turn` anchor as a full user bubble: in clean output this IS the
    // message's place in the thread, so the minimap must be able to scroll to it.
    <div className={styles.injectedMsg + " cv-inj"} data-user-turn={turnId} data-pending={queued ? "" : undefined} data-enter={enter ? "" : undefined}>
      <span
        className={styles.injectedMsgTag + " cv-inj-tag"}
        title={
          queued
            ? "Sent while the agent is working — will be handled along the way"
            : undefined
        }
      >
        <Ico name="clock" className="sm" />
        {queued ? "pending" : "Message sent"}
        {/* The same drop-this-pending-message control as the full bubble (MsgUser), so clean
            output is not a dead end for a message you want to pull back. Offered only while
            the wire uuid still addresses it in the binary's queue (see `onCancelQueued`). */}
        {wireUuid && sendNowAvailable ? (
          <button
            className={styles.injectedMsgNow}
            title={SEND_NOW_TITLE}
            aria-label="Send this pending message now"
            onClick={() => sendNow.mutate({ wireUuid })}
            disabled={sendNowIsBusy(sendNow)}
          >
            <Ico name="send" />
            {sendNowIsBusy(sendNow) ? "sending" : "send now"}
          </button>
        ) : null}
        {wireUuid ? (
          <button
            className={styles.injectedMsgDel}
            title="Remove this pending message — it hasn't been read yet"
            aria-label="Remove this pending message"
            onClick={() => cancelQueued.mutate({ turnId, wireUuid })}
          >
            <Ico name="x" />
          </button>
        ) : null}
      </span>
      <div className={styles.injectedMsgBody + " cv-inj-body"}>
        {hasImages ? (
          <div className="cv-user-images">
            {images.map((img, i) => (
              <img
                key={i}
                className="cv-user-image"
                src={imageDataUrl(img)}
                alt={img.name ?? "attached image"}
                title={img.name}
              />
            ))}
          </div>
        ) : null}
        {text.trim() ? <UserText text={text} goalAware={!isCodex} /> : null}
      </div>
    </div>
  );
}

function MsgError({ session, errorId }: { session: string; errorId: string }) {
  const err = useError(session, errorId);
  if (!err) return null;
  return <ErrorBlock detail={err.detail}>{err.message}</ErrorBlock>;
}

/** Control-channel + error notices surfaced from the core, keyed off the live store. The
 *  routing + visuals live in the pure `NoticeBlock` (`noticeView`) so the read-only
 *  transcript preview renders an error notice identically. */
function NoticeRow({ session, noticeId }: { session: string; noticeId: string }) {
  const notice = useNotice(session, noticeId);
  if (!notice) return null;
  return <NoticeBlock subtype={notice.subtype} detail={notice.detail} />;
}

/** A turn that ended in error: the CLI sends a `result` with `is_error` (or an
 *  `error_*` subtype) carrying the human error text — previously stored but never
 *  rendered (it fell through the timeline switch). Now a persistent error bubble
 *  with a typed heading. Successful / interrupted turns render nothing here. */
function turnErrorHeading(meta: { subtype: string; apiErrorStatus?: string | null }): string {
  if (meta.apiErrorStatus) return `API error: ${meta.apiErrorStatus}`;
  switch (meta.subtype) {
    case "error_max_turns":
      return "Turn limit reached";
    case "error_during_execution":
      return "Error during execution";
    default:
      return "The task ended in an error";
  }
}

function resultToText(result: JsonValue | null): string | null {
  if (result == null) return null;
  if (typeof result === "string") return result.trim() || null;
  return JSON.stringify(result, null, 2);
}

function TurnResultRow({ session, resultId }: { session: string; resultId: string }) {
  const meta = useTurnResult(session, resultId);
  const run = useRunFooter(session, resultId);
  const showTurnDuration = useDisplay((s) => s.showTurnDuration);
  const showModelTime = useDisplay((s) => s.showModelTime);
  const enter = useEnterFlag(session);
  if (!meta) return null;
  const isError = meta.isError || meta.subtype.startsWith("error");
  // A run renders ONE timing line, under its latest result ("hidden" on the earlier ones):
  // one line per turn is what made the duration look like it kept resetting, since each
  // follow-up turn the CLI runs on its own to report on a background task got its own
  // short number. No run known (a turn already in flight when this app saw it start):
  // fall back to the turn's own duration (duration_ms) and model time. No cost/TTFT shown.
  let timing: ReactNode = null;
  if (showTurnDuration && run !== "hidden") {
    if (run) {
      timing = <RunTiming session={session} footer={run} showModel={showModelTime} />;
    } else if (meta.durationMs != null) {
      timing = (
        <div className={styles.turnMeta + " cv-turnmeta wf-mono"} title="This turn's duration · including model time" data-enter={enter ? "" : undefined}>
          <ConvSignature session={session} />
          <Ico name="clock" className="sm" />
          <span>{fmtDuration(meta.durationMs)}</span>
          {showModelTime && meta.durationApiMs != null && meta.durationApiMs > 0 && (
            <span className={styles.turnMetaModel}>{fmtDuration(meta.durationApiMs)} model</span>
          )}
        </div>
      );
    }
  }
  if (isError) {
    const text = resultToText(meta.result);
    return (
      <>
        <ErrorBlock heading={turnErrorHeading(meta)}>{text}</ErrorBlock>
        {/* An errored turn shows no duration of its own — but when it closes a run that
            outlived its main answer, that run's timing must not vanish with it. */}
        {run && run !== "hidden" && run.extended ? timing : null}
      </>
    );
  }
  return timing;
}

/** Whole seconds, for a counter that ticks once a second ("0s" before the first one). */
function fmtWholeSeconds(ms: number): string {
  return ms < 1000 ? "0s" : fmtDuration(Math.floor(ms / 1000) * 1000);
}

/**
 * A run's timing line, everything counted from the user's Enter:
 *  - the MAIN time — until the main agent answered — frozen as soon as it did;
 *  - while background work it launched still runs: "— Background task running · 1m 12s",
 *    a live counter since the Enter, in the green of the calm "backgrounding" state;
 *  - once all of it is done, if the run outlived its answer: "— 3m 40s total", until the
 *    last background task (and the follow-up turns it triggered) finished;
 *  - the model time over the whole run, once it is done.
 */
function RunTiming({ session, footer, showModel }: { session: string; footer: RunFooter; showModel: boolean }) {
  const layout = useLayout();
  const enter = useEnterFlag(session);
  const done = footer.totalMs != null;
  const total = footer.extended && done ? footer.totalMs : null;
  const title =
    footer.backgroundSince != null
      ? "Time until the main answer · background work still running (counted from your message)"
      : total != null
        ? `${fmtDuration(footer.mainMs)} until the main answer · ${fmtDuration(total)} until the last background task finished`
        : "Time from your message until the answer · including model time";
  return (
    <div className={styles.turnMeta + " cv-turnmeta wf-mono"} title={title} data-enter={enter ? "" : undefined}>
      <ConvSignature session={session} />
      {/* Instrument: where the main answer's time went (model / tools / waiting on you). */}
      {layout === "instrument" ? (
        <TurnTrace session={session} from={footer.startedAt} to={footer.startedAt + footer.mainMs} />
      ) : null}
      <Ico name="clock" className="sm" />
      <span>{fmtDuration(footer.mainMs)}</span>
      {footer.backgroundSince != null ? (
        <BackgroundElapsed since={footer.backgroundSince} count={footer.backgroundCount} />
      ) : null}
      {total != null ? <span className={styles.turnMetaTotal}>{fmtDuration(total)} total</span> : null}
      {showModel && done && footer.modelMs != null && footer.modelMs > 0 && (
        <span className={styles.turnMetaModel}>{fmtDuration(footer.modelMs)} model</span>
      )}
    </div>
  );
}

/** The live part of a run's timing line while its background work runs. Its own leaf, so
 *  the 1 Hz tick re-renders this span only. */
function BackgroundElapsed({ since, count }: { since: number; count: number }) {
  const now = useNow(1000);
  return (
    <span className={styles.turnMetaBg}>
      <span className={styles.turnMetaBgDot} aria-hidden="true" />
      <span>{count > 1 ? `${count} background tasks running` : "Background task running"}</span>
      <span className={styles.turnMetaBgTime}>{fmtWholeSeconds(now - since)}</span>
    </span>
  );
}


/** Map a sub-agent's coarse lifecycle onto the design's status-dot colour token. */
function taskDotState(o: { running: boolean; failed: boolean; stopped: boolean }): StreamState {
  if (o.failed) return "err";
  if (o.running) return "work";
  if (o.stopped) return "off";
  return "done";
}


/**
 * A sub-agent launched by the `Agent` tool (ex-`Task`): a collapsible header with
 * the live lifecycle (label, type, running→done dot, tokens / tool-calls / duration
 * once finished) and, when expanded, the sub-agent's transcript INLINE. While it
 * runs we show the live sub-thread (streamed, keyed by this tool_use id); once
 * finished — or on a resumed conversation where the sub-thread wasn't replayed —
 * the full transcript is read via `load_subagent_transcript`, routed by the conversation:
 * this Mac's disk, or the conversation's server when it runs on one.
 *
 * Drill-down needs the claude session_id (durable) + the sub-agent's agent_id; the
 * latter is reported only by the LIVE task lifecycle, so a resumed conversation
 * degrades to the live sub-thread / a clear "unavailable" note instead.
 *
 * Renders nothing for a DETACHED sub-agent (`run_in_background`): those are surfaced
 * in the pinned <AgentBar>, not inline, to keep the thread clean. Nor, while it is live,
 * for a run started by a SendMessage wake (the AgentBar lists it too); once that run
 * settles the card returns, describing its own launch (its result, not the later run's).
 */
function SubAgentCard({
  session,
  toolUseId,
  input,
}: {
  session: string;
  toolUseId: string;
  input: JsonValue;
}) {
  const result = useToolResult(session, toolUseId);
  // Its task by id — or, for a woken agent the socle could not re-key onto its launch (a
  // session hosted on another machine), by the agent id this launch gave itself.
  const task = useLaunchTask(session, toolUseId, result?.content);
  // Once its agent was woken, the task tracks a LATER run, while this card still describes
  // its launch: its state comes from its own result, and the later run's figures stay off it.
  const run = task?.woken_by != null ? undefined : task;
  const state = useSessionState(session);
  const liveIds = useSubThread(session, toolUseId);
  // Detached even if this block's input lacked `run_in_background`: the store recovers it
  // from the launch ack into bgAgentIds. Belt-and-suspenders with groupBlocks (which already
  // hides the same id) so the inline card can never resurface for a detached agent.
  const detachedByAck = useBackgroundAgentIds(session).includes(toolUseId);
  const claudeSessionId = useConversationsStore(
    (s) => s.conversations.find((c) => c.id === session)?.sessionId ?? null,
  );

  const status: BackgroundTaskStatus | null = run?.status ?? null;
  const label = field(input, "description") ?? task?.label ?? "Sub-agent";
  const subagentType = field(input, "subagent_type") ?? task?.subagent_type ?? null;
  const agentId = task?.agent_id ?? null;
  const model = task?.model ?? null;
  // NO effort chip here. A sub-agent can declare its OWN `effort:` in its agent
  // definition, so the parent conversation's effort is not "the best available
  // signal" — it is simply a different number, shown as if it were this agent's.
  // The wire carries none (`task_started` has no effort field), and matching by
  // `subagent_type` would miss every built-in type, so the honest render is nothing.
  // (Claude Code 2.1.222 fixed the same mislabel on its own transcript view.)

  const running = status === "running" || (status === null && !result && (state?.busy ?? false));
  const failed = status === "failed" || (status === null && (result?.isError ?? false));
  const stopped = status === "stopped";
  const dot = taskDotState({ running, failed, stopped });

  const [open, setOpen] = useState(false);
  const [disk, setDisk] = useState<ConversationItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<FileReadError | string | null>(null);
  const remote = useConvMachineId(session) != null;
  // The run as far as the LIVE view goes: running AND still streaming here — a remote
  // conversation's session can end while the run goes on on the server (see
  // `useConvStreaming`); the sub-thread then stops where the Mac lost it.
  const streaming = useConvStreaming(session);
  const liveRunning = running && streaming;
  // Soft / Instrument: the "dossier" card (see conductor-layouts.css), with the agent's current
  // action on one line while it runs.
  const layout = useLayout();
  const activity = useSubAgentActivity(session, toolUseId);
  // Where the stream said the transcript is (the task's `output_file` links to it): lets a
  // server read go straight there instead of searching.
  const hint = task?.output_file ?? null;

  const fetchTranscript = useCallback(async () => {
    if (!claudeSessionId || !agentId) return;
    setLoading(true);
    setErr(null);
    try {
      const res = await commands.loadSubagentTranscript(session, claudeSessionId, agentId, hint);
      if (res.status === "ok") setDisk(res.data);
      else setErr(res.error);
    } catch (e) {
      // A thrown IPC/transport error must NEVER be swallowed: surface it and clear the
      // loading state (the `finally` guarantees we don't get stuck "Loading…").
      console.error("loadSubagentTranscript threw:", e);
      setErr(String(e));
    } finally {
      setLoading(false);
    }
  }, [session, claudeSessionId, agentId, hint]);

  // Fetch on open, and again once the task settles (running → terminal) so a
  // mid-run partial read is replaced by the complete transcript. Both effects depend
  // on `fetchTranscript` so a change of session/agent id re-binds to a fresh fetch
  // (no stale closure loading the wrong transcript). For a conversation on a server the
  // open-time read is skipped while the run is live AND streaming its sub-thread — the live
  // view wins then anyway, and an ssh round trip would buy nothing; the settle edge reads it.
  const liveWins = liveRunning && liveIds.length > 0;
  useEffect(() => {
    if (open && !(remote && liveWins)) void fetchTranscript();
    // `liveWins` is read at open only: a growing sub-thread must not re-fetch every turn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, fetchTranscript, remote]);
  // Keyed on the TASK's status (not this card's launch-run view): a woken run settling
  // appended to the same transcript. A run still going on once the session stopped streaming
  // is read there too: the live view stopped where the Mac lost it.
  const taskStatus = task?.status ?? null;
  useEffect(() => {
    if (open && taskStatus && (taskStatus !== "running" || !streaming)) void fetchTranscript();
  }, [open, taskStatus, streaming, fetchTranscript]);

  // A detached (run_in_background) sub-agent lives in the pinned AgentBar, not inline —
  // keep the thread clean. `detachedByAck` covers the case where the live block lacked the
  // input flag. A FOREGROUND agent woken by SendMessage runs detached too: while that run
  // is live the AgentBar owns it (one surface per agent); the card comes back once it
  // settles, so the first run's result is not lost from the thread. All hooks above have
  // run, so this conditional render is safe.
  if (isBackgroundAgentInput(input) || detachedByAck || isWokenRunLive(task)) return null;

  // The prompt sent to the sub-agent (the Agent tool's `prompt` input) — prepended to
  // the live view since the live sub-thread streams only the sub-agent's REPLIES. (The
  // disk transcript already carries it as its first user_message.)
  const promptText = field(input, "prompt");

  // Live → disk → fallback, resolved in one shared place (mirrored by <TranscriptPopover>).
  let body: ReactNode = null;
  if (open) {
    switch (
      resolveTranscriptSource({
        running: liveRunning,
        liveCount: liveIds.length,
        diskCount: disk?.length ?? 0,
        loading,
        error: err != null,
        resolvable: !!(claudeSessionId && agentId),
      })
    ) {
      case "live":
        body = <LiveSubThread session={session} ids={liveIds} promptText={promptText} />;
        break;
      case "disk":
        body = <SubAgentTranscript items={disk!} />;
        break;
      case "loading":
        body = <div className={styles.subEmpty}>Loading transcript…</div>;
        break;
      case "error":
        body = (
          <div className={styles.subEmpty}>Transcript unreadable: {err == null ? "" : fileReadErrorText(err)}</div>
        );
        break;
      case "working":
        body = <div className={styles.subEmpty}>The sub-agent is working…</div>;
        break;
      case "unavailable":
        body = (
          <div className={styles.subEmpty}>Transcript unavailable (conversation reopened).</div>
        );
        break;
      case "empty":
        body = <div className={styles.subEmpty}>No transcript for this sub-agent.</div>;
        break;
    }
    // Opened by the user: the transcript it shows was already there (no entrance, a live tail
    // shown as far as it has got). Kept across the source switches above, so a sub-turn
    // streaming in once it is open still arrives live.
    body = <QuietMount>{body}</QuietMount>;
  }

  if (layout !== "classic") {
    const duration = run?.duration_ms != null ? fmtDuration(run.duration_ms) : null;
    const figures = [
      model ? shortModel(model) : null,
      run?.tokens != null ? `${fmtTokens(run.tokens)} tokens` : null,
      run?.tool_uses != null ? `${run.tool_uses} tools` : null,
      duration,
    ].filter((f): f is string => !!f);
    return (
      <DossierCard
        kind="agent"
        icon="spark"
        label="Sub-agent"
        type={subagentType}
        state={running ? "run" : failed ? "err" : stopped ? "stop" : "done"}
        doneLabel={duration ?? "Done"}
        title={label}
        chev="chev"
        open={open}
        expanded={open}
        onActivate={() => setOpen((o) => !o)}
      >
        {running && activity ? (
          <div className="cv-dossier-now">
            <span className="cv-dossier-now-a" aria-hidden="true">
              ↳
            </span>
            <RollText text={activity} className="cv-dossier-now-t" fluid />
          </div>
        ) : null}
        {open ? (
          <div className="cv-dossier-body">
            {body}
            {figures.length ? <div className="cv-dossier-figs">{figures.map((f) => <span key={f}>{f}</span>)}</div> : null}
          </div>
        ) : null}
      </DossierCard>
    );
  }

  return (
    <div className="cv-tool">
      <div
        className="cv-tool-h"
        onClick={() => setOpen((o) => !o)}
        role="button"
        style={{ cursor: "pointer" }}
      >
        <Ico name="spark" className="sm" />
        <span className="cv-tool-t">Sub-agent</span>
        <span className="cv-tool-m" title={label}>
          {label}
        </span>
        {subagentType ? <span className={styles.subType}>{subagentType}</span> : null}
        <span className={styles.status}>
          <Dot s={dot} pulse={running} />
          <span
            style={{
              display: "inline-flex",
              transform: open ? "rotate(180deg)" : "none",
              transition: "transform 0.15s ease",
              marginLeft: 4,
            }}
          >
            <Ico name="chev" className="sm" />
          </span>
        </span>
      </div>
      {model || (run && (run.tokens != null || run.duration_ms != null || run.tool_uses != null)) ? (
        <div className={styles.subStats + " wf-mono"}>
          {model ? <span title={model}>{shortModel(model)}</span> : null}
          {run?.tokens != null ? <span>{fmtTokens(run.tokens)} tk</span> : null}
          {run?.tool_uses != null ? <span>{run.tool_uses} tools</span> : null}
          {run?.duration_ms != null ? <span>{fmtDuration(run.duration_ms)}</span> : null}
        </div>
      ) : null}
      {open ? <div className="cv-tool-b">{body}</div> : null}
    </div>
  );
}


/**
 * One collapsed section for a run of consecutive (non-sub-agent) tool steps. Its own
 * component so it can subscribe to the run's aggregate error state and auto-expand on
 * failure. Sub-agents are NOT here — they render inline via <SubAgentCard> (see
 * AssistantBlocks), keeping their live lifecycle and drill-in transcript.
 */
function LiveRunSection({
  session,
  steps,
  active,
  live,
  motion,
}: {
  session: string;
  steps: ToolStep[];
  active: boolean;
  /** True while this run is the live trailing run → section stays expanded, collapses on settle. */
  live: boolean;
  /** Clean-output live regions only: wraps each row in its motion shell and animates the rows
   *  listed here (the run itself stays — a run moving whole is wrapped by its caller). */
  motion?: WorkMotion;
}) {
  const errored = useRunErrored(
    session,
    steps.map((s) => s.id),
  );
  const tosseCards = useTosseToolCards();
  // A one-step run's header IS that step's label — it must name the same target as the row.
  const single = steps.length === 1 ? steps[0] : null;
  const singleResult = useToolResult(session, single?.id ?? "");
  const fd = useFlightdeckLabelContext(single, singleResult?.content);
  const services = useDisplay((s) => s.mcpServiceLogos);
  const layout = useLayout();
  const enter = useEnterFlag(session);
  const ids = useMemo(() => steps.map((s) => s.id), [steps]);
  // One of its calls waits on the user's permission (the Instrument rail draws it amber).
  const waiting = useConversationStore(
    (s) => s.sessions[session]?.pendingPermissions.some((p) => ids.includes(p.tool_use_id)) ?? false,
  );
  const section = (
    <ToolSection
      title={runHeader(steps, tosseCards, fd, services)}
      errored={errored}
      live={live}
      state={waiting ? "wait" : live ? "run" : "done"}
      enter={enter}
    >
      {steps.map((step) =>
        motion ? (
          <MotionWrap key={step.id} mode={motion.mode} slot={motion.slots.get(step.id) ?? null}>
            <LiveToolStep session={session} step={step} active={active} />
          </MotionWrap>
        ) : (
          <LiveToolStep key={step.id} session={session} step={step} active={active} />
        ),
      )}
    </ToolSection>
  );
  // Instrument: the run's time axis, on which each row draws its bar.
  return layout === "instrument" ? (
    <RunAxisScope session={session} ids={ids} active={active}>
      {section}
    </RunAxisScope>
  ) : (
    section
  );
}

/** A FINALIZED thinking block with its frozen reflection time (looked up by text). Its own
 *  leaf so the lookup subscribes narrowly. No duration shown for disk-hydrated blocks. */
function FrozenThinkingBlock({ session, text }: { session: string; text: string }) {
  const show = useDisplay((s) => s.showThinkingTime);
  const durationMs = useThinkingDuration(session, text);
  return <ThinkingBlock text={text} finalized durationMs={show ? durationMs : null} />;
}

/** The thinking block currently STREAMING, with a live counter that ticks each second once
 *  it passes ~1s (floored, like {@link LiveElapsed}). Its own leaf so the 1 Hz tick doesn't
 *  re-render the rest of the response. */
function LiveThinkingBlock({ session, text }: { session: string; text: string }) {
  const show = useDisplay((s) => s.showThinkingTime);
  const startedAt = useThinkingStartedAt(session);
  const now = useNow(1000);
  const elapsed = startedAt != null ? now - startedAt : 0;
  const durationMs = show && elapsed >= 1000 ? Math.floor(elapsed / 1000) * 1000 : null;
  // Arrives live: opens to its height (smoothReveal) instead of pushing the activity line down.
  const enter = useEnterFlag(session);
  return (
    <div className="cv-livethink" data-enter={enter ? "" : undefined}>
      <ThinkingBlock text={text} finalized={false} durationMs={durationMs} />
    </div>
  );
}

/** One half of the travel choreography: an item shrinking OUT of the clear zone, or the same
 *  item growing IN inside an open fold. See {@link WorkMotion}. */
type MotionMode = "exit" | "enter";

/** Which items of a rendered region are moving, and in which direction. The map is atom render
 *  id → stagger slot; an item absent from it is standing still. */
interface WorkMotion {
  mode: MotionMode;
  slots: ReadonlyMap<string, number>;
}

/**
 * The animated shell of one item of a region in motion. Present on EVERY item of that region,
 * not just the moving ones: the exit is a TRANSITION, which needs a node the browser already
 * painted in its open state, so the wrapper must pre-exist and merely gain `data-motion`.
 * `slot` (null = standing still) also carries the batch stagger to CSS.
 */
function MotionWrap({
  mode,
  slot,
  children,
}: {
  mode: MotionMode;
  slot: number | null;
  children: ReactNode;
}) {
  return (
    <div
      className="cv-motion"
      data-motion={slot == null ? undefined : mode}
      style={slot == null ? undefined : ({ "--cv-exit-delay": `${exitDelayMs(slot)}ms` } as CSSProperties)}
    >
      <div className="cv-motion-in">{children}</div>
    </div>
  );
}

/** Render a list of segments as the grouped transcript nodes. `active` marks segments
 *  belonging to the live turn (gates the running spinner); `liveIdx` is the index of the
 *  one run that should render EXPANDED & live (its steps appear as they stream), or -1.
 *  Shared by the normal flow and the inside of a folded <ClaudeWorkBlock>.
 *
 *  `motion` is set for the clean-output regions: every item is then wrapped in <MotionWrap>,
 *  and the ones in its map are travelling across the fold boundary (see cleanExit). A run whose
 *  steps are ALL moving animates as one block (header included) instead of dissolving row by
 *  row under a header that would then vanish on its own.
 *
 *  ⚠️ A call site must be CONSISTENT about passing it: React reconciles on (key, TYPE), so a
 *  wrapper that comes and goes at a stable key tears down and rebuilds the whole subtree. Pass
 *  a motion with the empty {@link NO_SLOTS} map to mean "nothing is moving", never `undefined`
 *  — otherwise every `ToolSection`, step row and `SubAgentCard` under it resets to collapsed
 *  (and a loaded sub-agent transcript is thrown away) the instant the round settles. */
function renderSegments(
  session: string,
  segs: Segment[],
  active: boolean,
  liveIdx: number,
  motion?: WorkMotion,
): ReactNode[] {
  if (motion) {
    const { mode, slots } = motion;
    return segs.map((seg, i) => {
      // A `run` is keyed by its steps, not by its own (reconstructed) key: it moves as one
      // block only when EVERY step is moving, else it stays put and hands `motion` down so
      // the individual rows animate inside it.
      const slot =
        seg.kind === "run"
          ? seg.steps.length > 0 && seg.steps.every((s) => slots.has(s.id))
            ? Math.min(...seg.steps.map((s) => slots.get(s.id) ?? 0))
            : null
          : (slots.get(seg.key) ?? null);
      return (
        <MotionWrap key={seg.key} mode={mode} slot={slot}>
          {/* A run moving whole animates from HERE, so its rows must not animate again —
              but they still get a (neutral) motion, so their wrapper never disappears. */}
          {renderSegment(
            session,
            seg,
            i,
            active,
            liveIdx,
            slot == null ? motion : { mode, slots: NO_SLOTS },
          )}
        </MotionWrap>
      );
    });
  }
  return segs.map((seg, i) => renderSegment(session, seg, i, active, liveIdx));
}

/** One segment's node. Extracted from {@link renderSegments} so the clean-output clear zone can
 *  wrap each item in its exit shell without duplicating the per-kind dispatch. */
function renderSegment(
  session: string,
  seg: Segment,
  i: number,
  active: boolean,
  liveIdx: number,
  motion?: WorkMotion,
): ReactNode {
  if (seg.kind === "text") return <SmoothMarkdown key={seg.key} session={session} text={seg.text} />;
  if (seg.kind === "thinking")
    return <FrozenThinkingBlock key={seg.key} session={session} text={seg.text} />;
  if (seg.kind === "marker")
    // An in-band marker absorbed into this round: a control-change bar (NoticeRow) or a
    // message injected mid-work (InlineUserMarker), rendered in place — never cuts the work.
    return seg.markerKind === "notice" ? (
      <NoticeRow key={seg.key} session={session} noticeId={seg.id} />
    ) : (
      <InlineUserMarker key={seg.key} session={session} turnId={seg.id} />
    );
  if (seg.kind === "agent")
    // A sub-agent always renders inline (live lifecycle + drill-in transcript),
    // never grouped nor hidden by the live-trailing suppression.
    return (
      <SubAgentCard
        key={seg.key}
        session={session}
        toolUseId={seg.step.id}
        input={seg.step.input}
      />
    );
  if (seg.kind === "workflow")
    // A Workflow renders as a persistent inline card (opens the live overview / report).
    return (
      <WorkflowCard
        key={seg.key}
        session={session}
        toolUseId={seg.step.id}
        input={seg.step.input}
      />
    );
  if (seg.kind === "skill")
    // A model-invoked slash-command renders as a dedicated command chip (never a raw tool row).
    return <SkillChip key={seg.key} input={seg.step.input} />;
  if (seg.kind === "plan")
    // A proposed plan (ExitPlanMode) renders as its own prominent card: the plan markdown,
    // its accept/reject decision (hosted here, not in the bottom AskTurn), and annotations.
    return (
      <PlanCard
        key={seg.key}
        session={session}
        toolUseId={seg.step.id}
        input={seg.step.input}
      />
    );
  if (seg.kind === "artifact")
    // An `Artifact` publish renders as its own inline card, opening the hosted claude.ai page.
    return (
      <ArtifactCard
        key={seg.key}
        session={session}
        toolUseId={seg.step.id}
        input={seg.step.input}
      />
    );
  if (seg.kind === "message")
    // A message to another conversation renders as a "message sent" card (recipient, text,
    // delivery state), the recipient jumping to where the message arrived.
    return (
      <AgentMessageSentCard
        key={seg.key}
        session={session}
        name={seg.step.name}
        toolUseId={seg.step.id}
        input={seg.step.input}
        active={active}
      />
    );
  if (seg.kind === "tosse")
    // A write to the TOSSE CRM renders as its own action card (what changed, on which task,
    // with the CRM's own status pill), clicking through to the task.
    return (
      <TosseToolCard
        key={seg.key}
        session={session}
        name={seg.step.name}
        toolUseId={seg.step.id}
        input={seg.step.input}
        active={active}
      />
    );
  if (seg.kind === "question")
    // A question to the user renders as its own inline card (question + chosen answer)
    // anchoring the exchange in the flow; the interactive ask stays in the bottom AskTurn.
    return (
      <QuestionCard
        key={seg.key}
        session={session}
        toolUseId={seg.step.id}
        input={seg.step.input}
      />
    );
  // A `run` of regular tools. The trailing run of the live turn renders EXPANDED so its
  // steps appear live (spinner → result), then collapses to its header on settle. Past
  // / non-trailing runs render collapsed. `active` gates the spinner so a resultless
  // step in a PAST turn never spins when the session is busy later.
  return (
    <LiveRunSection
      key={seg.key}
      session={session}
      steps={seg.steps}
      active={active}
      live={i === liveIdx}
      motion={motion}
    />
  );
}

/** The live sliding window: how many trailing steps stay visible (current activity) before
 *  the rest fold into the block. */
const LIVE_WINDOW = 3;

/** Render a clean-output round's folded WORK. Normally one collapsible <ClaudeWorkBlock>. But a
 *  `plan` (ExitPlanMode) is a DECISION artifact that must never hide inside the fold — even when
 *  it's buried mid-round (e.g. a resumed history where an approved plan is followed by more work
 *  in the same group, so splitFinalMessage can't peel it into `final`). When the fold holds a
 *  plan, split it at each plan: every contiguous work run folds into its own block and each plan
 *  renders in clear between them, preserving chronology. The common (no-plan) case is byte-for-byte
 *  unchanged and keeps the round's single foldKey, so its remembered open/collapsed state stands. */
function renderFoldedWork(
  session: string,
  folded: Segment[],
  roundKey: string,
  /** The landing half of the travel choreography, for the work rendered INSIDE the block.
   *  Always passed (its slot map is empty when the fold is closed, since a closed block renders
   *  nothing to animate into) — see the reconciliation warning on {@link renderSegments}. */
  motion: WorkMotion,
  /** Sub-agents whose card steps aside while a SendMessage-woken run is live (the AgentBar
   *  shows it): not counted as steps of this fold, which they don't appear in. */
  woken: ReadonlySet<string>,
): ReactNode {
  const isWoken = (s: Segment) => s.kind === "agent" && woken.has(s.step.id);
  const steps = (segs: Segment[]) => countWorkSteps(segs) - segs.filter(isWoken).length;
  // A block whose only content is a card stepping aside shows nothing: hidden, NOT unmounted —
  // unmounting would drop that card's state (its open transcript) for the wake's duration.
  // A `plan`, an `artifact` or a `question` is a decision/deliverable that must never hide
  // inside the fold, even when buried mid-round (e.g. an answered AskUserQuestion followed by
  // more work in the same group): split the fold at each so it renders in clear between runs.
  if (!folded.some(isDecisionKind)) {
    return (
      <ClaudeWorkBlock
        count={steps(folded)}
        landCount={countWorkSteps(folded)}
        hidden={folded.every(isWoken)}
        foldConv={session}
        foldKey={roundKey}
        jumpAnchors={sentMessageIds(folded)}
        stepIds={workStepIds(folded)}
      >
        {renderSegments(session, folded, false, -1, motion)}
      </ClaudeWorkBlock>
    );
  }
  const out: ReactNode[] = [];
  let chunk: Segment[] = [];
  let part = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    const c = chunk;
    const idx = part++;
    out.push(
      <ClaudeWorkBlock
        key={`fold-${idx}`}
        count={steps(c)}
        landCount={countWorkSteps(c)}
        hidden={c.every(isWoken)}
        foldConv={session}
        foldKey={`${roundKey}#${idx}`}
        jumpAnchors={sentMessageIds(c)}
        stepIds={workStepIds(c)}
      >
        {renderSegments(session, c, false, -1, motion)}
      </ClaudeWorkBlock>,
    );
    chunk = [];
  };
  for (const seg of folded) {
    if (isDecisionKind(seg)) {
      flush();
      // Rendered in CLEAR, outside the block — and never held in the clear zone either (the
      // `holdable` veto in CleanBlocks), so from the user's side this card simply stays put.
      // No motion, in every render, which is also what keeps its element type stable.
      out.push(...renderSegments(session, [seg], false, -1));
    } else {
      chunk.push(seg);
    }
  }
  flush();
  return out;
}

/**
 * The clean-output body of one assistant response: the fold + the trailing region + the final
 * message, rendered as ONE component so it has stable React identity. That stability is what
 * fixes the fold collapsing on settle — the SAME `<ClaudeWorkBlock>` fiber spans the live and
 * the settled render, so a block the user expanded mid-stream stays open when the response
 * finishes (live → settled is just a prop change here, not a remount).
 *
 * It subscribes to EXACTLY this response's tool results (which ids are still running) via a
 * shallow-compared boolean array, so a settled response never re-renders while a LATER turn
 * streams — only the live one (whose ids gain results) re-renders.
 *
 *  - live: settled work folds; the sliding window AND any still-running command / sub-agent
 *    stay visible (see {@link liveVisibleStart}); the trailing run shows live.
 *  - settled, with a final message: ALL the work folds, the final message shows in clear.
 *  - settled, ending on tools (no final): rendered unfolded — folding everything would leave
 *    nothing in clear.
 */
function CleanBlocks({
  session,
  work,
  final,
  live,
  roundKey,
}: {
  session: string;
  work: Segment[];
  final: Segment[];
  live: boolean;
  /** Stable id of this assistant round (its first turn id) — with `session` (the stable
   *  conversation id) it keys the fold's remembered open state so it survives a switch. */
  roundKey: string;
}) {
  const ids = workStepIds(work);
  // Per-id "has a tool_result?" for THIS response's tools. Shallow-compared so the component
  // re-renders only when one of ITS ids settles — a past response never re-renders while a
  // later turn streams.
  const hasResult = useConversationStore(
    useShallow((s) => {
      const tr = s.sessions[session]?.toolResults;
      return ids.map((id) => !!tr?.[id]);
    }),
  );
  // The id each sub-agent LAUNCH of this round gave its agent (memoised per result), so a
  // woken task still keyed on its SendMessage resolves to the same card the card itself
  // does (`launchTask`). Only sub-agents: no other atom can be one.
  const agentIds = new Set(work.flatMap((s) => (s.kind === "agent" ? [s.step.id] : [])));
  const launchAgents = useConversationStore(
    useShallow((s) => {
      const tr = s.sessions[session]?.toolResults;
      return ids.map((id) => (agentIds.has(id) ? launchAgentId(tr?.[id]?.content) : null));
    }),
  );
  // Per-id background-task status (or null when none). A sub-agent's tool_result can land
  // before its terminal task_notification, so the result alone would fold a card that still
  // shows the running dot — see atomStillRunning. A run started by a SendMessage wake is
  // NOT this round's work (the AgentBar shows it, the card steps aside): it reads "woken",
  // so the round settles on its own result instead of reopening as running, and the fold
  // does not count a card it won't show. Shallow-compared, same scoping as above.
  const taskStatus = useBackgroundTasksStore(
    useShallow((s): (BackgroundTaskStatus | "woken" | null)[] => {
      const tasks = s.sessions[session];
      return ids.map((id, i) => {
        const t = launchTask(tasks, id, launchAgents[i] ?? null);
        if (!t) return null;
        return isWokenRunLive(t) ? "woken" : t.status;
      });
    }),
  );
  const wokenIds = new Set(ids.filter((_, i) => taskStatus[i] === "woken"));
  // Is this round's fold OPEN? Then the arriving work is actually VISIBLE inside the block, so
  // it gets the landing half of the travel — growing in exactly as its outgoing copy shrinks
  // away, which is what keeps the thread's total height constant. Closed, the block renders
  // nothing and only the exit half plays.
  // A round holding a plan / artifact / question splits into several blocks keyed
  // `${roundKey}#N` (see renderFoldedWork); scanning for those is gated on the round actually
  // containing one, so the common case stays a single map lookup per round.
  const splitFold = work.some(isDecisionKind);
  const foldOpen = useWorkFold((s) => {
    const m = s.open[session];
    if (!m) return false;
    if (m[roundKey]) return true;
    if (!splitFold) return false;
    for (const k in m) if (m[k] && k.startsWith(`${roundKey}#`)) return true;
    return false;
  });

  const runningById = new Map<string, boolean>();
  ids.forEach((id, i) => {
    const status = taskStatus[i] ?? null;
    runningById.set(
      id,
      atomStillRunning({ hasResult: hasResult[i] ?? false, taskStatus: status === "woken" ? null : status }),
    );
  });
  const isRunning = (id: string) => runningById.get(id) ?? false;

  const atoms = flattenWork(work);
  // The atom's RENDER id: a step is addressed by its tool_use id (that's what the row is keyed
  // by inside a run), everything else by its own segment key. Distinct namespaces, so one map
  // addresses both.
  const atomIds = atoms.map((a) => (a.kind === "step" ? a.step.id : a.key));
  // Decision/deliverable atoms are pulled back out of the block and rendered in clear whatever
  // the fold does (renderFoldedWork), so crossing the cut does not remove them from view —
  // holding one would put the SAME card on screen twice, at full height, for the whole flight.
  const stayingInClear = new Set(atoms.filter(isDecisionKind).map((a) => a.key));
  const split = live ? liveVisibleStart(atoms, isRunning, LIVE_WINDOW) : atoms.length;
  // Purely cosmetic: hold the atoms that just crossed the cut so they can animate towards the
  // block instead of being cut out. `split` — WHAT folds and WHEN — is untouched.
  // Enabled past the end of the run too: when the round settles, its last live rows fly into
  // the block like every row before them, instead of the whole live region vanishing at once
  // (a jump of everything around it).
  const exit = useWorkExit(atomIds, split, true, (key) => !stayingInClear.has(key));

  // Settled response ending on tools (no closing prose): render unfolded — folding everything
  // would leave nothing in clear.
  if (final.length === 0 && !live) {
    return <>{renderSegments(session, work, false, -1)}</>;
  }

  const folded = atomsToSegments(atoms.slice(0, split), "fold");
  // Live — or the run just settled and its last rows are still flying into the block.
  const inFlight = !live && exit.visStart < atoms.length;
  const visible = live || inFlight ? atomsToSegments(atoms.slice(exit.visStart), "vis") : [];
  // Expand the trailing run of the visible region so its steps show live (spinner → result).
  let liveIdx = -1;
  if (live)
    visible.forEach((s, i) => {
      if (s.kind === "run") liveIdx = i;
    });

  // The same atoms drive both halves: leaving the clear zone, arriving inside the block. Both
  // are ALWAYS objects — an empty slot map says "nothing is moving". Dropping the prop instead
  // would make the wrapper vanish at a stable key, remounting everything under it (a settling
  // round would snap every expanded section and step row shut, and discard any sub-agent
  // transcript already fetched). See renderSegments.
  const leaving: WorkMotion = { mode: "exit", slots: exit.slots };
  const arriving: WorkMotion = {
    mode: "enter",
    slots: foldOpen ? exit.slots : NO_SLOTS,
  };

  return (
    <>
      {folded.length > 0 ? renderFoldedWork(session, folded, roundKey, arriving, wokenIds) : null}
      {visible.length > 0 ? renderSegments(session, visible, live, liveIdx, leaving) : null}
      {final.length > 0 ? renderSegments(session, final, false, -1) : null}
    </>
  );
}

/**
 * An assistant turn's blocks as the grouped transcript. Default: prose / thinking inline,
 * every run of consecutive tool calls coalesced into one section (`groupBlocks`); the live
 * turn's trailing run shows EXPANDED & live, collapsing on settle.
 *
 * When the "clean output" pref is ON, the response's intermediate work folds into one
 * <ClaudeWorkBlock>, leaving only the concluding message in clear — see {@link CleanBlocks}
 * for the live / settled / ends-on-tools cases and the stable-fold behaviour.
 */
function AssistantBlocks({
  session,
  blocks,
  live,
  roundKey,
}: {
  session: string;
  /** Content blocks, possibly with in-band marker sentinels spliced in (clean output). */
  blocks: GroupInput[];
  live: boolean;
  /** Stable id of this assistant round (first turn id), forwarded to the clean-output fold
   *  so its open/collapsed state is remembered per conversation. */
  roundKey: string;
}) {
  // Clean output is per-conversation now: the effective value is this conversation's
  // explicit choice, else the global default. `session` is the stable conversation id.
  const cleanOutput = useEffectiveCleanOutput(session);
  // Detached sub-agents live in the pinned AgentBar, never inline. Normally detected from
  // the tool_use input flag; `bgAgentIds` ALSO carries any recovered from a launch ack (when
  // the live block lacked `run_in_background`), so a transient wire drop can't leak a
  // background agent into the thread. Shallow-compared → stable ref unless a new one appears.
  const bgAgentIds = useBackgroundAgentIds(session);
  const bgSet = useMemo(() => new Set(bgAgentIds), [bgAgentIds]);
  // Off → a TOSSE write stays an ordinary MCP step inside its run, exactly as before the
  // dedicated CRM rendering existed.
  const tosseCards = useTosseToolCards();
  const segments = groupBlocks(blocks, false, bgSet, tosseCards);
  // Switching clean output or the layout rebuilds the response in place: what that remounts
  // was already on screen, even mid-run — no entrance, no reveal (see QuietMount).
  const layout = useLayout();
  const epoch = `${cleanOutput ? "clean" : "raw"}:${layout}`;

  if (!cleanOutput) {
    const lastIdx = segments.length - 1;
    return (
      <QuietMount quietOnMount={false} epoch={epoch}>
        {renderSegments(session, segments, live, live ? lastIdx : -1)}
      </QuietMount>
    );
  }

  // Clean output: fold this response's intermediate work, keep the concluding message in
  // clear. Rendered through ONE component (CleanBlocks) so the fold keeps its open state
  // across the live → settled transition; it handles the live / settled / ends-on-tools
  // cases internally.
  const { work, final } = splitFinalMessage(segments);
  return (
    <QuietMount quietOnMount={false} epoch={epoch}>
      <CleanBlocks session={session} work={work} final={final} live={live} roundKey={roundKey} />
    </QuietMount>
  );
}

function MsgAI({
  session,
  turnId,
  busy,
}: {
  session: string;
  turnId: string;
  busy: boolean;
}) {
  const turn = useTurn(session, turnId);
  if (!turn) return null;
  // The trailing run is shown live (bottom indicator) only for the turn that is ACTIVELY
  // streaming — keyed on the turn's own status, not the last timeline entry, so a queued
  // user message landing after it doesn't un-suppress this run. A pending permission prompt
  // or question does not end the run: its live actions stay up (the question shows below
  // them). Held (see useHeldTrue) against instants where "running" drops.
  const live = useHeldTrue(busy && turn.status === "streaming", LIVE_HOLD_MS);
  return (
    <div className="cv-msg cv-ai">
      <AiAvatar session={session} />
      <div className="cv-aibody">
        {/* Finalized blocks accumulated so far, then the block currently being
            typed as a live tail. Both render together so an already-shown block is
            never swapped out — the text between two tools stays put. */}
        {turn.blocks.length > 0 && (
          <AssistantBlocks session={session} blocks={turn.blocks} live={live} roundKey={turnId} />
        )}
        {turn.streamingThinking && <LiveThinkingBlock session={session} text={turn.streamingThinking} />}
        {turn.streamingText && <SmoothMarkdown session={session} text={turn.streamingText} streaming />}
      </div>
    </div>
  );
}

/**
 * An ASSISTANT response = one OR MORE consecutive assistant turns (messages) rendered as
 * ONE flow under a single avatar. Their blocks are concatenated, so a run of tool calls
 * spread across several messages — the agent's loop emits one tool per message — groups
 * into ONE section; only a real text message breaks the run. The LAST turn carries the
 * live streaming tail and drives `live`.
 *
 * `markers` (clean output) are in-band items — a control-change bar, a message injected
 * mid-work — that split this response in the raw plan but were coalesced back in (see
 * coalesceCleanRounds). They're spliced into the block stream at their turn boundaries so
 * they render inline in place, WITHOUT cutting the work fold.
 */
function MsgAIGroup({
  session,
  turnIds,
  markers,
  busy,
  onRewind,
  onFork,
  forkBusy,
}: {
  session: string;
  turnIds: string[];
  markers?: RoundMarker[];
  busy: boolean;
  /** When set, show the rewind hover control on this response. */
  onRewind?: () => void;
  /** When set, show the fork hover control on this response. */
  onFork?: () => void;
  /** The fork on this response is in flight (spin its icon). */
  forkBusy?: boolean;
}) {
  // Per-turn blocks (shallow-compared: each turn's `blocks` is a stable ref) so we can splice
  // the markers back at their turn boundaries. With no markers this is just the concatenated
  // stream — identical to the plain grouped blocks.
  const blocksByTurn = useConversationStore(
    useShallow((s) =>
      turnIds.map((id) => s.sessions[session]?.turns[id]?.blocks ?? EMPTY_BLOCKS),
    ),
  );
  const lastTurn = useTurn(session, turnIds[turnIds.length - 1]);
  // Turns stay "streaming" until turn_result, so the group is live while its last turn
  // streams → the combined trailing run shows live and collapses once the turn settles.
  // Held (see useHeldTrue): a run that drops this for an instant must not fold and unfold.
  // A pending question does not end the run: its live actions stay up (the question shows
  // below them).
  const live = useHeldTrue(busy && lastTurn?.status === "streaming", LIVE_HOLD_MS);
  const blocks = useMemo(
    () => interleaveMarkers(blocksByTurn, markers ?? []),
    [blocksByTurn, markers],
  );
  return (
    <div className="cv-msg cv-ai" data-live={live ? "" : undefined}>
      <AiAvatar session={session} />
      <div className="cv-aibody">
        {blocks.length > 0 && (
          <AssistantBlocks session={session} blocks={blocks} live={live} roundKey={turnIds[0]} />
        )}
        {lastTurn?.streamingThinking && (
          <LiveThinkingBlock session={session} text={lastTurn.streamingThinking} />
        )}
        {lastTurn?.streamingText && <SmoothMarkdown session={session} text={lastTurn.streamingText} streaming />}
        <MessageActions onRewind={onRewind} onFork={onFork} forkBusy={forkBusy} />
      </div>
    </div>
  );
}

// ---- Ask box (the real request: question / permission / questionnaire) ----

function AskTurn({ session, request }: { session: string; request: PermissionRequestPayload }) {
  const answer = useAnswerPermission(session);
  const enter = useEnterFlag(session);
  // AskUserQuestion is an interactive questionnaire, not a yes/no prompt.
  if (request.tool_name === "AskUserQuestion") {
    return <QuestionnaireAsk session={session} request={request} />;
  }
  // An MCP server asking for a form or a browser step — not a tool permission.
  if (isElicitation(request)) {
    return <ElicitationAsk session={session} request={request} />;
  }
  const ask = classifyAsk(request);
  const allow = () =>
    answer.mutate({ requestId: request.request_id, decision: { behavior: "allow", updated_input: null } });
  const deny = () =>
    answer.mutate({ requestId: request.request_id, decision: { behavior: "deny", message: "Rejected." } });

  return (
    <div className="cv-msg cv-ai" data-enter={enter ? "" : undefined}>
      <AiAvatar session={session} />
      <div className="cv-aibody">
        <div className="cv-ask-turn">
          <div className="wf-ask">
            <div className="wf-ask-h">
              <Ico name="key" className="sm" />
              Requesting permission
            </div>
            <div className="wf-ask-t">{ask.text}</div>
            {ask.cmd ? <code className="wf-ask-cmd wf-mono">$ {ask.cmd}</code> : null}
            {/* Why the CLI is asking (a blocked path / its stated reason), when it
                says. Otherwise a restriction-driven prompt is indistinguishable
                from an ordinary one. */}
            {ask.reason ? <div className="wf-ask-why">{ask.reason}</div> : null}
          </div>
          <div className="wf-row" style={{ gap: 8, justifyContent: "flex-end" }}>
            <button className="wf-btn ghost sm" onClick={deny}>
              Reject
            </button>
            <button className="wf-btn prim sm" onClick={allow}>
              <Ico name="check" className="sm" />
              Allow
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ConductorThread({
  session,
  scrollRef,
  onRender,
  disableControls = false,
}: {
  session: string;
  // The stick-to-bottom instance is owned by the parent pane so the composer can
  // snap the thread to the bottom on send (see ConductorConversation).
  scrollRef: StickToBottom["scrollRef"];
  onRender: StickToBottom["onRender"];
  /** Suppress the per-message rewind/fork hover controls (set by the Flight Deck reply
   *  modal — a destructive rewind or a background-switching fork is never meant there). */
  disableControls?: boolean;
}) {
  const layout = useThreadLayout();
  const rawPlan = useTimelineRender(session);
  // In clean output, a mid-turn marker (control-change bar / injected message) split the
  // assistant response into two `ai` groups → two work sections. Coalesce them back into one
  // round, absorbing the markers as inline items so they render in place without cutting the
  // fold. The default plan is untouched (markers keep rendering as their own rows).
  const cleanOutput = useEffectiveCleanOutput(session);
  const notices = useConversationStore((s) => s.sessions[session]?.notices);
  const plan = useMemo(() => {
    if (!cleanOutput) return rawPlan;
    // A `user` turn is absorbed as an in-band marker ONLY if it was injected mid-work (durable
    // `injectedMidTurn`); a genuine new prompt starts its own round. This keeps a RESUMED
    // conversation correct — hydrated history has no turn_result boundaries and no injection
    // flag, so without this gate every past prompt would collapse into one giant fold.
    //
    // `injectedMidTurn` is immutable once set and `rawPlan` already changes whenever a turn is
    // added, so we read the turns map NON-reactively (getState) rather than subscribing to it —
    // subscribing would re-run this on every streamed token and re-render the whole thread.
    const entry = useConversationStore.getState().sessions[session];
    const turns = entry?.turns;
    return coalesceCleanRounds(
      rawPlan,
      (id) => noticeFoldKind(notices?.[id]),
      (id) => turns?.[id]?.injectedMidTurn ?? false,
      {
        // A message ANOTHER conversation sent stays in clear instead of folding with the work.
        // Its text is set once at creation, so the same non-reactive read holds.
        userIsAgentMessage: (id) => parseAgentMessage(turns?.[id]?.streamingText ?? "") !== null,
        // The CLI waking the agent on its own (a background task finished, a sub-agent reported)
        // continues the response instead of starting a new one — same immutable text.
        userIsWake: (id) => isCliWake(turns?.[id]?.streamingText ?? ""),
        // A result is stored with its timeline line and never changes afterwards.
        resultIsError: (id) => {
          const r = entry?.turnResults[id];
          return !!r && (r.isError || r.subtype.startsWith("error"));
        },
      },
    );
  }, [cleanOutput, rawPlan, notices, session]);
  const pending = usePendingPermissions(session);
  const state = useSessionState(session);
  const busy = state?.busy ?? false;
  const awaiting = state?.awaiting_permission ?? false;
  // The activity line: held briefly (an instant where "running" drops changes nothing), and
  // when it does go it CLOSES (height to 0 over ACTIVITY_CLOSE_MS) instead of vanishing — a
  // line that disappears at once drops everything above it in one jump.
  const working = useHeldTrue(busy && !awaiting, ACTIVITY_HOLD_MS);
  const [activityShown, setActivityShown] = useState(working);
  const activityLeaving = !working && activityShown;
  useEffect(() => {
    if (working) {
      setActivityShown(true);
      return;
    }
    if (!activityShown) return;
    const t = setTimeout(() => setActivityShown(false), ACTIVITY_CLOSE_MS);
    return () => clearTimeout(t);
  }, [working, activityShown]);
  const empty = plan.length === 0 && pending.length === 0;
  // Switching clean output or the layout rebuilds the thread in place: the rounds clean output
  // merged split back into their parts, the markers it absorbed return to their own rows — all
  // of it already on screen, even mid-run. Rows mounting in that commit arrive quietly (see
  // QuietMount), and the root's `data-epoch` tells the growth observer (THREAD_EPOCH_ATTR in
  // smoothReveal) that nothing in that commit opens.
  const displayEpoch = `${cleanOutput ? "clean" : "raw"}:${layout}`;

  // ── Message hover controls: rewind (in place) + fork (new conversation) ──
  // Gated by the display pref, and only on a SETTLED conversation (both operate on the
  // on-disk transcript and rewind kills the live process — racing a live turn is unsafe),
  // and never in a lightweight surface (the reply modal). `session` is the STABLE conv id.
  //
  // Rewind/fork work on BOTH backends. Claude truncates its on-disk transcript by prompt text;
  // Codex has no in-place truncation, so it FORKS the thread through the chosen turn
  // (thread/fork{lastTurnId}) and swaps onto the branch — targeting by Codex turn id, not text.
  // ⚠️ Neither reverts on-disk file changes — history only (spelled out in the confirm dialog).
  const isCodex = useIsCodex(session);
  const messageControls = useDisplay((s) => s.messageControls);
  const runningBgTasks = useRunningTaskCount(session);
  const showControls = messageControls && !busy && !awaiting && !disableControls;
  // A conversation on a paired server: both operations cut or copy the transcript on THIS Mac's
  // disk, and its transcript is on the server. The controls simply aren't offered there, with
  // nothing in their place; the store refuses too (`refuseOnServer`).
  const server = useConvServer(session);
  const offerControls = showControls && !server;
  // { target message id, is-user, its clean composer text, occurrence, and — for Codex — the
  // turn id to fork THROUGH } set on click; the rewind opens a confirm. `text`/`occurrence` are
  // the Claude fallback locator for a LIVE turn (synthetic front id not on disk; occurrence
  // disambiguates identical repeated prompts). `codexLastTurnId` is the Codex locator instead.
  const [rewindTarget, setRewindTarget] = useState<
    { id: string; isUser: boolean; text: string | null; occurrence: number | null; codexLastTurnId: string | null } | null
  >(null);
  const [rewinding, setRewinding] = useState(false);
  // The message whose fork is in flight (spins its icon; blocks a re-click). The thread
  // usually unmounts on success (the branch becomes active), so this mostly matters on error.
  const [forkingId, setForkingId] = useState<string | null>(null);
  // The FIRST user prompt is never a cut point — it would empty the branch/conversation
  // (the core refuses it too). A user prompt is rewindable/forkable when it's not first.
  const firstUserIdx = useMemo(() => plan.findIndex((i) => i.kind === "user"), [plan]);
  // A REWIND of a response is a no-op unless a later prompt follows it (nothing to remove);
  // a FORK is always valid on a response (it branches everything up to & including it).
  const hasUserAfter = useCallback(
    (k: number) => plan.slice(k + 1).some((i) => i.kind === "user"),
    [plan],
  );
  // Whether a user turn was INJECTED mid-work (queued while the agent ran). Such a turn is
  // NOT a clean round boundary — cutting there can land mid-response — and clean-output
  // already treats it as an in-band marker, so it must not be a rewind/fork target.
  const isInjected = useCallback(
    (id: string): boolean =>
      useConversationStore.getState().sessions[session]?.turns[id]?.injectedMidTurn ?? false,
    [session],
  );
  // The locator for a USER target: its clean text (the image placeholder for an image-only
  // turn so the on-disk "[image]" line still matches) plus the occurrence — how many prior
  // user turns share its match-key — so an identical repeated prompt cuts at the right one.
  const userTarget = useCallback(
    (id: string): { text: string; occurrence: number } => {
      const s = useConversationStore.getState().sessions[session];
      const turnOf = (tid: string) => {
        const t = s?.turns[tid];
        const raw = t?.streamingText ?? "";
        const hasImg = !!(t?.images && t.images.length);
        return raw.trim() === "" && hasImg ? "[image]" : raw;
      };
      const text = turnOf(id);
      const key = promptMatchKey(text);
      let occurrence = 0;
      for (const e of s?.timeline ?? []) {
        if (e.id === id) break;
        const t = s?.turns[e.id];
        if (t?.role !== "user") continue;
        if (promptMatchKey(turnOf(e.id)) === key) occurrence++;
      }
      return { text, occurrence };
    },
    [session],
  );
  // Codex ONLY: the turn id to fork THROUGH for a rewind/fork at plan index `idx`. Codex targets
  // a turn boundary by id (not by text like Claude). An AI-response target keeps THROUGH its own
  // turn → its Codex turn id. A user target removes that turn + everything after → keep through
  // the PREVIOUS turn → the nearest preceding AI group's Codex turn id. `null` when unavailable
  // (a Claude conv, or a turn with no surfaced id — e.g. the first turn, or a pre-`turn_context`
  // cold line): the caller then does NOT offer the control, so we never fork the whole thread by
  // accident.
  const codexCutTurnId = useCallback(
    (idx: number, isUser: boolean): string | null => {
      if (!isCodex) return null;
      const s = useConversationStore.getState().sessions[session];
      // Every item of an AI group carries the SAME Codex turn id; scan the group for the
      // first id that has one (the final agent_message reliably does, but a group's last id
      // could be a tool card whose stamp raced) rather than trusting only the last.
      const groupTurnId = (ids: string[]): string | null => {
        for (const tid of ids) {
          const t = s?.turns[tid]?.codexTurnId;
          if (t) return t;
        }
        return null;
      };
      if (!isUser) {
        const item = plan[idx];
        return item && item.kind === "ai" ? groupTurnId(item.ids) : null;
      }
      for (let k = idx - 1; k >= 0; k--) {
        const p = plan[k];
        if (p.kind === "ai") return groupTurnId(p.ids);
      }
      return null;
    },
    [isCodex, plan, session],
  );
  const doRewind = useCallback(async () => {
    const target = rewindTarget;
    if (!target) return;
    setRewinding(true);
    try {
      await rewindConversation(
        session,
        target.id,
        target.isUser,
        target.text,
        target.occurrence,
        target.codexLastTurnId,
      );
    } catch {
      /* the failure was already surfaced as an app error by rewindConversation */
    } finally {
      setRewinding(false);
      setRewindTarget(null);
    }
  }, [rewindTarget, session]);
  const doFork = useCallback(
    async (id: string, isUser: boolean, codexLastTurnId: string | null = null) => {
      if (forkingId) return; // guard a double-click (the thread unmounts on switch)
      setForkingId(id);
      const loc = isUser ? userTarget(id) : null;
      try {
        await forkConversation(
          session,
          id,
          isUser,
          loc ? loc.text : null,
          loc ? loc.occurrence : null,
          codexLastTurnId,
        );
      } catch {
        /* already surfaced as an app error by forkConversation */
      } finally {
        setForkingId(null);
      }
    },
    [session, userTarget, forkingId],
  );
  // Re-gate the OPEN confirm dialog: if the session goes active (a turn started out-of-band —
  // a remote/mobile message, a native injection) after the dialog opened, cancel the pending
  // rewind so we never truncate against a live writer / discard the just-arrived turn.
  useEffect(() => {
    if (rewindTarget && (busy || awaiting)) setRewindTarget(null);
  }, [busy, awaiting, rewindTarget]);

  return (
    // Answered once here, for every row in the thread: see ConvKindProvider.
    <ConvKindProvider session={session}>
    <ThreadLayoutContext.Provider value={layout}>
    <div className="cv-thread" ref={scrollRef} data-layout={layout}>
      <StreamFollow session={session} onRender={onRender} />
      <div className="cv-thread-inner" data-epoch={displayEpoch}>
        {empty && !busy ? (
          <div className={styles.empty}>Start the conversation by sending a message.</div>
        ) : (
          <>
            <div className="cv-day">
              <span className="wf-line" />
              today
              <span className="wf-line" />
            </div>
            <QuietMount quietOnMount={false} epoch={displayEpoch}>
              {plan.map((item, idx) => {
                if (item.kind === "ai") {
                  const aiId = item.ids[item.ids.length - 1];
                  return (
                    <MsgAIGroup
                      key={item.ids[0]}
                      session={session}
                      turnIds={item.ids}
                      markers={item.markers}
                      busy={busy}
                      onRewind={
                        offerControls && hasUserAfter(idx) && (!isCodex || codexCutTurnId(idx, false) != null)
                          ? () =>
                              setRewindTarget({
                                id: aiId,
                                isUser: false,
                                text: null,
                                occurrence: null,
                                codexLastTurnId: codexCutTurnId(idx, false),
                              })
                          : undefined
                      }
                      onFork={
                        offerControls && (!isCodex || codexCutTurnId(idx, false) != null)
                          ? () => doFork(aiId, false, codexCutTurnId(idx, false))
                          : undefined
                      }
                      forkBusy={forkingId === aiId}
                    />
                  );
                }
                if (item.kind === "user") {
                  // Not the first prompt, and not a mid-work injection (not a clean boundary).
                  const boundary =
                    idx !== firstUserIdx &&
                    !isInjected(item.id) &&
                    (!isCodex || codexCutTurnId(idx, true) != null);
                  const usable = offerControls && boundary;
                  return (
                    <TurnRow
                      key={item.id}
                      session={session}
                      turnId={item.id}
                      onRewind={
                        usable
                          ? () => {
                              const loc = userTarget(item.id);
                              setRewindTarget({
                                id: item.id,
                                isUser: true,
                                text: loc.text,
                                occurrence: loc.occurrence,
                                codexLastTurnId: codexCutTurnId(idx, true),
                              });
                            }
                          : undefined
                      }
                      onFork={usable ? () => doFork(item.id, true, codexCutTurnId(idx, true)) : undefined}
                      forkBusy={forkingId === item.id}
                    />
                  );
                }
                if (item.kind === "error")
                  return <MsgError key={item.id} session={session} errorId={item.id} />;
                if (item.kind === "notice")
                  return <NoticeRow key={item.id} session={session} noticeId={item.id} />;
                if (item.kind === "turn_result")
                  return <TurnResultRow key={item.id} session={session} resultId={item.id} />;
                return null;
              })}
            </QuietMount>
            {/* Room a live turn keeps for what just folded away, filled by what arrives next
                (sized by useStickToBottom — see its SLACK). Above the asks and the activity
                line, so the new section writes into it and nothing under it moves. */}
            <div className="cv-slack" aria-hidden="true" />
            {pending
              // ExitPlanMode's approval is hosted ON its plan card (see PlanCard) — which
              // finds this pending request by tool_use_id — so it must NOT also appear as a
              // generic yes/no AskTurn at the bottom. A pending plan is always the trailing
              // block (the agent pauses right after proposing it), so its card is on screen.
              .filter((req) => req.tool_name !== "ExitPlanMode")
              .map((req) => (
                <AskTurn key={req.request_id} session={session} request={req} />
              ))}
            {activityShown ? (
              <div className="cv-activity-shell" data-leaving={activityLeaving ? "" : undefined}>
                <WorkingIndicator session={session} />
              </div>
            ) : null}
            {!working ? <IdleLinkLine session={session} /> : null}
          </>
        )}
      </div>
      <ConfirmDialog
        open={!!rewindTarget}
        danger
        busy={rewinding}
        title="Resume the conversation from here?"
        confirmLabel="Rewind"
        onCancel={() => setRewindTarget(null)}
        onConfirm={doRewind}
      >
        {rewindTarget?.isUser ? (
          <>
            This message and everything after it will be <strong>permanently deleted</strong> from the
            conversation. Its text returns to the input box so you can resend it.
          </>
        ) : (
          <>
            Everything after this response will be <strong>permanently deleted</strong> from the
            conversation. The response itself is kept.
          </>
        )}
        {isCodex ? (
          <div className="cv-rewind-warn">
            <Ico name="alert" />
            <span>
              Only the conversation history is rewound: files already modified on disk are not
              restored.
            </span>
          </div>
        ) : null}
        {runningBgTasks > 0 ? (
          <div className="cv-rewind-warn">
            <Ico name="alert" />
            <span>
              {runningBgTasks === 1
                ? "One running background task will be stopped."
                : `${runningBgTasks} running background tasks will be stopped.`}
            </span>
          </div>
        ) : null}
      </ConfirmDialog>
    </div>
    </ThreadLayoutContext.Provider>
    </ConvKindProvider>
  );
}

/** Below this many ms of a turn running, the live elapsed counter stays hidden — short
 *  turns don't need a stopwatch. Once a turn runs past it, the counter appears and ticks
 *  each second (like the CLI, which starts showing elapsed time on long-running turns). */
const TURN_ELAPSED_MIN_MS = 40_000;

/** The live elapsed counter (🕐 40s → 1m 04s) shown at the right of the working line once
 *  the turn passes {@link TURN_ELAPSED_MIN_MS}. Gated on the same `showTurnDuration` pref
 *  as the finished-turn footer, and its own leaf so its 1 Hz tick doesn't re-render the
 *  activity text. Whole seconds only (floored) so the number climbs smoothly. */
function LiveElapsed({ session }: { session: string }) {
  const show = useDisplay((s) => s.showTurnDuration);
  // The RUN's start (the user's Enter), not the turn's: a follow-up turn the CLI starts on
  // its own to report on background work continues the same count instead of restarting it.
  const startedAt = useRunStartedAt(session);
  const now = useNow(1000);
  if (!show || startedAt == null) return null;
  const elapsed = now - startedAt;
  if (elapsed < TURN_ELAPSED_MIN_MS) return null;
  return (
    <span className={styles.elapsed + " wf-mono"} title="Time since your message">
      <Ico name="clock" className="sm" />
      {fmtDuration(Math.floor(elapsed / 1000) * 1000)}
    </span>
  );
}

/** How long the compaction in flight has been running, shown from its first second: unlike a
 *  turn, a compaction is one opaque wait (it can take minutes on a full window), so the count
 *  is the only sign it is progressing. Same `showTurnDuration` gate as the turn counter. */
function CompactingElapsed({ session }: { session: string }) {
  const show = useDisplay((s) => s.showTurnDuration);
  const since = useCompactingSince(session);
  const now = useNow(1000);
  if (!show || since == null) return null;
  return (
    <span className={styles.elapsed + " wf-mono"} title="Time spent compacting">
      <Ico name="clock" className="sm" />
      {fmtDuration(Math.max(0, Math.floor((now - since) / 1000)) * 1000)}
    </span>
  );
}

/** A remote conversation's link line while NO turn is running (or one waits on the
 *  user): a link that drops while the agent is idle is still a fact to show — the
 *  next message, or the answer to a prompt, waits on it. Nothing for a link that is up. */
function IdleLinkLine({ session }: { session: string }) {
  const link = useRemoteLinkView(session);
  return link ? <RemoteLinkLine view={link} /> : null;
}

/**
 * The live "what's happening now" line shown under the timeline while the agent
 * works. Its own leaf so the per-token activity recompute (`useActivityLabel`
 * re-derives on every streamed delta, and ticks once a second for the playful
 * word's cumulative-time tier) re-renders only this row, not the message list.
 * Shares its classification with the FlightDeck card, so the thread and the card
 * never describe the agent differently — instead of the raw protocol hint.
 */
function WorkingIndicator({ session }: { session: string }) {
  // The action's NAME, as its step row will read it ("Run the unit tests" — never the raw
  // command), or the thinking word. Thought shimmers; an action's name stays still.
  const activity = useActivityLabel(session);
  const thought = useActivityIsThought(session);
  const sessionState = useSessionState(session);
  // A remote conversation's SSH link is down — highest priority, above `retry` below:
  // the Mac cannot see what the turn is doing, so the true thing to say is what it is
  // doing about the link (dialing, or waiting until the next try). See
  // `SessionStatePayload.link`'s own doc (Rust) and `agent/remoteLink.ts`.
  const link = useRemoteLinkView(session);
  const layout = useLayout();
  const runStart = useRunStartedAt(session);
  const enter = useEnterFlag(session) ? "" : undefined;
  // The activity orb: its shape says what the agent is doing, and the words beside it change
  // when the orb swaps shape — held on the previous activity until then.
  const orbState = useOrbStateOf(session);
  const shown = useHeldUntilSwap(session, orbState, { activity, thought });
  const mark = <ActivityOrb channel={session} state={orbState} tone="--wf-accent" />;
  if (link) return <RemoteLinkLine view={link} trailing={<LiveElapsed session={session} />} />;
  // The model API connection dropped and Claude Code is retrying on its own. It takes
  // over the line because it EXPLAINS the pause: without it the turn just looks stuck,
  // and the usual "Running …" phrase would be a lie while nothing is actually running.
  // Said as the API's, never as "the connection": on a remote conversation that is the
  // ssh link's line above.
  const retry = sessionState?.retry ?? null;
  if (retry) {
    const progress = retry.attempt && retry.max ? ` (${retry.attempt}/${retry.max})` : "";
    return (
      <div className={styles.activity + " cv-activity"} data-enter={enter}>
        <Ico name="refresh" className={"sm " + styles.retrySpin} />
        <RollText text={`API connection lost — retrying${progress}`} className="cv-act-label" fluid />
        <LiveElapsed session={session} />
      </div>
    );
  }
  // The CLI is compacting the conversation: its own clock, not the turn's.
  if (sessionState?.activity === "compacting") {
    return (
      <div className={styles.activity + " cv-activity"} data-enter={enter}>
        {mark}
        <RollText text={shown.activity} className="cv-act-label" fluid />
        <CompactingElapsed session={session} />
      </div>
    );
  }
  return (
    <div className={styles.activity + " cv-activity"} data-enter={enter}>
      {mark}
      {/* Every change of the words rolls (thinking word → action → next action), and the
          line's width follows smoothly so the clock beside it never jumps. */}
      <RollText
        text={shown.activity}
        className="cv-act-label"
        textClassName={shown.thought ? "cv-act-shimmer" : undefined}
        fluid
      />
      {/* Instrument: the live turn's trace — where its time is going, growing as it runs. */}
      {layout === "instrument" && runStart != null ? <TurnTrace session={session} from={runStart} to={null} /> : null}
      <LiveElapsed session={session} />
    </div>
  );
}

/**
 * Invisible leaf that drives scroll positioning. It subscribes to the whole session
 * entry, so it re-renders on every store update for this session (each streamed token,
 * each state change, the async history replay), and calls `onRender` in a layout
 * effect — before paint — so positioning (initial restore, then stick-to-bottom while
 * streaming) tracks updates with no visible jump. Isolated in its own component so
 * this per-token re-render doesn't re-render the message list.
 */
function StreamFollow({ session, onRender }: { session: string; onRender: () => void }) {
  useConversationStore((s) => s.sessions[session]);
  useLayoutEffect(() => {
    onRender();
  });
  return null;
}

export function TurnRow({
  session,
  turnId,
  busy = false,
  onRewind,
  onFork,
  forkBusy,
}: {
  session: string;
  turnId: string;
  /** Session-level busy flag; MsgAI derives `live` from it + the turn's own status. */
  busy?: boolean;
  /** Rewind/fork handlers for a USER turn (passed through to MsgUser's hover controls). */
  onRewind?: () => void;
  onFork?: () => void;
  forkBusy?: boolean;
}) {
  const turn = useTurn(session, turnId);
  const cancelQueued = useCancelQueuedMessage(session);
  const sendNow = useSendQueuedNow(session);
  const sendNowAvailable = useSendNowAvailable(session);
  // `/goal` is Claude-native: on Codex the same text is an ordinary prompt, so its bubble
  // must not render the "Goal set" card (see `UserText`). Read before the early return, and
  // through the row-scoped reader: this component is one instance PER TURN.
  const isCodex = useRowIsCodex(session);
  if (!turn) return null;
  if (turn.role === "user") {
    // Droppable only while it is BOTH still pending and addressable on the wire — a turn
    // restored from disk or typed remotely has no uuid of ours, and nothing already
    // running can be pulled back out of the queue. A CODEX turn carries no uuid either
    // (the send path stamps it for Claude only): that backend has no queue to pull a
    // message back out of, so the cross is never offered there.
    const wireUuid = turn.queued ? turn.wireUuid : undefined;
    return (
      <MsgUser
        text={turn.streamingText}
        session={session}
        turnId={turnId}
        queued={turn.queued}
        onCancelQueued={
          wireUuid ? () => cancelQueued.mutate({ turnId, wireUuid }) : undefined
        }
        onSendNow={
          wireUuid && sendNowAvailable ? () => sendNow.mutate({ wireUuid }) : undefined
        }
        sendNowBusy={sendNowIsBusy(sendNow)}
        images={turn.images}
        onRewind={onRewind}
        onFork={onFork}
        forkBusy={forkBusy}
        goalAware={!isCodex}
      />
    );
  }
  return <MsgAI session={session} turnId={turnId} busy={busy} />;
}
