// Conductor design-system primitives, ported to typed React from the design
// handoff's wirekit.jsx. Uses the global class-based stylesheet (conductor-wirekit.css).
import {
  cloneElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
// The plan-usage wording (reset countdowns, « updated … ago », scoped-cap labels) lives in a pure
// module shared with the side panel's Plan usage widget — see planUsageFormat.ts.
import { fmtAgo, fmtReset, resetToEpochSeconds, scopedUsageLabel } from "./planUsageFormat";
import { paceDetail, paceExplain, paceLabel, windowPace, type PlanPace } from "./planPace";
import { Tooltip } from "./Tooltip";
import { TosseMark } from "./TosseMark";
import { ServiceMark } from "./ServiceMark";
import { SERVICE_ICON_PREFIX } from "../agent/mcpServices";
import { useDisplay } from "../store/display";

const WF_PATHS: Record<string, string> = {
  chat: "M3 11.5a6.5 6 0 0 1 6.5-6h1A6.5 6 0 0 1 17 11.5 6.5 6 0 0 1 10.5 17H6l-2.5 2v-3.2A6.4 6.4 0 0 1 3 11.5Z",
  grid: "M4 4h6v6H4zM12 4h6v6h-6zM4 12h6v6H4zM12 12h6v6h-6z",
  layers: "M11 3 3 7l8 4 8-4-8-4ZM3 13l8 4 8-4M3 10l8 4 8-4",
  folder: "M3 6a1 1 0 0 1 1-1h4l2 2h6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6Z",
  /** The folder with a plus — "create a folder here". */
  folderPlus: "M3 6a1 1 0 0 1 1-1h4l2 2h6a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6ZM10 9.5v5M7.5 12h5",
  /** A house — a user's home folder. */
  home: "M3.5 10.5 11 4l7.5 6.5M5.5 9v8.5h4.2v-4.5h2.6v4.5h4.2V9",
  /** Three panes side by side — a column view. */
  columns: "M4 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1ZM8.7 5v12M13.3 5v12",
  /** A laptop — this computer, as opposed to a paired server. */
  laptop: "M5 5h12a1 1 0 0 1 1 1v8H4V6a1 1 0 0 1 1-1ZM2.5 14h17l-.8 2.2a1 1 0 0 1-.9.6H4.2a1 1 0 0 1-.9-.6Z",
  /** A disk — a filesystem's root. */
  drive: "M3.5 12.5h15v4a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1ZM3.5 12.5l2.2-6.8a1 1 0 0 1 1-.7h8.6a1 1 0 0 1 1 .7l2.2 6.8M15 15h.01",
  branch: "M7 4v9m0 0a2 2 0 1 0 0 .01M7 13a6 6 0 0 0 6-6m0 0a2 2 0 1 0 0-.01M16 7v0",
  play: "M7 5l9 6-9 6V5Z",
  pause: "M8 5v12M14 5v12",
  stop: "M6 6h10v10H6z",
  check: "M4 11l5 5 9-11",
  plus: "M11 4v14M4 11h14",
  search: "M9.5 4a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11ZM14 14l4 4",
  dots: "M5 11h.01M11 11h.01M17 11h.01",
  arrow: "M5 11h12m-5-6 6 6-6 6",
  // A "reply"/return arrow — marks the user's own last message on a Flight Deck card.
  reply: "M9 7 5 11l4 4M5 11h7a4 4 0 0 0 4-4V5",
  bell: "M6 9a5 5 0 0 1 10 0c0 4 2 5 2 5H4s2-1 2-5ZM9 18a2 2 0 0 0 4 0",
  /** A microphone — the voice-agent mic open/close button. */
  mic: "M11 3.5a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0V6A2.5 2.5 0 0 1 11 3.5ZM6 11a5 5 0 0 0 10 0M11 16v2.5M8.5 18.5h5",
  /** A headset — the voice-session (mode) arm/disarm button. */
  headset: "M4.5 12v-1a6.5 6.5 0 0 1 13 0v1M4.5 12h1.8a.7.7 0 0 1 .7.7v3.1a.7.7 0 0 1-.7.7H5.2a.7.7 0 0 1-.7-.7ZM17.5 12h-1.8a.7.7 0 0 0-.7.7v3.1a.7.7 0 0 0 .7.7h1.1a.7.7 0 0 0 .7-.7ZM17.5 16.5v.8a2 2 0 0 1-2 2H13",
  clock: "M11 5a6 6 0 1 1 0 12 6 6 0 0 1 0-12ZM11 8v3l2 2",
  // The two glyphs the TOSSE view's status sections need, mirroring the CRM Briefing's own
  // icons: an eye for « En revue » and a dotted circle for « En attente ».
  eye: "M2.5 11S6 5.5 11 5.5 19.5 11 19.5 11 16 16.5 11 16.5 2.5 11 2.5 11ZM11 8.6a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8Z",
  /** Disclosure chevron, pointing DOWN (open). Rotate it to show a collapsed state. */
  chevron: "M5.5 8.5 11 14l5.5-5.5",
  /** A robot head — marks an action taken through the MCP server, as the CRM does. */
  bot: "M7 9h8a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 15 16H7a1.5 1.5 0 0 1-1.5-1.5v-4A1.5 1.5 0 0 1 7 9ZM11 6.5V9M9 12.2h.01M13 12.2h.01M4 11.5v2M18 11.5v2",
  circledot: "M11 4.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13ZM11 9.6a1.4 1.4 0 1 1 0 2.8 1.4 1.4 0 0 1 0-2.8Z",
  file: "M6 3h6l4 4v11a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM12 3v4h4",
  diff: "M11 4v6m-3-3h6M5 16h12",
  term: "M4 5h14v12H4zM7 9l3 2-3 2M12 13h3",
  send: "M4 11 18 4l-5 14-3-6-6-1Z",
  cog: "M11 8.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5ZM11 3v2M11 17v2M3 11h2M17 11h2M5 5l1.5 1.5M16 16l-1.5-1.5M5 17l1.5-1.5M16 6l-1.5 1.5",
  list: "M7 5h11M7 11h11M7 17h11M3.5 5h.01M3.5 11h.01M3.5 17h.01",
  spark: "M11 3v4M11 15v4M3 11h4M15 11h4M6 6l2.5 2.5M16 16l-2.5-2.5M6 16l2.5-2.5M16 6l-2.5 2.5",
  key: "M13.5 4a4.5 4.5 0 1 0 3.2 7.7L19 14l-1.5 1.5L16 14l-1.5 1.5L13 14l1.3-1.3A4.5 4.5 0 0 0 13.5 4Zm-.5 3.5h.01",
  alert: "M11 4 3 17h16L11 4ZM11 9v4M11 16h.01",
  ask: "M8 8.5a3 3 0 1 1 4.2 2.7c-.8.4-1.2 1-1.2 1.9M11 16h.01",
  gauge: "M4 15a7 7 0 0 1 14 0M11 15l3.5-3.5",
  pulse: "M3 11h4l2-4 3 8 2-5 2 1h3",
  bolt: "M12 3 5 13h5l-1 8 7-10h-5l1-8Z",
  shield: "M11 3 4 6v5c0 4 3 6 7 8 4-2 7-4 7-8V6l-7-3Z",
  commit: "M3 11h5m6 0h5M11 8a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
  pr: "M7 6v9M7 6a2 2 0 1 0-.01 0ZM7 15a2 2 0 1 0 .01 0ZM15 16a2 2 0 1 0 .01 0ZM15 14V9a2 2 0 0 0-2-2h-3l2.5-2.5M9.5 7 12 9.5",
  chev: "M6 9l5 5 5-5",
  refresh: "M4.5 11a6.5 6.5 0 0 1 11-4.7M15.5 3.5v3h-3M17.5 11a6.5 6.5 0 0 1-11 4.7M6.5 18.5v-3h3",
  restart: "M17 11a6 6 0 1 1-2.2-4.6M17 5.5V9.5H13",
  form: "M5 4h12v14H5zM8 8h6M8 11h6M8 14h3",
  diamond: "M11 3 18 11 11 19 4 11Z",
  stopc: "M6 6h10v10H6z",
  trash: "M4 6h14M9 6V4h4v2M6 6l1 12h8l1-12M9.5 9.5v6M12.5 9.5v6",
  x: "M6 6l10 10M16 6 6 16",
  code: "M8 7l-4 4 4 4M14 7l4 4-4 4",
  splith: "M4 5h14v12H4zM11 5v12",
  splitv: "M4 5h14v12H4zM4 11h14",
  sidebar: "M4 5h14v12H4zM9 5v12",
  // An IDE window: explorer column on the left, a panel under the editor — the IDE view
  // and every "Open in IDE" entry point. Distinct from `code` (the conversation's editor).
  ide: "M4 5h14v12H4zM9 5v12M9 12.5h9",
  sidebarR: "M4 5h14v12H4zM13 5v12",
  power: "M11 4v7M7.3 6.8a6 6 0 1 0 7.4 0",
  globe: "M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16ZM3 11h16M11 3c2.4 2.2 2.4 13.8 0 16M11 3c-2.4 2.2-2.4 13.8 0 16",
  // A paired SERVER — a mast on a base, broadcasting. Distinct from `globe`, which stays
  // for the NETWORK sense (the claude.ai bridge, a phone relay, an MCP server reached over
  // http): a VPS of your own is a machine you reach, not the internet. Alexandre picked
  // this one over a rack unit: what matters at a glance is that the thing is REACHING you
  // from somewhere, and a transmitting mast says that where a stack of bars says "list".
  // ⚠️ The two arcs are spaced for the 13px this renders at — arcs any closer than these
  // land under a pixel apart once scaled down, and merge into one smudge. Don't add a
  // third, and don't tighten the gap.
  server: "M11 9.6v8.9M8.5 18.5h5M7.9 7.6a4.4 4.4 0 0 1 6.2 0M5.4 5.2a8 8 0 0 1 11.2 0",
  // The same mast, out of reach: base and pole kept so it is recognisably the SAME
  // object, both arcs replaced by one stroke through where they were, carried on down
  // across the pole so the whole glyph reads as crossed out. Shape carries the meaning
  // here on purpose — the mark also turns red, but a red-only difference is invisible to
  // anyone who doesn't separate those hues, and this is the one state in the sidebar you
  // must not miss. ⚠️ The arcs are REPLACED, not struck through: at the 13px this
  // renders at, a slash crossing two arcs and a pole is three strokes inside four pixels
  // and resolves to a blob.
  serverOff: "M11 9.6v8.9M8.5 18.5h5M5.4 5.2 16.6 16.4",
  // A push-pin — "the default", a choice that stays until changed (a TOSSE project's
  // default place to run). The body is one closed shape, so a caller can FILL it
  // (`fill: currentColor`) to say "this one is pinned" against the outline's "pin this".
  pin: "M8 3.5h6M9.5 3.5v4.2L6.5 12h9l-3-4.3V3.5M11 12v6.5",
  // A magic wand + sparkle — a skill/command invocation.
  wand: "M4 18 13 9M15 3l.9 2.1L18 6l-2.1.9L15 9l-.9-2.1L12 6l2.1-.9z",
  // A document with a sparkle — a published `Artifact` (a generated, hosted deliverable).
  // Distinct from `file` (plain doc), `globe` (remote control) and `layers` (extensions).
  artifact: "M6 3h6l4 4v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM12 3v4h4M10 10l1 2 2 1-2 1-1 2-1-2-2-1 2-1z",
  // A plug — an MCP server tool call.
  plug: "M7 3v4M13 3v4M5 7h10v2a5 5 0 0 1-10 0V7ZM10 14v5",
  // File-explorer context-menu glyphs (rename / copy / cut / paste / copy-path / reveal).
  pencil: "M5 17l.7-3.3L14 5l3 3-8.3 8.3L5 17ZM12.5 6.5l3 3",
  copy: "M9 9h7v7H9zM6 13H5V5h8v1",
  scissors: "M7 7l8 8M7 15l8-8M6 5.4a1.7 1.7 0 1 0 0 3.3 1.7 1.7 0 0 0 0-3.3M6 13.3a1.7 1.7 0 1 0 0 3.3 1.7 1.7 0 0 0 0-3.3",
  clipboard: "M9 6H6v11h10V6h-3M9 5h4v2H9z",
  link: "M9 12a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-1 1M12 9a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l1-1",
  external: "M8 5H5v12h12v-3M12 5h5v5M17 5l-7 7",
  // Notification-sound toggle: a speaker cone with two "sound" arcs (on) vs. an
  // X where the arcs were (muted).
  volume: "M4 8.5h3l4-3v11l-4-3H4zM14 8.5a4 4 0 0 1 0 5M16.5 6.5a7 7 0 0 1 0 9",
  mute: "M4 8.5h3l4-3v11l-4-3H4zM14.5 9l4 4M18.5 9l-4 4",
  // A steaming coffee mug — the "Caffeinate" (keep the Mac awake) toggle.
  coffee: "M5 9h8v5a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3zM13 11h1.5a2 2 0 0 1 0 4H13M8 4c1 1-1 2 0 3.2M11 4c1 1-1 2 0 3.2",
  // The four Caffeinate modes, one glyph each (the tray button takes the selected mode's).
  // The coffee itself and the pupil are FILLED (`WF_FILLS`): a level line inside a stroked
  // mug reads as a dash, a filled half reads as "half full" even at 13 px.
  // Light: a mug half full, no steam — awake only while the agents work.
  coffeeLight: "M4.5 8h9.5v6.5a3.5 3.5 0 0 1-3.5 3.5H8a3.5 3.5 0 0 1-3.5-3.5zM14 10.2h1.3a2.4 2.4 0 0 1 0 4.8H14",
  // Hard: the mug full to the brim and steaming — always awake.
  coffeeHard: "M4.5 8h9.5v6.5a3.5 3.5 0 0 1-3.5 3.5H8a3.5 3.5 0 0 1-3.5-3.5zM14 10.2h1.3a2.4 2.4 0 0 1 0 4.8H14M7.8 2.8c-.9 1 .9 1.7 0 2.9M11.2 2.8c-.9 1 .9 1.7 0 2.9",
  // Night Watch: the night guard's flashlight on its rounds — a torch tilted 45° (rounded
  // body, flared head, filled lens) throwing three rays up-right. Drawn horizontally and
  // rotated with scratch tooling, hence the absolute coordinates.
  nightwatch:
    "M3.22 15.95A1.5 1.5 0 0 1 3.22 13.83L6.76 10.29L6.76 6.76L8.88 4.64L17.36 13.12L15.24 15.24L11.71 15.24L8.17 18.78A1.5 1.5 0 0 1 6.05 18.78ZM15.1 6.9L17.22 4.78M12.34 4.85L12.48 2.02M17.15 9.66L19.98 9.52",
  // Insomnia: a two-tone capsule — whatever it takes to never sleep, even lid closed.
  insomnia: "M9.6 18.8 3.2 12.4a4.5 4.5 0 1 1 6.4-6.4l6.4 6.4a4.5 4.5 0 1 1-6.4 6.4Z",
  // A bullseye / target — an active `/goal` (Claude working toward a completion condition).
  target: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M11 7.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4M11 11h.01",
  // Up/down arrows — manual reordering (drag to arrange). The "Reordering" settings tab.
  reorder: "M7 8l3-3 3 3M10 5v6M17 14l-3 3-3-3M14 17v-6",
  // A six-dot drag handle — the affordance shown inside the Flight Deck drag ghost.
  grip: "M8 6h.01M14 6h.01M8 11h.01M14 11h.01M8 16h.01M14 16h.01",
  /** Two overlapping people — the Claude ACCOUNT control (which subscription a
   *  conversation runs on) and its Settings row. Reads as "several identities", which a
   *  single-person glyph would not. */
  users: "M9 5.5a2.75 2.75 0 1 1 0 5.5 2.75 2.75 0 0 1 0-5.5ZM3.5 17.5a5.5 5.5 0 0 1 11 0M14.5 6.2a2.6 2.6 0 0 1 0 4.9M16.5 17.5a4.6 4.6 0 0 0-2-3.8",
};

/** Every glyph the kit can draw, for the custom-button icon picker. Derived from the
 *  path table rather than duplicated, so a glyph added above is offered immediately. */
export const ICON_NAMES: readonly string[] = Object.keys(WF_PATHS);

/** Optional FILLED sub-shape of a glyph (drawn in `currentColor`, no stroke, UNDER its
 *  stroked path). Used where an outline cannot say it: the coffee in a mug, a lens, a pill's
 *  colour. Each fill runs to the outline's own coordinates (the stroke's centre line), so the
 *  stroke covers its edge and no sliver shows between the two. Keyed like `WF_PATHS`; a glyph
 *  without an entry is stroke-only. */
const WF_FILLS: Record<string, string> = {
  // Light: the lower half of the mug (same walls and bottom radius as the outline).
  coffeeLight: "M4.5 12.6h9.5v1.9a3.5 3.5 0 0 1-3.5 3.5H8a3.5 3.5 0 0 1-3.5-3.5z",
  // Hard: the whole mug, up to the brim.
  coffeeHard: "M4.5 8h9.5v6.5a3.5 3.5 0 0 1-3.5 3.5H8a3.5 3.5 0 0 1-3.5-3.5z",
  // Night Watch: the torch's flared head, flush with its outline.
  nightwatch: "M6.76 10.29L6.76 6.76L8.88 4.64L17.36 13.12L15.24 15.24L11.71 15.24Z",
  // Insomnia: the capsule's upper half, to the outline (cap centre 6.4,9.2, R 4.5).
  insomnia: "M12.78 9.22L9.58 6.02A4.5 4.5 0 0 0 3.22 12.38L6.42 15.58Z",
};

export function Ico({ name, className }: { name: string; className?: string }) {
  // `tosse` is not a path in the glyph table: the CRM's rose is a multi-shape brand mark, and
  // routing it through <Ico> is what lets the shared, table-driven surfaces (a tool step row,
  // a card tile) ask for it by name like any other icon. Its own class carries the sizing and
  // the bichrome accent — see `.wf-tosse-mark`.
  if (name === "tosse") return <TosseCrmMark className={className} />;
  // `flightdeck` — the app's OWN mark (the aircraft), worn by a call to its in-app MCP server.
  if (name === "flightdeck") return <TosseMark tight className={"wf-fd-mark " + (className || "")} />;
  // `svc:<id>` — the logo of the service an MCP call went to (Gmail, Qonto, Playwright…).
  if (name.startsWith(SERVICE_ICON_PREFIX))
    return <ServiceMark id={name.slice(SERVICE_ICON_PREFIX.length)} className={className} />;
  const d = WF_PATHS[name] || WF_PATHS.dots;
  const fill = WF_FILLS[name];
  return (
    <svg className={"wf-ico " + (className || "")} viewBox="0 0 22 22" aria-hidden="true">
      {/* The fill goes UNDER the stroke, so it can run to the outline's centre line with no
          sliver between the two (an inset fill leaves thin dark gaps along the stroke). */}
      {fill ? <path className="wf-ico-fill" d={fill} /> : null}
      <path d={d} />
    </svg>
  );
}

/** The TOSSE (CRM) brand mark — "La Rose": a compass rose between two code chevrons.
 *  Ported from the CRM's own asset (`apps/frontend/public/logo.svg` /
 *  `components/shared/tosse-logo.tsx`), inlined so it tints crisply at small sizes with no
 *  asset fetch — same approach as the Claude and Codex marks below.
 *
 *  ⚠️ NOT to be confused with `TosseMark` (src/ui/TosseMark.tsx), which is THIS app's own
 *  logo (the Flight Deck aircraft). This one identifies the external CRM we connect to.
 *
 *  The source art tints its north needle with `--logo-accent`, falling back to
 *  `currentColor`. That variable IS set, globally, by `.wf-tosse-mark` in
 *  `conductor-wirekit.css` (to the CRM's own `#e05a40`): the rose is bichrome in TOSSE's UI
 *  — body in the text colour, north needle in the brand accent — and carrying that here is
 *  what makes it read as the real logo rather than a flattened silhouette. On the Settings
 *  tile it therefore sits on a NEUTRAL plate (`plate="neutral"`), not a filled brand one,
 *  which would swallow the needle. The one place that deliberately flattens it back to
 *  monochrome is the hollow, unlinked repository badge (`.cv-tosse-badge:not(.linked)`).
 *
 *  The viewBox is cropped to the artwork (the standalone asset carries generous padding),
 *  so the mark fills its 24px box instead of floating inside it. */
export function TosseCrmMark({ className }: { className?: string }) {
  return (
    <svg
      className={"wf-tosse-mark " + (className || "")}
      viewBox="56 26 208 148"
      fill="currentColor"
      role="img"
      aria-label="TOSSE"
    >
      <polygon points="157,90 160,32 163,90" />
      <polygon points="163,110 160,168 157,110" />
      <polygon points="150,103 88,100 150,97" />
      <polygon points="170,97 232,100 170,103" />
      <polygon points="196,52 174.2,94.4 161.4,84.8" fill="var(--logo-accent, currentColor)" />
      <polygon points="124,148 145.8,105.6 158.6,115.2" />
      <circle cx="160" cy="100" r="12" fill="none" stroke="currentColor" strokeWidth="8" />
      <path d="M108 54 C90 66 72 84 62 100 C72 116 90 134 108 146 C100 132 86 116 78 100 C86 84 100 68 108 54 Z" />
      <path d="M212 54 C230 66 248 84 258 100 C248 116 230 134 212 146 C220 132 234 116 242 100 C234 84 220 68 212 54 Z" />
    </svg>
  );
}

/** The Claude sunburst mark (the official Anthropic/Claude logo), filled with
 *  `currentColor` so it inherits the surrounding text colour — used for the model
 *  picker chip and Claude's message avatars. Reuses the brand asset already shipped
 *  in the repo (public/file-icons/claude.svg), inlined here for crisp tinting. */
export function ClaudeMark({ className }: { className?: string }) {
  return (
    <svg className={"wf-claude " + (className || "")} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="m14.375 6.48.49.28v.209l-.14.489-5.937 1.397-.558-1.387zm0 0" />
      <path d="m12.155 2.373.683.143.182.224.173.535-.072.342-3.983 5.447L7.81 7.737l3.673-4.82z" />
      <path d="m8.719 1.522.419-.28.349.14.349.49-.957 5.748-.65-.441-.279-.769.49-4.33z" />
      <path d="m4.239 1.614.43-.55L4.95 1l.558.081.275.216 2.004 4.442.724 2.11-.848.471-3.231-5.864z" />
      <path d="m2.154 4.665-.14-.56.42-.488.488.07h.14l2.933 2.165.908.698 1.257.978-.698 1.187-.629-.489-.419-.419-4.05-2.863z" />
      <path d="M1.316 8.296 1 7.946v-.31l.316-.108 3.562.21 3.491.279-.113.695-6.66-.346z" />
      <path d="M3.411 11.931h-.698l-.278-.32v-.382l1.186-.838 4.82-3.068.487.833z" />
      <path d="m4.738 13.883-.28.07-.418-.21.07-.35 4.12-5.446.558.768-3.072 4.05z" />
      <path d="m8.23 14.581-.21.28-.419.14-.349-.28-.21-.42L8.09 8.646l.629.07z" />
      <path d="M11.791 13.045v.558l-.07.21-.279.14-.489-.066-3.356-4.996 1.331-1.014 1.117 2.025.105.733z" />
      <path d="m13.398 12.207.07.349-.21.279-.21-.07-1.187-.838-1.815-1.606-1.397-.978.419-1.326.698.419.42.768z" />
      <path d="m12.49 8.645 1.746.14.419.28.279.418v.302l-.768.327-3.911-.978-1.606-.07.419-1.466 1.117.838z" />
    </svg>
  );
}

/** The OpenAI mark (the official monochrome logo), filled with `currentColor` so it
 *  inherits the surrounding text colour — the Codex-backend counterpart to
 *  {@link ClaudeMark}. Used by the composer's model-picker chip when a conversation
 *  runs on Codex. */
export function CodexMark({ className }: { className?: string }) {
  return (
    <svg
      className={"wf-codex " + (className || "")}
      viewBox="0 0 512 512"
      fill="currentColor"
      fillRule="evenodd"
      clipRule="evenodd"
      aria-hidden="true"
    >
      <path
        fillRule="nonzero"
        d="M474.123 209.81c11.525-34.577 7.569-72.423-10.838-103.904-27.696-48.168-83.433-72.94-137.794-61.414a127.14 127.14 0 00-95.475-42.49c-55.564 0-104.936 35.781-122.139 88.593-35.781 7.397-66.574 29.76-84.637 61.414-27.868 48.167-21.503 108.72 15.826 150.007-11.525 34.578-7.569 72.424 10.838 103.733 27.696 48.34 83.433 73.111 137.966 61.585 24.084 27.18 58.833 42.835 95.303 42.663 55.564 0 104.936-35.782 122.139-88.594 35.782-7.397 66.574-29.76 84.465-61.413 28.04-48.168 21.676-108.722-15.654-150.008v-.172zm-39.567-87.218c11.01 19.267 15.139 41.803 11.354 63.65-.688-.516-2.064-1.204-2.924-1.72l-101.152-58.49a16.965 16.965 0 00-16.687 0L206.621 194.5v-50.232l97.883-56.597c45.587-26.32 103.732-10.666 130.052 34.921zm-227.935 104.42l49.888-28.9 49.887 28.9v57.63l-49.887 28.9-49.888-28.9v-57.63zm23.223-191.81c22.364 0 43.867 7.742 61.07 22.02-.688.344-2.064 1.204-3.097 1.72L186.666 117.26c-5.161 2.925-8.258 8.43-8.258 14.45v136.934l-43.523-25.116V130.333c0-52.64 42.491-95.13 95.131-95.302l-.172.172zM52.14 168.697c11.182-19.268 28.557-34.062 49.544-41.803V247.14c0 6.02 3.097 11.354 8.258 14.45l118.354 68.295-43.695 25.288-97.711-56.425c-45.415-26.32-61.07-84.465-34.75-130.052zm26.665 220.71c-11.182-19.095-15.139-41.802-11.354-63.65.688.516 2.064 1.204 2.924 1.72l101.152 58.49a16.965 16.965 0 0016.687 0l118.354-68.467v50.232l-97.883 56.425c-45.587 26.148-103.732 10.665-130.052-34.75h.172zm204.54 87.39c-22.192 0-43.867-7.741-60.898-22.02a62.439 62.439 0 003.097-1.72l101.152-58.317c5.16-2.924 8.429-8.43 8.257-14.45V243.527l43.523 25.116v113.022c0 52.64-42.663 95.303-95.131 95.303v-.172zM461.22 343.303c-11.182 19.267-28.729 34.061-49.544 41.63V264.687c0-6.021-3.097-11.526-8.257-14.45L284.893 181.77l43.523-25.116 97.883 56.424c45.587 26.32 61.07 84.466 34.75 130.053l.172.172z"
      />
    </svg>
  );
}

/** A filled "person" glyph (`currentColor`) for the user's own message avatar —
 *  the human counterpart to {@link ClaudeMark}. */
export function UserMark({ className }: { className?: string }) {
  return (
    <svg className={"wf-user-mark " + (className || "")} viewBox="0 0 22 22" fill="currentColor" aria-hidden="true">
      <path d="M11 11.4a3.4 3.4 0 1 0 0-6.8 3.4 3.4 0 0 0 0 6.8Z" />
      <path d="M4.9 17.8c0-2.8 2.7-4.6 6.1-4.6s6.1 1.8 6.1 4.6v.2H4.9Z" />
    </svg>
  );
}

/**
 * Keeps the title bar's ONE underline under the current tab (the nav child carrying
 * `data-on`). A single element that moves — rather than an underline per tab — is what lets it
 * SLIDE from the old tab to the new one; the transition itself is CSS, gated on the bar's
 * `data-motion`. Driven by observers rather than by React renders: the App re-renders the bar
 * on many unrelated store changes, and measuring on each would force a layout every time. The
 * MutationObserver catches a tab switch (`data-on` moving) and a tab appearing (TOSSE once
 * signed in); the ResizeObserver catches widths changing (fonts landing). The line only gets
 * `data-ready` — and with it the transition — after its first placement, so it does not sweep
 * in from the left edge on launch.
 */
function useTabUnderline(
  navRef: RefObject<HTMLDivElement>,
  lineRef: RefObject<HTMLSpanElement>,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    const nav = navRef.current;
    const line = lineRef.current;
    if (!enabled || !nav || !line) return;
    const place = () => {
      const tab = nav.querySelector<HTMLElement>(":scope > [data-on]");
      if (!tab) {
        line.style.opacity = "0";
        return;
      }
      line.style.opacity = "1";
      line.style.width = `${tab.offsetWidth}px`;
      line.style.transform = `translateX(${tab.offsetLeft}px)`;
    };
    place();
    const raf = requestAnimationFrame(() => line.setAttribute("data-ready", ""));
    const mo = new MutationObserver(place);
    mo.observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-on"] });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    ro?.observe(nav);
    return () => {
      cancelAnimationFrame(raf);
      mo.disconnect();
      ro?.disconnect();
    };
  }, [navRef, lineRef, enabled]);
}

