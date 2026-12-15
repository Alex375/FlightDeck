//! Control channel (subtask 2).
//!
//! The control channel multiplexes `control_request` / `control_response`
//! JSON-lines over the *same* stdio stream as the conversation (spec §4). It is
//! bidirectional:
//!   - **outbound** (we → CLI): `initialize`, `interrupt`, `set_permission_mode`,
//!     `set_model`, `apply_flag_settings` (effort + ultracode), `get_settings`.
//!   - **inbound** (CLI → we): `can_use_tool` (a permission prompt), `elicitation`
//!     (an MCP server asking the user for input), `mcp_message` (traffic for an SDK
//!     MCP server we host), plus other subtypes we do not support yet and answer with
//!     an error.
//!
//! This module owns the wire shapes and the (de)serialization. The correlation
//! tables and the decision policy live in [`super::session`].

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use specta::Type;

use super::model::{
    LiveModel, LoadedAgent, LoadedPlugin, McpAuthResult, McpServerLive, McpToolInfo,
    RemoteControlState, RewindFilesResult, SendNowOutcome, SessionOverrides, SlashCommand,
};

/// Permission mode, switched at runtime via `set_permission_mode` (spec §4.5).
/// The wire tokens are exactly these camelCase strings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PermissionMode {
    AcceptEdits,
    Auto,
    BypassPermissions,
    Default,
    DontAsk,
    Plan,
}

impl PermissionMode {
    /// The exact camelCase wire token (matches the serde rename). Infallible, so
    /// callers never fall back to an empty string on a serialisation hiccup.
    pub fn as_wire(self) -> &'static str {
        match self {
            PermissionMode::AcceptEdits => "acceptEdits",
            PermissionMode::Auto => "auto",
            PermissionMode::BypassPermissions => "bypassPermissions",
            PermissionMode::Default => "default",
            PermissionMode::DontAsk => "dontAsk",
            PermissionMode::Plan => "plan",
        }
    }

    /// The mode a wire token names — the inverse of [`Self::as_wire`]. `manual`, the
    /// CLI's newer spelling of `default` (2.1.293 lists it in `--help`; it reports it
    /// back as `default`), maps to [`PermissionMode::Default`]. `None` for anything else.
    pub fn from_wire(token: &str) -> Option<Self> {
        Some(match token {
            "acceptEdits" => PermissionMode::AcceptEdits,
            "auto" => PermissionMode::Auto,
            "bypassPermissions" => PermissionMode::BypassPermissions,
            "default" | "manual" => PermissionMode::Default,
            "dontAsk" => PermissionMode::DontAsk,
            "plan" => PermissionMode::Plan,
            _ => return None,
        })
    }
}

/// A UI decision for a `can_use_tool` prompt (the `answer_permission` command
/// input). Tagged on `behavior` to mirror the protocol's result shape.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
#[serde(tag = "behavior", rename_all = "snake_case")]
pub enum PermissionDecision {
    /// Allow the tool. `updated_input` optionally rewrites the tool input;
    /// `None` echoes the original input unchanged.
    Allow { updated_input: Option<Value> },
    /// Deny the tool with a human-readable reason.
    Deny { message: String },
}

/// Typed inbound `control_request` bodies (the `request` object). Only the
/// subtypes we act on are modeled; everything else falls through to `Unknown`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum InboundControl {
    CanUseTool(CanUseToolReq),
    /// A JSON-RPC message for an SDK MCP server WE host (spec §4.6): the CLI
    /// routes the MCP client traffic of every server advertised in
    /// `initialize.sdkMcpServers` through the control channel. `message` is the
    /// raw JSON-RPC request/notification; the reply must ride a success
    /// `control_response` as `{mcp_response: <JSON-RPC>}` (see
    /// [`mcp_control_response`], dissected from the 2.1.233 binary).
    McpMessage {
        server_name: String,
        message: Value,
    },
    /// An MCP server asks the user for input mid tool call (MCP elicitation): a form
    /// to fill in, or a page to open in the browser. Answered with
    /// [`elicitation_response`]; until then the server's tool call is blocked.
    Elicitation(ElicitationReq),
    #[serde(other)]
    Unknown,
}

/// The `tool_name` an elicitation is surfaced under on the permission channel.
///
/// An elicitation rides the SAME pending-request plumbing as a `can_use_tool` prompt
/// (the attention state, the notification, the Flight Deck card, the voice and remote
/// surfaces all read it from there), so it needs a tool name — and none of the real
/// ones: CLI tools are bare words (`Bash`) and MCP tools are `mcp__<server>__<tool>`.
/// Mirrored by the front's `ELICITATION_TOOL` (`src/agent/elicitation.ts`).
pub const ELICITATION_TOOL_NAME: &str = "McpElicitation";

/// The `elicitation` request payload (claude 2.1.293, dissected from the binary's own
/// schema). Every field is lenient: a request missing its message still deserves an
/// answerable card, not a malformed-request error that cancels the server's call.
#[derive(Debug, Clone, Deserialize)]
pub struct ElicitationReq {
    #[serde(default)]
    pub mcp_server_name: String,
    #[serde(default)]
    pub message: String,
    /// `"form"` or `"url"`. Absent means form (the CLI's own default).
    #[serde(default)]
    pub mode: Option<String>,
    /// URL mode: the page the server wants the user to open.
    #[serde(default)]
    pub url: Option<String>,
    /// URL mode: the id a later `system/elicitation_complete` refers to.
    #[serde(default)]
    pub elicitation_id: Option<String>,
    /// Form mode: the flat JSON Schema of the fields to collect. Absent = a plain
    /// accept / decline confirmation.
    #[serde(default)]
    pub requested_schema: Option<Value>,
    /// Header / label / subtitle from the server's `_meta['anthropic/permissionDisplay']`
    /// (mirror `can_use_tool.title` / `display_name` / `description`).
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

impl ElicitationReq {
    /// The `input` the UI reads the request from (the card renders the form or the
    /// browser step out of it). Mode is resolved here so the front never guesses.
    pub fn ui_input(&self) -> Value {
        json!({
            "server_name": self.mcp_server_name,
            "display_name": self.display_name,
            "message": self.message,
            "mode": if self.mode.as_deref() == Some("url") { "url" } else { "form" },
            "url": self.url,
            "elicitation_id": self.elicitation_id,
            "requested_schema": self.requested_schema,
        })
    }
}

/// The `can_use_tool` permission request payload (spec §5.1, snake_case fields).
#[derive(Debug, Clone, Deserialize)]
pub struct CanUseToolReq {
    pub tool_name: String,
    #[serde(default)]
    pub input: Value,
    #[serde(default)]
    pub permission_suggestions: Value,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub tool_use_id: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub blocked_path: Option<String>,
    #[serde(default)]
    pub decision_reason: Value,
    /// Why the CLI asks (`rule`, `mode`, `classifier`, `safetyCheck`, …) — `rule` = an
    /// `ask` rule from a settings file matched. Decides whether Flight Deck may answer it
    /// on the user's standing "Allow" (see the session's `auto_allow`).
    #[serde(default)]
    pub decision_reason_type: Option<String>,
    /// The tool itself demands a human (an MCP consent step): never answered for them.
    #[serde(default)]
    pub requires_user_interaction: Option<bool>,
}

/// Parse an inbound `control_request` line (already deserialized to a [`Value`]
/// by the transport) into its `request_id` and the typed body.
///
/// Returns `None` only when there is no usable `request_id` (truly
/// unaddressable). The body is a `Result`: `Err` means the `request_id` was
/// fine but the `request` payload failed to type (e.g. a known subtype missing a
/// required field). The caller MUST still answer such a request with an error
/// `control_response` — otherwise the CLI hangs waiting on us. Note that
/// `#[serde(other)]` only catches unknown *subtype values*, never a typing error
/// inside a known variant, which is exactly why this distinction matters.
pub fn parse_inbound_control(v: &Value) -> Option<(String, Result<InboundControl, String>)> {
    let request_id = v.get("request_id")?.as_str()?.to_string();
    let request = v.get("request").cloned().unwrap_or(Value::Null);
    let body = serde_json::from_value::<InboundControl>(request).map_err(|e| e.to_string());
    Some((request_id, body))
}

/// The permission mode the process is RUNNING in, from an `initialize` response
/// (`response.response.current_permission_mode` — verified against 2.1.293). Sent again
/// on an already-initialized process (a remote attach that re-joins a running session),
/// the CLI still answers, with the live mode: the one moment a client learns it without
/// waiting for a turn's `system/init`. `None` on a CLI that does not report it.
pub fn parse_initialize_permission_mode(line: &Value) -> Option<String> {
    line.get("response")?
        .get("response")?
        .get("current_permission_mode")?
        .as_str()
        .map(str::to_string)
}

/// Whether a refused `set_permission_mode` was refused because the process cannot run
/// bypass at all — verbatim from 2.1.293: "Cannot set permission mode to
/// bypassPermissions because the session was not launched with
/// --dangerously-skip-permissions". Matched on the flag name it cites, the stable part.
pub fn is_bypass_unlock_refusal(error: &str) -> bool {
    error.contains("dangerously-skip-permissions")
}

/// Extract the slash-command list from a successful `initialize` control
/// response (spec §4.4). The list lives at `response.response.commands` and each
/// element is `{name, description, argumentHint}` (note the camelCase wire key).
/// Returns `None` for any non-`initialize`-shaped response so the caller can skip
/// it; missing per-command fields default to empty strings.
pub fn parse_initialize_commands(line: &Value) -> Option<Vec<SlashCommand>> {
    let arr = line
        .get("response")?
        .get("response")?
        .get("commands")?
        .as_array()?;
    Some(slash_commands_from_array(arr))
}

/// Extract the sub-agent NAMES the CLI currently knows from a successful `initialize`
/// control response — the same envelope that carries `commands`.
///
/// This is the drift canary's input. A built-in's name (`Explore`, `Plan`) is an
/// undocumented contract: an agent definition file only overrides a built-in while the
/// name still matches, and if Anthropic renames one the override stops applying with no
/// error anywhere — the user simply goes back to paying full price. Comparing our
/// configured names against this list is what turns that silence into a warning.
///
/// Tolerates both wire shapes seen for agent catalogues: bare strings (as `system/init`
/// writes them) and `{name}` objects. Entries without a usable name are skipped.
pub fn parse_initialize_agents(line: &Value) -> Option<Vec<String>> {
    let arr = line.get("response")?.get("response")?.get("agents")?.as_array()?;
    Some(
        arr.iter()
            .filter_map(|a| match a {
                Value::String(s) => Some(s.clone()),
                other => other.get("name")?.as_str().map(str::to_string),
            })
            .collect(),
    )
}

/// Map a raw `plugins` array (`[{name, path, source, version}]`) to the plugins a live
/// session loaded. Shared by `system/init` and the `reload_plugins` response — the
/// `initialize` response does NOT carry one (verified against claude 2.1.286). Drops the
/// CLI's internal plugins (`path: "builtin"`, e.g. `cc-plugin-telemetry@builtin`): they
/// are not extensions the user installed. Entries without a `name` are skipped.
pub fn loaded_plugins_from_array(arr: &[Value]) -> Vec<LoadedPlugin> {
    let text = |p: &Value, k: &str| p.get(k).and_then(Value::as_str).map(str::to_string);
    arr.iter()
        .filter(|p| p.get("path").and_then(Value::as_str) != Some("builtin"))
        .filter_map(|p| {
            Some(LoadedPlugin {
                name: text(p, "name")?,
                id: text(p, "source"),
                version: text(p, "version"),
            })
        })
        .collect()
}

/// The fresh plugin list a `reload_plugins` response carries at
/// `response.response.plugins`. `None` when the response has no such array.
pub fn parse_reload_plugins_plugins(line: &Value) -> Option<Vec<LoadedPlugin>> {
    let arr = line.get("response")?.get("response")?.get("plugins")?.as_array()?;
    Some(loaded_plugins_from_array(arr))
}

/// Map `system/init.skills` (bare strings) to skill names. Tolerates `{name}` objects
/// should the wire grow one; entries without a usable name are skipped.
pub fn loaded_skills_from_array(arr: &[Value]) -> Vec<String> {
    arr.iter()
        .filter_map(|s| match s {
            Value::String(n) => Some(n.clone()),
            other => other.get("name")?.as_str().map(str::to_string),
        })
        .filter(|n| !n.is_empty())
        .collect()
}

/// Map an `agents` array to sub-agents. Both wire shapes are real: `{name, description}`
/// objects (the `initialize` and `reload_plugins` responses — verified on claude 2.1.286)
/// and bare name strings (`system/init`). Entries without a name are skipped.
pub fn loaded_agents_from_array(arr: &[Value]) -> Vec<LoadedAgent> {
    arr.iter()
        .filter_map(|a| match a {
            Value::String(n) => Some(LoadedAgent { name: n.clone(), description: None }),
            other => Some(LoadedAgent {
                name: other.get("name")?.as_str()?.to_string(),
                description: other.get("description").and_then(Value::as_str).map(str::to_string),
            }),
        })
        .filter(|a| !a.name.is_empty())
        .collect()
}

/// The sub-agents an `initialize` or `reload_plugins` response carries at
/// `response.response.agents`, descriptions included. `None` without such an array.
pub fn parse_response_agents(line: &Value) -> Option<Vec<LoadedAgent>> {
    let arr = line.get("response")?.get("response")?.get("agents")?.as_array()?;
    Some(loaded_agents_from_array(arr))
}

/// Re-list `system/init`'s agent NAMES against the last known list: the names are the
/// truth (an agent gone is dropped, a new one added), but `system/init` carries no
/// description — keep the one an earlier response gave for a name still present.
pub fn merge_agent_names(known: Option<&[LoadedAgent]>, names: Vec<LoadedAgent>) -> Vec<LoadedAgent> {
    names
        .into_iter()
        .map(|mut a| {
            if a.description.is_none() {
                a.description = known
                    .and_then(|k| k.iter().find(|p| p.name == a.name))
                    .and_then(|p| p.description.clone());
            }
            a
        })
        .collect()
}

/// Map a raw `commands` array to [`SlashCommand`]s. Shared by the three surfaces
/// that carry the SAME catalogue shape: the `initialize` response, the
/// `reload_plugins` response (which returns a fresh catalogue after a hot-reload),
/// and the `system/commands_changed` push. Entries without a `name` are skipped.
pub fn slash_commands_from_array(arr: &[Value]) -> Vec<SlashCommand> {
    arr.iter()
        .filter_map(|c| {
            let name = c.get("name")?.as_str()?.to_string();
            let description = c
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let argument_hint = c
                .get("argumentHint")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            Some(SlashCommand {
                name,
                description,
                argument_hint,
            })
        })
        .collect()
}

/// A correlated outbound-request acknowledgement (`control_response`). `request_id`
/// echoes the request we sent; `ok` is true for `subtype:"success"`. On failure
/// `error` carries the CLI's message (a plain string, spec §4.1). We MUST read this
/// for our own requests (set_model / apply_flag_settings / set_permission_mode):
/// otherwise a rejection would be a silent failure.
pub struct ControlResponse {
    pub request_id: String,
    pub ok: bool,
    pub error: Option<String>,
}

/// Parse the outer envelope of any `control_response` into its correlation key and
/// success/error. Returns `None` when there is no nested `request_id` (so it can't
/// be matched to an outbound request).
pub fn parse_control_response(line: &Value) -> Option<ControlResponse> {
    let resp = line.get("response")?;
    let request_id = resp.get("request_id")?.as_str()?.to_string();
    let ok = resp.get("subtype").and_then(Value::as_str) == Some("success");
    let error = resp.get("error").and_then(Value::as_str).map(str::to_string);
    Some(ControlResponse { request_id, ok, error })
}

/// The live applied settings carried by a successful `get_settings` response
/// (`response.response.applied = {model, effort, ultracode}`). Each field is
/// optional — the CLI may omit one. This is the authoritative live read-back.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AppliedSettings {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub ultracode: Option<bool>,
    /// Whether the session's settings ASK for ultracode (`ultracodeRequested`), whatever
    /// the CLI then makes of it. With `ultracode_available` false, a request the CLI
    /// accepted but will not run — verified against claude 2.1.285.
    pub ultracode_requested: Option<bool>,
    /// Whether ultracode can run at all right now (`ultracodeAvailable`): workflows
    /// enabled (not turned off by a setting, an env var or an organization policy) AND a
    /// model that takes `xhigh`. `applied.ultracode` is `requested && available`.
    pub ultracode_available: Option<bool>,
}

/// Parse the `applied` block out of a `get_settings` control response. Returns
/// `None` when there is no `applied` object (e.g. a non-`get_settings` response).
pub fn parse_get_settings_applied(line: &Value) -> Option<AppliedSettings> {
    let applied = line.get("response")?.get("response")?.get("applied")?;
    Some(AppliedSettings {
        model: applied.get("model").and_then(Value::as_str).map(str::to_string),
        effort: applied.get("effort").and_then(Value::as_str).map(str::to_string),
        ultracode: applied.get("ultracode").and_then(Value::as_bool),
        ultracode_requested: applied.get("ultracodeRequested").and_then(Value::as_bool),
        ultracode_available: applied.get("ultracodeAvailable").and_then(Value::as_bool),
    })
}

