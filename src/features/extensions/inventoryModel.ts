// The Extensions panel's model: everything a Claude conversation (or a repository, or every
// conversation) can load, merged from two sources — the configured inventory on disk
// (`list_extensions`, including what the Claude app synced) and the live session
// (`mcp_status`, its loaded sub-agents). Pure, so the grouping and ordering rules are tested.
import type {
  ExtScope,
  ExtensionsSnapshot,
  LoadedAgent,
  McpServerInfo,
  McpServerLive,
  McpToolInfo,
  PluginContents,
  PluginInfo,
} from "../../ipc/client";
import { toolNature } from "./mcpToolPermissions";

export type InvKind = "mcp" | "skills" | "agents" | "plugins";
/** Where an item comes from — what the list is grouped by. */
export type Origin = "project" | "mac" | "account" | "plugin" | "builtin";
/** Where the panel was opened: a conversation, a repository, or Settings (every conversation). */
export type Lens = "conversation" | "repository" | "settings";

interface Base {
  key: string;
  /** Display name. */
  name: string;
  origin: Origin;
  /** The providing plugin's name (`small-business`) when `origin === "plugin"`. */
  plugin: string | null;
}

export interface InvMcp extends Base {
  kind: "mcp";
  /** The server name as the CLI knows it (`claude.ai Gmail`, `plugin:railway:railway`) —
   *  the key of every server setting. */
  server: string;
  /** Live status, `idle` when no session reports it (configured only). */
  status: string;
  transport: "local" | "network";
  /** Host of a network server, launch command of a local one. */
  endpoint: string;
  url: string | null;
  tools: McpToolInfo[];
  live: McpServerLive | null;
}

export interface InvSkill extends Base {
  kind: "skills";
  /** The name the CLI lists it under — its `/` command and its setting key. */
  listed: string;
  description: string | null;
  path: string | null;
}

export interface InvAgent extends Base {
  kind: "agents";
  listed: string;
  description: string | null;
  model: string | null;
  path: string | null;
}

export interface InvPlugin extends Base {
  kind: "plugins";
  info: PluginInfo;
  /** Added in the Claude app: managed there, never switched from here. */
  managed: boolean;
}

export type InvItem = InvMcp | InvSkill | InvAgent | InvPlugin;

export interface Inventory {
  mcp: InvMcp[];
  skills: InvSkill[];
  agents: InvAgent[];
  plugins: InvPlugin[];
}

/** `small-business@synced` → `small-business` (the name the CLI prefixes its items with). */
export const pluginKeyOf = (id: string): string => id.split("@")[0];

function originOfScope(scope: ExtScope): Origin {
  switch (scope) {
    case "user":
      return "mac";
    case "project":
    case "local":
      return "project";
    case "account":
      return "account";
    case "plugin":
      return "plugin";
  }
}

/** A launch command means a local process. Otherwise a server with no address yet (a plugin
 *  ships `"url": ""` until it is configured) is still a network one: its declared transport
 *  says so, not the missing address. */
const transportOf = (s: { transport: string | null; url: string | null; command: string | null }): "local" | "network" =>
  !s.command && (s.url || s.transport === "http" || s.transport === "sse") ? "network" : "local";

const hostOf = (url: string): string => url.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i)?.[1] ?? url;

/** The server's tools with what it says about them (plain names when it gave nothing). */
export function liveTools(s: McpServerLive): McpToolInfo[] {
  return s.tool_info?.length ? s.tool_info : s.tools.map((name) => ({ name, description: null, read_only: null, destructive: null }));
}

export function liveMcpItem(s: McpServerLive): InvMcp {
  let origin: Origin;
  let name = s.name;
  let plugin: string | null = null;
  if (s.scope === "claudeai") {
    origin = "account";
    name = s.name.replace(/^claude\.ai /, "");
  } else if (s.name.startsWith("plugin:")) {
    const [, p, ...rest] = s.name.split(":");
    origin = "plugin";
    plugin = p;
    name = rest.join(":") || p;
  } else if (s.scope === "user") origin = "mac";
  else if (s.scope === "project" || s.scope === "local") origin = "project";
  else origin = "builtin"; // an in-process server (Flight Deck's own) or one the CLI adds
  return {
    kind: "mcp",
    key: "mcp:" + s.name,
    name,
    server: s.name,
    origin,
    plugin,
    status: s.status,
    transport: transportOf(s),
    endpoint: s.url ? hostOf(s.url) : (s.command ?? ""),
    url: s.url,
    tools: liveTools(s),
    live: s,
  };
}