export function Win({
  title,
  nav,
  right,
  banner,
  motion = false,
  children,
}: {
  title?: ReactNode;
  nav?: ReactNode;
  right?: ReactNode;
  /** Full-width strip between the title bar and the body (e.g. update banner). */
  banner?: ReactNode;
  /** Animate the title bar (the tab underline slides, button states ease) — the
   *  `titleBarAnimations` display pref. The OS "reduce motion" setting still wins, in CSS. */
  motion?: boolean;
  children: ReactNode;
}) {
  const navRef = useRef<HTMLDivElement>(null);
  const underlineRef = useRef<HTMLSpanElement>(null);
  useTabUnderline(navRef, underlineRef, !!nav);
  return (
    <div className="wf-win">
      <div className="wf-titlebar" data-motion={motion ? "" : undefined}>
        {nav ? (
          <div className="wf-tbnav" ref={navRef}>
            {nav}
            <span className="wf-tbnav-line" ref={underlineRef} aria-hidden="true" />
          </div>
        ) : null}
        {/* `title` attribute when the caption is a plain string: it is truncated with an
            ellipsis, so the full name has to stay readable somewhere. */}
        {title ? (
          <span className="wf-title" title={typeof title === "string" ? title : undefined}>
            {title}
          </span>
        ) : null}
        {right ? <div className="wf-tbright">{right}</div> : null}
      </div>
      {banner}
      <div className="wf-body">{children}</div>
    </div>
  );
}

