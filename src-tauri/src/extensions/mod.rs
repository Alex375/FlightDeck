//! Claude Code extension config — the ONE place in the core that reads Claude's
//! on-disk configuration (MCP servers, plugins, skills, sub-agents) across scopes.
//!
//! Same encapsulation contract as [`crate::store::db`] (SQL) and [`crate::git`]
//! (the `git` CLI): everything outside this module deals only in the domain types
//! below ([`ExtensionsSnapshot`] and friends). Nothing else parses `~/.claude*`
//! files. Swapping where/how the config is read means rewriting this file alone.
//!
//! ## What it reads, and where
//! This is the *configured* picture — it works without any live `claude` process
//! (the lazy-spawn model means a conversation often has none). The *live* picture
//! (real connection status per session) comes from `system/init` and is merged in
//! by the UI. The two are complementary; see the protocol parser.
//!
//! | Scope    | MCP servers                                   | Plugins / skills / agents |
//! |----------|-----------------------------------------------|---------------------------|
//! | User     | `~/.claude.json` → `mcpServers`               | `~/.claude/{skills,agents}/`, plugins enabled in `~/.claude/settings.json` |
//! | Project  | `<repo>/.mcp.json`, `~/.claude.json` → `projects[repo].mcpServers` | `<repo>/.claude/{skills,agents}/` |
//! | Plugin   | each enabled plugin's `.mcp.json`             | each enabled plugin's `skills/` + `agents/` |
//!
//! Plugin install metadata lives in `~/.claude/plugins/installed_plugins.json`
//! (registry, with per-install scope) and the per-plugin cache dir it points to.
//!
//! ## Secrets
//! MCP `env`, `args` and `headers` can carry tokens, so they are NEVER read into
//! the domain types — only `command`, `transport` and a query-stripped `url` are
//! surfaced. The redaction happens here, at the boundary, so no secret can reach
//! the IPC layer or the UI.

pub mod agent_edit;
pub mod permissions;
pub mod routing;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;

/// Where a configuration entry originates. Drives the "by scope" grouping in the
/// UI. Serialized snake_case so the TS union is `"user" | "project" | …`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum ExtScope {
    /// Configured globally for the user (`~/.claude*`).
    User,
    /// Shared by the repository (committed `.mcp.json` / `.claude/`), or the
    /// project section of `~/.claude.json`.
    Project,
    /// Bound to this project but kept local (not shared) — `settings.local.json`
    /// or a `local`-scoped plugin install.
    Local,
    /// Provided by an installed plugin.
    Plugin,
    /// Added in the Claude app / on claude.ai and synced by the CLI into
    /// `~/.claude/plugins/synced/` or `~/.claude/skills/synced/`. Managed there: the
    /// CLI loads it, Flight Deck cannot uninstall it.
    Account,
}

/// One MCP server visible to a repository, with its resolved enabled state. The
/// live connection status (connected / needs-auth / …) is NOT here — it comes
/// from the running session's `system/init` and is merged by the UI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct McpServerInfo {
    pub name: String,
    pub scope: ExtScope,
    /// `"stdio"` | `"http"` | `"sse"` when declared (stdio is the implicit default).
    pub transport: Option<String>,
    /// Launch command for a stdio server (e.g. `npx`, `railway`). Args omitted
    /// (may carry secrets).
    pub command: Option<String>,
    /// Endpoint for an http/sse server, with any query string stripped.
    pub url: Option<String>,
    /// Plugin id (`<plugin>@<marketplace>`) when `scope == Plugin`.
    pub source: Option<String>,
    /// Resolved on-disk enabled state for this repo (project toggles applied).
    pub enabled: bool,
}

/// One installed plugin relevant to a repository (user-global, or project/local
/// scoped to this repo).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct PluginInfo {
    /// `<plugin>@<marketplace>` — the key used in `enabledPlugins`.
    pub id: String,
    pub name: String,
    pub marketplace: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub enabled: bool,
    pub scope: ExtScope,
    /// A PROVEN update: the marketplace's version is known and differs from the
    /// installed one (see [`compute_update`]). Only as fresh as the last `claude
    /// plugin marketplace update`; the UI's "Check" button runs that refresh then
    /// re-reads. When this is true, [`Self::latest_version`] is always populated.
    pub update_available: bool,
    /// The upstream commit moved but no version is resolvable on either side, so we
    /// can NEITHER prove nor rule out an update — the honest third state.
    ///
    /// This is the dominant shape of the official marketplace (278 entries: 225 carry
    /// a `source.sha`, only 14 any version), and it is why neither boolean answer
    /// works alone: claiming an update produces a badge `claude plugin update` refuses
    /// to clear ("already at the latest version"), while claiming currency hides real
    /// releases. The UI must say "unknown", not pick a side.
    pub update_unproven: bool,
    /// The marketplace's human version when it is KNOWN and DIFFERS from the installed
    /// one (for a "vX → vY" badge). Always `Some` when `update_available` is true.
    pub latest_version: Option<String>,
    /// What the plugin provides (scanned from its cache dir), regardless of
    /// enabled state — so the UI can show "5 skills" even when toggled off.
    pub skill_count: u32,
    pub agent_count: u32,
    pub command_count: u32,
    pub mcp_count: u32,
    /// Who made it (`author.name` in its plugin.json) — the panel wears the Claude mark on
    /// Anthropic's own plugins.
    #[serde(default)]
    pub author: Option<String>,
    /// Absolute path of the icon its plugin.json declares (`"icon": "./assets/icon.png"`),
    /// confined to the plugin's folder and limited to image files. `None` when it has none.
    #[serde(default)]
    pub icon_path: Option<String>,
}

/// One marketplace registered with Claude Code (`~/.claude/plugins/known_marketplaces.json`),
/// with its resolved auto-update state. Auto-update is a PER-MARKETPLACE flag (the only
/// granularity the CLI exposes — there is no per-plugin auto-update). The count of
/// plugins with an update available is derived on the UI side by grouping [`PluginInfo`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct MarketplaceInfo {
    /// Registry key (`tosse-plugins`, `claude-plugins-official`, …) — matches the
    /// `<marketplace>` half of a plugin id.
    pub name: String,
    /// Short human source (a `owner/repo`, a URL, or the source kind) for display.
    pub source: String,
    /// Resolved auto-update: `settings.json` `extraKnownMarketplaces[name].autoUpdate`
    /// (what we write, and what the CLI reads) takes precedence over the mirrored
    /// `known_marketplaces.json` flag. Absent in both = off.
    pub auto_update: bool,
}

/// One skill available to a repository (file-based or plugin-provided).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct SkillInfo {
    pub name: String,
    pub description: Option<String>,
    pub scope: ExtScope,
    /// Plugin id when plugin-provided; `None` for a user/project file skill.
    pub source: Option<String>,
    /// Absolute path to the skill's `SKILL.md` — the UI reads it to render a clean
    /// markdown view of the skill.
    pub path: String,
    /// Per-skill toggle state. Claude has no per-skill toggle (always `true` there);
    /// Codex resolves it from its `[[skills.config]]` entries (Extensions v2).
    pub enabled: bool,
}

/// One sub-agent available to a repository (file-based or plugin-provided).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AgentInfo {
    pub name: String,
    pub description: Option<String>,
    pub model: Option<String>,
    /// The reasoning-effort level pinned in the definition's frontmatter, when it has one.
    /// Ignored by the CLI on models that declare no effort ladder (Haiku 4.5 and below),
    /// which is why the settings UI hides the control rather than offering a dead one.
    pub effort: Option<String>,
    pub scope: ExtScope,
    pub source: Option<String>,
    /// Absolute path to the agent's `.md` definition — the UI reads it to render a
    /// clean markdown view of the sub-agent.
    pub path: String,
}

/// The full configured picture for one repository, across all scopes.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct ExtensionsSnapshot {
    pub mcp_servers: Vec<McpServerInfo>,
    pub plugins: Vec<PluginInfo>,
    pub skills: Vec<SkillInfo>,
    pub agents: Vec<AgentInfo>,
    /// Config files that exist but could NOT be read/parsed (corrupt JSON, IO error).
    /// The scan still degrades to a usable snapshot, but these are surfaced so a
    /// broken config is never indiscernible from "nothing configured" — without them
    /// a corrupt `~/.claude.json` reads as an empty inventory, and a corrupt
    /// `settings.json` would (wrongly) show every plugin as enabled. Empty = clean.
    pub warnings: Vec<String>,
    /// Whether each plugin's `enabled` above is a READ value rather than a guess.
    ///
    /// False when `~/.claude/settings.json` — the ONE file that holds
    /// `enabledPlugins` — could not be read: every plugin then falls back to the
    /// `.unwrap_or(true)` below and reads as ON whatever the user actually set.
    /// `warnings` alone cannot answer this (it also collects failures from files
    /// that say nothing about plugins), and a caller about to act on `enabled`
    /// needs "we read it" told apart from "we assumed it" — otherwise a corrupt
    /// config silently reports every plugin as already switched on.
    pub plugin_state_trusted: bool,
}

/// Everything ONE plugin provides — for the per-plugin explorer (click a plugin →
/// browse its skills / sub-agents / MCP servers, like Claude.ai's Customize panel).
///
/// Scanned straight from the plugin's install dir REGARDLESS of its enabled state:
/// a disabled plugin must still be browsable. This is why it is a separate read
/// from [`list_extensions`], which only folds an *enabled* plugin's contributions
/// into the active snapshot.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct PluginContents {
    pub skills: Vec<SkillInfo>,
    pub agents: Vec<AgentInfo>,
    pub mcp_servers: Vec<McpServerInfo>,
}

// ---- on-disk wire shapes (private; only what we read) ---------------------

/// Subset of `~/.claude.json` we care about. The file is large (megabytes of
/// caches/telemetry) but serde only keeps these keys.
#[derive(Debug, Default, Deserialize)]
struct ClaudeJson {
    #[serde(default, rename = "mcpServers")]
    mcp_servers: BTreeMap<String, McpRaw>,
    #[serde(default)]
    projects: BTreeMap<String, ProjectEntry>,
}

/// One `projects[<abs-path>]` entry — only the MCP-toggle fields.
#[derive(Debug, Default, Deserialize)]
struct ProjectEntry {
    #[serde(default, rename = "mcpServers")]
    mcp_servers: BTreeMap<String, McpRaw>,
    /// Named (user/plugin) servers disabled for this project.
    #[serde(default, rename = "disabledMcpServers")]
    disabled_mcp: Vec<String>,
    /// `.mcp.json` servers explicitly approved for this project.
    #[serde(default, rename = "enabledMcpjsonServers")]
    enabled_mcpjson: Vec<String>,
    /// `.mcp.json` servers explicitly rejected for this project.
    #[serde(default, rename = "disabledMcpjsonServers")]
    disabled_mcpjson: Vec<String>,
}

/// One MCP server definition. `args`/`env`/`headers` are deliberately absent so
/// secrets can never be deserialized in the first place.
#[derive(Debug, Default, Deserialize)]
struct McpRaw {
    #[serde(default, rename = "type")]
    transport: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

/// A `{ "mcpServers": { … } }` file (`<repo>/.mcp.json`, a plugin's `.mcp.json`).
#[derive(Debug, Default, Deserialize)]
struct McpJsonFile {
    #[serde(default, rename = "mcpServers")]
    mcp_servers: BTreeMap<String, McpRaw>,
}

/// A `settings.json` (user `~/.claude/settings.json`, project `.claude/settings.json`,
/// or local `.claude/settings.local.json`): the plugin enable map AND `mcpServers`
/// — the schema allows declaring MCP servers directly in settings, a file-based
/// location distinct from `~/.claude.json` / `.mcp.json` that must be scanned too.
#[derive(Debug, Default, Deserialize)]
struct SettingsJson {
    #[serde(default, rename = "enabledPlugins")]
    enabled_plugins: BTreeMap<String, bool>,
    #[serde(default, rename = "mcpServers")]
    mcp_servers: BTreeMap<String, McpRaw>,
    /// User-declared marketplaces. The authoritative source of the per-marketplace
    /// `autoUpdate` flag (mirrored into `known_marketplaces.json` by the CLI).
    #[serde(default, rename = "extraKnownMarketplaces")]
    extra_known_marketplaces: BTreeMap<String, ExtraMarketplace>,
    // No `env` here on purpose: the sub-agent baseline reads it from a raw `Value` (see
    // `baseline_from_settings`), so a drifted field elsewhere in this struct can never make
    // the baseline read as "not set".
}

/// One `extraKnownMarketplaces[name]` entry — only the fields we read.
#[derive(Debug, Default, Deserialize)]
struct ExtraMarketplace {
    #[serde(default, rename = "autoUpdate")]
    auto_update: Option<bool>,
}

/// `~/.claude/plugins/known_marketplaces.json` — the CLI's registry of every known
/// marketplace (flat map keyed by name). We read the source (for display), the
/// install location (to locate its `marketplace.json`), and the mirrored autoUpdate.
#[derive(Debug, Default, Clone, Deserialize)]
struct KnownMarketplace {
    #[serde(default)]
    source: Option<serde_json::Value>,
    #[serde(default, rename = "installLocation")]
    install_location: Option<String>,
    #[serde(default, rename = "autoUpdate")]
    auto_update: Option<bool>,
}

/// A `<marketplace>/.claude-plugin/marketplace.json` — the upstream catalogue that
/// pins each plugin's latest version/commit. Only the `plugins` array is read; each
/// entry is kept as a raw value ([`extract_pin`] plucks the pin out) because the
/// `source` field is polymorphic (an object for git/url sources, a bare string for a
/// relative path source).
#[derive(Debug, Default, Deserialize)]
struct MarketplaceManifest {
    #[serde(default)]
    plugins: Vec<serde_json::Value>,
}

/// A plugin's pin in a marketplace catalogue: the git commit `sha` (git-pinned
/// sources) and/or a human `version` (path/version sources). Either can be absent —
/// `tosse-workflow`'s bare-`url` source, for instance, carries neither, so its update
/// status is simply "unknown" (never a false positive).
#[derive(Debug, Default, Clone, PartialEq)]
struct MarketplacePin {
    sha: Option<String>,
    version: Option<String>,
}

/// `~/.claude/plugins/installed_plugins.json` (version 2).
#[derive(Debug, Default, Deserialize)]
struct InstalledPlugins {
    #[serde(default)]
    plugins: BTreeMap<String, Vec<PluginInstall>>,
}

/// One installation record of a plugin (a plugin can be installed at several
/// scopes — user, or project/local pinned to a `projectPath`).
#[derive(Debug, Default, Deserialize)]
struct PluginInstall {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default, rename = "projectPath")]
    project_path: Option<String>,
    #[serde(default, rename = "installPath")]
    install_path: Option<String>,
    #[serde(default)]
    version: Option<String>,
    /// The full git commit the plugin was installed at (git-sourced plugins). The
    /// reliable pin for update detection — compared against the marketplace's
    /// `source.sha`. Absent for path-sourced plugins (compared by `version` instead).
    #[serde(default, rename = "gitCommitSha")]
    git_commit_sha: Option<String>,
}

