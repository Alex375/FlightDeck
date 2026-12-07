// Shared rendering for the grouped-steps transcript: a collapsible "Executed N
// steps" section (<ToolSection>) holding compact, individually-expandable step
// rows (<ToolStepRow>), plus the per-tool detail body (<ToolDetail>). Used VERBATIM
// by the live thread (ConductorThread) and the off-thread transcript
// (SubAgentTranscript) so the two never diverge — the live side feeds <LiveToolStep>
// (subscribes to the store for its result), the disk side feeds <StaticToolStep>
// (result handed in). Collapsed by default; an error is flagged ONLY by a small alert glyph
// on the row / section — no auto-expand, no red text (the user opens it on purpose).

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { JsonValue } from "../../ipc/client";
import { field } from "../../agent/ask";
import {
  usePendingPermission,
  usePermissionWait,
  useSessionState,
  useToolResult,
  useToolDuration,
  useToolStartedAt,
} from "../../store/conversationStore";
import { StepBar, WorkTicks, useLayout } from "./stepTimingViews";
import { QuietMount, useEnterFlag, useMountingRender } from "./smoothReveal";
import { useDisplay } from "../../store/display";
import { fmtDuration } from "../../agent/subagentMeta";
import { useNow } from "../../ui/useNow";
import { useWorkFold } from "../../store/workFold";
import { useFoldReveal } from "../find/foldReveal";
import { Ico } from "../../ui/kit";
import { useCollapseAnim } from "../../ui/useCollapseAnim";
import { DiffView } from "./DiffView";
import { applyPatchChanges, parseUnifiedDiff } from "./unifiedDiff";
import { MentionPathChip } from "./FileMention";
import { useTosseToolCards } from "./TosseToolCard";
import { QuestionnaireCard } from "./QuestionnaireAsk";
import { resultContentText } from "./resultText";
import { StreamMarkdown } from "./StreamMarkdown";
import { ToolResultBody } from "./ToolResultBody";
import { toolMeta } from "./toolMeta";
import { WebToolDetail } from "./WebSources";
import { useConversationTitles } from "./conversationRef";
import { flightdeckTargetIds, type FlightdeckLabelContext } from "./flightdeckTool";
import {
  basename,
  multiEdits,
  stepFilePath,
  stepIcon,
  stepLabel,
  stepSummary,
  type StepSummary,
  type ToolStep,
} from "./toolGroup";

export interface StepResult {
  content: JsonValue;
  isError: boolean;
}

// Re-exported for callers that historically imported it from here (the implementation now
// lives in the framework-free ./resultText so planStatus can share it without pulling React).
export { resultContentText };

/** Does this tool have an expandable detail body (diff / output / questionnaire / plan)? */
function hasDetailFor(name: string, input: JsonValue, result: StepResult | undefined): boolean {
  const kind = toolMeta(name, input).kind;
  return (
    kind === "edit" ||
    kind === "write" ||
    kind === "bash" ||
    name === "AskUserQuestion" ||
    name === "ExitPlanMode" ||
    !!result
  );
}

/** The expanded detail of a step: a diff (Edit/Write), the command + output (Bash),
 *  the questionnaire recap (AskUserQuestion), or the raw result body. */
