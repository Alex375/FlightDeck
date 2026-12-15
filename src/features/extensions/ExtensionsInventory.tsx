// The Claude Extensions panel: one screen for a conversation, a repository and Settings.
// A rail (MCP & connectors · Skills · Sub-agents · Plugins) → a list grouped by where each
// item comes from → its detail on the right; a plugin opens on a page of its own holding
// everything it brings. Servers, skills, sub-agents and plugins carry the same switch —
// three buttons (Everywhere · This repository · This conversation) lit where it is on, the
// narrowest one winning (Flight Deck's cascade, store/mcpPolicy.ts). Model: inventoryModel.ts.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { commands } from "../../ipc/client";
import type { ExtensionsSnapshot, LoadedAgent, McpServerLive, PluginInfo, ToolRuleKind } from "../../ipc/client";
import { mcpServiceForServer } from "../../agent/mcpServices";
import { useDisplay } from "../../store/display";
import { ServiceMark } from "../../ui/ServiceMark";
import { useExtensionDoc, useMcpActions, usePluginContents, useUpdatePlugin } from "../../ipc/useExtensions";
import { applyPolicyChange } from "../../store/mcpPolicy";
import { StreamMarkdown } from "../conversation/StreamMarkdown";
import { ClaudeMark, Ico } from "../../ui/kit";
import { pluginAtScope, useExtensionScope, type PermissionTarget } from "./McpToolPermissionRows";
import {
  mcpToolRuleName,
  normalizeServerName,
  serverAt,
  serverInherited,
  setAll,
  switchAt,
  toolRowState,
  type PermissionScope,
  type ToolRowState,
} from "./mcpToolPermissions";
import { mcpSignInActions } from "./remoteExtensions";
import { cliScope } from "./pluginUpdates";
import {
  FOLDED_BY_DEFAULT,
  TOOL_CATEGORIES,
  buildInventory,
  frozenRank,
  groupByOrigin,
  matches,
  pluginGroupOpenByDefault,
  pluginItems,
  pluginKeyOf,
  pluginSections,
  pluginsByName,
  retainSeen,
  sortItems,
  stripFrontmatter,
  toolCategory,
  type InvItem,
  type InvKind,
  type InvMcp,
  type InvPlugin,
  type Inventory,
  type SortRank,
  type Lens,
  type Origin,
  type ToolCategory,
} from "./inventoryModel";
import styles from "./ExtensionsInventory.module.css";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** Width of one level column — a row's checks and the header labels share it. */
const CELL_W = 100;

const LEVELS: Record<Lens, PermissionScope[]> = {
  conversation: ["global", "repository", "conversation"],
  repository: ["global", "repository"],
  settings: ["global"],
};
const LEVEL_LABEL: Record<PermissionScope, string> = {
  global: "Everywhere",
  repository: "This repository",
  conversation: "This conversation",
};
const LEVEL_WHERE: Record<PermissionScope, string> = {
  global: "every conversation",
  repository: "every conversation of this repository",
  conversation: "this conversation only",
};
const BROADER: Record<PermissionScope, PermissionScope | null> = { conversation: "repository", repository: "global", global: null };

const ORIGIN_TITLE: Record<Origin, string> = {
  project: "Project files",
  mac: "This Mac",
  account: "Claude account",
  plugin: "Plugins",
  builtin: "Built in",
};
const ORIGIN_SUB: Record<Origin, string> = {
  project: "Shared through git",
  mac: "Yours, in every project",
  account: "From claude.ai and the Claude app",
  plugin: "",
  builtin: "Ships with Claude Code",
};

const SECTIONS: { kind: InvKind; icon: string; label: string; search: string }[] = [
  { kind: "mcp", icon: "globe", label: "MCP & connectors", search: "MCP and connectors" },
  { kind: "skills", icon: "spark", label: "Skills", search: "skills — names, descriptions" },
  { kind: "agents", icon: "grid", label: "Sub-agents", search: "sub-agents" },
  { kind: "plugins", icon: "layers", label: "Plugins", search: "plugins" },
];

const STATUS_WORD: Record<string, string> = {
  connected: "Connected",
  "needs-auth": "Needs sign-in",
  failed: "Failed",
  disconnected: "Disconnected",
  pending: "Connecting",
  checking_status: "Connecting",
  disabled: "Turned off in Claude Code",
  idle: "Not running",
  off: "Off here",
};

const CAT_LABEL: Record<ToolCategory, string> = { ro: "Read-only", rw: "Read & write", d: "Destructive" };
const CAT_HINT: Record<ToolCategory, string> = {
  ro: "Only reads",
  rw: "Can change things — not marked read-only",
  d: "Can delete or overwrite",
};
const PERM_CHOICES: { kind: ToolRuleKind; label: string }[] = [
  { kind: "allow", label: "Allow" },
  { kind: "ask", label: "Ask" },
  { kind: "deny", label: "Block" },
];

/** Where a server runs, for its row: "Local · npx", its host, or nothing when it has none. */
const whereOf = (m: InvMcp) => [m.transport === "local" ? "Local" : "", m.endpoint].filter(Boolean).join(" · ");

const plural = (n: number, w: string) => (w === "MCP" ? `${n} MCP` : `${n} ${w}${n > 1 ? "s" : ""}`);

type Query<T> = { data?: T; isLoading: boolean; isError: boolean; error: unknown };