export function diskMcpItem(m: McpServerInfo): InvMcp {
  const plugin = m.scope === "plugin" && m.source ? pluginKeyOf(m.source) : null;
  // The CLI names a plugin's server `plugin:<plugin>:<server>`: the same key as live.
  const server = plugin ? `plugin:${plugin}:${m.name}` : m.name;
  return {
    kind: "mcp",
    key: "mcp:" + server,
    name: m.name,
    server,
    origin: originOfScope(m.scope),
    plugin,
    status: m.enabled ? "idle" : "disabled",
    transport: transportOf(m),
    endpoint: m.url ? hostOf(m.url) : (m.command ?? ""),
    url: m.url,
    tools: [],
    live: null,
  };
}

export interface InventoryInput {
  snapshot: ExtensionsSnapshot | undefined;
  /** The live servers of the session (or of the Settings probe); `null` = none running. */
  live: McpServerLive[] | null;
  /** The sub-agents the session loaded — the only source of the built-in ones. */
  loadedAgents: LoadedAgent[] | null;
  lens: Lens;
}

/**
 * Merge both sources. A running session is the truth for servers (it reports connectors
 * and plugin servers the disk can't). Settings has no repository: what is bound to one is
 * left out there. Items are de-duplicated by key (a project and a local scan can repeat).
 */
export function buildInventory({ snapshot, live, loadedAgents, lens }: InventoryInput): Inventory {
  const keep = (o: Origin) => !(lens === "settings" && o === "project");
  const dedupe = <T extends { key: string }>(xs: T[]): T[] => {
    const seen = new Set<string>();
    return xs.filter((x) => (seen.has(x.key) ? false : (seen.add(x.key), true)));
  };
  const mcp = dedupe((live ? live.map(liveMcpItem) : (snapshot?.mcp_servers ?? []).map(diskMcpItem)).filter((m) => keep(m.origin)));
  const skills = dedupe(
    (snapshot?.skills ?? [])
      .map((s): InvSkill => {
        const plugin = s.scope === "plugin" && s.source ? pluginKeyOf(s.source) : null;
        const listed = plugin ? `${plugin}:${s.name}` : s.name;
        return { kind: "skills", key: "skills:" + listed, name: s.name, listed, origin: originOfScope(s.scope), plugin, description: s.description, path: s.path };
      })
      .filter((s) => keep(s.origin)),
  );
  const fileAgents = (snapshot?.agents ?? []).map((a): InvAgent => {
    const plugin = a.scope === "plugin" && a.source ? pluginKeyOf(a.source) : null;
    const listed = plugin ? `${plugin}:${a.name}` : a.name;
    return { kind: "agents", key: "agents:" + listed, name: a.name, listed, origin: originOfScope(a.scope), plugin, description: a.description, model: a.model, path: a.path };
  });
  const known = new Set(fileAgents.map((a) => a.listed));
  // Built-ins: what the session loaded that no file defines (a `:` name is a plugin's).
  const builtIns = (loadedAgents ?? [])
    .filter((a) => !known.has(a.name) && !a.name.includes(":"))
    .map((a): InvAgent => ({ kind: "agents", key: "agents:" + a.name, name: a.name, listed: a.name, origin: "builtin", plugin: null, description: a.description, model: null, path: null }));
  const agents = dedupe([...fileAgents, ...builtIns].filter((a) => keep(a.origin)));
  const plugins = dedupe(
    (snapshot?.plugins ?? [])
      .filter((p) => lens !== "settings" || p.scope === "user" || p.scope === "account")
      .map((p): InvPlugin => ({ kind: "plugins", key: "plugins:" + p.id, name: p.name, origin: p.scope === "account" ? "account" : "plugin", plugin: pluginKeyOf(p.id), info: p, managed: p.scope === "account" })),
  );
  return { mcp, skills, agents, plugins };
}

// ---- Grouping ---------------------------------------------------------------------------