/** A title-bar view tab: plain text, underlined while current (see `.wf-tbnav`). */
export function NavBtn({
  label,
  on,
  badge,
  title,
  onClick,
}: {
  label: string;
  on?: boolean;
  badge?: number | null;
  title?: string;
  onClick?: () => void;
}) {
  return (
    <button type="button" {...(on ? { "data-on": "" } : {})} title={title} onClick={onClick}>
      {label}
      {badge != null ? <span className="wf-badge att">{badge}</span> : null}
    </button>
  );
}

export type StreamState = "work" | "ask" | "err" | "review" | "done" | "arch" | "off" | "bg";

export const WF_STATUS: Record<StreamState, { label: string; pill: string; dot: string }> = {
  work: { label: "Running", pill: "run", dot: "run" },
  ask: { label: "Action required", pill: "att", dot: "att" },
  err: { label: "Action required", pill: "err", dot: "err" },
  review: { label: "To review", pill: "wait", dot: "wait" },
  done: { label: "Active", pill: "done", dot: "done" },
  arch: { label: "Archived", pill: "arch", dot: "arch" },
  off: { label: "Off", pill: "off", dot: "off" },
  bg: { label: "Background tasks", pill: "bg", dot: "bg" },
};
export const WF_ATTENTION: StreamState[] = ["ask", "err", "review"];