/// The effective mode echoed by a successful `set_permission_mode` ack
/// (`response.response.mode`). The CLI confirms the mode it ACTUALLY applied, which
/// can differ from what we asked (e.g. `manual` comes back as `default`). A switch to
/// `bypassPermissions` on a process launched without the unlock is not downgraded: it
/// is REFUSED with an error ack (see [`is_bypass_unlock_refusal`]). `None` if absent.
pub fn parse_set_permission_mode_ack(line: &Value) -> Option<String> {
    line.get("response")?
        .get("response")?
        .get("mode")?
        .as_str()
        .map(str::to_string)
}

/// Wrap a `request` body into a full `control_request` envelope (spec §4.1).
fn control_request(request_id: &str, request: Value) -> Value {
    json!({ "request_id": request_id, "type": "control_request", "request": request })
}

/// `initialize` — sent fire-and-forget at session start (spec §4.4). Minimal
/// body, plus the SDK MCP servers we host (`sdkMcpServers` is an array of
/// NAMES — the CLI registers each as a `{type:"sdk"}` server and then drives
/// the MCP handshake through inbound `mcp_message` control requests; verified
/// against the 2.1.233 binary, which rejects anything but an array of strings).
/// The field is OMITTED when empty, keeping the wire identical to the pre-MCP
/// client for sessions that don't expose app control. No hooks / dialogs yet.
pub fn initialize_request(request_id: &str, sdk_mcp_servers: &[&str]) -> Value {
    control_request(request_id, initialize_body(sdk_mcp_servers))
}

fn initialize_body(sdk_mcp_servers: &[&str]) -> Value {
    let mut body = json!({ "subtype": "initialize" });
    if !sdk_mcp_servers.is_empty() {
        body["sdkMcpServers"] = json!(sdk_mcp_servers);
    }
    body
}

/// [`initialize_request`] for a conversation's own session. It may also opt in to
/// `promptSuggestions`: the binary then emits a `prompt_suggestion` line after each turn
/// (verified live against 2.1.286). Omitted when off, like `sdkMcpServers`.
///
/// It always declares `perTaskStopAffordance`: a conversation renders a stop button
/// per background task (the Bash / Monitor / Workflow / Agent bars, wired to
/// [`stop_task_request`]). With it, an `interrupt` aborts only the turn and spares
/// running background agents / workflows. Without it the binary fails closed and the
/// Stop button also kills them (live-verified on 2.1.286 by
/// `live_interrupt_spares_background_tasks`). The option exists since 2.1.278 at the
/// latest; the handler reads named fields only, so an older binary just skips it.
/// Only the FIRST `initialize` a process receives counts, so a re-attach to a
/// `flightdeckd` session keeps whatever the first client declared. The one-shot probes
/// above keep the minimal body — they never interrupt anything.
pub fn session_initialize_request(
    request_id: &str,
    sdk_mcp_servers: &[&str],
    prompt_suggestions: bool,
) -> Value {
    let mut body = initialize_body(sdk_mcp_servers);
    body["perTaskStopAffordance"] = json!(true);
    if prompt_suggestions {
        body["promptSuggestions"] = json!(true);
    }
    control_request(request_id, body)
}

/// `set_prompt_suggestions_paused` (@internal) — stop (or resume) generating prompt
/// suggestions while the conversation's composer is off screen. One boolean in the CLI
/// process: a respawned or resumed session starts unpaused, so it must be re-sent.
/// ⚠️ Acked with an empty success, but verified live (2.1.286) that a build whose server
/// gate is off keeps generating — best effort, never a cost guarantee. An older CLI
/// answers an unknown-subtype error.
pub fn set_prompt_suggestions_paused_request(request_id: &str, paused: bool) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "set_prompt_suggestions_paused", "paused": paused }),
    )
}

/// `interrupt` — stop the current turn without killing the process (spec §2.4). Running
/// background agents / workflows survive it only because the session declared
/// `perTaskStopAffordance` (see [`session_initialize_request`]).
pub fn interrupt_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "interrupt" }))
}

/// `stop_task` — stop ONE background task (a `run_in_background` Bash / Monitor /
/// sub-agent) by its `task_id`, without touching the rest of the session. The task
/// then transitions to `stopped` via the normal `task_*` lifecycle (a
/// `task_updated`/`task_notification` we ingest as usual). Cross-checked against the
/// official VS Code extension SDK transport (`stopTask(id) → request({subtype:
/// "stop_task", task_id})`) — the wire subtype is `stop_task` (NOT `task_stop`),
/// verified verbatim in `extension.js` of the installed extension (2.1.179 & 2.1.181).
pub fn stop_task_request(request_id: &str, task_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "stop_task", "task_id": task_id }))
}

/// `set_permission_mode` — switch the permission mode mid-session (spec §4.5).
pub fn set_permission_mode_request(request_id: &str, mode: PermissionMode) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "set_permission_mode", "mode": mode }),
    )
}

/// `set_model` — switch the active model mid-session (spec §4.5, sibling of
/// `set_permission_mode`). `model` is a CLI model id/alias passed verbatim
/// (e.g. "opus", "sonnet", "haiku", "default"). Cross-checked against the
/// official extension SDK transport (`{subtype:"set_model", model}`).
pub fn set_model_request(request_id: &str, model: &str) -> Value {
    control_request(request_id, json!({ "subtype": "set_model", "model": model }))
}

/// The reasoning-effort levels the CLI's `apply_flag_settings{effortLevel}` runtime
/// control accepts. Verified against the binary (2.1.187, `gD =
/// ["low","medium","high","xhigh","max"]`) AND live: spawning Opus 4.8 / Sonnet 4.6,
/// sending `apply_flag_settings{effortLevel:"max"}`, then `get_settings`, reads back
/// `effort:"max"` — while a bogus value (`"banana"`) is silently swallowed. So a
/// `success` ack still does NOT prove a value was applied; this list is the coarse
/// "known wire value" guard and the read-back via [`get_settings_request`] is the
/// authority. HISTORY: up to 2.1.186 `"max"` was a `--effort` SPAWN-flag alias only
/// and the runtime control swallowed it; 2.1.187 promoted it to a real runtime level
/// (top tier, above `xhigh` — xhigh is "just below maximum"). WHICH levels a model
/// accepts is per-model (e.g. legacy Sonnet 4.6 took `max` but NOT `xhigh`); that gating is
/// the front-end gauge's job ([`effortLevelsForModel`] in `EffortGauge.tsx`), not
/// this list. `"ultracode"` is still a SEPARATE boolean flag (see
/// [`set_ultracode_request`]), never an effort value.
pub const VALID_EFFORT_LEVELS: [&str; 5] = ["low", "medium", "high", "xhigh", "max"];

/// Whether `level` is a valid runtime `effortLevel` (see [`VALID_EFFORT_LEVELS`]).
pub fn is_valid_effort_level(level: &str) -> bool {
    VALID_EFFORT_LEVELS.contains(&level)
}

/// The permission mode a spawn may ask for. `bypassPermissions` is allowed only on a
/// process spawned with `--allow-dangerously-skip-permissions`
/// ([`SpawnConfig::allow_bypass_permissions`](crate::supervisor::SpawnConfig), the
/// user's opt-in); otherwise it is demoted to `default` HERE, up front. ⚠️ This is a
/// gate, not a nicety: claude 2.1.293 launched with `--permission-mode
/// bypassPermissions` RUNS in bypass even without the unlock flag (`initialize` reports
/// `current_permission_mode: "bypassPermissions"`) — it only refuses a later RUNTIME
/// switch to bypass on a process launched without it. Demoting here keeps the mode we
/// spawn with, the mode we seed the UI with (`InitialControls`) and the mode the CLI
/// reports in agreement, and keeps bypass behind the opt-in. Remote spawns carry the
/// same argv to the server's daemon, so the rule holds there too.
///
/// Only `bypassPermissions` is demoted: it is the only mode the UI can select that the
/// flag gates. Every other mode passes through untouched.
pub fn permission_mode_for_spawn(mode: &str, allow_bypass: bool) -> &str {
    if !allow_bypass && mode == PermissionMode::BypassPermissions.as_wire() {
        PermissionMode::Default.as_wire()
    } else {
        mode
    }
}

/// `apply_flag_settings` — push a session flag/setting change. Used here to set the
/// reasoning effort level (one of [`VALID_EFFORT_LEVELS`]). Mirrors the extension
/// SDK (`{subtype:"apply_flag_settings", settings:{effortLevel}}`). Callers MUST
/// validate `level` first ([`is_valid_effort_level`]): the CLI swallows an invalid
/// value silently, so an unvalidated send would no-op without any error.
///
/// `keep_ultracode` re-asserts `ultracode:true` IN THE SAME request. ⚠️ Load-bearing:
/// an `effortLevel` that MOVES the effort, sent alone, still switches ultracode off —
/// even on 2.1.286, where ultracode otherwise stands at any effort. Sent together, the
/// CLI sets the effort and keeps ultracode on (verified live: `{effortLevel:"high"}`
/// alone reads back `ultracode:false`; `{effortLevel:"high", ultracode:true}` reads back
/// `effort:"high", ultracode:true`). The CLI's own `/effort` re-asserts it the same way.
pub fn set_effort_level_request(request_id: &str, level: &str, keep_ultracode: bool) -> Value {
    let mut settings = json!({ "effortLevel": level });
    if keep_ultracode {
        settings["ultracode"] = Value::Bool(true);
    }
    control_request(
        request_id,
        json!({ "subtype": "apply_flag_settings", "settings": settings }),
    )
}

/// `apply_flag_settings` toggling the **ultracode** flag (standing dynamic-workflow
/// orchestration). The CLI models this as a boolean flag of its own, not an
/// `effortLevel` value — and since 2.1.284 it is independent of the effort: it no
/// longer forces `xhigh` and stays on at any level (a `/effort` toggle in the CLI, an
/// on/off switch under the effort slider in VS Code). Enabling sends `{ultracode:true}`;
/// disabling sends `{ultracode:null}` — `null` deletes the key, which is exactly how the
/// extension turns it off (NOT `false`). It only RUNS with workflows enabled and a model
/// that takes `xhigh` (`get_settings.applied.ultracodeAvailable`); otherwise the CLI
/// accepts the request without running it. Verified live against the binary (2.1.286).
pub fn set_ultracode_request(request_id: &str, on: bool) -> Value {
    let value = if on { Value::Bool(true) } else { Value::Null };
    control_request(
        request_id,
        json!({ "subtype": "apply_flag_settings", "settings": { "ultracode": value } }),
    )
}

/// `get_settings` — query the session's live applied settings. The response carries
/// `response.response.applied = {model, effort, ultracode}` — the ONLY reliable live
/// source of the effort level (it is absent from `system/init`) and the
/// authoritative read-back after any change, since the CLI silently coerces invalid
/// values. Verified live against the binary.
pub fn get_settings_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "get_settings" }))
}

/// A brevity instruction appended to the description we hand the binary. The
/// `generate_session_title` control request exposes NO length/format knob — it only
/// takes `description` + `persist`, and the binary's internal model tends to return
/// titles a touch too long for our sidebar. Since the binary titles by *summarizing*
/// `description`, the only lever is the description itself: we append a short
/// meta-instruction steering it shorter. We pin the language to the user's text so the
/// English hint can't flip a French conversation's title to English, and ask for the
/// title only so the hint isn't echoed verbatim. (Validated live against the real
/// binary — see `live_generate_session_title_returns_a_title`.)
const TITLE_BREVITY_HINT: &str = "\n\n[Title guidance: write a very short title — at \
    most 5 words — in the same language as the text above. Output only the title, no \
    quotes, no trailing punctuation.]";

/// `generate_session_title` — ask the binary to derive a short, human title for the
/// conversation from `description` (the user's accumulated messages so far — the
/// caller may regenerate from a growing description as the session evolves). The
/// title is produced by a model call INSIDE the `claude` binary (so it rides the Max
/// subscription, no separate API key). Mirrors the official VS Code extension's SDK
/// call (`{subtype:"generate_session_title", description, persist}`), with one
/// addition: we append [`TITLE_BREVITY_HINT`] to the description to nudge the binary
/// toward shorter titles (it has no native length knob). `persist:false` — Tosse
/// persists the name in its OWN store, so we never ask the binary to write an
/// `ai-title` entry into its transcript. The title comes back at
/// `response.response.title` (see [`parse_generate_session_title`]).
pub fn generate_session_title_request(request_id: &str, description: &str) -> Value {
    control_request(
        request_id,
        json!({
            "subtype": "generate_session_title",
            "description": format!("{description}{TITLE_BREVITY_HINT}"),
            "persist": false,
        }),
    )
}

/// A brevity instruction for the LAST-MESSAGE summary — the Flight Deck shows it as a
/// glance-able "what did I last ask this agent" line, so it must be even terser than a
/// title (≤ 6 words). Same lever as [`TITLE_BREVITY_HINT`]: the wire exposes no length
/// knob, so we steer via the description. We pin the output language to the message and
/// ask for the summary only, so the hint isn't echoed.
const SUMMARY_BREVITY_HINT: &str = "\n\n[Summarize the message above in at most 6 words, \
    in the same language as the text. Output only the summary — no quotes, no trailing \
    punctuation, no prefix.]";

/// Summarize the user's LAST message in a few words — a distinct routing over the SAME
/// `generate_session_title` wire (its internal model rides the Max subscription, no
/// separate API key). Unlike [`generate_session_title_request`], `text` is a SINGLE
/// message (not the accumulated intent), and we append [`SUMMARY_BREVITY_HINT`] for a
/// ≤6-word result. `persist:false` — the summary is Flight-Deck-only UI state, never
/// written to the transcript. The summary comes back at `response.response.title` (same
/// shape as the title — reuse [`parse_generate_session_title`]).
pub fn generate_summary_request(request_id: &str, text: &str) -> Value {
    control_request(
        request_id,
        json!({
            "subtype": "generate_session_title",
            "description": format!("{text}{SUMMARY_BREVITY_HINT}"),
            "persist": false,
        }),
    )
}

/// Parse the generated title out of a `generate_session_title` control response. The
/// title lives at `response.response.title` (the same doubly-nested shape as
/// `get_settings`/`initialize`). Returns `None` when absent or empty — the caller
/// then keeps the optimistic placeholder rather than blanking the conversation name.
pub fn parse_generate_session_title(line: &Value) -> Option<String> {
    let title = line
        .get("response")?
        .get("response")?
        .get("title")?
        .as_str()?
        .trim();
    (!title.is_empty()).then(|| title.to_string())
}

/// `reload_plugins` — hot-reload this session's plugins after a `claude plugin …`
/// mutation (install / enable / disable / update), so a RUNNING conversation picks up
/// the change without a restart. Mirrors the official VS Code extension's
/// `sdk_reload_plugins` (`request({subtype:"reload_plugins"})`) — the one plugin
/// message on the control channel (all other plugin ops are CLI shell-outs). The CLI
/// otherwise prints "restart required"; this is the extension-blessed hot-apply.
/// Fire-and-correlate: the bare-success ack is a no-op (the freshened plugins arrive
/// via the stream / next turn); a rejection surfaces as a control error.
pub fn reload_plugins_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "reload_plugins" }))
}

/// `list_models` — the session's SELECTABLE model catalogue, straight from the
/// binary (extension SDK: `sendControlRequest({subtype:"list_models"})`). The
/// binary is the only authority here: the provider, the settings cascade and the
/// org enforcement policy decide which models a session may actually run, so a
/// hard-coded list drifts on every model launch AND can offer a model the account
/// is not allowed to use. VERIFIED live (2.1.224): the payload is doubly nested
/// (`response.response.models`), each entry carrying `value` (the alias to feed
/// `set_model`), `resolvedModel`, `displayName`, `description` and the effort
/// capability flags.
pub fn list_models_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "list_models" }))
}

