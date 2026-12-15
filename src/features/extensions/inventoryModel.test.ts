import { describe, expect, it } from "vitest";
import type { ExtensionsSnapshot, McpServerLive, PluginInfo } from "../../ipc/client";
import {
  buildInventory,
  frozenRank,
  groupByOrigin,
  liveMcpItem,
  pluginSections,
  pluginsByName,
  retainSeen,
  sortItems,
  toolCategory,
  type InvItem,
  type RankOf,
  type SortRank,
} from "./inventoryModel";

const live = (name: string, scope: string, status = "connected", extra: Partial<McpServerLive> = {}): McpServerLive => ({
  name,
  status,
  scope,
  transport: "http",
  command: null,
  url: "https://h.example/mcp",
  tool_count: 0,
  tools: [],
  ...extra,
});

const plugin = (id: string, scope: PluginInfo["scope"], extra: Partial<PluginInfo> = {}): PluginInfo => ({
  id,
  name: id.split("@")[0],
  marketplace: "m",
  version: null,
  description: null,
  enabled: true,
  scope,
  update_available: false,
  update_unproven: false,
  latest_version: null,
  skill_count: 0,
  agent_count: 0,
  command_count: 0,
  mcp_count: 0,
  ...extra,
});

const snap = (s: Partial<ExtensionsSnapshot>): ExtensionsSnapshot => ({
  mcp_servers: [],
  plugins: [],
  skills: [],
  agents: [],
  warnings: [],
  plugin_state_trusted: true,
  ...s,
});

describe("live servers → origins", () => {
  it("maps each scope, and names a plugin's server by its plugin", () => {
    expect(liveMcpItem(live("claude.ai Gmail", "claudeai"))).toMatchObject({ origin: "account", name: "Gmail", plugin: null });
    expect(liveMcpItem(live("plugin:small-business:shopify", "dynamic"))).toMatchObject({ origin: "plugin", plugin: "small-business", name: "shopify" });
    expect(liveMcpItem(live("playwright", "user", "connected", { url: null, command: "npx" }))).toMatchObject({ origin: "mac", transport: "local", endpoint: "npx" });
    // Declared http, not configured yet: a network server with no address, never "Local".
    expect(liveMcpItem(live("plugin:legal:gmail", "dynamic", "failed", { url: "" }))).toMatchObject({ transport: "network", endpoint: "" });
    expect(liveMcpItem(live("db", "local"))).toMatchObject({ origin: "project", endpoint: "h.example" });
    expect(liveMcpItem(live("flightdeck", "dynamic"))).toMatchObject({ origin: "builtin" });
  });
});

describe("buildInventory", () => {
  const s = snap({
    mcp_servers: [{ name: "railway", scope: "plugin", transport: "http", command: null, url: "https://r.example", source: "railway@official", enabled: true }],
    skills: [
      { name: "land", description: null, scope: "project", source: null, path: "/r/.claude/skills/land/SKILL.md", enabled: true },
      { name: "pdf", description: null, scope: "account", source: null, path: "/h/pdf/SKILL.md", enabled: true },
      { name: "invoice-chase", description: null, scope: "plugin", source: "small-business@synced", path: "/p/SKILL.md", enabled: true },
    ],
    agents: [{ name: "scan", description: null, model: null, effort: null, scope: "plugin", source: "claude-security@synced", path: "/a.md" }],
    plugins: [plugin("small-business@synced", "account"), plugin("railway@official", "user"), plugin("x@m", "project")],
  });

  it("lists a plugin skill and sub-agent under the name the CLI uses", () => {
    const inv = buildInventory({ snapshot: s, live: null, loadedAgents: null, lens: "conversation" });
    expect(inv.skills.map((k) => k.listed)).toEqual(["land", "pdf", "small-business:invoice-chase"]);
    expect(inv.agents.map((a) => a.listed)).toEqual(["claude-security:scan"]);
    // Without a session, a plugin server is keyed like the live one.
    expect(inv.mcp[0]).toMatchObject({ server: "plugin:railway:railway", status: "idle", plugin: "railway" });
  });

  it("takes the built-in sub-agents from the session, never twice", () => {
    const inv = buildInventory({
      snapshot: s,
      live: null,
      loadedAgents: [{ name: "Explore", description: "d" }, { name: "claude-security:scan", description: null }],
      lens: "conversation",
    });
    expect(inv.agents.map((a) => `${a.origin}:${a.listed}`)).toEqual(["plugin:claude-security:scan", "builtin:Explore"]);
  });

  it("Settings leaves out what belongs to a repository", () => {
    const inv = buildInventory({ snapshot: s, live: null, loadedAgents: null, lens: "settings" });
    expect(inv.skills.map((k) => k.listed)).not.toContain("land");
    expect(inv.plugins.map((p) => p.info.id)).toEqual(["small-business@synced", "railway@official"]);
  });

  it("a running session is the truth for servers", () => {
    const inv = buildInventory({ snapshot: s, live: [live("claude.ai Gmail", "claudeai")], loadedAgents: null, lens: "conversation" });
    expect(inv.mcp.map((m) => m.server)).toEqual(["claude.ai Gmail"]);
  });
});

/** Ranks as the panel computes them, for a set of keys that are off. */
const ranked = (off: string[] = [], frozen = new Map<string, SortRank>()): RankOf => (it: InvItem) =>
  frozenRank(frozen, it, !off.includes(it.key), true);