export function Dot({ s, pulse, ring }: { s: StreamState; pulse?: boolean; ring?: boolean }) {
  const st = WF_STATUS[s]?.dot || "done";
  const live = pulse && (s === "work" || s === "ask" || s === "err");
  // `ring` = a violet outer ring on top of the status colour, for a settled alert
  // (review / question / error) whose agent still has BACKGROUND work running — the
  // "finished, but work continues" accent. See conductor-wirekit .wf-dot.bgring.
  return <span className={"wf-dot " + st + (live ? " pulse" : "") + (ring ? " bgring" : "")} />;
}

export function Pill({
  s,
  children,
  icon,
}: {
  s: StreamState;
  children?: ReactNode;
  icon?: false;
}) {
  const st = WF_STATUS[s] || WF_STATUS.done;
  return (
    <span className={"wf-pill " + st.pill}>
      {icon === false ? null : (
        <span className={"wf-dot " + st.dot} style={{ boxShadow: "none", width: 6, height: 6 }} />
      )}
      {children || st.label}
    </span>
  );
}

export function Tag({ icon, children, title }: { icon?: string; children: ReactNode; title?: string }) {
  return (
    <span className="wf-tag" title={title}>
      {icon ? <Ico name={icon} className="sm" /> : null}
      {children}
    </span>
  );
}

export function Avatar({ children, ai, user, codex }: { children: ReactNode; ai?: boolean; user?: boolean; codex?: boolean }) {
  return <span className={"wf-avatar" + (ai ? " ai" : "") + (user ? " user" : "") + (codex ? " codex" : "")}>{children}</span>;
}

export function useClickAway(onAway: () => void) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    function h(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) onAway();
    }
    function k(e: KeyboardEvent) {
      if (e.key === "Escape") onAway();
    }
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", h);
      document.removeEventListener("keydown", k);
    };
  }, [onAway]);
  return ref;
}

/** Fixed-position placement for a portaled popover — every side is set explicitly
 *  ("auto" for the ones we don't anchor) so the stylesheet's absolute `top/left`
 *  never leaks through the inline `position:fixed`. */
interface MenuPortalPos {
  left: number | "auto";
  right: number | "auto";
  top: number | "auto";
  bottom: number | "auto";
  maxHeight: number;
}

/** Margin kept between a portaled popover and the viewport edges. */
const MENU_M = 8;