/** The order of the origin groups, per section (the requested reading order). */
export const ORIGIN_ORDER: Record<Exclude<InvKind, "plugins">, Origin[]> = {
  mcp: ["project", "mac", "account", "plugin", "builtin"],
  skills: ["project", "mac", "account", "plugin"],
  agents: ["project", "mac", "account", "plugin", "builtin"],
};

/** Groups shown folded until opened (a search unfolds everything). Every plugin group is
 *  folded too — see `pluginGroupOpenByDefault`. */
export const FOLDED_BY_DEFAULT: Record<InvKind, readonly Origin[]> = {
  mcp: ["builtin"],
  skills: ["account"],
  agents: ["account", "builtin"],
  plugins: [],
};

export const pluginGroupOpenByDefault = false;

// ---- Order: what is on first, decided once ------------------------------------------------

/** What an item is sorted by: on before off, then (MCP) how its connection is doing, then its
 *  name. */
export interface SortRank {
  on: boolean;
  status: number;
}
export type RankOf = (it: InvItem) => SortRank;

/** A server still connecting ranks with the connected ones: that is where it is headed, and
 *  its rank is not revisited once it gets there. */
const STATUS_RANK: Record<string, number> = { connected: 0, pending: 0, checking_status: 0, "needs-auth": 1, failed: 2 };

/**
 * An item's rank, FROZEN the first time it is seen: the list is sorted when the window opens
 * and never again, so switching an item leaves every row where it is. `settled` false = its
 * state isn't known yet (settings files still loading): rank it, but don't remember that.
 */
export function frozenRank(frozen: Map<string, SortRank>, it: InvItem, on: boolean, settled: boolean): SortRank {
  const known = frozen.get(it.key);
  if (known) return known;
  const rank = { on, status: it.kind === "mcp" ? (STATUS_RANK[it.status] ?? 3) : 0 };
  if (settled) frozen.set(it.key, rank);
  return rank;
}

export function sortItems<T extends InvItem>(items: readonly T[], rank: RankOf): T[] {
  return [...items].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return Number(y.on) - Number(x.on) || x.status - y.status || a.name.localeCompare(b.name);
  });
}

/**
 * Keep what a plugin brought on screen after it is switched off: its skills leave the disk
 * scan and its servers leave the session at once, and their rows would vanish from under the
 * pointer (taking the way back with them). Only for a plugin still installed, and only until
 * the window closes. `sameSource` false = the servers just went from the disk's list to the
 * session's: the two don't name the same set, so none is carried over.
 */
export function retainSeen(prev: Inventory, next: Inventory, sameSource: boolean): Inventory {
  const installed = new Set(next.plugins.map((p) => p.plugin));
  const gone = <T extends Exclude<InvItem, InvPlugin>>(before: readonly T[], now: readonly T[]): T[] => {
    const have = new Set(now.map((i) => i.key));
    return before.filter((i) => i.origin === "plugin" && installed.has(i.plugin) && !have.has(i.key));
  };
  return {
    ...next,
    skills: [...next.skills, ...gone(prev.skills, next.skills)],
    agents: [...next.agents, ...gone(prev.agents, next.agents)],
    // No longer reported by the session: it isn't running, whatever it last said.
    mcp: sameSource ? [...next.mcp, ...gone(prev.mcp, next.mcp).map((m): InvMcp => ({ ...m, status: "idle", live: null }))] : next.mcp,
  };
}

export interface PluginGroup<T> {
  plugin: string;
  items: T[];
}

export interface OriginGroup<T> {
  origin: Origin;
  items: T[];
  /** `origin === "plugin"`: the items again, one group per plugin. */
  plugins: PluginGroup<T>[];
}

/** Plugins by the name their items carry. Two marketplaces can ship the same name: the one
 *  that is on is the one whose items are listed. */
export function pluginsByName(plugins: readonly InvPlugin[]): Map<string | null, InvPlugin> {
  const by = new Map<string | null, InvPlugin>();
  for (const p of plugins) {
    const had = by.get(p.plugin);
    if (!had || (p.info.enabled && !had.info.enabled)) by.set(p.plugin, p);
  }
  return by;
}

/**
 * Group items by origin in the section's order, each group sorted by `rank` (what is on
 * first). Plugin groups: the plugins that are on first, then marketplace plugins before the
 * Claude app's, then the larger first.
 */