/// `<plugin>/.claude-plugin/plugin.json` — only name/description/version.
#[derive(Debug, Default, Deserialize)]
struct PluginManifest {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    version: Option<String>,
    /// Where the plugin keeps its skills, relative to the install dir. The CLI
    /// accepts a single path OR a list, and `"."` (the plugin root) is explicitly
    /// supported. Absent → the `skills/` default.
    ///
    /// ⚠️ Kept as a raw [`Value`], NOT a typed enum. `commands` also has a legal
    /// OBJECT form (`{"deploy": {"source": "./commands/deploy.md"}}` — accepted by
    /// `claude plugin validate` and loaded by the CLI), and serde has no per-field
    /// error recovery: a strictly-typed field that fails to deserialize takes the
    /// WHOLE struct down with it, and `read_json(…).ok()` then swallows the error, so
    /// the plugin silently loses its name, description AND version. Typing these
    /// loosely and normalizing in [`manifest_paths`] keeps an unrecognised shape
    /// local to the field it came from.
    #[serde(default)]
    skills: Option<Value>,
    #[serde(default)]
    agents: Option<Value>,
    /// `"Anthropic"` or `{ "name": "Anthropic", … }` — loose for the same reason as above.
    #[serde(default)]
    author: Option<Value>,
    /// A path to the plugin's icon, relative to its folder.
    #[serde(default)]
    icon: Option<Value>,
    #[serde(default)]
    commands: Option<Value>,
}