/** Compute a collision-aware fixed placement from the trigger's rect, honouring
 *  `align`/`up` as the PREFERRED sides and flipping when a side lacks room. Mirrors
 *  CardPopover's approach so portaled menus behave like the other card popovers.
 *  `pop` is the popover's own measured rect (once mounted) — used to keep the WHOLE
 *  popover on-screen for any width, so e.g. a right-aligned menu on a far-left card
 *  never runs off the left edge. */
export function menuPortalPlacement(r: DOMRect, align?: "right", up?: boolean, pop?: DOMRect | null): MenuPortalPos {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // Enough to hold the tallest menu body (the usage card); used only for the flip test.
  const FLIP = 220;
  const above = r.top - MENU_M;
  const below = vh - r.bottom - MENU_M;
  // Keep the preferred vertical side unless it's clearly too small and the other is bigger.
  const useUp = up ? !(above < FLIP && below > above) : below < FLIP && above > below;
  const pos: MenuPortalPos = {
    left: "auto",
    right: "auto",
    top: "auto",
    bottom: "auto",
    maxHeight: (useUp ? above : below) - 6,
  };
  if (useUp) pos.bottom = vh - r.top + 6;
  else pos.top = r.bottom + 6;
  // Horizontal: anchor to the trigger's matching edge (align hint), then clamp so NEITHER edge
  // leaves the viewport. Positioned via `left` always. The popover is mounted (hidden) BEFORE this
  // runs, so `pop` carries its real measured width from the first placement pass; the `240` is only
  // a defensive default for a missing ref. `right`-aligned menus put the popover's right edge at the
  // trigger's right edge; the clamp then slides it back on-screen if that would overflow the left —
  // the fix for a far-left card whose menu used to open off-screen.
  const w = pop?.width || 240;
  const preferredLeft = align === "right" ? r.right - w : r.left;
  const maxLeft = Math.max(MENU_M, vw - w - MENU_M);
  pos.left = Math.min(Math.max(MENU_M, preferredLeft), maxLeft);
  return pos;
}