export function ToolDetail({
  name,
  input,
  result,
}: {
  name: string;
  input: JsonValue;
  result: StepResult | undefined;
}) {
  const meta = toolMeta(name, input);

  // Safety net, not a live path: `groupBlocks` peels AskUserQuestion into its own `question`
  // segment (rendered by QuestionCard / SubAgentTranscript), so it never reaches a step row.
  // Kept so that if it ever did, an ask would still read as a questionnaire, not raw JSON.
  if (name === "AskUserQuestion") return <QuestionnaireCard input={input} result={result} />;

  // Codex's file-edit tool: `changes: [{path, kind, diff}]`, each `diff` a per-file unified
  // diff. Parse each into DiffView's line model (the result is authoritative — the input can
  // be frozen empty). No structured changes yet (still running) → fall through to the raw body.
  if (name === "ApplyPatch") {
    const changes = applyPatchChanges(input, result?.content);
    if (changes.length > 0)
      return (
        <>
          {changes.map((c, k) => (
            <DiffView key={k} path={c.path || undefined} lines={parseUnifiedDiff(c.diff)} kind={c.kind} />
          ))}
        </>
      );
    return result ? <ToolResultBody content={result.content} isError={result.isError} /> : null;
  }

  // The proposed plan (rare in a settled/sub-agent transcript, where the rich <PlanCard> is not
  // used): render the plan markdown so an expanded row isn't empty.
  if (name === "ExitPlanMode") return <StreamMarkdown text={field(input, "plan") ?? ""} />;

  if (meta.kind === "edit") {
    if (name === "MultiEdit")
      return (
        <>
          {multiEdits(input).map((e, k) => (
            <DiffView key={k} path={field(input, "file_path")} oldText={e.old} newText={e.next} />
          ))}
        </>
      );
    return (
      <DiffView
        path={field(input, "file_path")}
        oldText={field(input, "old_string") ?? ""}
        newText={field(input, "new_string") ?? ""}
      />
    );
  }

  if (meta.kind === "write")
    return <DiffView path={field(input, "file_path")} newText={field(input, "content") ?? ""} />;

  // Web research: render sources as clickable chips + the summary/page markdown,
  // instead of the raw <pre> dump. Only on a SUCCESSFUL result — an errored fetch
  // (404/timeout/blocked) falls through to ToolResultBody, which renders the error
  // body with its error styling (a source chip would falsely imply success).
  if ((name === "WebSearch" || name === "WebFetch") && result && !result.isError)
    return <WebToolDetail name={name} input={input} text={resultContentText(result.content) ?? ""} />;

  if (meta.kind === "bash")
    return (
      <>
        {meta.primaryArg ? <pre className="cv-tool-cmd wf-mono">{meta.primaryArg}</pre> : null}
        {result ? <ToolResultBody content={result.content} isError={result.isError} /> : null}
      </>
    );

  return result ? <ToolResultBody content={result.content} isError={result.isError} /> : null;
}

function SummaryBadge({ summary }: { summary: StepSummary }) {
  if (!summary) return null;
  if (summary.kind === "diff")
    return (
      <span className="cv-step-sum wf-mono">
        <span className="cv-step-add">+{summary.added}</span>{" "}
        <span className="cv-step-del">−{summary.removed}</span>
      </span>
    );
  return <span className="cv-step-sum">{summary.text}</span>;
}

/** What a step is doing, stamped as `data-state` on its row: the Soft and Instrument layouts
 *  draw it (shimmer / hatched bar / amber pause) instead of the Classic dot and check. */
export type StepState = "run" | "wait" | "err" | "ok" | "idle";

/** One compact, expandable row inside a section. Presentational: the live and disk
 *  wrappers resolve the result and hand the body in as `children`. */
export function ToolStepRow({
  icon,
  label,
  filePath,
  summary,
  isError,
  running,
  hasDetail,
  time,
  state = "idle",
  bar,
  enter = false,
  children,
}: {
  icon: string;
  label: string;
  /** When the step's primary argument is a file, the label opens it in the editor. */
  filePath: string | null;
  summary: StepSummary;
  isError: boolean;
  running: boolean;
  hasDetail: boolean;
  /** Optional timing chip (live counter while running, frozen once done) shown at the row's
   *  right, before the status glyph. Omitted on disk transcripts / when the pref is off. */
  time?: ReactNode;
  /** What the step is doing (see {@link StepState}). */
  state?: StepState;
  /** The Instrument layout's time bar (where the step sits on its run's time axis). */
  bar?: ReactNode;
  /** It arrived live: fade it in ("Smooth streaming"). */
  enter?: boolean;
  children: ReactNode;
}) {
  // An error is NOT auto-expanded and NOT reddened — it's flagged only by the small alert
  // glyph (cv-step-errico) on the right. The user opens the row on purpose to inspect it.
  const [open, setOpen] = useState(false);
  const toggle = hasDetail ? () => setOpen((o) => !o) : undefined;

  return (
    <div className="cv-step" data-state={state} data-enter={enter ? "" : undefined}>
      <div
        className="cv-step-h"
        onClick={toggle}
        role={toggle ? "button" : undefined}
        aria-expanded={hasDetail ? open : undefined}
        style={toggle ? { cursor: "pointer" } : undefined}
      >
        <Ico name={icon} className="sm cv-step-ico" />
        {(() => {
          // The whole row toggles the detail; only the file NAME is a clickable mention
          // that opens the file. Split "Edit foo.ts" → "Edit " (toggles) + chip("foo.ts")
          // (the chip stops propagation, so it opens instead of toggling).
          // `stepRow` marks this as the surface the "clickable file paths (Read/Write
          // tools)" pref governs: off → the whole row is a plain expander, and the file
          // is still reachable from the filename in the expanded diff/snippet header.
          const base = filePath ? basename(filePath) : null;
          if (filePath && base && label.endsWith(base)) {
            return (
              <span className="cv-step-t" title={label}>
                {label.slice(0, label.length - base.length)}
                <MentionPathChip path={filePath} display={base} stepRow />
              </span>
            );
          }
          return (
            <span className="cv-step-t" title={label}>
              {label}
            </span>
          );
        })()}
        <SummaryBadge summary={summary} />
        {bar}
        <span className="cv-step-end">
          {time}
          {running ? (
            <span className="cv-step-run" aria-label="running" />
          ) : isError ? (
            <Ico name="alert" className="sm cv-step-errico" />
          ) : (
            <Ico name="check" className="sm cv-step-okico" />
          )}
          {hasDetail ? (
            <span className="cv-step-chev" data-open={open ? "1" : undefined}>
              <Ico name="chev" className="sm" />
            </span>
          ) : null}
        </span>
      </div>
      {open && hasDetail ? <div className="cv-step-b">{children}</div> : null}
    </div>
  );
}