/// Normalize a manifest contribution declaration into relative paths, mirroring the
/// shapes the CLI accepts: a single string, an array of strings, or an object whose
/// values carry a `source` (the map form of `commands`). Anything else yields an
/// empty list — meaning "no usable declaration", which callers treat exactly like an
/// absent field rather than as an error.
fn manifest_paths(declared: Option<&Value>) -> Vec<String> {
    match declared {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        Some(Value::Object(map)) => map
            .values()
            .filter_map(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Object(o) => o.get("source").and_then(Value::as_str).map(str::to_string),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Resolve a plugin's contribution directories: the manifest's declared paths when
/// present, else the conventional `<default>` subdirectory.
///
/// Hardcoding `<install>/skills` under-reported every plugin that declares its own
/// layout — the CLI loads those skills fine while the Extensions manager showed 0.
/// Paths are resolved relative to the install dir, and `"."` (the documented
/// single-skill-at-root layout) resolves to the dir itself.
///
/// **`additive` mirrors the CLI's own asymmetry.** For `agents`/`commands` a manifest
/// declaration REPLACES the conventional folder (the CLI only auto-loads `agents/` /
/// `commands/` when the manifest is silent, and warns `folder-shadowed-by-manifest`).
/// For `skills` it does NOT: `skills/` is loaded whenever it exists and declared paths
/// are ADDITIONAL. Replacing there would hide a conventional `skills/` tree behind an
/// extra declared path — the same under-report, mirrored.
///
/// ⚠️ **Declared paths are attacker-controlled** (a third-party plugin's manifest), so
/// they are confined to the install dir: an absolute path would make `Path::join`
/// discard the base entirely, and `..` would climb out — either would point the
/// scanner at arbitrary files (`~/.claude/.credentials.json` is one `../../../..`
/// away) and publish their contents into the Extensions UI. Escaping entries are
/// dropped, not clamped.
fn contribution_dirs(
    dir: &Path,
    declared: Option<&Value>,
    default: &str,
    additive: bool,
) -> Vec<PathBuf> {
    let declared_paths = manifest_paths(declared);
    if declared_paths.is_empty() {
        return vec![dir.join(default)];
    }
    let mut out: Vec<PathBuf> = Vec::new();
    // Skills keep the conventional folder alongside whatever the manifest adds.
    if additive {
        out.push(dir.join(default));
    }
    for p in declared_paths {
        if let Some(resolved) = confine_to(dir, &p) {
            if !out.contains(&resolved) {
                out.push(resolved);
            }
        }
    }
    out
}

/// Resolve `rel` under `base`, returning `None` when it would escape. Rejects absolute
/// paths, any `..` component, and anything that does not end up under `base`. `"."`
/// (and `"./"`) legitimately resolve to `base` itself.
fn confine_to(base: &Path, rel: &str) -> Option<PathBuf> {
    let trimmed = rel.trim().trim_start_matches("./").trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "." {
        return Some(base.to_path_buf());
    }
    let candidate = Path::new(trimmed);
    if candidate.is_absolute() {
        return None;
    }
    if candidate
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    let joined = base.join(candidate);
    joined.starts_with(base).then_some(joined)
}

// ---- public entry point ----------------------------------------------------

/// Read the configured extensions visible to the repository (or worktree) at
/// `repo_path`, across user / project / plugin scopes.
///
/// Best-effort and infallible: a missing or malformed file yields empties rather
/// than an error — an explorer must degrade gracefully, never fail to open. File
/// IO is synchronous; the IPC command runs it off the async runtime.
pub fn list_extensions(repo_path: &str) -> ExtensionsSnapshot {
    let home = match home_dir() {
        Some(h) => h,
        None => return ExtensionsSnapshot::default(),
    };
    let repo = Path::new(repo_path);

    let mut snap = ExtensionsSnapshot::default();

    // Main config files go through read_or_warn: a present-but-corrupt one records a
    // warning (surfaced in the UI) instead of silently reading as "empty" — a corrupt
    // ~/.claude.json must not look like "no MCP", and a corrupt settings.json must not
    // make every plugin look enabled (the `.unwrap_or(true)` below).
    let claude_json: ClaudeJson = read_or_warn(&home.join(".claude.json"), &mut snap.warnings);
    let before_settings = snap.warnings.len();
    let settings: SettingsJson =
        read_or_warn(&home.join(".claude/settings.json"), &mut snap.warnings);
    // Recorded from THIS read alone, not from `warnings` as a whole: it is the only file
    // that carries `enabledPlugins`, so it is the only one whose failure turns the
    // `enabled` flags below into assumptions (see `plugin_state_trusted`). A missing file
    // is not a failure — no settings.json means no overrides, which is genuinely "on".
    snap.plugin_state_trusted = snap.warnings.len() == before_settings;
    let project = claude_json.projects.get(repo_path);

    // --- MCP: user scope (named servers; disabled per-project via disabledMcpServers)
    for (name, raw) in &claude_json.mcp_servers {
        let disabled = project.is_some_and(|p| p.disabled_mcp.iter().any(|n| n == name));
        snap.mcp_servers
            .push(mcp_info(name, raw, ExtScope::User, None, !disabled));
    }
    // --- MCP declared in settings.json files (schema-allowed, file-based). User-global
    // from ~/.claude/settings.json; project (committed) + local from the repo. Same
    // per-project disable rule for the user ones as the ~/.claude.json named servers.
    for (name, raw) in &settings.mcp_servers {
        let disabled = project.is_some_and(|p| p.disabled_mcp.iter().any(|n| n == name));
        snap.mcp_servers
            .push(mcp_info(name, raw, ExtScope::User, None, !disabled));
    }
    let project_settings: SettingsJson =
        read_or_warn(&repo.join(".claude/settings.json"), &mut snap.warnings);
    for (name, raw) in &project_settings.mcp_servers {
        snap.mcp_servers
            .push(mcp_info(name, raw, ExtScope::Project, None, true));
    }
    let local_settings: SettingsJson =
        read_or_warn(&repo.join(".claude/settings.local.json"), &mut snap.warnings);
    for (name, raw) in &local_settings.mcp_servers {
        snap.mcp_servers
            .push(mcp_info(name, raw, ExtScope::Local, None, true));
    }

    // --- MCP: PROJECT scope = the COMMITTED <repo>/.mcp.json (shared with the team).
    // A `.mcp.json` server is active when explicitly approved (`enabledMcpjsonServers`)
    // or simply not rejected (`disabledMcpjsonServers`).
    let project_mcp: McpJsonFile = read_or_warn(&repo.join(".mcp.json"), &mut snap.warnings);
    for (name, raw) in &project_mcp.mcp_servers {
        let enabled = project.map_or(true, |p| {
            p.enabled_mcpjson.iter().any(|n| n == name)
                || !p.disabled_mcpjson.iter().any(|n| n == name)
        });
        snap.mcp_servers
            .push(mcp_info(name, raw, ExtScope::Project, None, enabled));
    }

    // --- MCP: LOCAL scope = ~/.claude.json `projects[<repo>].mcpServers` — PRIVATE to
    // you for THIS repo (the `claude mcp add` default scope). Distinct from project
    // (committed/shared) and coexists with a `.mcp.json` — it is NOT a fallback.
    if let Some(p) = project {
        for (name, raw) in &p.mcp_servers {
            snap.mcp_servers
                .push(mcp_info(name, raw, ExtScope::Local, None, true));
        }
    }

    // --- Plugins (+ their skills/agents/mcp). Only installs relevant to this repo.
    let installed: InstalledPlugins =
        read_or_warn(&home.join(".claude/plugins/installed_plugins.json"), &mut snap.warnings);
    // Marketplace registry — locates each marketplace's catalogue for update detection.
    // Best-effort: an absent/broken registry just means "no update info" (never a warning
    // — a missing registry is normal, and update status degrading to unknown is safe).
    let known: BTreeMap<String, KnownMarketplace> =
        read_json(&home.join(".claude/plugins/known_marketplaces.json")).unwrap_or_default();
    // Each marketplace.json is read at most once per scan (many plugins share one).
    let mut pin_cache: BTreeMap<String, BTreeMap<String, MarketplacePin>> = BTreeMap::new();
    for (id, installs) in &installed.plugins {
        let Some(install) = relevant_install(installs, repo_path) else {
            continue;
        };
        let scope = install_scope(install);
        let enabled = settings.enabled_plugins.get(id).copied().unwrap_or(true);
        let marketplace = id.split_once('@').map(|(_, m)| m).unwrap_or("").to_string();
        // The plugin's key in its marketplace catalogue = the id half before '@'.
        let plugin_key = id.split_once('@').map(|(n, _)| n).unwrap_or(id);
        let dir = install.install_path.as_deref().map(PathBuf::from);

        let manifest: PluginManifest = dir
            .as_ref()
            .and_then(|d| read_json(&d.join(".claude-plugin/plugin.json")))
            .unwrap_or_default();

        // Update detection: installed pin (gitCommitSha / version) vs this plugin's pin
        // in the marketplace catalogue (read lazily, once per marketplace).
        let pins = pin_cache
            .entry(marketplace.clone())
            .or_insert_with(|| read_marketplace_pins(&home, &marketplace, known.get(&marketplace)));
        let installed_ver = manifest.version.as_deref().or(install.version.as_deref());
        let update = compute_update(
            install.git_commit_sha.as_deref(),
            installed_ver,
            pins.get(plugin_key),
        );

        // Scan what the plugin provides (counts always; entries only when enabled).
        // The manifest may redirect any of the three, so honour it before falling back
        // to the conventional subdirectory.
        let skills = dir
            .as_ref()
            .map(|d| {
                contribution_dirs(d, manifest.skills.as_ref(), "skills", true)
                    .iter()
                    .flat_map(|p| scan_skills(p, ExtScope::Plugin, Some(id)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let agents = dir
            .as_ref()
            .map(|d| {
                contribution_dirs(d, manifest.agents.as_ref(), "agents", false)
                    .iter()
                    .flat_map(|p| scan_agents(p, ExtScope::Plugin, Some(id)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let command_count = dir
            .as_ref()
            .map(|d| {
                contribution_dirs(d, manifest.commands.as_ref(), "commands", false)
                    .iter()
                    .map(|p| count_markdown(p))
                    .sum()
            })
            .unwrap_or(0);
        let plugin_mcp: McpJsonFile = dir
            .as_ref()
            .and_then(|d| read_json(&d.join(".mcp.json")))
            .unwrap_or_default();

        // Read before the literal below moves the manifest's fields out.
        let author = manifest_author(&manifest);
        let icon_path = dir.as_ref().and_then(|d| manifest_icon(d, &manifest));
        snap.plugins.push(PluginInfo {
            id: id.clone(),
            name: manifest
                .name
                .unwrap_or_else(|| id.split_once('@').map(|(n, _)| n).unwrap_or(id).to_string()),
            marketplace,
            version: manifest.version.or_else(|| install.version.clone()),
            description: manifest.description,
            enabled,
            scope,
            update_available: update.available,
            update_unproven: update.unproven,
            latest_version: update.latest,
            skill_count: skills.len() as u32,
            agent_count: agents.len() as u32,
            command_count,
            mcp_count: plugin_mcp.mcp_servers.len() as u32,
            author,
            icon_path,
        });

        // An enabled plugin contributes its skills/agents/mcp to what Claude sees.
        if enabled {
            snap.skills.extend(skills);
            snap.agents.extend(agents);
            for (name, raw) in &plugin_mcp.mcp_servers {
                snap.mcp_servers
                    .push(mcp_info(name, raw, ExtScope::Plugin, Some(id), true));
            }
        }
    }

    // --- Plugins synced from the Claude app / claude.ai. They are NOT in
    // installed_plugins.json, yet the CLI loads every one of them (verified on 2.1.346:
    // `reload_plugins` lists them as `<name>@synced`), so leaving them out hid their
    // skills, sub-agents and MCP servers. Managed in the Claude app → always on here.
    for sp in synced_plugins(&home.join(".claude/plugins/synced")) {
        let id = sp.id();
        let contents = plugin_dir_contents(&sp.dir, &sp.manifest, &id);
        let command_count = contribution_dirs(&sp.dir, sp.manifest.commands.as_ref(), "commands", false)
            .iter()
            .map(|p| count_markdown(p))
            .sum();
        snap.plugins.push(PluginInfo {
            id: id.clone(),
            name: sp.name(),
            marketplace: sp.marketplace.clone(),
            version: sp.manifest.version.clone(),
            description: sp.manifest.description.clone().or(sp.description.clone()),
            enabled: true,
            scope: ExtScope::Account,
            update_available: false,
            update_unproven: false,
            latest_version: None,
            skill_count: contents.skills.len() as u32,
            agent_count: contents.agents.len() as u32,
            command_count,
            mcp_count: contents.mcp_servers.len() as u32,
            author: manifest_author(&sp.manifest),
            icon_path: manifest_icon(&sp.dir, &sp.manifest),
        });
        snap.skills.extend(contents.skills);
        snap.agents.extend(contents.agents);
        snap.mcp_servers.extend(contents.mcp_servers);
    }

    // --- File-based skills/agents: user scope then project scope.
    snap.skills
        .extend(scan_skills(&home.join(".claude/skills"), ExtScope::User, None));
    // Skills the user added on claude.ai, synced next to their own (`skills/synced/`).
    snap.skills
        .extend(synced_skills(&home.join(".claude/skills/synced")));
    snap.agents
        .extend(scan_agents(&home.join(".claude/agents"), ExtScope::User, None));
    snap.skills
        .extend(scan_skills(&repo.join(".claude/skills"), ExtScope::Project, None));
    snap.agents
        .extend(scan_agents(&repo.join(".claude/agents"), ExtScope::Project, None));

    snap
}

/// Scan everything a single installed plugin provides (skills / sub-agents / MCP),
/// independent of whether the plugin is enabled. `repo_path` selects the install
/// record relevant to the repo (a plugin can be installed at user/project/local
/// scopes). Best-effort and infallible — an unknown plugin or missing dir yields
/// empties so the explorer always opens.
pub fn list_plugin_contents(repo_path: &str, plugin_id: &str) -> PluginContents {
    let Some(home) = home_dir() else {
        return PluginContents::default();
    };
    if plugin_id.ends_with("@synced") {
        return synced_plugins(&home.join(".claude/plugins/synced"))
            .into_iter()
            .find(|sp| sp.id() == plugin_id)
            .map(|sp| plugin_dir_contents(&sp.dir, &sp.manifest, plugin_id))
            .unwrap_or_default();
    }
    let installed: InstalledPlugins =
        read_json(&home.join(".claude/plugins/installed_plugins.json")).unwrap_or_default();
    let Some(install) = installed
        .plugins
        .get(plugin_id)
        .and_then(|installs| relevant_install(installs, repo_path))
    else {
        return PluginContents::default();
    };
    let Some(dir) = install.install_path.as_deref().map(PathBuf::from) else {
        return PluginContents::default();
    };

    let plugin_mcp: McpJsonFile = read_json(&dir.join(".mcp.json")).unwrap_or_default();
    // Mirror the inventory scan: the manifest decides where skills/agents live.
    let manifest: PluginManifest =
        read_json(&dir.join(".claude-plugin/plugin.json")).unwrap_or_default();
    PluginContents {
        skills: contribution_dirs(&dir, manifest.skills.as_ref(), "skills", true)
            .iter()
            .flat_map(|p| scan_skills(p, ExtScope::Plugin, Some(plugin_id)))
            .collect(),
        agents: contribution_dirs(&dir, manifest.agents.as_ref(), "agents", false)
            .iter()
            .flat_map(|p| scan_agents(p, ExtScope::Plugin, Some(plugin_id)))
            .collect(),
        mcp_servers: plugin_mcp
            .mcp_servers
            .iter()
            .map(|(name, raw)| mcp_info(name, raw, ExtScope::Plugin, Some(plugin_id), true))
            .collect(),
    }
}

/// List every marketplace registered with Claude Code, with its resolved auto-update
/// state (see [`MarketplaceInfo`]). User-global (not repo-scoped): reads
/// `~/.claude/plugins/known_marketplaces.json` for the registry and
/// `~/.claude/settings.json` for the authoritative `autoUpdate` (settings wins over
/// the mirrored registry flag). Best-effort and infallible — absent files yield an
/// empty list, so the UI degrades to "no marketplaces" rather than failing to open.
pub fn list_marketplaces() -> Vec<MarketplaceInfo> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    let known: BTreeMap<String, KnownMarketplace> =
        read_json(&home.join(".claude/plugins/known_marketplaces.json")).unwrap_or_default();
    let settings: SettingsJson =
        read_json(&home.join(".claude/settings.json")).unwrap_or_default();
    let mut out: Vec<MarketplaceInfo> = known
        .iter()
        .map(|(name, k)| MarketplaceInfo {
            name: name.clone(),
            source: display_source(k.source.as_ref()),
            // settings.json is what we write AND what the CLI reads, so it wins over
            // the (possibly stale) mirrored flag in known_marketplaces.json.
            auto_update: settings
                .extra_known_marketplaces
                .get(name)
                .and_then(|e| e.auto_update)
                .or(k.auto_update)
                .unwrap_or(false),
        })
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

// ---- actions ---------------------------------------------------------------

/// Enable or disable a plugin (by id `<plugin>@<marketplace>`) in the user's
/// `~/.claude/settings.json` `enabledPlugins` map — the same place Claude's own
/// `/plugin` toggle writes.
///
/// Safety: this edits the user's live config, so it
///   - reads the file FRESH right before writing (minimizes the read-modify-write
///     window against a concurrent editor),
///   - changes ONLY the one `enabledPlugins[id]` value, preserving every other key
///     and its order (serde_json `preserve_order`),
///   - writes atomically (temp file + rename) so a crash mid-write can never leave
///     a truncated settings.json.
///
/// Note: `enabledPlugins` is USER-GLOBAL (not per-repo) — this is how Claude stores
/// it. A running session reads it at spawn, so the change takes effect on the next
/// (re)start of a conversation.
pub fn set_plugin_enabled(plugin_id: &str, enabled: bool) -> Result<(), String> {
    // A fresh install has no settings.json yet (the CLI writes it only on first
    // setting change) — `write_settings` treats absent as an empty object so the very
    // first toggle CREATES the file; a present-but-unreadable file is still a real error.
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    write_settings(&home, |text| apply_plugin_enabled(text, plugin_id, enabled))
}

/// Turn a marketplace's auto-update on/off, writing
/// `~/.claude/settings.json` `extraKnownMarketplaces[name].autoUpdate` — the
/// authoritative flag the CLI reads (and mirrors into `known_marketplaces.json`).
/// Per-marketplace is the ONLY granularity Claude Code exposes (there is no per-plugin
/// auto-update). Same safety as [`set_plugin_enabled`]: fresh read, single-key change,
/// atomic write. If the marketplace has no `extraKnownMarketplaces` entry yet, one is
/// created carrying its `source` (copied from `known_marketplaces.json`) so the entry
/// stays valid for the CLI.
pub fn set_marketplace_auto_update(name: &str, enabled: bool) -> Result<(), String> {
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    let source = marketplace_source(&home, name);
    write_settings(&home, |text| {
        apply_marketplace_auto_update(text, name, enabled, source.clone())
    })
}

/// Turn auto-update on/off for EVERY registered marketplace at once (the global master
/// toggle) — one atomic settings.json write. Ensures each known marketplace has an
/// `extraKnownMarketplaces` entry (with its `source`) carrying the new flag.
pub fn set_all_marketplaces_auto_update(enabled: bool) -> Result<(), String> {
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    let known: BTreeMap<String, KnownMarketplace> =
        read_json(&home.join(".claude/plugins/known_marketplaces.json")).unwrap_or_default();
    let entries: Vec<(String, Option<serde_json::Value>)> = known
        .iter()
        .map(|(name, k)| (name.clone(), k.source.clone()))
        .collect();
    write_settings(&home, |text| {
        apply_all_marketplaces_auto_update(text, &entries, enabled)
    })
}

/// The `source` object of a marketplace, from `known_marketplaces.json` — used to seed
/// a fresh `extraKnownMarketplaces` entry so it stays valid for the CLI. `None` when
/// the registry is absent or the marketplace is unknown.
fn marketplace_source(home: &Path, name: &str) -> Option<serde_json::Value> {
    let known: BTreeMap<String, KnownMarketplace> =
        read_json(&home.join(".claude/plugins/known_marketplaces.json")).unwrap_or_default();
    known.get(name).and_then(|k| k.source.clone())
}

/// Serializes every `settings.json` writer (plugin / marketplace / CLI-auto-update toggles) so
/// two concurrent read-modify-write cycles can't lose one another's change (a lost update on
/// distinct keys). `write_atomic` prevents a torn FILE; this lock prevents a torn EDIT. Mirrors
/// the Codex `CONFIG_WRITE_LOCK` discipline, now that a fourth writer (CLI auto-update) shares
/// this spine.
static SETTINGS_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Read `~/.claude/settings.json` fresh, apply `transform`, and write the result back
/// atomically — the shared read-modify-write spine of [`set_plugin_enabled`] and the
/// auto-update setters. Absent file → an empty object (the first write creates it).
fn write_settings(
    home: &Path,
    transform: impl FnOnce(&str) -> Result<String, String>,
) -> Result<(), String> {
    // Hold across the WHOLE read→transform→write so concurrent toggles serialize.
    let _guard = SETTINGS_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = home.join(".claude/settings.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}".to_string(),
        Err(e) => return Err(format!("unable to read settings.json: {e}")),
    };
    let updated = transform(&text)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("unable to create config directory: {e}"))?;
    }
    write_atomic(&path, updated.as_bytes())
}

/// Pure transform: set `extraKnownMarketplaces[name].autoUpdate = enabled` in a
/// settings.json document, creating the entry (with `source`) if absent, preserving
/// every other key and its order. Split out so it is unit-testable without the FS.
fn apply_marketplace_auto_update(
    text: &str,
    name: &str,
    enabled: bool,
    source: Option<serde_json::Value>,
) -> Result<String, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json is not a JSON object")?;
    set_marketplace_flag(obj, name, enabled, source);
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// Pure transform for the global master toggle: set `autoUpdate = enabled` on EVERY
/// listed marketplace in one document. Order-preserving; testable without the FS.
fn apply_all_marketplaces_auto_update(
    text: &str,
    marketplaces: &[(String, Option<serde_json::Value>)],
    enabled: bool,
) -> Result<String, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json is not a JSON object")?;
    for (name, source) in marketplaces {
        set_marketplace_flag(obj, name, enabled, source.clone());
    }
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// Set `extraKnownMarketplaces[name].autoUpdate = enabled` on a settings root object,
/// creating the `extraKnownMarketplaces` map and/or the marketplace entry (seeded with
/// `source`) as needed. Shared by both auto-update transforms.
fn set_marketplace_flag(
    obj: &mut serde_json::Map<String, serde_json::Value>,
    name: &str,
    enabled: bool,
    source: Option<serde_json::Value>,
) {
    if !obj.get("extraKnownMarketplaces").map(|v| v.is_object()).unwrap_or(false) {
        obj.insert("extraKnownMarketplaces".to_string(), serde_json::json!({}));
    }
    let Some(mkts) = obj
        .get_mut("extraKnownMarketplaces")
        .and_then(|v| v.as_object_mut())
    else {
        return;
    };
    let entry = mkts
        .entry(name.to_string())
        .or_insert_with(|| serde_json::json!({}));
    // A pre-existing entry that isn't an object (hand-mangled settings.json) would make
    // `as_object_mut` return None and the flag silently vanish while we report success —
    // replace it with a fresh object so the write always lands.
    if !entry.is_object() {
        *entry = serde_json::json!({});
    }
    if let Some(map) = entry.as_object_mut() {
        // Seed `source` only when creating/replacing (never clobber an existing one).
        if !map.contains_key("source") {
            if let Some(src) = source {
                map.insert("source".to_string(), src);
            }
        }
        map.insert("autoUpdate".to_string(), serde_json::Value::Bool(enabled));
    }
}

/// Pure transform: set `enabledPlugins[plugin_id] = enabled` in a settings.json
/// document, returning the re-serialized (2-space, key-order-preserving) text.
/// Splitting this out keeps it unit-testable without touching the filesystem.
fn apply_plugin_enabled(text: &str, plugin_id: &str, enabled: bool) -> Result<String, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json is not a JSON object")?;
    if !obj.get("enabledPlugins").map(|v| v.is_object()).unwrap_or(false) {
        obj.insert("enabledPlugins".to_string(), serde_json::json!({}));
    }
    obj.get_mut("enabledPlugins")
        .and_then(|v| v.as_object_mut())
        .ok_or("enabledPlugins is not an object")?
        .insert(plugin_id.to_string(), serde_json::Value::Bool(enabled));
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// Pure transform: set/clear `env.DISABLE_AUTOUPDATER` to reflect the Claude CLI's
/// background auto-updater state. `enabled == true` (auto-update ON) REMOVES the key and
/// prunes an emptied `env`; `enabled == false` sets it to `"1"`. Order-preserving; testable
/// without the filesystem.
fn apply_claude_auto_update(text: &str, enabled: bool) -> Result<String, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json is not a JSON object")?;
    if enabled {
        if let Some(env) = obj.get_mut("env").and_then(|v| v.as_object_mut()) {
            env.remove("DISABLE_AUTOUPDATER");
            if env.is_empty() {
                obj.remove("env");
            }
        }
    } else {
        if !obj.get("env").map(|v| v.is_object()).unwrap_or(false) {
            obj.insert("env".to_string(), serde_json::json!({}));
        }
        if let Some(env) = obj.get_mut("env").and_then(|v| v.as_object_mut()) {
            env.insert(
                "DISABLE_AUTOUPDATER".to_string(),
                serde_json::Value::String("1".to_string()),
            );
        }
    }
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// The env var the CLI reads to pick a sub-agent's model when nothing closer to the call
/// site says otherwise. Level 3 of the resolution order (below a spawn-time `model` and a
/// definition's `model:` frontmatter, above "inherit the conversation").
const SUBAGENT_MODEL_ENV: &str = "CLAUDE_CODE_SUBAGENT_MODEL";
/// The blunt variant: it reaches the two built-ins the plain one cannot, but it does so by
/// OVERRIDING levels 1 and 2 — every per-agent choice and every model a workflow asks for.
/// Never on by default; the UI greys out the per-agent rows while it is set, because that
/// is precisely what it does to them.
const SUBAGENT_MODEL_FORCE_ENV: &str = "CLAUDE_CODE_SUBAGENT_MODEL_FORCE";
/// The effort a sub-agent runs at when neither its definition's `effort:` nor the call names
/// one (2.1.316+). Without it, a sub-agent on the session's model inherits the session's
/// effort. Read from the 2.1.321 binary: `inherit` and an unknown level both mean "not set".
const SUBAGENT_EFFORT_ENV: &str = "CLAUDE_CODE_SUBAGENT_EFFORT";
/// The levels the CLI accepts for [`SUBAGENT_EFFORT_ENV`]; anything else is refused before
/// it is written, since the CLI would ignore it while the page claimed it applied.
pub const SUBAGENT_EFFORT_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// What the two sub-agent env vars currently say, read straight from
/// `~/.claude/settings.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct SubagentBaseline {
    /// The model every sub-agent falls back to, or `None` when the app has never set one
    /// (the CLI then inherits the conversation's model).
    pub model: Option<String>,
    /// Whether the forcing variant is set, and to what. Reported separately from `model`
    /// because the two behave differently enough that merging them would lie.
    pub forced_model: Option<String>,
    /// The default sub-agent effort ([`SUBAGENT_EFFORT_ENV`]), or `None` when unset.
    pub effort: Option<String>,
    /// ⚠️ Verified on 2.1.263: the plain variant reaches neither `Explore` nor `Plan` —
    /// both keep inheriting the conversation. Carried in the payload so the UI's
    /// explanation and the backend's behaviour can never drift apart.
    pub unreachable_builtins: Vec<String>,
    /// Set when `settings.json` exists but could not be read or parsed. `model` and
    /// `forced_model` are then UNKNOWN, not absent — the UI must say so and refuse to
    /// offer a change, instead of rendering "No baseline" over a file it never read.
    pub error: Option<String>,
}

/// The built-in sub-agents `CLAUDE_CODE_SUBAGENT_MODEL` does NOT reach.
pub const BASELINE_BLIND_SPOTS: [&str; 2] = ["Explore", "Plan"];

/// Read the sub-agent baseline out of `~/.claude/settings.json`. Absent file or absent
/// keys → an empty baseline, which is the honest reading of "nothing is set". A file that
/// exists but cannot be read or parsed → the `error` field, never a silent empty baseline.
pub fn subagent_baseline() -> SubagentBaseline {
    let Some(home) = home_dir() else {
        return baseline_from_settings(Err("could not resolve the home directory".to_string()));
    };
    let path = home.join(".claude/settings.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{} unreadable: {e}", path.display())),
    };
    baseline_from_settings(text)
}

/// Pure core of [`subagent_baseline`]: `Ok(None)` = no settings file.
///
/// Parsed as a raw `serde_json::Value` and NOT as the strictly-typed [`SettingsJson`]: a
/// drifted field the baseline has nothing to do with (a new `enabledPlugins` value shape, a
/// hand-edited `mcpServers`) would otherwise fail the whole parse and read as "no baseline".
fn baseline_from_settings(text: Result<Option<String>, String>) -> SubagentBaseline {
    let mut out = SubagentBaseline {
        unreachable_builtins: BASELINE_BLIND_SPOTS.iter().map(|s| s.to_string()).collect(),
        ..Default::default()
    };
    let text = match text {
        Ok(Some(t)) => t,
        Ok(None) => return out,
        Err(e) => {
            out.error = Some(e);
            return out;
        }
    };
    let root: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => {
            out.error = Some(format!("settings.json is not valid JSON: {e}"));
            return out;
        }
    };
    let Some(obj) = root.as_object() else {
        out.error = Some("settings.json is not a JSON object".to_string());
        return out;
    };
    let env = match obj.get("env") {
        None | Some(Value::Null) => return out,
        Some(Value::Object(env)) => env,
        Some(_) => {
            out.error = Some("settings.json has an `env` that is not an object".to_string());
            return out;
        }
    };
    let read = |key: &str| -> Result<Option<String>, String> {
        match env.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            // The CLI reads env values as strings; a number or a bool here is something it
            // will not honour the way the page would claim.
            Some(_) => Err(format!("`env.{key}` in settings.json is not a string")),
        }
    };
    match (read(SUBAGENT_MODEL_ENV), read(SUBAGENT_MODEL_FORCE_ENV), read(SUBAGENT_EFFORT_ENV)) {
        (Ok(model), Ok(forced), Ok(effort)) => {
            out.model = model;
            out.forced_model = forced;
            // `inherit` is the CLI's own spelling of "not set".
            out.effort = effort.filter(|e| e != "inherit");
        }
        (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => out.error = Some(e),
    }
    out
}

/// Pure transform: set or clear the two sub-agent model env vars in a settings.json document.
fn apply_subagent_baseline(
    text: &str,
    model: Option<&str>,
    forced_model: Option<&str>,
) -> Result<String, String> {
    apply_env_vars(text, &[(SUBAGENT_MODEL_ENV, model), (SUBAGENT_MODEL_FORCE_ENV, forced_model)])
}

/// Pure transform: set or clear `env` keys in a settings.json document. `None` removes a key
/// (and prunes an emptied `env`), matching how the CLI reads absence as "not configured".
/// Order-preserving, so a hand-edited settings.json keeps its shape.
fn apply_env_vars(text: &str, vars: &[(&str, Option<&str>)]) -> Result<String, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root.as_object_mut().ok_or("settings.json is not a JSON object")?;
    if vars.iter().any(|(_, v)| v.is_some()) && !obj.get("env").map(|v| v.is_object()).unwrap_or(false) {
        obj.insert("env".to_string(), serde_json::json!({}));
    }
    if let Some(env) = obj.get_mut("env").and_then(|v| v.as_object_mut()) {
        for &(key, value) in vars {
            match value {
                Some(v) => {
                    env.insert(key.to_string(), serde_json::Value::String(v.to_string()));
                }
                None => {
                    env.remove(key);
                }
            }
        }
        if env.is_empty() {
            obj.remove("env");
        }
    }
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// Set (or clear) the sub-agent model baseline. Goes through the shared [`write_settings`]
/// spine, so it inherits the same atomic write and the same `SETTINGS_WRITE_LOCK` that
/// keeps two concurrent toggles from losing each other's edit.
pub fn set_subagent_baseline(
    model: Option<&str>,
    forced_model: Option<&str>,
) -> Result<(), String> {
    let home = home_dir().ok_or("could not resolve home directory")?;
    write_settings(&home, |text| apply_subagent_baseline(text, model, forced_model))
}

/// Pure transform behind [`set_subagent_effort`]: refuses a level the CLI would ignore.
fn apply_subagent_effort(text: &str, effort: Option<&str>) -> Result<String, String> {
    if let Some(level) = effort.filter(|l| !SUBAGENT_EFFORT_LEVELS.contains(l)) {
        return Err(format!("`{level}` is not an effort level Claude Code accepts for helpers"));
    }
    apply_env_vars(text, &[(SUBAGENT_EFFORT_ENV, effort)])
}

/// Set (or clear) the default sub-agent effort, through the same [`write_settings`] spine as
/// the model baseline.
pub fn set_subagent_effort(effort: Option<&str>) -> Result<(), String> {
    let home = home_dir().ok_or("could not resolve home directory")?;
    write_settings(&home, |text| apply_subagent_effort(text, effort))
}

/// Flip the Claude CLI's background auto-updater by writing `env.DISABLE_AUTOUPDATER` in
/// `~/.claude/settings.json` (atomic, order-preserving — the shared [`write_settings`] spine,
/// so the same anti-race discipline as the plugin/marketplace toggles). `enabled == true`
/// means "auto-update ON". This is the ONE writer of that key; the read side lives in
/// [`crate::cli_update`].
///
/// ⚠️ This key is only ONE of the two gates the CLI honours. The other, `autoUpdates:false`
/// in `~/.claude.json`, is deliberately NOT written here — that file belongs to the CLI and
/// writing it races the binary. The asymmetry that follows: `enabled == false` always bites
/// (this key alone is enough to disable), but `enabled == true` only re-enables when the other
/// gate is already open. The read side reports the closed case as
/// [`crate::cli_update::ClaudeCliStatus::auto_update_locked`] and the panel disables the switch,
/// rather than letting it silently spring back.
pub fn set_claude_auto_update(enabled: bool) -> Result<(), String> {
    let home = home_dir().ok_or("could not resolve home directory")?;
    write_settings(&home, |text| apply_claude_auto_update(text, enabled))
}

/// The output style the CLI uses when `settings.json` names none. Absence of the
/// `outputStyle` key IS this value, so we write nothing for it (and remove the key when
/// the user picks it) rather than littering the file with `"outputStyle":"default"`.
pub const DEFAULT_OUTPUT_STYLE: &str = "default";

/// Read the user's persisted output style from `~/.claude/settings.json` `outputStyle`
/// — a USER-GLOBAL setting (the CLI has no per-session output style, so one value serves
/// the whole app). Absent file or absent key → [`DEFAULT_OUTPUT_STYLE`]. A present but
/// unparseable file is a real error (surfaced to the UI, not silently defaulted): the CLI
/// itself would refuse such a file, so hiding it would only mislead.
pub fn read_output_style() -> Result<String, String> {
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    let path = home.join(".claude/settings.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DEFAULT_OUTPUT_STYLE.to_string())
        }
        Err(e) => return Err(format!("unable to read settings.json: {e}")),
    };
    output_style_from_settings(&text)
}

/// Pure: read the `outputStyle` (top-level string) out of a settings.json document,
/// falling back to [`DEFAULT_OUTPUT_STYLE`] when the key is absent, empty, or not a
/// string. A malformed document is an `Err` (the file is genuinely broken); testable
/// without the filesystem.
fn output_style_from_settings(text: &str) -> Result<String, String> {
    let root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    Ok(root
        .get("outputStyle")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_OUTPUT_STYLE)
        .to_string())
}

/// Set the user's global output style by writing `~/.claude/settings.json` `outputStyle`
/// — the same top-level key Claude's own `/output-style` / `/config` writes. Picking
/// [`DEFAULT_OUTPUT_STYLE`] (or an empty string) REMOVES the key, since absence IS the
/// default. Same safety as [`set_plugin_enabled`]: fresh read, single-key change, atomic,
/// order-preserving write.
///
/// A running session reads `settings.json` and re-emits `output_style` in each turn's
/// `system/init`, so the app reflects the ACTIVE style live; whether the change bites an
/// in-flight session or only its next (re)start is the CLI's call — the UI compares the
/// live value against this persisted one and says which.
pub fn set_output_style(style: &str) -> Result<(), String> {
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    write_settings(&home, |text| apply_output_style(text, style))
}

/// Pure transform: set `outputStyle = style` (top-level string), or REMOVE the key when
/// `style` is [`DEFAULT_OUTPUT_STYLE`] or empty (absence == default). Preserves every
/// other key and its order; testable without the filesystem.
fn apply_output_style(text: &str, style: &str) -> Result<String, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json is not a JSON object")?;
    if style.is_empty() || style == DEFAULT_OUTPUT_STYLE {
        obj.remove("outputStyle");
    } else {
        obj.insert(
            "outputStyle".to_string(),
            serde_json::Value::String(style.to_string()),
        );
    }
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// The smallest `autoCompactWindow` Claude Code accepts. Below it the CLI ignores the key
/// outright (verified on claude 2.1.335: `50000` fell back to the model's default window).
pub const AUTO_COMPACT_WINDOW_MIN: u32 = 100_000;

/// The environment variable that outranks every settings file for the auto-compact window.
pub const AUTO_COMPACT_WINDOW_ENV: &str = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

/// One per-model auto-compact size, as `/autocompact` saves it:
/// `modelSettings.<model>.autoCompactWindow` in `~/.claude/settings.json`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct ModelAutoCompactWindow {
    /// The settings key: a canonical model name such as `claude-opus-5-5`.
    pub model: String,
    /// The size in tokens, or `None` for `"auto"` (Claude Code's own choice for that model).
    pub window: Option<u32>,
}

/// `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, found where a session Flight Deck starts would see it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AutoCompactEnvOverride {
    /// The raw value, as written.
    pub value: String,
    /// Where it is set: `"app"` (this app's own environment, which every `claude` it starts
    /// inherits) or `"settings"` (the `env` block of `~/.claude/settings.json`).
    pub source: String,
}

/// Claude Code's auto-compact window as `~/.claude/settings.json` sets it, for the panel.
///
/// What really decides a session's window, highest first: the environment variable, then the
/// settings files (in one file, a model's `modelSettings` entry beats the top-level value), then
/// Anthropic's server-side choice ("auto" — an experiment that has been 400k on 1M models).
/// A repository's own `.claude/settings.json` can outrank the user file too; that is per
/// repository and not read here — each conversation's context ring shows where it really
/// compacts (`get_context_usage`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Type)]
pub struct AutoCompactWindowSettings {
    /// The top-level `autoCompactWindow`, when it is one Claude Code honours. `None` = auto.
    pub window: Option<u32>,
    /// A top-level value Claude Code ignores (a string such as `"500k"`, a size under 100k…),
    /// as written — so the panel can say the file holds a dead value instead of showing "auto"
    /// with no explanation.
    pub ignored_value: Option<String>,
    /// Per-model sizes (`/autocompact`): each beats the top-level value for its model.
    pub per_model: Vec<ModelAutoCompactWindow>,
    /// Set when the environment variable is present: it outranks every settings file, so a
    /// choice written here would not hold — the panel disables the control and says why.
    pub env_override: Option<AutoCompactEnvOverride>,
}

/// Read Claude Code's auto-compact window from `~/.claude/settings.json` (plus the environment
/// variable that outranks it). Absent file → auto. A present but unparseable file is an error,
/// never a silent "auto": the CLI itself would refuse the file.
pub fn read_auto_compact_window() -> Result<AutoCompactWindowSettings, String> {
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    let path = home.join(".claude/settings.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}".to_string(),
        Err(e) => return Err(format!("unable to read settings.json: {e}")),
    };
    let app_env = std::env::var(AUTO_COMPACT_WINDOW_ENV).ok();
    auto_compact_window_from_settings(&text, app_env.as_deref())
}

/// A size the CLI honours: a whole number of tokens, at least [`AUTO_COMPACT_WINDOW_MIN`].
fn honoured_window(v: &serde_json::Value) -> Option<u32> {
    v.as_u64()
        .filter(|n| *n >= u64::from(AUTO_COMPACT_WINDOW_MIN))
        .and_then(|n| u32::try_from(n).ok())
}

/// Pure: the auto-compact picture of one settings.json document, with the app's own value of
/// the environment variable (`app_env`). Testable without the filesystem or the process env.
fn auto_compact_window_from_settings(
    text: &str,
    app_env: Option<&str>,
) -> Result<AutoCompactWindowSettings, String> {
    let root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let mut out = AutoCompactWindowSettings::default();
    match root.get("autoCompactWindow") {
        None | Some(serde_json::Value::Null) => {}
        Some(v) => match honoured_window(v) {
            Some(n) => out.window = Some(n),
            None => out.ignored_value = Some(v.to_string()),
        },
    }
    if let Some(models) = root.get("modelSettings").and_then(|v| v.as_object()) {
        for (model, entry) in models {
            match entry.get("autoCompactWindow") {
                Some(serde_json::Value::String(s)) if s == "auto" => out
                    .per_model
                    .push(ModelAutoCompactWindow { model: model.clone(), window: None }),
                Some(v) => {
                    if let Some(n) = honoured_window(v) {
                        out.per_model
                            .push(ModelAutoCompactWindow { model: model.clone(), window: Some(n) });
                    }
                }
                None => {}
            }
        }
    }
    let settings_env = root
        .get("env")
        .and_then(|env| env.get(AUTO_COMPACT_WINDOW_ENV))
        .and_then(|v| match v {
            serde_json::Value::String(s) => Some(s.clone()),
            serde_json::Value::Number(n) => Some(n.to_string()),
            _ => None,
        });
    // The settings `env` block is applied over the inherited environment, so it wins when both
    // are set — name that one.
    out.env_override = settings_env
        .filter(|s| !s.trim().is_empty())
        .map(|value| AutoCompactEnvOverride { value, source: "settings".into() })
        .or_else(|| {
            app_env
                .filter(|s| !s.trim().is_empty())
                .map(|value| AutoCompactEnvOverride { value: value.to_string(), source: "app".into() })
        });
    Ok(out)
}

/// Set Claude Code's auto-compact window for every model: `Some(tokens)` writes the top-level
/// `autoCompactWindow`, `None` removes it (auto — Anthropic's own size). Either way the
/// per-model sizes `/autocompact` saved are removed too, since they would beat the choice for
/// their model; the panel says so before the user picks. Same safety as
/// [`set_output_style`]: fresh read, atomic order-preserving write under `SETTINGS_WRITE_LOCK`.
///
/// Claude Code reads the size when a session STARTS (verified on 2.1.335: neither a later
/// settings.json write nor `apply_flag_settings` moves a running session's window; only
/// `/autocompact` typed in it does), so this reaches conversations started afterwards.
pub fn set_auto_compact_window(window: Option<u32>) -> Result<(), String> {
    let home = home_dir().ok_or("home directory ($HOME) not found")?;
    write_settings(&home, |text| apply_auto_compact_window(text, window))
}

/// Pure transform behind [`set_auto_compact_window`]: refuses a size the CLI would ignore.
fn apply_auto_compact_window(text: &str, window: Option<u32>) -> Result<String, String> {
    if let Some(n) = window.filter(|n| *n < AUTO_COMPACT_WINDOW_MIN) {
        return Err(format!(
            "{n} tokens is under the {AUTO_COMPACT_WINDOW_MIN} Claude Code accepts for an auto-compact window"
        ));
    }
    let mut root: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("settings.json unreadable: {e}"))?;
    let obj = root
        .as_object_mut()
        .ok_or("settings.json is not a JSON object")?;
    match window {
        Some(n) => {
            obj.insert("autoCompactWindow".to_string(), serde_json::Value::from(n));
        }
        None => {
            obj.remove("autoCompactWindow");
        }
    }
    let mut drop_model_settings = false;
    if let Some(models) = obj.get_mut("modelSettings").and_then(|v| v.as_object_mut()) {
        models.retain(|_, entry| match entry.as_object_mut() {
            Some(map) => {
                map.remove("autoCompactWindow");
                !map.is_empty()
            }
            // Not an object: not ours to judge — leave it as it was.
            None => true,
        });
        drop_model_settings = models.is_empty();
    }
    if drop_model_settings {
        obj.remove("modelSettings");
    }
    serde_json::to_string_pretty(&root).map_err(|e| format!("JSON serialization: {e}"))
}