/// Parse a `list_models` control response into the live catalogue. Entries with no
/// `value` are skipped (an unselectable row would be a dead menu item). Missing
/// capability flags default to "no effort support" rather than inventing a ladder —
/// the picker then shows the model without an effort slider instead of offering
/// levels the binary would reject.
pub fn parse_list_models(line: &Value) -> Vec<LiveModel> {
    let Some(arr) = line
        .get("response")
        .and_then(|r| r.get("response"))
        .and_then(|r| r.get("models"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|m| {
            let value = m.get("value").and_then(Value::as_str)?.to_string();
            let str_field = |k: &str| m.get(k).and_then(Value::as_str).map(str::to_string);
            Some(LiveModel {
                // Fall back to the wire alias so a catalogue entry can never render blank.
                display_name: str_field("displayName").unwrap_or_else(|| value.clone()),
                value,
                resolved_model: str_field("resolvedModel"),
                description: str_field("description"),
                supports_effort: m
                    .get("supportsEffort")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                supported_effort_levels: m
                    .get("supportedEffortLevels")
                    .and_then(Value::as_array)
                    .map(|levels| {
                        levels
                            .iter()
                            .filter_map(|l| l.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default(),
            })
        })
        .collect()
}

/// `get_usage` — the structured `/usage` data (session cost totals + the claude.ai
/// plan rate-limit utilisation) from the RUNNING session, with no OAuth token and no
/// Keychain read. Extension SDK: `{subtype:"get_usage"}`. VERIFIED live (2.1.224):
/// `response.response` carries `{session:{…}, subscription_type, rate_limits_available,
/// rate_limits:{five_hour, seven_day, limits[]}}` — the same shape
/// [`crate::usage::plan_usage_from_payload`] already reads from the HTTP endpoint.
///
/// The binary marks this one "Experimental — the response shape may change", which is
/// exactly why the caller keeps the HTTP path as a fallback rather than deleting it.
pub fn get_usage_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "get_usage" }))
}

/// `get_context_usage` — Claude Code's OWN reading of the conversation's context window, the
/// one its `/context` shows and its auto-compaction acts on. `detail:"summary"` answers from
/// the last response's usage plus local estimates, without the per-category token-count API
/// calls `"full"` makes — cheap enough to ask at every turn end.
///
/// The context ring needs it because the window `result.modelUsage[…].contextWindow` reports
/// is the MODEL's, not the one Claude Code compacts against. VERIFIED live (2.1.335, Fable
/// 5.2): modelUsage said 1 000 000 while this answered `maxTokens: 400000`,
/// `autoCompactThreshold: 367000`, `autocompactSource: "experiment"` — and the conversation
/// auto-compacted at 367k with the ring reading 36 %. The compaction window is per SESSION
/// (an experiment, `/autocompact`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, the
/// `autoCompactWindow` setting) and can change after the first model call: before it, the
/// same session answered `maxTokens: 1000000`, `autocompactSource: "model-default"`.
pub fn get_context_usage_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "get_context_usage", "detail": "summary" }))
}

/// What a `get_context_usage` answer says, reduced to what the context ring needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CliContextUsage {
    /// Tokens in the context now (`totalTokens`). Exact at a turn's end (it equals the last
    /// call's prompt); an ESTIMATE mid-turn, where it lags the newest `message_start`, and
    /// right after a compaction, where it counts the system prompt and tools that the
    /// boundary's `post_tokens` leaves out (verified live: 56 925 vs `post_tokens` 30 417, the
    /// next call then measuring 65 040).
    pub total_tokens: u64,
    /// The window Claude Code compacts against (`maxTokens`) — the ring's denominator.
    pub max_tokens: u64,
    /// Where auto-compaction fires (`autoCompactThreshold`); `None` when auto-compact is off
    /// (`isAutoCompactEnabled: false`) or the CLI did not say.
    pub auto_compact_threshold: Option<u64>,
}

/// Read a `get_context_usage` control_response (`response.response.{totalTokens, maxTokens,
/// autoCompactThreshold, isAutoCompactEnabled}`). `None` when the answer lacks a usable
/// window — the caller then keeps what it had rather than reading a zero as "empty".
pub fn parse_context_usage(line: &Value) -> Option<CliContextUsage> {
    let r = line.get("response")?.get("response")?;
    let max_tokens = r.get("maxTokens").and_then(Value::as_u64).filter(|&m| m > 0)?;
    let total_tokens = r.get("totalTokens").and_then(Value::as_u64)?;
    let enabled = r.get("isAutoCompactEnabled").and_then(Value::as_bool).unwrap_or(true);
    let auto_compact_threshold = r
        .get("autoCompactThreshold")
        .and_then(Value::as_u64)
        .filter(|&t| enabled && t > 0);
    Some(CliContextUsage { total_tokens, max_tokens, auto_compact_threshold })
}

/// `cancel_async_message` — drop a user message we already wrote to stdin from the
/// binary's command QUEUE, by the `uuid` we stamped on it. Extension SDK:
/// `cancelAsyncMessage(uuid) → {subtype:"cancel_async_message", message_uuid}`.
///
/// ⚠️ The wire field is `message_uuid`, NOT `uuid` (verified live: sending `uuid`
/// silently answers `cancelled:false`, which is indistinguishable from "too late").
/// `cancelled:false` means the message was never queued or has already been dequeued
/// for execution — the caller MUST treat it as "could not cancel", never as success.
pub fn cancel_async_message_request(request_id: &str, message_uuid: &str) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "cancel_async_message", "message_uuid": message_uuid }),
    )
}

/// Parse a `cancel_async_message` ack: `response.response.cancelled`. Absent → `false`
/// (fail-safe: we never claim a cancellation the binary did not confirm).
pub fn parse_cancel_async_message(line: &Value) -> bool {
    line.get("response")
        .and_then(|r| r.get("response"))
        .and_then(|r| r.get("cancelled"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The `system/init` capability a binary advertises when it understands "Send now"
/// (`interrupt{send_now}`). A binary without it reads that request as a PLAIN interrupt.
pub const SEND_NOW_CAPABILITY: &str = "interrupt_send_now_v1";

/// Does this `system/init.capabilities` list include "Send now"? Non-string entries are
/// skipped, never fatal.
pub fn advertises_send_now(capabilities: &[Value]) -> bool {
    capabilities.iter().any(|c| c.as_str() == Some(SEND_NOW_CAPABILITY))
}

/// "Send now" on ONE pending message: `interrupt{send_now:true, message_uuid}` — the
/// terminal's send-now key, as the CLI's own clients send it (VERIFIED live on 2.1.321).
///
/// NOT a Stop: it aborts no later turn, cancels nothing queued and ends no background
/// task. With a person's message waiting behind a running turn, the CLI either makes the
/// turn take it in (moving what the turn waits on to the background) or aborts the turn
/// like a plain interrupt (interruption marker, `error_during_execution` result), after
/// which the message runs in its own turn. `message_uuid` is the uuid WE stamped on the
/// message (compared as an exact string, like `cancel_async_message`): with it, only that
/// message counts as waiting.
///
/// ⚠️ Send it ONLY to a binary that advertises [`SEND_NOW_CAPABILITY`]: an older one
/// handles it as a plain interrupt.
pub fn send_now_request(request_id: &str, message_uuid: &str) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "interrupt", "send_now": true, "message_uuid": message_uuid }),
    )
}

/// Parse a "Send now" ack: `response.response.send_now` ∈ `stopped` / `delivering` /
/// `nothing_waiting`. Anything else (absent: a relay that answers without it, or an
/// unknown value) is `None` — the caller must not claim an outcome the binary did not give.
pub fn parse_send_now(line: &Value) -> Option<SendNowOutcome> {
    match line
        .get("response")
        .and_then(|r| r.get("response"))
        .and_then(|r| r.get("send_now"))
        .and_then(Value::as_str)?
    {
        "stopped" => Some(SendNowOutcome::Stopped),
        "delivering" => Some(SendNowOutcome::Delivering),
        "nothing_waiting" => Some(SendNowOutcome::NothingWaiting),
        _ => None,
    }
}

/// `rewind_files` — restore the files edited since a given user message, using the
/// binary's own checkpoints. Extension SDK: `rewindFiles(id, {dryRun}) →
/// {subtype:"rewind_files", user_message_id, dry_run}`.
///
/// ⚠️ TWO preconditions, both verified live (2.1.224):
///   1. the session must be spawned with `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1`
///      (in SDK/piloted mode the binary's `fileHistoryEnabled` gate reads that env var),
///      otherwise every call answers `canRewind:false, "File rewinding is not enabled."`;
///   2. a checkpoint must exist for that message — checkpoints live in the RUNNING
///      session's state, so a conversation resumed from disk has none until it edits again.
///
/// `dry_run` asks for the preview (which files, how many lines) WITHOUT touching the
/// disk — the only honest way to show a confirmation before a destructive restore.
pub fn rewind_files_request(request_id: &str, user_message_id: &str, dry_run: bool) -> Value {
    control_request(
        request_id,
        json!({
            "subtype": "rewind_files",
            "user_message_id": user_message_id,
            "dry_run": dry_run,
        }),
    )
}

/// Parse a `rewind_files` response into [`RewindFilesResult`]. The binary answers a
/// SUCCESS control_response even when it cannot rewind (`canRewind:false` + `error`),
/// so the refusal reason is carried INSIDE the result — surfaced to the user rather
/// than swallowed into a silent no-op.
pub fn parse_rewind_files(line: &Value, err: Option<&str>) -> RewindFilesResult {
    let payload = line.get("response").and_then(|r| r.get("response"));
    let num = |k: &str| {
        payload
            .and_then(|p| p.get(k))
            .and_then(Value::as_u64)
            .unwrap_or(0) as u32
    };
    RewindFilesResult {
        // A routed rejection means we never got a verdict — never report it as "can rewind".
        can_rewind: err.is_none()
            && payload
                .and_then(|p| p.get("canRewind"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        files_changed: payload
            .and_then(|p| p.get("filesChanged"))
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|f| f.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        insertions: num("insertions"),
        deletions: num("deletions"),
        error: err.map(str::to_string).or_else(|| {
            payload
                .and_then(|p| p.get("error"))
                .and_then(Value::as_str)
                .map(str::to_string)
        }),
    }
}

/// `mcp_status` — query the LIVE connection status of every MCP server the
/// session knows. This is what the official extension's `Query.mcpServerStatus()`
/// sends; the response carries the real per-server status (connected / needs-auth
/// / failed / …), unlike the point-in-time `system/init.mcp_servers` snapshot.
/// (Subtype inferred from the minified extension bundle — verified live against
/// the binary before being relied upon.)
pub fn mcp_status_request(request_id: &str) -> Value {
    control_request(request_id, json!({ "subtype": "mcp_status" }))
}

/// `apply_flag_settings` carrying the conversation's own overrides (`permissions` +
/// `enabledPlugins`, see [`SessionOverrides`]). The CLI merges at the top level, so this
/// REPLACES exactly those two keys of the session's flag layer; `null` removes one. A
/// plugin change only bites after a `reload_plugins`, which the caller sends.
pub fn session_overrides_request(request_id: &str, overrides: &SessionOverrides) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "apply_flag_settings", "settings": overrides.flag_settings() }),
    )
}

/// Drop a URL's query string and fragment — they can carry an auth token. Mirrors
/// the on-disk scanner's redaction (`extensions::strip_url_query`); duplicated here
/// (2 lines) to keep `supervisor` independent of `extensions`.
fn strip_url_query(url: &str) -> String {
    url.split(['?', '#']).next().unwrap_or(url).to_string()
}

/// Parse an `mcp_status` control response into the live server list. The array
/// lives at `response.response.mcpServers` (doubly nested, like initialize's
/// commands — verified live against the binary). Each entry carries `name`,
/// `status`, `scope`, a `config` object (transport/command/url), and a `tools`
/// array when connected. Secrets in `config` (args/env/headers) are NOT surfaced.
pub fn parse_mcp_status(line: &Value) -> Vec<McpServerLive> {
    let Some(arr) = line
        .get("response")
        .and_then(|r| r.get("response"))
        .and_then(|r| r.get("mcpServers"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|s| {
            let name = s.get("name").and_then(Value::as_str)?.to_string();
            let status = s
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let scope = s.get("scope").and_then(Value::as_str).map(str::to_string);
            let config = s.get("config");
            let field = |k: &str| {
                config
                    .and_then(|c| c.get(k))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            };
            let tool_info: Vec<McpToolInfo> = s
                .get("tools")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(mcp_tool_info).collect())
                .unwrap_or_default();
            let tools: Vec<String> = tool_info.iter().map(|t| t.name.clone()).collect();
            Some(McpServerLive {
                name,
                status,
                scope,
                transport: field("type"),
                command: field("command"),
                // Strip the query/fragment — it can carry an auth token. Upholds the
                // same "no secret crosses the IPC boundary" invariant the on-disk
                // scanner enforces (extensions::mcp_info), on the LIVE path too.
                url: field("url").as_deref().map(strip_url_query),
                tool_count: tools.len() as u32,
                tools,
                tool_info,
                // Claude's live MCP status has no structured startup-failure reason.
                failure_reason: None,
                icon: server_icon(s),
            })
        })
        .collect()
}

/// Longest icon we carry: a `data:` URI inlines the whole image.
const MCP_ICON_MAX: usize = 200_000;

/// The first usable icon in `serverInfo.icons` — an `https:` URL or an inline
/// `data:image/…` URI (anything else, e.g. `javascript:` or plain `http:`, is dropped).
fn server_icon(s: &Value) -> Option<String> {
    s.get("serverInfo")?
        .get("icons")?
        .as_array()?
        .iter()
        .filter_map(|i| i.get("src").and_then(Value::as_str))
        .find(|src| (src.starts_with("https://") || src.starts_with("data:image/")) && src.len() <= MCP_ICON_MAX)
        .map(str::to_string)
}

/// Longest tool description carried across the IPC boundary — it is shown as a tooltip,
/// and some servers ship pages of prompt text in it.
const MCP_TOOL_DESCRIPTION_MAX: usize = 400;

/// One `mcp_status` tool entry → [`McpToolInfo`]. Schema from the binary (2.1.280):
/// `{name, description?, annotations?: {readOnly?, destructive?, openWorld?}}` — note the
/// keys are `readOnly` / `destructive`, NOT the MCP spec's `readOnlyHint` spelling.
fn mcp_tool_info(t: &Value) -> Option<McpToolInfo> {
    let name = t.get("name").and_then(Value::as_str)?.to_string();
    let description = t
        .get("description")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(|d| match d.char_indices().nth(MCP_TOOL_DESCRIPTION_MAX) {
            Some((cut, _)) => format!("{}…", d[..cut].trim_end()),
            None => d.to_string(),
        });
    let hint = |k: &str| t.get("annotations").and_then(|a| a.get(k)).and_then(Value::as_bool);
    Some(McpToolInfo {
        name,
        description,
        read_only: hint("readOnly"),
        destructive: hint("destructive"),
    })
}

/// `mcp_toggle` — enable/disable ONE MCP server live in the session (the binary
/// connects/disconnects it). Cross-checked against the official extension SDK
/// transport (`toggleMcpServer(name,enabled) → {subtype:"mcp_toggle",serverName,
/// enabled}`). The visible effect arrives via the next `mcp_status` poll.
pub fn mcp_toggle_request(request_id: &str, server_name: &str, enabled: bool) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "mcp_toggle", "serverName": server_name, "enabled": enabled }),
    )
}

/// `mcp_reconnect` — ask the session to reconnect ONE MCP server (after a failure,
/// or once auth has been granted). Extension SDK: `reconnectMcpServer(name) →
/// {subtype:"mcp_reconnect",serverName}`.
pub fn mcp_reconnect_request(request_id: &str, server_name: &str) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "mcp_reconnect", "serverName": server_name }),
    )
}

/// `mcp_authenticate` — start the OAuth flow for an http/sse server. We omit
/// `redirectUri` (the extension's UI path calls it with the server name only), so
/// the CLI uses its own loopback redirect and completes the callback itself in the
/// common case. The reply carries `authUrl` (open it in the browser) and
/// `requiresUserAction`. Extension SDK: `{subtype:"mcp_authenticate",serverName,
/// redirectUri?}` → `.response`.
pub fn mcp_authenticate_request(request_id: &str, server_name: &str) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "mcp_authenticate", "serverName": server_name }),
    )
}

/// `mcp_clear_auth` — forget the stored OAuth credentials for ONE server (so the
/// next connect re-authenticates). Extension SDK: `mcpClearAuth(name) →
/// {subtype:"mcp_clear_auth",serverName}`.
pub fn mcp_clear_auth_request(request_id: &str, server_name: &str) -> Value {
    control_request(
        request_id,
        json!({ "subtype": "mcp_clear_auth", "serverName": server_name }),
    )
}

/// Parse an `mcp_authenticate` control response into [`McpAuthResult`]. The payload
/// is doubly nested (`response.response`, like `mcp_status`). `err` is the routed
/// control-response error (a rejection — auth unsupported / unknown server) surfaced to
/// the UI, not as a fatal session error.
///
/// ⚠️ Whether the user must paste the redirect back is NOT `requiresUserAction`. VERIFIED in
/// the claude 2.1.293 binary, the stdio handler answers
/// `{authUrl, requiresUserAction:true, callbackExpected:true, redirectScheme, state,
/// callbackPort?}` for EVERY flow that yields an `authUrl` — `redirectScheme:"localhost"`
/// (with `callbackPort`) when the CLI's OWN loopback listener receives the redirect and
/// completes the sign-in by itself (always, here: we never send a `redirectUri`), `"custom"`
/// only when a caller-supplied redirect was accepted. A claude.ai connector answers
/// `{authUrl, requiresUserAction:true, callbackExpected:false}`. Reading `requiresUserAction`
/// as "paste-back needed" therefore failed EVERY sign-in with "a flow not yet handled here",
/// although the browser sign-in would have completed on its own. So: when the reply says
/// whether a callback is expected (`callbackExpected`, 2.1.29x), a paste is needed only for a
/// callback the CLI does not listen for itself (a non-`localhost` scheme); an older reply
/// without it keeps the old reading of `requiresUserAction`.
pub fn parse_mcp_authenticate(line: &Value, err: Option<&str>) -> McpAuthResult {
    let payload = line.get("response").and_then(|r| r.get("response"));
    let flag = |key: &str| payload.and_then(|p| p.get(key)).and_then(Value::as_bool);
    let requires_user_action = flag("requiresUserAction").unwrap_or(false);
    let needs_callback_paste = match flag("callbackExpected") {
        Some(expected) => {
            let scheme = payload.and_then(|p| p.get("redirectScheme")).and_then(Value::as_str);
            expected && scheme != Some("localhost")
        }
        None => requires_user_action,
    };
    McpAuthResult {
        auth_url: payload
            .and_then(|p| p.get("authUrl"))
            .and_then(Value::as_str)
            .map(str::to_string),
        requires_user_action,
        needs_callback_paste,
        error: err.map(str::to_string),
    }
}