/** What a Flight Deck call's label needs beyond its input: its result, and the live names of
 *  the conversations it targets. Subscribes to nothing for any other tool (no target ids). */
export function useFlightdeckLabelContext(
  step: ToolStep | null,
  result: JsonValue | undefined,
): FlightdeckLabelContext {
  const titleOf = useConversationTitles(step ? flightdeckTargetIds(step.name, step.input, result) : []);
  return { result, titleOf };
}

/** The live counter on a RUNNING tool row (its own leaf so the 1 Hz tick doesn't re-render
 *  the row). Ticks once past ~1s (floored) so fast tools don't flash a 0s. */
function RunningToolTime({ session, toolUseId }: { session: string; toolUseId: string }) {
  const startedAt = useToolStartedAt(session, toolUseId);
  const now = useNow(1000);
  if (startedAt == null) return null;
  const elapsed = now - startedAt;
  if (elapsed < 1000) return null;
  return (
    <span className="cv-step-time wf-mono">{fmtDuration(Math.floor(elapsed / 1000) * 1000)}</span>
  );
}

/** How long a step has been waiting on the user's permission, live (the Soft and Instrument
 *  layouts show it in amber with a pause mark; Classic keeps its running dot). */
function WaitTime({ session, toolUseId }: { session: string; toolUseId: string }) {
  const wait = usePermissionWait(session, toolUseId);
  const now = useNow(1000);
  if (!wait) return null;
  return (
    <span className="cv-step-wait wf-mono">
      <i aria-hidden="true" />
      {fmtDuration(Math.floor(Math.max(0, now - wait.from) / 1000) * 1000)}
    </span>
  );
}

/**
 * A step in the LIVE thread: subscribes to its own result + the session's busy flag.
 * `active` marks a step that belongs to the actively streaming turn; only then may a
 * resultless step show the running spinner. Without it, a resultless step in a PAST
 * turn (e.g. a tool_use left without a tool_result by an interrupt) would falsely spin
 * whenever the session goes busy on a later turn — the session busy flag is global.
 */
export function LiveToolStep({
  session,
  step,
  active = false,
}: {
  session: string;
  step: ToolStep;
  active?: boolean;
}) {
  const result = useToolResult(session, step.id);
  const state = useSessionState(session);
  const showToolTime = useDisplay((s) => s.showToolTime);
  // A TOSSE lookup wears the CRM's rose and reads "Read tasks · 12 tasks"; off, it is the
  // anonymous plug + `claude ai TOSSE : get_tasks` it always was.
  const tosseCards = useTosseToolCards();
  const services = useDisplay((s) => s.mcpServiceLogos);
  const frozen = useToolDuration(session, step.id);
  const joined: StepResult | undefined = result
    ? { content: result.content, isError: result.isError }
    : undefined;
  const running = active && !result && (state?.busy ?? false);
  const isError = result?.isError ?? false;
  const layout = useLayout();
  const enter = useEnterFlag(session);
  // Waiting on the user's permission: the request is pending for THIS tool call.
  const waiting = usePendingPermission(session, step.id) != null && !result;
  const stepState: StepState = isError ? "err" : waiting ? "wait" : running ? "run" : result ? "ok" : "idle";
  const fd = useFlightdeckLabelContext(step, joined?.content);
  const summary = stepSummary(
    step.name,
    step.input,
    joined ? resultContentText(joined.content) : null,
    tosseCards,
  );
  // Timing chip: live counter while running, frozen value once the result lands. Gated on
  // the pref; nothing for a resultless past step (no result, not running → unknown).
  const time = waiting && layout !== "classic" ? (
    <WaitTime session={session} toolUseId={step.id} />
  ) : !showToolTime ? null : running ? (
    <RunningToolTime session={session} toolUseId={step.id} />
  ) : frozen != null ? (
    <span className="cv-step-time wf-mono">{fmtDuration(frozen)}</span>
  ) : null;
  return (
    <ToolStepRow
      icon={stepIcon(step.name, tosseCards, services)}
      label={stepLabel(step.name, step.input, tosseCards, fd, services)}
      filePath={stepFilePath(step.input)}
      summary={summary}
      isError={isError}
      running={running}
      hasDetail={hasDetailFor(step.name, step.input, joined)}
      time={time}
      state={stepState}
      enter={enter}
      bar={layout === "instrument" ? <StepBar session={session} toolUseId={step.id} active={active} /> : null}
    >
      <ToolDetail name={step.name} input={step.input} result={joined} />
    </ToolStepRow>
  );
}