/// Replace `path` atomically: write a sibling temp file, then rename over the
/// target so a crash mid-write can never leave a truncated file. The temp name is
/// unique per call (pid + a monotonic counter) so two concurrent writes to the same
/// target don't share — and clobber — one another's temp file.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.tosse-tmp.{}.{n}", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("writing temporary file: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp); // don't leave the temp behind on failure
        format!("atomic replacement of settings.json: {e}")
    })
}

// ---- helpers ---------------------------------------------------------------

/// The user's home directory (`$HOME`). macOS/Linux; this app is macOS-first.
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from).filter(|p| !p.as_os_str().is_empty())
}

/// Read and deserialize a JSON file; `None` on any failure (absent, unreadable,
/// malformed) so callers can `.unwrap_or_default()`. Use this only where corruption
/// is acceptable to swallow (per-plugin manifests); the MAIN config files go through
/// [`read_or_warn`] so a broken one is surfaced, not silently treated as empty.
fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// Read+parse a JSON config file, distinguishing **absent** (`Ok(None)` — a normal
/// degradation) from **present-but-broken** (`Err` with a human message). This is
/// what lets the scan surface a corrupt config instead of mistaking it for "nothing
/// configured" (the silent-error trap).
fn read_json_checked<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("{} unreadable: {e}", path.display())),
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|e| format!("{} corrupt: {e}", path.display()))
}