describe("what is on comes first, and the order is decided once", () => {
  const items = [liveMcpItem(live("b", "user", "failed")), liveMcpItem(live("a", "user")), liveMcpItem(live("c", "user"))];

  it("on before off, then the connection, then the name", () => {
    expect(sortItems(items, ranked(["mcp:a"])).map((i) => i.name)).toEqual(["c", "b", "a"]);
  });

  it("switching an item, or its status moving, leaves every row where it is", () => {
    const frozen = new Map<string, SortRank>();
    const opened = sortItems(items, ranked(["mcp:a"], frozen)).map((i) => i.name);
    // Now "a" is on, "c" is off and "b" came up.
    const later = items.map((i) => (i.name === "b" ? { ...i, status: "connected" } : i));
    expect(sortItems(later, ranked(["mcp:c"], frozen)).map((i) => i.name)).toEqual(opened);
    // A new opening sorts afresh.
    expect(sortItems(later, ranked(["mcp:c"])).map((i) => i.name)).toEqual(["a", "b", "c"]);
  });

  it("does not remember a state that isn't known yet", () => {
    const frozen = new Map<string, SortRank>();
    frozenRank(frozen, items[0], true, false);
    expect(frozen.size).toBe(0);
    expect(frozenRank(frozen, items[0], false, true).on).toBe(false);
    expect(frozenRank(frozen, items[0], true, true).on).toBe(false);
  });

  it("keeps the rows of a plugin switched off on screen, not those of a plugin removed", () => {
    const of = (plugins: PluginInfo[], skills: string[], servers: McpServerLive[]) =>
      buildInventory({
        snapshot: snap({ plugins, skills: skills.map((id) => ({ name: "s", description: null, scope: "plugin", source: id, path: "/s", enabled: true })) }),
        live: servers,
        loadedAgents: null,
        lens: "conversation",
      });
    const before = of([plugin("p@m", "user"), plugin("gone@m", "user")], ["p@m", "gone@m"], [live("plugin:p:x", "dynamic")]);
    const after = of([plugin("p@m", "user", { enabled: false })], [], []);
    const kept = retainSeen(before, after, true);
    expect(kept.skills.map((s) => s.listed)).toEqual(["p:s"]);
    // The session no longer runs it: its last status is not repeated.
    expect(kept.mcp.map((m) => [m.server, m.status])).toEqual([["plugin:p:x", "idle"]]);
    // Disk list → session list: not the same set of names, nothing carried over.
    expect(retainSeen(before, after, false).mcp).toEqual([]);
  });
});

describe("grouping and order", () => {
  const plugins = (...ps: PluginInfo[]) => buildInventory({ snapshot: snap({ plugins: ps }), live: null, loadedAgents: null, lens: "conversation" }).plugins;

  it("follows the section's origin order, MCP by status, plugins of the Claude app last", () => {
    const items = [
      liveMcpItem(live("plugin:legal:gmail", "dynamic", "failed")),
      liveMcpItem(live("claude.ai Slides", "claudeai", "needs-auth")),
      liveMcpItem(live("claude.ai Gmail", "claudeai")),
      liveMcpItem(live("plugin:railway:railway", "dynamic", "needs-auth")),
      liveMcpItem(live("playwright", "user")),
    ];
    const installed = plugins(plugin("legal@synced", "account"), plugin("railway@m", "user"));
    const groups = groupByOrigin("mcp", items, installed, ranked());
    expect(groups.map((g) => g.origin)).toEqual(["mac", "account", "plugin"]);
    expect(groups[1].items.map((i) => i.name)).toEqual(["Gmail", "Slides"]);
    expect(groups[2].plugins.map((p) => p.plugin)).toEqual(["railway", "legal"]);
    // A plugin that is off goes below the others, the Claude app's included.
    const off = groupByOrigin("mcp", items, installed, ranked(["plugins:railway@m"]));
    expect(off[2].plugins.map((p) => p.plugin)).toEqual(["legal", "railway"]);
  });

  it("two marketplaces shipping the same plugin: the one that is on answers for its items", () => {
    const both = plugins(plugin("design@a", "user", { enabled: false }), plugin("design@synced", "account"));
    expect(pluginsByName(both).get("design")?.info.id).toBe("design@synced");
    expect(pluginsByName([...both].reverse()).get("design")?.info.id).toBe("design@synced");
  });

  it("puts marketplace plugins before the Claude app's, what is on first in each", () => {
    const inv = buildInventory({
      snapshot: snap({ plugins: [plugin("b@synced", "account"), plugin("z@m", "user"), plugin("a@m", "user")] }),
      live: null,
      loadedAgents: null,
      lens: "conversation",
    });
    expect(pluginSections(inv.plugins, ranked(["plugins:a@m"])).map((s) => [s.managed, s.items.map((p) => p.name)])).toEqual([
      [false, ["z", "a"]],
      [true, ["b"]],
    ]);
  });
});

describe("tool categories", () => {
  it("destructive wins, then the read-only hint, then the name", () => {
    expect(toolCategory({ name: "delete_file", description: null, read_only: null, destructive: true })).toBe("d");
    expect(toolCategory({ name: "anything", description: null, read_only: true, destructive: null })).toBe("ro");
    expect(toolCategory({ name: "get_invoice", description: null, read_only: null, destructive: null })).toBe("ro");
    expect(toolCategory({ name: "send_message", description: null, read_only: null, destructive: null })).toBe("rw");
  });
});