/// Build a `remote_control` control request — enable/disable this session's Remote
/// Control bridge (the native `/remote-control`), mirroring the official VS Code
/// extension SDK transport (`enableRemoteControl(enabled, name?) → request({subtype:
/// "remote_control", enabled, name?})`). The optional `name` labels the session on
/// claude.ai/code. On success the binary answers with a `session_url` (parsed by
/// [`parse_remote_control`]); disabling returns no URL.
pub fn remote_control_request(request_id: &str, enabled: bool, name: Option<&str>) -> Value {
    let mut request = json!({ "subtype": "remote_control", "enabled": enabled });
    if let Some(n) = name {
        request["name"] = json!(n);
    }
    control_request(request_id, request)
}

/// Parse a `remote_control` control response into a [`RemoteControlState`]. Like
/// `mcp_status`/`mcp_authenticate`, the payload is doubly nested (`response.response`)
/// and carries `{session_url, connect_url}` when enabling. `enabled` is the direction
/// we asked for; `err` is a routed control-response rejection (surfaced to the UI, not
/// a fatal session error). A wire success with no `session_url` is treated as an error
/// so the UI never shows "connected" without a link to actually control the session.
pub fn parse_remote_control(line: &Value, enabled: bool, err: Option<&str>) -> RemoteControlState {
    if let Some(e) = err {
        return RemoteControlState {
            status: "error".to_string(),
            error: Some(e.to_string()),
            ..RemoteControlState::default()
        };
    }
    if !enabled {
        return RemoteControlState {
            status: "disconnected".to_string(),
            ..RemoteControlState::default()
        };
    }
    let session_url = line
        .get("response")
        .and_then(|r| r.get("response"))
        .and_then(|p| p.get("session_url"))
        .and_then(Value::as_str)
        .map(str::to_string);
    match session_url {
        Some(url) => RemoteControlState {
            status: "connected".to_string(),
            session_url: Some(url),
            ..RemoteControlState::default()
        },
        None => RemoteControlState {
            status: "error".to_string(),
            error: Some("The bridge did not return a session URL.".to_string()),
            ..RemoteControlState::default()
        },
    }
}

/// A successful `control_response` carrying a permission ALLOW result (spec §5.2).
/// Note the doubly-nested `response.response` and the camelCase result fields.
pub fn permission_allow_response(request_id: &str, tool_use_id: &str, updated_input: Value) -> Value {
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "allow",
                "updatedInput": updated_input,
                "toolUseID": tool_use_id,
            }
        }
    })
}

/// A successful `control_response` carrying a permission DENY result (spec §5.2).
pub fn permission_deny_response(request_id: &str, tool_use_id: &str, message: &str) -> Value {
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "deny",
                "message": message,
                "toolUseID": tool_use_id,
            }
        }
    })
}

/// The success `control_response` answering an inbound `mcp_message`: the SDK
/// MCP server's JSON-RPC reply rides the doubly-nested success payload as
/// `{mcp_response: <JSON-RPC>}`. Dissected from the CLI (2.1.233):
/// `sendMcpMessage` validates exactly that shape, and a NOTIFICATION (no `id`)
/// is acked with `{jsonrpc:"2.0", result:{}, id:0}` in the same envelope.
pub fn mcp_control_response(request_id: &str, mcp_response: Value) -> Value {
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": { "mcp_response": mcp_response }
        }
    })
}

/// The success `control_response` answering an inbound `elicitation`. The result is
/// `{action: "accept" | "decline" | "cancel", content?}` (the binary's own schema).
///
/// The UI answers through the permission command, so its decision maps here: an allow
/// carrying an object is an accept WITH those field values (a filled form); any other
/// allow is a bare accept (a URL the user agreed to open, a schema-less confirmation);
/// a deny is the user's explicit decline. Never `cancel` — that is the CLI's own
/// answer when the request is aborted, not a choice the user makes.
pub fn elicitation_response(request_id: &str, decision: PermissionDecision) -> Value {
    let result = match decision {
        PermissionDecision::Allow { updated_input: Some(Value::Object(content)) } => {
            json!({ "action": "accept", "content": content })
        }
        PermissionDecision::Allow { .. } => json!({ "action": "accept" }),
        PermissionDecision::Deny { .. } => json!({ "action": "decline" }),
    };
    json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": result,
        }
    })
}