/// Read a main config file, degrading to `T::default()` but recording a warning when
/// it exists yet can't be read/parsed (so the failure is never silent).
fn read_or_warn<T: Default + serde::de::DeserializeOwned>(
    path: &Path,
    warnings: &mut Vec<String>,
) -> T {
    match read_json_checked(path) {
        Ok(opt) => opt.unwrap_or_default(),
        Err(msg) => {
            warnings.push(msg);
            T::default()
        }
    }
}

/// Build an [`McpServerInfo`] from a raw server, stripping any URL query string.
fn mcp_info(
    name: &str,
    raw: &McpRaw,
    scope: ExtScope,
    source: Option<&str>,
    enabled: bool,
) -> McpServerInfo {
    McpServerInfo {
        name: name.to_string(),
        scope,
        transport: raw.transport.clone(),
        command: raw.command.clone(),
        url: raw.url.as_deref().map(strip_url_query),
        source: source.map(str::to_string),
        enabled,
    }
}

/// Drop a URL's query string (and fragment) — it can carry an auth token. Keeps
/// scheme/host/path, which is all the UI needs to identify the endpoint.
fn strip_url_query(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or(url).to_string()
}

/// Pick the installation record relevant to `repo_path`: a `user`-scoped install
/// (global), else one whose `projectPath` is this repo. `None` when the plugin is
/// only installed for *other* projects.
fn relevant_install<'a>(installs: &'a [PluginInstall], repo_path: &str) -> Option<&'a PluginInstall> {
    installs
        .iter()
        .find(|i| i.scope.as_deref() == Some("user"))
        .or_else(|| installs.iter().find(|i| i.project_path.as_deref() == Some(repo_path)))
}

/// Read a marketplace's catalogue and index each plugin's pin by plugin name. The
/// catalogue lives at `<installLocation>/.claude-plugin/marketplace.json`, falling
/// back to the conventional `~/.claude/plugins/marketplaces/<name>/…` path when the
/// registry doesn't say. Missing/unparseable → empty map (update status degrades to
/// "unknown", never an error).
fn read_marketplace_pins(
    home: &Path,
    marketplace: &str,
    known: Option<&KnownMarketplace>,
) -> BTreeMap<String, MarketplacePin> {
    let dir = known
        .and_then(|k| k.install_location.clone())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".claude/plugins/marketplaces").join(marketplace));
    let manifest: MarketplaceManifest =
        read_json(&dir.join(".claude-plugin/marketplace.json")).unwrap_or_default();
    let mut out = BTreeMap::new();
    for entry in &manifest.plugins {
        if let Some(name) = entry.get("name").and_then(|v| v.as_str()) {
            let mut pin = extract_pin(entry);
            // A catalogue entry rarely carries a version (14 of 278 on the official
            // marketplace). When the marketplace SHIPS the plugin itself — a local
            // `./plugins/<x>` source — its `plugin.json` is right there, so resolve
            // the version from it. That is what the CLI compares against, and every
            // entry we can resolve is one that moves out of the "unproven" bucket.
            if pin.version.is_none() {
                pin.version = local_source_version(&dir, entry);
            }
            out.insert(name.to_string(), pin);
        }
    }
    out
}

/// Version from the plugin manifest the MARKETPLACE ships locally, when it does.
///
/// `source` is either a relative path string (`"./plugins/foo"`) or an object; for a
/// `git-subdir` object, `source.path` addresses the REMOTE repository, not this
/// checkout, so it is deliberately not followed — resolving it would need the network.
fn local_source_version(marketplace_dir: &Path, entry: &Value) -> Option<String> {
    let rel = entry.get("source")?.as_str()?;
    let plugin_dir = confine_to(marketplace_dir, rel)?;
    let manifest: PluginManifest = read_json(&plugin_dir.join(".claude-plugin/plugin.json"))?;
    manifest.version
}