/** A step in a settled transcript (disk): result handed in, never running. */
export function StaticToolStep({ step, result }: { step: ToolStep; result: StepResult | undefined }) {
  const isError = result?.isError ?? false;
  const tosseCards = useTosseToolCards();
  const services = useDisplay((s) => s.mcpServiceLogos);
  const fd = useFlightdeckLabelContext(step, result?.content);
  const summary = stepSummary(
    step.name,
    step.input,
    result ? resultContentText(result.content) : null,
    tosseCards,
  );
  return (
    <ToolStepRow
      icon={stepIcon(step.name, tosseCards, services)}
      label={stepLabel(step.name, step.input, tosseCards, fd, services)}
      filePath={stepFilePath(step.input)}
      summary={summary}
      isError={isError}
      running={false}
      hasDetail={hasDetailFor(step.name, step.input, result)}
      state={isError ? "err" : result ? "ok" : "idle"}
    >
      <ToolDetail name={step.name} input={step.input} result={result} />
    </ToolStepRow>
  );
}

/** The collapsible run container. Collapsed by default; auto-opens only while the run is
 *  actively running (`live`) — so its steps appear live with their spinner — then collapses
 *  to the header once the run settles. A contained error does NOT auto-open it: it's flagged
 *  by the small alert glyph on the header (no red title). */
