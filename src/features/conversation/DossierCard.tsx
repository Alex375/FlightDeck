// The "dossier" card an inline sub-agent and an inline workflow wear in the Soft and Instrument
// thread layouts (see conductor-layouts.css): a clickable band — an eyebrow (kind, type, state)
// over the title — and whatever the caller renders under it. One component so the two cards keep
// ONE markup, ONE state cascade and ONE keyboard behaviour: a new state, a resized orb or a fix
// to the band's accessibility lands on both at once.

import type { KeyboardEvent, ReactNode } from "react";
import { Dot, Ico } from "../../ui/kit";
import { StaticOrb } from "../../ui/orbs/ActivityOrb";

/** What the eyebrow says about the run. `off` = its outcome is unknown here (no task in memory
 *  after a restart): a neutral dot, never a made-up "Done". */
export type DossierState = "run" | "err" | "stop" | "done" | "off";

/** The eyebrow's state: its icon (the live orb while running) and its word. */
export function DossierStateLabel({ state, doneLabel = "Done" }: { state: DossierState; doneLabel?: string }) {
  switch (state) {
    case "run":
      return (
        <>
          <StaticOrb state="weaving" tone="--wf-run" display={13} />
          Running
        </>
      );
    case "err":
      return (
        <>
          <Ico name="alert" className="sm" />
          Failed
        </>
      );
    case "stop":
      return (
        <>
          <Ico name="stop" className="sm" />
          Stopped
        </>
      );
    case "done":
      return (
        <>
          <Ico name="check" className="sm" />
          {doneLabel}
        </>
      );
    case "off":
      return <Dot s="off" />;
  }
}

/** Whether a key press on the band activates it, the way a native button does (Enter, Space). */
export function isActivationKey(e: Pick<KeyboardEvent, "key" | "repeat">): boolean {
  return !e.repeat && (e.key === "Enter" || e.key === " " || e.key === "Spacebar");
}

export function DossierCard({
  kind,
  icon,
  label,
  type,
  state,
  doneLabel,
  title,
  chev,
  open,
  expanded,
  hasPopup,
  bandTitle,
  onActivate,
  children,
}: {
  /** Tints the card (its hue and ink). */
  kind: "agent" | "workflow";
  /** The eyebrow's icon and kind word ("Sub-agent", "Workflow"). */
  icon: string;
  label: string;
  /** The eyebrow's middle part (the agent's type, the workflow's current step), when there is one. */
  type?: string | null;
  state: DossierState;
  /** What a settled-and-delivered run says next to its check (a duration, say). */
  doneLabel?: string;
  /** The card's name: full text in its tooltip, ellipsed in place. */
  title: string;
  /** `chev` for a card that expands in place, `arrow` for one that opens elsewhere. */
  chev: "chev" | "arrow";
  /** The card is expanded in place (turns its chevron). */
  open?: boolean;
  /** Set for a band that expands/collapses in place, announced as such to assistive tech. */
  expanded?: boolean;
  /** Set for a band that opens a dialog. */
  hasPopup?: "dialog";
  /** The band's tooltip. */
  bandTitle?: string;
  /** Click, Enter or Space on the band. */
  onActivate: () => void;
  /** What sits under the band (live activity, the agent grid, an expanded body…). */
  children?: ReactNode;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Only the band itself: a key typed in something focusable inside the card is not a press.
    if (e.target !== e.currentTarget || !isActivationKey(e)) return;
    // Space would scroll the thread; Enter must not reach a form around it.
    e.preventDefault();
    onActivate();
  };
  return (
    <div className="cv-dossier" data-kind={kind} data-state={state} data-open={open ? "" : undefined}>
      <div
        className="cv-dossier-band"
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-haspopup={hasPopup}
        title={bandTitle}
        onClick={onActivate}
        onKeyDown={onKeyDown}
      >
        <div className="cv-dossier-eyebrow">
          <Ico name={icon} className="sm" />
          <span>{label}</span>
          {type ? <span className="cv-dossier-type">{type}</span> : null}
          <span className="cv-dossier-state">
            <DossierStateLabel state={state} doneLabel={doneLabel} />
          </span>
        </div>
        <div className="cv-dossier-title">
          <span className="cv-dossier-name" title={title}>
            {title}
          </span>
          <Ico name={chev} className="sm cv-dossier-chev" />
        </div>
      </div>
      {children}
    </div>
  );
}