/// An error `control_response` for an inbound request we cannot satisfy (spec
/// §4.1: `error` is a string). Used for unsupported inbound control subtypes so
/// the CLI does not hang waiting on us.
pub fn control_error_response(request_id: &str, error: &str) -> Value {
    json!({
        "type": "control_response",
        "response": { "subtype": "error", "request_id": request_id, "error": error }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A REAL `reload_plugins` response, captured from claude 2.1.286 driven with the
    /// production flags (paths trimmed). It carries the fresh plugin list, builtins included.
    #[test]
    fn reload_plugins_response_yields_the_loaded_plugins_without_builtins() {
        let v = json!({ "type": "control_response", "response": {
            "subtype": "success", "request_id": "r1", "response": {
                "commands": [], "agents": [], "mcpServers": [], "error_count": 0,
                "plugins": [
                    {"name": "tosse-workflow", "path": "/Users/a/.claude/plugins/cache/tosse-plugins/tosse-workflow/1.4.0",
                     "source": "tosse-workflow@tosse-plugins", "version": "1.4.0"},
                    {"name": "cc-plugin-agents-md", "path": "builtin", "source": "cc-plugin-agents-md@builtin"},
                    {"path": "/no/name"}
                ]
            }
        }});
        assert_eq!(
            parse_reload_plugins_plugins(&v),
            Some(vec![LoadedPlugin {
                name: "tosse-workflow".into(),
                id: Some("tosse-workflow@tosse-plugins".into()),
                version: Some("1.4.0".into()),
            }])
        );
        // An ack without the array (an older CLI) is not "no plugins".
        assert_eq!(parse_reload_plugins_plugins(&json!({"response": {"response": {}}})), None);
    }

    /// The `initialize` / `reload_plugins` responses list sub-agents as `{name, description}`
    /// (captured from claude 2.1.286); `system/init` as bare names. Both parse; nameless skip.
    #[test]
    fn agents_parse_from_both_wire_shapes() {
        let resp = json!({ "response": { "subtype": "success", "request_id": "i", "response": {
            "agents": [
                {"name": "Explore", "description": "Read-only search agent"},
                {"name": "tosse-workflow:tosse-manager"},
                {"description": "no name"}
            ]
        }}});
        assert_eq!(
            parse_response_agents(&resp),
            Some(vec![
                LoadedAgent { name: "Explore".into(), description: Some("Read-only search agent".into()) },
                LoadedAgent { name: "tosse-workflow:tosse-manager".into(), description: None },
            ])
        );
        assert_eq!(parse_response_agents(&json!({"response": {"response": {}}})), None);
        let names = loaded_agents_from_array(&[json!("Plan"), json!(""), json!(3)]);
        assert_eq!(names, vec![LoadedAgent { name: "Plan".into(), description: None }]);
    }

    /// `system/init` skill names: bare and `plugin:skill`, tolerant of `{name}` objects.
    #[test]
    fn skills_parse_from_init_names() {
        let arr = [json!("deep-research"), json!("tosse-workflow:pickup"), json!({"name": "x"}), json!(""), json!(1)];
        assert_eq!(loaded_skills_from_array(&arr), ["deep-research", "tosse-workflow:pickup", "x"]);
    }

    /// `system/init` re-lists agent NAMES: they rule membership, but a description an
    /// earlier response gave is kept for a name still present.
    #[test]
    fn init_agent_names_keep_known_descriptions() {
        let known = vec![
            LoadedAgent { name: "Explore".into(), description: Some("search".into()) },
            LoadedAgent { name: "gone".into(), description: Some("removed since".into()) },
        ];
        let names = loaded_agents_from_array(&[json!("Explore"), json!("new-one")]);
        assert_eq!(
            merge_agent_names(Some(&known), names),
            vec![
                LoadedAgent { name: "Explore".into(), description: Some("search".into()) },
                LoadedAgent { name: "new-one".into(), description: None },
            ]
        );
    }

    /// A REAL `list_models` response, captured from claude 2.1.224 driven with the
    /// production flags (trimmed to three entries). Re-capture on a binary upgrade.
    fn captured_list_models() -> Value {
        json!({
            "response": { "subtype": "success", "request_id": "r", "response": { "models": [
                {
                    "value": "default", "resolvedModel": "claude-opus-5[1m]",
                    "displayName": "Default (recommended)",
                    "description": "Opus 5 with 1M context · Best for everyday, complex tasks",
                    "supportsEffort": true,
                    "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"],
                    "supportsAdaptiveThinking": true, "supportsFastMode": true
                },
                {
                    "value": "sonnet", "resolvedModel": "claude-sonnet-5",
                    "displayName": "Sonnet", "description": "Sonnet 5 · Efficient for routine tasks",
                    "supportsEffort": true,
                    "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"]
                },
                // Haiku really does come back with no effort fields at all.
                { "value": "haiku", "resolvedModel": "claude-haiku-4-5-20251001",
                  "displayName": "Haiku", "description": "Haiku 4.5 · Fastest for quick answers" }
            ]}}
        })
    }

    #[test]
    fn parses_the_live_model_catalogue() {
        let models = parse_list_models(&captured_list_models());
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].value, "default");
        assert_eq!(models[0].display_name, "Default (recommended)");
        // The `[1m]` suffix is the only wire signal of the 1M context window.
        assert_eq!(models[0].resolved_model.as_deref(), Some("claude-opus-5[1m]"));
        assert_eq!(models[0].supported_effort_levels.len(), 5);
        // A model with no effort fields must NOT be given an invented ladder.
        assert!(!models[2].supports_effort);
        assert!(models[2].supported_effort_levels.is_empty());
    }

    #[test]
    fn model_catalogue_skips_entries_with_no_selectable_value() {
        // An entry with no `value` cannot be sent to `set_model` — a dead menu row.
        let line = json!({ "response": { "response": { "models": [
            { "displayName": "Ghost" }, { "value": "sonnet", "displayName": "Sonnet" }
        ]}}});
        let models = parse_list_models(&line);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].value, "sonnet");
    }

    #[test]
    fn model_catalogue_of_a_shapeless_response_is_empty_not_a_panic() {
        assert!(parse_list_models(&json!({ "response": { "response": {} } })).is_empty());
        assert!(parse_list_models(&json!({})).is_empty());
    }

    #[test]
    fn cancel_ack_is_only_true_when_the_binary_confirms_it() {
        let ok = json!({ "response": { "response": { "cancelled": true } } });
        assert!(parse_cancel_async_message(&ok));
        // Verified live: sending the wrong field name answers `cancelled:false`. Treating
        // a missing/false flag as success would tell the user a message was cancelled
        // while the binary goes on to answer it.
        let late = json!({ "response": { "response": { "cancelled": false } } });
        assert!(!parse_cancel_async_message(&late));
        assert!(!parse_cancel_async_message(&json!({ "response": { "response": {} } })));
    }

    #[test]
    fn send_now_request_names_the_pressed_message_and_is_not_a_stop() {
        let r = send_now_request("r-1", "u-42");
        assert_eq!(r["request"]["subtype"], json!("interrupt"));
        assert_eq!(r["request"]["send_now"], json!(true));
        assert_eq!(r["request"]["message_uuid"], json!("u-42"));
        // `cancel_queued:true` would turn it into a Stop that drops every queued message.
        assert!(r["request"].get("cancel_queued").is_none());
    }

    #[test]
    fn send_now_ack_maps_each_verdict_and_never_invents_one() {
        let ack = |v: Value| json!({ "response": { "response": { "still_queued": [], "send_now": v } } });
        assert_eq!(parse_send_now(&ack(json!("stopped"))), Some(SendNowOutcome::Stopped));
        assert_eq!(parse_send_now(&ack(json!("delivering"))), Some(SendNowOutcome::Delivering));
        assert_eq!(parse_send_now(&ack(json!("nothing_waiting"))), Some(SendNowOutcome::NothingWaiting));
        // A relay answers without the field; a future value is unknown: no verdict either way.
        assert_eq!(parse_send_now(&json!({ "response": { "response": { "still_queued": [] } } })), None);
        assert_eq!(parse_send_now(&ack(json!("later"))), None);
        assert_eq!(parse_send_now(&ack(json!(true))), None);
    }

    #[test]
    fn send_now_is_advertised_only_by_its_own_capability() {
        // The list 2.1.321 sends (VERIFIED live), trimmed.
        let caps = vec![json!("interrupt_receipt_v1"), json!("interrupt_cancel_queued_v1"), json!("interrupt_send_now_v1")];
        assert!(advertises_send_now(&caps));
        assert!(!advertises_send_now(&[json!("interrupt_receipt_v1"), json!("interrupt_cancel_queued_v1")]));
        assert!(!advertises_send_now(&[]));
        // A non-string entry is skipped, not fatal.
        assert!(advertises_send_now(&[json!(7), json!({}), json!("interrupt_send_now_v1")]));
    }

    #[test]
    fn cancel_request_uses_the_message_uuid_field() {
        // ⚠️ `uuid` is silently ignored by the binary (answers cancelled:false).
        let r = cancel_async_message_request("r-1", "u-42");
        assert_eq!(r["request"]["subtype"], json!("cancel_async_message"));
        assert_eq!(r["request"]["message_uuid"], json!("u-42"));
        assert!(r["request"].get("uuid").is_none());
    }

    #[test]
    fn parses_a_real_rewind_files_dry_run() {
        // Captured from 2.1.224 with CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=1.
        let line = json!({ "response": { "subtype": "success", "response": {
            "canRewind": true, "filesChanged": ["/tmp/probe/probe.txt"],
            "insertions": 0, "deletions": 1
        }}});
        let r = parse_rewind_files(&line, None);
        assert!(r.can_rewind);
        assert_eq!(r.files_changed, vec!["/tmp/probe/probe.txt".to_string()]);
        assert_eq!(r.deletions, 1);
        assert!(r.error.is_none());
    }

    #[test]
    fn rewind_refusal_carries_its_reason_instead_of_being_swallowed() {
        // The binary answers a SUCCESS control_response even when it refuses, so the
        // reason lives in the payload. Losing it would show an unexplained no-op.
        let line = json!({ "response": { "subtype": "success", "response": {
            "canRewind": false, "error": "File rewinding is not enabled."
        }}});
        let r = parse_rewind_files(&line, None);
        assert!(!r.can_rewind);
        assert_eq!(r.error.as_deref(), Some("File rewinding is not enabled."));
    }

    #[test]
    fn a_routed_rejection_never_reports_that_a_rewind_is_possible() {
        let r = parse_rewind_files(&Value::Null, Some("session is shutting down"));
        assert!(!r.can_rewind);
        assert_eq!(r.error.as_deref(), Some("session is shutting down"));
    }

    #[test]
    fn permission_mode_serializes_to_exact_wire_tokens() {
        assert_eq!(serde_json::to_value(PermissionMode::AcceptEdits).unwrap(), json!("acceptEdits"));
        assert_eq!(serde_json::to_value(PermissionMode::BypassPermissions).unwrap(), json!("bypassPermissions"));
        assert_eq!(serde_json::to_value(PermissionMode::DontAsk).unwrap(), json!("dontAsk"));
        assert_eq!(serde_json::to_value(PermissionMode::Plan).unwrap(), json!("plan"));
    }

    #[test]
    fn parses_inbound_can_use_tool() {
        let line = json!({
            "type": "control_request",
            "request_id": "req-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": { "command": "echo hi" },
                "tool_use_id": "toolu_123",
                "permission_suggestions": []
            }
        });
        let (rid, body) = parse_inbound_control(&line).expect("should parse");
        assert_eq!(rid, "req-1");
        match body.expect("body should type") {
            InboundControl::CanUseTool(req) => {
                assert_eq!(req.tool_name, "Bash");
                assert_eq!(req.tool_use_id, "toolu_123");
                assert_eq!(req.input["command"], json!("echo hi"));
            }
            other => panic!("expected can_use_tool, got {other:?}"),
        }
    }

    /// The `mcp_message` subtype (SDK MCP servers we host) types into its own
    /// variant, carrying the raw JSON-RPC payload untouched.
    #[test]
    fn mcp_message_inbound_control_parses() {
        let line = json!({
            "type": "control_request",
            "request_id": "req-9",
            "request": {
                "subtype": "mcp_message",
                "server_name": "flightdeck",
                "message": { "jsonrpc": "2.0", "id": 3, "method": "tools/list" }
            }
        });
        let (rid, body) = parse_inbound_control(&line).expect("should parse");
        assert_eq!(rid, "req-9");
        match body.expect("body should type") {
            InboundControl::McpMessage { server_name, message } => {
                assert_eq!(server_name, "flightdeck");
                assert_eq!(message["method"], json!("tools/list"));
            }
            other => panic!("expected mcp_message, got {other:?}"),
        }
    }

    /// `promptSuggestions` rides `initialize` only when opted in (the wire stays
    /// identical otherwise), and the pause carries its boolean verbatim.
    #[test]
    fn prompt_suggestion_wire_shapes() {
        let on = session_initialize_request("r1", &[], true);
        assert_eq!(on["request"]["promptSuggestions"], json!(true));
        let off = session_initialize_request("r2", &["flightdeck"], false);
        assert!(off["request"].get("promptSuggestions").is_none());
        assert_eq!(off["request"]["sdkMcpServers"], json!(["flightdeck"]));

        let pause = set_prompt_suggestions_paused_request("r3", true);
        assert_eq!(pause["type"], json!("control_request"));
        assert_eq!(pause["request"], json!({ "subtype": "set_prompt_suggestions_paused", "paused": true }));
    }

    /// A conversation's session always declares its per-task stops, whatever its other
    /// options — without it a Stop also kills background agents / workflows. The
    /// one-shot probes keep the minimal body.
    #[test]
    fn session_initialize_declares_per_task_stops() {
        for init in [
            session_initialize_request("r1", &[], false),
            session_initialize_request("r2", &["flightdeck"], true),
        ] {
            assert_eq!(init["request"]["perTaskStopAffordance"], json!(true));
        }
        let probe = initialize_request("r3", &[]);
        assert_eq!(probe["request"], json!({ "subtype": "initialize" }));
    }

    /// `get_context_usage` asks for the cheap summary, and its answer is read as captured from
    /// claude 2.1.335 (the fields the ring uses; the real line also carries categories, grid
    /// rows, MCP tools… which are ignored).
    #[test]
    fn context_usage_wire_shapes() {
        let req = get_context_usage_request("r7");
        assert_eq!(req["request"], json!({ "subtype": "get_context_usage", "detail": "summary" }));
        assert_eq!(req["request_id"], json!("r7"));

        let captured = json!({"type":"control_response","response":{"subtype":"success","request_id":"r3","response":{
            "totalTokens":29461,"maxTokens":400000,"rawMaxTokens":400000,"autocompactSource":"experiment",
            "autoWindow":400000,"percentage":7,"model":"claude-fable-5-2","autoCompactThreshold":367000,
            "isAutoCompactEnabled":true,"categories":[],"gridRows":[]}}});
        assert_eq!(
            parse_context_usage(&captured),
            Some(CliContextUsage { total_tokens: 29461, max_tokens: 400000, auto_compact_threshold: Some(367000) })
        );

        // Auto-compact off: the threshold is not one.
        let off = json!({"response":{"response":{"totalTokens":10,"maxTokens":200000,"autoCompactThreshold":167000,"isAutoCompactEnabled":false}}});
        assert_eq!(parse_context_usage(&off).unwrap().auto_compact_threshold, None);
        // No usable window → no reading (never a 0-token "empty" one).
        for bad in [
            json!({"response":{"response":{"totalTokens":10,"maxTokens":0}}}),
            json!({"response":{"response":{"totalTokens":10}}}),
            json!({"response":{"response":{"maxTokens":200000}}}),
            json!({"response":{"subtype":"error","error":"get_context_usage is not supported in this context"}}),
        ] {
            assert_eq!(parse_context_usage(&bad), None, "{bad}");
        }
    }

    /// The wire shapes of the MCP hosting handshake: `initialize` carries
    /// `sdkMcpServers` as an array of names ONLY when servers exist, and the
    /// `mcp_response` reply nests inside the doubly-nested success payload.
    #[test]
    fn mcp_hosting_wire_shapes() {
        let init = initialize_request("r1", &["flightdeck"]);
        assert_eq!(init["request"]["sdkMcpServers"], json!(["flightdeck"]));
        let bare = initialize_request("r2", &[]);
        assert!(bare["request"].get("sdkMcpServers").is_none());

        let resp = mcp_control_response("req-9", json!({ "jsonrpc": "2.0", "id": 3, "result": {} }));
        assert_eq!(resp["type"], json!("control_response"));
        assert_eq!(resp["response"]["subtype"], json!("success"));
        assert_eq!(resp["response"]["request_id"], json!("req-9"));
        assert_eq!(resp["response"]["response"]["mcp_response"]["id"], json!(3));
    }

    #[test]
    fn unknown_inbound_control_does_not_error() {
        let line = json!({
            "type": "control_request",
            "request_id": "req-2",
            "request": { "subtype": "hook_callback", "callback_id": "hook_1" }
        });
        let (_, body) = parse_inbound_control(&line).expect("should parse");
        assert!(matches!(body.expect("unknown subtype types ok"), InboundControl::Unknown));
    }

    /// The `elicitation` request as claude 2.1.293 sends it (field set from the binary's
    /// own schema): typed, with the mode resolved for the UI.
    #[test]
    fn elicitation_request_parses_into_the_ui_input() {
        let line = json!({
            "type": "control_request",
            "request_id": "req-e",
            "request": {
                "subtype": "elicitation",
                "mcp_server_name": "deploy",
                "message": "Which environment?",
                "mode": "form",
                "requested_schema": {
                    "type": "object",
                    "properties": { "env": { "type": "string", "enum": ["staging", "prod"] } },
                    "required": ["env"]
                },
                "title": "Deploy",
                "display_name": "Deploy server"
            }
        });
        let (rid, body) = parse_inbound_control(&line).expect("should parse");
        assert_eq!(rid, "req-e");
        let InboundControl::Elicitation(req) = body.expect("types") else {
            panic!("expected an elicitation");
        };
        assert_eq!(req.title.as_deref(), Some("Deploy"));
        let input = req.ui_input();
        assert_eq!(input["server_name"], json!("deploy"));
        assert_eq!(input["display_name"], json!("Deploy server"));
        assert_eq!(input["message"], json!("Which environment?"));
        assert_eq!(input["mode"], json!("form"));
        assert_eq!(input["requested_schema"]["required"], json!(["env"]));
    }

    /// URL mode keeps its url and id; a request with no mode at all is a form, and one
    /// missing even its message still types (an answerable card beats a cancelled call).
    #[test]
    fn elicitation_url_mode_and_lenient_fields() {
        let url = json!({ "request_id": "r1", "request": {
            "subtype": "elicitation", "mcp_server_name": "github", "message": "Sign in",
            "mode": "url", "url": "https://example.com/auth", "elicitation_id": "el-1"
        }});
        let (_, body) = parse_inbound_control(&url).unwrap();
        let InboundControl::Elicitation(req) = body.unwrap() else { panic!() };
        let input = req.ui_input();
        assert_eq!(input["mode"], json!("url"));
        assert_eq!(input["url"], json!("https://example.com/auth"));
        assert_eq!(input["elicitation_id"], json!("el-1"));

        let bare = json!({ "request_id": "r2", "request": { "subtype": "elicitation" } });
        let (_, body) = parse_inbound_control(&bare).unwrap();
        let InboundControl::Elicitation(req) = body.expect("lenient") else { panic!() };
        let input = req.ui_input();
        assert_eq!(input["mode"], json!("form"));
        assert_eq!(input["requested_schema"], Value::Null);
    }

    /// The answer maps the UI's permission decision onto the elicitation result.
    #[test]
    fn elicitation_response_maps_the_decision() {
        let filled = elicitation_response(
            "r1",
            PermissionDecision::Allow { updated_input: Some(json!({ "env": "prod", "count": 2 })) },
        );
        assert_eq!(filled["type"], json!("control_response"));
        assert_eq!(filled["response"]["subtype"], json!("success"));
        assert_eq!(filled["response"]["request_id"], json!("r1"));
        assert_eq!(
            filled["response"]["response"],
            json!({ "action": "accept", "content": { "env": "prod", "count": 2 } })
        );

        let bare = elicitation_response("r2", PermissionDecision::Allow { updated_input: None });
        assert_eq!(bare["response"]["response"], json!({ "action": "accept" }));

        let declined =
            elicitation_response("r3", PermissionDecision::Deny { message: "Rejected.".into() });
        assert_eq!(declined["response"]["response"], json!({ "action": "decline" }));
    }

    #[test]
    fn malformed_known_subtype_surfaces_an_error_with_its_request_id() {
        // A `can_use_tool` missing the required `tool_use_id`: `#[serde(other)]`
        // does NOT catch this, so the body must come back as `Err` (with the
        // request_id preserved) so the caller can still answer and not hang the CLI.
        let line = json!({
            "type": "control_request",
            "request_id": "req-3",
            "request": { "subtype": "can_use_tool", "tool_name": "Bash" }
        });
        let (rid, body) = parse_inbound_control(&line).expect("request_id is present");
        assert_eq!(rid, "req-3");
        assert!(body.is_err(), "a malformed known subtype must surface as Err, not Unknown");
    }

    #[test]
    fn allow_response_has_doubly_nested_camelcase_shape() {
        let r = permission_allow_response("req-1", "toolu_123", json!({"command":"echo hi"}));
        assert_eq!(r["type"], json!("control_response"));
        assert_eq!(r["response"]["subtype"], json!("success"));
        assert_eq!(r["response"]["request_id"], json!("req-1"));
        assert_eq!(r["response"]["response"]["behavior"], json!("allow"));
        assert_eq!(r["response"]["response"]["toolUseID"], json!("toolu_123"));
        assert_eq!(r["response"]["response"]["updatedInput"]["command"], json!("echo hi"));
    }

    #[test]
    fn deny_response_carries_message() {
        let r = permission_deny_response("req-9", "toolu_9", "not allowed in tests");
        assert_eq!(r["response"]["response"]["behavior"], json!("deny"));
        assert_eq!(r["response"]["response"]["message"], json!("not allowed in tests"));
        assert_eq!(r["response"]["response"]["toolUseID"], json!("toolu_9"));
    }

    #[test]
    fn remote_control_request_builds_enable_and_disable_wire() {
        // Mirrors the VS Code extension SDK: {subtype:"remote_control", enabled, name?}.
        let on = remote_control_request("req-1", true, Some("My Project"));
        assert_eq!(on["type"], json!("control_request"));
        assert_eq!(on["request"]["subtype"], json!("remote_control"));
        assert_eq!(on["request"]["enabled"], json!(true));
        assert_eq!(on["request"]["name"], json!("My Project"));
        // No name (the toggle path) → the field is omitted, not null.
        let off = remote_control_request("req-2", false, None);
        assert_eq!(off["request"]["enabled"], json!(false));
        assert!(off["request"].get("name").is_none());
    }

    #[test]
    fn parse_remote_control_enable_success_yields_connected_with_url() {
        // The URL is doubly nested (response.response), like mcp_status/authenticate.
        let line = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "req-1",
                "response": {
                    "session_url": "https://claude.ai/code?session=abc",
                    "connect_url": "https://x"
                }
            }
        });
        let s = parse_remote_control(&line, true, None);
        assert_eq!(s.status, "connected");
        assert_eq!(s.session_url.as_deref(), Some("https://claude.ai/code?session=abc"));
        assert!(s.error.is_none());
    }

    #[test]
    fn parse_remote_control_disable_yields_disconnected() {
        let line = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "r", "response": {} }
        });
        let s = parse_remote_control(&line, false, None);
        assert_eq!(s.status, "disconnected");
        assert!(s.session_url.is_none());
        assert!(s.error.is_none());
    }

    #[test]
    fn parse_remote_control_rejection_yields_error_message() {
        let line = json!({
            "type": "control_response",
            "response": { "subtype": "error", "request_id": "r" }
        });
        let s = parse_remote_control(&line, true, Some("Remote Control disabled by org policy"));
        assert_eq!(s.status, "error");
        assert_eq!(s.error.as_deref(), Some("Remote Control disabled by org policy"));
        assert!(s.session_url.is_none());
    }

    #[test]
    fn parse_remote_control_enable_without_url_is_error_not_fake_connected() {
        // A wire "success" that omits session_url must NOT show as connected (there'd
        // be no link to actually control the session) — it surfaces as an error.
        let line = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "r", "response": {} }
        });
        let s = parse_remote_control(&line, true, None);
        assert_eq!(s.status, "error");
        assert!(s.session_url.is_none());
        assert!(s.error.is_some());
    }

    #[test]
    fn effort_level_validation_matches_the_cli_enum() {
        // The five the runtime control accepts in 2.1.187 (`gD`). `"max"` became a
        // real runtime level here — verified live (set it on Opus 4.8 / Sonnet 4.6,
        // read it back via get_settings); up to 2.1.186 it was swallowed.
        for ok in ["low", "medium", "high", "xhigh", "max"] {
            assert!(is_valid_effort_level(ok), "{ok} should be valid");
        }
        assert!(!is_valid_effort_level("ultracode"), "'ultracode' is a separate flag, not an effort");
        assert!(!is_valid_effort_level("banana"));
    }

    #[test]
    fn effort_request_carries_camelcase_key() {
        let r = set_effort_level_request("e-1", "high", false);
        assert_eq!(r["request"]["subtype"], json!("apply_flag_settings"));
        assert_eq!(r["request"]["settings"]["effortLevel"], json!("high"));
        // Ultracode off: the key is ABSENT, so the request never touches the flag.
        assert!(!r["request"]["settings"].as_object().unwrap().contains_key("ultracode"));
    }

    /// With ultracode on, the effort change re-asserts it in the SAME request — sent
    /// alone, an effort move switches it off (verified live on 2.1.286).
    #[test]
    fn effort_request_keeps_ultracode_in_the_same_request() {
        let r = set_effort_level_request("e-2", "medium", true);
        assert_eq!(r["request"]["settings"]["effortLevel"], json!("medium"));
        assert_eq!(r["request"]["settings"]["ultracode"], json!(true));
    }

    #[test]
    fn ultracode_on_is_true_off_is_null() {
        // Enabling sends `true`; disabling sends `null` (deletes the key) — NOT false.
        let on = set_ultracode_request("u-1", true);
        assert_eq!(on["request"]["settings"]["ultracode"], json!(true));
        let off = set_ultracode_request("u-2", false);
        assert_eq!(off["request"]["settings"]["ultracode"], Value::Null);
        // The key must be PRESENT-and-null, so the CLI deletes it (not absent).
        assert!(off["request"]["settings"].as_object().unwrap().contains_key("ultracode"));
    }

    #[test]
    fn get_settings_request_shape() {
        let r = get_settings_request("g-1");
        assert_eq!(r["type"], json!("control_request"));
        assert_eq!(r["request"]["subtype"], json!("get_settings"));
    }

    #[test]
    fn parses_get_settings_applied() {
        let line = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "g-1",
                "response": { "applied": { "model": "claude-sonnet-4-6", "effort": "high", "ultracode": false } }
            }
        });
        let applied = parse_get_settings_applied(&line).expect("applied present");
        assert_eq!(applied.model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(applied.effort.as_deref(), Some("high"));
        assert_eq!(applied.ultracode, Some(false));
        // An older CLI without the availability fields: unknown, never a verdict.
        assert_eq!(applied.ultracode_requested, None);
        assert_eq!(applied.ultracode_available, None);
        // A response with no `applied` yields None (so the caller skips it).
        let bare = json!({ "response": { "subtype": "success", "request_id": "x", "response": {} } });
        assert!(parse_get_settings_applied(&bare).is_none());
    }

    /// claude 2.1.285 reports an ultracode request it will not run: requested, but not
    /// available (workflows off / a model without xhigh) → `ultracode:false`.
    #[test]
    fn parses_ultracode_availability() {
        let line = json!({
            "response": {
                "subtype": "success",
                "request_id": "g-1",
                "response": { "applied": {
                    "model": "claude-haiku-4-5", "effort": null, "ultracode": false,
                    "ultracodeRequested": true, "ultracodeAvailable": false
                } }
            }
        });
        let applied = parse_get_settings_applied(&line).expect("applied present");
        assert_eq!(applied.ultracode, Some(false));
        assert_eq!(applied.ultracode_requested, Some(true));
        assert_eq!(applied.ultracode_available, Some(false));
    }

    #[test]
    fn generate_session_title_request_shape() {
        let r = generate_session_title_request("t-1", "Help me fix the login bug");
        assert_eq!(r["type"], json!("control_request"));
        assert_eq!(r["request_id"], json!("t-1"));
        assert_eq!(r["request"]["subtype"], json!("generate_session_title"));
        // The user's text is preserved VERBATIM (and first), with the brevity hint
        // appended after it — the binary summarizes the whole thing into a short title.
        let desc = r["request"]["description"].as_str().expect("description is a string");
        assert!(
            desc.starts_with("Help me fix the login bug"),
            "user text must lead the description, got: {desc:?}"
        );
        assert!(
            desc.contains("at most 5 words"),
            "the brevity hint must be appended, got: {desc:?}"
        );
        // persist:false — Tosse stores the name itself; the binary must NOT write an
        // ai-title into its transcript.
        assert_eq!(r["request"]["persist"], json!(false));
    }

    #[test]
    fn parses_generated_title_from_doubly_nested_response() {
        let line = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "t-1",
                "response": { "title": "  Fix du bug de login  " }
            }
        });
        // Trimmed to the inner text.
        assert_eq!(parse_generate_session_title(&line).as_deref(), Some("Fix du bug de login"));
        // A blank/missing title yields None (so the caller keeps the placeholder).
        let blank = json!({ "response": { "response": { "title": "   " } } });
        assert!(parse_generate_session_title(&blank).is_none());
        let missing = json!({ "response": { "response": {} } });
        assert!(parse_generate_session_title(&missing).is_none());
    }

    #[test]
    fn parses_control_response_success_and_error() {
        let ok = json!({ "response": { "subtype": "success", "request_id": "a-1" } });
        let r = parse_control_response(&ok).expect("parses");
        assert_eq!(r.request_id, "a-1");
        assert!(r.ok);
        assert!(r.error.is_none());

        let err = json!({ "response": { "subtype": "error", "request_id": "a-2", "error": "nope" } });
        let r = parse_control_response(&err).expect("parses");
        assert!(!r.ok);
        assert_eq!(r.error.as_deref(), Some("nope"));
    }

    #[test]
    fn parses_permission_mode_ack() {
        let line = json!({
            "response": { "subtype": "success", "request_id": "p-1", "response": { "mode": "plan" } }
        });
        assert_eq!(parse_set_permission_mode_ack(&line).as_deref(), Some("plan"));
    }

    #[test]
    fn spawn_demotes_bypass_only_without_the_unlock_flag() {
        // Without the opt-in (no --allow-dangerously-skip-permissions) bypass is demoted
        // up front: the CLI would otherwise RUN a spawn-flag bypass (verified 2.1.293).
        assert_eq!(permission_mode_for_spawn("bypassPermissions", false), "default");
        assert_eq!(permission_mode_for_spawn("bypassPermissions", true), "bypassPermissions");
        // Every other mode is untouched, flag or not — the flag gates bypass ONLY.
        for mode in ["auto", "default", "plan", "acceptEdits"] {
            assert_eq!(permission_mode_for_spawn(mode, false), mode);
            assert_eq!(permission_mode_for_spawn(mode, true), mode);
        }
    }

    #[test]
    fn initialize_reports_the_live_permission_mode() {
        // Shape verified against 2.1.293 (sent on a fresh process and again on one
        // already initialized — both answer with the mode it runs in).
        let line = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "tosse-1",
                "response": { "commands": [], "current_permission_mode": "acceptEdits", "pid": 42 }
            }
        });
        assert_eq!(parse_initialize_permission_mode(&line).as_deref(), Some("acceptEdits"));
        let older = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "tosse-1", "response": { "commands": [] } }
        });
        assert_eq!(parse_initialize_permission_mode(&older), None);
    }

    #[test]
    fn a_bypass_refusal_for_want_of_the_unlock_is_recognized() {
        assert!(is_bypass_unlock_refusal(
            "Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions"
        ));
        assert!(!is_bypass_unlock_refusal("Plan mode is disabled by your organization"));
    }

    #[test]
    fn permission_modes_round_trip_their_wire_tokens() {
        for mode in [
            PermissionMode::AcceptEdits,
            PermissionMode::Auto,
            PermissionMode::BypassPermissions,
            PermissionMode::Default,
            PermissionMode::DontAsk,
            PermissionMode::Plan,
        ] {
            assert_eq!(PermissionMode::from_wire(mode.as_wire()), Some(mode));
        }
        assert_eq!(PermissionMode::from_wire("manual"), Some(PermissionMode::Default), "2.1.293's spelling");
        assert_eq!(PermissionMode::from_wire("bubble"), None);
    }

    #[test]
    fn stop_task_request_shape() {
        // The exact wire the official extension sends: subtype `stop_task` (NOT
        // `task_stop`) with the `task_id` inside the `request` envelope. Verified
        // verbatim against extension.js — must not drift.
        let r = stop_task_request("s-1", "tk_abc");
        assert_eq!(r["type"], json!("control_request"));
        assert_eq!(r["request_id"], json!("s-1"));
        assert_eq!(r["request"]["subtype"], json!("stop_task"));
        assert_eq!(r["request"]["task_id"], json!("tk_abc"));
    }

    #[test]
    fn parses_mcp_status_response() {
        // Shaped exactly like a real `mcp_status` control_response (verified live):
        // doubly-nested `response.response.mcpServers`, per-server config + tools.
        let line = json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "tosse-7",
                "response": {
                    "mcpServers": [
                        {
                            "name": "playwright",
                            "status": "connected",
                            "scope": "user",
                            "config": { "type": "stdio", "command": "npx", "args": ["-y", "@playwright/mcp@latest"] },
                            "tools": [{ "name": "browser_close" }, { "name": "browser_click" }]
                        },
                        {
                            "name": "claude.ai Google Drive",
                            "status": "needs-auth",
                            "scope": "claudeai"
                        }
                    ]
                }
            }
        });
        let servers = parse_mcp_status(&line);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[0].name, "playwright");
        assert_eq!(servers[0].status, "connected");
        assert_eq!(servers[0].scope.as_deref(), Some("user"));
        assert_eq!(servers[0].transport.as_deref(), Some("stdio"));
        assert_eq!(servers[0].command.as_deref(), Some("npx"));
        assert_eq!(servers[0].tool_count, 2);
        assert_eq!(servers[0].tools, vec!["browser_close", "browser_click"]);
        assert_eq!(servers[1].name, "claude.ai Google Drive");
        assert_eq!(servers[1].status, "needs-auth");
        assert_eq!(servers[1].scope.as_deref(), Some("claudeai"));
        assert_eq!(servers[1].tool_count, 0);
    }

    /// The reply to `mcp_authenticate`, as `{response:{response:<payload>}}`.
    fn auth_reply(payload: Value) -> Value {
        json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "x", "response": payload } })
    }

    /// REGRESSION (claude 2.1.293, verified in the binary): a loopback flow — the only kind we
    /// start, no `redirectUri` sent — answers `requiresUserAction:true` too. The CLI's own
    /// listener completes it: no paste-back, so the UI must not fail the sign-in.
    #[test]
    fn mcp_authenticate_loopback_flow_needs_no_paste_back() {
        let r = parse_mcp_authenticate(
            &auth_reply(json!({
                "authUrl": "https://auth.example/authorize?x=1",
                "requiresUserAction": true,
                "callbackExpected": true,
                "redirectScheme": "localhost",
                "state": "s1",
                "callbackPort": 53120
            })),
            None,
        );
        assert_eq!(r.auth_url.as_deref(), Some("https://auth.example/authorize?x=1"));
        assert!(r.requires_user_action, "the wire flag is carried verbatim");
        assert!(!r.needs_callback_paste);
    }

    #[test]
    fn mcp_authenticate_custom_redirect_needs_the_callback_delivered() {
        let r = parse_mcp_authenticate(
            &auth_reply(json!({
                "authUrl": "https://auth.example/a",
                "requiresUserAction": true,
                "callbackExpected": true,
                "redirectScheme": "custom",
                "state": "s1"
            })),
            None,
        );
        assert!(r.needs_callback_paste);
    }

    #[test]
    fn mcp_authenticate_connector_reply_expects_no_callback() {
        // A claude.ai connector: the sign-in completes on claude.ai.
        let r = parse_mcp_authenticate(
            &auth_reply(json!({ "authUrl": "https://claude.ai/x", "requiresUserAction": true, "callbackExpected": false })),
            None,
        );
        assert!(!r.needs_callback_paste);
    }

    #[test]
    fn mcp_authenticate_older_reply_keeps_reading_requires_user_action() {
        // No `callbackExpected` (a CLI before 2.1.29x): the flag meant the paste-back.
        let paste = parse_mcp_authenticate(
            &auth_reply(json!({ "authUrl": "https://a", "requiresUserAction": true })),
            None,
        );
        assert!(paste.needs_callback_paste);
        let done = parse_mcp_authenticate(&auth_reply(json!({ "requiresUserAction": false })), None);
        assert!(!done.needs_callback_paste);
        assert_eq!(done.auth_url, None);
    }

    /// The server's own icon crosses only as `https:` or `data:image/`.
    #[test]
    fn parse_mcp_status_keeps_only_safe_server_icons() {
        let line = json!({ "response": { "response": { "mcpServers": [
            { "name": "a", "status": "connected", "serverInfo": { "icons": [
                { "src": "javascript:alert(1)" }, { "src": "https://x.example/i.png" } ] } },
            { "name": "b", "status": "connected", "serverInfo": { "icons": [ { "src": "http://x.example/i.png" } ] } },
            { "name": "c", "status": "connected", "serverInfo": { "icons": [ { "src": "data:image/svg+xml;base64,PHN2Zy8+" } ] } }
        ] } } });
        let icons: Vec<Option<String>> = parse_mcp_status(&line).into_iter().map(|s| s.icon).collect();
        assert_eq!(
            icons,
            [Some("https://x.example/i.png".to_string()), None, Some("data:image/svg+xml;base64,PHN2Zy8+".to_string())]
        );
    }

    #[test]
    fn parse_mcp_status_tolerates_non_mcp_response() {
        // An unrelated control_response (e.g. an initialize ack) yields no servers.
        let line = json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "x", "response": { "commands": [] } } });
        assert!(parse_mcp_status(&line).is_empty());
    }

    #[test]
    fn parse_mcp_status_strips_url_query_token() {
        // A live http server whose config URL carries a token must NOT cross the IPC
        // boundary with the query intact (same invariant as the on-disk scanner).
        let line = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "x", "response": { "mcpServers": [
                { "name": "remote", "status": "connected", "scope": "user",
                  "config": { "type": "http", "url": "https://h/mcp?token=secret#frag" } }
            ] } }
        });
        let servers = parse_mcp_status(&line);
        assert_eq!(servers[0].url.as_deref(), Some("https://h/mcp"), "query + fragment stripped");
    }

    /// The conversation's overrides ride in `apply_flag_settings.settings`: both keys always
    /// present (`null` CLEARS one — verified live), empty rule lists omitted.
    #[test]
    fn session_overrides_request_shape() {
        let o = SessionOverrides {
            allow: vec![],
            ask: vec!["mcp__claude_ai_Slack__slack_send_message".into()],
            deny: vec!["mcp__claude_ai_Gmail".into(), "Agent(Explore)".into(), "Skill(tosse-workflow:pickup)".into()],
            enabled_plugins: [("tosse-workflow@tosse-plugins".to_string(), false)].into(),
            skill_overrides: [("build-app".to_string(), "off".to_string())].into(),
        };
        let req = session_overrides_request("r1", &o);
        assert_eq!(req["request"]["subtype"], "apply_flag_settings");
        assert_eq!(
            req["request"]["settings"],
            json!({
                "permissions": {
                    "ask": ["mcp__claude_ai_Slack__slack_send_message"],
                    "deny": ["mcp__claude_ai_Gmail", "Agent(Explore)", "Skill(tosse-workflow:pickup)"] },
                "enabledPlugins": { "tosse-workflow@tosse-plugins": false },
                "skillOverrides": { "build-app": "off" } })
        );
        let cleared = session_overrides_request("r2", &SessionOverrides::default());
        assert_eq!(
            cleared["request"]["settings"],
            json!({ "permissions": null, "enabledPlugins": null, "skillOverrides": null })
        );
        assert!(o.validate().is_ok());
        for bad in [
            SessionOverrides { allow: vec!["Bash".into()], ..Default::default() },
            SessionOverrides { deny: vec!["mcp__*".into()], ..Default::default() },
            SessionOverrides { enabled_plugins: [("no-marketplace".to_string(), true)].into(), ..Default::default() },
            // A named deny must name ONE thing: no bare tool, no wildcard, no injection.
            SessionOverrides { deny: vec!["Agent".into()], ..Default::default() },
            SessionOverrides { deny: vec!["Agent(*)".into()], ..Default::default() },
            SessionOverrides { deny: vec!["Skill(a) Bash".into()], ..Default::default() },
            // Agent/Skill rules are deny-only.
            SessionOverrides { allow: vec!["Agent(Explore)".into()], ..Default::default() },
            SessionOverrides { skill_overrides: [("x y".to_string(), "off".to_string())].into(), ..Default::default() },
            SessionOverrides { skill_overrides: [("pdf".to_string(), "on".to_string())].into(), ..Default::default() },
        ] {
            assert!(bad.validate().is_err(), "{bad:?} must be refused");
        }
    }

    /// Each tool carries its description and the server's read-only / destructive hints
    /// (keys `readOnly` / `destructive` in `mcp_status`, not the MCP spec's `…Hint`), and
    /// the plain name list stays in step with it.
    #[test]
    fn parse_mcp_status_reads_tool_hints() {
        let long = "x".repeat(MCP_TOOL_DESCRIPTION_MAX + 50);
        let line = json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": "x", "response": { "mcpServers": [
                { "name": "claude.ai Gmail", "status": "connected", "scope": "claudeai", "tools": [
                    { "name": "search_threads", "description": "Search mail",
                      "annotations": { "readOnly": true } },
                    { "name": "send_message", "description": long,
                      "annotations": { "readOnly": false, "destructive": true } },
                    { "name": "label_thread" }
                ] }
            ] } }
        });
        let s = &parse_mcp_status(&line)[0];
        assert_eq!(s.tools, vec!["search_threads", "send_message", "label_thread"]);
        assert_eq!(s.tool_info[0].read_only, Some(true));
        assert_eq!(s.tool_info[0].description.as_deref(), Some("Search mail"));
        assert_eq!(s.tool_info[1].destructive, Some(true));
        assert!(s.tool_info[1].description.as_deref().unwrap().ends_with('…'), "capped");
        assert_eq!(s.tool_info[2].read_only, None, "absent hint stays unknown");
    }

    /// Live probe: do session-scoped permission rules sent with `apply_flag_settings`
    /// land in the running session, and does a second call REPLACE the `permissions`
    /// key (so a rule can be removed)? Reads the session's live rules back with
    /// `list_permission_rules`. No model turn. Run with:
    ///   cargo test --lib --ignored live_flag_permissions_probe -- --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary; applies session permission rules and lists them back"]
    async fn live_flag_permissions_probe() {
        use crate::supervisor::protocol::CliMessage;
        use crate::supervisor::transport::{SpawnConfig, Transport};
        use std::time::Duration;

        let cwd = std::env::current_dir().unwrap();
        let (mut transport, mut rx) = Transport::spawn(SpawnConfig::new(cwd)).expect("claude should spawn");
        transport.send_line(initialize_request("probe-init", &[])).expect("send initialize");
        let ask = |rid: &str, body: Value| {
            transport.send_line(control_request(rid, body)).expect("send");
        };
        async fn wait(rx: &mut crate::supervisor::transport::InboundReceiver, rid: &str) -> Option<Value> {
            tokio::time::timeout(Duration::from_secs(20), async {
                while let Some(msg) = rx.recv().await {
                    if let CliMessage::ControlResponse(v) = msg {
                        if v.get("response").and_then(|r| r.get("request_id")).and_then(Value::as_str) == Some(rid) {
                            return Some(v);
                        }
                    }
                }
                None
            })
            .await
            .ok()
            .flatten()
        }
        let flag_rules = |v: &Option<Value>| -> Vec<String> {
            // Shape (2.1.280): response.response.state.rules = [{behavior, source, rule, …}].
            let rules = v.as_ref().and_then(|v| v.pointer("/response/response/state/rules"));
            rules
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|r| r.get("source").and_then(Value::as_str) == Some("flagSettings"))
                .map(|r| format!("{}:{}", r["behavior"].as_str().unwrap_or("?"), r["rule"].as_str().unwrap_or("?")))
                .collect()
        };
        tokio::time::sleep(Duration::from_secs(3)).await;
        let a = "mcp__claude_ai_Gmail__send_message";
        let b = "mcp__claude_ai_Slack__slack_send_message";
        ask("f1", json!({"subtype":"apply_flag_settings","settings":{"permissions":{"deny":[a],"ask":[b]}}}));
        eprintln!("apply #1 → {:?}", wait(&mut rx, "f1").await.map(|v| v["response"]["subtype"].clone()));
        ask("l1", json!({"subtype":"list_permission_rules"}));
        let l1 = wait(&mut rx, "l1").await;
        eprintln!("flag rules after #1: {:?}", flag_rules(&l1));
        if flag_rules(&l1).is_empty() {
            eprintln!("raw list_permission_rules: {}", l1.map(|v| v.to_string()).unwrap_or_default().chars().take(1500).collect::<String>());
        }
        ask("f2", json!({"subtype":"apply_flag_settings","settings":{"permissions":{"ask":[b]}}}));
        eprintln!("apply #2 → {:?}", wait(&mut rx, "f2").await.map(|v| v["response"]["subtype"].clone()));
        ask("l2", json!({"subtype":"list_permission_rules"}));
        eprintln!("flag rules after #2 (deny should be gone): {:?}", flag_rules(&wait(&mut rx, "l2").await));
        ask("f3", json!({"subtype":"apply_flag_settings","settings":{"permissions":null}}));
        eprintln!("apply #3 (null) → {:?}", wait(&mut rx, "f3").await.map(|v| v["response"]["subtype"].clone()));
        ask("l3", json!({"subtype":"list_permission_rules"}));
        eprintln!("flag rules after #3 (none): {:?}", flag_rules(&wait(&mut rx, "l3").await));
        transport.shutdown(false).await;
    }

    /// Live probe: can ONE session turn a plugin off through its flag layer? Applies
    /// `enabledPlugins:{id:false}`, then `reload_plugins`, and checks whether the plugin's
    /// commands leave the reloaded catalogue (and come back once the override is cleared).
    ///   cargo test --lib --ignored live_flag_plugins_probe -- --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary; toggles a plugin through the session flag layer"]
    async fn live_flag_plugins_probe() {
        use crate::supervisor::protocol::CliMessage;
        use crate::supervisor::transport::{SpawnConfig, Transport};
        use std::time::Duration;

        const PLUGIN: &str = "tosse-workflow@tosse-plugins";
        let cwd = std::env::current_dir().unwrap();
        let (mut transport, mut rx) = Transport::spawn(SpawnConfig::new(cwd)).expect("claude should spawn");
        let send = |rid: &str, body: Value| transport.send_line(control_request(rid, body)).expect("send");
        async fn wait(rx: &mut crate::supervisor::transport::InboundReceiver, rid: &str) -> Option<Value> {
            tokio::time::timeout(Duration::from_secs(30), async {
                while let Some(msg) = rx.recv().await {
                    if let CliMessage::ControlResponse(v) = msg {
                        if v.get("response").and_then(|r| r.get("request_id")).and_then(Value::as_str) == Some(rid) {
                            return Some(v);
                        }
                    }
                }
                None
            })
            .await
            .ok()
            .flatten()
        }
        let pickup = |v: &Option<Value>| {
            v.as_ref()
                .and_then(parse_initialize_commands)
                .map(|cmds| cmds.iter().filter(|c| c.name.contains("pickup")).map(|c| c.name.clone()).collect::<Vec<_>>())
        };
        transport.send_line(initialize_request("init", &[])).expect("init");
        eprintln!("at start: {:?}", pickup(&wait(&mut rx, "init").await));
        send("f1", json!({"subtype":"apply_flag_settings","settings":{"enabledPlugins":{PLUGIN:false}}}));
        eprintln!("apply off → {:?}", wait(&mut rx, "f1").await.map(|v| v["response"]["subtype"].clone()));
        send("r1", json!({"subtype":"reload_plugins"}));
        eprintln!("after reload (should be empty): {:?}", pickup(&wait(&mut rx, "r1").await));
        send("f2", json!({"subtype":"apply_flag_settings","settings":{"enabledPlugins":null}}));
        eprintln!("clear → {:?}", wait(&mut rx, "f2").await.map(|v| v["response"]["subtype"].clone()));
        send("r2", json!({"subtype":"reload_plugins"}));
        eprintln!("after reload (back): {:?}", pickup(&wait(&mut rx, "r2").await));
        transport.shutdown(false).await;
    }

    /// Live probe: confirm the `mcp_status` control request is answered by the real
    /// binary and DUMP the raw `control_response` so we can read the exact response
    /// shape (nesting + per-server fields) before building on it. Ignored by default
    /// (spawns claude: network + auth). Run with:
    ///   cargo test --lib --ignored live_mcp_status_probe -- --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary (network + auth); prints raw mcp_status responses"]
    async fn live_mcp_status_probe() {
        use crate::supervisor::protocol::CliMessage;
        use crate::supervisor::transport::{SpawnConfig, Transport};
        use std::time::Duration;

        let cwd = std::env::current_dir().unwrap();
        let (mut transport, mut rx) =
            Transport::spawn(SpawnConfig::new(cwd)).expect("claude should spawn");
        transport
            .send_line(initialize_request("probe-init", &[]))
            .expect("send initialize");

        // MCP servers connect asynchronously after startup, so query a few times
        // with delays to watch the statuses settle (pending → connected/needs-auth).
        for round in 0..3 {
            tokio::time::sleep(Duration::from_secs(6)).await;
            let rid = format!("probe-mcp-{round}");
            transport
                .send_line(mcp_status_request(&rid))
                .expect("send mcp_status");
            let resp = tokio::time::timeout(Duration::from_secs(20), async {
                while let Some(msg) = rx.recv().await {
                    if let CliMessage::ControlResponse(v) = msg {
                        let echoed = v
                            .get("response")
                            .and_then(|r| r.get("request_id"))
                            .and_then(|x| x.as_str());
                        if echoed == Some(rid.as_str()) {
                            return Some(v);
                        }
                    }
                }
                None
            })
            .await
            .ok()
            .flatten();
            eprintln!("=== mcp_status round {round} ===");
            let servers = resp
                .as_ref()
                .and_then(|v| v.get("response"))
                .and_then(|r| r.get("response"))
                .and_then(|r| r.get("mcpServers"))
                .and_then(|s| s.as_array());
            match servers {
                Some(list) => {
                    for s in list {
                        let name = s.get("name").and_then(Value::as_str).unwrap_or("?");
                        let status = s.get("status").and_then(Value::as_str).unwrap_or("?");
                        let scope = s.get("scope").and_then(Value::as_str).unwrap_or("-");
                        let ntools = s.get("tools").and_then(Value::as_array).map_or(0, |t| t.len());
                        eprintln!("  {name:42} status={status:14} scope={scope:10} tools={ntools}");
                        // The first few tools verbatim: their `name` spelling (bare, or
                        // already `mcp__…`?) and the `annotations` keys the rows rely on.
                        for t in s.get("tools").and_then(Value::as_array).into_iter().flatten().take(3) {
                            let mut t = t.clone();
                            if let Some(o) = t.as_object_mut() {
                                o.remove("description");
                            }
                            eprintln!("      {t}");
                        }
                    }
                }
                None => eprintln!("  <no mcpServers in response>"),
            }
        }
        transport.shutdown(false).await;
    }

    /// Live capture: reproduce the "sub-agent woken via SendMessage" bug and DUMP the
    /// wire, so we can see how a re-activated background agent is correlated —
    /// specifically whether the wake emits a fresh `task_started`, its `task_type`, and
    /// whether its `tool_use_id` is the NEW `SendMessage` block, the ORIGINAL `Agent`
    /// block, or absent. The extension we have (2.1.181) predates this feature, so the
    /// only source of truth is the installed binary. Ignored by default (spawns claude:
    /// network + auth + a real sub-agent run). Run with:
    ///   cargo test --lib --ignored live_capture_subagent_wake -- --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary; captures the SendMessage-wake-a-background-agent wire"]
    async fn live_capture_subagent_wake() {
        use crate::supervisor::protocol::{CliMessage, SystemMsg};
        use crate::supervisor::transport::{self, SpawnConfig, Transport};
        use std::io::Write as _;
        use std::time::{Duration, Instant};

        // Log both to stderr (--nocapture) and to a file for later inspection.
        let log_path = std::env::var("TOSSE_WAKE_LOG")
            .unwrap_or_else(|_| "/tmp/wake_capture.log".to_string());
        let mut file = std::fs::File::create(&log_path).ok();
        macro_rules! logln { ($($a:tt)*) => {{
            let s = format!($($a)*);
            eprintln!("{s}");
            if let Some(f) = file.as_mut() { let _ = writeln!(f, "{s}"); }
        }}; }

        let cwd = std::env::current_dir().unwrap();
        let mut cfg = SpawnConfig::new(cwd);
        // Allowlist the tools the parent + sub-agent might touch so nothing blocks on a
        // permission prompt (we also auto-allow below, belt-and-suspenders).
        cfg.allowed_tools = [
            "Agent", "Task", "SendMessage", "Bash", "Read", "Grep", "Glob",
            "TaskOutput", "AgentOutput", "BashOutput", "TodoWrite", "Write", "Edit", "LS",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let (mut transport, mut rx) = Transport::spawn(cfg).expect("claude should spawn");
        transport
            .send_line(initialize_request("cap-init", &[]))
            .expect("send initialize");

        // Pull the tool_use blocks (id, name, input) out of an assistant `message` Value.
        fn tool_uses(msg: &Value) -> Vec<(String, String, Value)> {
            let mut out = Vec::new();
            if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                for b in arr {
                    if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                        out.push((
                            b.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                            b.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                            b.get("input").cloned().unwrap_or(Value::Null),
                        ));
                    }
                }
            }
            out
        }
        // Flatten a user `message` Value's tool_result blocks to (tool_use_id, text).
        fn tool_results(msg: &Value) -> Vec<(String, String)> {
            let mut out = Vec::new();
            if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                for b in arr {
                    if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let id = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("").to_string();
                        let text = match b.get("content") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Array(a)) => a
                                .iter()
                                .filter_map(|x| x.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join(" "),
                            _ => String::new(),
                        };
                        out.push((id, text));
                    }
                }
            }
            out
        }

        // Phase 1: launch ONE detached background sub-agent that stays BUSY for a few
        // seconds (a Bash `sleep`), so we can observe what a "running" sub-agent looks
        // like on the wire — the control for the wake below.
        let launch = "Use the Agent tool with run_in_background set to true to launch ONE detached \
            background sub-agent. Its prompt must instruct it to FIRST run the bash command \
            `sleep 6` and then reply with exactly the word BANANA. Use subagent_type \
            \"general-purpose\". After launching it, end your turn immediately without doing \
            anything else.";
        transport
            .send_line(transport::user_message(launch, &uuid::Uuid::new_v4().to_string()))
            .expect("send launch");

        let mut agent_id: Option<String> = None; // the resumable agentId (a...-...)
        let mut agent_tool_use_id: Option<String> = None; // the launching Agent tool_use id
        let mut sub_task_id: Option<String> = None; // the sub-agent's local_agent task_id
        let mut wake_sent = false;
        let mut wake_task_started_seen = false;
        // Set once a POST-wake event re-flips the sub-agent task to a non-terminal state
        // (a fresh `task_started`, or a `task_updated`/`task_progress` with a running-ish
        // status). This is the fix-critical signal: does a woken agent re-enter "running"?
        let mut wake_running_seen = false;
        let mut wake_time: Option<Instant> = None;

        let deadline = Instant::now() + Duration::from_secs(300);
        while Instant::now() < deadline {
            let msg = match tokio::time::timeout(Duration::from_secs(120), rx.recv()).await {
                Ok(Some(m)) => m,
                Ok(None) => { logln!("<stdout closed>"); break; }
                Err(_) => { logln!("<recv timeout>"); break; }
            };
            match msg {
                CliMessage::ControlRequest(v) => {
                    // Auto-allow any permission prompt; error any other inbound request so
                    // the CLI never hangs waiting on us.
                    if let Some((rid, body)) = parse_inbound_control(&v) {
                        match body {
                            Ok(InboundControl::CanUseTool(req)) => {
                                logln!("[perm] allow {} tool_use_id={}", req.tool_name, req.tool_use_id);
                                let _ = transport.send_line(permission_allow_response(
                                    &rid, &req.tool_use_id, req.input.clone(),
                                ));
                            }
                            _ => {
                                let _ = transport.send_line(control_error_response(&rid, "unsupported"));
                            }
                        }
                    }
                }
                CliMessage::Assistant(a) => {
                    let parent = a.parent_tool_use_id.as_deref();
                    for (id, name, input) in tool_uses(&a.message) {
                        logln!("[assistant tool_use] parent={:?} name={name} id={id} input={}",
                            parent, serde_json::to_string(&input).unwrap_or_default());
                        if (name == "Agent" || name == "Task") && agent_tool_use_id.is_none() {
                            agent_tool_use_id = Some(id.clone());
                        }
                        if name == "SendMessage" {
                            logln!("[wake] SendMessage tool_use id={id} input={}",
                                serde_json::to_string(&input).unwrap_or_default());
                        }
                    }
                }
                CliMessage::User(u) => {
                    // A sub-agent's own prompt (launch OR wake) streams as a TEXT user line
                    // under its spawning tool_use — log it so the wake's correlation key
                    // (which parent, which text) is visible.
                    if let Some(parent) = u.parent_tool_use_id.as_deref() {
                        let text = match u.message.get("content") {
                            Some(Value::String(s)) => s.clone(),
                            Some(Value::Array(a)) => a
                                .iter()
                                .filter(|x| x.get("type").and_then(Value::as_str) == Some("text"))
                                .filter_map(|x| x.get("text").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join(" "),
                            _ => String::new(),
                        };
                        if !text.is_empty() {
                            let head: String = text.chars().take(240).collect();
                            logln!("[sub user text] parent={parent} uuid={:?} text={:?}", u.uuid, head);
                        }
                    }
                    for (id, text) in tool_results(&u.message) {
                        let head: String = text.chars().take(240).collect();
                        logln!("[tool_result] tool_use_id={id} text={:?}", head);
                        // Parse the resumable agentId out of the Agent launch ack.
                        if agent_id.is_none() {
                            if let Some(m) = text.split("agentId:").nth(1) {
                                let raw = m.trim();
                                let id: String = raw
                                    .chars()
                                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                                    .collect();
                                if !id.is_empty() {
                                    logln!("[agentId] resolved => {id}");
                                    agent_id = Some(id);
                                }
                            }
                        }
                    }
                }
                CliMessage::System(SystemMsg::TaskStarted(t)) => {
                    logln!("[task_started] task_id={} tool_use_id={:?} task_type={:?} subagent_type={:?} description={:?}",
                        t.task_id, t.tool_use_id, t.task_type, t.subagent_type, t.description);
                    if t.task_type.as_deref() == Some("local_agent") {
                        if !wake_sent {
                            sub_task_id = Some(t.task_id.clone());
                        } else {
                            wake_task_started_seen = true;
                            wake_running_seen = true;
                            logln!("[WAKE task_started] >>> task_id={} tool_use_id={:?} (original Agent tool_use_id was {:?}) task_type={:?}",
                                t.task_id, t.tool_use_id, agent_tool_use_id, t.task_type);
                        }
                    }
                }
                CliMessage::System(SystemMsg::TaskProgress(t)) => {
                    logln!("[task_progress] task_id={} tool_use_id={:?} description={:?}",
                        t.task_id, t.tool_use_id, t.description);
                    if wake_sent && sub_task_id.as_deref() == Some(t.task_id.as_str()) {
                        wake_running_seen = true;
                        logln!("[WAKE task_progress] >>> woken agent is active (task_id={})", t.task_id);
                    }
                }
                CliMessage::System(SystemMsg::TaskUpdated(t)) => {
                    let status = t.patch.as_ref().and_then(|p| p.status.clone());
                    logln!("[task_updated] task_id={} status={:?}", t.task_id, status);
                    let running_ish = matches!(
                        status.as_deref(),
                        Some("running") | Some("in_progress") | Some("queued") | Some("active") | Some("started")
                    );
                    if wake_sent && running_ish && sub_task_id.as_deref() == Some(t.task_id.as_str()) {
                        wake_running_seen = true;
                        logln!("[WAKE task_updated running] >>> task_id={} status={:?}", t.task_id, status);
                    }
                }
                CliMessage::System(SystemMsg::TaskNotification(t)) => {
                    logln!("[task_notification] task_id={} tool_use_id={:?} status={:?} output_file={:?}",
                        t.task_id, t.tool_use_id, t.status, t.output_file);
                    // The sub-agent finished → wake it via SendMessage (once).
                    let is_sub = sub_task_id.as_deref() == Some(t.task_id.as_str());
                    if is_sub && !wake_sent {
                        if let Some(aid) = agent_id.clone() {
                            logln!("=== SUB-AGENT FINISHED; sending SendMessage wake to {aid} ===");
                            let wake = format!(
                                "Use the SendMessage tool to resume the background sub-agent you \
                                 launched. Set `to` to exactly \"{aid}\", set `summary` to \"kiwi \
                                 after sleep\", and set `message` to \"First run the bash command \
                                 `sleep 8`, then reply with exactly the word KIWI.\". Do nothing else."
                            );
                            let _ = transport.send_line(
                                transport::user_message(wake, &uuid::Uuid::new_v4().to_string()),
                            );
                            wake_sent = true;
                            wake_time = Some(Instant::now());
                        } else {
                            logln!("!! sub-agent finished but no agentId parsed — cannot wake");
                        }
                    } else if wake_sent && is_sub {
                        // A terminal notification AFTER the wake: the woken agent settled.
                        // Only stop once we've observed whether it re-entered "running" (or
                        // enough time passed that we can conclude it never did).
                        logln!("=== post-wake task_notification (woken agent settled); wake_running_seen={wake_running_seen} ===");
                        if wake_running_seen
                            || wake_time.map_or(false, |w| w.elapsed() > Duration::from_secs(12))
                        {
                            break;
                        }
                    }
                }
                CliMessage::Result(_) => {
                    logln!("[result] (turn ended)");
                }
                _ => {}
            }
        }

        logln!("=== CAPTURE SUMMARY ===");
        logln!("agent_tool_use_id (launch) = {:?}", agent_tool_use_id);
        logln!("agent_id (resumable)       = {:?}", agent_id);
        logln!("sub_task_id (1st run)      = {:?}", sub_task_id);
        logln!("wake_sent                  = {wake_sent}");
        logln!("wake_task_started_seen     = {wake_task_started_seen}  (fresh task_started on wake?)");
        logln!("wake_running_seen          = {wake_running_seen}  (woken agent re-entered running?)");
        logln!("log written to {log_path}");
        transport.shutdown(false).await;
    }

    /// Live probe: does the composer's Stop (`interrupt`) spare running background tasks
    /// once the session declared `perTaskStopAffordance`, and does `stop_task` then stop
    /// them one by one? Runs the same scenario twice — the conversation-session
    /// `initialize` (declared) and the bare probe one (not declared) — so the contrast is
    /// the proof, not the absence of an event. Ignored by default (spawns claude: network
    /// + auth + a sub-agent). Run with:
    ///   cargo test --lib --ignored live_interrupt_spares_background_tasks -- --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary; interrupts a turn with background tasks running"]
    async fn live_interrupt_spares_background_tasks() {
        let declared = interrupt_with_background_tasks(true).await;
        let bare = interrupt_with_background_tasks(false).await;
        eprintln!("=== VERDICT declared={declared:?} bare={bare:?} ===");
        assert!(!declared.agent_killed_by_interrupt, "declared: Stop must spare the background agent");
        assert!(declared.all_stopped_by_stop_task, "declared: stop_task must stop each survivor");
        assert!(bare.agent_killed_by_interrupt, "bare: Stop kills the background agent (fail closed)");
    }

    #[derive(Debug, Default)]
    struct InterruptOutcome {
        /// Ended `killed` / `stopped` before any `stop_task` was sent. An agent that
        /// finishes on its own (`completed`) in the meantime was spared.
        agent_killed_by_interrupt: bool,
        shell_killed_by_interrupt: bool,
        all_stopped_by_stop_task: bool,
    }

    async fn interrupt_with_background_tasks(declare: bool) -> InterruptOutcome {
        use crate::supervisor::protocol::{CliMessage, SystemMsg};
        use crate::supervisor::transport::{self, SpawnConfig, Transport};
        use std::collections::{HashMap, HashSet};
        use std::time::{Duration, Instant};

        let tag = if declare { "declared" } else { "bare" };
        let mut cfg = SpawnConfig::new(std::env::temp_dir());
        cfg.model = Some("sonnet".into());
        cfg.effort = Some("low".into());
        cfg.allowed_tools = ["Agent", "Task", "Bash"].iter().map(|s| s.to_string()).collect();
        let (mut transport, mut rx) = Transport::spawn(cfg).expect("claude should spawn");
        let init = if declare {
            session_initialize_request("pts-init", &[], false)
        } else {
            initialize_request("pts-init", &[])
        };
        transport.send_line(init).expect("send initialize");

        let prompt = "Make these three tool calls together, in ONE assistant message, then stop: \
            (1) Bash with run_in_background set to true, command `sleep 50; echo BG_SHELL`; \
            (2) Agent with run_in_background set to true, subagent_type \"general-purpose\", \
            prompt \"Run the bash command `sleep 50`, then reply with exactly DONE.\"; \
            (3) Bash in the FOREGROUND (no run_in_background), command `sleep 90`. \
            Do not do anything else.";
        transport
            .send_line(transport::user_message(prompt, &uuid::Uuid::new_v4().to_string()))
            .expect("send prompt");

        // task_id → task_type ("local_agent" / "local_bash"), and the terminal statuses seen.
        let mut tasks: HashMap<String, String> = HashMap::new();
        let mut ended: HashMap<String, String> = HashMap::new();
        let mut foreground_seen = false;
        let mut interrupted_at: Option<Instant> = None;
        let mut turn_ended = false;
        let mut stop_sent_at: Option<Instant> = None;
        let mut stop_targets: HashSet<String> = HashSet::new();
        let mut outcome = InterruptOutcome::default();
        let terminal = |s: &str| !matches!(s, "running" | "pending" | "in_progress" | "queued");

        let deadline = Instant::now() + Duration::from_secs(240);
        while Instant::now() < deadline {
            // Fire the interrupt once both background tasks run and the foreground sleep
            // holds the turn open.
            if interrupted_at.is_none()
                && foreground_seen
                && tasks.values().any(|t| t == "local_agent")
                && tasks.values().any(|t| t == "local_bash")
            {
                tokio::time::sleep(Duration::from_secs(2)).await;
                eprintln!("[{tag}] >>> interrupt");
                transport.send_line(interrupt_request("pts-int")).expect("send interrupt");
                interrupted_at = Some(Instant::now());
            }
            // 10 s after the turn ended, judge who survived; then stop the survivors.
            if let (true, Some(at), None) = (turn_ended, interrupted_at, stop_sent_at) {
                if at.elapsed() > Duration::from_secs(10) {
                    let killed = |kind: &str| {
                        tasks.iter().any(|(id, t)| {
                            t == kind
                                && matches!(ended.get(id).map(String::as_str), Some("killed" | "stopped"))
                        })
                    };
                    outcome.agent_killed_by_interrupt = killed("local_agent");
                    outcome.shell_killed_by_interrupt = killed("local_bash");
                    eprintln!("[{tag}] after interrupt: tasks={tasks:?} ended={ended:?}");
                    stop_targets = tasks.keys().filter(|id| !ended.contains_key(*id)).cloned().collect();
                    if stop_targets.is_empty() {
                        break;
                    }
                    for (i, id) in stop_targets.iter().enumerate() {
                        eprintln!("[{tag}] >>> stop_task {id}");
                        let _ = transport.send_line(stop_task_request(&format!("pts-stop-{i}"), id));
                    }
                    stop_sent_at = Some(Instant::now());
                }
            }
            if let Some(at) = stop_sent_at {
                if stop_targets.iter().all(|id| ended.contains_key(id)) {
                    outcome.all_stopped_by_stop_task = true;
                    break;
                }
                if at.elapsed() > Duration::from_secs(20) {
                    break;
                }
            }

            let msg = match tokio::time::timeout(Duration::from_secs(1), rx.recv()).await {
                Ok(Some(m)) => m,
                Ok(None) => { eprintln!("[{tag}] <stdout closed>"); break; }
                Err(_) => continue,
            };
            match msg {
                CliMessage::ControlRequest(v) => {
                    if let Some((rid, body)) = parse_inbound_control(&v) {
                        match body {
                            Ok(InboundControl::CanUseTool(req)) => {
                                let _ = transport.send_line(permission_allow_response(
                                    &rid, &req.tool_use_id, req.input.clone(),
                                ));
                            }
                            _ => {
                                let _ = transport.send_line(control_error_response(&rid, "unsupported"));
                            }
                        }
                    }
                }
                CliMessage::ControlResponse(v) => eprintln!("[{tag}] control_response {v}"),
                CliMessage::Assistant(a) => {
                    let main = a.parent_tool_use_id.is_none();
                    for b in a.message.get("content").and_then(Value::as_array).into_iter().flatten() {
                        if b.get("type").and_then(Value::as_str) != Some("tool_use") {
                            continue;
                        }
                        let input = b.get("input").cloned().unwrap_or(Value::Null);
                        eprintln!(
                            "[{tag}] tool_use parent={:?} {} id={} {input}",
                            a.parent_tool_use_id, b["name"], b["id"]
                        );
                        let background = input.get("run_in_background").and_then(Value::as_bool) == Some(true);
                        if main && b["name"] == "Bash" && !background {
                            foreground_seen = true;
                        }
                    }
                }
                CliMessage::System(SystemMsg::TaskStarted(t)) => {
                    eprintln!(
                        "[{tag}] task_started {} {:?} tool_use_id={:?} {:?}",
                        t.task_id, t.task_type, t.tool_use_id, t.description
                    );
                    if let Some(kind) = t.task_type {
                        tasks.insert(t.task_id, kind);
                    }
                }
                CliMessage::System(SystemMsg::TaskUpdated(t)) => {
                    let status = t.patch.and_then(|p| p.status);
                    eprintln!("[{tag}] task_updated {} {status:?}", t.task_id);
                    if let Some(s) = status.filter(|s| terminal(s)) {
                        ended.entry(t.task_id).or_insert(s);
                    }
                }
                CliMessage::System(SystemMsg::TaskNotification(t)) => {
                    eprintln!("[{tag}] task_notification {} {:?}", t.task_id, t.status);
                    ended.entry(t.task_id).or_insert(t.status.unwrap_or_default());
                }
                CliMessage::Result(r) => {
                    eprintln!("[{tag}] result {r:?}");
                    if interrupted_at.is_some() {
                        turn_ended = true;
                    }
                }
                _ => {}
            }
        }
        eprintln!("[{tag}] outcome {outcome:?} ended={ended:?}");
        transport.shutdown(false).await;
        outcome
    }

    /// Live capture: does a MODEL-invoked skill's SKILL.md body leak as a user turn?
    /// The body arrives as an `isMeta:true` user line (dropped by `ingest_user` L805 +
    /// `history.rs::push_user`). But `--replay-user-messages` (unconditional) ALSO
    /// re-emits user lines on stdout — if the replay echo of the injected body drops
    /// `isMeta`, the L805 guard misses it and the body surfaces as a fake user bubble.
    /// This is LIVE-ONLY: a reload reads the on-disk `isMeta:true` line and drops it, so
    /// the bug vanishes on restart. This probe logs every `user` line's
    /// (uuid, isMeta, isReplay) so we can see the body's ORIGINAL vs REPLAY shape and
    /// pick the fix (drop-by-isMeta is not enough; likely track the meta uuid like
    /// `sent_user_uuids`). Ignored by default (spawns claude: network + auth). Run with:
    ///   cargo test --lib --ignored live_capture_skill_body_replay -- --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary; captures the skill-body isMeta/replay wire"]
    async fn live_capture_skill_body_replay() {
        use crate::supervisor::protocol::CliMessage;
        use crate::supervisor::transport::{self, SpawnConfig, Transport};
        use std::io::Write as _;
        use std::time::{Duration, Instant};

        let log_path = std::env::var("TOSSE_SKILL_LOG")
            .unwrap_or_else(|_| "/tmp/skill_body_capture.log".to_string());
        let mut file = std::fs::File::create(&log_path).ok();
        macro_rules! logln { ($($a:tt)*) => {{
            let s = format!($($a)*);
            eprintln!("{s}");
            if let Some(f) = file.as_mut() { let _ = writeln!(f, "{s}"); }
        }}; }

        // A throwaway project skill in a temp cwd → zero side effects, deterministic
        // availability. Claude discovers `.claude/skills/<name>/SKILL.md` walking up from cwd.
        let tmp = std::env::temp_dir().join(format!("tosse-skill-probe-{}", uuid::Uuid::new_v4()));
        let skill_dir = tmp.join(".claude/skills/probe");
        std::fs::create_dir_all(&skill_dir).expect("create skill dir");
        std::fs::write(
            skill_dir.join("SKILL.md"),
            "---\nname: probe\ndescription: Trivial probe skill. Use when asked to run the probe skill.\n---\n\n# Probe skill\n\nReply with exactly the word PROBE_OK and end your turn. Do nothing else.\n",
        )
        .expect("write SKILL.md");

        let mut cfg = SpawnConfig::new(tmp.clone());
        cfg.allowed_tools = ["Skill"].iter().map(|s| s.to_string()).collect();
        let (mut transport, mut rx) = Transport::spawn(cfg).expect("claude should spawn");
        transport
            .send_line(initialize_request("cap-init", &[]))
            .expect("send initialize");

        // Concatenate a user `message` Value's text blocks (or string content).
        fn user_text(msg: &Value) -> String {
            match msg.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Array(a)) => a
                    .iter()
                    .filter_map(|b| b.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join(" "),
                _ => String::new(),
            }
        }

        transport
            .send_line(transport::user_message(
                "Use the Skill tool to invoke the skill named \"probe\", then do exactly what it says.",
                &uuid::Uuid::new_v4().to_string(),
            ))
            .expect("send prompt");

        // Each time the skill-body text appears on a `user` line, record its shape.
        let mut body_sightings: Vec<(String, Option<bool>, Option<bool>)> = Vec::new();
        let mut skill_tool_use_id: Option<String> = None;
        let mut body_src_matches = false;
        let mut results_seen = 0;

        let deadline = Instant::now() + Duration::from_secs(180);
        while Instant::now() < deadline {
            let msg = match tokio::time::timeout(Duration::from_secs(90), rx.recv()).await {
                Ok(Some(m)) => m,
                Ok(None) => { logln!("<stdout closed>"); break; }
                Err(_) => { logln!("<recv timeout>"); break; }
            };
            match msg {
                CliMessage::ControlRequest(v) => {
                    if let Some((rid, body)) = parse_inbound_control(&v) {
                        match body {
                            Ok(InboundControl::CanUseTool(req)) => {
                                logln!("[perm] allow {} tool_use_id={}", req.tool_name, req.tool_use_id);
                                let _ = transport.send_line(permission_allow_response(
                                    &rid, &req.tool_use_id, req.input.clone(),
                                ));
                            }
                            _ => { let _ = transport.send_line(control_error_response(&rid, "unsupported")); }
                        }
                    }
                }
                CliMessage::Assistant(a) => {
                    if let Some(arr) = a.message.get("content").and_then(Value::as_array) {
                        for b in arr {
                            if b.get("type").and_then(Value::as_str) == Some("tool_use")
                                && b.get("name").and_then(Value::as_str) == Some("Skill")
                            {
                                let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                                logln!("[assistant Skill tool_use] id={id} input={}",
                                    serde_json::to_string(&b.get("input").cloned().unwrap_or(Value::Null)).unwrap_or_default());
                                skill_tool_use_id = Some(id);
                            }
                        }
                    }
                }
                CliMessage::User(u) => {
                    let txt = user_text(&u.message);
                    let head: String = txt.chars().take(80).collect();
                    logln!("[user] uuid={:?} isMeta={:?} isReplay={:?} sourceToolUseID={:?} text={:?}",
                        u.uuid, u.is_meta, u.is_replay, u.source_tool_use_id, head);
                    if txt.contains("Base directory for this skill") {
                        let matches_skill = u.source_tool_use_id.is_some()
                            && u.source_tool_use_id == skill_tool_use_id;
                        logln!("   ^^^ SKILL BODY line: uuid={:?} isMeta={:?} isReplay={:?} sourceToolUseID={:?} (matches Skill tool_use = {matches_skill})",
                            u.uuid, u.is_meta, u.is_replay, u.source_tool_use_id);
                        body_sightings.push((u.uuid.clone().unwrap_or_default(), u.is_meta, u.is_replay));
                        body_src_matches = body_src_matches || matches_skill;
                    }
                }
                CliMessage::Result(_) => {
                    results_seen += 1;
                    logln!("[result] turn ended (#{results_seen})");
                    // The replay echo may trail the turn; stop once we've seen the body twice
                    // (original + replay) or a second result comes in.
                    if body_sightings.len() >= 2 || results_seen >= 2 { break; }
                }
                _ => {}
            }
        }

        logln!("=== CAPTURE SUMMARY ===");
        logln!("skill-body sightings = {}", body_sightings.len());
        for (i, (uuid, meta, replay)) in body_sightings.iter().enumerate() {
            logln!("  [{i}] uuid={uuid} isMeta={meta:?} isReplay={replay:?}");
        }
        let live_leak = body_sightings.iter().any(|(_, meta, _)| *meta != Some(true));
        logln!("LIVE-BODY-MISSING-ISMETA (leak reproduced) = {live_leak}");
        logln!("body line's sourceToolUseID matches the Skill tool_use = {body_src_matches}  (→ live-safe drop signal)");
        logln!("Skill tool_use id = {skill_tool_use_id:?}");
        logln!("log written to {log_path}");
        let _ = std::fs::remove_dir_all(&tmp);
        transport.shutdown(false).await;
    }
}