export function ToolSection({
  title,
  errored,
  live,
  state,
  enter = false,
  children,
}: {
  title: string;
  errored: boolean;
  /** True while this is the actively-running trailing run of the live turn: the section
   *  stays expanded so steps appear live (spinner → result), then collapses on settle. */
  live?: boolean;
  /** What the run is doing, stamped as `data-state` (the Instrument rail draws it). */
  state?: "run" | "wait" | "done";
  /** It arrived live: fade it in ("Smooth streaming"). */
  enter?: boolean;
  children: ReactNode;
}) {
  // Expanded only while actively running (`live`); collapses once the run settles. An error
  // does NOT auto-expand the section nor redden its title — it's flagged only by the small
  // alert glyph (rendered below off `errored`) on the right.
  const [open, setOpen] = useState(Boolean(live));
  useEffect(() => {
    setOpen(Boolean(live));
  }, [live]);
  // Open/close as a movement rather than a cut — including the automatic collapse on settle,
  // which used to make the run's rows vanish under a chevron that merely rotated.
  const { mounted, expanded, settling } = useCollapseAnim(open);
  // Rows mounting with the section arrive with it; rows shown by opening it later were there.
  const mounting = useMountingRender();

  return (
    <div className="cv-steps" data-state={state} data-enter={enter ? "" : undefined}>
      <button
        type="button"
        className="cv-steps-h"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <Ico name="layers" className="sm cv-steps-ico" />
        <span className="cv-steps-t">{title}</span>
        {errored ? <Ico name="alert" className="sm cv-steps-errico" /> : null}
        <span className="cv-steps-chev" data-open={open ? "1" : undefined}>
          <Ico name="chev" className="sm" />
        </span>
      </button>
      {mounted ? (
        <div
          className="cv-collapse"
          data-open={expanded ? "1" : undefined}
          data-settling={settling ? "1" : undefined}
        >
          <div className="cv-steps-b">
            <QuietMount quietOnMount={!mounting}>{children}</QuietMount>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The "clean output" fold: one collapsible block holding a response's intermediate work
 * (tool runs, thinking, in-between prose, sub-agents), so only the response's concluding
 * message stays in clear. Collapsed by default. Shared by the live thread (ConductorThread's
 * CleanBlocks) and the disk transcript (SubAgentTranscript) so the fold looks identical in
 * both — the live side spans the live→settled transition, the disk side is always settled.
 */
export function ClaudeWorkBlock({
  count,
  landCount,
  hidden = false,
  children,
  foldConv,
  foldKey,
  jumpAnchors,
  stepIds,
}: {
  count: number;
  /** The count whose growth means work LANDED in the block (the pulse), when it differs from
   *  the shown `count` — a card coming back from stepping aside is no arrival. */
  landCount?: number;
  /** Nothing in it to show right now (its only card steps aside): kept MOUNTED but not
   *  displayed, so the children keep their state until they show again. */
  hidden?: boolean;
  children: ReactNode;
  /** When BOTH are set, the open/collapsed state is remembered per conversation across
   *  switches (and app restarts) via the workFold store — the live thread passes them.
   *  Omitted in the sub-agent disk transcript (drill-down), which keeps ephemeral local
   *  state: the clean-output memory applies to the main thread only. */
  foldConv?: string;
  foldKey?: string;
  /** tool_use ids of the "message sent" cards folded inside. Stamped on the block (with its
   *  fold key) so a jump to one of those messages can find the block and open it — a closed
   *  block does not mount its children, so the card itself is not in the DOM to be found. */
  jumpAnchors?: string[];
  /** The tool_use ids folded inside: the Instrument layout draws one tick per step in the header. */
  stepIds?: readonly string[];
}) {
  const persisted = Boolean(foldConv && foldKey);
  const layout = useLayout();
  const enter = useEnterFlag(foldConv ?? "");
  const anchored = persisted && !!jumpAnchors?.length;
  // Hooks run unconditionally (persisted or not); we just pick which state drives the UI.
  const storeOpen = useWorkFold((s) =>
    persisted ? (s.open[foldConv!]?.[foldKey!] ?? false) : false,
  );
  const toggleStore = useWorkFold((s) => s.toggle);
  // A find bar searching this conversation's folded work holds every fold open meanwhile —
  // without touching the remembered state above (see find/foldReveal.ts).
  const revealed = useFoldReveal((s) => (persisted ? !!s.on[foldConv!] : false));
  const [localOpen, setLocalOpen] = useState(false);
  const open = persisted ? storeOpen || revealed : localOpen;
  const onToggle = persisted
    ? () => toggleStore(foldConv!, foldKey!)
    : () => setLocalOpen((o) => !o);
  const { mounted, expanded, settling } = useCollapseAnim(open);
  // Work mounting with the block arrives with it; work shown by opening it later was there.
  const mounting = useMountingRender();
  // Landing signal. In clean output the work flies UP into this block, so the block
  // acknowledges the arrival — otherwise you see an item leave and never learn where it went.
  // The count itself still increments at take-off (when the fold rule moves); only the pulse
  // is delayed by the flight time, in CSS. `land` is a sequence, not a flag: re-keying the
  // glyph is what REPLAYS the animation when several items land in a row (a CSS animation
  // does not restart just because an attribute's value changed).
  const [land, setLand] = useState(0);
  const arrivals = landCount ?? count;
  const prevCount = useRef(arrivals);
  useEffect(() => {
    if (arrivals > prevCount.current) setLand((n) => n + 1);
    prevCount.current = arrivals;
  }, [arrivals]);
  // Backend-neutral label (the fold serves both Claude and Codex conversations),
  // matching the neighbouring labels ("Executed N steps").
  const label = count > 0 ? `Work · ${count} step${count > 1 ? "s" : ""}` : "Work";
  return (
    <div
      className="cv-work"
      hidden={hidden}
      // The step count, drawn as the fold's node on the Instrument rail.
      data-count={count}
      data-enter={enter ? "" : undefined}
      data-jump-anchors={anchored ? jumpAnchors!.join(" ") : undefined}
      data-fold-key={anchored ? foldKey : undefined}
      // Lets the find bar open, for real, the fold holding the hit it closes on.
      data-work-fold={persisted ? foldKey : undefined}
    >
      <button
        type="button"
        className="cv-work-h"
        onClick={onToggle}
        aria-expanded={open}
        data-land={land > 0 ? land : undefined}
        // Chrome ("Work · 3 steps"), not conversation text: ⌘F does not count it.
        data-find-skip=""
      >
        <Ico key={land} name="spark" className="sm cv-work-ico" />
        <span className="cv-work-t">{label}</span>
        {layout === "instrument" && foldConv && stepIds?.length ? <WorkTicks session={foldConv} ids={stepIds} /> : null}
        <span className="cv-work-chev" data-open={open ? "1" : undefined}>
          <Ico name="chev" className="sm" />
        </span>
      </button>
      {mounted ? (
        <div
          className="cv-collapse"
          data-open={expanded ? "1" : undefined}
          data-settling={settling ? "1" : undefined}
        >
          <div className="cv-work-b">
            <QuietMount quietOnMount={!mounting}>{children}</QuietMount>
          </div>
        </div>
      ) : null}
    </div>
  );
}