export function groupByOrigin<T extends Exclude<InvItem, InvPlugin>>(
  kind: Exclude<InvKind, "plugins">,
  items: readonly T[],
  plugins: readonly InvPlugin[],
  rank: RankOf,
): OriginGroup<T>[] {
  const byPlugin = pluginsByName(plugins);
  const off = (name: string) => {
    const p = byPlugin.get(name);
    return Number(p != null && !rank(p).on);
  };
  const managed = (name: string) => Number(byPlugin.get(name)?.managed ?? false);
  return ORIGIN_ORDER[kind]
    .map((origin): OriginGroup<T> => {
      const its = sortItems(items.filter((i) => i.origin === origin), rank);
      const by = new Map<string, T[]>();
      if (origin === "plugin") for (const i of its) by.set(i.plugin ?? "?", [...(by.get(i.plugin ?? "?") ?? []), i]);
      const groups = [...by.entries()]
        .map(([plugin, list]) => ({ plugin, items: list }))
        .sort(
          (a, b) =>
            off(a.plugin) - off(b.plugin) ||
            managed(a.plugin) - managed(b.plugin) ||
            b.items.length - a.items.length ||
            a.plugin.localeCompare(b.plugin),
        );
      return { origin, items: its, plugins: groups };
    })
    .filter((g) => g.items.length > 0);
}

/** Plugins page: marketplace plugins first, then the Claude app's; in each, what is on first. */
export function pluginSections(plugins: readonly InvPlugin[], rank: RankOf): { managed: boolean; items: InvPlugin[] }[] {
  const by = (m: boolean) => sortItems(plugins.filter((p) => p.managed === m), rank);
  return [
    { managed: false, items: by(false) },
    { managed: true, items: by(true) },
  ].filter((s) => s.items.length > 0);
}

// ---- Tools --------------------------------------------------------------------------------

export type ToolCategory = "ro" | "rw" | "d";
export const TOOL_CATEGORIES: readonly ToolCategory[] = ["ro", "rw", "d"];

/** Read-only, read & write, or destructive — from the server's hints, else the tool's name. */
export function toolCategory(t: McpToolInfo): ToolCategory {
  if (t.destructive === true) return "d";
  return toolNature(t).nature === "read" ? "ro" : "rw";
}

// ---- A plugin's own page ----------------------------------------------------------------

/**
 * Everything one plugin brings, from its folder (`list_plugin_contents`, read whether the
 * plugin is on or off) — a server takes its live state when the session reports it.
 */
export function pluginItems(
  pluginId: string,
  contents: PluginContents | undefined,
  liveMcp: readonly InvMcp[],
): { skills: InvSkill[]; mcp: InvMcp[]; agents: InvAgent[] } {
  const plugin = pluginKeyOf(pluginId);
  const live = new Map(liveMcp.map((m) => [m.server, m]));
  return {
    skills: (contents?.skills ?? [])
      .map((s): InvSkill => ({ kind: "skills", key: `skills:${plugin}:${s.name}`, name: s.name, listed: `${plugin}:${s.name}`, origin: "plugin", plugin, description: s.description, path: s.path }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    mcp: (contents?.mcp_servers ?? [])
      .map((m) => {
        const disk = diskMcpItem({ ...m, scope: "plugin", source: pluginId });
        return live.get(disk.server) ?? disk;
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
    agents: (contents?.agents ?? [])
      .map((a): InvAgent => ({ kind: "agents", key: `agents:${plugin}:${a.name}`, name: a.name, listed: `${plugin}:${a.name}`, origin: "plugin", plugin, description: a.description, model: a.model, path: a.path }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/**
 * Drop a leading YAML frontmatter block (`---` … `---`) from a SKILL.md / agent .md before
 * rendering its body: left in, the closing `---` turns the fields above it into a setext
 * heading. The fields themselves are shown in the panel's own header.
 */
export function stripFrontmatter(text: string): string {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return text;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") return lines.slice(i + 1).join("\n").replace(/^\s+/, "");
  }
  return text;
}

// ---- Search -------------------------------------------------------------------------------

export function matches(it: InvItem, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  const hay =
    it.kind === "mcp"
      ? [it.name, it.endpoint, it.plugin]
      : it.kind === "plugins"
        ? [it.name, it.info.description, it.info.marketplace]
        : [it.name, it.listed, it.description, it.plugin];
  return hay.some((h) => (h ?? "").toLowerCase().includes(s));
}