export interface InventoryProps {
  lens: Lens;
  /** The folder the configured inventory was read for (cwd / repository / home). */
  path: string | null;
  repoId: string | null;
  convId: string | null;
  /** The conversation's running session, when it has one. */
  handle: string | null;
  snapshot: Query<ExtensionsSnapshot>;
  /** The live servers (the session's, or Settings' probe); `null` when nothing runs. */
  live: Query<McpServerLive[]> | null;
  loadedAgents: LoadedAgent[] | null;
  /** A plugin switched at the Everywhere level wrote Claude Code's own settings: the
   *  manager offers to reload the running conversations. */
  onGlobalPluginWrite?: (pluginId: string, write: Promise<unknown>) => void;
  onOpenMarketplaces?: () => void;
  /** Changes on every open: selection and folds start over. */
  resetToken: string;
}

interface Flash {
  key: string;
  level: PermissionScope;
  at: number;
  /** Each level's state when clicked: only a level that then CHANGES animates. */
  before: boolean[];
}

export function ExtensionsInventory(props: InventoryProps) {
  const { lens, path, repoId, convId, handle, snapshot, live, loadedAgents } = props;
  const levels = LEVELS[lens];
  const here = levels[levels.length - 1];
  const rulesPath = lens === "settings" ? null : path;
  const targets: Record<PermissionScope, PermissionTarget> = {
    global: useExtensionScope("global", rulesPath, repoId, convId),
    repository: useExtensionScope("repository", rulesPath, repoId, convId),
    conversation: useExtensionScope("conversation", rulesPath, repoId, convId),
  };
  const cascade = targets.conversation.cascade;
  const actions = useMcpActions(handle);
  const updatePlugin = useUpdatePlugin(path, handle);
  const switchWrite = useMutation({
    mutationFn: (a: { level: PermissionScope; kind: "skills" | "agents"; name: string; on: boolean | null }) =>
      applyPolicyChange(
        { scope: a.level, key: a.level === "repository" ? repoId : a.level === "conversation" ? convId : null },
        { [a.kind]: [{ name: a.name, on: a.on }] },
      ),
  });

  const [view, setView] = useState<InvKind>("mcp");
  const [filter, setFilter] = useState<"all" | "on" | "att" | "off">("all");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [plugin, setPlugin] = useState<{ id: string } | null>(null);
  const [pluginSel, setPluginSel] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [flash, setFlash] = useState<Flash | null>(null);
  // Switched since this filter was picked: they stay listed even when they stop matching it
  // (a row never leaves from under the pointer that just switched it).
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setKept(new Set()), [view, filter, q, props.resetToken]);
  // This opening's memory: each row's rank (the order is decided once, see `frozenRank`) and
  // what has been listed (see `retainSeen`).
  const opening = useRef<{ token: string; ranks: Map<string, SortRank>; seen: { inv: Inventory; live: boolean } | null }>({
    token: props.resetToken,
    ranks: new Map(),
    seen: null,
  });
  if (opening.current.token !== props.resetToken) opening.current = { token: props.resetToken, ranks: new Map(), seen: null };
  // The open plugin page's contents — read from its folder, whether it is on or off.
  const pageContents = usePluginContents(path, view === "plugins" && plugin ? plugin.id : null);
  useEffect(() => {
    setView("mcp");
    setFilter("all");
    setQ("");
    setSel(null);
    setPlugin(null);
    setPluginSel(null);
    setOpen({});
  }, [props.resetToken]);
  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 900);
    return () => clearTimeout(t);
  }, [flash]);

  const liveServers = live?.data ?? null;
  const inv = useMemo(() => {
    const built = buildInventory({ snapshot: snapshot.data, live: liveServers, loadedAgents, lens });
    const { seen } = opening.current;
    const isLiveList = liveServers != null;
    const merged = seen ? retainSeen(seen.inv, built, seen.live === isLiveList) : built;
    opening.current.seen = { inv: merged, live: isLiveList };
    return merged;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetToken starts a new opening
  }, [snapshot.data, liveServers, loadedAgents, lens, props.resetToken]);
  const pluginByKey = useMemo(() => pluginsByName(inv.plugins), [inv.plugins]);

  // ---- the switch --------------------------------------------------------------------
  const stateAt = (it: InvItem, l: PermissionScope): { on: boolean; locked: string | null } => {
    const readOnly = targets[l].readOnlyReason;
    // What a plugin brings is only there while the plugin is: off with it, whatever its own say.
    const from = it.kind !== "plugins" && it.plugin ? pluginByKey.get(it.plugin) : undefined;
    if (from && !stateAt(from, l).on) return { on: false, locked: `Comes with ${from.name}, which is off here. Turn the plugin on first.` };
    switch (it.kind) {
      case "mcp": {
        const s = serverAt(cascade, l, it.server, targets[l].external ?? []);
        return { on: s.on, locked: s.locked ? "Blocked by Claude Code's own settings." : readOnly };
      }
      case "plugins": {
        if (it.managed) return { on: true, locked: "Managed in the Claude app." };
        const at = pluginAtScope(it.info, targets[l]);
        return { on: at.enabled, locked: at.locked ?? null };
      }
      default:
        return { on: switchAt(cascade, l, it.kind, it.listed).on, locked: readOnly };
    }
  };
  const onHere = (it: InvItem) => stateAt(it, here).on;
  // Claude Code's own files say part of the state: until they are read, nothing is final.
  const settled = targets[here].external !== undefined || targets[here].loadError != null;
  const rank = (it: InvItem) => frozenRank(opening.current.ranks, it, onHere(it), settled);
  const flip = (it: InvItem, l: PermissionScope) => {
    const next = !stateAt(it, l).on;
    setFlash({ key: it.key, level: l, at: Date.now(), before: levels.map((x) => stateAt(it, x).on) });
    setKept((k) => new Set(k).add(it.key));
    if (it.kind === "mcp") {
      targets[l].setServer(it.server, next === serverInherited(cascade, l, it.server) ? null : next);
    } else if (it.kind === "plugins") {
      const write = targets[l].setPlugin(it.info.id, pluginAtScope(it.info, targets[l]).write(next));
      if (l === "global") props.onGlobalPluginWrite?.(it.info.id, write);
      else void write.catch(() => {});
    } else {
      const b = BROADER[l];
      const inherited = b ? switchAt(cascade, b, it.kind, it.listed).on : true;
      switchWrite.mutate({ level: l, kind: it.kind, name: it.listed, on: next === inherited ? null : next });
    }
  };
  const busy = levels.some((l) => targets[l].pending) || switchWrite.isPending;

  /** The switch. In a list row: one check per level, under the column headers. In the
   *  detail: the same levels as a labelled segmented control. */
  const trio = (it: InvItem, big?: boolean) => {
    if (it.kind === "plugins" && it.managed) {
      return (
        <span className={cx(styles.managed, !big && styles.cellsWide)} style={big ? undefined : { width: levels.length * CELL_W }}>
          <svg className={styles.lockIco} viewBox="0 0 16 16" aria-hidden="true">
            <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
            <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" />
          </svg>
          Managed in the Claude app
        </span>
      );
    }
    const from = flash && flash.key === it.key ? levels.indexOf(flash.level) : -1;
    return (
      <span className={big ? styles.seg3 : styles.cells} role="group" aria-label={`Where ${it.name} is on`}>
        {levels.map((l, i) => {
          const s = stateAt(it, l);
          // A level that changed since the click animates — the clicked one first, then the
          // narrower ones that follow it, one after the other.
          const changed = from >= 0 && flash!.before[i] !== s.on;
          const delay = changed && i > from ? (i - from) * 90 : 0;
          return (
            <button
              key={l}
              type="button"
              className={cx(big ? styles.segBtn : styles.cell, s.on && styles.on, s.locked != null && styles.locked)}
              aria-pressed={s.on}
              aria-label={`${LEVEL_LABEL[l]}: ${s.on ? "on" : "off"}`}
              disabled={busy || s.locked != null}
              title={s.locked ?? `${s.on ? "On" : "Off"} for ${LEVEL_WHERE[l]} — click to turn it ${s.on ? "off" : "on"}.`}
              onClick={(e) => {
                e.stopPropagation();
                flip(it, l);
              }}
            >
              <span
                // Remounted when the state flips, so its keyframes run from the old state.
                key={String(s.on)}
                className={cx(styles.check, changed && (s.on ? styles.checkIn : styles.checkOut))}
                style={delay ? { animationDelay: `${delay}ms` } : undefined}
              >
                <svg viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M2.5 6.2l2.3 2.3 4.7-4.9" />
                </svg>
              </span>
              {big ? LEVEL_LABEL[l] : null}
            </button>
          );
        })}
      </span>
    );
  };

  /** The column headers the row checks line up under (sticky at the top of a list). */
  const colHead = () => (
    <div className={styles.colhead} aria-hidden="true">
      <span className={styles.sp} />
      <span className={styles.colLabels}>
        {levels.map((l) => (
          <span key={l} className={styles.colLabel} style={{ width: CELL_W }}>
            {LEVEL_LABEL[l]}
          </span>
        ))}
      </span>
      <span className={styles.trail} />
    </div>
  );

  // ---- lists -------------------------------------------------------------------------
  const isLive = live != null && live.data != null;
  const statusOf = (m: InvMcp): string => (!onHere(m) ? "off" : m.status);
  const needsAttention = (it: InvItem) =>
    it.kind === "mcp" && isLive && onHere(it) && (it.status === "needs-auth" || it.status === "failed");
  const pass = (it: InvItem, f: typeof filter) => {
    if (f === "all") return true;
    if (f === "att") return needsAttention(it);
    const on = it.kind === "plugins" && it.managed ? true : onHere(it);
    return f === "on" ? on : !on;
  };
  const itemsOf = (k: InvKind): InvItem[] => inv[k];
  const isKept = (it: InvItem) => {
    const p = it.kind !== "plugins" && it.plugin ? pluginByKey.get(it.plugin) : undefined;
    return kept.has(it.key) || (p != null && kept.has(p.key));
  };
  const visible = itemsOf(view).filter((it) => matches(it, q) && (pass(it, filter) || isKept(it)));
  const counts = (f: typeof filter) => itemsOf(view).filter((it) => matches(it, q) && pass(it, f)).length;
  const groupOpen = (k: string, def: boolean) => (q.trim() ? true : (open[k] ?? def));
  const toggleGroup = (k: string, def: boolean) => setOpen((o) => ({ ...o, [k]: !(o[k] ?? def) }));

  const openPlugin = (id: string) => {
    setView("plugins");
    setPlugin({ id });
    setPluginSel(null);
    setSel(null);
    setQ("");
    setFilter("all");
  };

  const row = (it: Exclude<InvItem, InvPlugin>, selected: boolean, onPick: () => void) => {
    const off = !onHere(it);
    return (
      <div key={it.key} className={cx(styles.row, selected && styles.sel, off && styles.dim)} onClick={onPick} role="button" tabIndex={0}>
        {it.kind === "mcp" ? <McpLogo m={it} /> : null}
        <div className={styles.rm}>
          <div className={styles.rn}>{it.name}</div>
          <div className={styles.rd}>
            {it.kind === "mcp" ? (
              <>
                <StatusWord status={statusOf(it)} />
                {whereOf(it) ? <span className={styles.sep}>·</span> : null}
                {whereOf(it)}
              </>
            ) : it.kind === "skills" ? (
              // The description lives in the detail: the list stays light.
              <span className={styles.cmd}>/{it.listed}</span>
            ) : it.model ? (
              <span className={styles.cmd}>model · {it.model}</span>
            ) : null}
          </div>
        </div>
        {it.kind === "mcp" && it.tools.length ? <span className={styles.pill}>{plural(it.tools.length, "tool")}</span> : null}
        {trio(it)}
        <span className={styles.trail} />
      </div>
    );
  };

  const pluginGroup = (kind: InvKind, name: string, items: Exclude<InvItem, InvPlugin>[]) => {
    const k = `pg:${kind}:${name}`;
    const isOpen = groupOpen(k, pluginGroupOpenByDefault);
    const p = pluginByKey.get(name) ?? null;
    let summary: ReactNode = <Count n={items.length} unit={kind === "skills" ? "skill" : kind === "agents" ? "sub-agent" : "MCP"} />;
    if (kind === "mcp" && isLive) {
      const mcps = items as InvMcp[];
      const c = mcps.filter((m) => statusOf(m) === "connected").length;
      const a = mcps.filter((m) => statusOf(m) === "needs-auth").length;
      const e = mcps.filter((m) => statusOf(m) === "failed").length;
      summary = (
        <>
          {summary}
          {c ? <span className={styles.good}>{c} connected</span> : null}
          {a ? <span className={styles.warn}>{a} need sign-in</span> : null}
          {e ? <span className={styles.bad}>{e} failed</span> : null}
        </>
      );
    }
    return (
      <div key={k} className={cx(styles.pg, isOpen && styles.open)}>
        <div className={cx(styles.pgh, p && !onHere(p) && styles.dim)} onClick={() => toggleGroup(k, pluginGroupOpenByDefault)} role="button" tabIndex={0}>
          <Caret />
          {p ? <PluginLogo info={p.info} /> : <PluginGlyph />}
          <span className={styles.pgn}>{name}</span>
          <span className={styles.sum}>{summary}</span>
          <span className={styles.sp} />
          {p ? (
            <button
              type="button"
              className={styles.openp}
              title="Open the plugin"
              aria-label={`Open ${name}`}
              onClick={(e) => {
                e.stopPropagation();
                openPlugin(p.info.id);
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M6 3.5h6.5V10M12.2 3.8 4 12" />
              </svg>
            </button>
          ) : null}
          {p ? trio(p) : null}
          <span className={styles.trail} />
        </div>
        <Fold open={isOpen}>
          {items.map((it) => (
            row(it, sel === it.key, () => setSel(it.key))
          ))}
        </Fold>
      </div>
    );
  };

  const group = (k: string, def: boolean, title: string, sub: string, count: number, children: ReactNode) => {
    const isOpen = groupOpen(k, def);
    return (
      <div key={k} className={cx(styles.grp, isOpen && styles.open)}>
        <div className={styles.gh} onClick={() => toggleGroup(k, def)} role="button" tabIndex={0}>
          <Caret />
          <span className={styles.gt}>{title}</span>
          <span className={styles.gs}>{sub}</span>
          <span className={styles.gc}>{count}</span>
        </div>
        <Fold open={isOpen}>
          <div className={styles.card}>{children}</div>
        </Fold>
      </div>
    );
  };

  const listBody = () => {
    if (!visible.length) return <div className={styles.empty}>{q ? "Nothing matches." : "Nothing here."}</div>;
    if (view === "plugins") {
      return pluginSections(visible as InvPlugin[], rank).map((s) =>
        group(
          `g:plugins:${s.managed}`,
          true,
          s.managed ? "From your Claude account" : "From marketplaces",
          s.managed ? "Installed in the Claude app — turn them on or off there" : "Installed with Claude Code",
          s.items.length,
          s.items.map((p) => (
            <PluginRow key={p.key} p={p} off={!onHere(p)} onOpen={() => openPlugin(p.info.id)} trio={trio(p)} />
          )),
        ),
      );
    }
    const kind = view;
    return groupByOrigin(kind, visible as Exclude<InvItem, InvPlugin>[], inv.plugins, rank).map((g) => {
      const k = `g:${kind}:${g.origin}`;
      const sub = g.origin === "project" && path ? `${path.split("/").pop()} · ${ORIGIN_SUB.project}` : ORIGIN_SUB[g.origin];
      return group(
        k,
        !FOLDED_BY_DEFAULT[kind].includes(g.origin),
        ORIGIN_TITLE[g.origin],
        sub,
        g.items.length,
        g.origin === "plugin"
          ? g.plugins.map((pg) => pluginGroup(kind, pg.plugin, pg.items))
          : g.items.map((it) => row(it, sel === it.key, () => setSel(it.key))),
      );
    });
  };

  // ---- detail ------------------------------------------------------------------------
  const findItem = (key: string | null): Exclude<InvItem, InvPlugin> | null => {
    if (!key) return null;
    for (const k of ["mcp", "skills", "agents"] as const) {
      const hit = (inv[k] as Exclude<InvItem, InvPlugin>[]).find((x) => x.key === key);
      if (hit) return hit;
    }
    return null;
  };

  const detail = (it: Exclude<InvItem, InvPlugin>, closable: boolean) => (
    <div className={styles.dwi}>
      <div className={styles.dh}>
        {it.kind === "mcp" ? <McpLogo m={it} big /> : null}
        <div className={styles.dht}>
          <div className={styles.dn}>{it.name}</div>
          <div className={styles.osub}>
            {originText(it, inv.plugins)}
            {it.kind === "mcp" ? ["", it.transport === "local" ? "Local" : "Network", it.endpoint || "no address configured"].join(" · ") : ""}
            {it.kind === "skills" ? (
              <>
                {" · "}
                <span className={styles.cmd}>/{it.listed}</span>
              </>
            ) : null}
            {it.kind === "agents" && it.model ? ` · model ${it.model}` : ""}
          </div>
        </div>
        {closable ? (
          <button type="button" className={styles.ib} onClick={() => setSel(null)} aria-label="Close">
            ✕
          </button>
        ) : null}
      </div>
      <div className={styles.sec}>
        {trio(it, true)}
        <div className={styles.hint}>
          Lit = on there. The narrowest one wins.
          {it.kind === "skills" && it.plugin
            ? " Off means Claude won't use this plugin skill; typing its / command still runs it."
            : ""}
        </div>
      </div>
      {it.kind === "mcp" ? mcpStatus(it) : null}
      {it.kind === "mcp" ? toolsSection(it) : null}
      {it.kind !== "mcp" ? (
        <>
          {it.description ? <p className={styles.desc}>{it.description}</p> : null}
          {it.path ? <DocBody path={it.path} /> : <p className={styles.muted}>Built into Claude Code — no file to show.</p>}
        </>
      ) : null}
    </div>
  );

  const mcpStatus = (m: InvMcp) => {
    const st = statusOf(m);
    const signIn = m.live ? mcpSignInActions({ scope: m.live.scope, status: m.status, url: m.url }, null) : null;
    const acting = actions.authenticate.isPending || actions.reconnect.isPending || actions.clearAuth.isPending || actions.toggle.isPending;
    const err = [actions.authenticate, actions.reconnect, actions.clearAuth, actions.toggle].find((a) => a.isError)?.error as Error | undefined;
    return (
      <div className={styles.sec}>
        <h4>Status</h4>
        <div className={styles.eff}>
          <StatusWord status={st} strong />
          {m.tools.length ? ` · ${plural(m.tools.length, "tool")}` : ""}
        </div>
        {!isLive ? <div className={styles.muted}>Connection status shows once a conversation runs.</div> : null}
        {isLive && handle ? (
          <div className={styles.acts}>
            {signIn?.authenticate ? (
              <button type="button" className={cx(styles.btn, styles.pri)} disabled={acting} onClick={() => actions.authenticate.mutate(m.server)}>
                Sign in
              </button>
            ) : null}
            {m.origin !== "account" && (m.status === "failed" || m.status === "disconnected") ? (
              <button type="button" className={styles.btn} disabled={acting} onClick={() => actions.reconnect.mutate(m.server)}>
                Reconnect
              </button>
            ) : null}
            {signIn?.resetAuth ? (
              <button type="button" className={styles.btn} disabled={acting} onClick={() => actions.clearAuth.mutate(m.server)}>
                Sign out
              </button>
            ) : null}
            {m.status === "disabled" ? (
              <button
                type="button"
                className={styles.btn}
                disabled={acting}
                title="Turned off in Claude Code for this folder (~/.claude.json)."
                onClick={() => actions.toggle.mutate({ serverName: m.server, enabled: true })}
              >
                Turn back on in Claude Code
              </button>
            ) : null}
          </div>
        ) : null}
        {isLive && m.origin === "account" && (m.status === "needs-auth" || m.status === "failed") ? (
          <div className={styles.muted}>
            Claude account connectors sign in on claude.ai.{" "}
            <button type="button" className={styles.link} onClick={() => void openUrl("https://claude.ai/settings/connectors")}>
              Open claude.ai ↗
            </button>
          </div>
        ) : null}
        {err ? <div className={styles.error}>{err.message}</div> : null}
      </div>
    );
  };

  const toolsSection = (m: InvMcp) => {
    if (!m.tools.length) {
      return isLive && m.status !== "connected" && onHere(m) ? <div className={styles.muted}>Its tools are listed once it is connected.</div> : null;
    }
    const t = targets[here];
    const ext = t.external ?? [];
    const disabled = t.pending || t.readOnlyReason != null || t.external === undefined;
    const lit = (s: ToolRowState): ToolRuleKind | null => (s.choice !== "default" ? s.choice : s.shown);
    return (
      <div className={styles.sec}>
        <h4>
          Tools · what Claude may run without asking{" "}
          <span className={styles.h4sub}>— applies to {LEVEL_WHERE[here]} · nothing lit = the permission mode decides</span>
        </h4>
        {t.loadError ? <div className={styles.error}>Unable to read the permission defaults: {t.loadError}</div> : null}
        {TOOL_CATEGORIES.map((c) => {
          const tools = m.tools.filter((x) => toolCategory(x) === c).sort((a, b) => a.name.localeCompare(b.name));
          if (!tools.length) return null;
          const states = tools.map((x) => toolRowState(cascade, here, mcpToolRuleName(m.server, x.name), ext));
          const values = states.map(lit);
          const common = values.every((v) => v === values[0]) ? values[0] : null;
          return (
            <div key={c} className={styles.tcat}>
              <div className={styles.tch}>
                <span className={cx(styles.tct, styles[`cat_${c}`])}>{CAT_LABEL[c]}</span>
                <span className={styles.tcn}>{tools.length}</span>
                <span className={styles.tcs}>{CAT_HINT[c]}</span>
                <span className={styles.sp} />
                <span className={styles.tcl}>All</span>
                <PermSeg value={common} disabled={disabled} onPick={(k) => t.applyTools(setAll(cascade, here, m.server, tools, k))} />
              </div>
              <div className={styles.tl}>
                {tools.map((x, i) => (
                  <div key={x.name} className={styles.tlr}>
                    <code title={x.description ?? x.name}>{x.name}</code>
                    <PermSeg
                      value={values[i]}
                      inherited={states[i].choice === "default"}
                      impossible={states[i].impossible}
                      disabled={disabled}
                      onPick={(k) => t.applyTools([{ tool: mcpToolRuleName(m.server, x.name), kind: k }])}
                    />
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  // ---- a plugin's own page -----------------------------------------------------------
  const pluginPage = (p: InvPlugin) => {
    const contents = pageContents;
    const its = pluginItems(p.info.id, contents.data, inv.mcp);
    const sections: { title: string; icon: string; items: Exclude<InvItem, InvPlugin>[] }[] = [
      { title: "Skills", icon: "spark", items: sortItems(its.skills.filter((x) => matches(x, q)), rank) },
      { title: "MCP", icon: "globe", items: sortItems(its.mcp.filter((x) => matches(x, q)), rank) },
      { title: "Sub-agents", icon: "grid", items: sortItems(its.agents.filter((x) => matches(x, q)), rank) },
    ].filter((s) => s.items.length);
    const picked = [...its.skills, ...its.mcp, ...its.agents].find((x) => x.key === pluginSel) ?? null;
    const info = p.info;
    return (
      <div key={p.key} className={cx(styles.ppage, styles.enterRight)}>
        <div className={styles.pph}>
          <button type="button" className={styles.back} onClick={() => setPlugin(null)}>
            ← All plugins
          </button>
          <div className={styles.pphm}>
            <PluginLogo info={info} big />
            <div className={styles.dht}>
              <div className={styles.ppn}>{p.name}</div>
              <div className={styles.osub}>
                {p.managed ? `From your Claude account · ${info.marketplace}` : `From marketplace ${info.marketplace}`}
                {info.version ? ` · v${info.version}` : ""}
              </div>
              <div className={styles.counts} style={{ marginTop: 8 }}>
                <CountPills info={info} />
              </div>
              {info.description ? <div className={styles.ppd}>{info.description}</div> : null}
            </div>
            <span className={styles.sp} />
            {info.update_available && !p.managed ? (
              <button
                type="button"
                className={styles.btn}
                disabled={updatePlugin.isPending}
                onClick={() => updatePlugin.mutate({ pluginId: info.id, scope: cliScope(info.scope) })}
              >
                {updatePlugin.isPending ? "Updating…" : `Update to v${info.latest_version}`}
              </button>
            ) : null}
            {trio(p, true)}
          </div>
          {updatePlugin.isError ? <div className={styles.error}>{(updatePlugin.error as Error).message}</div> : null}
          {updatePlugin.isSuccess ? <div className={styles.muted}>{updatePlugin.data}</div> : null}
        </div>
        <div className={styles.ppb}>
          <div className={styles.ppl}>
            {sections.length ? colHead() : null}
            {contents.isLoading ? <div className={styles.empty}>Reading the plugin…</div> : null}
            {contents.isError ? <div className={styles.error}>{(contents.error as Error).message}</div> : null}
            {!contents.isLoading && !sections.length ? (
              <div className={styles.empty}>{q ? "Nothing matches in this plugin." : "This plugin brings no skill, MCP or sub-agent."}</div>
            ) : null}
            {sections.map((s) => (
              <div key={s.title} className={styles.pps}>
                <h4 className={styles.secHead}>
                  <Ico name={s.icon} className="sm" />
                  {s.title}
                  <span className={styles.secCount}>{s.items.length}</span>
                </h4>
                <div className={styles.card}>
                  {s.items.map((it) => (
                    row(it, pluginSel === it.key, () => setPluginSel(it.key))
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className={styles.ppr}>
            {picked ? (
              <div key={picked.key} className={styles.swap}>
                {detail(picked, false)}
              </div>
            ) : (
              <div className={styles.empty}>Pick a skill, an MCP or a sub-agent to see it here.</div>
            )}
          </div>
        </div>
      </div>
    );
  };

  // ---- frame -------------------------------------------------------------------------
  const errors = [
    snapshot.isError ? `Unable to read the extensions configuration: ${(snapshot.error as Error)?.message}` : null,
    live?.isError ? `Unable to query the session's MCP servers: ${(live.error as Error)?.message}` : null,
    ...levels.map((l) => targets[l].error),
    switchWrite.isError ? (switchWrite.error as Error).message : null,
    ...(snapshot.data?.warnings ?? []),
  ].filter(Boolean) as string[];
  const selected = findItem(sel);
  const pagePlugin = view === "plugins" && plugin ? (inv.plugins.find((p) => p.info.id === plugin.id) ?? null) : null;
  const section = SECTIONS.find((s) => s.kind === view)!;
  const attention = inv.mcp.some(needsAttention);

  return (
    <div className={styles.root}>
      <div className={styles.tools}>
        <label className={styles.search}>
          <Ico name="search" className="sm" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={pagePlugin ? `Search in ${pagePlugin.name}…` : `Search ${section.search}…`}
            aria-label="Search"
          />
        </label>
        {!pagePlugin ? (
          <div className={styles.filters} role="tablist" aria-label="Filter">
            {(
              [
                ["all", "All"],
                ["on", "On here"],
                ...(view === "mcp" && isLive ? ([["att", "Needs attention"]] as const) : []),
                ["off", "Off here"],
              ] as const
            ).map(([f, label]) => (
              <button key={f} type="button" role="tab" aria-selected={filter === f} className={cx(styles.filter, filter === f && styles.filterOn)} onClick={() => setFilter(f)}>
                {f === "att" ? <span className={styles.attDot} /> : null}
                {label} <span className={styles.n}>{counts(f)}</span>
              </button>
            ))}
          </div>
        ) : null}
        <span className={styles.sp} />
        {view === "plugins" && props.onOpenMarketplaces ? (
          <button type="button" className={styles.btn} onClick={props.onOpenMarketplaces}>
            Marketplaces
          </button>
        ) : null}
      </div>
      {errors.length ? (
        <div className={styles.errors}>
          {errors.map((e) => (
            <div key={e} className={styles.error}>
              {e}
            </div>
          ))}
        </div>
      ) : null}
      {lens === "conversation" && !handle ? (
        <div className={styles.banner}>This conversation hasn&apos;t started: what it loads and the connection status show once it runs.</div>
      ) : lens === "repository" ? (
        <div className={styles.banner}>What is configured for this repository. Connection status and Claude account connectors show inside a running conversation.</div>
      ) : null}
      <div className={cx(styles.main, selected && !pagePlugin && styles.withDetail)}>
        <nav className={styles.rail}>
          {SECTIONS.map((s) => (
            <button
              key={s.kind}
              type="button"
              className={cx(styles.rl, view === s.kind && styles.rlOn)}
              onClick={() => {
                setView(s.kind);
                setFilter("all");
                setSel(null);
                setPlugin(null);
                setQ("");
              }}
            >
              <Ico name={s.icon} className="sm" />
              <span>{s.label}</span>
              <span className={styles.c}>{inv[s.kind].length}</span>
              {s.kind === "mcp" && attention ? <span className={styles.attDot} title="Some need attention" /> : null}
            </button>
          ))}
        </nav>
        {pagePlugin ? (
          pluginPage(pagePlugin)
        ) : (
          <>
            <div key={`${view}:${filter}`} className={cx(styles.list, styles.fade)}>
              {snapshot.isLoading && !snapshot.data ? (
                <div className={styles.empty}>Reading the configuration…</div>
              ) : (
                <>
                  {visible.length ? colHead() : null}
                  {listBody()}
                </>
              )}
            </div>
            <aside className={cx(styles.detail, selected && styles.detailOpen)}>
              <div className={styles.dw}>
                {selected ? (
                  <div key={selected.key} className={styles.swap}>
                    {detail(selected, true)}
                  </div>
                ) : null}
              </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
}

// ---- small pieces -----------------------------------------------------------------------

function Caret() {
  return (
    <svg className={styles.car} viewBox="0 0 12 12" aria-hidden="true">
      <path d="M4.5 2.5L8 6l-3.5 3.5" />
    </svg>
  );
}

function Fold({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={cx(styles.fold, open && styles.foldOpen)} aria-hidden={!open}>
      <div className={styles.foldIn}>{children}</div>
    </div>
  );
}

function StatusWord({ status, strong }: { status: string; strong?: boolean }) {
  const tone =
    status === "connected" ? styles.good : status === "needs-auth" ? styles.warn : status === "failed" ? styles.bad : styles.mutedTone;
  return (
    <span className={cx(styles.stw, tone)}>
      <span className={cx(styles.sd, status === "off" || status === "idle" || status === "disabled" ? styles.sdHollow : null)} />
      {strong ? <b>{STATUS_WORD[status] ?? status}</b> : (STATUS_WORD[status] ?? status)}
    </span>
  );
}

/**
 * A server's logo, the same marks the thread wears on its tool calls (mcpServices.ts):
 * TOSSE and Flight Deck their own, a well-known service its brand, else the icon the
 * server itself declares, else Claude's mark for what ships with Claude Code — and a plain
 * glyph for the rest (never another brand's logo on an unknown server). Follows the
 * "service logos" display setting, like the thread.
 */
function McpLogo({ m, big }: { m: InvMcp; big?: boolean }) {
  const logos = useDisplay((s) => s.mcpServiceLogos);
  const box = cx(styles.lg, big && styles.lgBig);
  const key = m.server.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (logos) {
    if (key === "claudeaitosse" || key === "tosse") return <span className={box}><Ico name="tosse" className="sm" /></span>;
    if (key === "flightdeck") return <span className={box}><Ico name="flightdeck" className="sm" /></span>;
    const svc = mcpServiceForServer(normalizeServerName(m.server));
    if (svc) return <span className={box}><ServiceMark id={svc.id} /></span>;
    if (m.live?.icon) return <span className={box}><img src={m.live.icon} alt="" /></span>;
    if (m.origin === "builtin") return <span className={box}><ClaudeMark className={styles.claude} /></span>;
  }
  return (
    <span className={box}>
      <Ico name={m.transport === "local" ? "term" : "globe"} className="sm" />
    </span>
  );
}

const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", svg: "image/svg+xml", webp: "image/webp", gif: "image/gif" };

/**
 * A plugin's logo: the icon its plugin.json declares, else the brand of the service it is
 * named after (railway, discord…), TOSSE's own mark, Claude's for Anthropic's plugins, else
 * a plain glyph.
 */
function PluginLogo({ info, big }: { info: PluginInfo; big?: boolean }) {
  const box = cx(styles.lg, big && styles.lgBig);
  const icon = useQuery({
    queryKey: ["plugin-icon", info.icon_path] as const,
    enabled: !!info.icon_path,
    staleTime: Infinity,
    queryFn: async () => {
      const res = await commands.readImage(info.icon_path!);
      if (res.status === "error" || res.data.too_large) return null;
      const ext = info.icon_path!.split(".").pop()!.toLowerCase();
      return `data:${IMAGE_MIME[ext] ?? "image/png"};base64,${res.data.data_base64}`;
    },
  });
  const name = pluginKeyOf(info.id);
  if (icon.data) return <span className={box}><img src={icon.data} alt="" /></span>;
  if (name.startsWith("tosse")) return <span className={box}><Ico name="tosse" className="sm" /></span>;
  const svc = mcpServiceForServer(name);
  if (svc) return <span className={box}><ServiceMark id={svc.id} /></span>;
  if (/anthropic/i.test(info.author ?? "")) return <span className={box}><ClaudeMark className={styles.claude} /></span>;
  return <PluginGlyph big={big} />;
}

function PluginGlyph({ big }: { big?: boolean }) {
  return (
    <span className={cx(styles.lg, big && styles.lgBig)}>
      <Ico name="layers" className="sm" />
    </span>
  );
}

function PluginRow({ p, off, onOpen, trio }: { p: InvPlugin; off: boolean; onOpen: () => void; trio: ReactNode }) {
  const info = p.info;
  return (
    <div className={cx(styles.row, off && styles.dim)} onClick={onOpen} role="button" tabIndex={0}>
      <PluginLogo info={info} />
      <div className={styles.rm}>
        <div className={styles.rn}>
          {p.name}
          {info.update_available && !p.managed ? <span className={styles.upd}>Update</span> : null}
        </div>
        <div className={cx(styles.rd, styles.counts)}>
          <CountPills info={info} />
          {info.version ? <span className={styles.ver}>v{info.version}</span> : null}
        </div>
      </div>
      {trio}
      <span className={styles.chev}>›</span>
    </div>
  );
}

/** A count that matters at a glance: the number stands out, the unit follows. */
function Count({ n, unit }: { n: number; unit: string }) {
  return (
    <span className={styles.count}>
      <b>{n}</b> {unit === "MCP" ? "MCP" : `${unit}${n > 1 ? "s" : ""}`}
    </span>
  );
}

function CountPills({ info }: { info: InvPlugin["info"] }) {
  const parts: [number, string][] = [
    [info.skill_count, "skill"],
    [info.mcp_count, "MCP"],
    [info.agent_count, "sub-agent"],
  ];
  const shown = parts.filter(([n]) => n > 0);
  if (!shown.length) return <span className={styles.ver}>Brings no skill, MCP or sub-agent</span>;
  return (
    <>
      {shown.map(([n, unit]) => (
        <Count key={unit} n={n} unit={unit} />
      ))}
    </>
  );
}


function originText(it: Exclude<InvItem, InvPlugin>, plugins: readonly InvPlugin[]): string {
  if (it.origin !== "plugin") return ORIGIN_TITLE[it.origin];
  const p = plugins.find((x) => x.plugin === it.plugin);
  return `From plugin ${it.plugin}${p?.managed ? " (Claude account)" : ""}`;
}

function PermSeg({
  value,
  onPick,
  disabled,
  inherited,
  impossible,
}: {
  value: ToolRuleKind | null;
  onPick: (k: ToolRuleKind) => void;
  disabled?: boolean;
  inherited?: boolean;
  impossible?: ReadonlySet<string>;
}) {
  return (
    <div className={cx(styles.pseg, inherited && styles.psegInherited)}>
      {PERM_CHOICES.map((c) => (
        <button
          key={c.kind}
          type="button"
          className={cx(styles[`p_${c.kind}`], value === c.kind && styles.pOn)}
          disabled={disabled || impossible?.has(c.kind)}
          onClick={() => value !== c.kind && onPick(c.kind)}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}

function DocBody({ path }: { path: string }) {
  const { data, isLoading, isError, error } = useExtensionDoc(path);
  if (isLoading) return <div className={styles.muted}>Loading…</div>;
  if (isError) return <div className={styles.error}>{(error as Error).message}</div>;
  if (data?.binary || data?.too_large) return <div className={styles.muted}>This file can&apos;t be displayed.</div>;
  return (
    <div className={styles.md}>
      <StreamMarkdown text={stripFrontmatter(data?.content ?? "")} />
      <div className={styles.docPath}>{path}</div>
    </div>
  );
}