export function Menu({
  trigger,
  children,
  align,
  up,
  onOpen,
  portal,
}: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  trigger: ReactElement<any>;
  children: ReactNode;
  align?: "right";
  up?: boolean;
  /** Fired once each time the menu transitions closed → open (e.g. to refresh data). */
  onOpen?: () => void;
  /** Render the popover in a fixed-position PORTAL anchored to the trigger, so it
   *  escapes an ancestor's `overflow` clip (e.g. a FlightDeck card inside the swimlane,
   *  which has `overflow-y:hidden`). Placement stays collision-aware and honours
   *  `align`/`up` as the preferred side. Default off → every existing in-flow usage is
   *  untouched. */
  portal?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // The trigger span doubles as the click-away root AND the portal anchor rect.
  const triggerRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<MenuPortalPos | null>(null);

  // Click-away + Escape while open. Portaled or not, "inside" tests BOTH the trigger and
  // the popover — in portal mode the popover lives outside the trigger span, so a click
  // in it (e.g. dragging the effort slider) must NOT close the menu. In-flow, the popover
  // is inside the span already, so the extra check is a harmless no-op.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (triggerRef.current?.contains(t)) return;
      if (popRef.current?.contains(t)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Consume Escape so it dismisses ONLY this menu, not an outer overlay also listening
        // on `window` (the Flight Deck reply modal, the Extensions manager) — the project's
        // "one Escape = one layer" contract, matching the drill-in popovers. The fullscreen
        // guard is capture-phase in App.tsx, so this bubble-phase stop never disturbs it.
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Compute (and keep fresh on scroll/resize) the portal placement from the trigger's
  // live rect. Recomputing on scroll keeps the popover glued while the swimlane scrolls.
  useLayoutEffect(() => {
    if (!open || !portal) {
      setPos(null);
      return;
    }
    const measure = () => {
      const r = triggerRef.current?.getBoundingClientRect();
      // Feed the popover's OWN measured rect so the placement keeps its full width on-screen
      // (it is already mounted-but-hidden by the time this runs — see the render below).
      if (r) setPos(menuPortalPlacement(r, align, up, popRef.current?.getBoundingClientRect()));
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, portal, align, up]);

  const clonedTrigger = cloneElement(trigger, {
    onClick: (e: React.MouseEvent) => {
      e.stopPropagation();
      if (!open) onOpen?.();
      setOpen((o) => !o);
    },
    "data-open": open ? "" : undefined,
  });

  if (!open) return <span className="wf-menu" ref={triggerRef}>{clonedTrigger}</span>;

  // In-flow popover: absolutely positioned relative to the .wf-menu span (unchanged).
  // Portaled popover: fixed-positioned at `pos`, mounted on document.body so no ancestor
  // `overflow` can clip it. `.up`/`.right` positioning classes are dropped in portal mode
  // (the inline `pos` owns every side); `.portaled` adds z-index + scroll clamp.
  // Portaled: mount the popover immediately (so its width can be measured) but keep it
  // hidden until the first placement lands — `useLayoutEffect` positions it before paint,
  // so there is no visible flash at the origin.
  const popStyle: CSSProperties | undefined = !portal
    ? undefined
    : pos
      ? {
          position: "fixed",
          left: pos.left,
          right: pos.right,
          top: pos.top,
          bottom: pos.bottom,
          maxHeight: pos.maxHeight,
        }
      : { position: "fixed", left: 0, top: 0, visibility: "hidden" };
  const popover = (
    <div
      ref={popRef}
      className={
        "wf-pop" +
        (portal ? " portaled" : (align === "right" ? " right" : "") + (up ? " up" : ""))
      }
      style={popStyle}
      onClick={() => setOpen(false)}
    >
      {children}
    </div>
  );

  return (
    <span className="wf-menu" ref={triggerRef}>
      {clonedTrigger}
      {portal ? createPortal(popover, document.body) : popover}
    </span>
  );
}

export function MenuItem({
  on,
  children,
  onClick,
  icon,
  hint,
  disabled,
}: {
  on?: boolean;
  children: ReactNode;
  onClick?: () => void;
  icon?: string;
  hint?: string;
  disabled?: boolean;
}) {
  return (
    <button className={"wf-mi" + (on ? " on" : "")} onClick={onClick} disabled={disabled}>
      <span className="wf-mi-ck">{on ? <Ico name="check" className="sm" /> : null}</span>
      {icon ? <Ico name={icon} className="sm" /> : null}
      <span className="wf-mi-t">{children}</span>
      {hint ? <span className="wf-mi-h wf-mono">{hint}</span> : null}
    </button>
  );
}

export function MenuLabel({ children }: { children: ReactNode }) {
  return <div className="wf-mi-lbl">{children}</div>;
}

export function ChipBtn({
  icon,
  iconNode,
  children,
  className,
  ...rest
}: { icon?: string; iconNode?: ReactNode } & ButtonHTMLAttributes<HTMLButtonElement>) {
  // A disabled chip opens no menu, so the dropdown chevron would be misleading.
  // `iconNode` lets a chip render a custom leading mark (e.g. the Claude logo)
  // instead of a named stroke icon. `className` is MERGED (not overridden) so a caller
  // can add a modifier class without losing `wf-chip` (which carries the transparent-bg
  // reset — dropping it falls back to the native button's light background).
  return (
    <button className={"wf-chip" + (className ? " " + className : "")} {...rest}>
      {iconNode ?? (icon ? <Ico name={icon} className="sm" /> : null)}
      {children ? <span className="wf-chip-t">{children}</span> : null}
      {rest.disabled ? null : <Ico name="chev" className="sm wf-chip-chev" />}
    </button>
  );
}

export interface Ctx {
  /** Fill percentage — a real measurement ONLY when `windowKnown`; 0 otherwise. */
  pct: number;
  /** Tokens currently in context, pre-formatted ("—" when `usedKnown` is false). */
  used: string;
  /** The context window, pre-formatted ("—" when `windowKnown` is false) — for Claude the
   *  one Claude Code compacts against, which can be smaller than the model's. */
  max: string;
  /** Whether `used` is a real count: the first root model call of a turn reports it,
   *  and a reloaded transcript carries it. */
  usedKnown: boolean;
  /** Whether `max`/`pct` are real. Only the END of a turn reports the window
   *  (`result.modelUsage`, Codex `modelContextWindow`), so this stays false through a
   *  conversation's whole first turn — and after a reload until the next turn ends.
   *  Nothing may draw a fill while it is false: there is no honest percentage yet. */
  windowKnown: boolean;
  /** Where Claude Code compacts the conversation on its own — only when it said so (its
   *  `get_context_usage`) and the window is known: `at` pre-formatted, `pct` its place on
   *  the bar. Absent when auto-compact is off, for Codex, and for a CLI that cannot tell. */
  autoCompact?: { at: string; pct: number };
}

/** Subscription plan (rate-limit) snapshot, surfaced from `rate_limit_event`.
 *  The stream-json protocol only exposes the coarse status + reset time — NOT a
 *  usage percentage (that lives behind `/api/oauth/usage`). */
export interface PlanInfo {
  status: string | null;
  resetsAt: number | null;
  limitType: string | null;
  usingOverage: boolean;
}

/** Real usage fill of one rate-limit window (from `GET /api/oauth/usage`). Shape
 *  mirrors the core's `UsageWindow` so the generated type passes structurally.
 *  `resets_at` is a raw timestamp string (ISO 8601, or epoch-seconds digits). */
export interface PlanUsageWindow {
  used_percentage: number;
  resets_at: string | null;
}

/** A rate-limit window scoped to ONE model rather than the whole account (e.g. Fable's
 *  weekly allowance). Mirrors the core's `ScopedUsageWindow`; the `label` comes straight
 *  from the endpoint, so a renamed/added scoped model needs no frontend change. */
export interface PlanUsageScopedWindow {
  label: string;
  group: string | null;
  window: PlanUsageWindow;
}

/** Real plan-usage %, the precise figure the stream does NOT carry. Each window is
 *  null when the endpoint did not report it. Mirrors the core's `PlanUsage`. */
export interface PlanUsageInfo {
  five_hour: PlanUsageWindow | null;
  seven_day: PlanUsageWindow | null;
  /** Model-scoped caps, listed alongside the two account-wide windows. Optional because
   *  the core marks it `serde(default)` — an absent value reads as "none". */
  scoped?: PlanUsageScopedWindow[];
}

/** Why the real plan-usage fetch failed — mirrors the core's `UsageError` union so
 *  the generated type passes structurally and the popover can branch on `kind`. */
export type PlanUsageError =
  | { kind: "no_token" }
  | { kind: "keychain_denied"; detail: string }
  | { kind: "unauthorized"; status: number }
  | { kind: "rate_limited"; retry_after: number | null }
  | { kind: "http"; status: number; body: string }
  | { kind: "network"; detail: string }
  | { kind: "parse"; body: string }
  | { kind: "unknown_account"; account_id: string }
  | { kind: "token_expired"; detail: string };

/** What a failed plan-usage fetch says: the message, the next step, whether a retry can help,
 *  and the raw detail. */
export interface UsageErrorCopy {
  msg: string;
  action: string;
  retry: boolean;
  detail: string | null;
}

/** Message + actionable next step + retry-applies + raw detail, per cause.
 *  Single source of the copy so it lives in one place — exported so every surface that shows
 *  plan usage (the popover's card, the side panel's compact line) reports a failure in the SAME
 *  words. */
export function usageErrorCopy(e: PlanUsageError): UsageErrorCopy {
  switch (e.kind) {
    case "no_token":
      return {
        msg: "No Claude token found.",
        action:
          'Sign in via the CLI: run "claude" in a terminal, authenticate, then retry.',
        retry: true,
        detail: null,
      };
    case "keychain_denied":
      return {
        msg: "Keychain access denied.",
        action:
          'The app isn\'t signed: click "Always Allow" on the macOS Keychain prompt, then retry.',
        retry: true,
        detail: e.detail,
      };
    case "unauthorized":
      return {
        msg: `Token expired or revoked (HTTP ${e.status}).`,
        action: 'Start a "claude" session to refresh the token, then retry.',
        retry: true,
        detail: null,
      };
    case "rate_limited":
      return {
        msg: "Usage endpoint temporarily rate-limited.",
        action: e.retry_after
          ? `The /api/oauth/usage endpoint is itself rate-limited (the CLI queries it too). Retry in ~${e.retry_after}s.`
          : "The /api/oauth/usage endpoint is itself rate-limited (the CLI queries it too). Wait a few minutes before retrying.",
        retry: true,
        detail: null,
      };
    case "http":
      return {
        msg: `The usage service returned an error (HTTP ${e.status}).`,
        action: "Retry in a moment; if it persists, report it with the details.",
        retry: true,
        detail: e.body,
      };
    case "network":
      return {
        msg: "Couldn't connect to the usage service.",
        action: "Check your internet connection, then retry.",
        retry: true,
        detail: e.detail,
      };
    case "parse":
      return {
        msg: "Unreadable response from the usage service.",
        action: "Probably a bug — report it with the details below.",
        retry: false,
        detail: e.body,
      };
    case "unknown_account":
      return {
        msg: "This conversation's Claude account no longer exists.",
        action: "Pick another account from the composer's account control.",
        retry: false,
        detail: null,
      };
    case "token_expired":
      // Not a fault: the core's own explanation IS the message, worded plainly — the
      // figure comes back by itself once a session on this account refreshes the token.
      return {
        msg: e.detail || "Sign-in needs refreshing.",
        action: "Usage will show once a conversation runs on this account.",
        retry: true,
        detail: null,
      };
    default: {
      // Exhaustiveness guard: a new UsageError kind must be handled above (this line
      // fails to compile otherwise). At RUNTIME it also catches a foreign thrown value
      // (e.g. a raw transport Error that slipped past normalization) so the popover
      // degrades gracefully instead of crashing on `undefined.msg`.
      const _exhaustive: never = e;
      void _exhaustive;
      const detail =
        e && typeof e === "object" && "message" in e
          ? String((e as { message: unknown }).message)
          : String(e);
      return {
        msg: "Unexpected error from the usage service.",
        action: "Retry; if it persists, report it with the details below.",
        retry: true,
        detail,
      };
    }
  }
}

/** Turns a failed usage fetch into a concrete next step. Two modes:
 *  - full (no data yet): message + action + optional "Retry" + "Details".
 *  - `stale` (data already shown above): a compact non-destructive warning so a failed
 *    refresh is NEVER silent — the bars stay, but the user is told they may be stale. */
export function UsageErrorCard({
  error,
  loading,
  onRetry,
  stale,
}: {
  error: PlanUsageError;
  loading?: boolean;
  onRetry?: () => void;
  stale?: boolean;
}) {
  const c = usageErrorCopy(error);
  const retryBtn =
    c.retry && onRetry ? (
      <button
        className="wf-pop-err-retry"
        onClick={(e) => {
          e.stopPropagation();
          onRetry();
        }}
        disabled={loading}
      >
        <Ico name="refresh" className={"sm" + (loading ? " wf-spin-fast" : "")} />
        Retry
      </button>
    ) : null;

  if (stale) {
    return (
      <div className="wf-pop-staleerr">
        <span className="wf-pop-staleerr-msg">
          <Ico name="alert" className="sm" />
          Refresh failed — figures may be stale.
        </span>
        <div className="wf-pop-err-foot">
          {retryBtn}
          <details className="wf-pop-err-det" onClick={(e) => e.stopPropagation()}>
            <summary>Details</summary>
            <pre className="wf-mono">{c.detail ? `${c.msg}\n${c.detail}` : c.msg}</pre>
          </details>
        </div>
      </div>
    );
  }
  return (
    <div className="wf-pop-err">
      <div className="wf-pop-err-msg">{c.msg}</div>
      <div className="wf-pop-err-act">{c.action}</div>
      {retryBtn || c.detail ? (
        <div className="wf-pop-err-foot">
          {retryBtn}
          {c.detail ? (
            <details className="wf-pop-err-det" onClick={(e) => e.stopPropagation()}>
              <summary>Details</summary>
              <pre className="wf-mono">{c.detail}</pre>
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** One window's real-usage bar: label · % · reset, with a fill that warns past 80%. A weekly
 *  window also gets its PACE (`pace`, see ui/planPace.ts): a marker on the bar where an even
 *  spend would be now, the stretch between the two tinted, and the gap in points under it. */
function UsageRow({
  label,
  w,
  fallbackReset,
  pace,
}: {
  label: string;
  w: PlanUsageWindow;
  fallbackReset: number | null;
  pace?: PlanPace | null;
}) {
  const pct = Math.min(100, Math.max(0, Math.round(w.used_percentage)));
  const warn = pct >= 80;
  const reset = resetToEpochSeconds(w.resets_at) ?? fallbackReset;
  return (
    <div className="wf-pop-usage">
      <div className="wf-pop-usage-top">
        {/* Explicitly classed, NOT styled via a positional selector: a model-scoped cap's
            label is data-driven (it carries the model's name), so it is the one label that
            can be long enough to push the figure out of the popover, and it MUST keep its
            ellipsis. A `:first-child` rule would stop applying the day this markup gains a
            leading element — silently, the failure only showing up on a long model name. */}
        <span className="wf-pop-usage-label">{label}</span>
        <span className="wf-mono">
          {pct}%{reset ? ` · ${fmtReset(reset)}` : ""}
        </span>
      </div>
      {pace ? (
        <PaceBar pct={pct} warn={warn} pace={pace} />
      ) : (
        <div className="wf-pop-bar">
          <i className={warn ? "warn" : ""} style={{ width: pct + "%" }} />
        </div>
      )}
      {pace ? <PaceLine pace={pace} /> : null}
    </div>
  );
}

/** The bar with its pace marker. The marker sits OUTSIDE the clipped track (it overhangs it top
 *  and bottom), the tinted stretch inside it: Δ > 0, the part of the fill past the marker (spent
 *  ahead of time, red); Δ < 0, the empty part up to the marker (budget to spare, green). */
function PaceBar({ pct, warn, pace }: { pct: number; warn: boolean; pace: PlanPace }) {
  const exp = Math.min(100, Math.max(0, pace.expected));
  const lo = Math.min(pct, exp);
  const hi = Math.max(pct, exp);
  return (
    <div className="wf-pace-bar" data-verdict={pace.verdict}>
      <div className="wf-pop-bar">
        <i className={warn ? "warn" : ""} style={{ width: pct + "%" }} />
        {pace.verdict === "on" ? null : (
          <span className="wf-pace-zone" style={{ left: lo + "%", width: hi - lo + "%" }} />
        )}
      </div>
      <span className="wf-pace-tick" style={{ left: exp + "%" }} aria-hidden="true" />
    </div>
  );
}

/** « ● Δ +12 pts · full in 2d 4h » — its colour carrying the sign, the arithmetic
 *  behind it in the tooltip. */
function PaceLine({ pace }: { pace: PlanPace }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const detail = paceDetail(pace, nowSec);
  const explain = paceExplain(pace, nowSec);
  return (
    <Tooltip className="wf-pace-line" content={explain} label={`${paceLabel(pace)}. ${explain}`}>
      <span className="wf-pace-dot" data-verdict={pace.verdict} aria-hidden="true" />
      <span className="wf-pace-text" data-verdict={pace.verdict}>
        {paceLabel(pace)}
      </span>
      {detail ? <span className="wf-pace-sub">{detail}</span> : null}
    </Tooltip>
  );
}

/** Every rate-limit window a plan-usage payload carries, as bars: the two account-wide
 *  windows (5h / 7d) then any model-scoped cap. A plan that dropped the 5-hour window (Ultra,
 *  since 2026-11 — VERIFIED live: `five_hour: null`) simply has no `five_hour` object: the bars
 *  are presence-gated, so it reads as the weekly bar alone with no special case.
 *
 *  Extracted so the ring popover (bottom-right of a conversation) and Settings → Accounts
 *  render the SAME bars from one implementation — the account panel shows each account's
 *  limits, and "the same figures as the ring" has to stay literally true as this evolves.
 *  Renders nothing when the endpoint reported no window, so a caller can drop it in
 *  unconditionally. `plan` is optional: it only supplies a fallback reset time from the
 *  coarse stream status, which an account with no live session simply doesn't have.
 *
 *  The weekly windows (the account's 7d and any weekly-scoped cap) carry their PACE while the
 *  `showUsagePace` display pref is on — see ui/planPace.ts. */
export function PlanUsageBars({
  usage,
  plan,
}: {
  usage?: PlanUsageInfo | null;
  plan?: PlanInfo | null;
}) {
  const showPace = useDisplay((d) => d.showUsagePace);
  // Read once per render — the popover is re-opened fresh each time (see fmtReset).
  const nowSec = Math.floor(Date.now() / 1000);
  const paceOf = (w: PlanUsageWindow) => (showPace ? windowPace(w, nowSec) : null);
  return (
    <>
      {usage?.five_hour ? (
        <UsageRow
          label="5h"
          w={usage.five_hour}
          fallbackReset={plan?.limitType === "five_hour" ? plan.resetsAt : null}
        />
      ) : null}
      {usage?.seven_day ? (
        <UsageRow
          label="7d"
          w={usage.seven_day}
          fallbackReset={plan?.limitType === "seven_day" ? plan.resetsAt : null}
          pace={paceOf(usage.seven_day)}
        />
      ) : null}
      {/* Model-scoped caps (e.g. Fable's weekly allowance), listed after the two
          account-wide windows. Rendered straight off the payload — no fallback reset,
          since a scoped window that hasn't started reports none and the coarse `plan`
          reset belongs to a different (account-wide) cap. */}
      {(usage?.scoped ?? []).map((s) => (
        <UsageRow
          key={`${s.label}:${s.group ?? ""}`}
          label={scopedUsageLabel(s)}
          w={s.window}
          fallbackReset={null}
          pace={s.group === "weekly" ? paceOf(s.window) : null}
        />
      ))}
    </>
  );
}

/** Map a rate-limit status to a label + colour token. */
function planStatus(status: string | null): { label: string; color: string } {
  switch (status) {
    case "allowed":
      return { label: "OK", color: "var(--wf-run)" };
    case "allowed_warning":
      return { label: "Near limit", color: "var(--wf-att)" };
    case "rejected":
      return { label: "Limited", color: "var(--wf-err)" };
    default:
      return { label: status ?? "—", color: "var(--wf-tx-lo)" };
  }
}

/** Human label for a rate-limit window type. */
function planWindow(limitType: string | null): string {
  switch (limitType) {
    case "five_hour":
      return "5h";
    case "seven_day":
      return "7d";
    default:
      return limitType ?? "";
  }
}

/** The context-window + real-usage data feeding both the ring and the meter popovers.
 *  Shared so the ring (conversation composer) and the clickable card meter render the
 *  EXACT same popover body from one source. */
export interface ContextUsageData {
  ctx: Ctx;
  plan?: PlanInfo | null;
  onCompact?: () => void;
  /** Real usage % (5h + weekly), from `GET /api/oauth/usage`. Null/absent → the
   *  popover falls back to the coarse `plan` status. */
  usage?: PlanUsageInfo | null;
  usageLoading?: boolean;
  /** Which backend's subscription the "Plan" figures belong to — labels the section
   *  (Claude Max ≠ Codex/ChatGPT are two distinct plans, never merged) so the user always
   *  knows WHICH plan they're looking at. `undefined` → no label (single-backend setup). */
  usageBackend?: "claude" | "codex";
  /** Structured failure of the last usage fetch — drives a tailored guidance card. */
  usageError?: PlanUsageError | null;
  /** Timestamp (ms) of the last SUCCESSFUL usage fetch — the freshness of the shown
   *  figures. Stays put when a later refresh fails (e.g. the endpoint rate-limits us),
   *  so the "updated …" line tells the truth about how old the numbers are. */
  usageUpdatedAt?: number | null;
  /** Deliberate retry, wired only to the error card's "Retry" (recovery after a
   *  failure) — there is no general refresh button (opening the popover refetches). */
  onRefreshUsage?: () => void;
}

/** The popover BODY (context window + plan usage + "Compact context"), factored out so the
 *  ring, the card's clickable meter and the conversation panel's context section all show an
 *  identical panel — three surfaces, one answer about the same conversation. */
export function ContextUsageBody({
  ctx,
  plan,
  onCompact,
  usage,
  usageLoading,
  usageError,
  usageUpdatedAt,
  usageBackend,
  onRefreshUsage,
}: ContextUsageData) {
  const warn = ctx.windowKnown && ctx.pct >= 70;
  const st = plan ? planStatus(plan.status) : null;
  // Nothing at all to show in the Plan section yet — say so instead of rendering an
  // empty heading (the section itself always renders: see below).
  const planEmpty = !plan && !usage && !usageLoading && !usageError;
  return (
    <div className="wf-pop-ctx" onClick={(e) => e.stopPropagation()}>
      <div className="wf-pop-h">Context window</div>
      {ctx.windowKnown ? (
        <>
          <div className="wf-pop-ctx-line wf-mono">
            {ctx.used}/{ctx.max} tokens <span className={warn ? "warn" : "wf-pop-ctx-pct"}>({ctx.pct}%)</span>
          </div>
          <div className="wf-ctx-bar">
            <div className="wf-pop-bar">
              <i className={warn ? "warn" : ""} style={{ width: ctx.pct + "%" }} />
            </div>
            {ctx.autoCompact ? (
              <span className="wf-ctx-tick" style={{ left: ctx.autoCompact.pct + "%" }} aria-hidden="true" />
            ) : null}
          </div>
          {ctx.autoCompact ? (
            <div className="wf-pop-sub wf-mono">
              Auto-compacts at {ctx.autoCompact.at} ({ctx.autoCompact.pct}%)
            </div>
          ) : null}
        </>
      ) : (
        // The window size is only reported at the END of a turn, so during the first
        // turn (and after a reload, until the next turn ends) there is no honest
        // percentage: show the token count we DO have and no bar — never a fake 0 %.
        <div className="wf-pop-sub">
          {ctx.usedKnown
            ? `${ctx.used} tokens used — window size arrives at the end of the turn`
            : "Waiting for the first turn"}
        </div>
      )}
      {/* Plan usage is ACCOUNT-global: it has nothing to do with this conversation's
          turn, so the section renders unconditionally — that is the whole point of
          keeping the ring reachable before any context figure exists. */}
      <div className="wf-pop-sep" />
      <div className="wf-pop-h wf-pop-h-row">
        {/* Label the plan by backend so the user knows whether these are their Claude
            (Max) or Codex (ChatGPT) figures — the two are distinct plans, never merged.
            Coloured like the Extensions tabs (Claude coral, Codex green). */}
        <span>
          Plan
          {usageBackend ? (
            <>
              {" · "}
              <span style={{ color: usageBackend === "codex" ? "var(--wf-codex-accent)" : "var(--wf-accent)", fontWeight: 600 }}>
                {usageBackend === "codex" ? "Codex" : "Claude"}
              </span>
            </>
          ) : null}
        </span>
        {/* Freshness of the shown figures (replaces the manual refresh button —
            the popover already refetches on open). Reflects the last SUCCESS, so a
            rate-limited refresh doesn't fake-bump it. */}
        {fmtAgo(usageUpdatedAt) ? (
          <span className="wf-pop-updated">
            {usageLoading ? "refreshing…" : `updated ${fmtAgo(usageUpdatedAt)}`}
          </span>
        ) : null}
      </div>
      {/* Real usage bars (precise %), when the endpoint reported them. */}
      <PlanUsageBars usage={usage} plan={plan} />
      {/* Coarse status pill (warning / rejected) — always informative. */}
      {st && plan ? (
        <div className="wf-pop-row">
          <span>Status{!usage && planWindow(plan.limitType) ? ` · ${planWindow(plan.limitType)}` : ""}</span>
          <span className="wf-pop-pill">
            <i style={{ background: st.color }} />
            {st.label}
          </span>
        </div>
      ) : null}
      {/* No precise %: keep the coarse reset line (from the stream). */}
      {!usage && plan ? (
        <div className="wf-pop-row">
          <span>Reset</span>
          <span className="wf-mono">{fmtReset(plan.resetsAt)}</span>
        </div>
      ) : null}
      {/* A real error: actionable guidance (full card if no data, or a compact
          non-destructive "stale" warning if bars are already shown above). Never
          silent — a failed refresh after a prior success still surfaces here. */}
      {usageError ? (
        <UsageErrorCard error={usageError} loading={usageLoading} onRetry={onRefreshUsage} stale={!!usage} />
      ) : null}
      {!usage && !usageError && usageLoading ? (
        <div className="wf-pop-sub">Loading usage…</div>
      ) : null}
      {planEmpty ? (
        <div className="wf-pop-sub">
          {usageBackend === "codex"
            ? "No plan figures yet — Codex reports them during a turn."
            : "No plan figures yet."}
        </div>
      ) : null}
      {plan?.usingOverage ? <div className="wf-pop-sub">Overage active</div> : null}
      <div
        className="wf-pop-act"
        role="button"
        tabIndex={0}
        onClick={() => onCompact?.()}
        title="Send /compact to reduce context"
      >
        <Ico name="spark" className="sm" />
        Compact context
      </div>
    </div>
  );
}

export function ContextRing({
  label,
  onOpenUsage,
  ...usage
}: ContextUsageData & {
  label?: boolean;
  /** Fired when the popover opens — caller throttles (e.g. only if data is stale).
   *  The popover refetches on open, so there's no manual refresh button. */
  onOpenUsage?: () => void;
}) {
  const { ctx } = usage;
  const sz = 16;
  const r = sz / 2 - 1.6;
  const c = 2 * Math.PI * r;
  const warn = ctx.windowKnown && ctx.pct >= 70;
  // The ring stays CLICKABLE even before the window is known: the popover it opens also
  // carries the account-global plan usage (5h/7d), which has nothing to do with this
  // conversation's turn. Disabling the trigger until the first turn ENDED — the window
  // only arrives with `result` — hid the rate limits for the whole first turn (and, on a
  // reloaded conversation, until the next turn ended). Only the ARC is withheld: with no
  // window there is no honest percentage to draw.
  return (
    <Menu
      align="right"
      up
      onOpen={onOpenUsage}
      trigger={
        <button
          className={"wf-ring" + (warn ? " warn" : "") + (ctx.windowKnown ? "" : " pending")}
          title={
            ctx.windowKnown
              ? ctxTitle(ctx)
              : "Context window not known until the turn ends — open for plan usage"
          }
        >
          <svg width={sz} height={sz} viewBox={"0 0 " + sz + " " + sz}>
            <circle cx={sz / 2} cy={sz / 2} r={r} className="wf-ring-bg" />
            {ctx.windowKnown ? (
              <circle
                cx={sz / 2}
                cy={sz / 2}
                r={r}
                className="wf-ring-fg"
                style={{ strokeDasharray: c, strokeDashoffset: c * (1 - ctx.pct / 100) }}
                transform={"rotate(-90 " + sz / 2 + " " + sz / 2 + ")"}
              />
            ) : null}
          </svg>
          {label ? (
            <span className="wf-mono wf-chip-t">{ctx.windowKnown ? ctx.pct + "%" : "—"}</span>
          ) : null}
        </button>
      }
    >
      <ContextUsageBody {...usage} />
    </Menu>
  );
}

/** "Context 365k / 400k · auto-compacts at 367k" — the hover title of every context meter. */
function ctxTitle(ctx: Ctx): string {
  const base = `Context ${ctx.used} / ${ctx.max}`;
  return ctx.autoCompact ? `${base} · auto-compacts at ${ctx.autoCompact.at}` : base;
}

/** The gauge icon + fill bar + percentage — shared by the read-only {@link ContextMeter}
 *  and the clickable {@link ContextMeterMenu} trigger, so both read identically. */
function meterBody(ctx: Ctx) {
  return (
    <>
      <Ico name="gauge" className="sm" />
      <span className="wf-ctx">
        <i style={{ width: ctx.pct + "%" }} />
      </span>
      <span className="wf-mono" style={{ fontSize: 10.5 }}>
        {ctx.pct}%
      </span>
    </>
  );
}

/** Compact context-fill meter — a tiny bar + percentage (the card variant of the
 *  ContextRing). The exact "used / max" is in the hover title. */
export function ContextMeter({ ctx }: { ctx: Ctx }) {
  const warn = ctx.pct >= 70;
  return (
    <span className={"wf-ctxm" + (warn ? " warn" : "")} title={ctxTitle(ctx)}>
      {meterBody(ctx)}
    </span>
  );
}

/** The card's clickable context meter: the same tiny bar, now a button that opens the
 *  SAME context/usage popover as the composer's ContextRing (portaled so the swimlane's
 *  `overflow` can't clip it). */
export function ContextMeterMenu({
  onOpenUsage,
  ...usage
}: ContextUsageData & { onOpenUsage?: () => void }) {
  const { ctx } = usage;
  const warn = ctx.pct >= 70;
  return (
    // No `align="right"`: the meter sits at the card footer's LEFT, so the popover
    // anchors its left edge to it and opens rightward (staying within the card), and
    // `up` opens it above the footer.
    <Menu
      up
      portal
      onOpen={onOpenUsage}
      trigger={
        <button
          className={"wf-ctxm wf-ctxm-btn" + (warn ? " warn" : "")}
          title={ctxTitle(ctx)}
        >
          {meterBody(ctx)}
        </button>
      }
    >
      <ContextUsageBody {...usage} />
    </Menu>
  );
}

/** A todo segment's state for the {@link TodoPips} bar. */
export type TodoSeg = "todo" | "doing" | "done";

/** The to-do progress pips + ratio: one dash per task — grey (not started),
 *  amber (in progress), green (done) — followed by "done/total". */
export function TodoPips({ segs, done, total }: { segs: TodoSeg[]; done: number; total: number }) {
  return (
    <span
      className="wf-row"
      style={{ gap: 6, color: "var(--wf-tx-lo)", fontSize: 11 }}
      title="Task progress"
    >
      <span className="wf-todobar">
        {segs.map((s, i) => (
          <i key={i} className={"wf-todoseg " + s} />
        ))}
      </span>
      <span className="wf-mono">
        {done}/{total}
      </span>
    </span>
  );
}