/// Pluck the pin (git `sha` + human `version`) out of one marketplace `plugins[]`
/// entry. The `sha` lives at `source.sha` (git-pinned sources); the `version` is the
/// entry's top-level `version`, else `source.version`. Both optional — an entry can
/// carry neither (a bare-`url` source), which reads back as "unknown".
fn extract_pin(entry: &serde_json::Value) -> MarketplacePin {
    let sha = entry
        .get("source")
        .and_then(|s| s.get("sha"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    let version = entry
        .get("version")
        .and_then(|v| v.as_str())
        .or_else(|| {
            entry
                .get("source")
                .and_then(|s| s.get("version"))
                .and_then(|v| v.as_str())
        })
        .map(str::to_string);
    MarketplacePin { sha, version }
}

/// Decide whether a plugin has an update and, when meaningful, the target human
/// version. Pure and total, so it is unit-tested against every pin combination.
///
/// Anything unknown (missing installed OR marketplace pin) is "no update": we never
/// flag one we can't prove, so a plugin never nags without cause.
///
/// ⚠️ **A sha mismatch alone is NOT an update.** `claude plugin update` — the command
/// this badge invites the user to run — decides by VERSION, not by commit:
///
/// ```text
/// if (!isUnknown && (installed.version === resolved || installed.installPath === …))
///     → "<plugin> is already at the latest version (<v>)."   // outcome: up_to_date
/// ```
///
/// So when upstream has new commits but the plugin's version is unchanged, the CLI
/// refuses to do anything — and a badge raised on the sha alone can NEVER be cleared
/// by the action it offers. That is exactly what happened to `railway`
/// (installed `191601b4…` v1.3.6 vs catalogue `c8b14877…`, no catalogue version):
/// a permanent "Update available" whose button always answered "already at the latest
/// version". A sha difference therefore only CONFIRMS an update we can already prove
/// from the versions; on its own it is not actionable.
fn compute_update(
    installed_sha: Option<&str>,
    installed_ver: Option<&str>,
    pin: Option<&MarketplacePin>,
) -> UpdateState {
    let Some(pin) = pin else {
        return UpdateState::none();
    };
    // Git-pinned: an EQUAL sha proves there is nothing to fetch (tolerating
    // abbreviation — see sha_eq), whatever the versions say.
    if let (Some(a), Some(b)) = (installed_sha, pin.sha.as_deref()) {
        if sha_eq(a, b) {
            return UpdateState::none();
        }
        // Shas differ. Only a provable VERSION change is actionable; without one we
        // report "unproven" rather than inventing either answer.
        return match (installed_ver, pin.version.as_deref()) {
            (Some(iv), Some(pv)) if iv != pv => UpdateState::available(pv),
            (Some(iv), Some(pv)) if iv == pv => UpdateState::none(),
            _ => UpdateState::unproven(),
        };
    }
    // Version-pinned (path sources) or a plugin.json version bump.
    if let (Some(a), Some(b)) = (installed_ver, pin.version.as_deref()) {
        if a != b {
            return UpdateState::available(b);
        }
    }
    UpdateState::none()
}

/// The three honest answers to "does this plugin have an update?".
#[derive(Debug, Clone, PartialEq, Default)]
struct UpdateState {
    available: bool,
    unproven: bool,
    latest: Option<String>,
}

impl UpdateState {
    fn none() -> Self {
        Self::default()
    }
    fn available(target: &str) -> Self {
        Self { available: true, unproven: false, latest: Some(target.to_string()) }
    }
    fn unproven() -> Self {
        Self { available: false, unproven: true, latest: None }
    }
}

/// Whether two git shas denote the same commit, tolerating abbreviation: equal when
/// they match exactly, or when the shorter is a ≥7-char prefix of the longer.
/// `installed_plugins.json` stores the FULL 40-char sha, but a marketplace catalogue
/// may pin an ABBREVIATED one — exact string equality would then flag a permanent
/// phantom "update available" that `claude plugin update` could never clear. The
/// 7-char floor is git's default abbreviation length, guarding against a pathologically
/// short prefix causing a false negative.
fn sha_eq(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let (short, long) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    short.len() >= 7 && long.starts_with(short)
}

/// A short, human source string for a marketplace `source` object: an `owner/repo`
/// (github), else a `url`, else the `source` kind, else a bare-string source. Empty
/// when unknown. Display-only.
fn display_source(source: Option<&serde_json::Value>) -> String {
    let Some(s) = source else {
        return String::new();
    };
    if let Some(repo) = s.get("repo").and_then(|v| v.as_str()) {
        return repo.to_string();
    }
    if let Some(url) = s.get("url").and_then(|v| v.as_str()) {
        return url.to_string();
    }
    if let Some(kind) = s.get("source").and_then(|v| v.as_str()) {
        return kind.to_string();
    }
    s.as_str().unwrap_or("").to_string()
}

/// Map an install's `scope` string to our [`ExtScope`].
fn install_scope(install: &PluginInstall) -> ExtScope {
    match install.scope.as_deref() {
        Some("project") => ExtScope::Project,
        Some("local") => ExtScope::Local,
        _ => ExtScope::User,
    }
}

/// Scan a `skills/` directory: one subdirectory per skill, each holding a
/// `SKILL.md` whose frontmatter carries `name`/`description`. Missing dir → empty.
fn scan_skills(dir: &Path, scope: ExtScope, source: Option<&str>) -> Vec<SkillInfo> {
    let mut out = Vec::new();
    // A manifest may name the SKILL.md file itself rather than a directory.
    if dir.is_file() {
        if let Some(info) = skill_from_md(dir, dir.parent().unwrap_or(dir), scope, source) {
            out.push(info);
        }
        return out;
    }
    // A `SKILL.md` sitting directly in the scanned directory IS a skill — that is the
    // single-skill layout the CLI suggests when a manifest points at the plugin root
    // (`"skills": "."`). Requiring a subdirectory missed it entirely.
    if let Some(info) = skill_from_md(&dir.join("SKILL.md"), dir, scope, source) {
        out.push(info);
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(info) = skill_from_md(&path.join("SKILL.md"), &path, scope, source) {
            out.push(info);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// One `SKILL.md` → [`SkillInfo`], named after its frontmatter or `owner` (the
/// directory the skill belongs to). `None` when the file is absent.
fn skill_from_md(
    skill_md: &Path,
    owner: &Path,
    scope: ExtScope,
    source: Option<&str>,
) -> Option<SkillInfo> {
    // Require the conventional filename, not just "some readable file": the manifest
    // path branch reaches this with an attacker-influenced path, and accepting any
    // file would publish its first lines into the UI as a skill description.
    if skill_md.file_name().and_then(|n| n.to_str()) != Some("SKILL.md") || !skill_md.is_file() {
        return None;
    }
    let front = std::fs::read_to_string(skill_md)
        .ok()
        .map(|c| parse_frontmatter(&c))
        .unwrap_or_default();
    Some(SkillInfo {
        name: front.name.unwrap_or_else(|| dir_name(owner)),
        description: front.description,
        scope,
        source: source.map(str::to_string),
        path: skill_md.to_string_lossy().into_owned(),
        // Claude exposes no per-skill toggle — a discovered skill is active.
        enabled: true,
    })
}

/// Scan an `agents/` directory: one `*.md` per sub-agent, frontmatter carries
/// `name`/`description`/`model`. Missing dir → empty.
fn scan_agents(dir: &Path, scope: ExtScope, source: Option<&str>) -> Vec<AgentInfo> {
    let mut out = Vec::new();
    // A manifest may name individual FILES rather than a directory
    // (`"agents": ["./agents/a.md", "./agents/b.md"]` is real, and common) — treat a
    // path that IS a markdown file as a single contribution.
    if dir.is_file() {
        if let Some(info) = agent_from_md(dir, scope, source) {
            out.push(info);
        }
        return out;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        if let Some(info) = agent_from_md(&entry.path(), scope, source) {
            out.push(info);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// One `*.md` sub-agent definition → [`AgentInfo`]. `None` for a non-markdown path.
fn agent_from_md(path: &Path, scope: ExtScope, source: Option<&str>) -> Option<AgentInfo> {
    if path.extension().and_then(|e| e.to_str()) != Some("md") {
        return None;
    }
    let front = std::fs::read_to_string(path)
        .ok()
        .map(|c| parse_frontmatter(&c))
        .unwrap_or_default();
    let name = front
        .name
        .unwrap_or_else(|| path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string());
    Some(AgentInfo {
        name,
        description: front.description,
        model: front.model,
        effort: front.effort,
        scope,
        source: source.map(str::to_string),
        path: path.to_string_lossy().into_owned(),
    })
}

// ---- Plugins and skills synced from the Claude app / claude.ai -------------------------

/// The `<org>_<account>` folder under `root` (`~/.claude/plugins/synced` or
/// `~/.claude/skills/synced`) holding what the signed-in account synced. The CLI marks
/// the bucket it uses with an empty `.bucket-<name>` file beside it; without a marker a
/// lone bucket is unambiguous. Several buckets and no marker → `None`: listing another
/// account's plugins as this one's would be wrong.
fn synced_bucket(root: &Path) -> Option<PathBuf> {
    let entries: Vec<std::fs::DirEntry> = std::fs::read_dir(root).ok()?.flatten().collect();
    for e in &entries {
        let name = e.file_name();
        if let Some(bucket) = name.to_str().and_then(|n| n.strip_prefix(".bucket-")) {
            let dir = root.join(bucket);
            if !bucket.is_empty() && !bucket.contains('/') && dir.is_dir() {
                return Some(dir);
            }
        }
    }
    let mut dirs = entries
        .iter()
        .map(std::fs::DirEntry::path)
        .filter(|p| p.is_dir() && !dir_name(p).starts_with('.'));
    let only = dirs.next()?;
    dirs.next().is_none().then_some(only)
}

/// One plugin synced from the account.
struct SyncedPlugin {
    dir: PathBuf,
    manifest: PluginManifest,
    /// The marketplace's display name (`Anthropic Directory`, `My Uploads`).
    marketplace: String,
    description: Option<String>,
}

impl SyncedPlugin {
    fn name(&self) -> String {
        self.manifest.name.clone().unwrap_or_else(|| dir_name(&self.dir))
    }
    /// The id the CLI reports for it (`<name>@synced`, the `source` of `reload_plugins`).
    fn id(&self) -> String {
        format!("{}@synced", self.name())
    }
}

/// The account's synced plugins, from the bucket's `manifest.json`. Each entry names
/// its folder; a later generation lives in `<name>~g<N>` (the CLI loads that one — the
/// older folder can linger beside it). Read as loose JSON, field by field: one entry of
/// an unexpected shape must not hide the others.
fn synced_plugins(root: &Path) -> Vec<SyncedPlugin> {
    let Some(bucket) = synced_bucket(root) else {
        return Vec::new();
    };
    let manifest: Value = read_json(&bucket.join("manifest.json")).unwrap_or(Value::Null);
    let markets: Value = read_json(&bucket.join(".marketplaces.json")).unwrap_or(Value::Null);
    let display = |name: &str| -> String {
        markets
            .get("rows")
            .and_then(Value::as_array)
            .and_then(|rows| {
                rows.iter()
                    .find(|r| r.get("name").and_then(Value::as_str) == Some(name))
                    .and_then(|r| r.get("display_name").and_then(Value::as_str))
            })
            .unwrap_or(name)
            .to_string()
    };
    let mut out = Vec::new();
    for entry in manifest.get("plugins").and_then(Value::as_array).into_iter().flatten() {
        let Some(base) = entry.get("name").and_then(Value::as_str) else {
            continue;
        };
        // The folder must stay inside the bucket.
        if base.is_empty() || base.starts_with('.') || base.contains(['/', '\\']) {
            continue;
        }
        let generation = entry.get("generation").and_then(Value::as_u64).unwrap_or(1);
        let Some(dir) = [
            (generation > 1).then(|| bucket.join(format!("{base}~g{generation}"))),
            Some(bucket.join(base)),
        ]
        .into_iter()
        .flatten()
        .find(|d| d.is_dir()) else {
            continue;
        };
        let manifest: PluginManifest = read_json(&dir.join(".claude-plugin/plugin.json"))
            .or_else(|| read_json(&dir.join("plugin.json")))
            .unwrap_or_default();
        out.push(SyncedPlugin {
            dir,
            manifest,
            marketplace: entry.get("marketplaceName").and_then(Value::as_str).map(display).unwrap_or_default(),
            description: entry.get("description").and_then(Value::as_str).map(str::to_string),
        });
    }
    out
}

/// The author's name from a plugin.json (`"author": "X"` or `{"name": "X"}`).
fn manifest_author(m: &PluginManifest) -> Option<String> {
    let a = m.author.as_ref()?;
    a.as_str()
        .or_else(|| a.get("name").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// The plugin's declared icon as an absolute path — only an image file inside its folder.
fn manifest_icon(dir: &Path, m: &PluginManifest) -> Option<String> {
    let rel = m.icon.as_ref()?.as_str()?;
    let path = confine_to(dir, rel)?;
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    (matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "svg" | "webp" | "gif") && path.is_file())
        .then(|| path.to_string_lossy().into_owned())
}

/// What one plugin folder provides — skills, sub-agents, MCP servers — labelled with `id`.
fn plugin_dir_contents(dir: &Path, manifest: &PluginManifest, id: &str) -> PluginContents {
    let mcp: McpJsonFile = read_json(&dir.join(".mcp.json")).unwrap_or_default();
    PluginContents {
        skills: contribution_dirs(dir, manifest.skills.as_ref(), "skills", true)
            .iter()
            .flat_map(|p| scan_skills(p, ExtScope::Plugin, Some(id)))
            .collect(),
        agents: contribution_dirs(dir, manifest.agents.as_ref(), "agents", false)
            .iter()
            .flat_map(|p| scan_agents(p, ExtScope::Plugin, Some(id)))
            .collect(),
        mcp_servers: mcp
            .mcp_servers
            .iter()
            .map(|(name, raw)| mcp_info(name, raw, ExtScope::Plugin, Some(id), true))
            .collect(),
    }
}

/// The account's synced skills (`~/.claude/skills/synced/<bucket>/<skill>/SKILL.md`). When
/// a skill has several generations (`<name>~g<N>` folders), only the latest is kept.
fn synced_skills(root: &Path) -> Vec<SkillInfo> {
    let Some(bucket) = synced_bucket(root) else {
        return Vec::new();
    };
    let mut latest: BTreeMap<String, SkillInfo> = BTreeMap::new();
    for skill in scan_skills(&bucket, ExtScope::Account, None) {
        let keep = latest
            .get(&skill.name)
            .is_none_or(|prev| generation_of(&skill.path) > generation_of(&prev.path));
        if keep {
            latest.insert(skill.name.clone(), skill);
        }
    }
    latest.into_values().collect()
}

/// The `N` of a `<name>~g<N>` skill folder (1 when unsuffixed).
fn generation_of(skill_md: &str) -> u64 {
    Path::new(skill_md)
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .and_then(|n| n.rsplit_once("~g"))
        .and_then(|(_, g)| g.parse().ok())
        .unwrap_or(1)
}

/// Count `*.md` files directly in `dir` (for a plugin's `commands/`). 0 if absent.
fn count_markdown(dir: &Path) -> u32 {
    // Same as scan_agents: a manifest may list individual command files.
    if dir.is_file() {
        return u32::from(dir.extension().and_then(|x| x.to_str()) == Some("md"));
    }
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("md"))
                .count() as u32
        })
        .unwrap_or(0)
}

/// Last path component as a `String` (a directory's own name).
fn dir_name(path: &Path) -> String {
    path.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string()
}

/// The handful of YAML frontmatter fields we read from a SKILL.md / agent .md.
#[derive(Debug, Default, PartialEq)]
struct FrontMatter {
    name: Option<String>,
    description: Option<String>,
    model: Option<String>,
    effort: Option<String>,
}

/// Minimal YAML-frontmatter extractor for skill/agent markdown — enough for the
/// flat `key: value` and block-scalar (`key: |` / `key: >`) forms these files
/// use, without pulling in a YAML dependency. Reads only the leading
/// `---`…`---` block; ignores everything else. Pure, so it is unit-tested.
fn parse_frontmatter(content: &str) -> FrontMatter {
    let mut fm = FrontMatter::default();
    // Strip a leading UTF-8 BOM first: `str::trim` does NOT remove U+FEFF (it isn't
    // Rust whitespace), so a BOM-prefixed SKILL.md/agent .md (Windows editors) would
    // otherwise have its whole frontmatter ignored (name/description/model lost).
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let mut lines = content.lines();
    // Frontmatter must be the very first thing (allowing a leading BOM/blank).
    if lines.next().map(str::trim) != Some("---") {
        return fm;
    }
    let block: Vec<&str> = lines.take_while(|l| l.trim() != "---").collect();

    let mut i = 0;
    while i < block.len() {
        let line = block[i];
        i += 1;
        let Some((key, rest)) = top_level_key(line) else {
            continue;
        };
        let value = if rest == "|" || rest == ">" || rest == "|-" || rest == ">-" {
            // Block scalar: gather the following indented/blank lines.
            let mut parts = Vec::new();
            while i < block.len() {
                let next = block[i];
                if next.trim().is_empty() {
                    i += 1;
                    continue;
                }
                if !next.starts_with(' ') && !next.starts_with('\t') {
                    break; // a new top-level key ends the block
                }
                parts.push(next.trim());
                i += 1;
            }
            parts.join(" ")
        } else {
            unquote(rest).to_string()
        };
        let value = value.trim().to_string();
        if value.is_empty() {
            continue;
        }
        match key {
            "name" => fm.name = Some(value),
            "description" => fm.description = Some(value),
            "model" => fm.model = Some(value),
            "effort" => fm.effort = Some(value),
            _ => {}
        }
    }
    fm
}

/// Split a line into `(key, rest)` when it is a top-level `key: value` (no
/// leading whitespace, key is `[A-Za-z0-9_-]+`). `rest` is trimmed.
fn top_level_key(line: &str) -> Option<(&str, &str)> {
    if line.starts_with(' ') || line.starts_with('\t') {
        return None;
    }
    let (key, rest) = line.split_once(':')?;
    if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    Some((key, rest.trim()))
}

/// Strip a single pair of surrounding single/double quotes from a scalar value.
fn unquote(s: &str) -> &str {
    let s = s.trim();
    let bytes = s.as_bytes();
    if bytes.len() >= 2
        && (bytes[0] == b'"' || bytes[0] == b'\'')
        && bytes[bytes.len() - 1] == bytes[0]
    {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_compact_window_absent_is_auto() {
        let s = auto_compact_window_from_settings(r#"{"language":"french"}"#, None).unwrap();
        assert_eq!(s, AutoCompactWindowSettings::default());
    }

    #[test]
    fn auto_compact_window_reads_top_level_and_per_model_sizes() {
        let s = auto_compact_window_from_settings(
            r#"{"autoCompactWindow":1000000,"modelSettings":{"claude-haiku-5-5":{"autoCompactWindow":300000},"claude-opus-5-5":{"autoCompactWindow":"auto"},"claude-fable-5-2":{"effortLevel":"high"}}}"#,
            None,
        )
        .unwrap();
        assert_eq!(s.window, Some(1_000_000));
        assert_eq!(s.ignored_value, None);
        assert_eq!(
            s.per_model,
            vec![
                ModelAutoCompactWindow { model: "claude-haiku-5-5".into(), window: Some(300_000) },
                ModelAutoCompactWindow { model: "claude-opus-5-5".into(), window: None },
            ]
        );
    }

    #[test]
    fn auto_compact_window_values_the_cli_ignores_are_reported_not_honoured() {
        // Both verified live on claude 2.1.335: the session fell back to the model's window.
        for raw in [r#""500k""#, "50000", "true"] {
            let s = auto_compact_window_from_settings(&format!(r#"{{"autoCompactWindow":{raw}}}"#), None)
                .unwrap();
            assert_eq!(s.window, None, "{raw}");
            assert_eq!(s.ignored_value.as_deref(), Some(raw), "{raw}");
        }
    }

    #[test]
    fn auto_compact_window_env_override_prefers_the_settings_env_block() {
        let s = auto_compact_window_from_settings(r#"{}"#, Some("400000")).unwrap();
        assert_eq!(
            s.env_override,
            Some(AutoCompactEnvOverride { value: "400000".into(), source: "app".into() })
        );
        let s = auto_compact_window_from_settings(
            r#"{"env":{"CLAUDE_CODE_AUTO_COMPACT_WINDOW":200000}}"#,
            Some("400000"),
        )
        .unwrap();
        assert_eq!(
            s.env_override,
            Some(AutoCompactEnvOverride { value: "200000".into(), source: "settings".into() })
        );
        let s = auto_compact_window_from_settings(r#"{}"#, Some("  ")).unwrap();
        assert_eq!(s.env_override, None, "a blank variable is not an override");
    }

    #[test]
    fn auto_compact_window_errors_on_malformed_document() {
        assert!(auto_compact_window_from_settings("{ not json", None).is_err());
    }

    #[test]
    fn apply_auto_compact_window_sets_the_size_and_clears_per_model_sizes() {
        let before = r#"{"language":"french","modelSettings":{"claude-haiku-5-5":{"autoCompactWindow":300000},"claude-opus-5-5":{"autoCompactWindow":"auto","effortLevel":"high"}},"theme":"dark"}"#;
        let after = apply_auto_compact_window(before, Some(1_000_000)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["autoCompactWindow"], 1_000_000);
        assert!(v["modelSettings"].get("claude-haiku-5-5").is_none(), "an emptied entry goes");
        assert_eq!(
            v["modelSettings"]["claude-opus-5-5"],
            serde_json::json!({"effortLevel":"high"}),
            "the model's other settings stay"
        );
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["language", "modelSettings", "theme", "autoCompactWindow"]);
    }

    #[test]
    fn apply_auto_compact_window_auto_removes_the_key_and_an_emptied_model_settings() {
        let before = r#"{"autoCompactWindow":400000,"modelSettings":{"claude-haiku-5-5":{"autoCompactWindow":300000}}}"#;
        let after = apply_auto_compact_window(before, None).unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&after).unwrap(), serde_json::json!({}));
        // Writing on a file that never had one is fine too.
        assert_eq!(apply_auto_compact_window("{}", None).unwrap().trim(), "{}");
    }

    #[test]
    fn apply_auto_compact_window_refuses_a_size_the_cli_would_ignore() {
        assert!(apply_auto_compact_window("{}", Some(99_999)).is_err());
        assert!(apply_auto_compact_window("{}", Some(AUTO_COMPACT_WINDOW_MIN)).is_ok());
    }

    #[test]
    fn frontmatter_reads_the_effort_key() {
        let fm = parse_frontmatter("---\nname: Explore\nmodel: haiku\neffort: low\n---\nbody\n");
        assert_eq!(fm.model.as_deref(), Some("haiku"));
        assert_eq!(fm.effort.as_deref(), Some("low"));
    }

    #[test]
    fn baseline_sets_both_env_vars_and_creates_env() {
        let out = apply_subagent_baseline("{}", Some("haiku"), None).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "haiku");
        assert!(v["env"].get("CLAUDE_CODE_SUBAGENT_MODEL_FORCE").is_none());
    }

    #[test]
    fn baseline_clearing_both_prunes_an_emptied_env() {
        let src = r#"{"env":{"CLAUDE_CODE_SUBAGENT_MODEL":"haiku"}}"#;
        let out = apply_subagent_baseline(src, None, None).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert!(v.get("env").is_none(), "an env left empty is removed, as the CLI reads absence");
    }

    #[test]
    fn baseline_leaves_every_other_key_alone() {
        // The one that matters: clearing our keys must not take an unrelated env var — or
        // any unrelated setting — with it.
        let src = r#"{"env":{"DISABLE_AUTOUPDATER":"1","CLAUDE_CODE_SUBAGENT_MODEL":"haiku"},"enabledPlugins":{"a@b":true}}"#;
        let out = apply_subagent_baseline(src, None, None).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["env"]["DISABLE_AUTOUPDATER"], "1");
        assert!(v["env"].get("CLAUDE_CODE_SUBAGENT_MODEL").is_none());
        assert_eq!(v["enabledPlugins"]["a@b"], true);
    }

    #[test]
    fn baseline_force_is_written_separately_from_the_plain_variant() {
        let out = apply_subagent_baseline("{}", Some("haiku"), Some("haiku")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "haiku");
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_MODEL_FORCE"], "haiku");
        // …and dropping the force alone leaves the plain one standing.
        let back = apply_subagent_baseline(&out, Some("haiku"), None).unwrap();
        let v: serde_json::Value = serde_json::from_str(&back).unwrap();
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "haiku");
        assert!(v["env"].get("CLAUDE_CODE_SUBAGENT_MODEL_FORCE").is_none());
    }

    #[test]
    fn subagent_effort_is_written_and_cleared_without_touching_the_model_baseline() {
        let src = r#"{"env":{"CLAUDE_CODE_SUBAGENT_MODEL":"haiku"}}"#;
        let set = apply_subagent_effort(src, Some("medium")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&set).unwrap();
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_EFFORT"], "medium");
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "haiku");
        let cleared = apply_subagent_effort(&set, None).unwrap();
        let v: serde_json::Value = serde_json::from_str(&cleared).unwrap();
        assert!(v["env"].get("CLAUDE_CODE_SUBAGENT_EFFORT").is_none());
        assert_eq!(v["env"]["CLAUDE_CODE_SUBAGENT_MODEL"], "haiku");
    }

    #[test]
    fn subagent_effort_refuses_a_level_the_cli_would_ignore() {
        assert!(apply_subagent_effort("{}", Some("ultra")).is_err());
        assert!(apply_subagent_effort("{}", Some("ultracode")).is_err());
    }

    #[test]
    fn subagent_effort_reads_back_and_inherit_means_unset() {
        let set = baseline_from_settings(Ok(Some(r#"{"env":{"CLAUDE_CODE_SUBAGENT_EFFORT":"low"}}"#.to_string())));
        assert_eq!(set.effort.as_deref(), Some("low"));
        let inherit = baseline_from_settings(Ok(Some(r#"{"env":{"CLAUDE_CODE_SUBAGENT_EFFORT":"inherit"}}"#.to_string())));
        assert_eq!(inherit.effort, None);
    }

    #[test]
    fn baseline_refuses_a_settings_file_it_cannot_parse() {
        assert!(apply_subagent_baseline("not json", Some("haiku"), None).is_err());
        assert!(apply_subagent_baseline("[1,2]", Some("haiku"), None).is_err());
    }

    #[test]
    fn baseline_reads_env_despite_unrelated_field_drift() {
        // `enabledPlugins` holding a non-bool would fail the strictly-typed SettingsJson
        // parse and used to read as "No baseline".
        let src = r#"{"enabledPlugins":{"a@b":"yes"},"env":{"CLAUDE_CODE_SUBAGENT_MODEL":"haiku","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"sonnet"}}"#;
        let b = baseline_from_settings(Ok(Some(src.to_string())));
        assert_eq!(b.error, None);
        assert_eq!(b.model.as_deref(), Some("haiku"));
        assert_eq!(b.forced_model.as_deref(), Some("sonnet"));
        assert_eq!(b.unreachable_builtins, vec!["Explore", "Plan"]);
    }

    #[test]
    fn baseline_absent_file_or_keys_is_empty_not_an_error() {
        let none = baseline_from_settings(Ok(None));
        assert_eq!((none.model, none.forced_model, none.error), (None, None, None));
        let no_env = baseline_from_settings(Ok(Some("{}".to_string())));
        assert_eq!(no_env.error, None);
        assert_eq!(no_env.model, None);
    }

    #[test]
    fn baseline_surfaces_an_unreadable_or_corrupt_settings_file() {
        let io = baseline_from_settings(Err("settings.json unreadable: denied".to_string()));
        assert!(io.error.unwrap().contains("denied"));
        let corrupt = baseline_from_settings(Ok(Some("{ not json".to_string())));
        assert!(corrupt.error.unwrap().contains("not valid JSON"));
        assert_eq!(corrupt.model, None);
        let not_object = baseline_from_settings(Ok(Some("[1]".to_string())));
        assert!(not_object.error.is_some());
        let bad_value = baseline_from_settings(Ok(Some(
            r#"{"env":{"CLAUDE_CODE_SUBAGENT_MODEL":3}}"#.to_string(),
        )));
        assert!(bad_value.error.unwrap().contains("not a string"));
    }

    #[test]
    fn frontmatter_reads_flat_keys() {
        let md = "---\nname: pickup\nmodel: sonnet\n---\n# body\nname: not-this\n";
        let fm = parse_frontmatter(md);
        assert_eq!(fm.name.as_deref(), Some("pickup"));
        assert_eq!(fm.model.as_deref(), Some("sonnet"));
        // A `key:` line in the body (after the closing ---) is ignored.
        assert_eq!(fm.description, None);
    }

    #[test]
    fn frontmatter_reads_block_scalar_description() {
        let md = "---\nname: tosse-manager\ndescription: |\n  Agent for CRM ops.\n  Use it when X.\nmodel: sonnet\n---\nbody";
        let fm = parse_frontmatter(md);
        assert_eq!(fm.name.as_deref(), Some("tosse-manager"));
        assert_eq!(
            fm.description.as_deref(),
            Some("Agent for CRM ops. Use it when X."),
            "block-scalar lines join with a space; `model:` ends the block"
        );
        assert_eq!(fm.model.as_deref(), Some("sonnet"));
    }

    #[test]
    fn frontmatter_unquotes_values() {
        let md = "---\nname: \"quoted name\"\ndescription: 'single'\n---";
        let fm = parse_frontmatter(md);
        assert_eq!(fm.name.as_deref(), Some("quoted name"));
        assert_eq!(fm.description.as_deref(), Some("single"));
    }

    #[test]
    fn frontmatter_absent_yields_empty() {
        assert_eq!(parse_frontmatter("# just markdown\nname: x"), FrontMatter::default());
        assert_eq!(parse_frontmatter(""), FrontMatter::default());
    }

    #[test]
    fn read_json_checked_distinguishes_absent_from_corrupt() {
        use std::io::Write;
        // Absent → Ok(None) (a normal degradation, no warning).
        let missing = std::env::temp_dir().join("tosse-read-json-absent-xyz.json");
        let _ = std::fs::remove_file(&missing);
        let r: Result<Option<serde_json::Value>, String> = read_json_checked(&missing);
        assert!(matches!(r, Ok(None)), "absent must be Ok(None)");
        // Present but corrupt → Err (a surfaced failure, NOT silently None).
        let bad = std::env::temp_dir().join("tosse-read-json-corrupt-xyz.json");
        std::fs::File::create(&bad).unwrap().write_all(b"{ not json ]").unwrap();
        let r: Result<Option<serde_json::Value>, String> = read_json_checked(&bad);
        assert!(r.is_err(), "corrupt JSON must be Err, not None");
        let _ = std::fs::remove_file(&bad);
    }

    #[test]
    fn frontmatter_tolerates_utf8_bom() {
        // A SKILL.md saved with a leading UTF-8 BOM (Windows editors) must still
        // have its frontmatter read — `str::trim` does NOT strip U+FEFF.
        let md = "\u{feff}---\nname: pickup\ndescription: do it\n---\n# body";
        let fm = parse_frontmatter(md);
        assert_eq!(fm.name.as_deref(), Some("pickup"));
        assert_eq!(fm.description.as_deref(), Some("do it"));
    }

    #[test]
    fn strip_url_query_drops_token() {
        assert_eq!(strip_url_query("https://x.com/mcp?token=secret"), "https://x.com/mcp");
        assert_eq!(strip_url_query("https://x.com/mcp#frag"), "https://x.com/mcp");
        assert_eq!(strip_url_query("https://x.com/mcp"), "https://x.com/mcp");
    }

    #[test]
    fn relevant_install_prefers_user_then_matching_project() {
        let installs = vec![
            PluginInstall {
                scope: Some("project".into()),
                project_path: Some("/repo/a".into()),
                ..Default::default()
            },
            PluginInstall {
                scope: Some("local".into()),
                project_path: Some("/repo/b".into()),
                ..Default::default()
            },
        ];
        // No user install: only the matching projectPath is relevant.
        assert_eq!(
            relevant_install(&installs, "/repo/b").map(install_scope),
            Some(ExtScope::Local)
        );
        // A repo with no matching install gets nothing.
        assert!(relevant_install(&installs, "/repo/c").is_none());

        let with_user = vec![PluginInstall {
            scope: Some("user".into()),
            ..Default::default()
        }];
        // A user install is global — relevant to any repo.
        assert_eq!(
            relevant_install(&with_user, "/anything").map(install_scope),
            Some(ExtScope::User)
        );
    }

    #[test]
    fn apply_plugin_enabled_flips_one_key_preserving_the_rest_and_order() {
        // A settings.json with keys in a deliberate (non-alphabetical) order and an
        // existing plugin map. Toggling one plugin must keep every other key, value
        // and ORDER intact, and only flip the targeted entry.
        let before = r#"{
  "language": "french",
  "enabledPlugins": {
    "a@m": true,
    "b@m": false
  },
  "voice": { "enabled": true }
}"#;
        let after = apply_plugin_enabled(before, "b@m", true).unwrap();
        // Key order preserved: language before enabledPlugins before voice.
        let lang = after.find("\"language\"").unwrap();
        let plugins = after.find("\"enabledPlugins\"").unwrap();
        let voice = after.find("\"voice\"").unwrap();
        assert!(lang < plugins && plugins < voice, "top-level key order preserved");
        // Other values untouched, targeted plugin flipped, sibling plugin intact.
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["language"], "french");
        assert_eq!(v["voice"]["enabled"], true);
        assert_eq!(v["enabledPlugins"]["a@m"], true);
        assert_eq!(v["enabledPlugins"]["b@m"], true, "targeted plugin was enabled");
    }

    #[test]
    fn apply_plugin_enabled_creates_the_map_when_absent() {
        let after = apply_plugin_enabled(r#"{"language":"french"}"#, "x@y", false).unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["enabledPlugins"]["x@y"], false);
        assert_eq!(v["language"], "french", "existing keys are kept");
    }

    #[test]
    fn apply_output_style_sets_the_key_preserving_the_rest_and_order() {
        let before = r#"{
  "language": "french",
  "enabledPlugins": { "a@m": true },
  "voice": { "enabled": true }
}"#;
        let after = apply_output_style(before, "Concise").unwrap();
        // Existing top-level order preserved; the new key lands at the end.
        let lang = after.find("\"language\"").unwrap();
        let plugins = after.find("\"enabledPlugins\"").unwrap();
        let voice = after.find("\"voice\"").unwrap();
        let style = after.find("\"outputStyle\"").unwrap();
        assert!(lang < plugins && plugins < voice && voice < style, "order preserved");
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["outputStyle"], "Concise");
        assert_eq!(v["language"], "french", "other keys untouched");
        assert_eq!(v["enabledPlugins"]["a@m"], true);
    }

    #[test]
    fn apply_output_style_default_or_empty_removes_the_key() {
        // Absence IS the default → picking "default" drops the key rather than writing it.
        let before = r#"{"outputStyle":"Concise","language":"french"}"#;
        for style in ["default", ""] {
            let after = apply_output_style(before, style).unwrap();
            let v: serde_json::Value = serde_json::from_str(&after).unwrap();
            assert!(v.get("outputStyle").is_none(), "{style:?} removes the key");
            assert_eq!(v["language"], "french", "other keys survive the removal");
        }
        // Removing when already absent is a no-op that still round-trips.
        let after = apply_output_style(r#"{"language":"french"}"#, "default").unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert!(v.get("outputStyle").is_none());
    }

    #[test]
    fn output_style_from_settings_defaults_when_absent_empty_or_nonstring() {
        assert_eq!(output_style_from_settings("{}").unwrap(), "default");
        assert_eq!(
            output_style_from_settings(r#"{"language":"french"}"#).unwrap(),
            "default"
        );
        assert_eq!(output_style_from_settings(r#"{"outputStyle":""}"#).unwrap(), "default");
        assert_eq!(output_style_from_settings(r#"{"outputStyle":123}"#).unwrap(), "default");
        // A real value round-trips verbatim (the CLI does not normalise casing).
        assert_eq!(
            output_style_from_settings(r#"{"outputStyle":"Explanatory"}"#).unwrap(),
            "Explanatory"
        );
    }

    #[test]
    fn output_style_from_settings_errors_on_malformed_document() {
        // A genuinely broken settings.json surfaces as an error, never a silent "default"
        // — the CLI would refuse it too, so masking it would only mislead the user.
        assert!(output_style_from_settings("{ not json").is_err());
    }

    #[test]
    fn extract_pin_reads_git_subdir_sha_and_version() {
        // A git-subdir entry pins a sha; no top-level version.
        let git = serde_json::json!({
            "name": "railway",
            "source": { "source": "git-subdir", "url": "x", "ref": "main", "sha": "aa1e055b" }
        });
        assert_eq!(
            extract_pin(&git),
            MarketplacePin { sha: Some("aa1e055b".into()), version: None }
        );
        // A path source carries a top-level version, no sha.
        let path = serde_json::json!({ "name": "swift-lsp", "version": "1.0.0", "source": "./plugins/swift-lsp" });
        assert_eq!(
            extract_pin(&path),
            MarketplacePin { sha: None, version: Some("1.0.0".into()) }
        );
        // A bare-url source with neither → unknown (never a false positive downstream).
        let bare = serde_json::json!({ "name": "tosse-workflow", "source": { "source": "url", "url": "x" } });
        assert_eq!(extract_pin(&bare), MarketplacePin::default());
    }

    #[test]
    fn compute_update_needs_a_provable_version_change_not_just_a_new_commit() {
        // Same sha → nothing to fetch, whatever the versions say.
        let pin = MarketplacePin { sha: Some("abc".into()), version: Some("1.0.0".into()) };
        assert_eq!(compute_update(Some("abc"), Some("1.0.0"), Some(&pin)), UpdateState::none());

        // REGRESSION (railway): shas differ, SAME version → NOT an update. The CLI
        // decides by version and answers "already at the latest version", so a badge
        // here could never be cleared by the button it offers.
        let pin = MarketplacePin { sha: Some("def".into()), version: Some("1.0.0".into()) };
        assert_eq!(compute_update(Some("abc"), Some("1.0.0"), Some(&pin)), UpdateState::none());

        // Shas differ AND a target version is known → a proven, actionable update.
        let pin = MarketplacePin { sha: Some("def".into()), version: Some("1.1.0".into()) };
        assert_eq!(
            compute_update(Some("abc"), Some("1.0.0"), Some(&pin)),
            UpdateState::available("1.1.0")
        );

        // REGRESSION (railway, real shape): shas differ and the catalogue carries NO
        // version → UNPROVEN. Reporting "no update" here would hide every real release
        // of the ~225 sha-only entries of the official marketplace; reporting one would
        // resurrect the badge the CLI refuses to clear.
        let no_ver = MarketplacePin { sha: Some("c8b14877".into()), version: None };
        assert_eq!(
            compute_update(Some("191601b4"), Some("1.3.6"), Some(&no_ver)),
            UpdateState::unproven()
        );
    }

    #[test]
    fn compute_update_tolerates_abbreviated_marketplace_sha() {
        let full = "aa1e055b2c3d4e5f60718293a4b5c6d7e8f90123";
        // The marketplace pins an ABBREVIATED sha of the same commit → not an update.
        let pin = MarketplacePin { sha: Some("aa1e055".into()), version: None };
        assert_eq!(compute_update(Some(full), None, Some(&pin)), UpdateState::none());
        // A DIFFERENT abbreviated sha with no resolvable version → unproven, not a claim.
        let other = MarketplacePin { sha: Some("bbbbbbb".into()), version: None };
        assert_eq!(compute_update(Some(full), None, Some(&other)), UpdateState::unproven());
        // Guard: a too-short (<7) prefix is NOT treated as equal (avoids coincidences).
        assert!(!sha_eq(full, "aa1e0"));
        assert!(sha_eq(full, "aa1e055b"));
        assert!(sha_eq("aa1e055b", full));
    }

    #[test]
    fn compute_update_falls_back_to_versions_and_never_guesses() {
        // No installed sha (path source): a pure version comparison decides.
        let pin = MarketplacePin { sha: None, version: Some("2.0.0".into()) };
        assert_eq!(
            compute_update(None, Some("1.0.0"), Some(&pin)),
            UpdateState::available("2.0.0")
        );
        assert_eq!(compute_update(None, Some("2.0.0"), Some(&pin)), UpdateState::none());
        // No marketplace pin at all, or no overlapping fields → never an update.
        assert_eq!(compute_update(Some("abc"), Some("1.0.0"), None), UpdateState::none());
        let empty = MarketplacePin::default();
        assert_eq!(compute_update(Some("abc"), Some("1.0.0"), Some(&empty)), UpdateState::none());
        // Installed has only a sha, marketplace only a version → can't compare → none.
        let ver_only = MarketplacePin { sha: None, version: Some("1.1.0".into()) };
        assert_eq!(compute_update(Some("abc"), None, Some(&ver_only)), UpdateState::none());
    }

    #[test]
    fn apply_marketplace_auto_update_sets_flag_seeding_source_and_preserving_order() {
        // Existing entry (no source seeding, no clobber) — order + siblings intact.
        let before = r#"{
  "language": "french",
  "extraKnownMarketplaces": {
    "mkt-a": { "source": { "source": "github", "repo": "o/a" } }
  },
  "voice": { "enabled": true }
}"#;
        let after = apply_marketplace_auto_update(before, "mkt-a", true, None).unwrap();
        let lang = after.find("\"language\"").unwrap();
        let mkts = after.find("\"extraKnownMarketplaces\"").unwrap();
        let voice = after.find("\"voice\"").unwrap();
        assert!(lang < mkts && mkts < voice, "top-level key order preserved");
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["extraKnownMarketplaces"]["mkt-a"]["autoUpdate"], true);
        assert_eq!(v["extraKnownMarketplaces"]["mkt-a"]["source"]["repo"], "o/a", "source untouched");
        assert_eq!(v["voice"]["enabled"], true);
    }

    #[test]
    fn apply_marketplace_auto_update_creates_entry_with_seeded_source() {
        // Absent marketplace → entry created carrying the passed source.
        let src = serde_json::json!({ "source": "github", "repo": "o/new" });
        let after = apply_marketplace_auto_update("{}", "mkt-new", false, Some(src)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["extraKnownMarketplaces"]["mkt-new"]["autoUpdate"], false);
        assert_eq!(v["extraKnownMarketplaces"]["mkt-new"]["source"]["repo"], "o/new");
    }

    #[test]
    fn apply_all_marketplaces_auto_update_sets_every_listed_marketplace() {
        let before = r#"{"extraKnownMarketplaces":{"a":{"source":{"repo":"o/a"},"autoUpdate":false}}}"#;
        let mkts = vec![
            ("a".to_string(), Some(serde_json::json!({ "repo": "o/a" }))),
            ("b".to_string(), Some(serde_json::json!({ "repo": "o/b" }))),
        ];
        let after = apply_all_marketplaces_auto_update(before, &mkts, true).unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["extraKnownMarketplaces"]["a"]["autoUpdate"], true, "existing flipped");
        assert_eq!(v["extraKnownMarketplaces"]["b"]["autoUpdate"], true, "new added");
        assert_eq!(v["extraKnownMarketplaces"]["b"]["source"]["repo"], "o/b", "new carries source");
    }

    #[test]
    fn apply_claude_auto_update_sets_and_clears_the_disable_flag() {
        // OFF → env.DISABLE_AUTOUPDATER = "1", sibling keys preserved.
        let after = apply_claude_auto_update(r#"{"theme":"auto"}"#, false).unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert_eq!(v["env"]["DISABLE_AUTOUPDATER"], "1");
        assert_eq!(v["theme"], "auto", "unrelated key preserved");

        // ON → key removed AND the now-empty env pruned.
        let after2 = apply_claude_auto_update(&after, true).unwrap();
        let v2: serde_json::Value = serde_json::from_str(&after2).unwrap();
        assert!(v2.get("env").is_none(), "emptied env is pruned");
        assert_eq!(v2["theme"], "auto");
    }

    #[test]
    fn apply_claude_auto_update_keeps_other_env_keys_when_enabling() {
        // Enabling removes only DISABLE_AUTOUPDATER, never a sibling env var, and keeps env.
        let before = r#"{"env":{"FOO":"bar","DISABLE_AUTOUPDATER":"1"}}"#;
        let after = apply_claude_auto_update(before, true).unwrap();
        let v: serde_json::Value = serde_json::from_str(&after).unwrap();
        assert!(v["env"].get("DISABLE_AUTOUPDATER").is_none());
        assert_eq!(v["env"]["FOO"], "bar", "unrelated env var kept → env not pruned");
    }

    #[test]
    fn display_source_prefers_repo_then_url_then_kind() {
        assert_eq!(
            display_source(Some(&serde_json::json!({ "source": "github", "repo": "o/r" }))),
            "o/r"
        );
        assert_eq!(
            display_source(Some(&serde_json::json!({ "source": "url", "url": "https://x/y.git" }))),
            "https://x/y.git"
        );
        assert_eq!(display_source(Some(&serde_json::json!({ "source": "local" }))), "local");
        assert_eq!(display_source(None), "");
    }

    #[test]
    fn mcp_info_redacts_url_and_omits_args() {
        let raw = McpRaw {
            transport: Some("http".into()),
            command: None,
            url: Some("https://h/mcp?k=secret".into()),
        };
        let info = mcp_info("srv", &raw, ExtScope::Plugin, Some("p@m"), true);
        assert_eq!(info.url.as_deref(), Some("https://h/mcp"));
        assert_eq!(info.source.as_deref(), Some("p@m"));
        assert!(info.enabled);
    }

    /// REGRESSION: a plugin manifest may redirect where its skills/agents/commands
    /// live, including to the plugin ROOT (`"skills": "."`). Hardcoding
    /// `<install>/skills` reported 0 skills for such a plugin while the CLI loaded
    /// them fine.
    #[test]
    fn contribution_dirs_honour_the_manifest_and_default_without_one() {
        let root = Path::new("/p");
        let j = |v: serde_json::Value| v;

        // No declaration → the conventional subdirectory (both policies).
        assert_eq!(contribution_dirs(root, None, "skills", true), vec![root.join("skills")]);
        assert_eq!(contribution_dirs(root, None, "agents", false), vec![root.join("agents")]);

        // agents/commands: a declaration REPLACES the conventional folder (CLI parity).
        let one = j(serde_json::json!("lib/agents"));
        assert_eq!(
            contribution_dirs(root, Some(&one), "agents", false),
            vec![root.join("lib/agents")]
        );

        // skills: a declaration is ADDITIONAL — `skills/` is still loaded by the CLI,
        // so hiding it behind the declared path would under-report all over again.
        let extra = j(serde_json::json!("extra/skills"));
        assert_eq!(
            contribution_dirs(root, Some(&extra), "skills", true),
            vec![root.join("skills"), root.join("extra/skills")]
        );
        // …and the default is never listed twice when it is also declared.
        let dup = j(serde_json::json!(["skills", "extra/skills"]));
        assert_eq!(
            contribution_dirs(root, Some(&dup), "skills", true),
            vec![root.join("skills"), root.join("extra/skills")]
        );

        // "." (and "./") mean the plugin root itself, NOT a "." subdirectory.
        for spelling in [".", "./", "./."] {
            let at_root = j(serde_json::json!(spelling));
            assert_eq!(
                contribution_dirs(root, Some(&at_root), "agents", false),
                vec![root.to_path_buf()],
                "{spelling} should resolve to the plugin root"
            );
        }

        // The object form of `commands` is legal and must be understood, not rejected.
        let obj = j(serde_json::json!({ "deploy": { "source": "./commands/deploy.md" } }));
        assert_eq!(
            contribution_dirs(root, Some(&obj), "commands", false),
            vec![root.join("commands/deploy.md")]
        );

        // A shape we do not understand degrades to "no declaration", never to a panic.
        let junk = j(serde_json::json!({ "recursive": true }));
        assert_eq!(
            contribution_dirs(root, Some(&junk), "skills", true),
            vec![root.join("skills")]
        );
    }

    /// SECURITY: declared paths come from a third-party plugin's manifest. An absolute
    /// path would make `Path::join` drop the install dir entirely, and `..` would climb
    /// out — either would point the scanner at arbitrary files (`~/.claude/.credentials.json`
    /// sits a few levels up from a plugin cache dir) and publish them as "contributions".
    #[test]
    fn contribution_dirs_refuse_to_escape_the_install_dir() {
        let root = Path::new("/p/cache/mkt/plug/1.0.0");
        for escape in [
            "/etc",
            "/Users/me/.claude/.credentials.json",
            "../../../../.credentials.json",
            "..",
            "skills/../../..",
        ] {
            let v = serde_json::json!(escape);
            // agents: replace policy → an escaping declaration leaves NOTHING to scan.
            assert!(
                contribution_dirs(root, Some(&v), "agents", false).is_empty(),
                "{escape} must be rejected, not resolved"
            );
            // skills: additive → only the conventional folder survives.
            assert_eq!(
                contribution_dirs(root, Some(&v), "skills", true),
                vec![root.join("skills")],
                "{escape} must not add a scan target"
            );
        }

        // A legitimate nested path still resolves.
        let ok = serde_json::json!("pkg/skills");
        assert_eq!(
            contribution_dirs(root, Some(&ok), "agents", false),
            vec![root.join("pkg/skills")]
        );
    }

    /// REGRESSION: an unrecognised contribution shape must not take the WHOLE manifest
    /// down. `commands` has a legal object form; with strictly-typed fields serde fails
    /// the entire struct and `read_json(…).ok()` swallows it, so the plugin silently
    /// loses its name, description and version.
    #[test]
    fn a_manifest_with_an_object_commands_field_still_yields_name_and_version() {
        let raw = r#"{
            "name": "deployer",
            "description": "Ships things",
            "version": "2.1.0",
            "commands": { "deploy": { "source": "./commands/deploy.md" } }
        }"#;
        let m: PluginManifest = serde_json::from_str(raw).expect("object commands must parse");
        assert_eq!(m.name.as_deref(), Some("deployer"));
        assert_eq!(m.version.as_deref(), Some("2.1.0"));
        assert_eq!(m.description.as_deref(), Some("Ships things"));

        // Even a shape nobody anticipated leaves the identity fields intact.
        let weird = r#"{"name":"x","version":"1.0.0","skills":{"path":"./s","recursive":true}}"#;
        let m: PluginManifest = serde_json::from_str(weird).expect("unknown shape must parse");
        assert_eq!(m.name.as_deref(), Some("x"));
        assert_eq!(m.version.as_deref(), Some("1.0.0"));
    }

    /// REGRESSION: a `SKILL.md` directly inside the scanned directory IS a skill —
    /// the single-skill layout a root-pointing manifest produces. Requiring a
    /// subdirectory skipped it silently.
    #[test]
    fn scan_skills_accepts_a_skill_md_at_the_scanned_root() {
        let dir = std::env::temp_dir().join(format!("tosse-skills-{}", std::process::id()));
        let nested = dir.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(dir.join("SKILL.md"), "---\nname: at-root\n---\nbody").unwrap();
        std::fs::write(nested.join("SKILL.md"), "---\nname: nested-one\n---\nbody").unwrap();

        let found = scan_skills(&dir, ExtScope::Plugin, Some("p@m"));
        let names: Vec<_> = found.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"at-root"), "root SKILL.md must be found: {names:?}");
        assert!(names.contains(&"nested-one"), "nested skills still found: {names:?}");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// REGRESSION: a manifest may list individual FILES, not a directory — real
    /// plugins on this machine do (`"agents": ["./agents/a.md", "./agents/b.md"]`,
    /// `"commands": [...]`). Honouring the manifest naively (scanning each entry as a
    /// directory) would report 0 agents for exactly those plugins, which is WORSE
    /// than the hardcoded path it replaced.
    #[test]
    fn scanners_accept_a_manifest_path_that_names_a_file() {
        let dir = std::env::temp_dir().join(format!("tosse-files-{}", std::process::id()));
        let agents = dir.join("agents");
        std::fs::create_dir_all(&agents).unwrap();
        std::fs::write(agents.join("one.md"), "---\nname: solo-agent\n---\nbody").unwrap();
        std::fs::write(agents.join("two.md"), "---\nname: other-agent\n---\nbody").unwrap();
        std::fs::write(agents.join("notes.txt"), "not an agent").unwrap();

        // A file-valued entry contributes exactly that agent.
        let one = scan_agents(&agents.join("one.md"), ExtScope::Plugin, Some("p@m"));
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].name, "solo-agent");

        // A non-markdown path contributes nothing rather than erroring.
        assert!(scan_agents(&agents.join("notes.txt"), ExtScope::Plugin, None).is_empty());

        // A directory-valued entry still scans the whole directory.
        assert_eq!(scan_agents(&agents, ExtScope::Plugin, None).len(), 2);

        // Command counting follows the same rule.
        assert_eq!(count_markdown(&agents.join("one.md")), 1);
        assert_eq!(count_markdown(&agents.join("notes.txt")), 0);
        assert_eq!(count_markdown(&agents), 2);

        std::fs::remove_dir_all(&dir).ok();
    }

    fn synced_fixture(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("tosse-synced-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// The bucket the CLI marks wins; a lone bucket needs no marker; several unmarked
    /// buckets are ambiguous (never guess another account's plugins).
    #[test]
    fn synced_bucket_follows_the_marker_then_a_lone_folder() {
        let root = synced_fixture("bucket");
        std::fs::create_dir_all(root.join("org_a")).unwrap();
        assert_eq!(synced_bucket(&root), Some(root.join("org_a")));
        std::fs::create_dir_all(root.join("org_b")).unwrap();
        assert_eq!(synced_bucket(&root), None, "two buckets, no marker");
        std::fs::write(root.join(".bucket-org_b"), "").unwrap();
        assert_eq!(synced_bucket(&root), Some(root.join("org_b")));
        std::fs::remove_dir_all(&root).ok();
    }

    /// REGRESSION: plugins added in the Claude app live in `plugins/synced/`, not in
    /// installed_plugins.json — they and their skills / MCP were invisible. The folder of
    /// a later generation (`~g2`) is the one the CLI loads; the display name of the
    /// marketplace comes from `.marketplaces.json`; a folder escaping the bucket is ignored.
    #[test]
    fn synced_plugins_read_the_manifest_generations_and_marketplace_names() {
        let root = synced_fixture("plugins");
        let b = root.join("org_acct");
        std::fs::create_dir_all(b.join("uuid-1/.claude-plugin")).unwrap();
        std::fs::create_dir_all(b.join("uuid-1/skills/brief")).unwrap();
        std::fs::write(b.join("uuid-1/.claude-plugin/plugin.json"), r#"{"name":"legal","version":"1.3.0"}"#).unwrap();
        std::fs::write(b.join("uuid-1/skills/brief/SKILL.md"), "---\nname: brief\n---\nbody").unwrap();
        std::fs::write(b.join("uuid-1/.mcp.json"), r#"{"mcpServers":{"egnyte":{"type":"http","url":"https://x.example/mcp?k=s"}}}"#).unwrap();
        // Two generations: the manifest says 2 → the ~g2 folder.
        std::fs::create_dir_all(b.join("trip")).unwrap();
        std::fs::write(b.join("trip/plugin.json"), r#"{"name":"trip-old"}"#).unwrap();
        std::fs::create_dir_all(b.join("trip~g2")).unwrap();
        std::fs::write(b.join("trip~g2/plugin.json"), r#"{"name":"trip"}"#).unwrap();
        std::fs::write(
            b.join("manifest.json"),
            r#"{"plugins":[
                {"name":"uuid-1","marketplaceName":"anthropic-plugin-directory"},
                {"name":"trip","marketplaceName":"My Uploads","generation":2},
                {"name":"../escape","marketplaceName":"x"},
                {"name":42}
            ]}"#,
        )
        .unwrap();
        std::fs::write(
            b.join(".marketplaces.json"),
            r#"{"rows":[{"name":"anthropic-plugin-directory","display_name":"Anthropic Directory"},{"name":"My Uploads"}]}"#,
        )
        .unwrap();

        let found = synced_plugins(&root);
        let ids: Vec<String> = found.iter().map(SyncedPlugin::id).collect();
        assert_eq!(ids, ["legal@synced", "trip@synced"]);
        assert_eq!(found[0].marketplace, "Anthropic Directory");
        assert_eq!(found[1].marketplace, "My Uploads");
        assert_eq!(found[1].dir, b.join("trip~g2"));

        let c = plugin_dir_contents(&found[0].dir, &found[0].manifest, &found[0].id());
        assert_eq!(c.skills.len(), 1);
        assert_eq!(c.skills[0].source.as_deref(), Some("legal@synced"));
        assert_eq!(c.mcp_servers[0].name, "egnyte");
        assert_eq!(c.mcp_servers[0].url.as_deref(), Some("https://x.example/mcp"), "query stripped");
        std::fs::remove_dir_all(&root).ok();
    }

    /// Skills synced from claude.ai are found, and only the latest generation of each.
    #[test]
    fn synced_skills_keep_the_latest_generation() {
        let root = synced_fixture("skills");
        let b = root.join("org_acct");
        for (dir, name) in [("pdf", "pdf"), ("docx", "docx"), ("docx~g2", "docx")] {
            std::fs::create_dir_all(b.join(dir)).unwrap();
            std::fs::write(b.join(dir).join("SKILL.md"), format!("---\nname: {name}\n---\nbody")).unwrap();
        }
        let skills = synced_skills(&root);
        let got: Vec<(String, bool)> =
            skills.iter().map(|s| (s.name.clone(), s.path.contains("~g2"))).collect();
        assert_eq!(got, [("docx".to_string(), true), ("pdf".to_string(), false)]);
        assert!(skills.iter().all(|s| s.scope == ExtScope::Account));
        std::fs::remove_dir_all(&root).ok();
    }

    /// Smoke test against the real `~/.claude` of the machine running it. Ignored
    /// by default (touches the home dir) — run with `--ignored`. Mirrors the
    /// live/FS test policy of the git & supervisor modules.
    #[test]
    #[ignore]
    fn list_extensions_reads_real_config() {
        let snap = list_extensions(&std::env::var("HOME").unwrap());
        eprintln!(
            "mcp={} plugins={} skills={} agents={} plugin_state_trusted={}",
            snap.mcp_servers.len(),
            snap.plugins.len(),
            snap.skills.len(),
            snap.agents.len(),
            snap.plugin_state_trusted
        );
    }
}
