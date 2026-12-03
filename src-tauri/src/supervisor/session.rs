//! Session — the actor that ties a [`Transport`] together with the control
//! channel, the [`Assembler`], and an event sink (subtask 2 + 3).
//!
//! It runs as a single-task actor: one `tokio::select!` loop owns all per-session
//! state (no shared locks), processing two inputs:
//!   - inbound [`CliMessage`]s from the transport, and
//!   - [`SessionCommand`]s from the UI (via [`SessionHandle`]).
//!
//! The protocol logic lives in [`SessionCore`], which writes outbound lines to a
//! plain channel rather than directly to the process. That decoupling makes the
//! whole control round-trip (a `can_use_tool` prompt → our `control_response`)
//! unit-testable with no live `claude` process — see the tests below.

use std::collections::HashMap;
use std::process::ExitStatus;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use super::assembler::{self, Assembler};
use super::bash_limits::BashTimeLimits;
use super::control::{self, InboundControl, PermissionDecision, PermissionMode};
use super::model::{
    BackgroundTaskStatus, ConversationItem, LiveModel, McpAuthResult, McpServerLive, PermissionRequestPayload,
    PermissionResolvedPayload, RemoteControlState, RemoteLinkKind, RemoteLinkState, RewindFilesResult, SessionEmitter,
    SendNowOutcome, SessionEndReason, SessionEvent, SessionOverrides,
};
use super::protocol::{CliMessage, DaemonTaskEntry, FdAttachMsg, SystemMsg};
use super::transport::{self, SpawnConfig, Transport, TransportError};
use crate::platform::MACHINE;
use crate::{ssh_link, tailscale};

/// The [`SessionCommand::ControlQuery`] tag of a "Send now" (`interrupt{send_now}`): the actor
/// keys its capability guard on it.
const SEND_NOW_QUERY: &str = "send_now";
/// `get_context_usage` rejections in a row after which a process is not asked again (see
/// `SessionCore::context_query_failures`).
const MAX_CONTEXT_QUERY_FAILURES: u8 = 3;

/// Why a "Send now" was refused without being sent: the running binary does not advertise it.
const SEND_NOW_UNSUPPORTED: &str =
    "this Claude Code version can't send a pending message early — update Claude Code to use Send now";

/// A command sent from the UI to a running session.
pub enum SessionCommand {
    /// A user turn: the typed text plus any images joined to it (sent as `image`
    /// blocks in the message `content` array). `images` is empty for a plain text turn.
    /// `controls` carries the Codex composer controls (model / effort / approval /
    /// sandbox / …) applied as per-turn overrides — `None` for Claude, which pushes
    /// each control the moment it changes instead of per-turn.
    SendUser {
        text: String,
        images: Vec<transport::ImageAttachment>,
        controls: Option<crate::supervisor::codex::CodexControls>,
        /// Stamped by the caller (see [`SessionHandle::send_user`]) so it can be
        /// returned with the send and used to cancel this exact message later.
        uuid: String,
    },
    AnswerPermission {
        request_id: String,
        decision: PermissionDecision,
    },
    SetPermissionMode(PermissionMode),
    SetModel(String),
    /// Set the reasoning-effort level (low/medium/high/xhigh/max). Leaves ultracode as
    /// it is: the two are independent since CLI 2.1.284.
    SetEffortLevel(String),
    /// Switch "ultracode" (standing dynamic-workflow orchestration) on or off, at
    /// whatever effort the session runs — the CLI's `/effort` toggle.
    SetUltracode(bool),
    /// Ask the binary to generate a short conversation title from `description` (the
    /// user's accumulated messages so far). `seq` is a monotonic per-conversation tag
    /// echoed back in [`SessionEvent::Title`] so the UI can drop an out-of-order
    /// (stale) response. The title comes back asynchronously; a failure is logged but
    /// never surfaced (the UI keeps its optimistic placeholder / last title).
    GenerateTitle { description: String, seq: u32 },
    /// Ask the binary to summarize the user's LAST message in a few words (same wire as
    /// `GenerateTitle` — `generate_session_title` — but fed ONLY that one message, not
    /// the accumulated intent). `seq` is a monotonic per-conversation tag echoed back in
    /// [`SessionEvent::Summary`] so the UI drops a stale (superseded) response. Comes
    /// back asynchronously; a failure is logged, never surfaced (the UI keeps its
    /// optimistic truncation of the message).
    GenerateSummary { text: String, seq: u32 },
    Interrupt,
    /// Stop a single background task (a `run_in_background` Bash / Monitor /
    /// sub-agent) by its `task_id`, without ending the turn or the session.
    StopTask(String),
    /// Query the session's live MCP server status; the reply is delivered back over
    /// the oneshot once the CLI answers. `Err` carries the binary's rejection message
    /// (an error control_response) so a rejected query is NOT mistaken for an empty
    /// success — distinct from a genuinely empty server list (`Ok(vec![])`).
    McpStatus(oneshot::Sender<Result<Vec<McpServerLive>, String>>),
    /// Enable/disable ONE MCP server live (fire-and-correlate; the change shows on
    /// the next `mcp_status` poll, a rejection surfaces as a control error).
    McpToggle { server_name: String, enabled: bool },
    /// Reconnect ONE MCP server (after a failure or once auth is granted).
    McpReconnect { server_name: String },
    /// Forget stored OAuth credentials for ONE server.
    McpClearAuth { server_name: String },
    /// Start the OAuth flow for ONE server; the reply carries the `authUrl` to open.
    McpAuthenticate {
        server_name: String,
        reply: oneshot::Sender<McpAuthResult>,
    },
    /// A control request whose answer we want back VERBATIM, as the raw
    /// `control_response` line. One plumbing path for every query-shaped subtype the
    /// binary exposes (`list_models`, `get_usage`, `rewind_files`,
    /// `cancel_async_message`, …) instead of a bespoke `pending_*` map per subtype:
    /// the parsing stays in [`control`], typed per feature, on the caller's side.
    /// `Err` carries the binary's rejection message, so a refusal is never mistaken
    /// for an empty success.
    ControlQuery {
        request_for: &'static str,
        request: Value,
        reply: oneshot::Sender<Result<Value, String>>,
    },
    /// Enable/disable this session's Remote Control bridge (native `/remote-control`).
    /// The reply carries the resulting state — on enable, `connected` + the
    /// claude.ai/code `session_url`; on disable, `disconnected`; on rejection, `error`.
    SetRemoteControl {
        enabled: bool,
        name: Option<String>,
        reply: oneshot::Sender<RemoteControlState>,
    },
    /// Hot-reload this session's plugins after a `claude plugin …` mutation (update /
    /// enable / disable), so a running conversation applies it without a restart.
    /// Fire-and-correlate (bare-success ack; rejection surfaces as a control error).
    ReloadPlugins,
    /// This conversation's own overrides, just applied to the running process
    /// ([`SessionHandle::apply_session_overrides`]). Two uses: the tools they ALLOW — a
    /// prompt a settings-file `ask` rule raises for one of them is answered "allow" on the
    /// user's behalf — and the copy re-applied when the process must be told again (a
    /// remote server-side restart re-runs `initialize`, a lost answer is re-sent): the
    /// overrides as they are NOW, never the spawn's — re-applying those would re-grant an
    /// `allow` rule the user has since removed. Claude-only.
    SetSessionOverrides(SessionOverrides),
    /// Compact the conversation's context. CODEX-ONLY: Claude compacts via the plain
    /// `/compact` text command (a slash-command turn), so its actor treats this as a
    /// no-op; the Codex actor issues the native `thread/compact/start` RPC (there is no
    /// `/compact` text command on the app-server). Fire-and-forget — a failure is
    /// surfaced by the Codex actor as a timeline notice.
    Compact,
    /// Cut a REMOTE session's reconnect backoff short and retry now: the Mac's network
    /// just came back, or the user just returned to the app. Only meaningful while the
    /// actor is waiting out a backoff (see `run_actor`); a no-op everywhere else — an
    /// attached remote session, a local one, Codex.
    ReconnectNow,
    /// Tear the session down. `ack`, when present, is fired by the actor ONLY after the
    /// process is fully reaped (the graceful EOF→SIGTERM→SIGKILL ladder has run), so a
    /// caller can wait for the `claude` process to ACTUALLY be gone — required before any
    /// operation that mutates the on-disk transcript (a rewind), which must NOT race a
    /// still-alive writer. `None` = fire-and-forget (the quit path polls `is_empty`). The ack
    /// carries the reason the session ended with (`None` from an actor that gives none — Codex):
    /// a remote Stop that never reached its server ends `LinkFailed`, its `claude` maybe still
    /// running there, and the caller must not act as if it were gone.
    ///
    /// `stop_remote`: for a REMOTE session, also stop the server-side `claude`
    /// (`fd_stop` to the daemon). `false` merely detaches — the session keeps
    /// running on the server (app quit must never kill remote work; only the
    /// user's explicit Stop passes `true`). Ignored for local sessions.
    Shutdown {
        ack: Option<oneshot::Sender<Option<SessionEndReason>>>,
        stop_remote: bool,
    },
}

/// The controls a session starts with, threaded from the spawn config so the core
/// can (1) seed its live state immediately (the UI shows the right values before
/// the first `get_settings` round-trip) and (2) restore ultracode after init (the
/// `--effort` flag sets the effort LEVEL; ultracode is a flag of its own).
#[derive(Debug, Clone, Default)]
pub struct InitialControls {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub permission_mode: Option<String>,
    pub ultracode: bool,
    /// The conversation's own overrides (MCP rules + plugin on/off). They live in the
    /// process's flag settings layer, which dies with it — so they are re-applied after
    /// every `initialize` (a resume, a rewind, an account switch all spawn afresh).
    pub session_overrides: Option<SessionOverrides>,
    /// Opt this process in to prompt suggestions (`initialize.promptSuggestions`): the
    /// binary then predicts the user's next message after each turn. Settings →
    /// Conversation → Composer, read at spawn — the only moment it can be applied.
    pub prompt_suggestions: bool,
    /// `permission_mode` is a pick no process of this conversation has confirmed yet — made
    /// with no session to take it, or held for a link that never came back to deliver it.
    /// A REMOTE session then moves the process it re-joins to it; otherwise the mode a process
    /// that already ran is found in is kept (see `SessionCore::adopt_live_mode`). The front keeps the
    /// mark until [`SessionEvent::PermissionModeSettled`] clears it.
    pub permission_pick_pending: bool,
    /// The process runs in Code Mode (see `SpawnConfig::code_mode`): shown on the state.
    pub code_mode: bool,
}

/// What an outbound control_request was, so its ack can be routed (spec §4.1). We
/// correlate by `request_id` and act on the response — never fire-and-forget — so a
/// CLI rejection surfaces instead of silently failing.
#[derive(Debug, Clone, Copy)]
enum PendingControl {
    GetSettings,
    /// Carries the mode we requested, so a bare `success` ack (no echoed `mode`)
    /// still drives the confirmed-mode announce instead of silently dropping it.
    SetPermissionMode(PermissionMode),
    /// The composer's mode re-asserted on a REMOTE process that reports another one (see
    /// `SessionCore::reconcile_permission_mode`) — like `SetPermissionMode`, but never
    /// shown optimistically.
    ReassertPermissionMode(PermissionMode),
    SetModel,
    SetEffort,
    SetUltracode,
    /// A `generate_session_title` request, carrying the monotonic `seq` we were asked
    /// to title with so the ack's title can be tagged with it (the UI drops stale,
    /// out-of-order responses). Swallowed on failure — never surfaced, since the UI
    /// has a placeholder name.
    GenerateTitle(u32),
    /// A `generate_session_title` request used to summarize the user's LAST message (a
    /// distinct routing over the same wire), carrying the monotonic `seq` so the ack's
    /// summary can be tagged with it. Swallowed on failure — never surfaced, since the
    /// UI has an optimistic truncation as fallback.
    GenerateSummary(u32),
    Interrupt,
    /// A `stop_task` request — its failure surfaces as a control error so the user
    /// knows the background task is still running.
    StopTask,
    /// A live MCP action (`mcp_toggle` / `mcp_reconnect` / `mcp_clear_auth`) — its
    /// failure surfaces as a control error so the user knows the action didn't land.
    McpToggle,
    McpReconnect,
    McpClearAuth,
    /// A `reload_plugins` request — its failure surfaces as a control error so the user
    /// knows the freshly-updated plugin was NOT hot-applied (a restart is still needed).
    ReloadPlugins,
    /// The conversation's overrides re-applied after `initialize` — a failure surfaces,
    /// since the conversation would otherwise run WITHOUT what the user set for it.
    SessionOverrides,
}

/// Why an accepted ultracode request is not running, per the CLI's own gate
/// (`ultracodeAvailable` = workflows enabled AND a model that takes xhigh). Rendered as
/// `Setting "ultracode" rejected by Claude Code: <this>.` — hence no final period.
const ULTRACODE_UNAVAILABLE: &str = "Ultracode isn't available in this session — workflows \
     are turned off (in settings or by an organization policy) or the current model doesn't support it";

/// Why a switch to bypass was refused because the process was launched without the
/// unlock (see `control::is_bypass_unlock_refusal`). Rendered as `Setting "permission
/// mode" rejected by Claude Code: <this>.` — hence no final period. The composer's
/// permission menu then says the same ("Restart this conversation to unlock it.").
const BYPASS_LOCKED: &str = "this session's process was started without the bypass unlock — \
     restart this conversation to unlock it";

impl PendingControl {
    /// Human label for a surfaced control error.
    fn label(self) -> &'static str {
        match self {
            PendingControl::GetSettings => "reading settings",
            PendingControl::SetPermissionMode(_) | PendingControl::ReassertPermissionMode(_) => "permission mode",
            PendingControl::SetModel => "model",
            PendingControl::SetEffort => "effort",
            PendingControl::SetUltracode => "ultracode",
            PendingControl::GenerateTitle(_) => "title generation",
            PendingControl::GenerateSummary(_) => "last-message summary",
            PendingControl::Interrupt => "interrupt",
            PendingControl::StopTask => "stopping a background task",
            PendingControl::McpToggle => "toggling an MCP server",
            PendingControl::McpReconnect => "reconnecting an MCP server",
            PendingControl::McpClearAuth => "resetting MCP authentication",
            PendingControl::ReloadPlugins => "reloading plugins",
            PendingControl::SessionOverrides => "applying this conversation's own settings",
        }
    }

    /// The request named as the user gave it, for a sentence about its fate ("…confirmed the
    /// request to stop the turn"). Worded like [`SessionCore::held_label`]'s names for the same
    /// controls held during an outage.
    fn request_label(self) -> &'static str {
        match self {
            PendingControl::GetSettings => "the settings read-back",
            PendingControl::SetPermissionMode(_) | PendingControl::ReassertPermissionMode(_) => {
                "the permission mode change"
            }
            PendingControl::SetModel => "the model change",
            PendingControl::SetEffort => "the effort change",
            PendingControl::SetUltracode => "the ultracode change",
            PendingControl::GenerateTitle(_) => "the title request",
            PendingControl::GenerateSummary(_) => "the summary request",
            PendingControl::Interrupt => "the request to stop the turn",
            PendingControl::StopTask => "the request to stop that background task",
            PendingControl::McpToggle => "the MCP server change",
            PendingControl::McpReconnect => "the MCP server reconnect",
            PendingControl::McpClearAuth => "the MCP authentication reset",
            PendingControl::ReloadPlugins => "the plugin reload",
            PendingControl::SessionOverrides => "this conversation's own settings",
        }
    }
}

/// Errors from driving a session through its handle.
#[derive(Debug)]
pub enum SessionError {
    Spawn(TransportError),
    /// The session task is gone (process exited or shut down).
    Closed,
    /// The binary answered a control request with an explicit error (e.g. an
    /// unsupported / rejected query). Carries the binary's message so the caller
    /// surfaces it instead of mistaking the rejection for an empty success.
    Rejected(String),
}

impl std::fmt::Display for SessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            // Delegate to the transport error, which already carries a
            // human-readable, actionable message surfaced in the UI.
            SessionError::Spawn(e) => write!(f, "{e}"),
            SessionError::Closed => write!(f, "session is closed"),
            SessionError::Rejected(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for SessionError {}

/// A cloneable handle to a running session. Commands are delivered to the actor
/// over a bounded channel.
#[derive(Clone)]
pub struct SessionHandle {
    pub id: String,
    cmd_tx: mpsc::Sender<SessionCommand>,
}

impl SessionHandle {
    /// Build a handle around a raw command channel. `pub(crate)` so a sibling backend
    /// module (`supervisor::codex`) can wrap its OWN actor's channel in a `SessionHandle`
    /// without the private `cmd_tx` field being exposed — the handle stays "just a
    /// bounded command channel + a stable id", identical for both backends, and all the
    /// downstream IPC commands (send / interrupt / stop / …) drive either backend
    /// unchanged. The Claude path uses the struct literal directly in `spawn_session`.
    pub(crate) fn from_channel(id: String, cmd_tx: mpsc::Sender<SessionCommand>) -> Self {
        Self { id, cmd_tx }
    }

    /// Its actor still takes commands (it has not exited, or begun to: the actor drops its
    /// end of the channel as it returns).
    pub fn is_alive(&self) -> bool {
        !self.cmd_tx.is_closed()
    }

    /// Send a user turn: text, any joined images, and (Codex only) the composer
    /// controls applied as per-turn overrides. `send_user_text` is the text-only
    /// convenience used by internal callers and tests.
    /// Returns the uuid stamped on the turn. Minted HERE rather than inside the actor
    /// so the caller gets it synchronously with the send: it is the handle the UI needs
    /// to cancel THAT message later (`cancel_async_message`), and a message queued
    /// behind a running turn can be dropped individually only if its own uuid is known.
    pub async fn send_user(
        &self,
        text: impl Into<String>,
        images: Vec<transport::ImageAttachment>,
        controls: Option<crate::supervisor::codex::CodexControls>,
    ) -> Result<String, SessionError> {
        let uuid = uuid::Uuid::new_v4().to_string();
        self.send(SessionCommand::SendUser {
            text: text.into(),
            images,
            controls,
            uuid: uuid.clone(),
        })
        .await?;
        Ok(uuid)
    }

    pub async fn send_user_text(&self, text: impl Into<String>) -> Result<String, SessionError> {
        self.send_user(text, Vec::new(), None).await
    }

    pub async fn answer_permission(
        &self,
        request_id: String,
        decision: PermissionDecision,
    ) -> Result<(), SessionError> {
        self.send(SessionCommand::AnswerPermission { request_id, decision })
            .await
    }

    pub async fn set_permission_mode(&self, mode: PermissionMode) -> Result<(), SessionError> {
        self.send(SessionCommand::SetPermissionMode(mode)).await
    }

    pub async fn set_model(&self, model: String) -> Result<(), SessionError> {
        self.send(SessionCommand::SetModel(model)).await
    }

    pub async fn set_effort_level(&self, level: String) -> Result<(), SessionError> {
        self.send(SessionCommand::SetEffortLevel(level)).await
    }

    pub async fn set_ultracode(&self, on: bool) -> Result<(), SessionError> {
        self.send(SessionCommand::SetUltracode(on)).await
    }

    pub async fn generate_title(&self, description: String, seq: u32) -> Result<(), SessionError> {
        self.send(SessionCommand::GenerateTitle { description, seq }).await
    }

    pub async fn generate_summary(&self, text: String, seq: u32) -> Result<(), SessionError> {
        self.send(SessionCommand::GenerateSummary { text, seq }).await
    }

    pub async fn interrupt(&self) -> Result<(), SessionError> {
        self.send(SessionCommand::Interrupt).await
    }

    pub async fn stop_task(&self, task_id: String) -> Result<(), SessionError> {
        self.send(SessionCommand::StopTask(task_id)).await
    }

    /// Query the live MCP server status (connection state + tools per server),
    /// queried from the running process via the `mcp_status` control request. The
    /// wait is bounded so a non-answering CLI can't hang the caller; a dropped reply
    /// (session ended) or a timeout surfaces as [`SessionError::Closed`].
    pub async fn mcp_status(&self) -> Result<Vec<McpServerLive>, SessionError> {
        let (tx, rx) = oneshot::channel();
        self.send(SessionCommand::McpStatus(tx)).await?;
        match tokio::time::timeout(std::time::Duration::from_secs(15), rx).await {
            Ok(Ok(Ok(servers))) => Ok(servers),
            // The binary rejected the query — surface its message (never a fake empty).
            Ok(Ok(Err(msg))) => Err(SessionError::Rejected(msg)),
            _ => Err(SessionError::Closed),
        }
    }

    /// Send a query-shaped control request and hand back the raw `control_response`
    /// line. `request` is a FULL envelope built by a [`control`] builder; the actor
    /// overwrites its `request_id` with the one it correlates on, so callers pass an
    /// empty id. The wait is bounded — a non-answering CLI must never hang a caller.
    async fn control_query(
        &self,
        request_for: &'static str,
        request: Value,
        timeout_secs: u64,
    ) -> Result<Value, SessionError> {
        let (tx, rx) = oneshot::channel();
        self.send(SessionCommand::ControlQuery { request_for, request, reply: tx })
            .await?;
        match tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), rx).await {
            Ok(Ok(Ok(line))) => Ok(line),
            Ok(Ok(Err(msg))) => Err(SessionError::Rejected(msg)),
            _ => Err(SessionError::Closed),
        }
    }

    /// Replace this conversation's own overrides in the RUNNING session
    /// (`apply_flag_settings`), awaiting the CLI's answer so a rejection reaches the
    /// caller. Rules bite from the next tool call; a plugin change needs the reload that
    /// `reload_plugins` asks for (verified live against 2.1.280).
    pub async fn apply_session_overrides(
        &self,
        overrides: &SessionOverrides,
        reload_plugins: bool,
    ) -> Result<(), SessionError> {
        self.control_query(
            "apply_flag_settings",
            control::session_overrides_request("", overrides),
            15,
        )
        .await?;
        self.send(SessionCommand::SetSessionOverrides(overrides.clone())).await?;
        if reload_plugins {
            self.reload_plugins().await?;
        }
        Ok(())
    }

    /// Pause (or resume) this session's prompt suggestions while its composer is off
    /// screen. Awaits the CLI's ack so an older binary's unknown-subtype refusal reaches
    /// the caller. Best effort even when acked — see
    /// [`control::set_prompt_suggestions_paused_request`].
    pub async fn set_prompt_suggestions_paused(&self, paused: bool) -> Result<(), SessionError> {
        self.control_query(
            "set_prompt_suggestions_paused",
            control::set_prompt_suggestions_paused_request("", paused),
            15,
        )
        .await
        .map(|_| ())
    }

    /// The session's live model catalogue (`list_models`). Authoritative — it reflects
    /// the provider and the org policy, unlike a hard-coded table.
    pub async fn list_models(&self) -> Result<Vec<LiveModel>, SessionError> {
        let line = self
            .control_query("list_models", control::list_models_request(""), 15)
            .await?;
        Ok(control::parse_list_models(&line))
    }

    /// The structured `/usage` payload from the running session (`get_usage`) — plan
    /// rate limits with NO OAuth token and NO Keychain read. Returned raw: the sole
    /// authority on interpreting a usage payload is [`crate::usage`].
    pub async fn plan_usage_payload(&self) -> Result<Value, SessionError> {
        self.control_query("get_usage", control::get_usage_request(""), 15)
            .await
    }

    /// Restore the files edited since `user_message_id` from the binary's checkpoints.
    /// With `dry_run`, reports what WOULD change without touching the disk. A refusal
    /// (checkpointing off, no checkpoint) comes back inside the result, not as an error.
    pub async fn rewind_files(
        &self,
        user_message_id: String,
        dry_run: bool,
    ) -> Result<RewindFilesResult, SessionError> {
        match self
            .control_query(
                "rewind_files",
                control::rewind_files_request("", &user_message_id, dry_run),
                30,
            )
            .await
        {
            Ok(line) => Ok(control::parse_rewind_files(&line, None)),
            // A routed rejection is a verdict too — surface its reason rather than a
            // bare "closed", so the UI can say WHY nothing was restored.
            Err(SessionError::Rejected(msg)) => Ok(control::parse_rewind_files(
                &Value::Null,
                Some(msg.as_str()),
            )),
            Err(e) => Err(e),
        }
    }

    /// Drop a queued user message from the binary's command queue by the uuid we
    /// stamped on it. `false` = it was never queued or already started executing —
    /// the caller must NOT present that as a successful cancellation.
    pub async fn cancel_async_message(&self, message_uuid: String) -> Result<bool, SessionError> {
        let line = self
            .control_query(
                "cancel_async_message",
                control::cancel_async_message_request("", &message_uuid),
                10,
            )
            .await?;
        Ok(control::parse_cancel_async_message(&line))
    }

    /// "Send now" on a still-pending user message, by the uuid we stamped on it: the binary
    /// makes the running turn take it in, or stops that turn so it runs next (see
    /// [`control::send_now_request`]). Refused by the actor — never sent — when the running
    /// binary does not advertise the feature, since an older one would read it as a Stop.
    /// An ack without a verdict is an error, not a guessed outcome.
    pub async fn send_queued_now(&self, message_uuid: String) -> Result<SendNowOutcome, SessionError> {
        let line = self
            .control_query(SEND_NOW_QUERY, control::send_now_request("", &message_uuid), 10)
            .await?;
        control::parse_send_now(&line).ok_or_else(|| {
            SessionError::Rejected("Claude Code did not say whether the message was sent now".to_string())
        })
    }

    /// Enable/disable a live MCP server (fire-and-correlate; the UI re-polls
    /// `mcp_status` to reflect the change, a rejection surfaces as a control error).
    pub async fn mcp_toggle(&self, server_name: String, enabled: bool) -> Result<(), SessionError> {
        self.send(SessionCommand::McpToggle { server_name, enabled }).await
    }

    /// Reconnect a live MCP server.
    pub async fn mcp_reconnect(&self, server_name: String) -> Result<(), SessionError> {
        self.send(SessionCommand::McpReconnect { server_name }).await
    }

    /// Forget a live MCP server's stored OAuth credentials.
    pub async fn mcp_clear_auth(&self, server_name: String) -> Result<(), SessionError> {
        self.send(SessionCommand::McpClearAuth { server_name }).await
    }

    /// Start the OAuth flow for a live MCP server; returns the `authUrl` to open
    /// (and whether the user must finish a callback). Bounded wait, like `mcp_status`.
    pub async fn mcp_authenticate(&self, server_name: String) -> Result<McpAuthResult, SessionError> {
        let (tx, rx) = oneshot::channel();
        self.send(SessionCommand::McpAuthenticate { server_name, reply: tx }).await?;
        match tokio::time::timeout(std::time::Duration::from_secs(30), rx).await {
            Ok(Ok(result)) => Ok(result),
            _ => Err(SessionError::Closed),
        }
    }

    /// Enable/disable this session's Remote Control bridge (native `/remote-control`),
    /// returning the resulting state (connected + `session_url`, or disconnected, or
    /// error). Bounded wait, like `mcp_authenticate`: a non-answering CLI or a dropped
    /// reply (session ended) surfaces as [`SessionError::Closed`].
    pub async fn set_remote_control(
        &self,
        enabled: bool,
        name: Option<String>,
    ) -> Result<RemoteControlState, SessionError> {
        let (tx, rx) = oneshot::channel();
        self.send(SessionCommand::SetRemoteControl { enabled, name, reply: tx }).await?;
        match tokio::time::timeout(std::time::Duration::from_secs(30), rx).await {
            Ok(Ok(state)) => Ok(state),
            _ => Err(SessionError::Closed),
        }
    }

    /// Hot-reload this session's plugins (after a `claude plugin …` mutation) so a
    /// running conversation applies the change without a restart. Fire-and-correlate.
    pub async fn reload_plugins(&self) -> Result<(), SessionError> {
        self.send(SessionCommand::ReloadPlugins).await
    }

    /// Compact this conversation's context (Codex: the native `thread/compact/start`
    /// RPC; Claude: a no-op — it compacts via the `/compact` text command instead).
    /// Fire-and-forget: a Codex failure surfaces as a timeline notice, so no reply.
    pub async fn compact(&self) -> Result<(), SessionError> {
        self.send(SessionCommand::Compact).await
    }

    /// Retry a remote session's lost link NOW instead of at the end of its backoff — see
    /// [`SessionCommand::ReconnectNow`]. Fire-and-forget, and never waits: a nudge is only a
    /// hint, and an actor whose command queue is full (busy, or stuck) must not hold up the
    /// caller — the IPC nudges every remote session in turn. A full queue drops the nudge.
    pub async fn reconnect_now(&self) -> Result<(), SessionError> {
        match self.cmd_tx.try_send(SessionCommand::ReconnectNow) {
            Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => Ok(()),
            Err(mpsc::error::TrySendError::Closed(_)) => Err(SessionError::Closed),
        }
    }

    /// Request teardown WITHOUT waiting for the process to be reaped (the quit path uses
    /// this and then polls [`Sessions::is_empty`]). For a REMOTE session this only
    /// DETACHES — the server-side `claude` keeps running (quitting the app must never
    /// kill remote work); the explicit-stop path is [`Self::shutdown_and_wait_stopping`].
    pub async fn shutdown(&self) -> Result<(), SessionError> {
        self.send(SessionCommand::Shutdown { ack: None, stop_remote: false }).await
    }

    /// Request teardown AND wait until the `claude` process is actually gone (the actor
    /// fires the ack after `transport.shutdown()` completes). Bounded so a wedged teardown
    /// can't hang the caller. This is the stop a REWIND must use before truncating the
    /// transcript — otherwise the still-alive process can re-write the file after the cut.
    /// Remote sessions: detaches only (see [`Self::shutdown`]).
    pub async fn shutdown_and_wait(&self) -> Result<(), SessionError> {
        self.shutdown_and_wait_inner(false).await.map(|_| ())
    }

    /// The USER's explicit Stop: like [`Self::shutdown_and_wait`], but a remote
    /// session's server-side `claude` is stopped too (`fd_stop` to the daemon)
    /// instead of merely detached. Returns the reason the session ended with — `None`
    /// when the actor gave none, or was not done in time. A remote Stop that could not
    /// reach the server ends `LinkFailed`: its `claude` may live on there.
    pub async fn shutdown_and_wait_stopping(&self) -> Result<Option<SessionEndReason>, SessionError> {
        self.shutdown_and_wait_inner(true).await
    }

    async fn shutdown_and_wait_inner(&self, stop_remote: bool) -> Result<Option<SessionEndReason>, SessionError> {
        let (tx, rx) = oneshot::channel();
        // The teardown ladder is bounded (~4s worst case); 8s leaves comfortable headroom. A
        // Stop also delivers itself to a remote session's server first, which takes longer
        // (see `STOP_ACK_TIMEOUT`). The send is bounded too: a wedged actor's full command
        // queue must not hang the caller.
        let bound = if stop_remote { STOP_ACK_TIMEOUT } else { std::time::Duration::from_secs(8) };
        let wait = async {
            self.send(SessionCommand::Shutdown { ack: Some(tx), stop_remote }).await?;
            Ok(rx.await.ok().flatten())
        };
        tokio::time::timeout(bound, wait).await.unwrap_or(Ok(None))
    }

    async fn send(&self, cmd: SessionCommand) -> Result<(), SessionError> {
        self.cmd_tx.send(cmd).await.map_err(|_| SessionError::Closed)
    }
}

/// Spawn a `claude` session: starts the transport and the actor task, returns a
/// handle to drive it. Events are delivered through `emitter`.
///
/// `on_exit` runs once after the session has fully torn down (process gone),
/// whatever the cause (explicit stop, the process exiting on its own, or the
/// command channel closing). The IPC layer uses it to evict the dead session
/// from its registry so entries never leak.
///
/// `appmcp` is the app-control hub when THIS session must expose the in-process
/// "flightdeck" SDK MCP server (Settings toggle, decided at spawn like the
/// bypass unlock): `Some` advertises it on `initialize` and serves inbound
/// `mcp_message` traffic; `None` keeps the wire identical to the pre-MCP client.
pub fn spawn_session(
    id: String,
    cfg: SpawnConfig,
    initial: InitialControls,
    emitter: Arc<dyn SessionEmitter>,
    on_exit: Box<dyn FnOnce() + Send + 'static>,
    appmcp: Option<Arc<crate::appmcp::ControlHub>>,
) -> Result<SessionHandle, SessionError> {
    let (transport, msg_rx) = Transport::spawn(cfg.clone()).map_err(SessionError::Spawn)?;
    let mut core = SessionCore::new(id.clone(), initial, emitter, transport.outbound(), appmcp);
    core.remote = cfg.remote.is_some();
    core.emit_guard = cfg.remote.as_ref().map(|r| EmitGuard::new(&r.host));
    // A server's values are bounded before the state and its tasks keep them (a local
    // session's are its own child's, kept whole).
    if let Some(remote) = &cfg.remote {
        core.assembler.bound_server_values(&remote.host);
    }
    // A brand-new session's cumulative model-time counter starts at zero, so even its
    // first turn's model time is exact. A resumed / re-attached one restores an unknown
    // total first (see `Assembler::api_ms_baseline`).
    if starts_a_fresh_process(&cfg) {
        core.assembler.mark_fresh_session();
    }
    // A local CLI's background time limits follow its env and settings, which we can
    // read; a remote one keeps the CLI's defaults (its machine's config is not ours).
    if cfg.remote.is_none() {
        core.assembler.set_bash_limits(BashTimeLimits::resolve(&cfg.cwd, &[]));
    }
    let (cmd_tx, cmd_rx) = mpsc::channel(64);
    tokio::spawn(run_actor(core, transport, msg_rx, cmd_rx, on_exit, cfg));
    Ok(SessionHandle { id, cmd_tx })
}

/// Does this spawn start a brand-new `claude` process, with nothing to resume? A local one
/// without `--resume`; a REMOTE one too — it always carries an attach point (the daemon
/// conversation it names), but with no `--resume` and no epoch held it re-joins no process of
/// ours: the daemon cold-starts `claude` for it, its model-time counter at zero like a local
/// one's (every remote conversation's first turn used to report no model time). Pure.
fn starts_a_fresh_process(cfg: &SpawnConfig) -> bool {
    cfg.resume.is_none() && cfg.attach.as_ref().is_none_or(|a| a.epoch.is_none())
}

/// What the last actor of each daemon conversation left of its view when it ended (see
/// [`transport::PriorView`]), keyed by that conversation's DAEMON id — for the next actor of
/// it in this app run, which the IPC layer hands it at spawn ([`prior_view_for`]). In memory
/// only: after a relaunch the front holds nothing a whole-history replay could contradict.
static PRIOR_VIEWS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, transport::PriorView>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// What the last actor of daemon conversation `daemon_conversation` left of its view in this
/// app run (see [`PRIOR_VIEWS`]) — `None` for the first actor since launch.
pub fn prior_view_for(daemon_conversation: &str) -> Option<transport::PriorView> {
    PRIOR_VIEWS.lock().ok()?.get(daemon_conversation).cloned()
}

fn remember_prior_view(daemon_conversation: &str, view: transport::PriorView) {
    if let Ok(mut views) = PRIOR_VIEWS.lock() {
        views.insert(daemon_conversation.to_string(), view);
    }
}

/// How long a Stop on an ATTACHED remote link waits for the daemon to confirm its in-band
/// `fd_stop` (its `fd_detach`) before it is sent again over a fresh ssh.
const IN_BAND_STOP_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// An upper bound of [`Transport::shutdown`]'s teardown ladder (EOF 2 s, SIGTERM 2 s, then
/// SIGKILL), with margin.
const TEARDOWN_LADDER_MAX: std::time::Duration = std::time::Duration::from_secs(6);

/// How long the user's Stop ([`SessionHandle::shutdown_and_wait_stopping`]) waits for the actor
/// to be done. A remote session's Stop is delivered to its server BEFORE the session ends — in
/// band, else over a fresh ssh once the link is torn down (the ladder runs once either way):
/// answered earlier, the front would let go of the conversation, a send would start it again,
/// and the stop still on its way (it names no process) would then kill the NEW process and the
/// turn it just started.
const STOP_ACK_TIMEOUT: std::time::Duration = IN_BAND_STOP_WAIT
    .saturating_add(transport::REMOTE_STOP_TIMEOUT)
    .saturating_add(TEARDOWN_LADDER_MAX);

/// The daemon conversations whose user Stop is still on its way to their server, each with
/// the channel its [`RemoteStopGate`] closes once it is delivered (or given up on) and an id
/// telling that gate's entry from a later one. In memory: this app run's stops.
#[allow(clippy::type_complexity)]
static REMOTE_STOPS: std::sync::LazyLock<std::sync::Mutex<HashMap<String, (u64, tokio::sync::watch::Receiver<()>)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

/// Held by the actor delivering the user's Stop of a remote conversation, from the moment it
/// starts to the moment it is done (delivered or given up on): a new actor of the same daemon
/// conversation waits for it ([`remote_stop_settled`]) — a stop that names no process and lands
/// after that actor attached would kill the process it just started.
struct RemoteStopGate {
    conversation: String,
    id: u64,
    _done: tokio::sync::watch::Sender<()>,
}

impl RemoteStopGate {
    fn hold(conversation: &str) -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (done, rx) = tokio::sync::watch::channel(());
        if let Ok(mut stops) = REMOTE_STOPS.lock() {
            stops.insert(conversation.to_string(), (id, rx));
        }
        Self { conversation: conversation.to_string(), id, _done: done }
    }
}

impl Drop for RemoteStopGate {
    fn drop(&mut self) {
        if let Ok(mut stops) = REMOTE_STOPS.lock() {
            if stops.get(&self.conversation).is_some_and(|(id, _)| *id == self.id) {
                stops.remove(&self.conversation);
            }
        }
        // `_done` drops with the gate: every waiter's `changed()` returns.
    }
}

/// Wait until no Stop of daemon conversation `daemon_conversation` is on its way to its server
/// any more (see [`RemoteStopGate`]) — at once when none is. Bounded by the longest a stop can
/// take ([`STOP_ACK_TIMEOUT`]): a spawn is never held up for good. The IPC layer awaits it
/// before a remote spawn.
pub async fn remote_stop_settled(daemon_conversation: &str) {
    let pending = REMOTE_STOPS.lock().ok().and_then(|stops| stops.get(daemon_conversation).map(|(_, rx)| rx.clone()));
    if let Some(mut rx) = pending {
        let _ = tokio::time::timeout(STOP_ACK_TIMEOUT, rx.changed()).await;
    }
}

/// Deliver the user's Stop of a remote conversation to its server, and say whether it landed:
/// `None` once it did, else the sentence the conversation now shows (emitted here as a notice).
/// In band first — an `fd_stop` on the attach link, confirmed by the daemon's `fd_detach` — and,
/// failing that (no link attached, or no confirmation within [`IN_BAND_STOP_WAIT`]), as
/// `flightdeckd stop` over a fresh ssh ([`transport::run_remote_stop`]), once the current
/// transport is let go (`*released` then says so: the caller does not tear it down again).
async fn deliver_remote_stop(
    core: &SessionCore,
    transport: &mut Transport,
    msg_rx: &mut transport::InboundReceiver,
    released: &mut bool,
    attached: bool,
    remote: &transport::RemoteTarget,
    conversation: Option<&str>,
) -> Option<String> {
    if attached && core.send(json!({ "type": "fd_stop" })) && stop_confirmed_in_band(msg_rx).await {
        return None;
    }
    // Let go of this link before the stop goes out: an attempt still connecting must not
    // attach AFTER it — the daemon would start the conversation's process again.
    shutdown_draining(transport, msg_rx).await;
    *released = true;
    // No daemon conversation known: nothing was ever started on the server for this one.
    let conversation = conversation?;
    let why = transport::run_remote_stop(remote, conversation).await.err()?;
    let message = format!(
        "Couldn't reach {} to stop this conversation: Claude Code may still be running there. \
         Connect again once the server is reachable, then turn the stream off.",
        remote.host
    );
    core.emit_error_notice(
        "remote_link",
        json!({ "message": message, "reason": "stop_unconfirmed", "detail": why }),
    );
    Some(message)
}

/// Wait (bounded by [`IN_BAND_STOP_WAIT`]) for the daemon's answer to an in-band `fd_stop`: its
/// `fd_detach` saying the process is gone. What else arrives meanwhile is the stopped process's
/// last output, dropped like the rest of a stopped session's stream.
async fn stop_confirmed_in_band(msg_rx: &mut transport::InboundReceiver) -> bool {
    tokio::time::timeout(IN_BAND_STOP_WAIT, async {
        while let Some(msg) = msg_rx.recv().await {
            if let CliMessage::FdDetach(d) = msg {
                return matches!(d.reason.as_str(), "stopped" | "exited");
            }
        }
        false
    })
    .await
    .unwrap_or(false)
}

/// Run `transport`'s teardown ladder while taking (and discarding) what its reader still
/// parses: the inbound queue is byte-bounded, and a reader left waiting for budget would stop
/// draining stdout — a child blocked writing it could then miss the graceful EOF rung.
async fn shutdown_draining(transport: &mut Transport, msg_rx: &mut transport::InboundReceiver) {
    let shutdown = transport.shutdown(false);
    tokio::pin!(shutdown);
    let mut open = true;
    loop {
        tokio::select! {
            () = &mut shutdown => return,
            msg = msg_rx.recv(), if open => open = msg.is_some(),
        }
    }
}

/// The actor loop: drive [`SessionCore`] from the transport stream and the
/// command channel, then tear the process down and announce the exit.
///
/// REMOTE sessions get one extra behavior: the server-side daemon owns the
/// actual `claude` process, so when the ssh transport drops WITHOUT the daemon
/// saying goodbye (`fd_detach`), the session is still alive server-side — the
/// actor re-spawns the transport with the reattach cursor (daemon `fd_attach`
/// base + replayable lines seen on this connection) and the daemon replays what
/// was missed. The same core/assembler keeps running: a network cut mid-turn
/// heals without losing stream. Backoff 1s → ×2 → 30s, forever, interruptible
/// by Shutdown. A6: after [`ADDRESS_ROTATION_THRESHOLD`] consecutive failures to
/// even reach `fd_attach` against the SAME candidate, rotates `cfg.remote.host`
/// to the next recorded [`transport::RemoteTarget::addresses`] (wrapping forever,
/// never giving up) — see [`next_candidate_after_failure`]/[`rotate_remote_address`]
/// for the decision and [`SessionEvent::PreferredHostChanged`] for how a WINNING
/// rotation gets persisted. Never fires for a TERMINAL `reconnect_policy_for_reason`
/// (that path ends the session before reaching the rotation check at all).
async fn run_actor(
    mut core: SessionCore,
    mut transport: Transport,
    mut msg_rx: transport::InboundReceiver,
    mut cmd_rx: mpsc::Receiver<SessionCommand>,
    on_exit: Box<dyn FnOnce() + Send + 'static>,
    // `mut`: A6's address rotation mutates `cfg.remote.host` in place, so every
    // `cfg2 = cfg.clone()` built for the NEXT spawn attempt (below) already dials
    // whichever candidate the rotation policy last picked.
    mut cfg: SpawnConfig,
) {
    core.initialize();
    // A REMOTE conversation's link starts "not attached yet" the instant this actor
    // exists — before this, a local conversation never touches `link` at all (stays
    // `None` by construction). See `RemoteLinkState::Connecting`'s own doc.
    if cfg.remote.is_some() {
        core.set_link_connecting();
    } else {
        // Its sub-agent artifacts live on THIS disk: a cold SendMessage wake can find its
        // launching Agent there. (A remote session's live on the server — none to read.)
        core.assembler
            .set_launch_resolver(crate::supervisor::subagents::launch_tool_use_id);
    }
    // A caller that wants to WAIT for the process to be reaped passes a oneshot on the
    // Shutdown command; we fire it only after `transport.shutdown()` below has run.
    let mut shutdown_ack: Option<oneshot::Sender<Option<SessionEndReason>>> = None;
    let mut stop_remote = false;
    // A6: the machine's persisted preferred host as this actor was SPAWNED with it —
    // captured before any rotation ever mutates `cfg.remote.host`. Used ONLY as the
    // FALLBACK baseline for `host_to_persist` (see the `FdAttach` handler below):
    // once `persisted_host` holds a value, IT is the baseline instead — a session
    // that rotates away and later back onto this original host must still persist
    // it, since the DB was last told about the away candidate, not this one.
    let original_host = cfg.remote.as_ref().map(|r| r.host.clone());
    // A6: which candidate `cfg.remote.addresses` we are currently dialing, and how
    // many CONSECUTIVE attempts against it in a row failed to reach `fd_attach`.
    // Seeded from wherever `host` already sits in `addresses` (`host` is always
    // first for a freshly-built `RemoteTarget` — see `ipc::commands::
    // remote_target_addresses` — but resuming after an EARLIER session in this same
    // process already rotated would seed from that instead, if it ever mattered).
    // `unwrap_or(0)` also covers a pre-A5 machine whose `addresses` is just `[host]`:
    // index 0, and `next_candidate_after_failure` never rotates a single-entry list.
    let mut addr_idx: usize = cfg
        .remote
        .as_ref()
        .and_then(|r| r.addresses.iter().position(|a| a == &r.host))
        .unwrap_or(0);
    let mut candidate_failures: u32 = 0;
    // link: how many failed reconnect attempts THIS outage has made — distinct
    // from `candidate_failures` (which is scoped to the CURRENT address
    // candidate and resets on every rotation, or on any attach even if the
    // link then drops again). `outage_attempts` only resets on a genuine
    // `FdAttach` (a real return to attached), so it climbs monotonically
    // across rotations and stays the true count shown as `Reconnecting
    // { attempt }` — see that variant's own doc.
    let mut outage_attempts: u32 = 0;
    // link: when the current outage began (epoch ms) — the actor's start until its first
    // attach, then each drop. What `RemoteLinkState::since_ms` reports.
    let mut outage_since_ms: u64 = core.now_ms();
    // A6: the host already persisted as this machine's preferred address THIS
    // session — `None` until the first successful persist, after which it (not
    // `original_host`) becomes the baseline `host_to_persist` compares against.
    // This is what lets a LATER rotation that lands back on `original_host`
    // still persist correctly: the baseline has moved on from "where we
    // started" to "what the DB last heard", so that reattach is correctly seen
    // as a change again — see `host_to_persist`'s doc.
    let mut persisted_host: Option<String> = None;
    // Remote reattach state, learned from the daemon's fd_attach handshake.
    let mut attach = cfg.attach.clone().unwrap_or_default();
    // What an earlier actor of this conversation showed the front (see `PriorView`): read at
    // this actor's FIRST attach, then dropped once that attach's whole-history replay is in —
    // from there on its own epoch and cursor say it. A link that dies mid-way through that
    // replay leaves the rest of it to deliver, as the same history (see
    // `SessionCore::history_carry`), so the transport still needs it to place the news mark.
    let prior = attach.prior.take();
    // The replay position: `attach_base` (the daemon's replay_from) plus the
    // replayable lines counted on the transport that RECEIVED that fd_attach.
    // `cursor` is only advanced when a transport actually got its handshake —
    // a reconnect attempt that dies before fd_attach must not roll it back.
    let mut attach_base: u64 = attach.cursor;
    let mut cursor: u64 = attach.cursor;
    // The position actually RECEIVED — `cursor` may sit behind it, rolled back to a line this
    // build could not parse (see `reattach_cursor_delta`). A daemon that no longer holds
    // that line resumes after it: only what lies past this position is a gap.
    let mut received: u64 = attach.cursor;
    // The daemon conversation this Mac conversation is KNOWN (persisted) to map to — what
    // the spawn passed. An attach that lands on another one is persisted (see
    // `SessionEvent::DaemonConversation`), so the next spawn re-joins it by id.
    let mut known_daemon_conversation = attach.conversation.clone();
    let mut attach_seen = false;
    // A6/link: has THIS actor EVER received `fd_attach`, across its whole lifetime
    // (never reset by a later drop) — distinct from `attach_seen`, which is per
    // ATTEMPT. Decides `Connecting` (never yet attached) vs `Reconnecting` (attached
    // before, now trying again) for `RemoteLinkState` — see its own doc.
    let mut ever_attached = false;
    // True from link-loss until the next fd_attach: gates the one "lost" notice
    // per outage, the "Reconnected" notice, and the backoff escalation.
    let mut reconnect_pending = false;
    // The cause the current outage's notices last named (`hint`: Tailscale off, or ssh's
    // own reason), set by the outage's first "lost" notice. A retry that fails on an ssh
    // reason the outage has not named yet adds one more "lost" notice carrying it (see the
    // reconnect path), so a drop that said nothing does not hide what every retry then
    // fails on.
    let mut outage_hint: Option<String> = None;
    // Whether this outage already said why its attempts fail when the server itself answers
    // (a daemon that is not running, an attach that cannot start): once per outage — every
    // retry fails the same way. Reset by the next fd_attach.
    let mut attach_failure_said = false;
    // Backoff across the WHOLE outage: ssh spawning is not success (it forks
    // even when the server is unreachable) — only a received fd_attach is, and
    // only one that HOLDS resets the delay (see `backoff_after_drop`).
    let mut delay = std::time::Duration::from_secs(1);
    // When the current link attached, and how many attaches in a row dropped before they held
    // (see `backoff_after_drop`): a server that attaches then drops at once is not redialled
    // every second forever.
    let mut attached_at: Option<tokio::time::Instant> = None;
    let mut short_attaches: u32 = 0;
    // Set when the daemon closed the stream ON PURPOSE (replaced / stopped /
    // exited / error) — auto-reconnect must not fight that.
    let mut no_reconnect: Option<String> = None;
    // Whether `no_reconnect`'s reason already got its OWN notice (or, for
    // "stopped", narrates itself elsewhere) — read straight from
    // `reconnect_policy_for_reason`'s table wherever `no_reconnect` is set, so
    // the final exit-explain block below never re-lists reason strings itself
    // (that would be the second hand-edit the table's doc comment promises
    // callers they'll never need).
    let mut deliberate_exit = false;
    // Why a REMOTE session ended on its own (a terminal `fd_detach`, or a link that failed for
    // good) — what the final state tells the front about the server-side `claude` (see
    // `SessionEndReason`). Set wherever a terminal path breaks out; unset otherwise.
    let mut remote_end: Option<SessionEndReason> = None;
    // What a `LinkFailed` end failed on — its terminal notice's own sentence, carried on the
    // ended state (`SessionStatePayload::end_detail`). Set alongside `remote_end` below.
    let mut link_failure: Option<String> = None;
    // How many CONSECUTIVE reconnects in a row saw at least one replayable line
    // this build could not parse (see `Transport::unparseable_replayable`). The
    // daemon replays deterministically, so a persistently malformed line
    // reappears at the exact same cursor position on every reattach — this
    // bounds how long we keep asking for it (see `malformed_replay_step`).
    let mut malformed_replay_streak: u32 = 0;
    // The pace of a remote stream's events to the webview (see `EmitPacer`), across its links,
    // and whether its first hold was said.
    let mut pacer = EmitPacer::new(tokio::time::Instant::now());
    let mut pace_said = false;
    // Why the loop ended: a spontaneous transport close (the process died on its own)
    // must be EXPLAINED in the conversation, while a requested Shutdown is expected.
    let process_gone = 'outer: loop {
        // A remote attempt that gets no `fd_attach` by this deadline is given up on (see
        // `SpawnConfig::attach_deadline`): its ssh may be up, keepalives answered, while the
        // daemon never answers — "Reconnecting…" for good, Retry disabled (an attempt is
        // dialing), every message held behind it.
        let attach_deadline = tokio::time::Instant::now() + cfg.attach_deadline;
        let mut attach_given_up = false;
        // Drive the CURRENT transport until it closes or a Shutdown lands.
        loop {
            // A remote stream that sent the webview more than it takes at once is read on only
            // at its pace (see `EmitPacer`): meanwhile its transport's byte budget fills and
            // backpressures the ssh pipe. Commands still go through. Only once attached: the
            // `fd_attach` itself is never held past its deadline.
            let now = tokio::time::Instant::now();
            let pace_until = match core.emit_guard.as_ref() {
                Some(guard) if attach_seen => pacer.delay(guard.emitted(), now).map(|wait| now + wait),
                _ => None,
            };
            if pace_until.is_some() && !pace_said {
                pace_said = true;
                let server = cfg.remote.as_ref().map_or("the server", |r| r.host.as_str());
                core.emit_error_notice(
                    "remote_link",
                    json!({ "message": format!(
                        "{server} is sending more than this {MACHINE} can show at once: its stream is slowed \
                         down to keep Flight Deck responsive."
                    ) }),
                );
            }
            tokio::select! {
                () = tokio::time::sleep_until(pace_until.unwrap_or(now)), if pace_until.is_some() => {}
                maybe_msg = msg_rx.recv(), if pace_until.is_none() => {
                    // D6: `reader_loop` folds a valid `fd_skip` straight into
                    // `Transport::lines_seen` and never forwards it here — this is
                    // just the wake-up point where we poll for the one-time note a
                    // MISMATCHED frame would have left (see
                    // `transport::apply_fd_skip`'s doc). Checked on every wake-up
                    // (message OR transport-closed), not only on a specific
                    // message type, so it surfaces promptly without adding any
                    // wire traffic of its own.
                    surface_transport_notes(&core, &transport);
                    match maybe_msg {
                        Some(CliMessage::FdAttach(a)) => {
                            // Before the bookkeeping below moves on: is this a RE-attach,
                            // and to another claude process than the last one?
                            let reattach = ever_attached;
                            let new_process = attach.epoch.as_deref() != Some(a.epoch.as_str());
                            // Judged against what THIS connection asked for (the epoch we
                            // held, the cursor we sent) before adopting the daemon's answer.
                            let continuity = attach_continuity(attach.epoch.as_deref(), received, &a);
                            // Resumed past our cursor but not past what we received: the daemon
                            // no longer holds the line(s) we rolled back to re-read — skipped
                            // for good, said like a parse failure given up on (no gap: every
                            // other line was received and shown).
                            if continuity == AttachContinuity::Resumed && a.replay_from > cursor {
                                malformed_replay_streak = 0;
                                core.emit_error_notice(
                                    "protocol_error",
                                    json!({ "message": "Some messages from the server could not be displayed and were skipped." }),
                                );
                            }
                            attach.conversation = Some(a.conversation.clone());
                            attach.epoch = Some(a.epoch.clone());
                            attach_base = a.replay_from;
                            attach_seen = true;
                            ever_attached = true;
                            core.clear_link();
                            attach_failure_said = false;
                            attached_at = Some(tokio::time::Instant::now());
                            // A genuine return to attached ends the outage: the next
                            // one (if any) starts counting from zero again. The backoff
                            // waits for the link to hold (see `backoff_after_drop`).
                            outage_attempts = 0;
                            if reconnect_pending {
                                reconnect_pending = false;
                                // `link` tags the outage's lifecycle notices, so the front
                                // folds a flapping link's run of them into ONE line.
                                core.emit_error_notice("remote_link", json!({
                                    "message": "Reconnected to the server.",
                                    "link": "restored",
                                    "at_ms": core.now_ms(),
                                }));
                            }
                            // A6: this attach just confirmed a candidate DIFFERENT from
                            // the machine's persisted preferred host actually works —
                            // persist the win (once per distinct winning host this
                            // session; see `persisted_host`'s doc) so the next spawn
                            // dials it first instead of re-paying the backoff against a
                            // dead `host` every time.
                            if let Some(remote) = cfg.remote.as_ref() {
                                // Baseline = the last host we KNOW to be true this
                                // session — what we most recently persisted, or (if we
                                // haven't persisted anything yet) the host we were
                                // spawned with. See `host_to_persist`'s doc for why
                                // this must NOT be the frozen `original_host` alone.
                                let baseline = persisted_host.as_deref().or(original_host.as_deref());
                                if let Some(baseline) = baseline {
                                    if let Some(new_host) = host_to_persist(baseline, &remote.host) {
                                        if let Some(machine_id) = remote.machine_id.clone() {
                                            persisted_host = Some(new_host.clone());
                                            core.emit_preferred_host(&machine_id, &new_host);
                                        }
                                    }
                                }
                            }
                            // Also on this actor's first attach, whatever it landed on: the id the
                            // spawn minted is recorded before the conversation's row may exist (a
                            // create-then-send races the front's upsert), and that write then finds
                            // no row. By the first attach the row is there — this is its retry.
                            if continuity == AttachContinuity::First
                                || known_daemon_conversation.as_deref() != Some(a.conversation.as_str())
                            {
                                known_daemon_conversation = Some(a.conversation.clone());
                                core.emit_daemon_conversation(&a.conversation);
                            }
                            core.note_daemon(a.version.clone(), a.caps.clone());
                            // What follows is the replay: history, applied as such, with the
                            // daemon's turn state and prompts settled at its END — never here,
                            // before the old `result`s it re-delivers (see the core's docs).
                            core.begin_attach_replay(
                                a.busy,
                                a.pending.clone(),
                                matches!(continuity, AttachContinuity::Gap { .. }),
                                continuity == AttachContinuity::First,
                            );
                            core.note_attach_delivered(a.delivered.clone());
                            core.note_attach_background(a.background.clone());
                            let server = cfg.remote.as_ref().map_or("the server", |r| r.host.as_str());
                            match continuity {
                                AttachContinuity::First => {
                                    core.note_first_attach(a.seq > 0);
                                    if let Some(prior) = prior.clone() {
                                        core.note_prior_view(prior, &a.epoch, a.replay_from, server);
                                    }
                                }
                                AttachContinuity::Resumed => {}
                                AttachContinuity::Gap { lost } => core.note_replay_gap(lost, server),
                                AttachContinuity::Restarted => core.on_server_restart(server),
                            }
                            // The link is back: what died with the old one is settled, and the
                            // controls held meanwhile go out (see `SessionCore::end_outage`).
                            core.end_outage(
                                matches!(continuity, AttachContinuity::Restarted),
                                a.pending.as_deref(),
                            );
                            // Nothing to replay: its end is now (the transport marks only a
                            // non-empty replay's end — same `replay_len` on both sides).
                            if a.replay_len() == 0 {
                                core.end_attach_replay();
                            }
                            // The composer's permission mode, on whichever process this is.
                            core.on_remote_attach(a.bypass_available, reattach, new_process);
                        }
                        // The transport's in-band marker behind the replay's last line.
                        Some(CliMessage::FdReplayEnd) => core.end_attach_replay(),
                        // …and behind the line where an earlier actor's view of it ended.
                        Some(CliMessage::FdReplayNews) => core.replay_turns_news(),
                        Some(CliMessage::FdDetach(d)) => {
                            let (message, terminal, narrated) =
                                reconnect_policy_for_reason(&d.reason, d.exit_code, d.message.as_deref());
                            if let Some(message) = message {
                                // A remote `claude` that died, with the stderr it left (daemon
                                // >= 0.4.0) — the WHY its exit code cannot give (an expired
                                // login, a flag an older CLI rejects, a bad folder, a crash),
                                // shown like a local process's exit. Without one, the plain line.
                                match remote_exit_detail(&d) {
                                    Some(detail) => core.emit_error_notice(
                                        "process_exited",
                                        json!({ "message": message, "detail": detail, "reason": "remote_exited" }),
                                    ),
                                    // A stall is the start of an ordinary outage: tagged like the
                                    // "lost" notice the transport's close will add, so the two
                                    // read as the one drop they are.
                                    None if !terminal => core.emit_error_notice(
                                        "remote_link",
                                        json!({
                                            "message": message,
                                            "link": "lost",
                                            "cause": d.reason,
                                            "attached_before": true,
                                            "at_ms": core.now_ms(),
                                        }),
                                    ),
                                    None => core.emit_error_notice("remote_link", json!({ "message": message })),
                                }
                            }
                            if terminal {
                                core.report_sends_lost_at_terminal_detach(
                                    &d.reason,
                                    cfg.remote.as_ref().map_or("the server", |r| r.host.as_str()),
                                );
                                remote_end = Some(end_reason_for_detach(&d.reason));
                                no_reconnect = Some(d.reason);
                                deliberate_exit = narrated;
                            }
                            // else: "stalled" — non-terminal, fall through to the normal
                            // reconnect path below exactly like a spontaneous transport
                            // close (`None => break`).
                        }
                        // Between an `fd_attach` and its replay's end, every line is history.
                        Some(msg) if core.replay.is_some() => core.on_replayed_message(msg),
                        Some(msg) => core.on_message(msg),
                        None => break, // transport closed
                    }
                },
                maybe_cmd = cmd_rx.recv() => match maybe_cmd {
                    Some(SessionCommand::Shutdown { ack, stop_remote: sr }) => {
                        shutdown_ack = ack;
                        stop_remote = sr;
                        break 'outer false;
                    }
                    None => break 'outer false, // command channel closed: requested stop
                    Some(cmd) => core.on_command(cmd),
                },
                // M3: the reader dropped an over-long line. Report it now rather than at
                // the next message — the dropped line may be the last one of a turn.
                () = transport.oversized_line_dropped() => surface_transport_notes(&core, &transport),
                () = tokio::time::sleep_until(attach_deadline), if cfg.remote.is_some() && !attach_seen => {
                    attach_given_up = true;
                    break;
                }
            }
        }
        // A replay this connection was still delivering will never end: leave it.
        core.abandon_attach_replay();
        // The transport closed on its own. Local session, or a deliberate remote
        // goodbye → the normal end-of-life path.
        if cfg.remote.is_none() || no_reconnect.is_some() {
            break 'outer true;
        }
        // Whether THIS transport ever completed the fd_attach handshake —
        // captured now, before the shutdown below reaps the process. A spawn
        // that never attached (the remote command itself failed, e.g. `ssh`
        // exec'd `flightdeckd` and it isn't on PATH) never produces an
        // `FdDetach`, so the existing reason-based exit check above can never
        // fire for it — this is the only case `looks_like_missing_daemon`
        // needs to look at.
        let had_attach = attach_seen;
        // Set inside the new `ssh_link` classifier arm below when THIS close was an
        // `Unreachable` ssh-level failure (never attached, exit 255, no key/host-key
        // wording) — read a few lines down, at the point the outage's "Connection
        // lost — reconnecting…" notice is built, to decide whether to append the
        // Tailscale clause. Fresh every outer-loop iteration (never carried across a
        // later, differently-classified close).
        let mut just_classified_unreachable = false;
        // ssh's own reason for that `Unreachable` close when it is not a plain network
        // failure (`ssh_link::unexplained_failure_line`) — a `RemoteCommand` in this Mac's
        // ssh config, a cipher nobody shares — carried onto the outage's notices (its first
        // one, or a later retry's: see `outage_hint`): without it the user saw
        // "reconnecting…" forever with no clue the cause was local.
        let mut unreachable_reason: Option<String> = None;
        // Whether this transport was already torn down below (not to be again).
        let mut reaped = false;
        if !had_attach {
            // An attempt given up on is still up — and so is one whose stream ended while its
            // ssh stays up (a server that closed stdout and kept the session open): neither
            // exits on its own, and waiting for it held the actor here for good, deaf to every
            // command (a Stop, the app quitting). Torn down first, to read what it left.
            let stream_ended_early = !attach_given_up
                && tokio::time::timeout(EXIT_AFTER_STREAM_END, transport.wait_status()).await.is_err();
            if attach_given_up || stream_ended_early {
                shutdown_draining(&mut transport, &mut msg_rx).await;
                reaped = true;
            }
            // Safe to call before `shutdown` (see their doc comments in
            // transport.rs) — the process already exited (or was just torn
            // down); this reaps it and reads back what it left behind.
            let exit_code = transport.wait_status().await.and_then(|s| s.code());
            // Make sure the stderr pump actually finished draining the pipe
            // before reading it back — otherwise a still-in-flight pump could
            // make the classification below miss the "command not found" line
            // and silently fall back to the old reconnect-forever bug.
            transport.wait_stderr_drained().await;
            let stderr = transport.stderr_tail();
            // The binary THIS session actually invoked — not a hardcoded
            // "flightdeckd" — so a non-default `daemon_bin` (e.g.
            // `TOSSE_REMOTE_FLIGHTDECKD_BIN`, see `ipc/commands.rs`) still gets
            // classified against the name the remote shell actually complained
            // about. `cfg.remote` is guaranteed `Some` here (checked above).
            let daemon_bin = cfg
                .remote
                .as_ref()
                .map(|r| r.daemon_bin.as_str())
                .unwrap_or("flightdeckd");
            if attach_given_up || stream_ended_early {
                // Not a network blip ssh would have reported: the connection held, the daemon
                // never answered. Said once per outage, with what the attempt left (its stderr,
                // why its stdout ended); the retries go on (backoff and address rotation apply
                // as for any failure).
                if !attach_failure_said {
                    attach_failure_said = true;
                    let server = cfg.remote.as_ref().map_or("the server", |r| r.host.as_str());
                    let message = if attach_given_up {
                        format!(
                            "flightdeckd on {server} never answered: the connection stayed open {} s \
                             without a reply. Run Diagnose in Settings → Control → Remote if it keeps \
                             happening. Retrying meanwhile.",
                            cfg.attach_deadline.as_secs()
                        )
                    } else {
                        format!(
                            "{server} ended the Flight Deck stream before flightdeckd answered, but kept \
                             the connection open. Run Diagnose in Settings → Control → Remote if it keeps \
                             happening. Retrying meanwhile."
                        )
                    };
                    let mut left = stderr.clone();
                    if let Some(why) = transport.reader_error() {
                        left.push(format!("stdout: {why}"));
                    }
                    core.emit_error_notice(
                        "remote_link",
                        json!({
                            "message": message,
                            "reason": "attach_unanswered",
                            "detail": ssh_link::sanitize_stderr_detail(&left)
                                .map(Value::String)
                                .unwrap_or(Value::Null),
                        }),
                    );
                }
            } else if looks_like_missing_daemon(exit_code, &stderr, daemon_bin) {
                let (message, terminal, narrated) = reconnect_policy_for_reason(
                    "daemon_missing",
                    exit_code.map(i64::from),
                    Some(daemon_bin),
                );
                if let Some(message) = &message {
                    core.emit_error_notice(
                        "process_exited",
                        json!({
                            "message": message,
                            // Structured, stable field alongside the free-text
                            // message — a future UI can match on this instead
                            // of parsing English prose (see the pairing-side
                            // daemon-missing wording this doesn't yet share).
                            "reason": "daemon_missing",
                            "detail": if stderr.is_empty() {
                                Value::Null
                            } else {
                                Value::String(stderr.join("\n"))
                            },
                        }),
                    );
                }
                if terminal {
                    // Unlike the `FdDetach` handler, this breaks out of the
                    // outer loop directly instead of falling through to the
                    // top-of-loop `no_reconnect.is_some()` check — so, unlike
                    // there, nothing downstream re-reads `no_reconnect`'s
                    // value on this path; `deliberate_exit` (below) already
                    // carries what the exit-explain block needs.
                    deliberate_exit = narrated;
                    remote_end = Some(SessionEndReason::LinkFailed);
                    link_failure = message;
                    break 'outer true;
                }
                // else: fall through to the normal reconnect path below,
                // exactly like the FdDetach "stalled" case above — the table
                // decides, `run_actor` never hardcodes the outcome.
            } else if looks_like_clap_flag_rejection(exit_code, &stderr) {
                // D6/C9 follow-up (review finding): the CACHED per-machine daemon
                // version (`ipc::commands::daemon_version_for_machine`) said this
                // server's `flightdeckd` understood `--supports-skip`/`--title`, but
                // it just rejected one of them outright — the server was DOWNGRADED
                // below 0.2.0 since that cache entry was learned. Without this,
                // EVERY reconnect would keep passing the same now-unsupported
                // flag(s), clap would reject them identically forever, and the
                // conversation could never reconnect until the app restarts.
                //
                // Invalidate the cache (so the next fresh top-level spawn re-probes
                // for real) and drop BOTH optional flags here, for the REST of this
                // actor's own reconnect loop (both share the same 0.2.0 floor, so a
                // daemon that rejects one can't understand the other either) —
                // never re-offering them again this session, which is what "never
                // loop" requires: a single flip, not a re-arm-and-fail cycle.
                if let Some(machine_id) = cfg.remote.as_ref().and_then(|r| r.machine_id.as_deref()) {
                    crate::ipc::commands::invalidate_daemon_version_cache(machine_id);
                }
                attach.supports_skip = false;
                attach.supports_recycle = false;
                attach.supports_agent_tools = false;
                attach.existing_only = false;
                cfg.conversation_title = None;
                let (message, terminal, narrated) =
                    reconnect_policy_for_reason("flag_rejected", exit_code.map(i64::from), None);
                if let Some(message) = &message {
                    core.emit_error_notice(
                        "process_exited",
                        json!({
                            "message": message,
                            "reason": "flag_rejected",
                            "detail": if stderr.is_empty() {
                                Value::Null
                            } else {
                                Value::String(stderr.join("\n"))
                            },
                        }),
                    );
                }
                if terminal {
                    deliberate_exit = narrated;
                    remote_end = Some(SessionEndReason::LinkFailed);
                    link_failure = message;
                    break 'outer true;
                }
                // else: fall through to the normal reconnect path below, now
                // downgraded — exactly one retry without the flags, per the table.
            } else if let Some((reason, message)) = pre_attach_failure(
                exit_code,
                &stderr,
                cfg.remote.as_ref().map_or("the server", |r| r.host.as_str()),
            ) {
                // The server answered, but the attach failed there (a daemon that is not
                // running, a binary that cannot start): not a network blip, and nothing a
                // retry alone explains. Said once per outage, with what the server wrote;
                // the retries go on — the daemon may come back (a reboot, a restarted unit).
                if !attach_failure_said {
                    attach_failure_said = true;
                    core.emit_error_notice(
                        "remote_link",
                        json!({
                            "message": message,
                            "reason": reason,
                            "detail": ssh_link::sanitize_stderr_detail(&stderr)
                                .map(Value::String)
                                .unwrap_or(Value::Null),
                        }),
                    );
                }
            } else if let Some(issue) = ssh_link::classify_transport_close(exit_code, &stderr) {
                // A hard ssh-level failure (exit 255) — never attached this attempt.
                // `KeyRefused`/`HostKeyChanged` are terminal precondition failures,
                // exactly like `daemon_missing`/`flag_rejected` above: retrying
                // forever against a server that has already said "no" is the bug
                // this whole module exists to fix (the real incident: an infinite
                // "reconnecting…" spinner after the key was removed server-side).
                // `Unreachable` is the ordinary case — no dedicated notice, just a
                // flag read below to decide the Tailscale clause on the outage's
                // FIRST "Connection lost" notice.
                match issue {
                    ssh_link::SshLinkIssue::Unreachable => {
                        just_classified_unreachable = true;
                        unreachable_reason = ssh_link::unexplained_failure_line(&stderr);
                    }
                    ssh_link::SshLinkIssue::KeyRefused | ssh_link::SshLinkIssue::HostKeyChanged => {
                        let reason = match issue {
                            ssh_link::SshLinkIssue::KeyRefused => "ssh_key_refused",
                            ssh_link::SshLinkIssue::HostKeyChanged => "ssh_host_key_changed",
                            ssh_link::SshLinkIssue::Unreachable => unreachable!(),
                        };
                        let (message, terminal, narrated) =
                            reconnect_policy_for_reason(reason, exit_code.map(i64::from), None);
                        if let Some(message) = &message {
                            core.emit_error_notice(
                                "remote_link_blocked",
                                json!({
                                    "message": message,
                                    "reason": reason,
                                    "machine_id": cfg.remote.as_ref().and_then(|r| r.machine_id.clone()),
                                    // Server-controlled text (ssh's own stderr) — sanitized
                                    // (ANSI/control stripped) and capped before it reaches the
                                    // UI's collapsed "Technical details" disclosure; see
                                    // `sanitize_stderr_detail`'s own doc for why (mirrors
                                    // `appmcp::provision`/`ipc::commands::run_ssh_on_machine`'s
                                    // discipline for the SAME stderr).
                                    "detail": ssh_link::sanitize_stderr_detail(&stderr)
                                        .map(Value::String)
                                        .unwrap_or(Value::Null),
                                }),
                            );
                        }
                        if terminal {
                            // Never attached: the message that started this turn (if any)
                            // never reached the daemon and never will — say so instead of
                            // leaving the composer optimistically "busy" forever. Attached
                            // before, `busy` is a turn the server runs (the end clears it):
                            // only a message the dead link took without an echo is in doubt.
                            if ever_attached {
                                core.flag_unconfirmed_sends(
                                    cfg.remote.as_ref().map_or("the server", |r| r.host.as_str()),
                                );
                            } else {
                                core.flag_undelivered_if_busy();
                            }
                            deliberate_exit = narrated;
                            remote_end = Some(SessionEndReason::LinkFailed);
                            link_failure = message;
                            break 'outer true;
                        }
                    }
                }
            }
        }
        // Remote link lost while the server-side session lives on: reconnect.
        // Advance the cursor ONLY if this transport completed its handshake;
        // otherwise keep the last known-good position.
        if attach_seen {
            let unparseable = transport.unparseable_replayable();
            let (force_advance, new_streak, warn) =
                malformed_replay_step(unparseable, malformed_replay_streak);
            malformed_replay_streak = new_streak;
            cursor = attach_base
                + reattach_cursor_delta(
                    transport.lines_seen(),
                    transport.first_unparseable_offset(),
                    force_advance,
                );
            received = attach_base + transport.lines_seen() + transport.unparseable_replayable();
            if warn {
                eprintln!(
                    "[session] giving up on {force_advance} replayable line(s) this build \
                     repeatedly failed to parse — skipping them so the daemon stops resending"
                );
                core.emit_error_notice(
                    "protocol_error",
                    json!({ "message": "Some messages from the server could not be displayed and were skipped." }),
                );
            }
            attach_seen = false;
            // A6: this attempt DID reach fd_attach (even if it then later dropped,
            // e.g. a "stalled" detach) — the candidate `cfg.remote.host` currently
            // names is proven alive, so its failure streak resets.
            candidate_failures = 0;
            let attached_for = attached_at.take().map_or(std::time::Duration::ZERO, |at| at.elapsed());
            (delay, short_attaches) = backoff_after_drop(attached_for, short_attaches);
        } else {
            // A6: this attempt (the transport just driven, whichever candidate
            // `cfg.remote.host` named for it) never reached fd_attach at all —
            // count it toward that candidate's consecutive-failure streak.
            candidate_failures += 1;
        }
        // link: this transport just closed without leaving the outage attached
        // (whether or not it had attached earlier in its own life) — that is
        // one more failed reconnect attempt for THIS outage, independent of
        // `candidate_failures`'s per-address bookkeeping above.
        outage_attempts += 1;
        if !reaped {
            transport.shutdown(false).await; // reap the dead ssh client quietly
        }
        // From here to the next fd_attach the user's controls are held, not written into the
        // dead pipe (see `SessionCore::begin_outage`).
        core.begin_outage(cfg.remote.as_ref().map_or("the server", |r| r.host.as_str()));
        if !reconnect_pending {
            reconnect_pending = true;
            // A new outage — unless the link never attached at all, whose outage began
            // with the actor itself.
            if ever_attached {
                outage_since_ms = core.now_ms();
            }
            let mut message = "Connection to the server lost — reconnecting…".to_string();
            let mut hint: Option<String> = None;
            // One bounded, local, on-demand check per OUTAGE (never per backoff
            // retry) — only when THIS close was classified `Unreachable` (see the
            // `ssh_link` classifier above) and the host even looks like a tailnet
            // address, so a LAN/public server's outage never pays for this at all.
            if just_classified_unreachable {
                if let Some(remote) = cfg.remote.as_ref() {
                    if tailscale::host_looks_like_tailnet(&remote.host)
                        && matches!(tailscale::local_status().await, tailscale::LocalTailscaleState::NotRunning)
                    {
                        hint = Some(format!("Tailscale looks off on this {MACHINE}."));
                        message.push_str(&format!(" Tailscale looks off on this {MACHINE}."));
                    }
                }
                if hint.is_none() {
                    if let Some(reason) = unreachable_reason.as_deref() {
                        let (said, with_reason) = ssh_reason_notice(reason);
                        message = with_reason;
                        hint = Some(said);
                    }
                }
            }
            outage_hint = hint.clone();
            // `link` tags the outage's lifecycle notices (see the "restored" one), with what
            // the front needs to tell one drop from a flapping run: when, and whether this
            // link had ever attached (a first dial that fails never "lost" anything).
            core.emit_error_notice(
                "remote_link",
                json!({
                    "message": message,
                    "link": "lost",
                    "attached_before": ever_attached,
                    "hint": hint,
                    "at_ms": core.now_ms(),
                }),
            );
        } else {
            // Still in the same outage (the previous attempt spawned ssh but
            // never got an fd_attach): escalate the backoff.
            delay = next_reconnect_delay(delay, outage_attempts);
            // An outage that began with an ATTACHED link closing names no cause (that close
            // is never classified), yet every retry may now fail on one the user can act on:
            // a `RemoteCommand` added to this Mac's ssh config, a tailnet policy, a cipher
            // nobody shares. Name it once it shows — the front folds another "lost" notice
            // of a link already down into the same drop, taking only its hint — and again
            // only if the reason changes, never once per retry.
            if let Some(reason) = unreachable_reason.as_deref() {
                let (said, message) = ssh_reason_notice(reason);
                if outage_hint.as_deref() != Some(said.as_str()) {
                    core.emit_error_notice(
                        "remote_link",
                        json!({
                            "message": message,
                            "link": "lost",
                            "attached_before": ever_attached,
                            "hint": said,
                            "at_ms": core.now_ms(),
                        }),
                    );
                    outage_hint = Some(said);
                }
            }
        }
        // A6: past the threshold against the SAME candidate, try the next
        // recorded address (see `next_candidate_after_failure`'s doc for the
        // single-candidate / wrap-around rules). Applies BEFORE the backoff wait
        // below, so the very next spawn attempt already dials the new candidate.
        if let Some(new_host) = rotate_remote_address(&mut cfg, &mut addr_idx, candidate_failures) {
            candidate_failures = 0;
            emit_address_notice(&core, &new_host);
        }
        // Armed once per wait: a command that does not cut it short (a panel's poll every few
        // seconds) must not push the retry back — re-arming the sleep on each would postpone
        // it for as long as the polling lasts.
        let mut retry_at = tokio::time::Instant::now() + delay;
        // The link says what is happening for the WHOLE outage: nothing is in flight until
        // `retry_at` — up to minutes once the backoff is patient. A spinner over that wait
        // would claim an attempt that is not being made.
        core.set_link(Some(waiting_link(ever_attached, outage_attempts, outage_since_ms, core.now_ms(), delay)));
        loop {
            // Wait out the backoff, staying responsive to commands (a send while
            // offline surfaces as send_failed instead of blocking).
            tokio::select! {
                _ = tokio::time::sleep_until(retry_at) => {}
                maybe_cmd = cmd_rx.recv() => match maybe_cmd {
                    Some(SessionCommand::Shutdown { ack, stop_remote: sr }) => {
                        shutdown_ack = ack;
                        stop_remote = sr;
                        break 'outer false;
                    }
                    None => break 'outer false,
                    // The network came back, or the user returned to the app: retry
                    // now rather than sleep out a backoff that can reach minutes.
                    Some(SessionCommand::ReconnectNow) => {}
                    // A send while offline still fails (send_failed) — but the user is
                    // plainly here and wants THIS conversation: retry now too, so the
                    // next send can land instead of waiting out the backoff.
                    Some(cmd @ SessionCommand::SendUser { .. }) => core.on_command(cmd),
                    // A control the USER just gave — held by the core for the link's return —
                    // is the same sign: retry now. Anything else (a poll, a title request, a
                    // local setting) waits the backoff out: retrying on each would undo it.
                    Some(cmd) => {
                        let user_waits = cuts_the_backoff_short(&cmd);
                        core.on_command(cmd);
                        if !user_waits {
                            continue;
                        }
                    }
                },
            }
            let mut cfg2 = cfg.clone();
            // Resume by the LIVE claude session id when we know it (a brand-new
            // session learned it from init after spawn), so a daemon that lost
            // the process can restart it from the right transcript.
            cfg2.resume = core.session_id().or_else(|| cfg.resume.clone());
            // …and with the controls picked since the spawn, should the daemon have to
            // start that process afresh.
            core.refresh_spawn_controls(&mut cfg2);
            cfg2.attach = Some(transport::AttachPoint {
                conversation: attach.conversation.clone(),
                epoch: attach.epoch.clone(),
                cursor,
                // D6: decided ONCE at the very first spawn (from a cached per-machine
                // version probe — see `ipc::commands::supports_skip_for_machine`) and
                // never re-decided here: `attach` (this loop's local reattach state)
                // is seeded from `cfg.attach`, so every reconnect for this session's
                // lifetime carries forward the SAME opt-in it started with — with
                // exactly ONE exception, a few lines above in this same loop: a
                // clap-rejection downgrade (`attach.supports_skip = false` in the
                // `looks_like_clap_flag_rejection` branch) flips it mid-session when
                // the server's daemon turns out to have been downgraded below 0.2.0,
                // and it then stays flipped for the rest of the actor's lifetime.
                supports_skip: attach.supports_skip,
                supports_recycle: attach.supports_recycle,
                // Carried like the two above: every reattach of this session still holds
                // the hub, so the daemon keeps relaying its tool calls here.
                supports_agent_tools: attach.supports_agent_tools,
                // Until this actor's first attach's whole history is in, the earlier actor's
                // view still applies.
                prior: prior.clone().filter(|_| !ever_attached || core.history_unfinished()),
                // Join-only holds until this actor's first attach (its link may die before
                // the handshake): after it, the reconnect presents its epoch and the
                // daemon's own reattach rules decide.
                existing_only: attach.existing_only && !ever_attached,
            });
            match Transport::spawn(cfg2) {
                Ok((t, rx)) => {
                    transport = t;
                    msg_rx = rx;
                    core.set_outbound(transport.outbound());
                    // The wait is over: an attempt is dialing now. Re-set with the
                    // current `outage_attempts` too — an escalated backoff loop that
                    // came back here can move it.
                    core.set_link(Some(RemoteLinkState::down(
                        ever_attached,
                        outage_attempts,
                        outage_since_ms,
                        None,
                        delay > QUICK_RECONNECT_CAP,
                    )));
                    // NOT success yet — that's the daemon's fd_attach. Go drive
                    // the new transport; an instant EOF loops back here with the
                    // escalated backoff still in force.
                    continue 'outer;
                }
                Err(e) => {
                    eprintln!("[session] remote reconnect failed (retrying in {delay:?}): {e}");
                    delay = next_reconnect_delay(delay, outage_attempts);
                    retry_at = tokio::time::Instant::now() + delay;
                    // A6: the spawn itself (forking the local ssh client) never even
                    // got off the ground — mirrors the `!attach_seen` failure signal
                    // above, against whichever candidate `cfg2.remote.host` (== the
                    // CURRENT `cfg.remote.host`, `cfg2` is just its clone) just named.
                    candidate_failures += 1;
                    // link: another failed reconnect attempt for this outage,
                    // even though it never even got an ssh process running.
                    outage_attempts += 1;
                    if let Some(new_host) = rotate_remote_address(&mut cfg, &mut addr_idx, candidate_failures) {
                        candidate_failures = 0;
                        emit_address_notice(&core, &new_host);
                    }
                    core.set_link(Some(waiting_link(
                        ever_attached,
                        outage_attempts,
                        outage_since_ms,
                        core.now_ms(),
                        delay,
                    )));
                }
            }
        }
    };
    // The process vanished without us asking: surface why (exit code + last stderr)
    // so a crash / OOM / auth failure mid-turn is never a silent stop — EXCEPT a
    // deliberate remote goodbye (exited / replaced / stopped) or a classified
    // daemon_missing, both already narrated with their real reason above (see
    // `deliberate_exit`, set straight from `reconnect_policy_for_reason`'s
    // table wherever `no_reconnect` was set — never re-listed here); the local
    // ssh exit status would only add noise ("exited (code 0)") or a second,
    // generic notice on top of the specific one.
    // Whether the transport was already torn down (not to be again — see below).
    let mut released = false;
    if process_gone {
        let status = match cfg.remote.as_ref() {
            // A remote stream that ended (a goodbye from the daemon, or a closed stdout) while
            // its ssh stays up — a server that keeps the session open — would hold the actor
            // here for good, deaf to every command: torn down after a short wait instead.
            Some(_) => match tokio::time::timeout(EXIT_AFTER_STREAM_END, transport.wait_status()).await {
                Ok(status) => status,
                Err(_) => {
                    shutdown_draining(&mut transport, &mut msg_rx).await;
                    released = true;
                    transport.wait_status().await
                }
            },
            None => transport.wait_status().await,
        };
        if !deliberate_exit {
            core.emit_process_exit(
                status,
                transport.reader_error(),
                transport.writer_error(),
                transport.stderr_tail(),
            );
        }
    }
    // Controls held for a link that never came back: say they were never sent.
    core.report_unsent(cfg.remote.as_ref().map_or("the server", |r| r.host.as_str()));
    // The user's Stop of a REMOTE conversation reaches its server BEFORE the end is announced:
    // the end can then say whether the server-side `claude` is gone, and nothing can start the
    // conversation again while the stop is still on its way (see `RemoteStopGate`).
    let mut stop_gate = None;
    let stop_unconfirmed = match cfg.remote.as_ref() {
        Some(remote) if stop_remote => {
            stop_gate = attach.conversation.as_deref().map(RemoteStopGate::hold);
            deliver_remote_stop(
                &core,
                &mut transport,
                &mut msg_rx,
                &mut released,
                attach_seen,
                remote,
                attach.conversation.as_deref(),
            )
            .await
        }
        _ => None,
    };
    // Announce the end so the UI stops showing a live session — and why: a REMOTE session can
    // end here while its `claude` lives on server-side (see `SessionEndReason`).
    let end_reason = match (process_gone, cfg.remote.is_some()) {
        // A local process is always torn down with its session.
        (false, false) => SessionEndReason::Stopped,
        (true, false) => SessionEndReason::Exited,
        // A requested teardown: the user's Stop stops the server-side `claude` too; any other
        // (quitting the app, a re-spawn) only lets go of it.
        (false, true) if stop_remote && stop_unconfirmed.is_none() => SessionEndReason::Stopped,
        // A Stop that never reached the server: its `claude` may live on there, with its
        // background work and its bridge — not claimed gone.
        (false, true) if stop_remote => SessionEndReason::LinkFailed,
        (false, true) => SessionEndReason::Detached,
        (true, true) => remote_end.unwrap_or(SessionEndReason::LinkFailed),
    };
    // What this actor showed of the daemon conversation, for the next one in this app run —
    // written BEFORE the end is announced: the front may re-spawn the moment it hears it.
    if let (Some(conversation), Some(epoch)) = (attach.conversation.as_deref(), attach.epoch.as_ref()) {
        let received = if attach_seen {
            attach_base + reattach_cursor_delta(transport.lines_seen(), transport.first_unparseable_offset(), 0)
        } else {
            cursor
        };
        let outlived = matches!(
            end_reason,
            SessionEndReason::Replaced | SessionEndReason::Detached | SessionEndReason::LinkFailed
        );
        remember_prior_view(
            conversation,
            transport::PriorView {
                epoch: epoch.clone(),
                cursor: received,
                outlived,
                running: if outlived { core.assembler.running_tasks() } else { Vec::new() },
            },
        );
    }
    // The stop is delivered (or given up on): a new actor of this conversation may attach now.
    drop(stop_gate);
    let end_detail = if end_reason == SessionEndReason::LinkFailed { link_failure.or(stop_unconfirmed) } else { None };
    core.emit_ended(end_reason, end_detail);
    // Drop the core (and its outbound sender clone) so the writer's channel can
    // close and stdin can EOF, then run the graceful teardown ladder — unless the Stop's
    // delivery already did (`released`). A remote Stop was delivered above: this only lets go.
    drop(core);
    if !released {
        shutdown_draining(&mut transport, &mut msg_rx).await;
    }
    // Let the owner (e.g. the IPC registry) evict this dead session.
    on_exit();
    // The process is now fully reaped: release any caller waiting on `shutdown_and_wait`
    // (a rewind about to truncate this session's transcript). A dropped receiver (caller
    // timed out / gave up) is fine — the send just fails silently.
    if let Some(ack) = shutdown_ack {
        let _ = ack.send(Some(end_reason));
    }
}

/// Surface the transport's one-time protocol notes as `protocol_error` notices: an
/// `fd_skip` that did not match our position (D6 — see `transport::apply_fd_skip`) and
/// stdout lines dropped for exceeding the line-size cap (M3). Polled on every wake-up
/// of `run_actor`'s loop; each note is taken once, so it never repeats.
fn surface_transport_notes(core: &SessionCore, transport: &Transport) {
    if let Some(detail) = transport.take_skip_violation() {
        core.emit_error_notice("protocol_error", json!({ "message": detail }));
    }
    if let Some(report) = transport.take_oversized_lines() {
        core.emit_error_notice("protocol_error", oversized_lines_notice(report));
    }
}

/// The `protocol_error` notice detail for stdout lines dropped by the transport for
/// exceeding its size cap. The session itself is unaffected; what is lost is the
/// content of those messages, so the notice says so.
fn oversized_lines_notice(report: transport::OversizedReport) -> Value {
    let mib = |bytes: u64| bytes as f64 / (1024.0 * 1024.0);
    let message = if report.count == 1 {
        "A message from the session was too large to display and was skipped.".to_string()
    } else {
        format!(
            "{} messages from the session were too large to display and were skipped.",
            report.count
        )
    };
    // A line dropped for its number of values may be far below the size limit: name both.
    let limit = if report.too_dense > 0 {
        format!(
            "limit {} MiB or {} JSON values per message",
            transport::MAX_STDOUT_LINE_BYTES / (1024 * 1024),
            transport::MAX_LINE_VALUES,
        )
    } else {
        format!("limit {} MiB per message", transport::MAX_STDOUT_LINE_BYTES / (1024 * 1024))
    };
    json!({
        "message": message,
        "detail": format!("Largest: {:.1} MiB ({limit}). The session continues.", mib(report.largest_bytes)),
    })
}

/// Decide what an `FdDetach` notice says, whether `run_actor` may keep
/// auto-reconnecting, and whether this reason already explains itself (skip
/// the generic exit-explain notice for it), from a `reason` plus the two
/// fields the message text draws from (`exit_code` for `"exited"`; `message`
/// for the wildcard fallback AND for `"daemon_missing"`'s invoked-binary
/// name). Pure and unit-testable — the SINGLE table `run_actor` wires BOTH the
/// inline `match d.reason.as_str() { .. }` on a real `FdDetach` AND the
/// synthesized `"daemon_missing"` reason (from `looks_like_missing_daemon`
/// classifying a transport that closed before ever attaching) into — the ONE
/// place a new reason gets added, never a second hand-edit of `run_actor`'s
/// match OR of its final exit-explain check (`deliberate_exit` is read
/// straight off this table's 3rd return value, never re-listed by reason
/// string at the call site).
///
/// `"stalled"` is the ONLY reconnect-eligible reason; every other or unknown
/// reason keeps today's terminal behavior (mirrors `FdDetachMsg`'s doc comment
/// in `protocol.rs` — keep both in sync).
fn reconnect_policy_for_reason(
    reason: &str,
    exit_code: Option<i64>,
    message: Option<&str>,
) -> (Option<String>, bool, bool) {
    match reason {
        "exited" => (
            Some(match exit_code {
                Some(c) => format!("The remote session exited (code {c})."),
                None => "The remote session exited.".to_string(),
            }),
            true,
            true,
        ),
        "replaced" => (
            Some("Another client took over this remote session.".to_string()),
            true,
            true,
        ),
        // we asked; the stop path narrates itself (no notice here, but still
        // "already explained" — the exit-explain block must not add its own)
        "stopped" => (None, true, true),
        // An `existing_only` attach (the resume pass, on a status snapshot that went stale
        // during its history read) found no claude running: the daemon started nothing. Not
        // an error — the conversation is simply off on its server — so a quiet end.
        "not_running" => (None, true, true),
        // The daemon restarted a `claude` at rest so its next turn runs the binary and config
        // the server alignment put on disk (cap `recycle-idle`, sent only to a client that
        // announced `--supports-recycle`): nothing was cut short — the next message restarts
        // the conversation. A quiet end, like `not_running`.
        "recycled" => (None, true, true),
        "stalled" => (
            Some("Connection stalled — reconnecting…".to_string()),
            false,
            false, // not terminal, so never reaches the exit-explain check
        ),
        // Synthesized locally by `looks_like_missing_daemon`, never sent by the
        // daemon (a missing daemon can't send anything) — a hard precondition
        // failure, not a retryable blip, so this must stop the auto-reconnect
        // loop instead of retrying forever on a binary that will never appear.
        // `message` carries the ACTUAL invoked binary name (the session's
        // configured `daemon_bin`, not a hardcoded "flightdeckd") so the
        // notice names what was really looked for.
        "daemon_missing" => {
            let bin = message.unwrap_or("flightdeckd");
            (
                Some(format!(
                    "{bin} isn't installed or isn't on PATH on the server — install it, \
                     then reopen this conversation."
                )),
                true,
                true,
            )
        }
        // Synthesized locally by `ssh_link::classify_transport_close` — the server
        // has refused every key/password this Mac offered. A hard precondition
        // failure (the saved key is no longer authorized), never a retryable blip:
        // retrying forever here is exactly the real incident this reason exists to
        // fix (an infinite "Reasoning… Meditating…" spinner after the key was
        // removed server-side, with no explanation). See `NOTICE_ERROR_HEADINGS`
        // (front) for the matching "Can't reach this server" heading.
        "ssh_key_refused" => (
            Some(
                format!(
                    "This {MACHINE}'s saved key was refused by this server. Reconnect this {MACHINE} in \
                     Settings → Control → Remote, then reopen this conversation."
                ),
            ),
            true,
            true,
        ),
        // Synthesized locally by `ssh_link::classify_transport_close` — the server's
        // host key does not match what this Mac last saw. Also a hard precondition
        // failure: auto-trusting a changed identity would defeat the whole point of
        // pinning it, so this stops the loop and asks the human to look, same as
        // `"ssh_key_refused"` above.
        "ssh_host_key_changed" => (
            Some(
                format!(
                    "This server's identity has changed since this {MACHINE} last connected to it. \
                     Review it in Settings → Control → Remote before reconnecting."
                ),
            ),
            true,
            true,
        ),
        // Synthesized locally by `looks_like_clap_flag_rejection`, never sent by the
        // daemon. Non-terminal: `run_actor` has ALREADY invalidated the machine's
        // cached daemon version and dropped the optional flags for the rest of this
        // actor's reconnect loop by the time this is reached — this just decides the
        // one-time notice, same as `"stalled"`.
        "flag_rejected" => (
            Some(
                "The server's flightdeckd no longer understands an optional flag this \
                 Mac was sending — retrying without it."
                    .to_string(),
            ),
            false,
            false, // not applicable — never reaches the exit-explain check (non-terminal)
        ),
        _ => (
            Some(message.map(str::to_string).unwrap_or_else(|| "Remote attach failed.".to_string())),
            true,
            // Pre-existing (not this task's scope to change): an unrecognized
            // reason is NOT treated as already-narrated, so the exit-explain
            // block still adds its generic notice on top of this one.
            false,
        ),
    }
}

/// What a TERMINAL `fd_detach` says about the server-side `claude` (see
/// [`SessionEndReason`]): gone for `exited` / `stopped`, alive for `replaced`. Anything else
/// is the daemon refusing the attach (`error`, or a reason this build does not know) — and
/// flightdeckd refuses one only when it has no process to join: the one it held just ended
/// ("session just ended — retry"), or the cold start it tried failed ("session failed to
/// start", a working folder missing on the server). Never "presumed alive": that kept every
/// background task of a conversation whose process was gone shown running for good, with a
/// Stop that could never land. Pure; `run_actor` wires it.
fn end_reason_for_detach(reason: &str) -> SessionEndReason {
    match reason {
        "exited" => SessionEndReason::Exited,
        "stopped" => SessionEndReason::Stopped,
        "replaced" => SessionEndReason::Replaced,
        "not_running" => SessionEndReason::NotRunning,
        "recycled" => SessionEndReason::Recycled,
        _ => SessionEndReason::AttachFailed,
    }
}

/// How many characters of a remote `claude`'s stderr a notice carries, kept from the END —
/// where the error that killed it is. The daemon already bounds the tail to 80 lines (like a
/// local exit's own detail, which has no character cap); this only stops a few very long
/// lines from flooding the notice. Not `ssh_link::sanitize_stderr_detail`'s bound: that one
/// caps ssh's OWN stderr at 2000 characters from the start.
const REMOTE_STDERR_DETAIL_MAX_CHARS: usize = 4000;

/// The technical detail of a remote `fd_detach{exited}` that carries the dead process's
/// stderr (flightdeckd >= 0.4.0): the exit code and that stderr, laid out like a local
/// process exit's (`SessionCore::emit_process_exit`). Server-written text, so stripped of
/// terminal escapes and bounded — keeping its END. `None` for any other detach, from an
/// older daemon, and for an empty or blank tail (the plain one-line notice then suffices).
fn remote_exit_detail(d: &super::protocol::FdDetachMsg) -> Option<String> {
    if d.reason != "exited" {
        return None;
    }
    let tail = d.stderr_tail.as_deref().unwrap_or_default();
    let text = crate::bootstrap::server_setup::strip_ansi(&tail.join("\n"));
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let chars = text.chars().count();
    let text: String = if chars > REMOTE_STDERR_DETAIL_MAX_CHARS {
        let kept: String = text.chars().skip(chars - REMOTE_STDERR_DETAIL_MAX_CHARS).collect();
        format!("…{kept}")
    } else {
        text.to_string()
    };
    let mut parts = Vec::new();
    if let Some(code) = d.exit_code {
        parts.push(format!("exit code: {code}"));
    }
    parts.push(format!("stderr:\n{text}"));
    Some(parts.join("\n\n"))
}

/// Is `cmd` a control the USER just gave that needs the server — so that, given while the link
/// is down, it is a sign they are here and waiting on it, and `run_actor` retries at once rather
/// than sleep out its backoff (as for a send)? The controls the core holds for the link
/// (`SessionCore::hold_while_link_down`), plus the Remote Control toggle and an MCP sign-in,
/// which fail at once but are clicked to be retried. Never what runs on its own — a status poll
/// (the MCP panel's, the plan usage's), a title or summary request, a local setting: retrying on
/// each would undo the backoff (and the battery it saves).
fn cuts_the_backoff_short(cmd: &SessionCommand) -> bool {
    matches!(
        cmd,
        SessionCommand::StopTask(_)
            | SessionCommand::Interrupt
            | SessionCommand::AnswerPermission { .. }
            | SessionCommand::SetPermissionMode(_)
            | SessionCommand::SetModel(_)
            | SessionCommand::SetEffortLevel(_)
            | SessionCommand::SetUltracode(_)
            | SessionCommand::McpToggle { .. }
            | SessionCommand::McpReconnect { .. }
            | SessionCommand::McpClearAuth { .. }
            | SessionCommand::McpAuthenticate { .. }
            | SessionCommand::ReloadPlugins
            | SessionCommand::SetRemoteControl { .. }
    )
}

/// Hard-precondition classifier: does a just-closed remote transport's exit
/// look like the remote command itself was never found — `daemon_bin` isn't
/// installed or isn't on `PATH` on the server — rather than a retryable
/// network blip? Requires BOTH an exit code of 127 (the shell convention for
/// "command not found") AND the LAST non-empty stderr line naming `daemon_bin`
/// specifically (case-insensitive substring, matched on its basename so a
/// full-path `daemon_bin` still matches the shell's bare-name wording).
///
/// `daemon_bin` is the binary THIS session actually invoked — normally
/// `"flightdeckd"`, but configurable via `RemoteTarget::daemon_bin` (see
/// `ipc/commands.rs`'s `TOSSE_REMOTE_FLIGHTDECKD_BIN`) — never hardcode
/// `"flightdeckd"` here, or a session using a non-default binary name would
/// never get classified when THAT binary is the one missing.
///
/// Anchoring on the command name — not a generic "command not found" / "no
/// such file" phrase alone — is load-bearing: a looser match would
/// false-positive on unrelated remote-shell noise that happens to share exit
/// code 127 (a stale MOTD script, a broken dotfile, some other command
/// failing in the same ssh session on a real Ubuntu box) and PERMANENTLY kill
/// a retryable blip instead of reconnecting. Covers the common shell
/// wordings: `bash: flightdeckd: command not found`, `zsh: command not
/// found: flightdeckd`, `sh: 1: flightdeckd: not found`, `exec: flightdeckd:
/// not found`.
fn looks_like_missing_daemon(exit_code: Option<i32>, stderr_tail: &[String], daemon_bin: &str) -> bool {
    if exit_code != Some(127) {
        return false;
    }
    let needle = daemon_bin.rsplit('/').next().unwrap_or(daemon_bin).trim().to_lowercase();
    if needle.is_empty() {
        return false;
    }
    stderr_tail
        .iter()
        .rev()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| line.to_lowercase().contains(&needle))
}

/// D6/C9 follow-up (review finding): does a just-closed remote transport's exit look
/// like clap rejecting one of our version-gated OPTIONAL attach flags
/// (`--supports-skip` — D6 — `--title` — C9 — or `--existing-only`) outright, rather than a
/// network blip? (`--existing-only` is gated on the RUNNING daemon's caps: rejected only by a
/// binary downgraded under a running 0.6.0 daemon. Dropped with the others, the attach is the
/// plain one this conversation had before the flag existed.)
/// Requires BOTH clap's own exit code for an unrecognized argument (2) AND the LAST
/// non-empty stderr line naming one of the two flags specifically alongside clap's
/// "unexpected argument" wording (case-insensitive, so a clap wording tweak across a
/// future major still matches on the flag name, mirroring `looks_like_missing_daemon`'s
/// own anchoring discipline — a looser match on exit code 2 ALONE would false-positive
/// on an unrelated usage error and could misclassify a real problem as "just retry
/// without the flags").
///
/// This can only fire when the CACHED per-machine version gate
/// (`ipc::commands::daemon_version_for_machine`) was WRONG for the server's ACTUAL,
/// now-downgraded `flightdeckd` — the version is learned once per app run and never
/// re-checked mid-run otherwise (see that cache's doc).
fn looks_like_clap_flag_rejection(exit_code: Option<i32>, stderr_tail: &[String]) -> bool {
    if exit_code != Some(2) {
        return false;
    }
    stderr_tail
        .iter()
        .rev()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| {
            let lower = line.to_lowercase();
            lower.contains("unexpected argument")
                && [
                    "--supports-skip",
                    "--title",
                    "--existing-only",
                    "--supports-recycle",
                    "--supports-agent-tools",
                ]
                .iter()
                .any(|flag| lower.contains(flag))
        })
}

/// Does a remote attach that closed before its `fd_attach` say the daemon is not running?
/// `flightdeckd attach` then fails to connect to the daemon's socket and exits 1 with
/// anyhow's `Error: flightdeckd is not running (no socket at …)` (flightdeckd `attach.rs`):
/// a server rebooted without the login session its LaunchAgent needs, a systemd unit that
/// failed, a crash. The daemon writes its own name there, whatever binary path was invoked.
fn looks_like_daemon_not_running(exit_code: Option<i32>, stderr_tail: &[String]) -> bool {
    exit_code == Some(1) && stderr_tail.iter().any(|line| line.contains("flightdeckd is not running"))
}

/// Why a remote attach that closed before its `fd_attach` failed ON THE SERVER, when it
/// says so — `(reason, message)` for the notice — else `None`. Checked after the classifiers
/// of a missing binary (127) and a rejected flag (2): a daemon that is not running
/// ([`looks_like_daemon_not_running`]), or any other exit of the remote command (not 0, not
/// ssh's own 255) that left something on stderr — a binary that cannot execute (126), a
/// crash. Neither is a network blip, and the outage's "Connection lost" line alone would
/// never say what to fix. Pure.
fn pre_attach_failure(exit_code: Option<i32>, stderr_tail: &[String], server: &str) -> Option<(&'static str, String)> {
    if looks_like_daemon_not_running(exit_code, stderr_tail) {
        return Some((
            "daemon_not_running",
            format!(
                "flightdeckd isn't running on {server} — start it there, or run Diagnose in \
                 Settings → Control → Remote. Retrying until it is back."
            ),
        ));
    }
    let code = exit_code.filter(|c| *c != 0 && *c != 255)?;
    ssh_link::sanitize_stderr_detail(stderr_tail)?;
    Some((
        "attach_failed",
        format!(
            "The Flight Deck link could not start on {server} (exit code {code}) — run Diagnose in \
             Settings → Control → Remote. Retrying meanwhile."
        ),
    ))
}

/// How many consecutive reconnects in a row may see the SAME unparseable
/// replayable line before `run_actor` gives up on it. Chosen to comfortably
/// exceed a transient hiccup (one bad transmission, healed on replay) while
/// still bounding a genuinely corrupt daemon-side record to a handful of
/// wasted round trips, not forever.
const MAX_MALFORMED_REPLAY_ATTEMPTS: u32 = 3;

/// One step of the cross-reconnect bookkeeping for replayable lines this build
/// could not parse (see `Transport::unparseable_replayable`'s doc for why they
/// are excluded from the reattach cursor by default).
///
/// The daemon replays deterministically, so a persistently malformed line
/// reappears at the exact same cursor position on every single reattach —
/// without a bound, the actor would ask for it, fail to parse it, and ask
/// again forever, taking every line after it down with it (their real
/// positions never get acknowledged either). Past
/// [`MAX_MALFORMED_REPLAY_ATTEMPTS`] consecutive reconnects that each saw at
/// least one such failure, we accept the loss: the returned `forced_advance`
/// tells the caller to move the cursor past those bytes (so the daemon stops
/// resending something we can never parse) and `warn` tells it to surface a
/// ONE-TIME `protocol_error` notice — silently dropping messages forever would
/// violate the zero-silent-error contract.
///
/// A healthy reconnect (`unparseable == 0`) resets the streak: this only fires
/// for a reason that reproduces on EVERY attempt, not an occasional blip.
fn malformed_replay_step(unparseable: u64, streak: u32) -> (u64, u32, bool) {
    if unparseable == 0 {
        return (0, 0, false);
    }
    let streak = streak + 1;
    if streak >= MAX_MALFORMED_REPLAY_ATTEMPTS {
        (unparseable, 0, true)
    } else {
        (0, streak, false)
    }
}

/// The CURRENT transport's contribution to the reattach cursor (`run_actor`
/// adds the daemon's `replay_from` base on top). Pure and unit-testable —
/// kept separate from `run_actor` so the composition of `lines_seen` /
/// `first_unparseable_offset` / `force_advance` can be exercised without a
/// live transport.
///
/// `lines_seen` (a raw count of SUCCESSFULLY parsed replayable lines this
/// connection) is NOT the daemon's wire position: if later replayable lines
/// go on to parse fine after an EARLIER one this build could not, `lines_seen`
/// silently overtakes that earlier failure's true position. Reattaching with
/// it would tell the daemon we already have everything through a point that
/// includes a line we actually never received — permanently, silently lost,
/// never replayed again.
///
/// - Still retrying (`force_advance == 0`): roll back to
///   `first_unparseable_offset` when the transport saw a failure this
///   connection (the count of successes strictly BEFORE it), so the daemon
///   resends starting right before it — at the cost of re-delivering any
///   later lines that DID already parse fine (a bounded duplicate, not a
///   silent loss). No failure at all → `lines_seen` is exact, use it.
/// - Giving up (`force_advance > 0`, from [`malformed_replay_step`]): skip
///   past EVERYTHING this connection delivered, failures included —
///   `lines_seen + force_advance` is the true total and thus the correct
///   position; `first_unparseable_offset` must NOT be used here; it would
///   roll back to a bad line we have just decided to stop asking for.
fn reattach_cursor_delta(lines_seen: u64, first_unparseable_offset: Option<u64>, force_advance: u64) -> u64 {
    if force_advance > 0 {
        lines_seen + force_advance
    } else {
        first_unparseable_offset.unwrap_or(lines_seen)
    }
}

/// Failed reconnect attempts, in one outage, before the backoff turns patient. At the
/// quick cap (doubling from 1 s, then every 30 s) that is ~3 minutes: long enough to ride
/// out a blip, a Wi-Fi hand-off or a server reboot at full speed.
const QUICK_RECONNECT_ATTEMPTS: u32 = 10;
/// Backoff ceiling while the outage is young.
const QUICK_RECONNECT_CAP: std::time::Duration = std::time::Duration::from_secs(30);
/// Backoff ceiling once it is not. A long outage is a plane, a laptop off the network, a
/// server switched off — every attempt forks `ssh` and dials for up to 10 s, per remote
/// conversation, for as long as it lasts. The two moments the link is likely back — the
/// Mac's network returning, the user coming back to the app — cut the wait short through
/// [`SessionCommand::ReconnectNow`], and so does a send; this ceiling is only the floor
/// of how fast an outage nobody is looking at gets noticed.
const PATIENT_RECONNECT_CAP: std::time::Duration = std::time::Duration::from_secs(300);

/// A link that is down with no attempt in flight: the next one is due `delay` after
/// `now_ms`, spaced out on purpose once `delay` outgrew the quick cap. Pure.
fn waiting_link(
    ever_attached: bool,
    outage_attempts: u32,
    since_ms: u64,
    now_ms: u64,
    delay: std::time::Duration,
) -> RemoteLinkState {
    let retry_at_ms = now_ms.saturating_add(u64::try_from(delay.as_millis()).unwrap_or(u64::MAX));
    RemoteLinkState::down(ever_attached, outage_attempts, since_ms, Some(retry_at_ms), delay > QUICK_RECONNECT_CAP)
}

/// An outage's "lost" notice naming ssh's own reason for the failure
/// (`ssh_link::unexplained_failure_line`): its hint (`ssh: <reason>.`) and its message. The
/// one wording, whether the outage's first notice names it or a later retry does.
fn ssh_reason_notice(reason: &str) -> (String, String) {
    let said = format!("ssh: {}", reason.trim_end_matches('.'));
    (format!("{said}."), format!("Connection to the server lost — reconnecting… ({said})"))
}

/// An address rotation, mid-outage — tagged as one of the outage's lifecycle notices (see
/// the "lost" one), so it folds into that outage's line instead of adding its own.
fn emit_address_notice(core: &SessionCore, new_host: &str) {
    core.emit_error_notice(
        "remote_link",
        json!({
            "message": format!("Trying another address for this server: {new_host}"),
            "link": "address",
            "address": new_host,
            "at_ms": core.now_ms(),
        }),
    );
}

/// How long a remote transport whose stdout ended may take to exit on its own before it is torn
/// down: the remote command normally exits with its stream (ssh then does too), so this is only
/// reached by a server that closed the stream and kept the session open.
const EXIT_AFTER_STREAM_END: std::time::Duration = std::time::Duration::from_secs(2);

/// How long a remote link must stay attached for its `fd_attach` to reset the backoff (see
/// [`backoff_after_drop`]).
const MIN_STABLE_ATTACH: std::time::Duration = std::time::Duration::from_secs(30);

/// The reconnect delay after a link that HAD attached drops, and the new count of attaches in a
/// row that dropped before they held (`short_attaches` in, updated out). An attach that held
/// [`MIN_STABLE_ATTACH`] proves the link healthy: the next drop retries after 1 s, as any first
/// blip. One that did not proves nothing — a daemon crash-looping right after its `fd_attach`,
/// a hostile server — and resetting the backoff on it redialled such a server about every
/// second forever (an ssh handshake, a settle of the unanswered requests, a cold start of
/// `claude` server-side each time). So consecutive short attaches back off like failed
/// attempts: 1 s for the first, then doubling, to the patient cap once it has lasted
/// [`QUICK_RECONNECT_ATTEMPTS`] times. Pure.
fn backoff_after_drop(attached_for: std::time::Duration, short_attaches: u32) -> (std::time::Duration, u32) {
    if attached_for >= MIN_STABLE_ATTACH {
        return (std::time::Duration::from_secs(1), 0);
    }
    let short = short_attaches.saturating_add(1);
    let mut delay = std::time::Duration::from_secs(1);
    // Past this many, every cap is reached: the loop stays short however long it flaps.
    for n in 1..short.min(QUICK_RECONNECT_ATTEMPTS + 12) {
        delay = next_reconnect_delay(delay, n);
    }
    (delay, short)
}

/// The next backoff of a remote session's reconnect loop, after `outage_attempts`
/// failed attempts in the current outage. Pure — see [`QUICK_RECONNECT_ATTEMPTS`].
fn next_reconnect_delay(delay: std::time::Duration, outage_attempts: u32) -> std::time::Duration {
    let cap = if outage_attempts >= QUICK_RECONNECT_ATTEMPTS {
        PATIENT_RECONNECT_CAP
    } else {
        QUICK_RECONNECT_CAP
    };
    (delay * 2).min(cap)
}

/// A6 — sustained reconnect failure address rotation: how many CONSECUTIVE
/// attempts against the SAME candidate must fail before `run_actor` tries the
/// next recorded address. Small on purpose: a dead preferred address should not
/// be re-tried for long before falling back to a known-good one, but more than
/// one blip stays enough margin that a single transient failure never rotates.
const ADDRESS_ROTATION_THRESHOLD: u32 = 2;

/// A6's pure rotation decision: given how many consecutive attempts against the
/// candidate at `addr_idx` have failed to reach `fd_attach`, and how many
/// candidates exist in total, decide whether — and to which index — `run_actor`
/// should rotate. Pure and unit-testable, deliberately knowing nothing about
/// *why* the last attempt failed: `run_actor` only ever calls this from paths
/// that are ALREADY retry-eligible (a terminal `reconnect_policy_for_reason`
/// breaks the outer loop before reaching either call site — see its doc), so
/// this function has no "reason" to weigh.
///
/// - A single candidate (`addr_count <= 1`, true for every machine paired
///   before A5, whose `addresses` is just `[host]`) never rotates: there is
///   nothing else to try, so the existing generic backoff-forever behavior is
///   preserved byte-for-byte.
/// - Below [`ADDRESS_ROTATION_THRESHOLD`] consecutive failures, stays put — one
///   blip against an otherwise-fine candidate must not go address-hunting.
/// - At or past the threshold, advances to `(addr_idx + 1) % addr_count`:
///   WRAPPING, so a machine whose every candidate is currently dead just keeps
///   cycling through them forever (with the existing generic "reconnecting…"
///   notice) rather than ever giving up — `run_actor` has no "give up" state
///   for a remote session the daemon still owns server-side.
fn next_candidate_after_failure(
    addr_idx: usize,
    consecutive_failures: u32,
    addr_count: usize,
) -> Option<usize> {
    if addr_count <= 1 || consecutive_failures < ADDRESS_ROTATION_THRESHOLD {
        return None;
    }
    Some((addr_idx + 1) % addr_count)
}

/// Apply [`next_candidate_after_failure`]'s decision to a live [`SpawnConfig`]:
/// bump `*addr_idx` and mutate `cfg.remote.host` to the new candidate, returning
/// the new host when a rotation actually happened (so the caller can reset its
/// failure counter and emit the one-time notice) — `None` when the threshold
/// wasn't crossed, there's only one candidate, or (defense-in-depth)
/// `addresses` is empty despite [`transport::RemoteTarget::addresses`]'s
/// documented invariant that it never is.
fn rotate_remote_address(
    cfg: &mut SpawnConfig,
    addr_idx: &mut usize,
    consecutive_failures: u32,
) -> Option<String> {
    let remote = cfg.remote.as_mut()?;
    let next_idx = next_candidate_after_failure(*addr_idx, consecutive_failures, remote.addresses.len())?;
    let new_host = remote.addresses.get(next_idx)?.clone();
    *addr_idx = next_idx;
    if new_host == remote.host {
        // Defensive: `remote_target_addresses` dedupes, so two distinct indices
        // naming the same value shouldn't happen — but if it ever did, this is
        // not a rotation worth narrating (nothing actually changes to dial).
        return None;
    }
    remote.host = new_host.clone();
    Some(new_host)
}

/// A6's pure persist decision: given `last_known_host` — the most recently
/// known-true host for THIS session (whatever `run_actor` most recently told
/// the DB, or the host it was SPAWNED with if it hasn't told the DB anything
/// yet) — and the host a just-confirmed `fd_attach` landed on, decide whether
/// that attach should be persisted as the machine's new preferred address.
/// `None` means "already known to be on this host", so the caller must not
/// re-emit the persist signal.
///
/// Comparing only against the frozen SPAWN-TIME host (what an earlier version
/// of this logic did) misses a LATER rotation that lands back on an address
/// already superseded by an EARLIER rotation within the same session: spawn
/// on X, rotate to Y (persist Y), later rotate back to X — the spawn-time
/// host is still X, so `attached_host != original_host` sees "no change" and
/// skips persisting X even though the DB still (wrongly) says Y. Passing the
/// last-PERSISTED host as the baseline instead (falling back to the spawn
/// host only until the first persist) catches this: on that second rotation
/// the baseline is Y, `X != Y`, so X gets persisted as it must.
fn host_to_persist(last_known_host: &str, attached_host: &str) -> Option<String> {
    (last_known_host != attached_host).then(|| attached_host.to_string())
}

/// A `can_use_tool` request — or an MCP `elicitation` riding the same channel — we
/// have surfaced and are waiting to answer.
struct PendingPermission {
    tool_use_id: String,
    input: Value,
    /// An MCP elicitation, not a tool permission: the answer has a different wire shape
    /// ([`control::elicitation_response`]).
    elicitation: bool,
    /// The user answered it while a REMOTE link was down: the answer waits in
    /// [`SessionCore::queued`] and goes out once the link is back. The card is gone and the
    /// prompt no longer counts as awaiting the user (see [`SessionCore::awaiting`]), but the
    /// entry stays until then — the daemon re-sends a prompt it still holds, and this is
    /// what keeps that re-send from raising the card a second time.
    answer_queued: bool,
}

/// A remote reattach replay being applied: from the daemon's `fd_attach` to the marker the
/// transport puts behind the replay's last line ([`CliMessage::FdReplayEnd`]). See
/// [`SessionCore::begin_attach_replay`].
struct AttachReplay {
    /// The daemon's turn state and outstanding prompts as of its `fd_attach`. Applied once
    /// the replay is in — NEVER before it: the replay carries every earlier turn's `result`,
    /// and applied first, the daemon's `busy: true` was then undone by an old result.
    daemon_busy: Option<bool>,
    daemon_pending: Option<Vec<String>>,
    /// The client messages the daemon handed `claude` (`fd_attach.delivered`, cap
    /// `delivered-uuids`), which tells a message lost in a dead link whatever `busy` says.
    daemon_delivered: Option<Vec<String>>,
    /// The background tasks the daemon runs now (`fd_attach.background`, cap `attach-tasks`):
    /// what a replay whose ring evicted a task's every line still makes known.
    daemon_background: Option<Vec<DaemonTaskEntry>>,
    /// The replay is known to be missing lines (a gap — see [`AttachContinuity::Gap`]):
    /// the turn may have ended in what was lost, so the daemon's word on the turn wins.
    stream_incomplete: bool,
    /// `busy` as the front last saw it, held on every state emitted during the replay so
    /// replayed turns never flicker the composer or the Flight Deck card (see
    /// [`SessionCore::emit`]). Raised by a send made meanwhile.
    shown_busy: bool,
    /// The replay is the daemon's whole history, not what this actor missed: the actor's
    /// first attach ([`AttachContinuity::First`]) asks for everything the ring holds. Its
    /// lines may be older than what the front already knows from elsewhere — the Remote
    /// Control bridge's state, set by a control response the ring never holds — so the
    /// health lines of that bridge are not applied from it (see [`SessionCore::emit`]).
    history: bool,
    /// From here on the replay is NEWS to the front even though it is the daemon's whole
    /// history: an earlier actor of this conversation (in this app run) already showed the
    /// lines before this point, and the front holds what it learned from them — a Remote
    /// Control bridge it kept up across that actor's end, say. A bridge health line past that
    /// point happened while no actor watched: it is applied (see [`SessionCore::note_prior_view`]).
    news: bool,
}

/// What a whole-history replay cut short by a dead link hands to the attach that delivers
/// its rest (see [`SessionCore::history_carry`]).
#[derive(Debug, Clone, Copy)]
struct HistoryCarry {
    /// The cut replay had already passed the point an earlier actor's view ended.
    news: bool,
    /// `busy` as the front saw it when that history began.
    shown_busy: bool,
}

/// What an `fd_attach` says about the stream this actor holds, compared to what it asked
/// the daemon for. Pure — see [`attach_continuity`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttachContinuity {
    /// The actor's first attach (it holds no epoch yet): there is nothing to compare to. A
    /// fresh actor asks for everything the daemon still holds, so this is never a "gap".
    First,
    /// Same process, and the replay starts exactly where we left off.
    Resumed,
    /// Same process, but the daemon no longer holds the `lost` lines between our cursor and
    /// the start of its replay (its ring evicted them during a long outage).
    Gap { lost: u64 },
    /// Another process: the server-side `claude` was restarted while we were detached.
    Restarted,
}

/// Why requests of ours can no longer be answered (see `SessionCore::settle_unanswered_requests`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UnansweredBecause {
    /// The link died before their answers came back; the process lives on.
    LinkDropped,
    /// The server-side process they went to was replaced by a new one.
    ProcessRestarted,
}

/// Compare an `fd_attach` to the epoch this actor held and the position it had RECEIVED —
/// not the cursor it asked to resume from, which may sit behind it (rolled back to a line
/// this build could not parse): a replay starting past that cursor but not past what was
/// received lost nothing shown. Pure and unit-testable; [`run_actor`] wires the outcome.
fn attach_continuity(held_epoch: Option<&str>, received: u64, a: &FdAttachMsg) -> AttachContinuity {
    match held_epoch {
        None => AttachContinuity::First,
        Some(held) if held != a.epoch => AttachContinuity::Restarted,
        Some(_) if a.replay_from > received => AttachContinuity::Gap { lost: a.replay_from - received },
        Some(_) => AttachContinuity::Resumed,
    }
}

// What a REMOTE session sends on to the webview. Every event becomes a script the webview
// parses — and an item, something the conversation keeps — while the transport's byte budget
// only bounds what waits between the reader and this actor: the emit itself is fire-and-forget.
// A server sending lines of up to 64 MiB back to back grew the app's queued scripts and the
// webview's memory as fast as ssh delivered. Each event is therefore bounded in size, and the
// stream as a whole in pace. KNOWN LIMIT: the pace is open-loop (nothing tells this actor how far
// the webview is behind) and the front keeps every item of a conversation, so a server that
// streams at the pace still grows the webview's memory, only slower. Bounding that needs the
// front's part: an acknowledgement of what it applied, or a cap on what a conversation keeps.

/// Largest JSON size one event of a remote session takes to the webview: past it, its longest
/// strings are cut to fit (see [`clip_strings_to_fit`]), then its widest lists lose their last
/// entries (see [`prune_to_fit`]). Far above any real one — the CLI caps
/// a tool's output well below it, and an image (the largest real block, at most 5 MB before
/// base64) fits whole.
const MAX_REMOTE_EVENT_BYTES: usize = 8 * 1024 * 1024;
/// No string is cut shorter than this: a tag, an id or a name is never touched.
const MIN_CLIPPED_STRING: usize = 1024;
/// Bytes of events a remote session sends to the webview at once (see [`EmitPacer`]): more
/// than a whole replay of flightdeckd's ring (64 MiB of lines).
const EMIT_BURST_BYTES: u64 = 128 * 1024 * 1024;
/// …and its pace past that burst. A real session sends a few KiB a second.
const EMIT_RATE_BYTES_PER_SEC: u64 = 8 * 1024 * 1024;

/// The size of `value` as JSON, without building it.
fn json_size<T: serde::Serialize + ?Sized>(value: &T) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    let _ = serde_json::to_writer(&mut count, value);
    count.0
}

/// Cut the longest strings of `value` (object keys aside) until its JSON fits `cap` bytes: all
/// of them to one length, so the longest go first and short ones are never touched (none is
/// cut below [`MIN_CLIPPED_STRING`]). Each cut string ends with [`assembler::TRUNCATED_MARK`].
/// Returns the bytes cut — 0 when it already fit.
fn clip_strings_to_fit(value: &mut Value, cap: usize) -> usize {
    fn lengths(value: &Value, out: &mut Vec<usize>) {
        match value {
            Value::String(s) => out.push(s.len()),
            Value::Array(items) => items.iter().for_each(|v| lengths(v, out)),
            Value::Object(map) => map.values().for_each(|v| lengths(v, out)),
            _ => {}
        }
    }
    fn clip_over(value: &mut Value, keep: usize) {
        match value {
            Value::String(s) if s.len() > keep => {
                let mut cut = keep.saturating_sub(assembler::TRUNCATED_MARK.len());
                while !s.is_char_boundary(cut) {
                    cut -= 1;
                }
                s.truncate(cut);
                s.push_str(assembler::TRUNCATED_MARK);
            }
            Value::Array(items) => items.iter_mut().for_each(|v| clip_over(v, keep)),
            Value::Object(map) => map.values_mut().for_each(|v| clip_over(v, keep)),
            _ => {}
        }
    }
    let before = json_size(value);
    let mut size = before;
    // Escapes make a string's JSON longer than its text: a round may leave it a little over.
    for _ in 0..4 {
        if size <= cap {
            break;
        }
        let mut lens = Vec::new();
        lengths(value, &mut lens);
        let excess = size - cap;
        let cut_at = |keep: usize| lens.iter().filter(|&&l| l > keep).map(|&l| l - keep).sum::<usize>();
        // The longest length to keep that still cuts the excess.
        let (mut lo, mut hi) = (MIN_CLIPPED_STRING, lens.iter().copied().max().unwrap_or(0));
        if hi <= lo {
            break; // nothing left long enough to cut
        }
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            if cut_at(mid) >= excess {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        clip_over(value, lo);
        size = json_size(value);
    }
    before.saturating_sub(size)
}

/// Most rounds [`prune_to_fit`] takes: each drains the widest lists, so a few do.
const PRUNE_ROUNDS: usize = 16;

/// Leave out the last entries of the widest lists and maps of `value` until its JSON fits `cap`
/// bytes — for a value [`clip_strings_to_fit`] cannot bring under it: thousands of short strings
/// or numbers, nothing long to cut. The widest go first, innermost and last first, so a record's
/// few fields are touched only once every longer list is spent (it then rarely keeps its shape:
/// see [`fitted`]). Returns whether it fits.
fn prune_to_fit(value: &mut Value, cap: usize) -> bool {
    fn widest(value: &Value) -> usize {
        match value {
            Value::Array(items) => items.iter().map(widest).fold(items.len(), usize::max),
            Value::Object(map) => map.values().map(widest).fold(map.len(), usize::max),
            _ => 0,
        }
    }
    // Free `excess` bytes from the containers `width` wide, innermost and last first, each from
    // its end. Returns what is still to free.
    fn shrink(value: &mut Value, width: usize, mut excess: usize) -> usize {
        match value {
            Value::Array(items) => {
                for item in items.iter_mut().rev() {
                    if excess == 0 {
                        return 0;
                    }
                    excess = shrink(item, width, excess);
                }
                if items.len() == width {
                    while excess > 0 {
                        let Some(last) = items.pop() else { break };
                        excess = excess.saturating_sub(json_size(&last) + 1);
                    }
                }
            }
            Value::Object(map) => {
                for item in map.values_mut().rev() {
                    if excess == 0 {
                        return 0;
                    }
                    excess = shrink(item, width, excess);
                }
                if map.len() == width {
                    while excess > 0 {
                        let Some(key) = map.keys().next_back().cloned() else { break };
                        let freed = map.remove(&key).map_or(0, |v| json_size(&v));
                        excess = excess.saturating_sub(key.len() + 4 + freed);
                    }
                }
            }
            _ => {}
        }
        excess
    }
    for _ in 0..PRUNE_ROUNDS {
        let size = json_size(value);
        if size <= cap {
            return true;
        }
        match widest(value) {
            0 => return false,
            width => {
                shrink(value, width, size - cap);
            }
        }
    }
    json_size(value) <= cap
}

/// How an event's payload fits a byte cap (see [`fitted`]).
enum Fit<T> {
    /// It fits as it is.
    Whole,
    /// It fits once cut — its longest texts cut short, then, when that was not enough, the last
    /// entries of its widest lists left out — with the bytes cut.
    Cut(T, usize),
    /// It cannot be made to fit and keep its shape, with its size.
    TooLarge(usize),
}

/// `item` brought within `cap` bytes of JSON (see [`Fit`]). Round-trips through a `Value`, so it
/// covers every field of every shape, nested raw JSON included.
fn fitted<T: serde::Serialize + serde::de::DeserializeOwned>(item: &T, cap: usize) -> Fit<T> {
    let size = json_size(item);
    if size <= cap {
        return Fit::Whole;
    }
    let Ok(mut value) = serde_json::to_value(item) else {
        return Fit::TooLarge(size);
    };
    clip_strings_to_fit(&mut value, cap);
    if !prune_to_fit(&mut value, cap) {
        return Fit::TooLarge(size);
    }
    let cut = size.saturating_sub(json_size(&value));
    match serde_json::from_value(value) {
        Ok(item) => Fit::Cut(item, cut),
        // Pruning reached a record's own fields: it lost one it cannot do without.
        Err(e) => {
            eprintln!("[session] an event cut to fit no longer has its shape ({e})");
            Fit::TooLarge(size)
        }
    }
}

/// `item` fitted to `cap` (see [`fitted`]), the bytes cut added to `cut`: `Err(size)` when it
/// cannot be.
fn fit_into<T: serde::Serialize + serde::de::DeserializeOwned>(item: T, cap: usize, cut: &mut usize) -> Result<T, usize> {
    match fitted(&item, cap) {
        Fit::Whole => Ok(item),
        Fit::Cut(item, bytes) => {
            *cut += bytes;
            Ok(item)
        }
        Fit::TooLarge(size) => Err(size),
    }
}

/// `bytes` for a notice: in MiB from 1 MiB, in KiB below.
fn fmt_size(bytes: usize) -> String {
    if bytes >= 1024 * 1024 {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{} KiB", bytes.div_ceil(1024))
    }
}

/// What a REMOTE session lets through to the webview (see [`MAX_REMOTE_EVENT_BYTES`]).
struct EmitGuard {
    /// The server, named by the notice a cut raises.
    server: String,
    /// Largest JSON size of one event: [`MAX_REMOTE_EVENT_BYTES`] (a test lowers it).
    cap: usize,
    /// JSON bytes of the events sent so far — what [`EmitPacer`] paces.
    emitted: std::sync::atomic::AtomicU64,
    /// A cut was said: once per session — each cut text carries its own mark after that.
    cut_said: std::sync::atomic::AtomicBool,
}

impl EmitGuard {
    fn new(server: &str) -> Self {
        Self {
            server: server.to_string(),
            cap: MAX_REMOTE_EVENT_BYTES,
            emitted: Default::default(),
            cut_said: Default::default(),
        }
    }

    fn emitted(&self) -> u64 {
        self.emitted.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn count(&self, bytes: usize) {
        self.emitted.fetch_add(bytes as u64, std::sync::atomic::Ordering::Relaxed);
    }
}

/// The pace at which a remote session's events go to the webview: a token bucket of
/// [`EMIT_BURST_BYTES`] refilled at [`EMIT_RATE_BYTES_PER_SEC`]. `run_actor` stops reading
/// the stream while it is spent, so the transport's byte budget backpressures the ssh pipe —
/// a flooding server waits on its own writes instead of queueing scripts in the app.
struct EmitPacer {
    /// Bytes that may still go at once; negative once overdrawn.
    tokens: i128,
    /// `EmitGuard::emitted` as last charged.
    charged: u64,
    at: tokio::time::Instant,
}

impl EmitPacer {
    fn new(now: tokio::time::Instant) -> Self {
        Self { tokens: i128::from(EMIT_BURST_BYTES), charged: 0, at: now }
    }

    /// Charge what was sent since the last call (`emitted`, a running total) and refill for the
    /// time since: how long to wait before reading on — `None` to read now.
    fn delay(&mut self, emitted: u64, now: tokio::time::Instant) -> Option<std::time::Duration> {
        let rate = u128::from(EMIT_RATE_BYTES_PER_SEC);
        if now > self.at {
            let refill = (now - self.at).as_nanos() * rate / 1_000_000_000;
            // Less than a byte's worth of time: left to add up rather than dropped.
            if refill > 0 {
                self.tokens = (self.tokens + refill as i128).min(i128::from(EMIT_BURST_BYTES));
                self.at = now;
            }
        }
        self.tokens -= i128::from(emitted.saturating_sub(self.charged));
        self.charged = emitted.max(self.charged);
        (self.tokens < 0).then(|| {
            let nanos = (self.tokens.unsigned_abs() * 1_000_000_000).div_ceil(rate);
            std::time::Duration::from_nanos(u64::try_from(nanos).unwrap_or(u64::MAX))
        })
    }
}

/// Protocol logic for one session, decoupled from process I/O via `outbound`.
struct SessionCore {
    id: String,
    emitter: Arc<dyn SessionEmitter>,
    assembler: Assembler,
    /// The sends whose echo was still awaited when the CURRENT link came up — i.e. written
    /// on a link that has since died (snapshot taken in [`Self::set_outbound`]). Read by the
    /// end-of-replay resync ([`Self::resync_turn_state`]): only those can have died in the
    /// link. A message written on THIS link is ordered after the daemon's `fd_attach` on the
    /// pipe, so the attach's `busy: false` predates it and says nothing about it being lost
    /// (found on the first real remote conversation, 19/09: the very first message of a
    /// fresh conversation always flashed "The server has no turn running…").
    sends_before_link: std::collections::HashSet<String>,
    /// The messages written to a server-side process that was then REPLACED while the link
    /// was down ([`Self::on_server_restart`]), still unechoed: what the daemon reports from
    /// then on — its `busy`, `pending`, `delivered` — is the new process's, and says nothing of
    /// what the old one did with them (it may have taken them in: they are then in the
    /// transcript the new one resumed). Kept until a replay's end settles them
    /// ([`Self::resync_turn_state`]): a link dying again before that — during the replay of
    /// the very attach that found the process replaced — must not hand them to the next
    /// attach (same new process, `Resumed`) as if they had been sent to that process.
    sent_to_replaced_process: std::collections::HashSet<String>,
    /// The reattach replay being applied, if any (always `None` for a local session).
    replay: Option<AttachReplay>,
    /// Set while [`Self::on_replayed_message`] handles a line OF the replay, so the items it
    /// produces go out flagged as history (see [`Self::emit`]).
    emitting_replay: bool,
    /// The model the user last picked (the alias sent in `set_model`), so a reconnect that
    /// lands on a cold-started server process starts it on THAT model, not on the one the
    /// conversation was spawned with (see [`Self::refresh_spawn_controls`]).
    picked_model: Option<String>,
    /// Same for the effort level (`set_effort_level`).
    picked_effort: Option<String>,
    /// Inbound permission prompts keyed by their `request_id`.
    pending: HashMap<String, PendingPermission>,
    /// Our OUTBOUND control requests awaiting their ack, keyed by `request_id`, so
    /// the response can be routed (read-back applied, surface an error). Distinct
    /// from `pending` (inbound permission prompts).
    pending_control: HashMap<String, PendingControl>,
    /// The `request_id` of our outbound `initialize` request, kept so we can pick
    /// its `control_response` out of the stream and harvest the slash commands.
    /// Cleared once consumed (the handshake happens once per session).
    init_request_id: Option<String>,
    /// Whether to restore the ultracode flag after init (the `--effort` spawn flag
    /// sets the effort level; ultracode is a flag of its own, with no spawn flag).
    restore_ultracode: bool,
    /// Ultracode was just asked for (a pick, or the restore after `initialize`) and the
    /// next applied read-back must say whether the CLI will actually run it. It accepts
    /// the flag even when it can't (workflows off, or a model without xhigh) and only
    /// the read-back tells — so without this check the switch fell back with no reason.
    ultracode_verdict_pending: bool,
    /// Whether the session's settings ASK for ultracode (`ultracodeRequested`, else the
    /// effective `ultracode` on a CLI that doesn't report it), kept so an effort change
    /// re-asserts it in the same request — sent alone, an effort move switches it off
    /// (see [`control::set_effort_level_request`]).
    ultracode_requested: bool,
    /// The conversation's own overrides, to re-apply after `initialize` (see
    /// [`InitialControls::session_overrides`]). `None` when it has none.
    restore_session_overrides: Option<SessionOverrides>,
    /// See [`InitialControls::prompt_suggestions`].
    prompt_suggestions: bool,
    /// The permission mode the composer asks THIS session to run in: the spawn mode
    /// (already gated by `control::permission_mode_for_spawn`), then each pick, then each
    /// mode the CLI reports once that ask holds (see
    /// [`Self::note_reported_permission_mode`]) — so the agent entering or leaving plan
    /// mode is followed, never fought. What a REMOTE session re-asserts on a process it
    /// re-joined, and what a reconnect's cold start spawns with.
    requested_permission: Option<String>,
    /// Whether the process has been seen in — or moved to — `requested_permission` since
    /// it was (re)joined. Until then a mode the stream reports is the HISTORY of a process
    /// we re-joined (the daemon replays its past lines), not a change to follow.
    permission_asserted: bool,
    /// A REMOTE actor's first `initialize` ack keeps the mode the process it re-joined runs
    /// in, rather than moving it back to `requested_permission` — the mode last persisted,
    /// which may be stale: the process may have moved on while no actor of this Mac watched it
    /// (a plan approved from the phone, the agent entering plan mode on its own). Not when
    /// that mode is a pick still to deliver ([`InitialControls::permission_pick_pending`]),
    /// nor when bypass is on either side — bypass stays the composer's call. Consumed by that
    /// ack (see [`Self::adopt_live_mode`]).
    adopt_live_permission: bool,
    /// This actor's first attach re-joined a process that had already run: its daemon had
    /// numbered lines of it (`fd_attach.seq > 0`). Not one the daemon cold-started for this
    /// attach — that one runs this actor's own argv, and the daemon answers the attach as it
    /// spawns it, before it wrote anything — so only this one can have moved to another mode
    /// while no actor of this Mac watched it. `false` until that attach says so.
    rejoined_process: bool,
    /// This session's `claude` runs on a paired server behind `flightdeckd`. An attach may
    /// then re-join a process this Mac did not start with its argv (one a phone started,
    /// or a reconnect's respawn), so the composer's mode is checked against the one the
    /// CLI reports and re-asserted when they differ (see
    /// [`Self::reconcile_permission_mode`]). Locally the spawn flag already is that mode.
    remote: bool,
    /// Tools Flight Deck's settings allow for this conversation: a prompt that only a
    /// settings-file `ask` rule raised for one of them is answered for the user — Flight
    /// Deck's choice overrides Claude Code's own files wherever the CLI lets it.
    auto_allow: std::collections::HashSet<String>,
    /// In-flight `mcp_status` queries, keyed by their outbound `request_id`. The
    /// matching `control_response` fulfills (and removes) the reply channel.
    pending_mcp: HashMap<String, oneshot::Sender<Result<Vec<McpServerLive>, String>>>,
    /// In-flight `mcp_authenticate` requests, keyed by `request_id` — the reply
    /// (authUrl / requiresUserAction) is delivered back over the oneshot.
    pending_mcp_auth: HashMap<String, oneshot::Sender<McpAuthResult>>,
    /// In-flight [`SessionCommand::ControlQuery`] requests, keyed by `request_id`. The
    /// matching `control_response` is handed back whole, for the caller to parse.
    pending_query: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    /// The `get_context_usage` query in flight (see [`Self::refresh_context_usage`]): its
    /// `request_id`, and how many main-thread calls had measured the context when it went out.
    context_query: Option<(String, u64)>,
    /// `get_context_usage` rejections in a row. Past [`MAX_CONTEXT_QUERY_FAILURES`] this process
    /// is not asked again (a CLI without it answers every time the same) and the ring keeps the
    /// model's window from `result.modelUsage`.
    context_query_failures: u8,
    /// The message each in-flight `cancel_async_message` query targets, by `request_id`. A
    /// confirmed cancel takes that message's uuid out of the sends awaiting their echo: the
    /// CLI echoes a queued message only when it takes it in, so a cancelled one would
    /// otherwise wait forever — and the next idle reattach would report it "may not have been
    /// delivered", inviting the user to send again a message they removed on purpose.
    pending_cancels: HashMap<String, String>,
    /// In-flight `remote_control` requests, keyed by `request_id`. The stored `bool`
    /// is the direction we asked for (enable/disable), so the ack is parsed as a
    /// `session_url` grant or a plain disconnect; the reply carries the result state.
    pending_remote_control: HashMap<String, (bool, oneshot::Sender<RemoteControlState>)>,
    next_req: u64,
    /// Outbound JSON lines (→ the process stdin in production, → a test channel
    /// in unit tests).
    outbound: mpsc::UnboundedSender<Value>,
    /// The app-control hub, when this session hosts the in-process "flightdeck"
    /// SDK MCP server (advertised on `initialize`, served on `mcp_message`).
    /// `None` = the server is not exposed to this session (Settings toggle off,
    /// or a unit test).
    appmcp: Option<Arc<crate::appmcp::ControlHub>>,
    /// `Some(server)` while a REMOTE link is down: from the moment `run_actor` sees it lost
    /// to the next `fd_attach` (see [`Self::begin_outage`]). The `claude` on `server` lives
    /// on; only the pipe is gone, so the user's controls are held for it ([`Self::queued`])
    /// instead of being written into a dead pipe and reported "session closed". Always
    /// `None` for a local session.
    outage: Option<String>,
    /// The controls the user issued while the link was down, in order, sent right after the
    /// next `fd_attach` ([`Self::end_outage`]). Each was announced as such when it was held.
    queued: Vec<SessionCommand>,
    /// Stops and interrupts held to the end of the reattach replay: only then is it known
    /// whether the task or the turn they target is still running (it may have ended during
    /// the outage — stopping it then would only earn a "no such task" refusal). A message
    /// the user sent AFTER a held interrupt waits behind it: sent first, it would start the
    /// turn the interrupt then stops.
    after_replay: Vec<SessionCommand>,
    /// The turn a held interrupt targets: how many turns had ended when the user gave it
    /// ([`Assembler::turns_ended`]). One ending since — its `result` in the replay — means the
    /// target is gone, whatever runs at the replay's end (a turn the phone started meanwhile,
    /// one the CLI started on its own): the interrupt is then moot ([`Self::run_after_replay`]).
    /// `None` when the count could not tell (see [`Self::interrupt_target_now`]): the interrupt
    /// then goes out if a turn runs at the replay's end.
    interrupt_target: Option<u64>,
    /// The server-side process was restarted, and what the old one never answered waits for
    /// the outage's end to be settled ([`Self::end_outage`]): settled earlier, inside the
    /// outage, each re-sent setting would be held again as if the link were still down.
    restart_unsettled: bool,
    /// A whole-history replay (an actor's first attach) the link cut short: the next attach
    /// delivers the rest of it, and the front reads that rest as the SAME replay — it never
    /// sees `replaying` end in between (an end there settled the conversation on a partial
    /// history: old results turned it blue, old bridge failures repainted the chip).
    history_carry: Option<HistoryCarry>,
    /// Permission answers flushed by [`Self::end_outage`] on the CURRENT link. The daemon
    /// re-sends every prompt it still holds after its replay — before it has read our
    /// answer — and that re-send must not raise the answered card again. Reset with the link.
    answered_at_attach: std::collections::HashSet<String>,
    /// The text of each in-flight title / summary request, by `request_id`: a reply lost
    /// with a dropped link can then be asked for again ([`Self::settle_unanswered_requests`]).
    pending_text: HashMap<String, String>,
    /// The task each in-flight `stop_task` targets, by `request_id`: a stop whose answer was
    /// lost with the link is sent again if, once the replay is in, its task still runs.
    pending_stops: HashMap<String, String>,
    /// The running daemon's capabilities (`fd_attach.caps`, flightdeckd >= 0.4.0); empty for
    /// an older daemon and a local session. See [`Self::daemon_lists_every_request`].
    daemon_caps: Vec<String>,
    /// The running daemon's version (`fd_attach.version`), for diagnostics.
    daemon_version: Option<String>,
    /// The server the last outage was on, kept after it ends: what a note about a control
    /// held through it names (see [`Self::run_after_replay`]).
    link_server: Option<String>,
    /// What the session showed of each setting before the user changed it while the link was
    /// down — the server's last word on it. A held setting shows its new value at once (its
    /// command is on its way); should the session END with it still held, that value was
    /// never the server's, and this is put back (see [`Self::report_unsent`]).
    held_base: HeldSettingsBase,
    /// What a REMOTE session lets through to the webview (see [`EmitGuard`]); `None` locally.
    emit_guard: Option<EmitGuard>,
}

/// See [`SessionCore::held_base`]. Each field is `Some` once a setting of its kind was held,
/// carrying the value shown before the first such hold.
#[derive(Debug, Default)]
struct HeldSettingsBase {
    permission_mode: Option<Option<String>>,
    model: Option<Option<String>>,
    effort: Option<Option<String>>,
    ultracode: Option<bool>,
}

impl SessionCore {
    fn new(
        id: String,
        initial: InitialControls,
        emitter: Arc<dyn SessionEmitter>,
        outbound: mpsc::UnboundedSender<Value>,
        appmcp: Option<Arc<crate::appmcp::ControlHub>>,
    ) -> Self {
        let mut assembler = Assembler::new();
        // Seed the live state with the spawn controls so the UI shows the right
        // values from t=0 — before system/init (model + permission) and the first
        // get_settings read-back (effort + ultracode) land.
        assembler.seed_controls(
            initial.model.clone(),
            initial.effort.clone(),
            initial.permission_mode.clone(),
            initial.ultracode,
        );
        assembler.seed_code_mode(initial.code_mode);
        Self {
            id,
            emitter,
            assembler,
            pending: HashMap::new(),
            pending_control: HashMap::new(),
            init_request_id: None,
            restore_ultracode: initial.ultracode,
            ultracode_verdict_pending: false,
            ultracode_requested: initial.ultracode,
            auto_allow: initial
                .session_overrides
                .as_ref()
                .map(|o| o.allow.iter().cloned().collect())
                .unwrap_or_default(),
            restore_session_overrides: initial.session_overrides.filter(|o| !o.is_empty()),
            prompt_suggestions: initial.prompt_suggestions,
            requested_permission: initial.permission_mode.clone(),
            adopt_live_permission: !initial.permission_pick_pending,
            rejoined_process: false,
            permission_asserted: false,
            remote: false,
            pending_mcp: HashMap::new(),
            pending_mcp_auth: HashMap::new(),
            pending_query: HashMap::new(),
            context_query: None,
            context_query_failures: 0,
            pending_cancels: HashMap::new(),
            pending_remote_control: HashMap::new(),
            next_req: 0,
            outbound,
            appmcp,
            sends_before_link: Default::default(),
            sent_to_replaced_process: Default::default(),
            replay: None,
            emitting_replay: false,
            picked_model: None,
            picked_effort: None,
            outage: None,
            queued: Vec::new(),
            after_replay: Vec::new(),
            interrupt_target: None,
            restart_unsettled: false,
            history_carry: None,
            answered_at_attach: Default::default(),
            pending_text: HashMap::new(),
            pending_stops: HashMap::new(),
            daemon_caps: Vec::new(),
            daemon_version: None,
            link_server: None,
            held_base: HeldSettingsBase::default(),
            emit_guard: None,
        }
    }

    /// Swap the outbound line sender for a NEW transport's writer — the remote
    /// reconnect path. The core's state (assembler, pendings) carries over; only
    /// the pipe changes.
    fn set_outbound(&mut self, tx: mpsc::UnboundedSender<Value>) {
        self.outbound = tx;
        // Every send still unechoed was written on a link that is now gone.
        self.sends_before_link = self.assembler.unechoed_sends().clone();
        // Same for a permission switch: its ack (a control line, never replayed) is lost
        // with the link. Forgotten here, so the reattach can re-assert the mode instead of
        // waiting on it forever (see `settle_unanswered_requests`).
        self.pending_control
            .retain(|_, k| !matches!(k, PendingControl::SetPermissionMode(_) | PendingControl::ReassertPermissionMode(_)));
        // A `set_model` written on the dead link may never have reached the process, so
        // its ack may never come — and a pending switch holds back every read-back.
        self.assembler.forget_model_switches();
        // An answer flushed on the dead link may not have arrived: a prompt the daemon
        // re-sends on the next one is a real prompt again.
        self.answered_at_attach.clear();
        // A context query written on the dead link is answered nowhere: ask again on this one.
        if self.context_query.take().is_some() {
            self.assembler.request_context_refresh();
        }
    }

    /// The spawn flags a reconnect passes to the daemon, brought up to the controls the user
    /// has picked SINCE the spawn. The daemon reads them only when it must cold-start
    /// `claude` (the process died while we were detached — re-joining a live one ignores
    /// them), and starting it on the spawn-time model and mode would silently undo every
    /// switch made since. Ultracode and the conversation's own overrides have no flag: the
    /// re-run `initialize` restores those (see [`Self::on_server_restart`]). The mode is the
    /// one the composer ASKS for ([`Self::permission_mode_for_respawn`]), never the one the
    /// conversation shows: that can be a re-joined process's own (the phone's).
    fn refresh_spawn_controls(&self, cfg: &mut SpawnConfig) {
        if let Some(model) = &self.picked_model {
            cfg.model = Some(model.clone());
        }
        if let Some(effort) = self.picked_effort.as_ref().filter(|e| control::is_valid_effort_level(e)) {
            cfg.effort = Some(effort.clone());
        }
        if let Some(mode) = self.permission_mode_for_respawn(cfg.allow_bypass_permissions) {
            cfg.permission_mode = Some(mode);
        }
    }

    /// Reflect the live remote SSH link's lifecycle (see
    /// [`super::model::RemoteLinkState`]'s own doc) and emit the resulting state.
    /// `run_actor`'s single entry point for every `link` mutation — never writes
    /// `self.assembler`'s state directly.
    fn set_link(&mut self, link: Option<RemoteLinkState>) {
        let ev = self.assembler.set_link(link);
        self.emit(ev);
    }

    /// This actor's very first spawn for a remote conversation — not attached yet.
    fn set_link_connecting(&mut self) {
        let now = self.now_ms();
        self.set_link(Some(RemoteLinkState::connecting(now)));
    }

    /// This Mac's clock (epoch ms) — the assembler's, so a test clock covers it too.
    fn now_ms(&self) -> u64 {
        self.assembler.now_ms()
    }

    /// `fd_attach` landed — the link is up, nothing left to explain.
    fn clear_link(&mut self) {
        self.set_link(None);
    }

    /// A remote link just closed TERMINALLY (see `ssh_link::classify_transport_close`)
    /// — if a turn was in flight, the message that started it never reached the
    /// daemon and never will (the reconnect loop is about to stop for good, unlike an
    /// ordinary drop). Surface it via the EXISTING `send_failed` notice/wording
    /// (`session.rs`'s own `resync_turn_state` says the same for the non-terminal
    /// case) rather than leaving the composer optimistically "busy"
    /// forever — the real incident this fixes: "Reasoning… Meditating…" spinning with
    /// no explanation once the key was refused.
    fn flag_undelivered_if_busy(&mut self) {
        if self.assembler.state().busy {
            self.emit_error_notice(
                "send_failed",
                json!({
                    "message": "Your message couldn't be delivered to Claude Code: the session closed. Send it again to restart it.",
                }),
            );
            let ev = self.assembler.set_busy(false);
            self.emit(ev);
        }
    }

    /// A remote link closed for good after this actor had attached (a key refused, a changed
    /// host key on a reconnect): a message written on the link that died, whose echo never came
    /// back, may or may not have reached `claude` — and no later attach will tell. Said once,
    /// hedged: never "couldn't be delivered … send it again" (a second copy would redo its
    /// work if the first did land), never silence. A no-op when every send was echoed.
    fn flag_unconfirmed_sends(&mut self, server: &str) {
        let unechoed = self.assembler.unechoed_sends();
        let unknown: Vec<String> = self.sends_before_link.iter().filter(|uuid| unechoed.contains(*uuid)).cloned().collect();
        if unknown.is_empty() {
            return;
        }
        self.emit_error_notice(
            "remote_link",
            json!({ "message": format!(
                "Your last message may not have reached Claude Code on {server} before the link dropped — \
                 once you can connect again, check whether it was taken into account before sending it again."
            ) }),
        );
        self.assembler.forget_sends(&unknown);
        self.sends_before_link.clear();
    }

    /// The claude session id the assembler learned from `system/init`, if any.
    fn session_id(&self) -> Option<String> {
        self.assembler.state().session_id.clone()
    }

    /// `fd_attach` landed (a remote session): what follows it is a REPLAY — the history the
    /// daemon re-delivers before the live tail — until the transport's in-band marker
    /// ([`Self::end_attach_replay`]), or at once for an empty replay (`run_actor` ends it).
    ///
    /// While it runs, every state event holds `busy` at what the front last saw and says
    /// `replaying` (see [`Self::emit`]), and every item the replayed lines produce goes out
    /// flagged as history ([`Self::on_replayed_message`]). The daemon's turn state and
    /// outstanding prompts wait for its end ([`AttachReplay::daemon_busy`]'s doc says why).
    /// Emitted at once, even when the replay turns out empty: the front keys its "this
    /// changes nothing worth a notification" rule on the edge OUT of `replaying`, which is
    /// also where any turn-state correction from the resync lands. `history`: the replay is
    /// the daemon's whole history (see [`AttachReplay::history`]) — said on that very first
    /// state, before any replayed item, so the front reads every item of it the same way.
    ///
    /// The rest of a whole-history replay a dead link cut short ([`Self::history_carry`]) is
    /// that same history: still `history`, still news past the point the cut replay reached,
    /// and the front's `busy` is still the one it had before it began.
    fn begin_attach_replay(
        &mut self,
        daemon_busy: Option<bool>,
        daemon_pending: Option<Vec<String>>,
        stream_incomplete: bool,
        history: bool,
    ) {
        let carry = self.history_carry.take();
        self.replay = Some(AttachReplay {
            daemon_busy,
            daemon_pending,
            daemon_delivered: None,
            daemon_background: None,
            stream_incomplete,
            shown_busy: carry.as_ref().map_or(self.assembler.state().busy, |c| c.shown_busy),
            history: history || carry.is_some(),
            news: carry.is_some_and(|c| c.news),
        });
        let ev = SessionEvent::State(self.assembler.state().clone());
        self.emit(ev);
    }

    /// `fd_attach.delivered` for the replay just opened (see [`AttachReplay::daemon_delivered`]).
    fn note_attach_delivered(&mut self, delivered: Option<Vec<String>>) {
        if let Some(replay) = self.replay.as_mut() {
            replay.daemon_delivered = delivered;
        }
    }

    /// `fd_attach.background` for the replay just opened (see [`AttachReplay::daemon_background`]).
    fn note_attach_background(&mut self, background: Option<Vec<DaemonTaskEntry>>) {
        if let Some(replay) = self.replay.as_mut() {
            replay.daemon_background = background;
        }
    }

    /// Is the rest of a whole-history replay still to come (see [`Self::history_carry`])?
    fn history_unfinished(&self) -> bool {
        self.history_carry.is_some()
    }

    /// The last replayed line is applied: settle the turn state and the prompts the daemon
    /// reported, send the stops and interrupts held for this moment (see
    /// [`Self::after_replay`]), then emit the ONE state event that ends `replaying` — with
    /// the true `busy`. A no-op outside a replay (a stray marker).
    fn end_attach_replay(&mut self) {
        let Some(replay) = self.replay.take() else {
            return;
        };
        // The tasks still live whose start the replay no longer held (a ring that overflowed):
        // known now, before a held stop looks for them — from the daemon's own list first (it
        // knows those with no line left in the ring at all, and their kind), then from a level
        // the replay still held (see `Assembler::adopt_daemon_tasks` / `adopt_level_strangers`).
        if let Some(background) = replay.daemon_background.as_deref().filter(|_| self.daemon_can("attach-tasks")) {
            for ev in self.assembler.adopt_daemon_tasks(background) {
                self.emit(ev);
            }
        }
        for ev in self.assembler.adopt_level_strangers() {
            self.emit(ev);
        }
        if let Some(live) = &replay.daemon_pending {
            self.resolve_stale_permissions(live);
        }
        self.resync_turn_state(&replay);
        self.run_after_replay();
        // One state carrying both corrections; nothing in between reached the front.
        let awaiting = self.awaiting();
        self.assembler.set_awaiting_permission(awaiting);
        let ev = SessionEvent::State(self.assembler.state().clone());
        self.emit(ev);
    }

    /// The transport closed before the replay ended: nothing of it can be concluded (the
    /// next attach brings a fresh daemon view), so put back the `busy` the front was shown
    /// and leave `replaying`. What the partial replay taught the assembler stays — the
    /// cursor counts those lines as received, so they are not replayed again. The stops and
    /// interrupts held for its end were never sent: they wait for the next link, first in line.
    ///
    /// A whole-history replay is not left: the next attach delivers its rest, read by the
    /// front as the same replay ([`Self::history_carry`]) — the states in between still say
    /// `replaying` (unless the session ends: see [`Self::emit`]).
    fn abandon_attach_replay(&mut self) {
        let Some(replay) = self.replay.take() else {
            return;
        };
        let held = std::mem::take(&mut self.after_replay);
        self.queued.splice(0..0, held);
        if replay.history {
            self.history_carry = Some(HistoryCarry { news: replay.news, shown_busy: replay.shown_busy });
        }
        let ev = self.assembler.set_busy(replay.shown_busy);
        self.emit(ev);
    }

    /// A line of the replay: applied like any other, but what it produces is HISTORY.
    fn on_replayed_message(&mut self, msg: CliMessage) {
        self.emitting_replay = true;
        // A replayed line arrives late: its own timestamp dates it (see
        // `Assembler::line_time_ms`) — a live one's arrival does.
        self.assembler.set_replaying(true);
        self.on_message(msg);
        self.assembler.set_replaying(false);
        self.emitting_replay = false;
    }

    /// End-of-replay resync of the turn state: what the stream says (the replay included)
    /// combined with the daemon's own flag.
    ///
    /// The daemon's `busy` is client-driven on flightdeckd 0.2.0: true from a user line a
    /// client wrote until the next `result`, blind to every turn the CLI starts ON ITS OWN
    /// (a `<task-notification>` wake, a queued second message, `/goal`, `/loop`). So its
    /// `true` is trusted, but its `false` alone proves nothing — the stream decides. The one
    /// thing a `false` does prove: a message we wrote on a link that has since died, and
    /// whose echo never came back, never reached `claude` (a message that did would have
    /// been echoed when the CLI took it in, or would still hold the daemon's flag up). Only
    /// THAT raises "your last message may not have been delivered" — never a resync merely
    /// disagreeing with the daemon, which used to call a CLI-started turn a lost message and
    /// invite the user to send it a second time.
    ///
    /// A message written on THIS link keeps the turn open (the daemon's `false` predates it).
    /// The daemon's `false` wins over the stream where it is the truth: on a replay known to
    /// be missing lines ([`AttachReplay::stream_incomplete`] — the `result` itself may be
    /// among them), and from a daemon whose flag follows claude's own output (cap
    /// `busy-from-output`). The turn the stream held open is then closed with it, or the next
    /// reattach would raise `busy` again on it.
    ///
    /// From a daemon that lists the messages it handed `claude` (cap `delivered-uuids`), an
    /// unechoed message from a dead link missing from that list was lost — whatever `busy`
    /// says: its `true` (a turn the CLI started on its own, read from its output) used to hide
    /// that loss. One the list holds reached `claude`, which takes it in when it gets to it.
    ///
    /// None of that holds for a message written to a process that was replaced while the link
    /// was down ([`Self::sent_to_replaced_process`]) — at this attach, or at an earlier one
    /// whose replay the link cut short: the list and the flag are the new process's, and the
    /// old one may have taken the message in — it is then in the transcript the new one
    /// resumed. Such a message is neither confirmed nor called lost: the user is asked to check
    /// before sending it again (a second copy would redo its work).
    fn resync_turn_state(&mut self, replay: &AttachReplay) {
        let unechoed = self.assembler.unechoed_sends();
        let (to_replaced, from_dead_link): (Vec<String>, Vec<String>) = self
            .sends_before_link
            .iter()
            .filter(|uuid| unechoed.contains(*uuid))
            .cloned()
            .partition(|uuid| self.sent_to_replaced_process.contains(uuid));
        let sent_on_this_link = unechoed.iter().any(|uuid| !self.sends_before_link.contains(uuid));
        if !to_replaced.is_empty() {
            let server = self.link_server.as_deref().unwrap_or("the server");
            self.emit_error_notice(
                "remote_link",
                json!({ "message": format!(
                    "The Claude Code session on {server} restarted while this {MACHINE} was disconnected — \
                     check whether your last message was taken into account before sending it again."
                ) }),
            );
            // Said once: a later reattach must not say it again.
            self.assembler.forget_sends(&to_replaced);
        }
        self.sent_to_replaced_process.clear();
        let from_dead_link = from_dead_link.into_iter();
        let delivered = replay.daemon_delivered.as_ref().filter(|_| self.daemon_can("delivered-uuids"));
        let lost: Vec<String> = match delivered {
            Some(delivered) => from_dead_link.filter(|uuid| !delivered.contains(uuid)).collect(),
            None if replay.daemon_busy == Some(false) => from_dead_link.collect(),
            None => Vec::new(),
        };
        let stream = self.assembler.stream_turn_open();
        let daemon_idle_is_truth =
            replay.daemon_busy == Some(false) && (replay.stream_incomplete || self.daemon_can("busy-from-output"));
        let busy = match replay.daemon_busy {
            Some(true) => true,
            Some(false) if daemon_idle_is_truth => sent_on_this_link,
            _ => stream || sent_on_this_link,
        };
        if daemon_idle_is_truth {
            self.assembler.close_stream_turn();
        }
        if !lost.is_empty() {
            let message = if delivered.is_some() {
                let server = self.link_server.as_deref().unwrap_or("the server");
                format!("Your last message never reached Claude Code on {server} — the link dropped first. Send it again.")
            } else {
                "The server has no turn running — your last message may not have been delivered. Send it again."
                    .to_string()
            };
            self.emit_error_notice("remote_link", json!({ "message": message }));
            // Reported once: a later reattach must not say it again.
            self.assembler.forget_sends(&lost);
        }
        self.sends_before_link.clear();
        self.assembler.set_busy(busy);
    }

    /// Permission prompts answered or withdrawn while we were detached never reach us as
    /// `control_cancel_request` — the daemon's `fd_attach.pending` list is the truth.
    /// Resolve away anything stale so no dead card stays clickable. The caller emits the
    /// resulting `awaiting_permission` (the replay's end folds it into its one state).
    ///
    /// Elicitations are left alone unless the daemon lists every request
    /// ([`Self::daemon_lists_every_request`]): an older one tracks only `can_use_tool`, so
    /// an elicitation is NEVER in its list — resolving on its absence would erase every live
    /// form or browser step at each reconnect.
    fn resolve_stale_permissions(&mut self, live: &[String]) {
        let every_request = self.daemon_lists_every_request();
        let stale: Vec<String> = self
            .pending
            .iter()
            .filter(|(k, p)| (every_request || !p.elicitation) && !live.iter().any(|l| l == *k))
            .map(|(k, _)| k.clone())
            .collect();
        for request_id in stale {
            self.pending.remove(&request_id);
            self.emit(SessionEvent::PermissionResolved(PermissionResolvedPayload { request_id }));
        }
    }

    /// The daemon no longer holds the `lost` lines between our cursor and its replay (its
    /// ring evicted them during a long outage). Say so — a silent hole reads as the agent
    /// having done nothing — and end any turn still drawn as streaming (`ends_stream`): its
    /// `result` may be among what was lost, and nothing would ever close it.
    fn note_replay_gap(&self, lost: u64, server: &str) {
        let updates = if lost == 1 { "update" } else { "updates" };
        self.emit_error_notice(
            "remote_link",
            json!({
                "message": format!(
                    "Part of what happened on {server} while this {MACHINE} was disconnected can't be shown: \
                     the server no longer holds its {lost} oldest {updates}."
                ),
                "ends_stream": true,
            }),
        );
    }

    /// The daemon answered with another `epoch`: the server-side `claude` was restarted
    /// while we were detached (it crashed and was respawned with `--resume`, or the daemon
    /// itself restarted). Everything the old process held is gone, and nothing on the wire
    /// will ever say so:
    ///  - its running background tasks — settled as stopped by a server restart;
    ///  - its turn — ended (`ends_stream`), the new process starts idle;
    ///  - its permission prompts, elicitations included — withdrawn;
    ///  - our requests it never answered — settled as for a link drop
    ///    ([`Self::settle_unanswered_requests`]): a setting sent again to the new process, a
    ///    read asked again, a query failed at once, an MCP action surfaced;
    ///  - the `initialize` handshake — sent again: the new process never got it, and with it
    ///    went `perTaskStopAffordance` (without which the next Stop kills every background
    ///    agent and workflow), prompt suggestions, ultracode and this conversation's own
    ///    overrides — both restored as the user has them NOW (see
    ///    [`SessionCommand::SetSessionOverrides`]), never as they were at spawn.
    ///
    /// Called inside the replay window (after [`Self::begin_attach_replay`]), so the turn
    /// ending here reaches the front with the replay's end, never as a "finished" edge.
    fn on_server_restart(&mut self, server: &str) {
        // What the new process reports says nothing of the messages sent to the old one.
        let unechoed = self.assembler.unechoed_sends();
        let sent_to_old: Vec<String> =
            self.sends_before_link.iter().filter(|uuid| unechoed.contains(*uuid)).cloned().collect();
        self.sent_to_replaced_process.extend(sent_to_old);
        self.emit_error_notice(
            "remote_link",
            json!({
                "message": format!(
                    "The Claude Code session on {server} restarted while this {MACHINE} was disconnected. \
                     What it was doing at that moment was stopped, background tasks included."
                ),
                "ends_stream": true,
            }),
        );
        for ev in self.assembler.retire_tasks_of_a_restarted_process() {
            self.emit(ev);
        }
        let ev = self.assembler.reset_for_restarted_process();
        self.emit(ev);
        let withdrawn: Vec<String> = self.pending.keys().cloned().collect();
        for request_id in withdrawn {
            self.pending.remove(&request_id);
            self.emit(SessionEvent::PermissionResolved(PermissionResolvedPayload { request_id }));
        }
        let ev = self.awaiting_permission_event();
        self.emit(ev);
        // A Remote Control bridge lived on the old process: it went with it. Said here —
        // nothing on the wire ever will — so the chip does not keep offering a dead link.
        self.emit(SessionEvent::RemoteControl(RemoteControlState {
            status: "disconnected".to_string(),
            ..RemoteControlState::default()
        }));
        // What the old process never answered, and the new process's handshake — once the
        // outage is over ([`Self::end_outage`]), so each re-sent setting goes out at once and
        // ahead of a message held meanwhile, instead of being held again as if the link were
        // still down. Without an outage (none to end), now.
        if self.outage.is_some() {
            self.restart_unsettled = true;
        } else {
            self.settle_unanswered_requests(server, UnansweredBecause::ProcessRestarted);
        }
        // A whole history cut short before this restart: what follows is the new process's,
        // all of it news.
        self.replay_turns_news();
    }

    /// This actor's FIRST attach, by a daemon that holds process `epoch`, while an EARLIER actor
    /// of the conversation (in this app run) left `prior` (see [`transport::PriorView`]):
    ///  - the same process — the replay is history up to where that actor's view ended, news
    ///    after it; the transport marks the point in-band ([`CliMessage::FdReplayNews`]). When
    ///    the replay starts PAST that point (`replay_from`, the daemon's ring evicted the lines
    ///    in between while no actor watched), those lines are lost to the front, which loads
    ///    the transcript once per app run: a gap, said and settled as one
    ///    ([`Self::note_replay_gap`] — a silent hole reads as the agent having done nothing);
    ///  - another process — the one that actor left running is gone (another client stopped
    ///    the conversation, the daemon restarted, `claude` exited and was cold-started for this
    ///    attach). Everything this replay holds is news. And when that actor's session ended
    ///    with the process presumed alive (`outlived`), the front still shows what it left:
    ///    its running background tasks — settled here, as a server restart, since nothing on
    ///    the new process's stream will ever mention them — and its Remote Control bridge,
    ///    which went with the old process.
    ///
    /// Called inside the replay window, like [`Self::on_server_restart`].
    fn note_prior_view(&mut self, prior: transport::PriorView, epoch: &str, replay_from: u64, server: &str) {
        if prior.epoch == epoch {
            if replay_from > prior.cursor {
                // The turn may have ended in what was lost: the daemon's word on it wins.
                if let Some(replay) = self.replay.as_mut() {
                    replay.stream_incomplete = true;
                }
                self.note_replay_gap(replay_from - prior.cursor, server);
            }
            return;
        }
        self.replay_turns_news();
        if !prior.outlived {
            // That session's end already settled its work and its bridge (an exit, a stop).
            return;
        }
        if !prior.running.is_empty() {
            self.emit_error_notice(
                "remote_link",
                json!({ "message": format!(
                    "The Claude Code session on {server} restarted since this {MACHINE} was last attached to it. \
                     What it was doing then was stopped, background tasks included."
                ) }),
            );
        }
        for mut task in prior.running {
            task.status = BackgroundTaskStatus::Stopped;
            task.stop_cause = Some(super::model::BackgroundStopCause::ServerRestart);
            self.emit(SessionEvent::Task(task));
        }
        self.emit(SessionEvent::RemoteControl(RemoteControlState {
            status: "disconnected".to_string(),
            ..RemoteControlState::default()
        }));
    }

    /// The rest of the replay under way is news to the front (see [`AttachReplay::news`]).
    fn replay_turns_news(&mut self) {
        if let Some(replay) = self.replay.as_mut() {
            replay.news = true;
        }
    }

    /// Every query a caller is awaiting (`mcp_status`, a [`SessionCommand::ControlQuery`],
    /// `mcp_authenticate`, `remote_control`) gets `why` as its answer now, instead of running
    /// out its timeout on a reply that can no longer come.
    fn fail_pending_queries(&mut self, why: &str) {
        for (_, reply) in std::mem::take(&mut self.pending_mcp) {
            let _ = reply.send(Err(why.to_string()));
        }
        for (_, reply) in std::mem::take(&mut self.pending_query) {
            let _ = reply.send(Err(why.to_string()));
        }
        // Unanswered: whether the message was dropped is unknown, so it stays awaited.
        self.pending_cancels.clear();
        for (_, reply) in std::mem::take(&mut self.pending_mcp_auth) {
            let _ = reply.send(McpAuthResult { error: Some(why.to_string()), ..Default::default() });
        }
        // Not "error": whether the toggle reached the server is unknown, and the bridge it was
        // about may still be up there (the phone and claude.ai still drive it). An "error"
        // state would replace the one the chip shows with a failure that may never have
        // happened; "unanswered" tells the front to keep what it showed and say so.
        for (_, (_, reply)) in std::mem::take(&mut self.pending_remote_control) {
            let _ = reply.send(RemoteControlState {
                status: "unanswered".to_string(),
                error: Some(why.to_string()),
                ..Default::default()
            });
        }
    }

    /// The running daemon's `fd_attach.version` / `caps` (flightdeckd >= 0.4.0; `None` from
    /// an older one, which then has no capability at all).
    fn note_daemon(&mut self, version: Option<String>, caps: Option<Vec<String>>) {
        let caps = caps.unwrap_or_default();
        if version != self.daemon_version || caps != self.daemon_caps {
            // Logged once per change: which daemon a remote conversation actually runs
            // against is the first question when its behavior surprises.
            eprintln!(
                "[session {}] attached to flightdeckd {} (caps: {})",
                self.id,
                version.as_deref().unwrap_or("< 0.4.0"),
                if caps.is_empty() { "none".to_string() } else { caps.join(", ") }
            );
        }
        self.daemon_version = version;
        self.daemon_caps = caps;
    }

    /// Does the daemon's `fd_attach.pending` list EVERY inbound request awaiting an answer
    /// (cap `pending-dialogs`: elicitations and dialogs too), not only `can_use_tool`? Only
    /// then does an elicitation's absence from it prove the elicitation gone.
    fn daemon_lists_every_request(&self) -> bool {
        self.daemon_can("pending-dialogs")
    }

    /// Does the RUNNING daemon declare capability `cap` (`fd_attach.caps`)?
    fn daemon_can(&self, cap: &str) -> bool {
        self.daemon_caps.iter().any(|c| c == cap)
    }

    /// The remote link is down: `run_actor` saw the transport close and waits for a new one.
    /// From now to the next `fd_attach` the `claude` on `server` lives on and only the pipe is
    /// gone, so the user's controls are HELD for the link's return rather than written into a
    /// dead pipe (see [`Self::hold_while_link_down`]). Idempotent: one outage spans every
    /// failed retry.
    fn begin_outage(&mut self, server: &str) {
        if self.outage.is_none() {
            self.outage = Some(server.to_string());
            self.link_server = Some(server.to_string());
        }
    }

    /// The daemon's `fd_attach` ended an outage (a no-op when none was under way: an actor's
    /// first attach). In order:
    ///  - the requests written on a link that died before their answer came back are settled
    ///    ([`Self::settle_unanswered_requests`]) — for the new process when the old one was
    ///    replaced (`restarted`, or a restart [`Self::on_server_restart`] left to settle);
    ///  - the controls held meanwhile go out, in the order they were given — stops and
    ///    interrupts only at the replay's end ([`Self::after_replay`]), with any message sent
    ///    after a held interrupt behind it, and a permission answer only if the daemon still
    ///    holds its prompt (`daemon_pending`, the `fd_attach`'s list): one answered elsewhere
    ///    (the phone) or withdrawn meanwhile is dropped, saying so.
    ///
    /// A new link already closed again keeps everything held for the one after it.
    fn end_outage(&mut self, restarted: bool, daemon_pending: Option<&[String]>) {
        let Some(server) = self.outage.take() else {
            return;
        };
        if self.outbound.is_closed() {
            self.outage = Some(server);
            return;
        }
        let because = if std::mem::take(&mut self.restart_unsettled) || restarted {
            UnansweredBecause::ProcessRestarted
        } else {
            UnansweredBecause::LinkDropped
        };
        self.settle_unanswered_requests(&server, because);
        // Every held setting goes out now: what it replaced is history.
        self.held_base = HeldSettingsBase::default();
        for cmd in std::mem::take(&mut self.queued) {
            match cmd {
                SessionCommand::StopTask(_) | SessionCommand::Interrupt => self.hold_to_replay_end(cmd),
                // The user stopped the turn, THEN sent this: it waits for the interrupt to be
                // judged and sent, at the replay's end — written now, it would start the turn
                // the interrupt then stops, and keep a turn that ended meanwhile "running"
                // for that judgement.
                cmd @ SessionCommand::SendUser { .. }
                    if self.after_replay.iter().any(|c| matches!(c, SessionCommand::Interrupt)) =>
                {
                    self.after_replay.push(cmd)
                }
                SessionCommand::AnswerPermission { request_id, decision } => {
                    if self.prompt_gone_server_side(&request_id, daemon_pending) {
                        self.pending.remove(&request_id);
                        self.emit(SessionEvent::PermissionResolved(PermissionResolvedPayload {
                            request_id: request_id.clone(),
                        }));
                        let ev = self.awaiting_permission_event();
                        self.emit(ev);
                        self.emit_error_notice(
                            "permission_error",
                            json!({ "message": format!(
                                "That request was answered or withdrawn on {server} while this {MACHINE} was \
                                 disconnected — your answer was not sent."
                            ) }),
                        );
                        continue;
                    }
                    self.answered_at_attach.insert(request_id.clone());
                    self.on_command(SessionCommand::AnswerPermission { request_id, decision });
                }
                other => self.on_command(other),
            }
        }
    }

    /// Does the daemon's `fd_attach.pending` prove the prompt `request_id` gone server-side?
    /// Only for a prompt it lists the kind of (see [`Self::daemon_lists_every_request`]),
    /// and never without the list (an older daemon). An unknown prompt is left to the
    /// ordinary path, which says it was withdrawn.
    fn prompt_gone_server_side(&self, request_id: &str, daemon_pending: Option<&[String]>) -> bool {
        let (Some(prompt), Some(live)) = (self.pending.get(request_id), daemon_pending) else {
            return false;
        };
        (!prompt.elicitation || self.daemon_lists_every_request()) && !live.iter().any(|l| l == request_id)
    }

    /// Requests of ours whose answers are lost for good — the link died with them unanswered
    /// (the daemon forwards a `control_response` only to the client attached at that instant
    /// and never keeps one for a later attach), or the process they went to was replaced
    /// (`ProcessRestarted`). Nothing would ever settle them, so each is dealt with now, by
    /// what it was:
    ///  - a read (`get_settings`, a title, a summary) is asked again;
    ///  - a setting (model, effort, ultracode, the conversation's overrides, a plugin reload)
    ///    is sent again as it stands now: idempotent, and the UI already shows it — failing it
    ///    would leave the UI showing a value the server may never have received;
    ///  - the permission mode is put back as the composer asks for it
    ///    ([`Self::reconcile_permission_mode`]) — on a restarted process always — ahead of the
    ///    messages held while the link was down;
    ///  - a stop is sent again at the replay's end if its task still runs;
    ///  - the handshake is redone when its own answer never came (`initialize` written into a
    ///    link that died — the first spawn's, before it ever attached, leaves a process that
    ///    never got it: no per-task stops, no SDK server) and ALWAYS for a restarted process.
    ///    The CLI takes a repeated one (a registered SDK server is kept), and it re-applies
    ///    ultracode, the overrides and the read-back on its own;
    ///  - what cannot be told to have landed (an interrupt, an MCP server action) fails
    ///    VISIBLY, saying so — except an interrupt of a restarted process: the turn it aimed
    ///    at is over, and the restart's own notice says so;
    ///  - a query a caller awaits fails at once, instead of running out its timeout.
    fn settle_unanswered_requests(&mut self, server: &str, because: UnansweredBecause) {
        let restarted = because == UnansweredBecause::ProcessRestarted;
        // No trailing period: it ends a sentence the notice completes (`control_error` renders
        // "…: {message}.").
        let why = if restarted {
            format!("the Claude Code session on {server} restarted before answering")
        } else {
            format!("the link to {server} dropped before Claude Code answered")
        };
        let redo_handshake = self.init_request_id.take().is_some() || restarted;
        let mut lost: Vec<(String, PendingControl)> = self.pending_control.drain().collect();
        // In the order they were sent (`tosse-N`), so the last of a kind is the one kept.
        lost.sort_by_key(|(rid, _)| rid.trim_start_matches("tosse-").parse::<u64>().unwrap_or(0));
        let mut reread = false;
        let mut overrides = false;
        let mut reload = false;
        let mut ultracode = false;
        let mut model = false;
        let mut effort = false;
        let mut asks: Vec<SessionCommand> = Vec::new();
        for (rid, kind) in lost {
            match kind {
                PendingControl::GetSettings => reread = true,
                PendingControl::GenerateTitle(seq) => {
                    if let Some(description) = self.pending_text.remove(&rid) {
                        asks.push(SessionCommand::GenerateTitle { description, seq });
                    }
                }
                PendingControl::GenerateSummary(seq) => {
                    if let Some(text) = self.pending_text.remove(&rid) {
                        asks.push(SessionCommand::GenerateSummary { text, seq });
                    }
                }
                // Never here: a permission switch's ack is forgotten with the link it went
                // out on (`set_outbound`) — the composer's mode is re-asserted below.
                PendingControl::SetPermissionMode(_) | PendingControl::ReassertPermissionMode(_) => {}
                PendingControl::SetModel => model = true,
                PendingControl::SetEffort => effort = true,
                PendingControl::SetUltracode => ultracode = true,
                PendingControl::SessionOverrides => overrides = true,
                PendingControl::ReloadPlugins => reload = true,
                PendingControl::StopTask => {
                    if let Some(task_id) = self.pending_stops.remove(&rid) {
                        self.hold_to_replay_end(SessionCommand::StopTask(task_id));
                    }
                }
                PendingControl::Interrupt if restarted => {}
                // Not a `control_error`: that one reads "Setting … rejected by Claude Code",
                // and Claude Code neither rejected nor answered this — the link took the
                // answer with it. Its own notice says just that.
                other @ (PendingControl::Interrupt
                | PendingControl::McpToggle
                | PendingControl::McpReconnect
                | PendingControl::McpClearAuth) => {
                    let what = other.request_label();
                    let message = if restarted {
                        format!("The Claude Code session on {server} restarted before confirming {what}")
                    } else {
                        format!("The link to {server} dropped before Claude Code confirmed {what}")
                    };
                    self.emit_error_notice(
                        "control_unconfirmed",
                        json!({
                            "message": format!("{message} — it may not have taken effect; try again if it still matters."),
                            "control": other.label(),
                        }),
                    );
                }
            }
        }
        self.pending_text.clear();
        self.pending_stops.clear();
        let not_answered = format!("Not answered: {why}. Try again.");
        self.fail_pending_queries(&not_answered);
        // A setting the user changed AGAIN while the link was down goes out with the held
        // controls, right after this — no need to send its older value first.
        let held = |q: &[SessionCommand], f: fn(&SessionCommand) -> bool| q.iter().any(f);
        let mut reread_done = false;
        if redo_handshake {
            // Ultracode as the user has it NOW; the handshake re-sends it (when on), the
            // overrides and the read-back.
            self.restore_ultracode = self.ultracode_requested;
            self.initialize();
            reread_done = true;
        } else if overrides {
            if let Some(restore) = self.restore_session_overrides.clone() {
                self.send_tracked(PendingControl::SessionOverrides, |rid| {
                    control::session_overrides_request(rid, &restore)
                });
            }
        }
        if reload {
            // Idempotent: one more after the handshake's own (when it sent one) costs nothing.
            self.send_tracked(PendingControl::ReloadPlugins, control::reload_plugins_request);
        }
        // A redone handshake re-asserts ultracode only when it is ON: one switched OFF must
        // still be sent.
        if ultracode
            && !(redo_handshake && self.ultracode_requested)
            && !held(&self.queued, |c| matches!(c, SessionCommand::SetUltracode(_)))
        {
            self.on_command(SessionCommand::SetUltracode(self.ultracode_requested));
            reread_done = true;
        }
        // The composer's permission mode, should the process not be in it — a switch whose
        // answer died with the link, a mode changed from elsewhere meanwhile, or a restarted
        // process, which starts in whatever its argv said. Sent HERE, before the messages held
        // while the link was down go out (`end_outage` drains them right after), so none of
        // them runs in another mode. Not when the user changed it AGAIN meanwhile (it goes out
        // with the held controls), nor after a handshake redone on the same process (its ack
        // reconciles it, see `on_initialize_permission`).
        if restarted {
            self.permission_asserted = false;
        }
        if !held(&self.queued, |c| matches!(c, SessionCommand::SetPermissionMode(_))) {
            if restarted {
                self.reconcile_permission_mode(true);
            } else if !redo_handshake {
                self.reconcile_permission_mode(false);
            }
        }
        if model && !held(&self.queued, |c| matches!(c, SessionCommand::SetModel(_))) {
            if let Some(picked) = self.picked_model.clone() {
                // Its ack re-reads the settings.
                self.on_command(SessionCommand::SetModel(picked));
                reread_done = true;
            }
        }
        if effort && !held(&self.queued, |c| matches!(c, SessionCommand::SetEffortLevel(_))) {
            if let Some(picked) = self.picked_effort.clone() {
                self.on_command(SessionCommand::SetEffortLevel(picked));
                reread_done = true;
            }
        }
        for ask in asks {
            self.on_command(ask);
        }
        if reread && !reread_done {
            self.refresh_settings();
        }
    }

    /// Hold a stop or an interrupt to the end of the reattach replay ([`Self::after_replay`]) —
    /// once per target. The same stop reaches here twice when the user clicked Stop as the
    /// link was dying (its `stop_task` lost with it, re-sent by
    /// [`Self::settle_unanswered_requests`]) and again once the outage showed (held): sent
    /// twice, the second one earns a "no such task" refusal, which the thread shows as the
    /// stop having FAILED — for a task it has just stopped.
    fn hold_to_replay_end(&mut self, cmd: SessionCommand) {
        let already = self.after_replay.iter().any(|held| match (held, &cmd) {
            (SessionCommand::StopTask(a), SessionCommand::StopTask(b)) => a == b,
            (SessionCommand::Interrupt, SessionCommand::Interrupt) => true,
            _ => false,
        });
        if !already {
            self.after_replay.push(cmd);
        }
    }

    /// The target of an interrupt the user gives now, to be held ([`Self::interrupt_target`]):
    /// how many turns have ended so far — or `None` when no `result` still to come could tell
    /// that turn's end from another's, and the interrupt is judged on `busy` alone:
    ///  - a whole-history replay is coming in (this one, or its rest at the next attach —
    ///    [`Self::history_carry`]): the `result`s still to come in it are OLD turns', ended long
    ///    before the Stop, never the end of the turn it was given for;
    ///  - a message of the user's is still in flight (written but not echoed yet, or held for
    ///    the link): the Stop, given after it, is meant for the turn that message starts as well
    ///    — and a `result` in the replay may be the end of the turn before it.
    fn interrupt_target_now(&self) -> Option<u64> {
        let history = self.replay.as_ref().is_some_and(|r| r.history) || self.history_carry.is_some();
        let message_in_flight = !self.assembler.unechoed_sends().is_empty()
            || self.queued.iter().any(|c| matches!(c, SessionCommand::SendUser { .. }));
        (!history && !message_in_flight).then(|| self.assembler.turns_ended())
    }

    /// The stops and interrupts held for the end of the reattach replay (see
    /// [`Self::after_replay`]), now that it is known what still runs: a stop goes out for a
    /// task still running (or one we know nothing of — only the server can tell), an
    /// interrupt only while a turn runs. One whose target ended during the outage is moot:
    /// its end is already on screen (the task's own end; for the turn, said here).
    fn run_after_replay(&mut self) {
        for cmd in std::mem::take(&mut self.after_replay) {
            match cmd {
                // A stop for this task already sent on THIS link (the dead link's were settled
                // before the replay began) is on its way: a second would earn a "no such task"
                // refusal, shown as the stop having failed.
                SessionCommand::StopTask(task_id) if self.pending_stops.values().any(|t| *t == task_id) => {}
                SessionCommand::StopTask(task_id) => match self.assembler.task_status(&task_id) {
                    Some(BackgroundTaskStatus::Running) | None => self.on_command(SessionCommand::StopTask(task_id)),
                    Some(_) => {}
                },
                SessionCommand::Interrupt => {
                    let target = self.interrupt_target.take();
                    let busy = self.assembler.state().busy;
                    let target_ended = target.is_some_and(|t| self.assembler.turns_ended() > t);
                    if busy && !target_ended {
                        self.on_command(SessionCommand::Interrupt);
                        continue;
                    }
                    let server = self.link_server.as_deref().unwrap_or("the server");
                    let message = if busy {
                        // A turn runs, but not the one the user stopped: it was started since
                        // (from the phone, or by the CLI itself) and is left alone.
                        format!(
                            "The turn you stopped had already ended on {server} while this {MACHINE} was disconnected — \
                             the one running now started since, and was left running."
                        )
                    } else {
                        format!(
                            "The turn had already ended on {server} while this {MACHINE} was disconnected — there was nothing left to stop."
                        )
                    };
                    self.emit_error_notice("remote_link", json!({ "message": message }));
                }
                other => self.on_command(other),
            }
        }
    }

    /// Hold `cmd` while the link is down (see [`Self::outage`]); hand it back when it may go
    /// its ordinary way — the link is up, or it is no control (a send while no link is up at
    /// all, which fails saying so; a local setting; a reconnect nudge).
    ///  - A message given while a new link is connecting waits behind what its attach sends
    ///    first (see the arm below).
    ///  - A control the user issued (a stop, an interrupt, a permission answer, a setting, an
    ///    MCP action, a plugin reload) is QUEUED and goes out right after the next
    ///    `fd_attach` ([`Self::end_outage`]); the thread says so. A setting shows its new
    ///    value at once, as on a live link (its command is on its way) — the reconnect that
    ///    may cold-start the server process even starts it on it
    ///    ([`Self::refresh_spawn_controls`]).
    ///  - A title or summary request is queued silently: it is no action of the user's.
    ///  - A query someone awaits fails at once, saying why: its answer cannot come within
    ///    the caller's wait, and a fallback may exist (the plan usage reads HTTP).
    fn hold_while_link_down(&mut self, cmd: SessionCommand) -> Option<SessionCommand> {
        // A REMOTE actor not attached yet (its first link is coming up): only its first replay
        // will tell whether a task still runs — and a Stop is what this actor may have been
        // spawned for (a task kept running across an earlier session's end, stopped from this
        // Mac). Sent now, a stop for a task that ended meanwhile would earn a "no such task"
        // refusal, shown as the stop having failed. So it waits for that replay's end, like a
        // stop held through an outage ([`Self::run_after_replay`]).
        //
        // Same for a stop or an interrupt given DURING a reattach replay: the task row (the
        // turn) still reads running until the replay brings its end, and one of the same target
        // may already be held for the replay's end — sent now, it went out twice.
        if self.outage.is_none()
            && ((self.replay.is_some() && matches!(cmd, SessionCommand::StopTask(_) | SessionCommand::Interrupt))
                || (matches!(cmd, SessionCommand::StopTask(_))
                    && matches!(
                        self.assembler.state().link,
                        Some(RemoteLinkState { kind: RemoteLinkKind::Connecting, .. })
                    )))
        {
            if matches!(cmd, SessionCommand::Interrupt)
                && !self.after_replay.iter().any(|c| matches!(c, SessionCommand::Interrupt))
            {
                self.interrupt_target = self.interrupt_target_now();
            }
            self.hold_to_replay_end(cmd);
            return None;
        }
        // A message given during a reattach replay while the user's Stop is still held for its
        // end: it waits behind that interrupt, as one given during the outage does (see
        // `end_outage`) — written now, it would start the turn the interrupt then stops.
        if self.outage.is_none()
            && self.replay.is_some()
            && matches!(cmd, SessionCommand::SendUser { .. })
            && self.after_replay.iter().any(|c| matches!(c, SessionCommand::Interrupt))
        {
            self.after_replay.push(cmd);
            return None;
        }
        let Some(server) = self.outage.clone() else {
            return Some(cmd);
        };
        let not_connected = format!("Not connected to {server} right now — try again once the link is back.");
        match cmd {
            SessionCommand::McpStatus(reply) => {
                let _ = reply.send(Err(not_connected));
                None
            }
            SessionCommand::ControlQuery { reply, .. } => {
                let _ = reply.send(Err(not_connected));
                None
            }
            SessionCommand::McpAuthenticate { reply, .. } => {
                let _ = reply.send(McpAuthResult { error: Some(not_connected), ..Default::default() });
                None
            }
            // Never sent, so the bridge is as it was — still up on the server, maybe, and
            // driven from there: "unanswered" keeps the state the chip shows ("error" would
            // paint a failure over it).
            SessionCommand::SetRemoteControl { reply, .. } => {
                let _ = reply.send(RemoteControlState {
                    status: "unanswered".to_string(),
                    error: Some(not_connected),
                    ..Default::default()
                });
                None
            }
            // A message given while a NEW link is up but not attached yet (its ssh is connecting,
            // the daemon has not sent `fd_attach`) — written now, it would precede what the
            // attach sends first: the controls held meanwhile (a mode switched to `plan` would
            // reach `claude` AFTER the turn it was meant for), and the redone `initialize` of a
            // handshake whose answer was lost (the user line would then be the first line a
            // cold-started process reads, marking it initialized WITHOUT per-task stops — the
            // next Stop would kill every background agent and workflow). So it waits in line
            // behind them; nothing to announce, the bubble is on screen. While no link is up at
            // all (the backoff), it goes its ordinary way and fails, saying so.
            cmd @ SessionCommand::SendUser { .. } if !self.outbound.is_closed() => {
                self.queued.push(cmd);
                None
            }
            cmd @ (SessionCommand::StopTask(_)
            | SessionCommand::Interrupt
            | SessionCommand::AnswerPermission { .. }
            | SessionCommand::SetPermissionMode(_)
            | SessionCommand::SetModel(_)
            | SessionCommand::SetEffortLevel(_)
            | SessionCommand::SetUltracode(_)
            | SessionCommand::GenerateTitle { .. }
            | SessionCommand::GenerateSummary { .. }
            | SessionCommand::McpToggle { .. }
            | SessionCommand::McpReconnect { .. }
            | SessionCommand::McpClearAuth { .. }
            | SessionCommand::ReloadPlugins) => {
                self.queue_while_down(cmd, &server);
                None
            }
            other => Some(other),
        }
    }

    /// Queue one of the user's controls for the link's return (see
    /// [`Self::hold_while_link_down`]), applying its optimistic state and announcing it.
    /// A repeat replaces or joins the one already held: one stop per task, one interrupt,
    /// one answer per prompt, the LATEST value of a setting.
    fn queue_while_down(&mut self, cmd: SessionCommand, server: &str) {
        let same_kind = |a: &SessionCommand, b: &SessionCommand| std::mem::discriminant(a) == std::mem::discriminant(b);
        match &cmd {
            SessionCommand::StopTask(task_id) => {
                if self.queued.iter().any(|c| matches!(c, SessionCommand::StopTask(t) if t == task_id)) {
                    return;
                }
            }
            SessionCommand::Interrupt => {
                if self.queued.iter().any(|c| matches!(c, SessionCommand::Interrupt)) {
                    return;
                }
                // The turn running now is the one it stops.
                self.interrupt_target = self.interrupt_target_now();
            }
            SessionCommand::AnswerPermission { request_id, .. } => {
                let Some(prompt) = self.pending.get_mut(request_id) else {
                    // Not (or no longer) a prompt we hold: the ordinary path says so.
                    eprintln!("[session {}] answer for unknown permission request '{request_id}'", self.id);
                    self.emit_error_notice("permission_error", json!({
                        "message": "That permission prompt is no longer awaiting an answer — Claude Code withdrew it. If it still matters, Claude will ask again.",
                    }));
                    return;
                };
                if prompt.answer_queued {
                    return;
                }
                prompt.answer_queued = true;
                let ev = self.awaiting_permission_event();
                self.emit(ev);
            }
            SessionCommand::SetPermissionMode(mode) => {
                let shown = self.assembler.state().permission_mode.clone();
                self.held_base.permission_mode.get_or_insert(shown);
                // The mode the composer now asks for: a reconnect that cold-starts the process
                // during the outage starts it in it (`refresh_spawn_controls`) — not in the one
                // before, which may be a bypass the user just turned off.
                self.requested_permission = Some(mode.as_wire().to_string());
                let ev = self.assembler.set_permission_mode(mode.as_wire());
                self.emit(ev);
            }
            SessionCommand::SetModel(model) => {
                let shown = self.assembler.state().model.clone();
                self.held_base.model.get_or_insert(shown);
                self.picked_model = Some(model.clone());
                let ev = self.assembler.set_model(model);
                self.emit(ev);
            }
            SessionCommand::SetEffortLevel(level) => {
                let shown = self.assembler.state().effort.clone();
                self.held_base.effort.get_or_insert(shown);
                self.picked_effort = Some(level.clone());
                let ev = self.assembler.set_effort_optimistic(level.clone());
                self.emit(ev);
            }
            SessionCommand::SetUltracode(on) => {
                let shown = self.assembler.state().ultracode;
                self.held_base.ultracode.get_or_insert(shown);
                let ev = self.assembler.set_ultracode_optimistic(*on);
                self.emit(ev);
            }
            _ => {}
        }
        // A newer setting (or title / summary request) supersedes the one already held.
        if matches!(
            cmd,
            SessionCommand::SetPermissionMode(_)
                | SessionCommand::SetModel(_)
                | SessionCommand::SetEffortLevel(_)
                | SessionCommand::SetUltracode(_)
                | SessionCommand::GenerateTitle { .. }
                | SessionCommand::GenerateSummary { .. }
        ) {
            self.queued.retain(|c| !same_kind(c, &cmd));
        }
        let what = self.held_label(&cmd);
        self.queued.push(cmd);
        if let Some(what) = what {
            self.emit_error_notice(
                "remote_link",
                json!({ "message": format!("Not connected to {server} — {what} will be sent when the link is back.") }),
            );
        }
    }

    /// How a held control is named to the user — `None` for one that is no action of theirs
    /// (a title or a summary request), which is held silently.
    fn held_label(&self, cmd: &SessionCommand) -> Option<&'static str> {
        Some(match cmd {
            SessionCommand::SendUser { .. } => "your message",
            SessionCommand::StopTask(_) => "the request to stop that background task",
            SessionCommand::Interrupt => "the request to stop the turn",
            SessionCommand::AnswerPermission { request_id, .. } => {
                if self.pending.get(request_id).is_some_and(|p| p.elicitation) {
                    "your answer to the MCP server's request"
                } else {
                    "your answer to the permission prompt"
                }
            }
            SessionCommand::SetPermissionMode(_) => "the permission mode change",
            SessionCommand::SetModel(_) => "the model change",
            SessionCommand::SetEffortLevel(_) => "the effort change",
            SessionCommand::SetUltracode(_) => "the ultracode change",
            SessionCommand::McpToggle { .. } => "the MCP server change",
            SessionCommand::McpReconnect { .. } => "the MCP server reconnect",
            SessionCommand::McpClearAuth { .. } => "the MCP authentication reset",
            SessionCommand::ReloadPlugins => "the plugin reload",
            _ => return None,
        })
    }

    /// A terminal `fd_detach` with the server-side `claude` gone, or never reached (`exited`,
    /// `stopped`, the daemon refusing the attach — anything but `replaced`, whose process lives
    /// on and may well have taken a message in): every send whose echo never came was never
    /// taken in. The daemon forwards all of claude's output before that frame, so no echo is
    /// still on its way. The end-of-replay resync judges only messages of a DEAD link, and
    /// only at the next `fd_attach` — which a terminal end never has: the optimistic bubble
    /// stayed as if sent (a send racing a Stop from elsewhere, an attach refused while that
    /// stop ran). Said once; the message is no longer awaited (its echo, should one come
    /// after all, then surfaces as a turn of its own).
    fn report_sends_lost_at_terminal_detach(&mut self, reason: &str, server: &str) {
        if reason == "replaced" {
            return;
        }
        let lost: Vec<String> = self.assembler.unechoed_sends().iter().cloned().collect();
        if lost.is_empty() {
            return;
        }
        self.emit_error_notice(
            "remote_link",
            json!({
                "message": format!(
                    "Your last message never reached Claude Code on {server} — its session there ended first. Send it again."
                ),
            }),
        );
        self.assembler.forget_sends(&lost);
    }

    /// The session is ending with controls still held for a link that never came back: the
    /// user was told they would be sent — say they were not. A setting among them showed its
    /// new value at once, a value the server never got: it is put back to what the server
    /// last had (the conversation's own record keeps the user's choice for its next start).
    fn report_unsent(&mut self, server: &str) {
        let held: Vec<SessionCommand> = std::mem::take(&mut self.after_replay)
            .into_iter()
            .chain(std::mem::take(&mut self.queued))
            .collect();
        let mut what: Vec<&'static str> = Vec::new();
        for cmd in &held {
            if let Some(label) = self.held_label(cmd).filter(|l| !what.contains(l)) {
                what.push(label);
            }
        }
        let base = std::mem::take(&mut self.held_base);
        let is_held = |f: fn(&SessionCommand) -> bool| held.iter().any(f);
        let reverted = self.assembler.restore_controls(
            base.permission_mode.filter(|_| is_held(|c| matches!(c, SessionCommand::SetPermissionMode(_)))),
            base.model.filter(|_| is_held(|c| matches!(c, SessionCommand::SetModel(_)))),
            base.effort.filter(|_| is_held(|c| matches!(c, SessionCommand::SetEffortLevel(_)))),
            base.ultracode.filter(|_| is_held(|c| matches!(c, SessionCommand::SetUltracode(_)))),
        );
        let put_back = reverted.is_some();
        if let Some(ev) = reverted {
            self.emit(ev);
        }
        if !what.is_empty() {
            let shown = if put_back {
                " The conversation shows the settings the server last had."
            } else {
                ""
            };
            self.emit_error_notice(
                "send_failed",
                json!({ "message": format!(
                    "Not sent — the session ended before the link to {server} came back: {}.{shown}",
                    what.join("; ")
                ) }),
            );
        }
    }

    /// See [`SessionEvent::DaemonConversation`].
    fn emit_daemon_conversation(&self, conversation: &str) {
        self.emit(SessionEvent::DaemonConversation { conversation: conversation.to_string() });
    }

    /// Whether a permission switch (a pick, or a re-assert) awaits its ack — which then
    /// speaks for the process more recently than anything else in flight.
    fn permission_switch_in_flight(&self) -> bool {
        self.pending_control
            .values()
            .any(|k| matches!(k, PendingControl::SetPermissionMode(_) | PendingControl::ReassertPermissionMode(_)))
    }

    /// The mode a reconnect's argv carries, should the daemon have to start a fresh
    /// process for it: the composer's CURRENT one (not the first spawn's), gated like any
    /// spawn's. `None` when nothing was ever asked (the spawn's own value then stands).
    fn permission_mode_for_respawn(&self, allow_bypass: bool) -> Option<String> {
        self.requested_permission
            .as_deref()
            .map(|m| control::permission_mode_for_spawn(m, allow_bypass).to_string())
    }

    /// The `initialize` ack says what mode the process RUNS in (`None`: a CLI that does
    /// not report it). For a REMOTE attach that re-joined a running process this is the
    /// first word of truth — it may be a phone's process, in another mode. Shown at once
    /// (unless a pick is in flight: its ack is newer), then a remote process is moved to
    /// the composer's mode if it differs. Locally the spawn flag already is that mode.
    fn on_initialize_permission(&mut self, live: Option<String>) {
        let pick_in_flight = self.permission_switch_in_flight();
        // Only this actor's first handshake (a restarted process's redone one starts from
        // the argv this actor gave it), and never over a pick the user just made.
        let adopt = std::mem::take(&mut self.adopt_live_permission) && !pick_in_flight;
        if let Some(live) = live.as_deref() {
            // A process running in bypass can switch back to it: it was launched able to.
            if live == PermissionMode::BypassPermissions.as_wire() && self.assembler.bypass_available() != Some(true) {
                let ev = self.assembler.set_bypass_available(Some(true));
                self.emit(ev);
            }
            if let Some(ev) = self.assembler.observe_permission_mode(live, !pick_in_flight) {
                self.emit(ev);
            }
        }
        if pick_in_flight {
            return; // that pick's ack settles it
        }
        if self.remote {
            if !(adopt && self.adopt_live_mode(live.as_deref())) {
                self.reconcile_permission_mode(live.is_none());
            }
        } else {
            self.permission_asserted = true;
        }
    }

    /// This actor's FIRST attach landed: `rejoined` when the process it reached had already run
    /// (see [`Self::rejoined_process`]).
    fn note_first_attach(&mut self, rejoined: bool) {
        self.rejoined_process = rejoined;
    }

    /// See [`Self::adopt_live_permission`]: keep `live`, the mode the re-joined process runs
    /// in, as this session's own — shown with the "control changed" baseline re-based (the
    /// next turn's report of it announces nothing), and settled for the record. Whether it
    /// was adopted: not when it is unknown, already the asked mode (nothing to adopt), or
    /// when bypass is on either side. Nor when the mode is the CLI's doing rather than another
    /// client's: a process cold-started for this actor runs this actor's own argv (see
    /// [`Self::rejoined_process`]), and `default` where `auto` was asked is the CLI's fallback
    /// for a model without auto — asked again, its refusal says why, and the record keeps the
    /// user's auto for a model that has it (the price: a switch to `default` made from the
    /// phone is moved back to auto, as any mode was before).
    fn adopt_live_mode(&mut self, live: Option<&str>) -> bool {
        let bypass = PermissionMode::BypassPermissions.as_wire();
        let Some(live) = live.filter(|l| PermissionMode::from_wire(l).is_some()) else {
            return false;
        };
        let requested = self.requested_permission.as_deref();
        if !self.rejoined_process || live == bypass || requested == Some(bypass) || requested == Some(live) {
            return false;
        }
        if requested == Some(PermissionMode::Auto.as_wire()) && live == PermissionMode::Default.as_wire() {
            return false;
        }
        let ev = self.assembler.adopt_confirmed_permission_mode();
        self.emit(ev);
        self.requested_permission = Some(live.to_string());
        self.permission_asserted = true;
        self.settle_permission();
        true
    }

    /// The mode this REMOTE session asks for holds on its process — confirmed by it, or
    /// followed from it: offered to the conversation's record (see
    /// [`SessionEvent::PermissionModeSettled`]). Locally the spawn flag is the record already.
    /// Only a mode this build knows: the record is what a later spawn's argv carries.
    fn settle_permission(&self) {
        let known = self.requested_permission.as_deref().filter(|m| PermissionMode::from_wire(m).is_some());
        if let Some(mode) = known.filter(|_| self.remote) {
            self.emit(SessionEvent::PermissionModeSettled { mode: mode.to_string() });
        }
    }

    /// A REMOTE `fd_attach`: record whether this process can run bypass (a daemon that
    /// says so), and on a RE-attach make sure the composer's mode is back on the process — a
    /// new process (the daemon restarted it: another epoch) has to be told, and on the same
    /// one only a pick lost with the dead link needs re-sending. That is normally done
    /// already: the outage's end re-asserts it ahead of the held messages
    /// ([`Self::settle_unanswered_requests`]); here only what that left — never into a link
    /// that closed again (the outage is still on), nor while a redone handshake is in flight
    /// (its ack reconciles), nor a second time. The FIRST attach waits for the `initialize`
    /// ack instead, which says what the process runs in.
    fn on_remote_attach(&mut self, bypass_available: Option<bool>, reattach: bool, new_process: bool) {
        // What we learned about a previous process does not carry over to a new one.
        let known = bypass_available.or(if new_process { None } else { self.assembler.bypass_available() });
        if known != self.assembler.bypass_available() {
            let ev = self.assembler.set_bypass_available(known);
            self.emit(ev);
        }
        if !reattach || self.outage.is_some() || self.init_request_id.is_some() {
            return;
        }
        if new_process {
            self.permission_asserted = false;
        }
        if !self.permission_switch_in_flight() {
            self.reconcile_permission_mode(new_process);
        }
    }

    /// Move a REMOTE process to the composer's mode when the CLI last reported another
    /// one. Not optimistic: the display keeps the reported mode until the CLI confirms the
    /// switch — or refuses it, which is then explained (see
    /// [`Self::permission_switch_refused`]). `force` when the live mode is not known (a CLI
    /// that does not report it, a fresh process): ask anyway, the ack is the truth.
    fn reconcile_permission_mode(&mut self, force: bool) {
        let Some(requested) = self.requested_permission.as_deref().and_then(PermissionMode::from_wire) else {
            self.permission_asserted = true;
            return;
        };
        if !force && self.assembler.confirmed_permission_mode() == Some(requested.as_wire()) {
            self.permission_asserted = true;
            self.settle_permission();
            return;
        }
        // A write that fails (the link just died) is surfaced by `send_tracked`; the next
        // attach re-asserts anyway.
        self.send_tracked(PendingControl::ReassertPermissionMode(requested), |rid| {
            control::set_permission_mode_request(rid, requested)
        });
    }

    /// A mode the CLI reported on its own (`system/init` each turn, `system/status` on a
    /// change). Once the composer's mode holds on this process, that is the session's own
    /// evolution — the agent entering plan mode, a plan approval leaving it — and becomes
    /// what a later reattach re-asserts. Before that it is a re-joined process's replayed
    /// past, which must not override the composer.
    fn note_reported_permission_mode(&mut self, mode: String) {
        if self.permission_asserted
            && !self.permission_switch_in_flight()
            && self.requested_permission.as_deref() != Some(mode.as_str())
        {
            self.requested_permission = Some(mode);
            self.settle_permission();
        }
    }

    /// A permission switch was REFUSED. The display goes back to the mode the process is
    /// really in (a pick had moved it optimistically), the refusal is explained — in our
    /// words when the process simply cannot run bypass, which the composer then says too —
    /// and the session stops asking for it: a reattach must not refuse it all over again.
    fn permission_switch_refused(&mut self, kind: PendingControl, mode: PermissionMode, detail: &str) {
        let locked = mode == PermissionMode::BypassPermissions && control::is_bypass_unlock_refusal(detail);
        if locked {
            let ev = self.assembler.set_bypass_available(Some(false));
            self.emit(ev);
        }
        self.emit_control_error(kind, if locked { BYPASS_LOCKED } else { detail });
        let ev = self.assembler.revert_permission_mode();
        self.emit(ev);
        if !self.permission_switch_in_flight() {
            self.requested_permission = self.assembler.confirmed_permission_mode().map(str::to_string);
        }
        self.permission_asserted = true;
    }

    /// Queue an outbound line. Returns `false` if the writer channel is closed (the
    /// process is gone but the actor hasn't observed it yet) so user-facing callers
    /// can surface "not delivered" instead of dropping it silently.
    fn send(&self, line: Value) -> bool {
        if self.outbound.send(line).is_err() {
            eprintln!("[session {}] outbound channel closed; dropped a line", self.id);
            return false;
        }
        true
    }

    fn next_request_id(&mut self) -> String {
        self.next_req += 1;
        format!("tosse-{}", self.next_req)
    }

    /// Send an outbound control request and remember what it was, so its ack can be
    /// routed (read-back / error) instead of silently dropped. `make` builds the
    /// wire line from the allocated `request_id`. Returns whether it went out.
    fn send_tracked(&mut self, kind: PendingControl, make: impl FnOnce(&str) -> Value) -> bool {
        self.send_tracked_id(kind, make).is_some()
    }

    /// [`Self::send_tracked`], handing back the `request_id` it went out under (`None` when it
    /// did not go out) — for a caller that keeps what it asked by that id.
    fn send_tracked_id(&mut self, kind: PendingControl, make: impl FnOnce(&str) -> Value) -> Option<String> {
        let rid = self.next_request_id();
        let line = make(&rid);
        // Only track the ack if the line actually went out. If the outbound channel
        // is closed (process gone, not yet observed), surface it as a control error
        // instead of silently dropping the request and leaking a pending entry that
        // will never be acked — same "no silent failure" guard as SendUser.
        if self.send(line) {
            self.pending_control.insert(rid.clone(), kind);
            Some(rid)
        } else {
            self.emit_control_error(kind, "session closed: the request could not be sent");
            None
        }
    }

    /// Query the session's live applied settings (model/effort/ultracode). The ack
    /// is the authoritative read-back — the ONLY reliable source of the effort level
    /// (absent from system/init) and proof a change really landed.
    ///
    /// Skipped while a model switch is pending: the CLI answers `get_settings` at once
    /// but applies `set_model` later, so the answer would describe the model being
    /// switched AWAY from. The switch's own ack re-reads (see `on_control_response`),
    /// which also covers whatever change asked for this read-back in the meantime.
    fn refresh_settings(&mut self) {
        if self.assembler.model_switch_in_flight() {
            return;
        }
        self.send_tracked(PendingControl::GetSettings, control::get_settings_request);
    }

    /// Surface a control-request failure as a visible notice — never a silent error.
    fn emit_control_error(&self, kind: PendingControl, detail: &str) {
        self.emit(SessionEvent::Item(ConversationItem::Notice {
            subtype: "control_error".to_string(),
            detail: serde_json::json!({ "control": kind.label(), "message": detail }),
        }));
    }

    /// Surface ANY error as a visible timeline notice — the single core-side entry
    /// point for the "zero silent error" contract. `subtype` selects the heading the
    /// UI renders (`process_exited` / `send_failed` / `protocol_error` / `error`);
    /// `detail` carries `message` (+ optional `detail`/`stderr`/`exit_code`).
    fn emit_error_notice(&self, subtype: &str, detail: Value) {
        self.emit(SessionEvent::Item(ConversationItem::Notice {
            subtype: subtype.to_string(),
            detail,
        }));
    }

    /// A REMOTE session's event on its way to the webview (see [`EmitGuard`]). Every event the
    /// server's stream feeds is fitted to the guard's cap ([`MAX_REMOTE_EVENT_BYTES`] of JSON;
    /// a title or a summary to [`assembler::MAX_TEXT_BYTES`], as it becomes the conversation's
    /// name) by [`fitted`], the first cut said once, naming the server. One that cannot be made
    /// to fit is never sent as it is: an item is replaced by a notice saying so; a permission
    /// prompt goes out without its server-sent details (the CLI waits on its answer, and an
    /// answer uses the prompt as this core keeps it); anything else is left out with a notice.
    /// Every event's size is counted for [`EmitPacer`]. State and task events are bounded where
    /// they are built (the assembler). `None`: nothing to send.
    fn guarded(&self, guard: &EmitGuard, ev: SessionEvent) -> Option<SessionEvent> {
        let cap = guard.cap;
        let text_cap = cap.min(assembler::MAX_TEXT_BYTES);
        let mut cut = 0;
        // What a payload that cannot be made to fit was, and its size.
        let mut left_out: Option<(&str, usize)> = None;
        let (ev, what) = match ev {
            SessionEvent::Item(item) => match fit_into(item, cap, &mut cut) {
                Ok(item) => (Some(SessionEvent::Item(item)), "a message"),
                // In the message's place, the thread says what is missing.
                Err(size) => (
                    Some(SessionEvent::Item(ConversationItem::Notice {
                        subtype: "protocol_error".to_string(),
                        detail: json!({ "message": format!(
                            "{} sent a message too large to show ({}), even cut short: it was left out.",
                            guard.server,
                            fmt_size(size),
                        ) }),
                    })),
                    "a message",
                ),
            },
            SessionEvent::Permission(request) => {
                let request = match fitted(&request, cap) {
                    Fit::Whole => request,
                    Fit::Cut(fit, bytes) => {
                        cut += bytes;
                        fit
                    }
                    Fit::TooLarge(size) => {
                        self.emit_error_notice(
                            "protocol_error",
                            json!({ "message": format!(
                                "{} sent a permission request too large to show ({}): it is shown without \
                                 its details. Deny it unless you know what it does.",
                                guard.server,
                                fmt_size(size),
                            ) }),
                        );
                        let bare = PermissionRequestPayload {
                            input: json!({}),
                            suggestions: Value::Null,
                            decision_reason: Value::Null,
                            ..request
                        };
                        match fitted(&bare, cap) {
                            Fit::Cut(fit, bytes) => {
                                cut += bytes;
                                fit
                            }
                            Fit::Whole | Fit::TooLarge(_) => bare,
                        }
                    }
                };
                (Some(SessionEvent::Permission(request)), "a permission request")
            }
            SessionEvent::PromptSuggestion { suggestion } => match fit_into(suggestion, cap, &mut cut) {
                Ok(suggestion) => (Some(SessionEvent::PromptSuggestion { suggestion }), "a suggestion"),
                Err(size) => {
                    left_out = Some(("a suggestion", size));
                    (None, "a suggestion")
                }
            },
            SessionEvent::Title { title, seq } => match fit_into(title, text_cap, &mut cut) {
                Ok(title) => (Some(SessionEvent::Title { title, seq }), "a title"),
                Err(size) => {
                    left_out = Some(("a title", size));
                    (None, "a title")
                }
            },
            SessionEvent::Summary { summary, seq } => match fit_into(summary, text_cap, &mut cut) {
                Ok(summary) => (Some(SessionEvent::Summary { summary, seq }), "a summary"),
                Err(size) => {
                    left_out = Some(("a summary", size));
                    (None, "a summary")
                }
            },
            SessionEvent::Commands(commands) => match fit_into(commands, cap, &mut cut) {
                Ok(commands) => (Some(SessionEvent::Commands(commands)), "the list of slash commands"),
                Err(size) => {
                    left_out = Some(("the list of slash commands", size));
                    (None, "the list of slash commands")
                }
            },
            SessionEvent::WorkflowProgress(progress) => match fit_into(progress, cap, &mut cut) {
                Ok(progress) => (Some(SessionEvent::WorkflowProgress(progress)), "a workflow's progress"),
                Err(size) => {
                    left_out = Some(("a workflow's progress", size));
                    (None, "a workflow's progress")
                }
            },
            other => (Some(other), ""),
        };
        if let Some((what, size)) = left_out {
            self.emit_error_notice(
                "protocol_error",
                json!({ "message": format!(
                    "{} sent {what} too large to show ({}), even cut short: it was left out.",
                    guard.server,
                    fmt_size(size),
                ) }),
            );
        }
        if let Some(ev) = &ev {
            guard.count(match ev {
                SessionEvent::State(s) => json_size(s),
                SessionEvent::Item(i) => json_size(i),
                SessionEvent::Permission(p) => json_size(p),
                SessionEvent::Task(t) => json_size(t),
                SessionEvent::WorkflowProgress(p) => json_size(p),
                SessionEvent::Commands(c) => json_size(c),
                SessionEvent::PromptSuggestion { suggestion } => suggestion.len(),
                SessionEvent::Title { title, .. } => title.len(),
                SessionEvent::Summary { summary, .. } => summary.len(),
                _ => 0,
            });
        }
        if cut > 0 && !guard.cut_said.swap(true, std::sync::atomic::Ordering::Relaxed) {
            self.emit_error_notice(
                "protocol_error",
                json!({ "message": format!(
                    "{} from {} were cut from {what} too large to show: its longest texts were cut short, \
                     ending with \"{}\", and when that was not enough its last entries were left out. \
                     Anything else that large from it is cut the same way.",
                    fmt_size(cut),
                    guard.server,
                    assembler::TRUNCATED_MARK,
                ) }),
            );
        }
        ev
    }

    /// The `claude` process died without us asking. Emit a `process_exited` notice that
    /// explains it — exit code / signal, the reader/writer failure that preceded it,
    /// and the tail of stderr — so an unexpected crash (OOM, auth failure, panic) is
    /// visible in the conversation instead of the agent merely "stopping".
    fn emit_process_exit(
        &self,
        status: Option<ExitStatus>,
        reader_err: Option<String>,
        writer_err: Option<String>,
        stderr_tail: Vec<String>,
    ) {
        let message = describe_exit(status);
        let mut parts: Vec<String> = Vec::new();
        if let Some(r) = reader_err {
            parts.push(format!("stream interrupted: {r}"));
        }
        if let Some(w) = writer_err {
            parts.push(format!("write interrupted: {w}"));
        }
        if let Some(code) = status.and_then(|s| s.code()) {
            parts.push(format!("exit code: {code}"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            if let Some(sig) = status.and_then(|s| s.signal()) {
                parts.push(format!("signal: {sig}"));
            }
        }
        if !stderr_tail.is_empty() {
            parts.push(format!("stderr:\n{}", stderr_tail.join("\n")));
        }
        let detail = if parts.is_empty() {
            Value::Null
        } else {
            Value::String(parts.join("\n\n"))
        };
        self.emit_error_notice(
            "process_exited",
            json!({ "message": message, "detail": detail }),
        );
    }

    /// State event carrying whether ANY permission prompt is still outstanding.
    ///
    /// The CLI checks permissions for parallel tool calls concurrently, so several
    /// `can_use_tool` requests can be in flight at once and `self.pending` is the
    /// only truth. Every site that resolves ONE prompt must go through this rather
    /// than hardcoding `false`: the flag drives the Flight Deck card, the fleet
    /// readout and the attention ping, so clearing it early makes a still-blocked
    /// agent look free and suppresses the notification for the prompts left over.
    fn awaiting_permission_event(&mut self) -> SessionEvent {
        let awaiting = self.awaiting();
        self.assembler.set_awaiting_permission(awaiting)
    }

    /// Is a prompt still waiting on the USER? One already answered while the link was down
    /// is not ([`PendingPermission::answer_queued`]): its answer is on its way.
    fn awaiting(&self) -> bool {
        self.pending.values().any(|p| !p.answer_queued)
    }

    fn emit(&self, ev: SessionEvent) {
        let ev = match &self.emit_guard {
            Some(guard) => match self.guarded(guard, ev) {
                Some(ev) => ev,
                None => return,
            },
            None => ev,
        };
        match ev {
            SessionEvent::State(mut s) => {
                // During a reattach replay the front sees `replaying` and the `busy` it
                // already had: the replayed turns' own busy edges are history, and the
                // true value lands once, with the replay's end (`end_attach_replay`). A
                // session that ENDED says so plainly (it is no longer replaying anything).
                let replaying = match (&self.replay, &self.history_carry) {
                    (Some(replay), _) => Some((replay.shown_busy, replay.history)),
                    (None, Some(carry)) => Some((carry.shown_busy, true)),
                    (None, None) => None,
                };
                if let Some((shown_busy, history)) = replaying.filter(|_| !s.ended) {
                    s.busy = shown_busy;
                    s.replaying = true;
                    s.replaying_history = history;
                }
                self.emitter.emit_state(&self.id, &s)
            }
            SessionEvent::Item(i) if self.emitting_replay => self.emitter.emit_replayed_item(&self.id, &i),
            SessionEvent::Item(i) => self.emitter.emit_item(&self.id, &i),
            // A replayed suggestion predicts the reply to a turn long past.
            SessionEvent::PromptSuggestion { .. } if self.emitting_replay => {}
            // A bridge health line from the daemon's WHOLE history: it may predate what the
            // front knows of the bridge (an enable whose answer the ring never held), and a
            // long-resolved failure must not repaint the chip red or re-add its error. Lines
            // of a replay of what we MISSED (a reconnect) are news, and go out — so are those
            // of a whole-history replay past what an earlier actor already showed (`news`).
            SessionEvent::RemoteControl(_)
                if self.emitting_replay && self.replay.as_ref().is_some_and(|r| r.history && !r.news) => {}
            SessionEvent::Permission(p) => self.emitter.emit_permission(&self.id, &p),
            SessionEvent::PermissionResolved(r) => {
                self.emitter.emit_permission_resolved(&self.id, &r)
            }
            SessionEvent::Commands(c) => self.emitter.emit_commands(&self.id, &c),
            SessionEvent::Task(t) => self.emitter.emit_task(&self.id, &t),
            SessionEvent::WorkflowProgress(p) => self.emitter.emit_workflow_progress(&self.id, &p),
            SessionEvent::Title { title, seq } => self.emitter.emit_title(&self.id, &title, seq),
            SessionEvent::Summary { summary, seq } => {
                self.emitter.emit_summary(&self.id, &summary, seq)
            }
            SessionEvent::RemoteControl(s) => self.emitter.emit_remote_control(&self.id, &s),
            SessionEvent::PreferredHostChanged { machine_id, host } => {
                self.emitter.emit_preferred_host(&self.id, &machine_id, &host)
            }
            SessionEvent::PromptSuggestion { suggestion } => {
                self.emitter.emit_prompt_suggestion(&self.id, &suggestion)
            }
            SessionEvent::DaemonConversation { conversation } => {
                self.emitter.emit_daemon_conversation(&self.id, &conversation)
            }
            SessionEvent::PermissionModeSettled { mode } => self.emitter.emit_permission_settled(&self.id, &mode),
        }
    }

    /// A6: see [`SessionEvent::PreferredHostChanged`]. Thin wrapper so `run_actor`'s
    /// reconnect loop (the only caller) reads like its sibling `emit_error_notice`.
    fn emit_preferred_host(&self, machine_id: &str, host: &str) {
        self.emit(SessionEvent::PreferredHostChanged {
            machine_id: machine_id.to_string(),
            host: host.to_string(),
        });
    }

    /// Initialize handshake at startup (spec §4.4). We do NOT block on it, but we
    /// remember its `request_id` so the matching `control_response` — which carries
    /// the session's slash commands — is harvested when it arrives. We then restore
    /// ultracode if needed and read the live settings back so the UI reflects the
    /// real spawn state (the effort level is absent from system/init).
    fn initialize(&mut self) {
        let rid = self.next_request_id();
        self.init_request_id = Some(rid.clone());
        // Advertise the in-process app-control MCP server when this session got
        // the hub — the CLI then drives the MCP handshake through `mcp_message`.
        // Never for a REMOTE session: there `flightdeckd` hosts the server (it adds it
        // to this very `initialize` on the way in, attach flag `--supports-agent-tools`)
        // and relays the tool calls here while we are attached. Announced by us, an
        // older daemon — which could not answer a call while we are gone — would leave
        // it hanging on the server.
        let sdk_servers: &[&str] = if self.appmcp.is_some() && !self.remote {
            &[crate::appmcp::SDK_SERVER_NAME]
        } else {
            &[]
        };
        self.send(control::session_initialize_request(&rid, sdk_servers, self.prompt_suggestions));
        // The `--effort` spawn flag set the effort LEVEL; if this conversation was
        // running ultracode, re-enable its own flag (it has no spawn flag).
        if self.restore_ultracode {
            self.ultracode_verdict_pending = self.send_tracked(PendingControl::SetUltracode, |rid| {
                control::set_ultracode_request(rid, true)
            });
        }
        // The conversation's own overrides live in the process's flag layer — gone with
        // the previous process, so put them back before the first turn can run. Written
        // right after `initialize` on the same stdin, ahead of any user message. Plugins
        // were loaded at startup, so a plugin override also needs a reload to bite.
        if let Some(overrides) = self.restore_session_overrides.clone() {
            self.send_tracked(PendingControl::SessionOverrides, |rid| {
                control::session_overrides_request(rid, &overrides)
            });
            if !overrides.enabled_plugins.is_empty() {
                self.send_tracked(PendingControl::ReloadPlugins, control::reload_plugins_request);
            }
        }
        // Read the applied settings back so effort + ultracode (and the resolved
        // model id) reflect reality, not just the optimistic seed.
        self.refresh_settings();
    }

    /// Emit a terminal state event (the session has ended, for `reason`).
    fn emit_ended(&mut self, reason: SessionEndReason, detail: Option<String>) {
        let ev = self.assembler.set_ended(reason, detail);
        self.emit(ev);
    }

    fn on_message(&mut self, msg: CliMessage) {
        match msg {
            // Outbound control acks. The `initialize` ack carries the session's
            // slash commands; the rest are correlated by `request_id` so a
            // get_settings read-back is applied and any rejection is surfaced.
            CliMessage::ControlResponse(v) => self.on_control_response(v),
            CliMessage::ControlRequest(v) => self.on_control_request(v),
            CliMessage::ControlCancelRequest { request_id } => {
                if self.pending.remove(&request_id).is_some() {
                    // Tell the front the card is gone: it prunes `pendingPermissions`
                    // only when the USER answers, so without this a cancelled prompt
                    // stays on screen, clickable and answering nothing.
                    self.emit(SessionEvent::PermissionResolved(PermissionResolvedPayload {
                        request_id,
                    }));
                    let ev = self.awaiting_permission_event();
                    self.emit(ev);
                }
            }
            other => {
                let reported = match &other {
                    CliMessage::System(SystemMsg::Init(init)) => init.permission_mode.clone(),
                    CliMessage::System(SystemMsg::Status { permission_mode, .. }) => permission_mode.clone(),
                    _ => None,
                };
                // A mode far longer than any real one is no report (a remote session's
                // assembler leaves it out of the state too; locally it names no mode either).
                let reported = reported.filter(|m| m.len() <= super::assembler::MAX_TOKEN_BYTES);
                for ev in self.assembler.ingest(&other) {
                    self.emit(ev);
                }
                if let Some(mode) = reported {
                    self.note_reported_permission_mode(mode);
                }
            }
        }
        // A value a control response carried that the state could not keep whole (see
        // `Assembler::take_oversized_notice`) — said like one from the stream.
        if let Some(notice) = self.assembler.take_oversized_notice() {
            self.emit(notice);
        }
        self.refresh_context_usage();
    }

    /// Ask Claude Code for its own reading of the context (`get_context_usage`) once a turn
    /// has ended or the conversation was compacted — the ring then divides by the window the
    /// CLI compacts against, not the model's (see `Assembler::apply_cli_context_usage`). One
    /// query at a time: what comes due while one is out is asked on its answer (this runs
    /// after every line, that answer included).
    fn refresh_context_usage(&mut self) {
        if self.context_query.is_some() {
            return;
        }
        let Some(asked_at) = self.assembler.take_context_refresh() else { return };
        if self.context_query_failures >= MAX_CONTEXT_QUERY_FAILURES {
            return;
        }
        let rid = self.next_request_id();
        if self.send(control::get_context_usage_request(&rid)) {
            self.context_query = Some((rid, asked_at));
        }
    }

    /// Handle an outbound-request acknowledgement (spec §4.1, keyed on the nested
    /// `response.request_id`). Three cases:
    ///   - the one-shot `initialize` ack → harvest the slash commands (spec §4.4);
    ///   - a tracked control request → apply its read-back / confirm, or surface a
    ///     rejection (never a silent failure);
    ///   - anything else → an unmatched ack we ignore.
    fn on_control_response(&mut self, v: Value) {
        let Some(resp) = control::parse_control_response(&v) else {
            // A control_response with no nested request_id — we can't route it. Rare,
            // internal; log (not a thread notice) so protocol drift is diagnosable.
            eprintln!("[session {}] unparseable control_response (no request_id)", self.id);
            return;
        };
        // Claude Code's reading of the context, asked by `refresh_context_usage`. Not a
        // thread notice when refused: the ring keeps the model's window (the reading it had
        // before this query existed) — logged so a drifting CLI is diagnosable.
        if self.context_query.as_ref().is_some_and(|(rid, _)| *rid == resp.request_id) {
            let asked_at = self.context_query.take().map_or(0, |(_, at)| at);
            if !resp.ok {
                self.context_query_failures = self.context_query_failures.saturating_add(1);
                eprintln!(
                    "[session {}] get_context_usage refused ({}/{MAX_CONTEXT_QUERY_FAILURES}): {}",
                    self.id,
                    self.context_query_failures,
                    resp.error.as_deref().unwrap_or("no reason given")
                );
            } else if let Some(usage) = control::parse_context_usage(&v) {
                self.context_query_failures = 0;
                if let Some(ev) = self.assembler.apply_cli_context_usage(&usage, asked_at) {
                    self.emit(ev);
                }
            } else {
                eprintln!("[session {}] get_context_usage answered without a usable window", self.id);
            }
            return;
        }
        // An `mcp_status` reply we are awaiting: fulfill its channel and stop. A
        // rejection (resp.ok == false) is surfaced as Err — NOT swallowed into an
        // empty "success" list (which would be indiscernible from a real no-MCP
        // session). Ignore a closed receiver (caller gave up / timed out).
        if let Some(reply) = self.pending_mcp.remove(&resp.request_id) {
            let result = if resp.ok {
                Ok(control::parse_mcp_status(&v))
            } else {
                Err(resp
                    .error
                    .clone()
                    .unwrap_or_else(|| "mcp_status request rejected".to_string()))
            };
            let _ = reply.send(result);
            return;
        }
        // A generic query reply (`list_models`, `get_usage`, `rewind_files`, …): hand
        // the WHOLE line back so the caller parses it with its own typed parser. A
        // rejection becomes `Err(message)` — never an empty success, which would be
        // indiscernible from a genuinely empty answer.
        if let Some(reply) = self.pending_query.remove(&resp.request_id) {
            // A cancel the CLI confirmed: that message will never be echoed (see
            // `pending_cancels`). Settled here, on the answer itself, not by the caller later —
            // a link dropping in between must not leave it counted as a lost send.
            if let Some(uuid) = self.pending_cancels.remove(&resp.request_id) {
                if resp.ok && control::parse_cancel_async_message(&v) {
                    self.assembler.forget_sends(std::iter::once(&uuid));
                }
            }
            let result = if resp.ok {
                Ok(v.clone())
            } else {
                Err(resp
                    .error
                    .clone()
                    .unwrap_or_else(|| "control request rejected".to_string()))
            };
            let _ = reply.send(result);
            return;
        }
        // An `mcp_authenticate` reply: fulfill with the parsed authUrl. A rejection
        // (resp.error) is carried INSIDE the result (surfaced in the UI), not as a
        // timeline control error — auth failures are expected and actionable there.
        if let Some(reply) = self.pending_mcp_auth.remove(&resp.request_id) {
            let _ = reply.send(control::parse_mcp_authenticate(&v, resp.error.as_deref()));
            return;
        }
        // A `remote_control` reply: parse the ack into a bridge state (connected +
        // session_url / disconnected / error) and fulfill the caller's oneshot. A
        // rejection (resp.error) is carried INSIDE the state (surfaced on the toggle),
        // not as a timeline control error — a refused bridge is expected/actionable.
        if let Some((enabled, reply)) = self.pending_remote_control.remove(&resp.request_id) {
            let _ = reply.send(control::parse_remote_control(&v, enabled, resp.error.as_deref()));
            return;
        }
        // The initialize handshake completes exactly once.
        if Some(resp.request_id.as_str()) == self.init_request_id.as_deref() {
            self.init_request_id = None;
            if let Some(commands) = control::parse_initialize_commands(&v) {
                self.emit(SessionEvent::Commands(commands));
            }
            // The sub-agents are known from spawn (unlike plugins and skills, which wait for
            // the first turn's `system/init`): a remote session's panel can list them at once.
            if let Some(agents) = control::parse_response_agents(&v) {
                let ev = self.assembler.set_loaded_agents(agents);
                self.emit(ev);
            }
            self.on_initialize_permission(control::parse_initialize_permission_mode(&v));
            return;
        }
        let Some(kind) = self.pending_control.remove(&resp.request_id) else {
            // An ack we did not track (or already consumed). Benign in the common
            // case; log it so a control command that silently never completes is
            // diagnosable instead of vanishing.
            eprintln!(
                "[session {}] control_response for an untracked request '{}'",
                self.id, resp.request_id
            );
            return;
        };
        // Answered: nothing of it is left to re-ask or re-send should the link drop.
        self.pending_text.remove(&resp.request_id);
        self.pending_stops.remove(&resp.request_id);
        // The CLI acks `set_model` only once the switch is applied (or refused) — the
        // first moment a read-back can describe the model we asked for. Both paths below
        // then re-read, deferred again if another switch is still pending.
        if matches!(kind, PendingControl::SetModel) {
            self.assembler.end_model_switch();
        }
        if !resp.ok {
            // Title generation is cosmetic and has an optimistic placeholder as its
            // fallback, so a rejection here is logged but NOT surfaced as a timeline
            // error (and triggers no settings re-read) — unlike model/effort/mode.
            if matches!(kind, PendingControl::GenerateTitle(_) | PendingControl::GenerateSummary(_)) {
                eprintln!(
                    "[session {}] generate_session_title rejected: {}",
                    self.id,
                    resp.error.as_deref().unwrap_or("(no error)")
                );
                return;
            }
            // A rejection (invalid model, unsupported mode/effort, …) must be
            // visible. Then re-read the truth so the indicator never lies.
            let detail = resp.error.as_deref().unwrap_or("control request rejected");
            match kind {
                // `get_settings` carries no permission mode: put the display back here.
                PendingControl::SetPermissionMode(mode) | PendingControl::ReassertPermissionMode(mode) => {
                    self.permission_switch_refused(kind, mode, detail)
                }
                _ => self.emit_control_error(kind, detail),
            }
            if !matches!(kind, PendingControl::GetSettings) {
                self.refresh_settings();
            }
            return;
        }
        match kind {
            // The authoritative read-back: model + effort + ultracode, live. Emits the
            // state PLUS a "control changed" notice for whatever actually moved.
            PendingControl::GetSettings => {
                // Answered before a model switch that is still pending: it describes the
                // session BEFORE the switch — the old model, and the effort / ultracode
                // the CLI derives for it. Applying it put the old model back in the
                // picker. Dropped: the switch's ack triggers a fresh read-back.
                if self.assembler.model_switch_in_flight() {
                    return;
                }
                if let Some(applied) = control::parse_get_settings_applied(&v) {
                    // The CLI takes an ultracode request it cannot run without an error;
                    // only this read-back says so. Judged once per request, then cleared.
                    let ultracode_refused = std::mem::take(&mut self.ultracode_verdict_pending)
                        && applied.ultracode_requested == Some(true)
                        && applied.ultracode_available == Some(false);
                    if let Some(requested) = applied.ultracode_requested.or(applied.ultracode) {
                        self.ultracode_requested = requested;
                    }
                    for ev in self.assembler.apply_settings(
                        applied.model,
                        applied.effort,
                        applied.ultracode,
                        applied.ultracode_available,
                    ) {
                        self.emit(ev);
                    }
                    if ultracode_refused {
                        self.emit_control_error(PendingControl::SetUltracode, ULTRACODE_UNAVAILABLE);
                    }
                }
            }
            // The ack echoes the mode the CLI ACTUALLY applied (may differ from the
            // requested one, e.g. a downgrade) — trust it over the optimistic value.
            // Some CLI builds reply with a bare `success` and no `mode`; falling
            // back to the requested mode keeps the confirmed-transition announce
            // from vanishing silently (the four reachable modes are never
            // downgraded, so requested == applied on that path).
            PendingControl::SetPermissionMode(requested) | PendingControl::ReassertPermissionMode(requested) => {
                let mode = control::parse_set_permission_mode_ack(&v)
                    .unwrap_or_else(|| requested.as_wire().to_string());
                for ev in self.assembler.confirm_permission_mode(&mode) {
                    self.emit(ev);
                }
                // The process now runs the composer's mode: from here on, a mode the CLI
                // reports on its own is followed (see `note_reported_permission_mode`). A
                // newer pick still in flight stays the ask — settled by its own ack.
                self.permission_asserted = true;
                if !self.permission_switch_in_flight() {
                    self.requested_permission = Some(mode);
                    self.settle_permission();
                }
            }
            // The generated conversation title, tagged with the `seq` we sent so the UI
            // can drop a stale, out-of-order response. Emit it for the UI to apply
            // (unless the user has set a custom title since). A success ack with no
            // usable title is a no-op — the placeholder / last title stays.
            PendingControl::GenerateTitle(seq) => {
                if let Some(title) = control::parse_generate_session_title(&v) {
                    self.emit(SessionEvent::Title { title, seq });
                }
            }
            // The few-word summary of the last message, tagged with the `seq` we sent so
            // the UI can drop a stale (superseded) response. Same response shape as the
            // title (`response.response.title`). A success ack with no usable text is a
            // no-op — the UI's optimistic truncation stays.
            PendingControl::GenerateSummary(seq) => {
                if let Some(summary) = control::parse_generate_session_title(&v) {
                    self.emit(SessionEvent::Summary { summary, seq });
                }
            }
            // The switch is applied: read the resolved id back, with the effort and
            // ultracode the CLI now derives for the new model.
            PendingControl::SetModel => self.refresh_settings(),
            // The bare success of apply_flag_settings carries no payload; the
            // follow-up get_settings (queued right after) reports the truth — the CLI
            // applies an effort / ultracode change INLINE, before reading the next line.
            // `Interrupt`/`StopTask` acks are bare too — the visible effect arrives via
            // the stream (turn ends / the task's `task_*` lifecycle flips to stopped).
            PendingControl::SetEffort
            | PendingControl::SetUltracode
            | PendingControl::Interrupt
            | PendingControl::StopTask
            | PendingControl::McpToggle
            | PendingControl::McpReconnect
            | PendingControl::McpClearAuth
            | PendingControl::SessionOverrides => {}
            // A hot-reload's ack is NOT bare: it returns the same
            // `response.response.commands` catalogue as `initialize`, freshly rescanned
            // (a plugin's skills appear/disappear here). Harvesting it means the `/`
            // menu is correct the moment the reload lands, without a second round trip.
            PendingControl::ReloadPlugins => {
                if let Some(cmds) = control::parse_initialize_commands(&v) {
                    self.emit(SessionEvent::Commands(cmds));
                }
                // Same envelope, fresh plugin and sub-agent lists: the panel's live picture
                // follows the reload without waiting for the next turn's `system/init`
                // (which alone carries the skills — forgotten until then).
                let ev = self.assembler.apply_reload(
                    control::parse_reload_plugins_plugins(&v),
                    control::parse_response_agents(&v),
                );
                self.emit(ev);
            }
        }
    }

    fn on_control_request(&mut self, v: Value) {
        let Some((request_id, parsed)) = control::parse_inbound_control(&v) else {
            // No usable request_id → we can't even send a correlated error back; the
            // CLI may hang. Surface it so a stuck turn is at least explained.
            eprintln!("[session {}] control_request without a usable request_id", self.id);
            self.emit_error_notice("protocol_error", json!({
                "message": "A Claude Code request was unreadable (no identifier) and could not be processed.",
            }));
            return;
        };
        // A known-but-malformed (or otherwise un-typeable) request still gets an
        // error response — otherwise the CLI hangs waiting on us (e.g. a
        // can_use_tool with a missing field would never be answered).
        let body = match parsed {
            Ok(body) => body,
            Err(e) => {
                eprintln!("[session {}] malformed control_request: {e}", self.id);
                self.send(control::control_error_response(&request_id, "malformed control request"));
                // The most likely malformed request is a `can_use_tool` — i.e. a
                // permission prompt the user will never see. Make that visible.
                self.emit_error_notice("protocol_error", json!({
                    "message": "A Claude Code request could not be interpreted (a permission prompt may have been skipped).",
                    "detail": e,
                }));
                return;
            }
        };
        match body {
            InboundControl::CanUseTool(req) => {
                // Dedupe re-delivery of an in-flight prompt — and the daemon's re-send of one
                // whose answer we flushed on this very link (it re-sends before reading it).
                if self.pending.contains_key(&request_id) || self.answered_at_attach.contains(&request_id) {
                    return;
                }
                // Flight Deck's own "Allow" for this tool beats an `ask` rule from Claude
                // Code's settings files: answer it for the user. Only that case — never a
                // prompt the mode, the classifier or a safety check raised, and never a
                // tool that itself demands a human.
                if self.auto_allow.contains(&req.tool_name)
                    && req.decision_reason_type.as_deref() == Some("rule")
                    && !req.requires_user_interaction.unwrap_or(false)
                {
                    self.send(control::permission_allow_response(&request_id, &req.tool_use_id, req.input));
                    return;
                }
                let payload = PermissionRequestPayload {
                    request_id: request_id.clone(),
                    tool_name: req.tool_name,
                    tool_use_id: req.tool_use_id.clone(),
                    input: req.input.clone(),
                    title: req.title,
                    description: req.description,
                    suggestions: req.permission_suggestions,
                    blocked_path: req.blocked_path,
                    decision_reason: req.decision_reason,
                    agent_id: req.agent_id,
                };
                self.pending.insert(
                    request_id,
                    PendingPermission {
                        tool_use_id: req.tool_use_id,
                        input: req.input,
                        elicitation: false,
                        answer_queued: false,
                    },
                );
                let state_ev = self.assembler.set_awaiting_permission(true);
                self.emit(SessionEvent::Permission(payload));
                self.emit(state_ev);
            }
            // An MCP server asks the user for input (a form, or a page to open in the
            // browser). Surfaced on the permission channel under a reserved tool name so
            // every attention surface treats it like a prompt: the agent is blocked until
            // the user answers. Answering an error here — the old behaviour — made the CLI
            // answer `cancel` for them, and the server's tool call failed.
            InboundControl::Elicitation(req) => {
                if self.pending.contains_key(&request_id) || self.answered_at_attach.contains(&request_id) {
                    return;
                }
                let input = req.ui_input();
                let payload = PermissionRequestPayload {
                    request_id: request_id.clone(),
                    tool_name: control::ELICITATION_TOOL_NAME.to_string(),
                    // An elicitation is not tied to a tool_use the CLI names (it sends an
                    // empty one itself): no card in the thread is anchored on it.
                    tool_use_id: String::new(),
                    input: input.clone(),
                    title: req.title,
                    // The server's own subtitle when it gave one, else its message: the
                    // one line the Flight Deck card, the ping and the voice read.
                    description: req.description.or(Some(req.message)).filter(|d| !d.is_empty()),
                    suggestions: Value::Null,
                    blocked_path: None,
                    decision_reason: Value::Null,
                    agent_id: None,
                };
                self.pending.insert(
                    request_id,
                    PendingPermission { tool_use_id: String::new(), input, elicitation: true, answer_queued: false },
                );
                let state_ev = self.assembler.set_awaiting_permission(true);
                self.emit(SessionEvent::Permission(payload));
                self.emit(state_ev);
            }
            // MCP client traffic for an SDK server we host ("flightdeck"): route the
            // JSON-RPC to the app-control hub. Handled on a SPAWNED task, never inline —
            // a tool call round-trips through the front (and `create_conversation` can
            // await a session spawn), and the actor must keep draining the stream
            // meanwhile. The response rides the cloned outbound sender; a notification
            // still gets the `{result:{}, id:0}` ack the CLI expects (see
            // `control::mcp_control_response`).
            InboundControl::McpMessage { server_name, message } => {
                let hub = self
                    .appmcp
                    .clone()
                    .filter(|_| server_name == crate::appmcp::SDK_SERVER_NAME);
                let Some(hub) = hub else {
                    // Unknown server, or the session was spawned without the hub
                    // (toggle off): same error the SDK client raises in that case.
                    self.send(control::control_error_response(
                        &request_id,
                        &format!("SDK MCP server not found: {server_name}"),
                    ));
                    return;
                };
                // A WEAK outbound sender, upgraded only at reply time: a strong
                // clone held for up to the bridge timeout (30s) would keep the
                // writer channel open across `drop(core)` and structurally defeat
                // the graceful EOF rung of the teardown ladder (stdin could never
                // close while a bridged call was in flight). With the weak handle,
                // teardown proceeds normally and a reply that loses the race is
                // simply dropped — the process is gone, nobody is listening.
                let outbound = self.outbound.downgrade();
                let session_id = self.id.clone();
                tokio::spawn(async move {
                    let caller = crate::appmcp::Caller::Session(session_id);
                    let response = hub
                        .handle_mcp(crate::appmcp::Surface::App, &caller, &message)
                        .await
                        .unwrap_or_else(crate::appmcp::router::notification_ack);
                    if let Some(outbound) = outbound.upgrade() {
                        let _ = outbound.send(control::mcp_control_response(&request_id, response));
                    }
                });
            }
            // Hooks / dialogs are not supported yet. Reply with an error so the
            // CLI does not hang waiting on us (spec §4.1/§4.6). These are benign and
            // routine, so they're LOGGED (no longer 100% silent) but not surfaced as a
            // thread error — that would be noise, not signal.
            InboundControl::Unknown => {
                eprintln!("[session {}] unsupported inbound control_request (replied with error)", self.id);
                self.send(control::control_error_response(&request_id, "unsupported control request"));
            }
        }
    }

    fn on_command(&mut self, cmd: SessionCommand) {
        // A REMOTE link that is down holds the user's controls for its return.
        let Some(cmd) = self.hold_while_link_down(cmd) else {
            return;
        };
        match cmd {
            // `controls` is Codex-only (per-turn overrides); the Claude backend pushes
            // each control the moment it changes, so it's ignored here.
            SessionCommand::SendUser { text, images, uuid, .. } => {
                // The uuid was stamped by the caller. It serves two purposes: the
                // `--replay-user-messages` echo of THIS turn is recognised as our own and
                // suppressed (the UI shows it optimistically) — a remote turn carries a
                // uuid we never recorded, so it surfaces live — and it is the handle the
                // UI keeps to cancel this specific message while it is still queued.
                if self.send(transport::user_message_with_images(
                    text.clone(),
                    &images,
                    &uuid,
                )) {
                    self.assembler.note_sent_user_message(&uuid);
                    // Sent during a reattach replay: the turn it starts is NOW, so the held
                    // `busy` follows it (see `emit`).
                    if let Some(replay) = self.replay.as_mut() {
                        replay.shown_busy = true;
                    }
                    let ev = self.assembler.set_busy(true);
                    self.emit(ev);
                } else if let Some(server) = self.outage.as_deref() {
                    // A REMOTE link that is down: the session lives on, on the server — only
                    // the pipe is gone. Not "closed": the user would conclude it was lost.
                    self.emit_error_notice("send_failed", json!({
                        "message": format!(
                            "Your message couldn't be delivered: not connected to {server} right now. \
                             Send it again once the link is back."
                        ),
                    }));
                } else {
                    // The line never reached the (dead) process: say so, instead of
                    // flipping to "busy" for a turn that will never start.
                    self.emit_error_notice("send_failed", json!({
                        "message": "Your message couldn't be delivered to Claude Code: the session closed. Send it again to restart it.",
                    }));
                }
            }
            SessionCommand::AnswerPermission { request_id, decision } => {
                match self.pending.remove(&request_id) {
                    Some(p) => {
                        let line = match decision {
                            decision if p.elicitation => control::elicitation_response(&request_id, decision),
                            PermissionDecision::Allow { updated_input } => control::permission_allow_response(
                                &request_id,
                                &p.tool_use_id,
                                updated_input.unwrap_or(p.input),
                            ),
                            PermissionDecision::Deny { message } => {
                                control::permission_deny_response(&request_id, &p.tool_use_id, &message)
                            }
                        };
                        let delivered = self.send(line);
                        // This prompt is answered, but OTHER prompts may still be
                        // outstanding: the CLI runs permission checks for parallel tool
                        // calls concurrently. Derive the flag from the map instead of
                        // forcing `false`, otherwise answering one of N tells the UI the
                        // agent is free while it is still blocked on the rest.
                        let ev = self.awaiting_permission_event();
                        self.emit(ev);
                        if !delivered {
                            self.emit_error_notice("send_failed", json!({
                                "message": "Your response to the permission prompt couldn't be delivered: the session closed.",
                            }));
                        }
                    }
                    // The prompt is gone (cancelled by the CLI, or already answered), so
                    // the user's click did nothing. Say so in the thread: swallowing it
                    // to stderr leaves them believing they answered something.
                    None => {
                        eprintln!(
                            "[session {}] answer for unknown permission request '{request_id}'",
                            self.id
                        );
                        self.emit_error_notice("permission_error", json!({
                            "message": "That permission prompt is no longer awaiting an answer — Claude Code withdrew it. If it still matters, Claude will ask again.",
                        }));
                    }
                }
            }
            SessionCommand::SetPermissionMode(mode) => {
                // Optimistic for snappy UX; the ack then confirms the mode the CLI really
                // applied, or a refusal puts the display back (`permission_switch_refused`).
                self.requested_permission = Some(mode.as_wire().to_string());
                let ev = self.assembler.set_permission_mode(mode.as_wire());
                self.emit(ev);
                self.send_tracked(PendingControl::SetPermissionMode(mode), |rid| {
                    control::set_permission_mode_request(rid, mode)
                });
            }
            SessionCommand::SetModel(model) => {
                // Optimistic (the alias). NOT read back here: the CLI defers the switch
                // and would answer with the model being replaced. The ack re-reads once
                // the switch is applied (resolved id + effort/ultracode under it).
                self.picked_model = Some(model.clone());
                let ev = self.assembler.set_model(&model);
                self.emit(ev);
                if self.send_tracked(PendingControl::SetModel, |rid| {
                    control::set_model_request(rid, &model)
                }) {
                    self.assembler.begin_model_switch();
                }
            }
            SessionCommand::SetEffortLevel(level) => {
                // The effort alone — ultracode stays as it is. While it's on, the SAME
                // request re-asserts it: an effort move sent alone switches it off.
                self.picked_effort = Some(level.clone());
                let keep_ultracode = self.ultracode_requested;
                self.send_tracked(PendingControl::SetEffort, |rid| {
                    control::set_effort_level_request(rid, &level, keep_ultracode)
                });
                // Optimistic (snappy chip) WITHOUT announcing — the timeline line is
                // emitted by the get_settings read-back below, i.e. the confirmed value.
                let ev = self.assembler.set_effort_optimistic(level);
                self.emit(ev);
                self.refresh_settings();
            }
            SessionCommand::SetUltracode(on) => {
                // The flag alone — the effort is left where it is (CLI >= 2.1.284).
                let sent = self.send_tracked(PendingControl::SetUltracode, |rid| {
                    control::set_ultracode_request(rid, on)
                });
                if sent {
                    self.ultracode_requested = on;
                }
                // Only a switch ON awaits a verdict: the CLI accepts it even where it
                // can't run. Switching off drops any verdict still pending.
                self.ultracode_verdict_pending = on && sent;
                let ev = self.assembler.set_ultracode_optimistic(on);
                self.emit(ev);
                self.refresh_settings();
            }
            SessionCommand::GenerateTitle { description, seq } => {
                // Fire-and-correlate: the ack carries the title, emitted as
                // SessionEvent::Title with this `seq` (see on_control_response). No
                // optimistic state — the UI already shows a placeholder it will replace.
                let sent = self.send_tracked_id(PendingControl::GenerateTitle(seq), |rid| {
                    control::generate_session_title_request(rid, &description)
                });
                // Kept until answered: a reply lost with a dropped link is asked again.
                if let Some(rid) = sent {
                    self.pending_text.insert(rid, description);
                }
            }
            SessionCommand::GenerateSummary { text, seq } => {
                // Same wire as GenerateTitle, fed ONLY the last message; the ack carries
                // the summary, emitted as SessionEvent::Summary with this `seq` (see
                // on_control_response). No optimistic state — the UI shows a truncation
                // it will replace.
                let sent = self.send_tracked_id(PendingControl::GenerateSummary(seq), |rid| {
                    control::generate_summary_request(rid, &text)
                });
                if let Some(rid) = sent {
                    self.pending_text.insert(rid, text);
                }
            }
            SessionCommand::Interrupt => {
                self.send_tracked(PendingControl::Interrupt, control::interrupt_request);
            }
            SessionCommand::StopTask(task_id) => {
                // Fire-and-correlate: the CLI kills the background task and replies with
                // a bare success; the task then settles to `stopped` via its normal
                // `task_*` lifecycle (no optimistic state here). A rejection surfaces as
                // a control error (the user must know the task is still alive).
                let sent = self.send_tracked_id(PendingControl::StopTask, |rid| {
                    control::stop_task_request(rid, &task_id)
                });
                // Kept until acked: a stop whose answer is lost with a dropped link is sent
                // again if its task still runs (see `settle_unanswered_requests`).
                if let Some(rid) = sent {
                    self.pending_stops.insert(rid, task_id);
                }
            }
            SessionCommand::McpStatus(reply) => {
                let rid = self.next_request_id();
                // Only park the reply if the line actually went out. If the outbound
                // channel is closed (process gone, not yet observed), dropping `reply`
                // here resolves the caller's oneshot to `Err` immediately, so it returns
                // `SessionError::Closed` at once instead of blocking the full 15s timeout
                // on a request that can never be acked — same guard as `send_tracked`.
                if self.send(control::mcp_status_request(&rid)) {
                    self.pending_mcp.insert(rid, reply);
                }
            }
            // Live MCP actions — fire-and-correlate: the bare-success ack is a no-op
            // (the UI re-polls `mcp_status`), a rejection surfaces as a control error.
            SessionCommand::McpToggle { server_name, enabled } => {
                self.send_tracked(PendingControl::McpToggle, |rid| {
                    control::mcp_toggle_request(rid, &server_name, enabled)
                });
            }
            SessionCommand::McpReconnect { server_name } => {
                self.send_tracked(PendingControl::McpReconnect, |rid| {
                    control::mcp_reconnect_request(rid, &server_name)
                });
            }
            SessionCommand::McpClearAuth { server_name } => {
                self.send_tracked(PendingControl::McpClearAuth, |rid| {
                    control::mcp_clear_auth_request(rid, &server_name)
                });
            }
            SessionCommand::ControlQuery { request_for, request, reply } => {
                // A binary that does not advertise "Send now" reads the request as a plain
                // interrupt — a Stop the user never asked for. Refuse it here, whatever the
                // front showed (a state event racing the click, an older CLI after a restart).
                if request_for == SEND_NOW_QUERY && !self.assembler.state().send_now_available {
                    let _ = reply.send(Err(SEND_NOW_UNSUPPORTED.to_string()));
                    return;
                }
                let rid = self.next_request_id();
                // Same closed-channel guard as McpStatus: drop `reply` on a failed send so
                // the caller returns at once instead of waiting out the full timeout on a
                // request that can never be acked.
                let mut line = request;
                line["request_id"] = json!(rid.clone());
                let cancels = (request_for == "cancel_async_message")
                    .then(|| line["request"]["message_uuid"].as_str().map(str::to_string))
                    .flatten();
                if self.send(line) {
                    if let Some(uuid) = cancels {
                        self.pending_cancels.insert(rid.clone(), uuid);
                    }
                    self.pending_query.insert(rid, reply);
                } else {
                    eprintln!("[session {}] {request_for} not sent (outbound closed)", self.id);
                }
            }
            SessionCommand::McpAuthenticate { server_name, reply } => {
                let rid = self.next_request_id();
                // Same closed-channel guard as McpStatus: drop `reply` on a failed send
                // so the caller returns at once instead of blocking the full 30s timeout.
                if self.send(control::mcp_authenticate_request(&rid, &server_name)) {
                    self.pending_mcp_auth.insert(rid, reply);
                }
            }
            SessionCommand::SetRemoteControl { enabled, name, reply } => {
                let rid = self.next_request_id();
                // Same closed-channel guard: drop `reply` on a failed send so the caller
                // returns at once (SessionError::Closed) instead of blocking the timeout.
                if self.send(control::remote_control_request(&rid, enabled, name.as_deref())) {
                    self.pending_remote_control.insert(rid, (enabled, reply));
                }
            }
            SessionCommand::ReloadPlugins => {
                // Fire-and-correlate: the bare-success ack is a no-op (the reloaded
                // plugins take effect for the next turn); a rejection surfaces as a
                // control error so the user knows the update wasn't hot-applied.
                self.send_tracked(PendingControl::ReloadPlugins, control::reload_plugins_request);
            }
            SessionCommand::SetSessionOverrides(overrides) => {
                self.auto_allow = overrides.allow.iter().cloned().collect();
                self.restore_session_overrides = Some(overrides).filter(|o| !o.is_empty());
            }
            // Codex-only: Claude compacts via the `/compact` text command (a normal
            // slash-command turn the composer sends directly), so there's nothing to do
            // on the control channel here.
            SessionCommand::Compact => {}
            // Only acted on inside `run_actor`'s backoff wait; outside an outage there is
            // nothing to reconnect.
            SessionCommand::ReconnectNow => {}
            // Shutdown is handled in the run loop (breaks before reaching here).
            SessionCommand::Shutdown { .. } => {}
        }
    }
}

/// Human-readable summary of how the `claude` process exited (the `message` of a
/// `process_exited` notice). The raw exit code / signal go in the detail.
fn describe_exit(status: Option<ExitStatus>) -> String {
    let Some(status) = status else {
        return "The Claude Code process stopped unexpectedly.".to_string();
    };
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return format!("The Claude Code process was interrupted by a signal ({sig}).");
        }
    }
    match status.code() {
        Some(0) | None => "The Claude Code process stopped unexpectedly.".to_string(),
        Some(code) => format!("The Claude Code process exited (code {code})."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::model::{
        ConversationItem, LoadedAgent, LoadedPlugin, PermissionRequestPayload, SessionStatePayload,
    };
    use serde_json::json;

    /// Quick while the outage is young (a blip, a reboot), patient once it is not (a
    /// plane): 1 s doubling to 30 s for the first attempts, then up to 5 min.
    #[test]
    fn reconnect_backoff_turns_patient_after_a_long_outage() {
        let s = std::time::Duration::from_secs;
        let mut delay = s(1);
        let mut seen = Vec::new();
        for attempt in 1..=14 {
            delay = next_reconnect_delay(delay, attempt);
            seen.push(delay.as_secs());
        }
        assert_eq!(seen, vec![2, 4, 8, 16, 30, 30, 30, 30, 30, 60, 120, 240, 300, 300]);
        // The attempt count, not the delay, decides the ceiling.
        assert_eq!(next_reconnect_delay(s(30), QUICK_RECONNECT_ATTEMPTS - 1), QUICK_RECONNECT_CAP);
        assert_eq!(next_reconnect_delay(s(30), QUICK_RECONNECT_ATTEMPTS), s(60));
    }

    /// A link that drops right after attaching keeps backing off — to the patient cap — while
    /// one that held resets the backoff, as before: a first drop retries after 1 s either way.
    #[test]
    fn backoff_after_drop_keeps_escalating_when_the_attach_did_not_hold() {
        let s = std::time::Duration::from_secs;
        let held = MIN_STABLE_ATTACH;
        assert_eq!(backoff_after_drop(held, 0), (s(1), 0));
        assert_eq!(backoff_after_drop(held, 7), (s(1), 0), "a stable attach forgets the flapping");
        let mut short = 0;
        let mut seen = Vec::new();
        for _ in 0..16 {
            let (delay, next) = backoff_after_drop(std::time::Duration::from_millis(500), short);
            short = next;
            seen.push(delay.as_secs());
        }
        assert_eq!(seen, vec![1, 2, 4, 8, 16, 30, 30, 30, 30, 30, 60, 120, 240, 300, 300, 300]);
        assert_eq!(backoff_after_drop(std::time::Duration::from_millis(500), u32::MAX).0, s(300));
    }

    /// A server that sends a valid `fd_attach` and closes at once, every time (a daemon
    /// crash-looping after its handshake, a hostile server): the retries back off — 1, 2, 4 s —
    /// instead of a redial about every second forever.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_a_link_that_drops_right_after_attaching_still_backs_off() {
        let dir = fake_ssh_dir(
            "attach-then-drop",
            "printf '%s\\n' '{\"type\":\"fd_attach\",\"conversation\":\"c1\",\"epoch\":\"e1\",\"replay_from\":0}'\nexit 0\n",
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, _event_rx) = spawn_on_fake_ssh(&dir, "attach-then-drop");
        tokio::time::sleep(std::time::Duration::from_millis(7500)).await;
        handle.shutdown_and_wait().await.ok();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let calls = fake_ssh_calls(&dir);
        let _ = std::fs::remove_dir_all(&dir);

        // 0, ~1, ~3, ~7 s — not one about every second (about 7).
        assert!((2..=4).contains(&calls), "{calls} attempts in 7.5 s");
    }

    /// Serialises tests that mutate the process-wide `TOSSE_SSH_BIN` env var —
    /// the SAME crate-wide lock `transport::tests` uses for its own direct
    /// `push_remote_title`/`run_remote_stop` tests (see
    /// [`transport::SSH_ENV_LOCK`]'s doc for why this must be ONE shared lock
    /// rather than a second independent one: two different modules' tests
    /// mutating the SAME real env var need to serialise against EACH OTHER,
    /// not just against their own module).
    use transport::SSH_ENV_LOCK as ENV_LOCK;

    /// Test sink: forwards every event onto a channel for assertions.
    struct ChannelEmitter {
        tx: mpsc::UnboundedSender<SessionEvent>,
    }

    impl SessionEmitter for ChannelEmitter {
        fn emit_state(&self, _session: &str, state: &SessionStatePayload) {
            let _ = self.tx.send(SessionEvent::State(state.clone()));
        }
        fn emit_item(&self, _session: &str, item: &ConversationItem) {
            let _ = self.tx.send(SessionEvent::Item(item.clone()));
        }
        fn emit_permission(&self, _session: &str, request: &PermissionRequestPayload) {
            let _ = self.tx.send(SessionEvent::Permission(request.clone()));
        }
        fn emit_permission_resolved(
            &self,
            _session: &str,
            resolved: &crate::supervisor::model::PermissionResolvedPayload,
        ) {
            let _ = self.tx.send(SessionEvent::PermissionResolved(resolved.clone()));
        }
        fn emit_commands(&self, _session: &str, commands: &[crate::supervisor::model::SlashCommand]) {
            let _ = self.tx.send(SessionEvent::Commands(commands.to_vec()));
        }
        fn emit_task(&self, _session: &str, task: &crate::supervisor::model::BackgroundTask) {
            let _ = self.tx.send(SessionEvent::Task(task.clone()));
        }
        fn emit_workflow_progress(
            &self,
            _session: &str,
            progress: &crate::supervisor::model::WorkflowProgress,
        ) {
            let _ = self.tx.send(SessionEvent::WorkflowProgress(progress.clone()));
        }
        fn emit_title(&self, _session: &str, title: &str, seq: u32) {
            let _ = self.tx.send(SessionEvent::Title { title: title.to_string(), seq });
        }
        fn emit_summary(&self, _session: &str, summary: &str, seq: u32) {
            let _ = self.tx.send(SessionEvent::Summary { summary: summary.to_string(), seq });
        }
        fn emit_remote_control(&self, _session: &str, state: &RemoteControlState) {
            let _ = self.tx.send(SessionEvent::RemoteControl(state.clone()));
        }
        fn emit_codex_plan_usage(&self, _session: &str, _usage: &crate::usage::PlanUsage) {
            // Codex-only push; the Claude core never emits it.
        }
        fn emit_preferred_host(&self, _session: &str, machine_id: &str, host: &str) {
            let _ = self.tx.send(SessionEvent::PreferredHostChanged {
                machine_id: machine_id.to_string(),
                host: host.to_string(),
            });
        }
        fn emit_prompt_suggestion(&self, _session: &str, suggestion: &str) {
            let _ = self.tx.send(SessionEvent::PromptSuggestion { suggestion: suggestion.to_string() });
        }
        fn emit_daemon_conversation(&self, _session: &str, conversation: &str) {
            let _ = self.tx.send(SessionEvent::DaemonConversation { conversation: conversation.to_string() });
        }
        fn emit_permission_settled(&self, _session: &str, mode: &str) {
            let _ = self.tx.send(SessionEvent::PermissionModeSettled { mode: mode.to_string() });
        }
    }

    /// What [`ReplayAwareEmitter`] records: items WITH the flag telling a replayed one from
    /// a live one (the plain [`ChannelEmitter`] folds the two into `SessionEvent::Item`).
    #[derive(Debug)]
    enum Tagged {
        State(SessionStatePayload),
        Item(ConversationItem, bool),
        Other,
    }

    struct ReplayAwareEmitter {
        tx: mpsc::UnboundedSender<Tagged>,
    }

    impl SessionEmitter for ReplayAwareEmitter {
        fn emit_state(&self, _session: &str, state: &SessionStatePayload) {
            let _ = self.tx.send(Tagged::State(state.clone()));
        }
        fn emit_item(&self, _session: &str, item: &ConversationItem) {
            let _ = self.tx.send(Tagged::Item(item.clone(), false));
        }
        fn emit_replayed_item(&self, _session: &str, item: &ConversationItem) {
            let _ = self.tx.send(Tagged::Item(item.clone(), true));
        }
        fn emit_permission(&self, _session: &str, _request: &PermissionRequestPayload) {
            let _ = self.tx.send(Tagged::Other);
        }
        fn emit_commands(&self, _session: &str, _commands: &[crate::supervisor::model::SlashCommand]) {}
        fn emit_task(&self, _session: &str, _task: &crate::supervisor::model::BackgroundTask) {
            let _ = self.tx.send(Tagged::Other);
        }
        fn emit_title(&self, _session: &str, _title: &str, _seq: u32) {}
        fn emit_summary(&self, _session: &str, _summary: &str, _seq: u32) {}
        fn emit_remote_control(&self, _session: &str, _state: &RemoteControlState) {}
        fn emit_codex_plan_usage(&self, _session: &str, _usage: &crate::usage::PlanUsage) {}
    }

    /// The wire `kind` of an item, for compact assertions.
    fn item_kind(item: &ConversationItem) -> &'static str {
        match item {
            ConversationItem::MessageStarted { .. } => "message_started",
            ConversationItem::TextDelta { .. } => "text_delta",
            ConversationItem::ThinkingDelta { .. } => "thinking_delta",
            ConversationItem::UserMessage { .. } => "user_message",
            ConversationItem::AssistantMessage { .. } => "assistant_message",
            ConversationItem::ToolResult { .. } => "tool_result",
            ConversationItem::TurnResult { .. } => "turn_result",
            ConversationItem::Notice { .. } => "notice",
            ConversationItem::Retracted { .. } => "retracted",
        }
    }

    /// Build a `SessionCore` wired to two inspectable channels (events, outbound).
    fn test_core() -> (
        SessionCore,
        mpsc::UnboundedReceiver<SessionEvent>,
        mpsc::UnboundedReceiver<Value>,
    ) {
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let core = SessionCore::new(
            "s".to_string(),
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            out_tx,
            None,
        );
        (core, event_rx, out_rx)
    }

    fn lost_message_notices(events: &mut mpsc::UnboundedReceiver<SessionEvent>) -> usize {
        drain(events)
            .into_iter()
            .filter(|e| format!("{e:?}").contains("has no turn running"))
            .count()
    }

    /// An `fd_attach` with an EMPTY replay, as `run_actor` handles it: the replay opens and
    /// ends at once, the daemon's view applied at that end.
    fn attach_with_empty_replay(core: &mut SessionCore, busy: Option<bool>, pending: Option<Vec<String>>) {
        core.begin_attach_replay(busy, pending, false, false);
        core.end_attach_replay();
    }

    fn send(core: &mut SessionCore, uuid: &str) {
        core.on_command(SessionCommand::SendUser {
            text: "hi".into(),
            images: Vec::new(),
            controls: None,
            uuid: uuid.into(),
        });
    }

    /// Swap in a fresh link, as a reconnect does.
    fn reconnect(core: &mut SessionCore) {
        let (new_tx, _new_rx) = mpsc::unbounded_channel();
        core.set_outbound(new_tx);
    }

    /// Feed `lines` (JSON lines) as the REPLAY of an attach: `fd_attach` opens it, the lines
    /// are history, the transport's marker closes it.
    fn replay(core: &mut SessionCore, busy: Option<bool>, lines: &[Value]) {
        core.begin_attach_replay(busy, Some(vec![]), false, false);
        for line in lines {
            core.on_replayed_message(serde_json::from_value(line.clone()).expect("a wire line"));
        }
        core.end_attach_replay();
    }

    /// First real remote conversation (19/09): the first message of a fresh
    /// conversation is written on the same link, right behind the daemon's
    /// `fd_attach{busy:false}` — not a lost message.
    #[test]
    fn a_message_sent_on_the_current_link_is_not_reported_lost_by_the_attach() {
        let (mut core, mut events, _out) = test_core();
        send(&mut core, "u1");
        drain(&mut events);
        attach_with_empty_replay(&mut core, Some(false), None);
        assert_eq!(lost_message_notices(&mut events), 0);
        assert!(core.assembler.state().busy, "the turn is still expected");
    }

    /// The case the notice exists for: a message written on a link that then died, never
    /// echoed, reattached (new link) to a daemon with no turn running.
    #[test]
    fn a_message_sent_before_a_reconnect_is_reported_lost_when_the_daemon_is_idle() {
        let (mut core, mut events, _out) = test_core();
        send(&mut core, "u1");
        reconnect(&mut core);
        drain(&mut events);
        attach_with_empty_replay(&mut core, Some(false), None);
        assert_eq!(lost_message_notices(&mut events), 1);
        assert!(!core.assembler.state().busy);
        // Said once: the next reattach does not report the same message again.
        reconnect(&mut core);
        attach_with_empty_replay(&mut core, Some(false), None);
        assert_eq!(lost_message_notices(&mut events), 0);
    }

    /// The bug the old resync had: the daemon (0.2.0) reports `busy:false` for every turn
    /// the CLI starts on its own, so adopting it called a running turn a lost message. Our
    /// message was echoed (the CLI took it in): there is nothing lost to report.
    #[test]
    fn an_echoed_message_is_never_reported_lost() {
        let (mut core, mut events, _out) = test_core();
        send(&mut core, "u1");
        core.on_message(
            serde_json::from_value(json!({"type":"user","uuid":"u1","isReplay":true,
                "message":{"role":"user","content":[{"type":"text","text":"hi"}]}}))
            .unwrap(),
        );
        reconnect(&mut core);
        drain(&mut events);
        attach_with_empty_replay(&mut core, Some(false), None);
        assert_eq!(lost_message_notices(&mut events), 0);
    }

    /// A queued message the user removed (`cancel_async_message` CONFIRMED) is never echoed:
    /// the CLI echoes a queued message when it takes it in. It must not stay awaited — the
    /// next idle reattach would report it "may not have been delivered" and invite the user
    /// to send again a message they removed on purpose. A cancel the CLI did NOT confirm (the
    /// message was already taken in) leaves it awaited: its echo is on its way.
    #[test]
    fn a_cancelled_queued_message_is_never_reported_lost() {
        let cancel = |core: &mut SessionCore, out: &mut mpsc::UnboundedReceiver<Value>, uuid: &str, cancelled: bool| {
            let (tx, _rx) = oneshot::channel();
            core.on_command(SessionCommand::ControlQuery {
                request_for: "cancel_async_message",
                request: control::cancel_async_message_request("", uuid),
                reply: tx,
            });
            let lines = drain(out);
            let rid = find_req(&lines, "cancel_async_message").expect("the cancel is sent")["request_id"]
                .as_str()
                .unwrap()
                .to_string();
            ack(core, &rid, json!({ "cancelled": cancelled }));
        };
        let (mut core, mut events, mut out) = test_core();
        send(&mut core, "u2"); // queued behind a running turn
        cancel(&mut core, &mut out, "u2", true);
        reconnect(&mut core);
        drain(&mut events);
        attach_with_empty_replay(&mut core, Some(false), None);
        assert_eq!(lost_message_notices(&mut events), 0, "removed on purpose, not lost");

        let (mut core, mut events, mut out) = test_core();
        send(&mut core, "u3");
        cancel(&mut core, &mut out, "u3", false);
        reconnect(&mut core);
        drain(&mut events);
        attach_with_empty_replay(&mut core, Some(false), None);
        assert_eq!(lost_message_notices(&mut events), 1, "not cancelled, never echoed: reported");
    }

    /// "Send now" reaches the CLI only once its `system/init` advertised the feature: an older
    /// binary reads the very same request as a plain interrupt — a Stop the user never asked
    /// for. Before that it is refused with nothing written; after, it is sent as `interrupt` +
    /// `send_now` naming the pressed message, and the binary's verdict comes back whole.
    #[test]
    fn send_now_is_never_sent_to_a_binary_that_does_not_advertise_it() {
        let press = |core: &mut SessionCore| {
            let (tx, rx) = oneshot::channel();
            core.on_command(SessionCommand::ControlQuery {
                request_for: SEND_NOW_QUERY,
                request: control::send_now_request("", "u1"),
                reply: tx,
            });
            rx
        };
        let init = |core: &mut SessionCore, caps: Value| {
            core.on_message(
                serde_json::from_value(json!({"type":"system","subtype":"init","session_id":"s","capabilities":caps}))
                    .unwrap(),
            );
        };
        let (mut core, _events, mut out) = test_core();
        send(&mut core, "u1");
        drain(&mut out);

        // No init yet, then an init that lacks it: refused, nothing written.
        for caps in [None, Some(json!(["interrupt_receipt_v1", "interrupt_cancel_queued_v1"]))] {
            if let Some(caps) = caps {
                init(&mut core, caps);
            }
            let mut rx = press(&mut core);
            assert!(find_req(&drain(&mut out), "interrupt").is_none(), "never sent as a plain interrupt");
            assert_eq!(rx.try_recv().expect("answered at once"), Err(SEND_NOW_UNSUPPORTED.to_string()));
        }

        init(&mut core, json!(["interrupt_receipt_v1", "interrupt_send_now_v1"]));
        let mut rx = press(&mut core);
        let lines = drain(&mut out);
        let req = find_req(&lines, "interrupt").expect("sent once advertised");
        assert_eq!(req["request"]["send_now"], json!(true));
        assert_eq!(req["request"]["message_uuid"], json!("u1"));
        let rid = req["request_id"].as_str().unwrap().to_string();
        ack(&mut core, &rid, json!({ "still_queued": ["u1"], "send_now": "stopped" }));
        let line = rx.try_recv().expect("answered").expect("a success");
        assert_eq!(control::parse_send_now(&line), Some(SendNowOutcome::Stopped));
    }

    /// `result`, then a turn the CLI started ON ITS OWN (the `<task-notification>` wake of
    /// `capture_handback_live.jsonl`: `system/init`, the injected `user`, then the model's
    /// tool_use) — and a link drop. The daemon (0.2.0) says `busy:false`, and the compacted
    /// replay has no `message_start`: the stream still proves the turn runs. It stays busy,
    /// with no "not delivered" notice.
    #[test]
    fn a_self_started_turn_stays_busy_across_a_compacted_reattach() {
        let (mut core, mut events, _out) = test_core();
        reconnect(&mut core);
        replay(
            &mut core,
            Some(false),
            &[
                json!({"type":"result","subtype":"success","uuid":"r1"}),
                json!({"type":"system","subtype":"init","session_id":"s1"}),
                json!({"type":"user","uuid":"w1","isReplay":true,"message":{"role":"user",
                    "content":[{"type":"text","text":"<task-notification>done</task-notification>"}]}}),
                json!({"type":"assistant","uuid":"a1","parent_tool_use_id":null,"message":{"id":"m1",
                    "content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}),
            ],
        );
        assert!(core.assembler.state().busy, "the CLI-started turn is running");
        let evs = drain(&mut events);
        assert!(!evs.iter().any(|e| format!("{e:?}").contains("has no turn running")));
        let last = evs
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s),
                _ => None,
            })
            .last();
        assert!(matches!(last, Some(s) if s.busy && !s.replaying), "the replay ends on the true turn state");
    }

    /// The same turn, but over by the end of the replay: the stream says idle.
    #[test]
    fn a_turn_that_ended_during_the_outage_reads_idle() {
        let (mut core, _events, _out) = test_core();
        send(&mut core, "u1");
        core.on_message(
            serde_json::from_value(json!({"type":"user","uuid":"u1","isReplay":true,
                "message":{"role":"user","content":[{"type":"text","text":"hi"}]}}))
            .unwrap(),
        );
        reconnect(&mut core);
        replay(
            &mut core,
            Some(false),
            &[
                json!({"type":"assistant","uuid":"a1","parent_tool_use_id":null,"message":{"id":"m1",
                    "content":[{"type":"text","text":"done"}]}}),
                json!({"type":"result","subtype":"success","uuid":"r1"}),
            ],
        );
        assert!(!core.assembler.state().busy);
    }

    /// The daemon's `busy:true` is applied at the END of the replay — a replayed old
    /// `result` (every earlier turn's) no longer overrides it.
    #[test]
    fn the_daemons_busy_survives_a_replayed_old_result() {
        let (mut core, _events, _out) = test_core();
        replay(&mut core, Some(true), &[json!({"type":"result","subtype":"success","uuid":"r0"})]);
        assert!(core.assembler.state().busy);
    }

    /// Nothing but status lines after a result does not open a turn: a prompt suggestion and
    /// the background-task bookkeeping the CLI emits between turns are not a turn.
    #[test]
    fn between_turn_lines_do_not_open_a_turn() {
        let (mut core, _events, _out) = test_core();
        replay(
            &mut core,
            Some(false),
            &[
                json!({"type":"result","subtype":"success","uuid":"r0"}),
                json!({"type":"prompt_suggestion","suggestion":"run the tests"}),
                json!({"type":"system","subtype":"task_notification","task_id":"b1","status":"completed"}),
                json!({"type":"system","subtype":"background_tasks_changed","tasks":[]}),
                // A background sub-agent keeps streaming after the main turn's result.
                json!({"type":"user","uuid":"x1","parent_tool_use_id":"toolu_agent","message":{"role":"user",
                    "content":[{"type":"tool_result","tool_use_id":"t9","content":"ok"}]}}),
                json!({"type":"stream_event","parent_tool_use_id":"toolu_agent",
                    "event":{"type":"message_start","message":{"id":"sub1"}}}),
            ],
        );
        assert!(!core.assembler.state().busy);
    }

    /// During the replay the front sees `replaying` and the `busy` it already had; items
    /// produced by replayed lines go out flagged as history, the live ones do not.
    #[test]
    fn replayed_items_are_flagged_and_busy_is_held_until_the_end() {
        let (event_tx, mut events) = mpsc::unbounded_channel();
        let (out_tx, _out) = mpsc::unbounded_channel();
        let mut core = SessionCore::new(
            "s".to_string(),
            InitialControls::default(),
            Arc::new(ReplayAwareEmitter { tx: event_tx }),
            out_tx,
            None,
        );
        core.begin_attach_replay(Some(true), Some(vec![]), false, false);
        for line in [
            json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"m1"}}}),
            json!({"type":"result","subtype":"success","uuid":"r0"}),
        ] {
            core.on_replayed_message(serde_json::from_value(line).unwrap());
        }
        core.end_attach_replay();
        core.on_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        let evs = drain(&mut events);
        let states: Vec<(bool, bool)> = evs
            .iter()
            .filter_map(|e| match e {
                Tagged::State(s) => Some((s.busy, s.replaying)),
                _ => None,
            })
            .collect();
        let (last_replay_state, rest) = states.split_at(states.iter().rposition(|s| s.1).unwrap() + 1);
        assert!(last_replay_state.iter().all(|&(busy, replaying)| !busy && replaying), "{states:?}");
        assert_eq!(rest.first(), Some(&(true, false)), "the end applies the daemon's busy");
        let items: Vec<(&'static str, bool)> = evs
            .iter()
            .filter_map(|e| match e {
                Tagged::Item(i, replay) => Some((item_kind(i), *replay)),
                _ => None,
            })
            .collect();
        assert_eq!(
            items,
            vec![("message_started", true), ("turn_result", true), ("turn_result", false)],
        );
    }

    #[test]
    fn attach_continuity_table() {
        let a = |epoch: &str, replay_from: u64| -> FdAttachMsg {
            serde_json::from_value(json!({"conversation":"c","epoch":epoch,"replay_from":replay_from,"seq":50}))
                .unwrap()
        };
        // The first attach of an actor: nothing to compare to, whatever the daemon says.
        assert_eq!(attach_continuity(None, 0, &a("e1", 30)), AttachContinuity::First);
        assert_eq!(attach_continuity(Some("e1"), 30, &a("e1", 30)), AttachContinuity::Resumed);
        // The daemon resumes BEFORE our cursor (it never does, but a cursor ahead is no gap).
        assert_eq!(attach_continuity(Some("e1"), 40, &a("e1", 30)), AttachContinuity::Resumed);
        assert_eq!(attach_continuity(Some("e1"), 10, &a("e1", 30)), AttachContinuity::Gap { lost: 20 });
        // Judged against what was RECEIVED: a cursor rolled back to an unparseable line the
        // daemon no longer holds (it resumes past it) loses nothing shown — no gap.
        assert_eq!(attach_continuity(Some("e1"), 35, &a("e1", 30)), AttachContinuity::Resumed);
        assert_eq!(attach_continuity(Some("e1"), 30, &a("e2", 0)), AttachContinuity::Restarted);
    }

    /// A gap: exactly one notice, naming it, that also ends the turn drawn as streaming.
    #[test]
    fn a_replay_gap_is_narrated_once() {
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), None, true, false);
        core.note_replay_gap(20, "box.local");
        core.end_attach_replay();
        let notices: Vec<Value> = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype, detail }) if subtype == "remote_link" => {
                    Some(detail)
                }
                _ => None,
            })
            .collect();
        assert_eq!(notices.len(), 1, "{notices:?}");
        let message = notices[0]["message"].as_str().unwrap();
        assert!(message.contains("box.local") && message.contains("20"), "{message}");
        assert_eq!(notices[0]["ends_stream"], json!(true));
    }

    /// The server-side process was restarted while detached: one notice, every running task
    /// settled as stopped by the restart, the handshake sent again (with the per-task stop
    /// affordance), queries awaiting the dead process failed, its prompts withdrawn — and
    /// the turn it was running is over.
    #[tokio::test]
    async fn a_server_restart_settles_the_old_process_and_redoes_the_handshake() {
        let (mut core, mut events, mut out) = test_core();
        // A running background task, a turn in flight, a prompt up, a query outstanding.
        for line in [
            json!({"type":"system","subtype":"task_started","task_id":"b1","tool_use_id":"t1",
                "task_type":"local_bash","description":"dev server"}),
            json!({"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"m1"}}}),
        ] {
            core.on_message(serde_json::from_value(line).unwrap());
        }
        core.on_message(can_use_tool("perm1", "Bash"));
        let (reply_tx, reply_rx) = oneshot::channel();
        core.on_command(SessionCommand::ControlQuery {
            request_for: "get_usage",
            request: json!({"type":"control_request","request":{"subtype":"get_usage"}}),
            reply: reply_tx,
        });
        drain(&mut out);
        drain(&mut events);

        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_server_restart("box.local");
        core.end_attach_replay();

        let evs = drain(&mut events);
        let notices = evs
            .iter()
            .filter(|e| matches!(e, SessionEvent::Item(ConversationItem::Notice { subtype, detail })
                if subtype == "remote_link" && detail["message"].as_str().unwrap_or("").contains("restarted")))
            .count();
        assert_eq!(notices, 1);
        let retired: Vec<&crate::supervisor::model::BackgroundTask> = evs
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Task(t) => Some(t),
                _ => None,
            })
            .collect();
        assert_eq!(retired.len(), 1);
        assert_eq!(retired[0].status, crate::supervisor::model::BackgroundTaskStatus::Stopped);
        assert_eq!(
            retired[0].stop_cause,
            Some(crate::supervisor::model::BackgroundStopCause::ServerRestart)
        );
        assert!(evs.iter().any(|e| matches!(e, SessionEvent::PermissionResolved(p) if p.request_id == "perm1")));
        assert!(!core.assembler.state().busy, "the old process's turn is over");
        assert!(!core.assembler.state().awaiting_permission);
        let lines = drain(&mut out);
        let init = find_req(&lines, "initialize").expect("the handshake is sent again");
        assert_eq!(init["request"]["perTaskStopAffordance"], json!(true));
        assert!(
            reply_rx.await.expect("answered, not dropped").is_err(),
            "a query the dead process never answered fails at once"
        );
    }

    /// The overrides a restart re-applies are the conversation's as they are NOW: one the
    /// user changed live (an `allow` rule removed) must not come back from the spawn's copy
    /// — the new process would auto-approve what the panel shows as removed. Emptied
    /// overrides re-apply nothing.
    #[test]
    fn a_server_restart_re_applies_the_overrides_the_user_has_now() {
        let at_spawn = SessionOverrides { allow: vec!["mcp__gmail__send".into()], ..Default::default() };
        let now = SessionOverrides { deny: vec!["mcp__gmail__send".into()], ..Default::default() };
        let (event_tx, _events) = mpsc::unbounded_channel();
        let (out_tx, mut out) = mpsc::unbounded_channel();
        let mut core = SessionCore::new(
            "s".to_string(),
            InitialControls { session_overrides: Some(at_spawn), ..Default::default() },
            Arc::new(ChannelEmitter { tx: event_tx }),
            out_tx,
            None,
        );
        core.on_command(SessionCommand::SetSessionOverrides(now.clone()));
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_server_restart("box.local");
        core.end_attach_replay();
        let lines = drain(&mut out);
        let applied = find_req(&lines, "apply_flag_settings").expect("the overrides are re-applied");
        assert_eq!(applied["request"]["settings"], now.flag_settings());

        core.on_command(SessionCommand::SetSessionOverrides(SessionOverrides::default()));
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_server_restart("box.local");
        core.end_attach_replay();
        let lines = drain(&mut out);
        assert!(find_req(&lines, "initialize").is_some());
        assert!(find_req(&lines, "apply_flag_settings").is_none(), "nothing left to re-apply");
    }

    /// A setting the user changed whose answer the restarted process never gave is SENT AGAIN
    /// to the new process (as a link drop does), not reported as "rejected by Claude Code" —
    /// nothing rejected it. An interrupt aimed at the old process's turn is moot: that turn is
    /// over, which the restart's own notice says.
    #[test]
    fn a_server_restart_re_sends_an_unanswered_setting_and_drops_a_moot_interrupt() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetModel("sonnet".into()));
        core.on_command(SessionCommand::Interrupt);
        drain(&mut out);
        drain(&mut events);

        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_server_restart("box.local");
        core.end_attach_replay();

        let lines = drain(&mut out);
        assert!(find_req(&lines, "initialize").is_some());
        let model = find_req(&lines, "set_model").expect("the model switch is sent again");
        assert_eq!(model["request"]["model"], json!("sonnet"));
        assert!(find_req(&lines, "interrupt").is_none());
        let evs = drain(&mut events);
        assert!(notices(&evs, "control_error").is_empty(), "{evs:?}");
    }

    /// The first attach of an actor is just that: no notice, no second handshake.
    #[test]
    fn the_first_attach_changes_nothing() {
        let (mut core, mut events, mut out) = test_core();
        core.initialize();
        drain(&mut out);
        drain(&mut events);
        let a: FdAttachMsg = serde_json::from_value(
            json!({"conversation":"c","epoch":"e1","replay_from":0,"seq":0,"busy":false,"pending":[]}),
        )
        .unwrap();
        assert_eq!(attach_continuity(None, 0, &a), AttachContinuity::First);
        attach_with_empty_replay(&mut core, a.busy, a.pending.clone());
        let evs = drain(&mut events);
        assert!(!evs.iter().any(|e| matches!(e, SessionEvent::Item(_))), "{evs:?}");
        assert!(drain(&mut out).is_empty(), "nothing is re-sent");
    }

    /// The `get_context_usage` requests among the lines the core wrote.
    fn context_queries(out: &mut mpsc::UnboundedReceiver<Value>) -> Vec<String> {
        drain(out)
            .into_iter()
            .filter(|l| l["request"]["subtype"] == json!("get_context_usage"))
            .map(|l| {
                assert_eq!(l["request"]["detail"], json!("summary"), "the cheap reading, never the token-counting one");
                l["request_id"].as_str().unwrap().to_string()
            })
            .collect()
    }

    fn context_answer(rid: &str, total: u64, max: u64, threshold: u64) -> CliMessage {
        serde_json::from_value(json!({"type":"control_response","response":{"subtype":"success","request_id":rid,"response":{
            "totalTokens":total,"maxTokens":max,"rawMaxTokens":max,"autocompactSource":"experiment",
            "autoCompactThreshold":threshold,"isAutoCompactEnabled":true,"percentage":7,"categories":[]}}}))
        .unwrap()
    }

    /// A turn end asks Claude Code for its own reading of the context — one query, the cheap
    /// one — and the window it compacts against reaches the front as the ring's denominator.
    #[test]
    fn a_turn_end_asks_claude_code_which_window_it_compacts_against() {
        let (mut core, mut events, mut out) = test_core();
        core.on_message(serde_json::from_value(json!({"type":"stream_event","session_id":"s","parent_tool_use_id":null,
            "event":{"type":"message_start","message":{"id":"m1","usage":{"input_tokens":2,"cache_creation_input_tokens":15976,"cache_read_input_tokens":13483,"output_tokens":1}}}})).unwrap());
        assert!(context_queries(&mut out).is_empty(), "nothing to ask mid-turn");
        core.on_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        let asked = context_queries(&mut out);
        assert_eq!(asked.len(), 1, "{asked:?}");
        drain(&mut events);

        core.on_message(context_answer(&asked[0], 29461, 400_000, 367_000));
        let states: Vec<SessionStatePayload> = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s),
                _ => None,
            })
            .collect();
        let last = states.last().expect("the answer moves the ring");
        assert_eq!((last.context_window, last.auto_compact_threshold), (Some(400_000), Some(367_000)));
        assert_eq!(last.context_tokens, Some(29461));
        // Answered and nothing new: no further query.
        assert!(context_queries(&mut out).is_empty());
    }

    /// One query at a time: a turn that ends while one is out is asked on its answer. A
    /// refusal is no thread notice (the model's window stays the reading), and a CLI that
    /// keeps refusing is not asked again.
    #[test]
    fn context_queries_never_pile_up_and_stop_after_repeated_refusals() {
        let (mut core, mut events, mut out) = test_core();
        let result = || serde_json::from_value::<CliMessage>(json!({"type":"result","subtype":"success","uuid":"r"})).unwrap();
        core.on_message(result());
        let first = context_queries(&mut out);
        core.on_message(result());
        assert!(context_queries(&mut out).is_empty(), "one in flight: the next waits for its answer");
        core.on_message(context_answer(&first[0], 10, 200_000, 167_000));
        let mut rid = context_queries(&mut out).pop().expect("the turn that ended meanwhile is asked now");
        drain(&mut events);

        let refuse = |rid: &str| -> CliMessage {
            serde_json::from_value(json!({"type":"control_response","response":{"subtype":"error","request_id":rid,
                "error":"get_context_usage is not supported in this context"}})).unwrap()
        };
        for _ in 0..MAX_CONTEXT_QUERY_FAILURES {
            core.on_message(refuse(&rid));
            core.on_message(result());
            match context_queries(&mut out).pop() {
                Some(next) => rid = next,
                None => break,
            }
        }
        assert!(context_queries(&mut out).is_empty());
        core.on_message(result());
        assert!(context_queries(&mut out).is_empty(), "given up after {MAX_CONTEXT_QUERY_FAILURES} refusals");
        assert!(
            !drain(&mut events).iter().any(|e| matches!(e, SessionEvent::Item(ConversationItem::Notice { .. }))),
            "a refused reading is no thread notice"
        );
    }

    /// A query written on a link that died is answered nowhere: the new link asks again.
    #[test]
    fn a_context_query_lost_with_the_link_is_asked_again_on_the_next_one() {
        let (mut core, _events, mut out) = test_core();
        core.on_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        assert_eq!(context_queries(&mut out).len(), 1);
        let (tx, mut out2) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_message(serde_json::from_value(json!({"type":"system","subtype":"status","status":"requesting","session_id":"s"})).unwrap());
        assert_eq!(context_queries(&mut out2).len(), 1, "re-asked on the new link");
    }

    /// After a compacted replay, the context meter reads the assembled line's own usage
    /// (its `message_start` was dropped by the compaction).
    #[test]
    fn a_compacted_replay_sets_the_context_fill_from_the_assistant_usage() {
        let (mut core, _events, _out) = test_core();
        replay(
            &mut core,
            Some(true),
            &[json!({"type":"assistant","uuid":"a1","parent_tool_use_id":null,"message":{"id":"m7",
                "usage":{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":5},
                "content":[{"type":"text","text":"hi"}]}})],
        );
        assert_eq!(core.assembler.state().context_tokens, Some(3210));
    }

    /// The controls a reconnect hands the daemon follow the user's picks since the spawn.
    #[test]
    fn a_reconnect_carries_the_controls_picked_since_the_spawn() {
        let (mut core, _events, _out) = test_core();
        core.on_command(SessionCommand::SetModel("sonnet".into()));
        core.on_command(SessionCommand::SetEffortLevel("high".into()));
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::BypassPermissions));
        let mut cfg = SpawnConfig::new(std::path::PathBuf::from("/tmp"));
        cfg.model = Some("opus".into());
        cfg.effort = Some("xhigh".into());
        cfg.permission_mode = Some("auto".into());
        core.refresh_spawn_controls(&mut cfg);
        assert_eq!(cfg.model.as_deref(), Some("sonnet"));
        assert_eq!(cfg.effort.as_deref(), Some("high"));
        // Not unlocked at spawn: a bypass is demoted, exactly like the first spawn would.
        assert_eq!(cfg.permission_mode.as_deref(), Some("default"));
    }

    // ---- link outage: held controls, lost requests (CRM 6b4b5c4c) ----

    /// Swap in a fresh link and keep its outbound side, to read what goes out on it.
    fn relink(core: &mut SessionCore) -> mpsc::UnboundedReceiver<Value> {
        let (tx, rx) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        rx
    }

    /// The `fd_attach` of a reconnect, as `run_actor` handles it: the replay opens, the
    /// outage ends — the replay's END is left to the caller.
    fn reattach(core: &mut SessionCore, busy: Option<bool>, pending: &[&str]) {
        let pending: Vec<String> = pending.iter().map(|p| p.to_string()).collect();
        core.begin_attach_replay(busy, Some(pending.clone()), false, false);
        core.end_outage(false, Some(&pending));
    }

    fn notices<'a>(events: &'a [SessionEvent], subtype: &str) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype: s, detail }) if s == subtype => {
                    Some(detail["message"].as_str().unwrap_or_default().to_string())
                }
                _ => None,
            })
            .collect()
    }

    fn says_session_closed(events: &[SessionEvent]) -> bool {
        events.iter().any(|e| format!("{e:?}").contains("session closed"))
    }

    fn responses_to<'a>(lines: &'a [Value], request_id: &str) -> Vec<&'a Value> {
        lines
            .iter()
            .filter(|l| l["type"] == json!("control_response") && l["response"]["request_id"] == json!(request_id))
            .collect()
    }

    /// While the link is down, the user's controls are HELD — nothing is written into the
    /// dead pipe, each one is announced as "will be sent when the link is back" (never the
    /// local "session closed"), and a setting shows its new value at once. Back on a link:
    /// the settings and the answer go out right after the `fd_attach`; the stop and the
    /// interrupt at the replay's end, once it is known their targets still run.
    #[test]
    fn controls_given_while_the_link_is_down_wait_for_the_attach() {
        let (mut core, mut events, mut out) = test_core();
        core.on_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_started","task_id":"b1",
                "tool_use_id":"t1","task_type":"local_bash","description":"dev server"}))
            .unwrap(),
        );
        core.on_message(can_use_tool("perm1", "Bash"));
        drain(&mut out);
        drain(&mut events);

        core.begin_outage("box.local");
        core.on_command(SessionCommand::StopTask("b1".into()));
        core.on_command(SessionCommand::StopTask("b1".into())); // a second click: still one
        core.on_command(SessionCommand::Interrupt);
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "perm1".into(),
            decision: PermissionDecision::Allow { updated_input: None },
        });
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::AcceptEdits));
        core.on_command(SessionCommand::SetModel("haiku".into()));
        core.on_command(SessionCommand::SetModel("sonnet".into())); // the latest pick wins
        core.on_command(SessionCommand::SetEffortLevel("high".into()));

        assert!(drain(&mut out).is_empty(), "nothing is written while the link is down");
        let evs = drain(&mut events);
        assert!(!says_session_closed(&evs), "{evs:?}");
        let held = notices(&evs, "remote_link");
        assert_eq!(held.len(), 7, "one note per control held (the repeated stop joins the first): {held:?}");
        assert!(held.iter().all(|m| m.starts_with("Not connected to box.local") && m.ends_with("will be sent when the link is back.")));
        assert!(held.iter().any(|m| m.contains("your answer to the permission prompt")));
        // Optimistic, like on a live link — its command is on its way.
        assert_eq!(core.assembler.state().permission_mode.as_deref(), Some("acceptEdits"));
        assert_eq!(core.assembler.state().model.as_deref(), Some("sonnet"));
        assert!(!core.assembler.state().awaiting_permission, "the answered prompt awaits no one");

        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &["perm1"]);
        let at_attach = drain(&mut link);
        assert_eq!(responses_to(&at_attach, "perm1").len(), 1, "the answer goes out at the attach");
        assert!(find_req(&at_attach, "set_permission_mode").is_some());
        let models: Vec<&Value> = at_attach.iter().filter(|l| l["request"]["subtype"] == json!("set_model")).collect();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["request"]["model"], json!("sonnet"));
        assert!(at_attach.iter().any(|l| l["request"]["subtype"] == json!("apply_flag_settings")), "the effort");
        assert!(find_req(&at_attach, "stop_task").is_none(), "held to the replay's end");
        assert!(find_req(&at_attach, "interrupt").is_none(), "held to the replay's end");

        core.end_attach_replay();
        let at_end = drain(&mut link);
        let stops: Vec<&Value> = at_end.iter().filter(|l| l["request"]["subtype"] == json!("stop_task")).collect();
        assert_eq!(stops.len(), 1);
        assert_eq!(stops[0]["request"]["task_id"], json!("b1"));
        assert!(find_req(&at_end, "interrupt").is_some(), "the turn still runs (the daemon says busy)");
        assert!(!says_session_closed(&drain(&mut events)));
    }

    /// A prompt the daemon no longer holds at the reattach (answered on the phone, withdrawn)
    /// gets no answer from us — and the thread says why. One it still holds is answered, and
    /// its re-send right after the replay raises no second card.
    #[test]
    fn a_held_answer_follows_what_the_daemon_still_holds() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(can_use_tool("gone", "Bash"));
        core.on_message(can_use_tool("live", "Edit"));
        core.begin_outage("box.local");
        for request_id in ["gone", "live"] {
            core.on_command(SessionCommand::AnswerPermission {
                request_id: request_id.into(),
                decision: PermissionDecision::Allow { updated_input: None },
            });
        }
        drain(&mut events);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &["live"]);
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert!(responses_to(&lines, "gone").is_empty(), "never answered: it is settled elsewhere");
        assert_eq!(responses_to(&lines, "live").len(), 1);
        let evs = drain(&mut events);
        assert!(evs.iter().any(|e| matches!(e, SessionEvent::PermissionResolved(p) if p.request_id == "gone")));
        let refused = notices(&evs, "permission_error");
        assert_eq!(refused.len(), 1, "{evs:?}");
        assert!(refused[0].contains("answered or withdrawn") && refused[0].contains("box.local"));
        // The daemon re-sends the prompt it still held before reading our answer.
        core.on_message(can_use_tool("live", "Edit"));
        assert!(
            !drain(&mut events).iter().any(|e| matches!(e, SessionEvent::Permission(_))),
            "the answered prompt's re-send raises no card"
        );
        assert!(!core.assembler.state().awaiting_permission);
    }

    /// A stop held for a task that ended on its own during the outage — its end is in the
    /// replay — is moot, and is not sent (it would only earn a "no such task" refusal).
    /// An interrupt held for a turn that ended meanwhile is not sent either, and says so.
    #[test]
    fn held_stops_and_interrupts_skip_what_ended_during_the_outage() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_started","task_id":"b1",
                "tool_use_id":"t1","task_type":"local_bash","description":"build"}))
            .unwrap(),
        );
        core.begin_outage("box.local");
        core.on_command(SessionCommand::StopTask("b1".into()));
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(false), &[]);
        core.on_replayed_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_notification","task_id":"b1",
                "status":"completed","summary":"done"}))
            .unwrap(),
        );
        drain(&mut events);
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert!(find_req(&lines, "stop_task").is_none(), "{lines:?}");
        assert!(find_req(&lines, "interrupt").is_none(), "{lines:?}");
        let evs = drain(&mut events);
        let said = notices(&evs, "remote_link");
        assert!(said.iter().any(|m| m.contains("already ended") && m.contains("box.local")), "{said:?}");
    }

    /// The Stop held through the outage targets the turn running when it was given. That turn
    /// ended meanwhile, and another started — from the phone, or a CLI self-wake — so a turn is
    /// running at the replay's end: it is not the one the user stopped, and is left alone.
    #[test]
    fn a_held_interrupt_spares_a_turn_started_after_its_target_ended() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &[]);
        core.on_replayed_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        core.on_replayed_message(
            serde_json::from_value(json!({"type":"user","uuid":"phone-1","parent_tool_use_id":null,
                "message":{"role":"user","content":"and now this, from the phone"}}))
            .unwrap(),
        );
        core.on_replayed_message(root_message_start("m2"));
        drain(&mut events);
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert!(find_req(&lines, "interrupt").is_none(), "{lines:?}");
        assert!(core.assembler.state().busy, "the new turn runs on");
        let said = notices(&drain(&mut events), "remote_link");
        assert!(said.iter().any(|m| m.contains("already ended") && m.contains("left running")), "{said:?}");

        // Its own turn still running at the replay's end: stopped, as asked.
        let (mut core, _events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &[]);
        core.on_replayed_message(root_message_start("m1b"));
        core.end_attach_replay();
        assert!(find_req(&drain(&mut link), "interrupt").is_some());
    }

    /// A Stop given while a WHOLE-HISTORY replay comes in (an actor's first attach, or the rest
    /// of one a dead link cut short): the `result`s still to come in it are OLD turns', ended
    /// long before the Stop — they must not pass for the end of the turn it was given for. That
    /// turn still running at the replay's end is stopped; the thread never says it was "left
    /// running".
    #[test]
    fn a_held_interrupt_still_stops_its_turn_after_a_whole_history_replay() {
        let old_result =
            |uuid: &str| -> CliMessage { serde_json::from_value(json!({"type":"result","subtype":"success","uuid":uuid})).unwrap() };
        let stopped_as_asked = |link: &mut mpsc::UnboundedReceiver<Value>, events: &mut mpsc::UnboundedReceiver<SessionEvent>| {
            let lines = drain(link);
            assert!(find_req(&lines, "interrupt").is_some(), "{lines:?}");
            let said = notices(&drain(events), "remote_link");
            assert!(said.iter().all(|m| !m.contains("left running") && !m.contains("already ended")), "{said:?}");
        };

        // The user's message spawned the actor (stream off): written at once, then Stop while
        // the daemon's whole history replays.
        let (mut core, mut events, _out) = test_core();
        let mut link = relink(&mut core);
        send(&mut core, "u1");
        core.begin_attach_replay(Some(true), Some(vec![]), false, true);
        core.on_replayed_message(root_message_start("m0"));
        core.on_replayed_message(old_result("r0"));
        core.on_command(SessionCommand::Interrupt);
        core.on_replayed_message(root_message_start("m1"));
        core.on_replayed_message(old_result("r1"));
        drain(&mut link);
        core.end_attach_replay();
        assert!(core.assembler.state().busy, "the user's turn runs");
        stopped_as_asked(&mut link, &mut events);

        // No message of the user's in flight: the count still cannot tell an old turn from the
        // running one — the turn running at the replay's end is stopped.
        let (mut core, mut events, _out) = test_core();
        let mut link = relink(&mut core);
        core.begin_attach_replay(Some(true), Some(vec![]), false, true);
        core.on_replayed_message(old_result("r0"));
        core.on_command(SessionCommand::Interrupt);
        core.on_replayed_message(old_result("r1"));
        core.on_replayed_message(root_message_start("m2"));
        core.end_attach_replay();
        stopped_as_asked(&mut link, &mut events);

        // The history replay is cut by the link; the Stop is held through the outage; the rest
        // of that history comes with the next attach.
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(true), Some(vec![]), false, true);
        core.on_replayed_message(old_result("r0"));
        core.abandon_attach_replay();
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &[]);
        core.on_replayed_message(old_result("r1"));
        core.on_replayed_message(old_result("r2"));
        core.end_attach_replay();
        stopped_as_asked(&mut link, &mut events);
    }

    /// The user sent a message, THEN pressed Stop, while the link was down: the Stop is meant for
    /// the turn that message starts as well. A `result` in the replay (the turn running before
    /// the outage ending meanwhile) does not make it moot: the turn running at the replay's end
    /// is stopped, after the message went out.
    #[test]
    fn a_stop_given_after_a_message_still_stops_the_turn_that_message_starts() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        let mut link = relink(&mut core);
        send(&mut core, "u9");
        core.on_command(SessionCommand::Interrupt);
        reattach(&mut core, Some(true), &[]);
        core.on_replayed_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        drain(&mut events);
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert_eq!(requests_in_order(&lines), vec!["user", "interrupt"], "{lines:?}");
        let said = notices(&drain(&mut events), "remote_link");
        assert!(said.iter().all(|m| !m.contains("left running")), "{said:?}");
    }

    fn root_message_start(id: &str) -> CliMessage {
        serde_json::from_value(json!({"type":"stream_event","parent_tool_use_id":null,
            "event":{"type":"message_start","message":{"id":id}}}))
        .unwrap()
    }

    /// The user's sends and controls among `lines`, in order — Claude Code's context reading
    /// (`get_context_usage`, asked on its own at a turn end) left out: it orders nothing.
    fn requests_in_order<'a>(lines: &'a [Value]) -> Vec<&'a str> {
        lines
            .iter()
            .filter(|l| l["request"]["subtype"] != json!("get_context_usage"))
            .map(|l| match l["type"].as_str() {
                Some("user") => "user",
                _ => l["request"]["subtype"].as_str().unwrap_or("?"),
            })
            .collect()
    }

    /// A daemon that lists the messages it handed claude (cap `delivered-uuids`): a message
    /// from a dead link missing from that list is reported lost even while the daemon reads
    /// busy — a turn claude started on its own (`busy-from-output`), the case a `busy:true`
    /// used to hide. One the list holds reached claude: not lost, though not echoed yet.
    #[test]
    fn a_message_the_daemon_never_handed_claude_is_reported_lost_even_while_busy() {
        let (mut core, mut events, _out) = test_core();
        core.note_daemon(Some("0.4.0".into()), Some(vec!["busy-from-output".into(), "delivered-uuids".into()]));
        send(&mut core, "u1");
        send(&mut core, "u2");
        core.begin_outage("box.local");
        let _link = relink(&mut core);
        drain(&mut events);
        core.begin_attach_replay(Some(true), Some(vec![]), false, false);
        core.note_attach_delivered(Some(vec!["u2".into()]));
        core.end_outage(false, Some(&[]));
        core.end_attach_replay();
        let said = notices(&drain(&mut events), "remote_link");
        let lost: Vec<&String> = said.iter().filter(|m| m.contains("never reached Claude Code")).collect();
        assert_eq!(lost.len(), 1, "{said:?}");
        assert!(lost[0].contains("box.local"), "{}", lost[0]);
        assert!(!core.assembler.unechoed_sends().contains("u1"), "reported once");
        assert!(core.assembler.unechoed_sends().contains("u2"), "its echo is still awaited");
        assert!(core.assembler.state().busy);

        // Without the list (an older daemon), a busy daemon proves nothing lost: no notice.
        let (mut core, mut events, _out) = test_core();
        send(&mut core, "u1");
        reconnect(&mut core);
        drain(&mut events);
        core.begin_attach_replay(Some(true), Some(vec![]), false, false);
        core.note_attach_delivered(Some(vec![]));
        core.end_attach_replay();
        assert!(notices(&drain(&mut events), "remote_link").is_empty());
    }

    /// The process was replaced while the link was down: the list of messages the daemon
    /// handed claude (and its idle) is the NEW process's — the old one may well have taken the
    /// message in, and the new one resumed a transcript holding it. Never "it never reached
    /// Claude Code — send it again" (a second copy redoes its work): the user is asked to check.
    #[test]
    fn a_restart_does_not_call_a_message_the_old_process_got_never_delivered() {
        for caps in [vec!["delivered-uuids".to_string()], vec![]] {
            let (mut core, mut events, _out) = test_core();
            core.note_daemon(Some("0.4.0".into()), Some(caps.clone()));
            send(&mut core, "u1");
            core.begin_outage("box.local");
            let _link = relink(&mut core);
            drain(&mut events);
            core.begin_attach_replay(Some(false), Some(vec![]), false, false);
            core.note_attach_delivered(Some(vec![]));
            core.on_server_restart("box.local");
            core.end_outage(true, Some(&[]));
            core.end_attach_replay();
            let said = notices(&drain(&mut events), "remote_link");
            assert!(
                said.iter().all(|m| !m.contains("never reached Claude Code") && !m.contains("may not have been delivered")),
                "{caps:?}: {said:?}"
            );
            let check: Vec<&String> = said.iter().filter(|m| m.contains("check whether your last message")).collect();
            assert_eq!(check.len(), 1, "{caps:?}: {said:?}");
            assert!(check[0].contains("restarted") && check[0].contains("box.local"), "{}", check[0]);
            assert!(!core.assembler.unechoed_sends().contains("u1"), "said once");
        }
    }

    /// The link dies again during the replay of the attach that found the process replaced:
    /// the next attach is to the SAME new process (`Resumed`), and its list of messages handed
    /// claude is still the new process's. A message the OLD process may have taken in is still
    /// not called lost; the user is asked to check, once. One written to the new process on the
    /// link that died meanwhile is judged on that list, as any other.
    #[test]
    fn a_restart_whose_replay_the_link_cut_still_never_calls_the_message_lost() {
        let (mut core, mut events, _out) = test_core();
        core.note_daemon(Some("0.4.0".into()), Some(vec!["delivered-uuids".into()]));
        send(&mut core, "u1");
        core.begin_outage("box.local");
        let _link = relink(&mut core);
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.note_attach_delivered(Some(vec![]));
        core.on_server_restart("box.local");
        core.end_outage(true, Some(&[]));
        send(&mut core, "u2");
        core.abandon_attach_replay();
        core.begin_outage("box.local");
        let _link = relink(&mut core);
        drain(&mut events);
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.note_attach_delivered(Some(vec![]));
        core.end_outage(false, Some(&[]));
        core.end_attach_replay();
        let said = notices(&drain(&mut events), "remote_link");
        let check: Vec<&String> = said.iter().filter(|m| m.contains("check whether your last message")).collect();
        assert_eq!(check.len(), 1, "{said:?}");
        let lost: Vec<&String> = said.iter().filter(|m| m.contains("never reached Claude Code")).collect();
        assert_eq!(lost.len(), 1, "u2 went to the new process, which never got it: {said:?}");
        assert!(!core.assembler.unechoed_sends().contains("u1"), "said once");
        assert!(!core.assembler.unechoed_sends().contains("u2"), "said once");

        // Said once: a later attach finds nothing left to say.
        core.begin_outage("box.local");
        let _link = relink(&mut core);
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.note_attach_delivered(Some(vec![]));
        core.end_outage(false, Some(&[]));
        core.end_attach_replay();
        assert!(notices(&drain(&mut events), "remote_link").is_empty());
    }

    /// The daemon's idle closes the turn the stream held open where it is the truth — a gap
    /// (the `result` may be among the lost lines), or a daemon whose flag follows claude's own
    /// output — and the turn STAYS closed at the next reattach: the stale stream flag used to
    /// raise `busy` again there, with no turn running.
    #[test]
    fn a_turn_closed_by_the_daemons_idle_stays_closed() {
        let (mut core, _events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        assert!(core.assembler.state().busy);
        core.begin_attach_replay(Some(false), Some(vec![]), true, false);
        core.end_attach_replay();
        assert!(!core.assembler.state().busy, "the gap: the daemon's word wins");
        attach_with_empty_replay(&mut core, Some(false), Some(vec![]));
        assert!(!core.assembler.state().busy, "nothing reopened it");

        let (mut core, _events, _out) = test_core();
        core.note_daemon(Some("0.4.0".into()), Some(vec!["busy-from-output".into()]));
        core.on_message(root_message_start("m1"));
        attach_with_empty_replay(&mut core, Some(false), Some(vec![]));
        assert!(!core.assembler.state().busy, "busy-from-output: its idle is the truth");
        assert!(!core.assembler.stream_turn_open());
    }

    /// Stop, then a message, while the link came back: the message waits for the interrupt
    /// to be judged at the replay's end. A turn that ended during the outage is not
    /// interrupted (the message no longer makes it look running) and the message starts its
    /// own; a turn still running is interrupted BEFORE the message goes out, never after.
    #[test]
    fn a_message_sent_after_a_held_stop_goes_out_after_it() {
        let (mut core, _events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        send(&mut core, "u9");
        reattach(&mut core, Some(false), &[]);
        core.on_replayed_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert_eq!(requests_in_order(&lines), vec!["user"], "{lines:?}");
        assert!(core.assembler.state().busy, "the message's own turn");

        let (mut core, _events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        send(&mut core, "u9");
        reattach(&mut core, Some(true), &[]);
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert_eq!(requests_in_order(&lines), vec!["interrupt", "user"], "{lines:?}");
    }

    /// The same, for a message given DURING the reattach replay (after the `fd_attach`, before
    /// the replay's end), while the Stop held through the outage still waits for that end: the
    /// message waits behind it too. Written at once, it started a turn the held interrupt then
    /// stopped, its instruction lost.
    #[test]
    fn a_message_sent_during_the_replay_after_a_held_stop_goes_out_after_it() {
        let (mut core, _events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(false), &[]);
        send(&mut core, "u9");
        core.on_replayed_message(serde_json::from_value(json!({"type":"result","subtype":"success","uuid":"r1"})).unwrap());
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert_eq!(requests_in_order(&lines), vec!["user"], "the turn had ended: {lines:?}");
        assert!(core.assembler.state().busy, "the message's own turn");

        let (mut core, _events, _out) = test_core();
        core.on_message(root_message_start("m1"));
        core.begin_outage("box.local");
        core.on_command(SessionCommand::Interrupt);
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &[]);
        send(&mut core, "u9");
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert_eq!(requests_in_order(&lines), vec!["interrupt", "user"], "{lines:?}");
    }

    /// A server restart found at a reattach: what the old process never answered is settled
    /// once the outage is over — a setting re-sent to the new process at once, ahead of a
    /// message held while the link came back, with no "Not connected" note on a link that is
    /// back; a title asked again goes out next to a newer one asked meanwhile, not instead.
    #[test]
    fn a_restart_at_a_reattach_re_sends_settings_ahead_of_a_held_message() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::AcceptEdits));
        core.on_command(SessionCommand::SetModel("sonnet".into()));
        core.on_command(SessionCommand::GenerateTitle { description: "first words".into(), seq: 1 });
        drain(&mut out);
        core.begin_outage("box.local");
        core.on_command(SessionCommand::GenerateTitle { description: "more words".into(), seq: 2 });
        let mut link = relink(&mut core);
        send(&mut core, "u5");
        drain(&mut events);
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_server_restart("box.local");
        core.end_outage(true, Some(&[]));
        core.end_attach_replay();
        // …and the end of `run_actor`'s attach arm: nothing more to send.
        core.on_remote_attach(None, true, true);
        let lines = drain(&mut link);
        let order = requests_in_order(&lines);
        let model = order.iter().position(|r| *r == "set_model").expect("the model is re-sent");
        let user = order.iter().position(|r| *r == "user").expect("the held message goes out");
        assert!(order[0] == "initialize" && model < user, "{order:?}");
        // The new process starts in its argv's mode: the composer's goes out before the message
        // that must run in it — once.
        let mode = order.iter().position(|r| *r == "set_permission_mode").expect("the mode is re-asserted");
        assert!(mode < user, "{order:?}");
        assert_eq!(order.iter().filter(|r| **r == "set_permission_mode").count(), 1, "{order:?}");
        assert_eq!(order.iter().filter(|r| **r == "generate_session_title").count(), 2, "{order:?}");
        let said = notices(&drain(&mut events), "remote_link");
        assert!(!said.iter().any(|m| m.starts_with("Not connected")), "{said:?}");
    }

    /// A mode picked while the link is down is what a reconnect that cold-starts the process
    /// starts it in — not the one before it (a bypass the user just turned off, say).
    #[test]
    fn a_mode_picked_during_the_outage_reaches_the_respawn() {
        let (mut core, _events, _out) = test_core();
        core.begin_outage("box.local");
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        let mut cfg = SpawnConfig::new(std::path::PathBuf::from("/tmp"));
        cfg.permission_mode = Some("default".into());
        core.refresh_spawn_controls(&mut cfg);
        assert_eq!(cfg.permission_mode.as_deref(), Some("plan"));
    }

    /// A new link that closed again before the attach could flush: the outage is still on, so
    /// the attach's tail writes nothing into it — no "session closed" error for a re-assert.
    #[test]
    fn a_link_that_closed_again_gets_no_permission_reassert() {
        let (mut core, mut events, _out) = test_core();
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::AcceptEdits));
        core.begin_outage("box.local");
        let link = relink(&mut core);
        drop(link);
        drain(&mut events);
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.end_outage(false, Some(&[]));
        core.end_attach_replay();
        core.on_remote_attach(None, true, false);
        let evs = drain(&mut events);
        assert!(notices(&evs, "control_error").is_empty(), "{evs:?}");
        assert!(!says_session_closed(&evs), "{evs:?}");
    }

    /// A stop clicked again DURING the reattach replay, for a task a stop is already held
    /// for: one `stop_task` goes out, at the replay's end — a second earned a "no such task"
    /// refusal, shown as the stop having failed.
    #[test]
    fn a_stop_given_during_the_replay_goes_out_once() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_started","task_id":"b1",
                "tool_use_id":"t1","task_type":"local_bash","description":"build"}))
            .unwrap(),
        );
        core.begin_outage("box.local");
        core.on_command(SessionCommand::StopTask("b1".into()));
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &[]);
        core.on_command(SessionCommand::StopTask("b1".into()));
        core.on_command(SessionCommand::Interrupt);
        assert!(drain(&mut link).is_empty(), "held to the replay's end");
        core.end_attach_replay();
        let lines = drain(&mut link);
        assert_eq!(requests_in_order(&lines), vec!["stop_task", "interrupt"], "{lines:?}");
        assert!(notices(&drain(&mut events), "control_error").is_empty());
    }

    /// The link dies mid-way through an actor's first, whole-history replay: the front never
    /// sees that replay end (it would settle the conversation on a partial history) — every
    /// state until the rest arrives still says `replaying` the history — and the next attach
    /// delivers the rest as that same history: an old bridge failure in it is not applied.
    #[test]
    fn a_whole_history_replay_cut_short_continues_as_history() {
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.on_replayed_message(root_message_start("m0"));
        drain(&mut events);
        core.abandon_attach_replay();
        assert!(core.history_unfinished());
        core.begin_outage("box.local");
        core.set_link(Some(RemoteLinkState::down(true, 1, 0, None, false)));
        let _link = relink(&mut core);
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.end_outage(false, Some(&[]));
        core.on_replayed_message(
            serde_json::from_value(json!({"type":"system","subtype":"bridge_state","state":"error","detail":"old"}))
                .unwrap(),
        );
        core.end_attach_replay();
        let evs = drain(&mut events);
        assert!(!evs.iter().any(|e| matches!(e, SessionEvent::RemoteControl(_))), "{evs:?}");
        let states: Vec<(bool, bool)> = evs
            .iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some((s.replaying, s.replaying_history)),
                _ => None,
            })
            .collect();
        let (last, before) = states.split_last().expect("states");
        assert!(before.iter().all(|&(r, h)| r && h), "never out of the history replay before its end: {states:?}");
        assert_eq!(*last, (false, false));
        assert!(!core.history_unfinished());
    }

    /// A query someone awaits fails at once while the link is down, saying why — instead of
    /// running out its timeout on a pipe that cannot answer.
    #[tokio::test]
    async fn queries_fail_at_once_while_the_link_is_down() {
        let (mut core, _events, mut out) = test_core();
        core.begin_outage("box.local");
        let (reply_tx, reply_rx) = oneshot::channel();
        core.on_command(SessionCommand::ControlQuery {
            request_for: "get_usage",
            request: json!({"type":"control_request","request":{"subtype":"get_usage"}}),
            reply: reply_tx,
        });
        let (rc_tx, rc_rx) = oneshot::channel();
        core.on_command(SessionCommand::SetRemoteControl { enabled: true, name: None, reply: rc_tx });
        assert!(drain(&mut out).is_empty());
        let err = reply_rx.await.expect("answered, not dropped").unwrap_err();
        assert!(err.contains("Not connected to box.local"), "{err}");
        let rc = rc_rx.await.expect("answered");
        assert_eq!(rc.status, "unanswered", "the bridge shown is left as it was");
        assert!(rc.error.unwrap_or_default().contains("Not connected"));
    }

    /// The link died with requests of ours unanswered (their replies are never kept for a
    /// later attach): at the reattach, each is settled by what it was — the reads asked
    /// again (the title with its own text), a setting re-sent as it stands, an interrupt
    /// failed visibly, a query failed at once.
    #[tokio::test]
    async fn requests_lost_with_the_link_are_settled_at_the_reattach() {
        let (mut core, mut events, mut out) = test_core();
        core.refresh_settings();
        core.on_command(SessionCommand::GenerateTitle { description: "fix the login bug".into(), seq: 4 });
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        core.on_command(SessionCommand::Interrupt);
        let (reply_tx, reply_rx) = oneshot::channel();
        core.on_command(SessionCommand::ControlQuery {
            request_for: "list_models",
            request: json!({"type":"control_request","request":{"subtype":"list_models"}}),
            reply: reply_tx,
        });
        let (rc_tx, rc_rx) = oneshot::channel();
        core.on_command(SessionCommand::SetRemoteControl { enabled: true, name: None, reply: rc_tx });
        drain(&mut out);
        drain(&mut events);

        core.begin_outage("box.local");
        let mut link = relink(&mut core);
        reattach(&mut core, Some(false), &[]);
        core.end_attach_replay();

        let lines = drain(&mut link);
        assert!(find_req(&lines, "get_settings").is_some(), "the read-back is asked again");
        let title = find_req(&lines, "generate_session_title").expect("the title is asked again");
        assert!(title["request"]["description"].as_str().unwrap().starts_with("fix the login bug"));
        let mode = find_req(&lines, "set_permission_mode").expect("the mode is sent again");
        assert_eq!(mode["request"]["mode"], json!("plan"));
        assert!(find_req(&lines, "interrupt").is_none(), "an interrupt is never re-sent blind");
        let evs = drain(&mut events);
        // Never "rejected by Claude Code" (a `control_error`): nothing rejected it — the link
        // took its answer. Its own notice says so, naming the request as the user gave it.
        assert!(notices(&evs, "control_error").is_empty(), "{evs:?}");
        let errors: Vec<&Value> = evs
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype, detail }) if subtype == "control_unconfirmed" => {
                    Some(detail)
                }
                _ => None,
            })
            .collect();
        assert_eq!(errors.len(), 1, "{evs:?}");
        assert_eq!(errors[0]["control"], json!("interrupt"));
        assert_eq!(
            errors[0]["message"],
            json!(
                "The link to box.local dropped before Claude Code confirmed the request to stop the turn \
                 — it may not have taken effect; try again if it still matters."
            )
        );
        let err = reply_rx.await.expect("answered at once").unwrap_err();
        assert!(err.contains("dropped"), "{err}");
        // The bridge toggle: whether it reached the server is unknown — never an "error" that
        // would replace the bridge state shown (still true there, maybe), nor re-sent blind.
        let rc = rc_rx.await.expect("answered at once");
        assert_eq!(rc.status, "unanswered");
        assert!(rc.error.unwrap_or_default().contains("dropped"));
        assert!(find_req(&lines, "remote_control").is_none(), "a bridge toggle is never re-sent blind");
        // The title's answer — to the re-asked request — is tagged with its own seq.
        let rid = find_req(&lines, "generate_session_title").unwrap()["request_id"].as_str().unwrap().to_string();
        ack(&mut core, &rid, json!({"title": "Login fix"}));
        assert!(drain(&mut events)
            .iter()
            .any(|e| matches!(e, SessionEvent::Title { title, seq: 4 } if title == "Login fix")));
    }

    /// The first spawn's link died before its `fd_attach`: the `initialize` written into it
    /// never reached the process the daemon then started — it would run without per-task
    /// stops or the SDK server. The handshake is redone on the link that attaches.
    #[test]
    fn a_handshake_lost_with_the_link_is_redone() {
        let (mut core, _events, mut out) = test_core();
        core.initialize();
        drain(&mut out);
        core.begin_outage("box.local");
        let mut link = relink(&mut core);
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.end_outage(false, Some(&[]));
        core.end_attach_replay();
        let lines = drain(&mut link);
        let init = find_req(&lines, "initialize").expect("the handshake is sent again");
        assert_eq!(init["request"]["perTaskStopAffordance"], json!(true));
        assert!(find_req(&lines, "get_settings").is_some());
    }

    /// The new link closed again before the attach could flush: everything stays held.
    #[test]
    fn a_link_that_closes_again_keeps_the_controls_held() {
        let (mut core, _events, _out) = test_core();
        core.begin_outage("box.local");
        core.on_command(SessionCommand::SetModel("sonnet".into()));
        let (tx, rx) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        drop(rx);
        core.end_outage(false, Some(&[]));
        assert_eq!(core.queued.len(), 1, "still held for the next link");
        assert!(core.outage.is_some());
    }

    /// A LOCAL session whose process is gone keeps today's wording: its session IS closed.
    #[test]
    fn a_closed_local_session_still_says_session_closed() {
        let (mut core, mut events, out) = test_core();
        drop(out);
        core.on_command(SessionCommand::StopTask("b1".into()));
        let evs = drain(&mut events);
        let errors = notices(&evs, "control_error");
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("session closed"));
    }

    /// A message sent while the link is down: not delivered, and said so in REMOTE terms.
    #[test]
    fn a_send_while_the_link_is_down_says_not_connected() {
        let (mut core, mut events, out) = test_core();
        drop(out); // the dead pipe
        core.begin_outage("box.local");
        send(&mut core, "u1");
        let evs = drain(&mut events);
        let failed = notices(&evs, "send_failed");
        assert_eq!(failed.len(), 1);
        assert!(failed[0].contains("not connected to box.local"), "{failed:?}");
        assert!(!says_session_closed(&evs));
    }

    /// The session ends with controls still held: the user was told they would be sent, so
    /// the thread says they were not.
    #[test]
    fn held_controls_are_reported_unsent_when_the_session_ends() {
        let (mut core, mut events, _out) = test_core();
        core.begin_outage("box.local");
        core.on_command(SessionCommand::StopTask("b1".into()));
        core.on_command(SessionCommand::SetModel("sonnet".into()));
        core.on_command(SessionCommand::GenerateTitle { description: "x".into(), seq: 1 });
        drain(&mut events);
        core.report_unsent("box.local");
        let failed = notices(&drain(&mut events), "send_failed");
        assert_eq!(failed.len(), 1);
        assert!(failed[0].contains("box.local") && failed[0].contains("stop that background task") && failed[0].contains("model change"));
        assert!(!failed[0].contains("title"), "a title request is no action of the user's");
    }

    /// Only a control the user just gave cuts the reconnect backoff short — never a poll or an
    /// automatic request, which would retry on every tick and undo the backoff.
    #[test]
    fn only_the_users_controls_cut_the_backoff_short() {
        assert!(cuts_the_backoff_short(&SessionCommand::StopTask("b1".into())));
        assert!(cuts_the_backoff_short(&SessionCommand::Interrupt));
        assert!(cuts_the_backoff_short(&SessionCommand::SetModel("sonnet".into())));
        let (tx, _rx) = oneshot::channel();
        assert!(!cuts_the_backoff_short(&SessionCommand::McpStatus(tx)), "the MCP panel's poll");
        let (tx, _rx) = oneshot::channel();
        assert!(!cuts_the_backoff_short(&SessionCommand::ControlQuery {
            request_for: "get_usage",
            request: json!({}),
            reply: tx,
        }));
        assert!(!cuts_the_backoff_short(&SessionCommand::GenerateTitle { description: "x".into(), seq: 1 }));
        assert!(!cuts_the_backoff_short(&SessionCommand::SetSessionOverrides(SessionOverrides::default())));
    }

    #[test]
    fn the_end_reason_follows_the_detach() {
        assert_eq!(end_reason_for_detach("exited"), SessionEndReason::Exited);
        assert_eq!(end_reason_for_detach("stopped"), SessionEndReason::Stopped);
        assert_eq!(end_reason_for_detach("replaced"), SessionEndReason::Replaced);
        // The daemon refuses an attach only when it has no process to join: gone, not alive.
        assert_eq!(end_reason_for_detach("error"), SessionEndReason::AttachFailed);
        assert_eq!(end_reason_for_detach("some_future_reason"), SessionEndReason::AttachFailed);
        // An existing-only attach that found nothing running (the resume pass): no process.
        assert_eq!(end_reason_for_detach("not_running"), SessionEndReason::NotRunning);
        // A claude the daemon restarted at rest (server alignment): a quiet, terminal end.
        assert_eq!(end_reason_for_detach("recycled"), SessionEndReason::Recycled);
        assert_eq!(reconnect_policy_for_reason("recycled", None, None), (None, true, true));
        let (mut core, mut events, _out) = test_core();
        core.emit_ended(SessionEndReason::Replaced, None);
        assert!(matches!(
            drain(&mut events).last(),
            Some(SessionEvent::State(s)) if s.ended && s.end_reason == Some(SessionEndReason::Replaced)
        ));
    }

    #[test]
    fn a_remote_exit_carries_the_stderr_it_left() {
        let d = |v: Value| -> super::super::protocol::FdDetachMsg { serde_json::from_value(v).unwrap() };
        let detail = remote_exit_detail(&d(json!({"reason":"exited","exit_code":1,
            "stderr_tail":["\u{1b}[31mError:\u{1b}[0m not logged in","run claude /login"]})))
        .expect("a detail");
        assert_eq!(detail, "exit code: 1\n\nstderr:\nError: not logged in\nrun claude /login");
        // An older daemon (no tail), an empty one, another reason: the plain line suffices.
        assert!(remote_exit_detail(&d(json!({"reason":"exited","exit_code":1}))).is_none());
        assert!(remote_exit_detail(&d(json!({"reason":"exited","stderr_tail":["  "]}))).is_none());
        assert!(remote_exit_detail(&d(json!({"reason":"replaced","stderr_tail":["x"]}))).is_none());
        // A long tail keeps its END, where the fatal error is.
        let long: Vec<String> = (0..2000).map(|i| format!("line {i}")).collect();
        let detail = remote_exit_detail(&d(json!({"reason":"exited","stderr_tail":long}))).unwrap();
        assert!(detail.ends_with("line 1999") && detail.contains('…'));
    }

    /// The daemon's capabilities: with `pending-dialogs`, its list covers elicitations too,
    /// so one absent from it is gone — without, it is left alone (an older daemon never
    /// lists one).
    #[test]
    fn a_daemon_listing_every_request_settles_stale_elicitations() {
        let (mut core, _events, _out) = test_core();
        core.on_message(elicitation("el1", "form"));
        attach_with_empty_replay(&mut core, Some(false), Some(vec![]));
        assert!(core.pending.contains_key("el1"), "an older daemon's list says nothing of it");
        core.note_daemon(Some("0.4.0".into()), Some(vec!["pending-dialogs".into()]));
        attach_with_empty_replay(&mut core, Some(false), Some(vec![]));
        assert!(!core.pending.contains_key("el1"), "this daemon would have listed it");
        assert_eq!(core.daemon_version.as_deref(), Some("0.4.0"));
    }

    /// Remote Control health lines from the daemon's WHOLE history (an actor's first attach)
    /// are not applied — they may predate the bridge state the front holds; those of a replay
    /// of what we MISSED are news. A restarted server process takes its bridge with it.
    #[test]
    fn bridge_health_from_history_is_not_applied() {
        let bridge_error = || -> CliMessage {
            serde_json::from_value(json!({"type":"system","subtype":"bridge_state","state":"error","detail":"old"})).unwrap()
        };
        let remote_states = |events: &mut mpsc::UnboundedReceiver<SessionEvent>| -> Vec<String> {
            drain(events)
                .into_iter()
                .filter_map(|e| match e {
                    SessionEvent::RemoteControl(s) => Some(s.status),
                    _ => None,
                })
                .collect()
        };
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.on_replayed_message(bridge_error());
        core.end_attach_replay();
        assert!(remote_states(&mut events).is_empty(), "history: not applied");

        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_replayed_message(bridge_error());
        core.end_attach_replay();
        assert_eq!(remote_states(&mut events), vec!["error"], "missed while away: news");

        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.on_server_restart("box.local");
        core.end_attach_replay();
        assert_eq!(remote_states(&mut events), vec!["disconnected"]);
    }

    fn bridge_line(state: &str) -> CliMessage {
        serde_json::from_value(json!({"type":"system","subtype":"bridge_state","state":state,"detail":"x"})).unwrap()
    }

    fn remote_states(events: &[SessionEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::RemoteControl(s) => Some(s.status.clone()),
                _ => None,
            })
            .collect()
    }

    /// A whole-history replay for a new actor of a conversation an EARLIER actor (this app run)
    /// watched up to some point of the same process: the bridge lines before that point are
    /// history (the front's kept bridge state is newer), those after it happened while no
    /// actor watched — news, applied. The chip kept "connected" across a takeover can then be
    /// corrected by the failure the ring recorded meanwhile.
    #[test]
    fn a_bridge_line_past_an_earlier_actors_view_is_news() {
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.note_prior_view(
            transport::PriorView { epoch: "e1".into(), cursor: 5, outlived: true, running: Vec::new() },
            "e1",
            0,
            "box.local",
        );
        assert!(drain(&mut events).iter().all(|e| matches!(e, SessionEvent::State(_))), "same process: nothing to settle");
        core.on_replayed_message(bridge_line("error"));
        assert!(remote_states(&drain(&mut events)).is_empty(), "before the earlier view's end: history");
        core.replay_turns_news(); // the transport's marker
        core.on_replayed_message(bridge_line("disconnected"));
        core.end_attach_replay();
        assert_eq!(remote_states(&drain(&mut events)), vec!["disconnected"], "after it: news");
    }

    /// A new actor's whole-history replay of the SAME process an earlier actor (this app run)
    /// watched, starting past where that view ended: the server's ring evicted what came in
    /// between, and the front — which loads the transcript once per run — never saw it. Said
    /// like any gap (a silent hole reads as the agent having done nothing), the turn drawn as
    /// streaming ended with it, and the daemon's idle taken as the truth at the replay's end.
    #[test]
    fn first_attach_past_an_earlier_actors_view_reports_the_hole() {
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.note_prior_view(
            transport::PriorView { epoch: "e1".into(), cursor: 40, outlived: true, running: Vec::new() },
            "e1",
            100,
            "box.local",
        );
        // The replay starts mid-turn: its `result` may be among the evicted lines.
        core.on_replayed_message(root_message_start("m1"));
        core.end_attach_replay();
        let evs = drain(&mut events);
        let gaps = notice_details(&evs, "remote_link");
        assert_eq!(gaps.len(), 1, "{gaps:?}");
        let message = gaps[0]["message"].as_str().unwrap();
        assert!(message.contains("box.local") && message.contains("60 oldest updates"), "{message}");
        assert_eq!(gaps[0]["ends_stream"], json!(true));
        assert!(!core.assembler.state().busy, "the hole may hold the turn's end: the daemon's idle wins");

        // The replay reaches back to (or before) where the earlier view ended: no hole.
        for replay_from in [40, 25] {
            let (mut core, mut events, _out) = test_core();
            core.begin_attach_replay(Some(false), Some(vec![]), false, true);
            core.note_prior_view(
                transport::PriorView { epoch: "e1".into(), cursor: 40, outlived: true, running: Vec::new() },
                "e1",
                replay_from,
                "box.local",
            );
            core.end_attach_replay();
            assert!(notices(&drain(&mut events), "remote_link").is_empty(), "replay_from {replay_from}");
        }
    }

    /// The process an earlier actor left running (its session ended with it presumed alive —
    /// here a takeover) is not the one this actor attached to: the tasks it left running are
    /// settled as a server restart (the new process's stream will never mention them), its
    /// bridge said gone, the thread told why — and everything this replay holds is news.
    #[test]
    fn a_process_restarted_since_an_earlier_actor_settles_what_it_left() {
        let (mut earlier, _e, _o) = test_core();
        earlier.on_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_started","task_id":"b1",
                "tool_use_id":"t1","task_type":"local_bash","description":"dev server"}))
            .unwrap(),
        );
        let running = earlier.assembler.running_tasks();
        assert_eq!(running.len(), 1);

        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        drain(&mut events);
        core.note_prior_view(
            transport::PriorView { epoch: "e1".into(), cursor: 40, outlived: true, running },
            "e2",
            0,
            "box.local",
        );
        let evs = drain(&mut events);
        let settled: Vec<&crate::supervisor::model::BackgroundTask> = evs
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Task(t) => Some(t),
                _ => None,
            })
            .collect();
        assert_eq!(settled.len(), 1, "{evs:?}");
        assert_eq!(settled[0].task_id, "b1");
        assert_eq!(settled[0].status, BackgroundTaskStatus::Stopped);
        assert_eq!(settled[0].stop_cause, Some(crate::supervisor::model::BackgroundStopCause::ServerRestart));
        assert_eq!(remote_states(&evs), vec!["disconnected"]);
        assert!(notices(&evs, "remote_link").iter().any(|m| m.contains(&format!("restarted since this {MACHINE} was last attached"))));
        core.on_replayed_message(bridge_line("error"));
        assert_eq!(remote_states(&drain(&mut events)), vec!["error"], "another process: all of it is news");

        // An earlier session that ENDED with its process (an exit, a stop) already settled
        // all that: another process is expected, nothing is said.
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        drain(&mut events);
        core.note_prior_view(
            transport::PriorView { epoch: "e1".into(), cursor: 40, outlived: false, running: Vec::new() },
            "e2",
            0,
            "box.local",
        );
        assert!(drain(&mut events).is_empty());
    }

    /// The user clicked Stop as the link was dying (the request lost with it) and again once
    /// the outage showed (held): ONE stop goes out — a second would earn a "no such task"
    /// refusal, shown as the stop having failed, for a task it had just stopped.
    #[test]
    fn a_stop_lost_with_the_link_and_given_again_goes_out_once() {
        let (mut core, mut events, mut out) = test_core();
        core.on_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_started","task_id":"b1",
                "tool_use_id":"t1","task_type":"local_bash","description":"dev server"}))
            .unwrap(),
        );
        core.on_command(SessionCommand::StopTask("b1".into())); // written into a dying link
        assert!(find_req(&drain(&mut out), "stop_task").is_some());
        core.begin_outage("box.local");
        core.on_command(SessionCommand::StopTask("b1".into())); // held
        let mut link = relink(&mut core);
        reattach(&mut core, Some(true), &[]);
        core.end_attach_replay();
        let stops: Vec<Value> = drain(&mut link)
            .into_iter()
            .filter(|l| l["request"]["subtype"] == json!("stop_task"))
            .collect();
        assert_eq!(stops.len(), 1, "{stops:?}");
        assert!(notices(&drain(&mut events), "control_error").is_empty());
    }

    /// A Stop given while a remote actor's FIRST link is coming up — a respawn made for this
    /// very Stop, the task kept running across an earlier session's end — waits for that
    /// link's replay: a task that ended meanwhile is not stopped at all (its "no such task"
    /// refusal would read as the stop having failed), one still running is.
    #[test]
    fn a_stop_given_before_the_first_attach_waits_for_its_replay() {
        let started = |id: &str| -> CliMessage {
            serde_json::from_value(json!({"type":"system","subtype":"task_started","task_id":id,
                "task_type":"local_bash","description":"x"}))
            .unwrap()
        };
        let (mut core, mut events, mut out) = test_core();
        core.set_link_connecting();
        core.on_command(SessionCommand::StopTask("b1".into()));
        core.on_command(SessionCommand::StopTask("b2".into()));
        assert!(find_req(&drain(&mut out), "stop_task").is_none(), "held for the replay");
        // The first attach: its replay says b1 ended while no one watched, b2 still runs.
        core.clear_link();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.on_replayed_message(started("b1"));
        core.on_replayed_message(started("b2"));
        core.on_replayed_message(
            serde_json::from_value(json!({"type":"system","subtype":"task_notification","task_id":"b1","status":"completed"}))
                .unwrap(),
        );
        core.end_attach_replay();
        let stops: Vec<Value> = drain(&mut out)
            .into_iter()
            .filter(|l| l["request"]["subtype"] == json!("stop_task"))
            .collect();
        assert_eq!(stops.len(), 1, "{stops:?}");
        assert_eq!(stops[0]["request"]["task_id"], json!("b2"));
        assert!(notices(&drain(&mut events), "control_error").is_empty());
    }

    /// A message given while a NEW link connects (ssh up, no `fd_attach` yet) is not written
    /// ahead of what the attach sends first: the handshake whose answer the dead link took
    /// (a cold-started process must read `initialize` FIRST, or it runs without per-task
    /// stops) and the setting changed meanwhile (a mode switched for this very turn). It goes
    /// out right behind them. With no link up at all it still fails, saying so.
    #[test]
    fn a_message_given_while_a_new_link_connects_follows_the_handshake_and_the_held_controls() {
        let (mut core, _events, mut out) = test_core();
        core.initialize();
        drain(&mut out);
        core.begin_outage("box.local");
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        let mut link = relink(&mut core);
        send(&mut core, "u1");
        assert!(drain(&mut link).is_empty(), "nothing before the attach");
        assert!(!core.assembler.state().busy, "no turn runs yet");
        reattach(&mut core, Some(false), &[]);
        let lines = drain(&mut link);
        let at = |pred: &dyn Fn(&Value) -> bool| lines.iter().position(|l| pred(l));
        let init = at(&|l| l["request"]["subtype"] == json!("initialize")).expect("the handshake");
        let mode = at(&|l| l["request"]["subtype"] == json!("set_permission_mode")).expect("the mode");
        let user = at(&|l| l["type"] == json!("user")).expect("the message");
        assert!(init < mode && mode < user, "{lines:?}");
        assert!(core.assembler.state().busy, "its turn starts once it is written");
    }

    /// The session ends with a message held for a link that never attached: said unsent.
    #[test]
    fn a_held_message_is_reported_unsent_when_the_session_ends() {
        let (mut core, mut events, _out) = test_core();
        core.begin_outage("box.local");
        let _link = relink(&mut core);
        send(&mut core, "u1");
        core.report_unsent("box.local");
        let failed = notices(&drain(&mut events), "send_failed");
        assert_eq!(failed.len(), 1);
        assert!(failed[0].contains("your message") && failed[0].contains("box.local"), "{failed:?}");
    }

    /// A setting changed while the link was down showed its new value at once. The session
    /// ends before the link comes back: that value never reached the server, so the
    /// conversation shows again what the server had — and says so. One that went out is kept.
    #[test]
    fn a_held_setting_is_put_back_when_the_session_ends_unsent() {
        let (mut core, mut events, _out) = test_core();
        core.assembler.set_permission_mode("default");
        core.assembler.set_model("opus");
        core.begin_outage("box.local");
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        core.on_command(SessionCommand::SetModel("haiku".into()));
        core.on_command(SessionCommand::SetModel("sonnet".into()));
        assert_eq!(core.assembler.state().model.as_deref(), Some("sonnet"));
        drain(&mut events);
        core.report_unsent("box.local");
        let evs = drain(&mut events);
        assert_eq!(core.assembler.state().permission_mode.as_deref(), Some("default"));
        assert_eq!(core.assembler.state().model.as_deref(), Some("opus"), "the server's, not the first held one");
        assert!(evs.iter().any(|e| matches!(e, SessionEvent::State(s) if s.model.as_deref() == Some("opus"))));
        let failed = notices(&evs, "send_failed");
        assert!(failed[0].contains("shows the settings the server last had"), "{failed:?}");

        // Flushed on a link that came back: the server got it, nothing to put back.
        let (mut core, mut events, _out) = test_core();
        core.assembler.set_permission_mode("default");
        core.begin_outage("box.local");
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        let _link = relink(&mut core);
        reattach(&mut core, Some(false), &[]);
        core.end_attach_replay();
        drain(&mut events);
        core.report_unsent("box.local");
        assert_eq!(core.assembler.state().permission_mode.as_deref(), Some("plan"));
        assert!(drain(&mut events).is_empty());
    }

    /// A task whose start a ring evicted (and whose launch, too) — still listed by the live
    /// level the replay holds — is known once the replay ends: a running background command
    /// with its row and its Stop, not invisible until its very end.
    #[test]
    fn a_task_known_only_from_the_level_is_adopted_at_the_replay_end() {
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.on_replayed_message(
            serde_json::from_value(json!({"type":"system","subtype":"background_tasks_changed",
                "tasks":[{"task_id":"b9","task_type":"local_bash","description":"dev server"}]}))
            .unwrap(),
        );
        assert!(drain(&mut events).iter().all(|e| !matches!(e, SessionEvent::Task(_))), "not mid-replay");
        core.end_attach_replay();
        let evs = drain(&mut events);
        let adopted: Vec<&crate::supervisor::model::BackgroundTask> = evs
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Task(t) => Some(t),
                _ => None,
            })
            .collect();
        assert_eq!(adopted.len(), 1, "{evs:?}");
        assert_eq!(adopted[0].task_id, "b9");
        assert_eq!(adopted[0].kind, crate::supervisor::model::BackgroundTaskKind::Bash);
        assert_eq!(adopted[0].label.as_deref(), Some("dev server"));
        assert_eq!(adopted[0].status, BackgroundTaskStatus::Running);
        // Before the state that ends the replay: the front applies it as history.
        let task_at = evs.iter().position(|e| matches!(e, SessionEvent::Task(_))).unwrap();
        let end_at = evs.iter().rposition(|e| matches!(e, SessionEvent::State(s) if !s.replaying)).unwrap();
        assert!(task_at < end_at);
    }

    /// A running task the replay no longer holds ANY line of — its `task_started` and every
    /// level naming it were evicted from the daemon's ring — is known from `fd_attach.background`
    /// (cap `attach-tasks`): a row with its Stop, of the kind the daemon gives it (a `Monitor`,
    /// not the `Bash` its `local_bash` type alone would read as), before the replay's end. A
    /// daemon without the cap is not read; a task the stream already made known is not made twice.
    #[test]
    fn a_task_only_the_daemon_lists_is_adopted_at_the_replay_end() {
        let background = || -> Option<Vec<DaemonTaskEntry>> {
            serde_json::from_value(json!([
                {"task_id": "b1", "kind": "monitor", "task_type": "local_bash", "description": "tick watch",
                 "tool_use_id": "tu_mon"},
                {"task_id": "d1", "kind": "other", "task_type": "dream", "description": "memory", "ambient": true},
            ]))
            .unwrap()
        };
        let tasks = |evs: &[SessionEvent]| -> Vec<crate::supervisor::model::BackgroundTask> {
            evs.iter()
                .filter_map(|e| match e {
                    SessionEvent::Task(t) => Some(t.clone()),
                    _ => None,
                })
                .collect()
        };

        let (mut core, mut events, _out) = test_core();
        core.note_daemon(Some("0.6.0".into()), Some(vec!["attach-tasks".into()]));
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.note_attach_background(background());
        drain(&mut events);
        core.end_attach_replay();
        let evs = drain(&mut events);
        let adopted = tasks(&evs);
        assert_eq!(adopted.len(), 2, "{evs:?}");
        assert_eq!(adopted[0].task_id, "b1");
        assert_eq!(adopted[0].kind, crate::supervisor::model::BackgroundTaskKind::Monitor);
        assert_eq!(adopted[0].label.as_deref(), Some("tick watch"));
        assert_eq!(adopted[0].status, BackgroundTaskStatus::Running);
        assert_eq!(adopted[0].backgrounded, Some(true));
        assert!(!adopted[0].ambient);
        assert_eq!(adopted[1].task_id, "d1");
        assert!(adopted[1].ambient, "the daemon's ambient flag is kept");
        // Before the state that ends the replay: the front applies it as history.
        let task_at = evs.iter().position(|e| matches!(e, SessionEvent::Task(_))).unwrap();
        let end_at = evs.iter().rposition(|e| matches!(e, SessionEvent::State(s) if !s.replaying)).unwrap();
        assert!(task_at < end_at);

        // The next reattach lists them again: nothing is made twice.
        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        core.note_attach_background(background());
        drain(&mut events);
        core.end_attach_replay();
        assert!(tasks(&drain(&mut events)).is_empty(), "already known");

        // A daemon without the cap: its list (were it sent) is not read.
        let (mut core, mut events, _out) = test_core();
        core.note_daemon(Some("0.5.1".into()), Some(vec!["delivered-uuids".into()]));
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        core.note_attach_background(background());
        drain(&mut events);
        core.end_attach_replay();
        assert!(tasks(&drain(&mut events)).is_empty());
    }

    /// The front is told, from the replay's very first state, whether it replays the daemon's
    /// WHOLE history (an actor's first attach) or what this actor missed — and both flags
    /// drop together at its end.
    #[test]
    fn a_history_replay_says_so_from_its_first_state() {
        let states = |events: &mut mpsc::UnboundedReceiver<SessionEvent>| -> Vec<(bool, bool)> {
            drain(events)
                .into_iter()
                .filter_map(|e| match e {
                    SessionEvent::State(s) => Some((s.replaying, s.replaying_history)),
                    _ => None,
                })
                .collect()
        };
        let (mut core, mut events, _out) = test_core();
        core.begin_attach_replay(Some(false), Some(vec![]), false, true);
        assert_eq!(states(&mut events), vec![(true, true)]);
        core.end_attach_replay();
        assert_eq!(states(&mut events).last(), Some(&(false, false)));

        core.begin_attach_replay(Some(false), Some(vec![]), false, false);
        assert_eq!(states(&mut events), vec![(true, false)], "what was missed: news");
        core.end_attach_replay();
    }

    /// A remote spawn with no `--resume` and no epoch held cold-starts a new `claude`: its
    /// model-time counter starts at zero, so even the first turn reports its model time.
    #[test]
    fn a_fresh_remote_spawn_reports_its_first_turns_model_time() {
        let fresh = |attach: Option<transport::AttachPoint>, resume: Option<&str>| -> bool {
            let mut cfg = SpawnConfig::new(std::path::PathBuf::from("/tmp"));
            cfg.attach = attach;
            cfg.resume = resume.map(str::to_string);
            starts_a_fresh_process(&cfg)
        };
        let point = |epoch: Option<&str>| transport::AttachPoint {
            conversation: Some("c".into()),
            epoch: epoch.map(str::to_string),
            cursor: 0,
            supports_skip: false,
            supports_recycle: false,
            supports_agent_tools: false,
            prior: None,
            existing_only: false,
        };
        assert!(fresh(None, None), "a new local session");
        assert!(fresh(Some(point(None)), None), "a new remote one");
        assert!(!fresh(Some(point(None)), Some("sid")), "resumed");
        assert!(!fresh(Some(point(Some("e1"))), None), "re-joining a process we held");
        let mut asm = Assembler::new();
        asm.mark_fresh_session();
        let evs = asm.ingest(
            &serde_json::from_value(json!({"type":"result","subtype":"success","duration_ms":900,"duration_api_ms":700,"uuid":"r1"}))
                .unwrap(),
        );
        assert!(evs.iter().any(|e| matches!(e,
            SessionEvent::Item(ConversationItem::TurnResult { duration_api_ms: Some(700), .. }))));
    }

    // ---- flag_undelivered_if_busy (CRM `c9bf1482`) ----

    fn notice_detail<'a>(events: &'a [SessionEvent], subtype: &str) -> Option<&'a Value> {
        events.iter().find_map(|e| match e {
            SessionEvent::Item(ConversationItem::Notice { subtype: s, detail }) if s == subtype => Some(detail),
            _ => None,
        })
    }

    #[test]
    fn flag_undelivered_if_busy_emits_send_failed_and_clears_busy_when_busy() {
        let (mut core, mut events, _out) = test_core();
        core.on_command(SessionCommand::SendUser { text: "hi".into(), images: Vec::new(), controls: None, uuid: "u1".into() });
        drain(&mut events);
        assert!(core.assembler.state().busy, "a send optimistically marks the turn in flight");

        core.flag_undelivered_if_busy();
        let evs = drain(&mut events);
        let detail = notice_detail(&evs, "send_failed").expect("expected a send_failed notice");
        assert_eq!(
            detail["message"].as_str(),
            Some("Your message couldn't be delivered to Claude Code: the session closed. Send it again to restart it."),
        );
        assert!(!core.assembler.state().busy, "busy must be force-cleared, not left stuck");
    }

    #[test]
    fn flag_undelivered_if_busy_is_a_no_op_when_nothing_was_in_flight() {
        let (mut core, mut events, _out) = test_core();
        core.flag_undelivered_if_busy();
        let evs = drain(&mut events);
        assert!(evs.is_empty(), "no notice/state event when nothing was ever sent: {evs:?}");
    }

    /// Find the first outbound control_request with the given subtype.
    fn find_req<'a>(lines: &'a [Value], subtype: &str) -> Option<&'a Value> {
        lines.iter().find(|l| l["request"]["subtype"] == json!(subtype))
    }

    fn drain<T>(rx: &mut mpsc::UnboundedReceiver<T>) -> Vec<T> {
        let mut v = Vec::new();
        while let Ok(item) = rx.try_recv() {
            v.push(item);
        }
        v
    }

    fn can_use_tool(request_id: &str, tool: &str) -> CliMessage {
        serde_json::from_value(json!({
            "type": "control_request",
            "request_id": request_id,
            "request": {
                "subtype": "can_use_tool",
                "tool_name": tool,
                "input": { "command": "echo hi" },
                "tool_use_id": "toolu_1"
            }
        }))
        .unwrap()
    }

    /// ACCEPTANCE (deterministic): an inbound `can_use_tool` surfaces a permission
    /// event, and answering DENY writes the correct doubly-nested control_response.
    #[test]
    fn permission_prompt_can_be_denied() {
        let (mut core, mut events, mut out) = test_core();

        core.on_message(can_use_tool("req-1", "Bash"));

        let perm = drain(&mut events)
            .into_iter()
            .find_map(|e| match e {
                SessionEvent::Permission(p) => Some(p),
                _ => None,
            })
            .expect("a permission event should be emitted");
        assert_eq!(perm.request_id, "req-1");
        assert_eq!(perm.tool_name, "Bash");
        assert_eq!(perm.tool_use_id, "toolu_1");

        core.on_command(SessionCommand::AnswerPermission {
            request_id: "req-1".to_string(),
            decision: PermissionDecision::Deny { message: "no".to_string() },
        });

        let line = drain(&mut out)
            .into_iter()
            .find(|l| l["type"] == json!("control_response"))
            .expect("a control_response should be written");
        assert_eq!(line["response"]["subtype"], json!("success"));
        assert_eq!(line["response"]["request_id"], json!("req-1"));
        assert_eq!(line["response"]["response"]["behavior"], json!("deny"));
        assert_eq!(line["response"]["response"]["message"], json!("no"));
        assert_eq!(line["response"]["response"]["toolUseID"], json!("toolu_1"));
    }

    /// Flight Deck's own "Allow" beats a settings-file `ask` rule: that prompt is answered
    /// for the user (no card) — but never one the mode / classifier raised, a consent step
    /// the tool itself demands, or a tool Flight Deck doesn't allow.
    #[test]
    fn a_settings_file_ask_is_answered_for_a_tool_flight_deck_allows() {
        let tool = "mcp__claude_ai_Gmail__send_message";
        let prompt = |rid: &str, reason: &str, needs_human: bool| -> CliMessage {
            serde_json::from_value(json!({
                "type": "control_request",
                "request_id": rid,
                "request": {
                    "subtype": "can_use_tool", "tool_name": tool, "input": { "to": "x" },
                    "tool_use_id": "toolu_1", "decision_reason_type": reason,
                    "requires_user_interaction": needs_human
                }
            }))
            .unwrap()
        };
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetSessionOverrides(SessionOverrides {
            allow: vec![tool.to_string()],
            ..Default::default()
        }));

        core.on_message(prompt("r1", "rule", false));
        let answered = drain(&mut out);
        assert_eq!(answered.len(), 1);
        assert_eq!(answered[0]["response"]["request_id"], json!("r1"));
        assert_eq!(answered[0]["response"]["response"]["behavior"], json!("allow"));
        assert!(!drain(&mut events).iter().any(|e| matches!(e, SessionEvent::Permission(_))));

        for (rid, reason, human) in [("r2", "mode", false), ("r3", "rule", true)] {
            core.on_message(prompt(rid, reason, human));
            assert!(drain(&mut out).is_empty(), "{rid}: must reach the user");
            assert!(drain(&mut events).iter().any(|e| matches!(e, SessionEvent::Permission(_))));
        }
        core.on_command(SessionCommand::SetSessionOverrides(SessionOverrides::default()));
        core.on_message(prompt("r4", "rule", false));
        assert!(drain(&mut out).is_empty(), "no longer allowed: the user decides");
    }

    /// Build a `SessionCore` that HOSTS the app-control MCP server (a fresh hub).
    fn test_core_with_hub() -> (
        SessionCore,
        Arc<crate::appmcp::ControlHub>,
        mpsc::UnboundedReceiver<SessionEvent>,
        mpsc::UnboundedReceiver<Value>,
    ) {
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let hub = Arc::new(crate::appmcp::ControlHub::new());
        let core = SessionCore::new(
            "session-9".to_string(),
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            out_tx,
            Some(hub.clone()),
        );
        (core, hub, event_rx, out_rx)
    }

    fn mcp_message(request_id: &str, server: &str, message: Value) -> CliMessage {
        serde_json::from_value(json!({
            "type": "control_request",
            "request_id": request_id,
            "request": { "subtype": "mcp_message", "server_name": server, "message": message }
        }))
        .unwrap()
    }

    /// ACCEPTANCE: with the hub attached, `initialize` advertises the flightdeck
    /// SDK MCP server; without it the field is absent (wire parity with the
    /// pre-MCP client).
    #[test]
    fn initialize_advertises_the_sdk_server_only_with_a_hub() {
        let (mut core, _hub, _events, mut out) = test_core_with_hub();
        core.initialize();
        let lines = drain(&mut out);
        let init = find_req(&lines, "initialize").expect("initialize sent");
        assert_eq!(init["request"]["sdkMcpServers"], json!(["flightdeck"]));

        let (mut core, _events, mut out) = test_core();
        core.initialize();
        let lines = drain(&mut out);
        let init = find_req(&lines, "initialize").expect("initialize sent");
        assert!(init["request"].get("sdkMcpServers").is_none());
    }

    /// A REMOTE session with the hub never announces the server itself: its daemon
    /// does (only one that can answer the calls while this Mac is gone), and relays
    /// the calls the hub then answers — still served here, as any `mcp_message`.
    #[tokio::test]
    async fn a_remote_session_answers_relayed_tool_calls_but_never_announces_the_server() {
        let (mut core, _hub, _events, mut out) = test_core_with_hub();
        core.remote = true;
        core.initialize();
        let lines = drain(&mut out);
        let init = find_req(&lines, "initialize").expect("initialize sent");
        assert!(init["request"].get("sdkMcpServers").is_none(), "{init}");

        core.on_message(mcp_message("rq-relayed", "flightdeck", json!({"jsonrpc": "2.0", "id": 4, "method": "tools/list"})));
        let reply = tokio::time::timeout(std::time::Duration::from_secs(5), out.recv())
            .await
            .expect("the relayed call is answered")
            .expect("outbound open");
        assert_eq!(reply["response"]["request_id"], "rq-relayed");
        assert!(reply["response"]["response"]["mcp_response"]["result"]["tools"].is_array(), "{reply}");
    }

    /// Every conversation session declares its per-task stop buttons, so the composer's
    /// Stop (`interrupt`) spares running background agents / workflows.
    #[test]
    fn initialize_declares_per_task_stops() {
        let (mut core, _events, mut out) = test_core();
        core.initialize();
        let lines = drain(&mut out);
        let init = find_req(&lines, "initialize").expect("initialize sent");
        assert_eq!(init["request"]["perTaskStopAffordance"], json!(true));
    }

    /// The prompt-suggestion opt-in rides `initialize` only for a session spawned with
    /// it — the default spawn keeps the wire unchanged.
    #[test]
    fn initialize_opts_in_to_prompt_suggestions_only_when_asked() {
        let (mut core, _events, mut out) = test_core();
        core.initialize();
        let lines = drain(&mut out);
        let init = find_req(&lines, "initialize").expect("initialize sent");
        assert!(init["request"].get("promptSuggestions").is_none());

        let (event_tx, _event_rx) = mpsc::unbounded_channel();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel();
        let mut core = SessionCore::new(
            "s".to_string(),
            InitialControls { prompt_suggestions: true, ..InitialControls::default() },
            Arc::new(ChannelEmitter { tx: event_tx }),
            out_tx,
            None,
        );
        core.initialize();
        let lines = drain(&mut out_rx);
        let init = find_req(&lines, "initialize").expect("initialize sent");
        assert_eq!(init["request"]["promptSuggestions"], json!(true));
    }

    /// A suggestion between turns reaches the UI; one landing after the next turn has
    /// already started predicts a reply to a stale turn and is dropped.
    #[test]
    fn prompt_suggestion_is_emitted_between_turns_only() {
        let suggestion = |text: &str| -> CliMessage {
            serde_json::from_value(json!({
                "type": "prompt_suggestion", "suggestion": text, "uuid": "u", "session_id": "s"
            }))
            .unwrap()
        };
        let suggestions = |events: &mut mpsc::UnboundedReceiver<SessionEvent>| -> Vec<String> {
            drain(events)
                .into_iter()
                .filter_map(|e| match e {
                    SessionEvent::PromptSuggestion { suggestion } => Some(suggestion),
                    _ => None,
                })
                .collect()
        };
        let (mut core, mut events, _out) = test_core();
        core.on_message(suggestion("  run the tests "));
        assert_eq!(suggestions(&mut events), vec!["run the tests".to_string()]);

        core.on_message(suggestion("   "));
        assert!(suggestions(&mut events).is_empty(), "a blank suggestion is not one");

        let message_start: CliMessage = serde_json::from_value(json!({
            "type": "stream_event",
            "event": { "type": "message_start", "message": { "id": "m1" } },
            "parent_tool_use_id": null
        }))
        .unwrap();
        core.on_message(message_start);
        core.on_message(suggestion("yes"));
        assert!(suggestions(&mut events).is_empty(), "dropped while a turn runs");
    }

    /// ACCEPTANCE: an inbound `mcp_message` tools/list is answered on the wire as
    /// a success control_response carrying `{mcp_response}` — without blocking the
    /// actor (the handler runs on a spawned task).
    #[tokio::test]
    async fn mcp_message_tools_list_round_trips() {
        let (mut core, _hub, _events, mut out) = test_core_with_hub();
        core.on_message(mcp_message(
            "mcp-req-1",
            "flightdeck",
            json!({ "jsonrpc": "2.0", "id": 42, "method": "tools/list" }),
        ));
        // The reply arrives from the spawned task; await it (bounded).
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), out.recv())
            .await
            .expect("a reply within 5s")
            .expect("channel alive");
        assert_eq!(line["type"], json!("control_response"));
        assert_eq!(line["response"]["subtype"], json!("success"));
        assert_eq!(line["response"]["request_id"], json!("mcp-req-1"));
        let mcp = &line["response"]["response"]["mcp_response"];
        assert_eq!(mcp["id"], json!(42));
        let tools = mcp["result"]["tools"].as_array().expect("tools array");
        assert!(tools.iter().any(|t| t["name"] == json!("open_file")));
    }

    /// A NOTIFICATION (no id) still gets the `{result:{}, id:0}` ack the CLI's
    /// SDK transport expects — never silence (the CLI would hang on the request).
    #[tokio::test]
    async fn mcp_notification_is_acked() {
        let (mut core, _hub, _events, mut out) = test_core_with_hub();
        core.on_message(mcp_message(
            "mcp-req-2",
            "flightdeck",
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        ));
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), out.recv())
            .await
            .expect("a reply within 5s")
            .expect("channel alive");
        assert_eq!(line["response"]["request_id"], json!("mcp-req-2"));
        assert_eq!(
            line["response"]["response"]["mcp_response"],
            json!({ "jsonrpc": "2.0", "result": {}, "id": 0 })
        );
    }

    /// REGRESSION (spec §4.6): an `mcp_message` for a server we do NOT host — or
    /// arriving on a session spawned without the hub — answers the standard
    /// "SDK MCP server not found" error instead of hanging the CLI.
    #[test]
    fn mcp_message_without_a_matching_server_errors() {
        // Hub attached, wrong server name.
        let (mut core, _hub, _events, mut out) = test_core_with_hub();
        core.on_message(mcp_message("mcp-req-3", "elsewhere", json!({"id": 1, "method": "ping"})));
        let line = drain(&mut out).pop().expect("an error reply");
        assert_eq!(line["response"]["subtype"], json!("error"));
        assert_eq!(
            line["response"]["error"],
            json!("SDK MCP server not found: elsewhere")
        );
        // No hub at all (toggle off): same contract.
        let (mut core, _events, mut out) = test_core();
        core.on_message(mcp_message("mcp-req-4", "flightdeck", json!({"id": 1, "method": "ping"})));
        let line = drain(&mut out).pop().expect("an error reply");
        assert_eq!(line["response"]["subtype"], json!("error"));
    }

    /// REGRESSION: the CLI checks permissions for parallel tool calls concurrently,
    /// so several prompts can be outstanding at once. Answering ONE must not report
    /// the session as free — the flag drives the Flight Deck card, the fleet readout
    /// and the attention ping, so clearing it early makes a still-blocked agent look
    /// idle and suppresses the notification for the prompt left behind.
    #[test]
    fn answering_one_of_two_parallel_prompts_keeps_awaiting_permission() {
        let (mut core, mut events, _out) = test_core();

        core.on_message(can_use_tool("req-1", "Bash"));
        core.on_message(can_use_tool("req-2", "Read"));
        let _ = drain(&mut events);

        // Answer only the first: the second is still blocking the agent.
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "req-1".to_string(),
            decision: PermissionDecision::Allow { updated_input: None },
        });
        let awaiting = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s.awaiting_permission),
                _ => None,
            })
            .next_back()
            .expect("answering should emit a state event");
        assert!(
            awaiting,
            "one prompt is still pending — the session is NOT free"
        );

        // Answering the last one finally clears it.
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "req-2".to_string(),
            decision: PermissionDecision::Allow { updated_input: None },
        });
        let awaiting = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s.awaiting_permission),
                _ => None,
            })
            .next_back()
            .expect("answering should emit a state event");
        assert!(!awaiting, "no prompt left — the session is free again");
    }

    /// REGRESSION: a withdrawn prompt must be retracted from the UI. The front prunes
    /// `pendingPermissions` only when the USER answers, so without this event the
    /// card stays on screen, clickable, and answering it does nothing.
    #[test]
    fn a_cancelled_prompt_is_retracted_and_answering_it_is_surfaced() {
        let (mut core, mut events, _out) = test_core();

        core.on_message(can_use_tool("req-1", "Bash"));
        let _ = drain(&mut events);

        core.on_message(CliMessage::ControlCancelRequest {
            request_id: "req-1".to_string(),
        });
        let evs = drain(&mut events);
        assert!(
            evs.iter().any(|e| matches!(
                e,
                SessionEvent::PermissionResolved(r) if r.request_id == "req-1"
            )),
            "the cancelled prompt must be retracted from the UI"
        );

        // Answering the now-gone prompt must not be swallowed to stderr.
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "req-1".to_string(),
            decision: PermissionDecision::Allow { updated_input: None },
        });
        let notice = drain(&mut events).into_iter().any(|e| {
            matches!(
                e,
                SessionEvent::Item(ConversationItem::Notice { ref subtype, .. })
                    if subtype == "permission_error"
            )
        });
        assert!(
            notice,
            "answering a withdrawn prompt must say so in the thread"
        );
    }

    /// ACCEPTANCE (deterministic): answering ALLOW echoes the original tool input
    /// in `updatedInput` when no rewrite is supplied.
    #[test]
    fn permission_prompt_can_be_allowed_echoing_input() {
        let (mut core, _events, mut out) = test_core();

        core.on_message(can_use_tool("req-2", "Read"));
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "req-2".to_string(),
            decision: PermissionDecision::Allow { updated_input: None },
        });

        let line = drain(&mut out)
            .into_iter()
            .find(|l| l["type"] == json!("control_response"))
            .expect("a control_response should be written");
        assert_eq!(line["response"]["response"]["behavior"], json!("allow"));
        assert_eq!(line["response"]["response"]["updatedInput"], json!({ "command": "echo hi" }));
        assert_eq!(line["response"]["response"]["toolUseID"], json!("toolu_1"));
    }

    fn elicitation(request_id: &str, mode: &str) -> CliMessage {
        serde_json::from_value(json!({
            "type": "control_request",
            "request_id": request_id,
            "request": {
                "subtype": "elicitation",
                "mcp_server_name": "deploy",
                "message": "Which environment?",
                "mode": mode,
                "url": if mode == "url" { json!("https://example.com/auth") } else { Value::Null },
                "requested_schema": {
                    "type": "object",
                    "properties": { "env": { "type": "string" } },
                    "required": ["env"]
                }
            }
        }))
        .unwrap()
    }

    /// REGRESSION: an MCP elicitation used to be answered with an error, which the CLI
    /// turns into `cancel` — the server's tool call failed without the user ever seeing
    /// the question. It is now a pending request: the agent waits on the user.
    #[test]
    fn an_elicitation_is_surfaced_as_a_pending_request() {
        let (mut core, mut events, mut out) = test_core();

        core.on_message(elicitation("el-1", "form"));
        assert!(drain(&mut out).is_empty(), "nothing is answered for the user");
        let evs = drain(&mut events);
        let payload = evs
            .iter()
            .find_map(|e| match e {
                SessionEvent::Permission(p) => Some(p.clone()),
                _ => None,
            })
            .expect("the elicitation reaches the UI");
        assert_eq!(payload.request_id, "el-1");
        assert_eq!(payload.tool_name, control::ELICITATION_TOOL_NAME);
        assert_eq!(payload.input["server_name"], json!("deploy"));
        assert_eq!(payload.input["mode"], json!("form"));
        assert_eq!(payload.description.as_deref(), Some("Which environment?"));
        assert!(evs.iter().any(|e| matches!(e, SessionEvent::State(s) if s.awaiting_permission)));

        // A duplicate delivery of the same in-flight request is not surfaced twice.
        core.on_message(elicitation("el-1", "form"));
        assert!(!drain(&mut events).iter().any(|e| matches!(e, SessionEvent::Permission(_))));
    }

    /// The answer rides the elicitation wire shape, not the tool-permission one: a
    /// filled form is an accept carrying the values, a reject is a decline.
    #[test]
    fn answering_an_elicitation_writes_the_elicitation_result() {
        let (mut core, mut events, mut out) = test_core();

        core.on_message(elicitation("el-1", "form"));
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "el-1".to_string(),
            decision: PermissionDecision::Allow { updated_input: Some(json!({ "env": "prod" })) },
        });
        let line = drain(&mut out)
            .into_iter()
            .find(|l| l["type"] == json!("control_response"))
            .expect("a control_response should be written");
        assert_eq!(line["response"]["subtype"], json!("success"));
        assert_eq!(line["response"]["request_id"], json!("el-1"));
        assert_eq!(
            line["response"]["response"],
            json!({ "action": "accept", "content": { "env": "prod" } })
        );
        let awaiting = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s.awaiting_permission),
                _ => None,
            })
            .next_back();
        assert_eq!(awaiting, Some(false), "answered — the agent is free again");

        core.on_message(elicitation("el-2", "url"));
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "el-2".to_string(),
            decision: PermissionDecision::Deny { message: "Rejected.".to_string() },
        });
        let line = drain(&mut out).pop().expect("a control_response");
        assert_eq!(line["response"]["response"], json!({ "action": "decline" }));
    }

    /// A withdrawn elicitation (the CLI aborts it — the turn was interrupted) is
    /// retracted from the UI like a withdrawn permission prompt.
    #[test]
    fn a_cancelled_elicitation_is_retracted() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(elicitation("el-1", "url"));
        let _ = drain(&mut events);
        core.on_message(CliMessage::ControlCancelRequest { request_id: "el-1".to_string() });
        assert!(drain(&mut events).iter().any(|e| matches!(
            e,
            SessionEvent::PermissionResolved(r) if r.request_id == "el-1"
        )));
    }

    /// The remote daemon's `fd_attach.pending` only lists `can_use_tool` ids: a
    /// reconnect must resolve away a stale PERMISSION but keep a live elicitation,
    /// which that list can never contain.
    #[test]
    fn a_remote_resync_keeps_elicitations_the_daemon_does_not_track() {
        let (mut core, mut events, _out) = test_core();
        core.on_message(can_use_tool("req-1", "Bash"));
        core.on_message(elicitation("el-1", "form"));
        let _ = drain(&mut events);

        attach_with_empty_replay(&mut core, None, Some(vec![]));
        let resolved: Vec<String> = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::PermissionResolved(r) => Some(r.request_id),
                _ => None,
            })
            .collect();
        assert_eq!(resolved, vec!["req-1".to_string()]);
        assert!(core.pending.contains_key("el-1"), "the elicitation is still answerable");
    }

    #[test]
    fn answering_an_unknown_permission_is_a_no_op() {
        let (mut core, _events, mut out) = test_core();
        core.on_command(SessionCommand::AnswerPermission {
            request_id: "ghost".to_string(),
            decision: PermissionDecision::Deny { message: "x".to_string() },
        });
        assert!(drain(&mut out).is_empty(), "no control_response for an unknown request");
    }

    /// REGRESSION (silent error): a user message that can't be delivered because the
    /// session is gone (writer channel closed) must surface a `send_failed` notice —
    /// not silently flip to "busy" for a turn that will never start.
    #[test]
    fn send_user_text_on_a_dead_session_surfaces_a_notice() {
        let (mut core, mut events, out) = test_core();
        drop(out); // the process is gone: the outbound channel is closed
        core.on_command(SessionCommand::SendUser { text: "hello".to_string(), images: Vec::new(), controls: None, uuid: "u-test".to_string() });
        let notice = drain(&mut events).into_iter().find_map(|e| match e {
            SessionEvent::Item(ConversationItem::Notice { subtype, .. }) => Some(subtype),
            _ => None,
        });
        assert_eq!(notice.as_deref(), Some("send_failed"));
    }

    /// REGRESSION (silent error): a malformed `can_use_tool` (missing the required
    /// `tool_use_id`) must STILL answer the CLI (anti-hang) AND surface a
    /// `protocol_error` notice — the user otherwise never sees the prompt and gets no
    /// hint why a tool didn't run.
    #[test]
    fn malformed_can_use_tool_answers_cli_and_surfaces_a_notice() {
        let (mut core, mut events, mut out) = test_core();
        let msg: CliMessage = serde_json::from_value(json!({
            "type": "control_request",
            "request_id": "req-bad",
            "request": { "subtype": "can_use_tool", "tool_name": "Bash" }
        }))
        .unwrap();
        core.on_message(msg);
        // Anti-hang: an error control_response still goes out to the CLI.
        assert!(
            drain(&mut out).iter().any(|l| l["type"] == json!("control_response")),
            "a malformed control_request must still be answered"
        );
        // And the failure is visible in the thread.
        let found = drain(&mut events).into_iter().any(|e| matches!(
            e,
            SessionEvent::Item(ConversationItem::Notice { subtype, .. }) if subtype == "protocol_error"
        ));
        assert!(found, "a malformed can_use_tool must surface a protocol_error notice");
    }

    /// REGRESSION (silent error): a `set_permission_mode` ack that succeeds but
    /// carries NO echoed `mode` must still announce the confirmed transition,
    /// falling back to the requested mode — the timeline notice must never vanish.
    #[test]
    fn set_permission_mode_announces_even_when_ack_omits_mode() {
        let (event_tx, mut events) = mpsc::unbounded_channel();
        let (out_tx, mut out) = mpsc::unbounded_channel();
        let mut core = SessionCore::new(
            "s".to_string(),
            InitialControls {
                permission_mode: Some("auto".to_string()),
                ..InitialControls::default()
            },
            Arc::new(ChannelEmitter { tx: event_tx }),
            out_tx,
            None,
        );

        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));

        // The request_id of the outbound set_permission_mode we must ack.
        let sent = drain(&mut out);
        let rid = find_req(&sent, "set_permission_mode")
            .expect("a set_permission_mode request")["request_id"]
            .as_str()
            .expect("request_id")
            .to_string();

        // The CLI acks success but WITHOUT echoing a `mode` field.
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": rid }
            }))
            .unwrap(),
        );

        let detail = drain(&mut events)
            .into_iter()
            .find_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype, detail })
                    if subtype == "control_change" =>
                {
                    Some(detail)
                }
                _ => None,
            })
            .expect("a permission control_change notice should be emitted");
        assert_eq!(detail["control"], json!("Permission mode"));
        assert_eq!(detail["from"], json!("Auto mode"));
        assert_eq!(detail["to"], json!("Plan mode"));
    }

    // ---- Permission mode: what the composer shows is what the process runs ----

    /// A core seeded with the composer's `mode` (as `spawn_session` does), local or remote,
    /// with `initialize` already sent. Returns its request id too.
    fn perm_core(
        mode: &str,
        remote: bool,
    ) -> (SessionCore, mpsc::UnboundedReceiver<SessionEvent>, mpsc::UnboundedReceiver<Value>, String) {
        perm_core_with(mode, remote, false)
    }

    /// [`perm_core`] for a composer mode the user picked since a process last confirmed one
    /// (see [`InitialControls::permission_pick_pending`]): the re-joined process is moved to it.
    fn picked_core(
        mode: &str,
    ) -> (SessionCore, mpsc::UnboundedReceiver<SessionEvent>, mpsc::UnboundedReceiver<Value>, String) {
        perm_core_with(mode, true, true)
    }

    fn perm_core_with(
        mode: &str,
        remote: bool,
        pick_pending: bool,
    ) -> (SessionCore, mpsc::UnboundedReceiver<SessionEvent>, mpsc::UnboundedReceiver<Value>, String) {
        let (event_tx, mut events) = mpsc::unbounded_channel();
        let (out_tx, mut out) = mpsc::unbounded_channel();
        let mut core = SessionCore::new(
            "s".to_string(),
            InitialControls {
                permission_mode: Some(mode.to_string()),
                permission_pick_pending: pick_pending,
                ..InitialControls::default()
            },
            Arc::new(ChannelEmitter { tx: event_tx }),
            out_tx,
            None,
        );
        core.remote = remote;
        core.initialize();
        let init_rid = find_req(&drain(&mut out), "initialize").expect("initialize")["request_id"]
            .as_str()
            .unwrap()
            .to_string();
        drain(&mut events);
        (core, events, out, init_rid)
    }

    /// The `initialize` ack, reporting the mode the process runs in (`None`: an older CLI).
    fn init_ack(core: &mut SessionCore, rid: &str, live: Option<&str>) {
        let mut response = json!({ "commands": [] });
        if let Some(live) = live {
            response["current_permission_mode"] = json!(live);
        }
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": rid, "response": response }
            }))
            .unwrap(),
        );
    }

    /// The outbound `set_permission_mode` requests, as (request_id, mode).
    fn mode_requests(out: &mut mpsc::UnboundedReceiver<Value>) -> Vec<(String, String)> {
        drain(out)
            .into_iter()
            .filter(|l| l["request"]["subtype"] == json!("set_permission_mode"))
            .map(|l| {
                (l["request_id"].as_str().unwrap().to_string(), l["request"]["mode"].as_str().unwrap().to_string())
            })
            .collect()
    }

    fn mode_ack(core: &mut SessionCore, rid: &str, mode: &str) {
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": rid, "response": { "mode": mode } }
            }))
            .unwrap(),
        );
    }

    fn mode_refusal(core: &mut SessionCore, rid: &str, error: &str) {
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "error", "request_id": rid, "error": error }
            }))
            .unwrap(),
        );
    }

    /// Verbatim from claude 2.1.293, asked for bypass on a process launched without it.
    const BYPASS_REFUSAL: &str = "Cannot set permission mode to bypassPermissions because the session \
         was not launched with --dangerously-skip-permissions";

    fn notice_details(events: &[SessionEvent], subtype: &str) -> Vec<Value> {
        events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype: s, detail }) if s == subtype => {
                    Some(detail.clone())
                }
                _ => None,
            })
            .collect()
    }

    fn final_state(events: &[SessionEvent]) -> Option<SessionStatePayload> {
        events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s.clone()),
                _ => None,
            })
            .last()
    }

    /// The core bug: an attach re-joined a process a phone had started (in bypass), and
    /// the composer kept saying "Auto mode". The live mode is shown at once, then the
    /// process is moved to the composer's — without a "control changed" line, since what
    /// the user picked is what it ends up running.
    #[test]
    fn a_remote_attach_moves_a_rejoined_process_to_the_composer_mode() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", true);
        init_ack(&mut core, &rid, Some("bypassPermissions"));
        let evs = drain(&mut events);
        let shown = final_state(&evs).expect("the live mode is shown");
        assert_eq!(shown.permission_mode.as_deref(), Some("bypassPermissions"), "never the seed while it runs bypass");
        assert_eq!(shown.bypass_available, Some(true), "a process running bypass can run it");
        let sent = mode_requests(&mut out);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].1, "auto");

        mode_ack(&mut core, &sent[0].0, "auto");
        let evs = drain(&mut events);
        assert_eq!(final_state(&evs).unwrap().permission_mode.as_deref(), Some("auto"));
        assert!(notice_details(&evs, "control_change").is_empty(), "the composer's own mode: nothing to announce");
    }

    /// The modes a session settled on and offered the conversation's record (see
    /// [`SessionEvent::PermissionModeSettled`]).
    fn settled_modes(events: &[SessionEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::PermissionModeSettled { mode } => Some(mode.clone()),
                _ => None,
            })
            .collect()
    }

    /// A relaunch re-joins a process that moved on while no actor of this Mac watched it —
    /// a plan approved from a phone, now implementing in `default`. The mode last persisted
    /// (`plan`) is stale, not the user's wish: the live mode is kept, shown without a "control
    /// changed" line, offered to the record, and what a respawn would ask for.
    #[test]
    fn a_first_attach_keeps_a_live_mode_another_client_left() {
        let (mut core, mut events, mut out, rid) = perm_core("plan", true);
        core.note_first_attach(true);
        init_ack(&mut core, &rid, Some("default"));
        assert!(mode_requests(&mut out).is_empty(), "the implementing agent is not thrown back into plan");
        let evs = drain(&mut events);
        assert_eq!(final_state(&evs).unwrap().permission_mode.as_deref(), Some("default"));
        assert_eq!(settled_modes(&evs), ["default"]);
        assert_eq!(core.permission_mode_for_respawn(false).as_deref(), Some("default"));
        // The next turn reports it again: nothing changed, nothing to announce.
        core.on_message(
            serde_json::from_value(json!({
                "type": "system", "subtype": "init", "session_id": "x", "model": "claude-opus-5-5",
                "permissionMode": "default", "tools": []
            }))
            .unwrap(),
        );
        assert!(notice_details(&drain(&mut events), "control_change").is_empty());

        // An agent that entered plan mode on its own keeps it too.
        let (mut core, _events, mut out, rid) = perm_core("auto", true);
        core.note_first_attach(true);
        init_ack(&mut core, &rid, Some("plan"));
        assert!(mode_requests(&mut out).is_empty(), "the plan gate is not lifted with nothing approved");

        // Bypass stays the composer's call either way: a live bypass is still demoted, and a
        // bypass pick still asked for.
        let (mut core, _events, mut out, rid) = perm_core("auto", true);
        core.note_first_attach(true);
        init_ack(&mut core, &rid, Some("bypassPermissions"));
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["auto"]);
        let (mut core, _events, mut out, rid) = perm_core("bypassPermissions", true);
        core.note_first_attach(true);
        init_ack(&mut core, &rid, Some("default"));
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["bypassPermissions"]);
    }

    /// Only a process that ran before this actor's attach can have moved on: one the daemon
    /// cold-started for it runs this actor's own argv, so a different mode there is the CLI's
    /// doing (a mode it fell back from), not another client's. It is asked for the composer's
    /// mode, and nothing is settled for the record until the process confirms one.
    #[test]
    fn a_cold_started_process_is_moved_to_the_composer_mode_not_adopted() {
        let (mut core, mut events, mut out, rid) = perm_core("plan", true);
        core.note_first_attach(false);
        init_ack(&mut core, &rid, Some("default"));
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["plan"]);
        assert!(settled_modes(&drain(&mut events)).is_empty());
        assert_eq!(core.permission_mode_for_respawn(false).as_deref(), Some("plan"));

        // Before any attach said what it re-joined: the same, the composer's mode is asked for.
        let (mut core, _events, mut out, rid) = perm_core("plan", true);
        init_ack(&mut core, &rid, Some("default"));
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["plan"]);
    }

    /// A mode the user picked that no process has confirmed yet (no session to take it, or a
    /// link that never came back to deliver it) is the user's wish: the re-joined process is
    /// moved to it, and its ack settles it for the record.
    #[test]
    fn a_pending_pick_moves_a_rejoined_process() {
        let (mut core, mut events, mut out, rid) = picked_core("plan");
        init_ack(&mut core, &rid, Some("default"));
        let sent = mode_requests(&mut out);
        assert_eq!(sent.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["plan"]);
        assert!(settled_modes(&drain(&mut events)).is_empty(), "not settled before the process confirms it");
        mode_ack(&mut core, &sent[0].0, "plan");
        assert_eq!(settled_modes(&drain(&mut events)), ["plan"]);
    }

    /// Once the session's mode holds, each mode it moves to on its own is offered to the
    /// conversation's record — so a later actor (a relaunch, a new link) starts from it. A
    /// local session's spawn flag is its record already: nothing is offered.
    #[test]
    fn a_followed_mode_is_offered_for_persistence() {
        let status = |mode: &str| -> CliMessage {
            serde_json::from_value(json!({"type": "system", "subtype": "status", "status": null, "permissionMode": mode}))
                .unwrap()
        };
        let (mut core, mut events, _out, rid) = picked_core("plan");
        init_ack(&mut core, &rid, Some("plan"));
        assert_eq!(settled_modes(&drain(&mut events)), ["plan"], "the pick is confirmed");
        core.on_message(status("default")); // the plan was approved
        assert_eq!(settled_modes(&drain(&mut events)), ["default"]);
        core.on_message(status("default"));
        assert!(settled_modes(&drain(&mut events)).is_empty(), "said once per change");
        assert_eq!(core.permission_mode_for_respawn(false).as_deref(), Some("default"));

        let (mut core, mut events, _out, rid) = perm_core("plan", false);
        init_ack(&mut core, &rid, Some("plan"));
        core.on_message(status("default"));
        assert!(settled_modes(&drain(&mut events)).is_empty());
    }

    #[test]
    fn a_remote_process_already_in_the_composer_mode_is_left_alone() {
        for mode in ["auto", "default", "acceptEdits", "plan", "bypassPermissions"] {
            let (mut core, _events, mut out, rid) = perm_core(mode, true);
            init_ack(&mut core, &rid, Some(mode));
            assert!(mode_requests(&mut out).is_empty(), "{mode}: nothing to re-assert");
        }
    }

    /// Locally the spawn flag IS the composer's mode: the report is shown, never fought.
    #[test]
    fn a_local_session_shows_the_reported_mode_and_never_reasserts() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", false);
        init_ack(&mut core, &rid, Some("default"));
        assert_eq!(final_state(&drain(&mut events)).unwrap().permission_mode.as_deref(), Some("default"));
        assert!(mode_requests(&mut out).is_empty());
    }

    /// An older CLI that does not report the mode: a remote process is asked anyway (the
    /// ack is the truth), a local one is not.
    #[test]
    fn an_unreported_live_mode_is_reasserted_remotely_only() {
        let (mut core, _e, mut out, rid) = perm_core("plan", true);
        init_ack(&mut core, &rid, None);
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["plan"]);
        let (mut core, _e, mut out, rid) = perm_core("plan", false);
        init_ack(&mut core, &rid, None);
        assert!(mode_requests(&mut out).is_empty());
    }

    /// The composer asks for bypass, but the re-joined process was launched without the
    /// unlock: the CLI refuses. The display stays on the real mode, the composer learns the
    /// process can't run bypass, the user is told why in our words — and a reattach does
    /// not ask (and fail) all over again.
    #[test]
    fn a_bypass_the_process_cannot_run_is_explained_once_and_not_retried() {
        let (mut core, mut events, mut out, rid) = perm_core("bypassPermissions", true);
        init_ack(&mut core, &rid, Some("default"));
        let sent = mode_requests(&mut out);
        assert_eq!(sent[0].1, "bypassPermissions");
        mode_refusal(&mut core, &sent[0].0, BYPASS_REFUSAL);
        let evs = drain(&mut events);
        let shown = final_state(&evs).unwrap();
        assert_eq!(shown.permission_mode.as_deref(), Some("default"), "never shows a bypass it doesn't run");
        assert_eq!(shown.bypass_available, Some(false));
        let errors = notice_details(&evs, "control_error");
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert_eq!(errors[0]["message"], json!(BYPASS_LOCKED));

        // Same process, link back: nothing to re-send, no second error.
        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_remote_attach(None, true, false);
        assert!(mode_requests(&mut out).is_empty());
        assert!(notice_details(&drain(&mut events), "control_error").is_empty());
        // The next turn's init re-reports "default": no "Bypass → Default" line either.
        core.on_message(
            serde_json::from_value(json!({
                "type": "system", "subtype": "init", "session_id": "x", "model": "claude-opus-5-5",
                "permissionMode": "default", "tools": []
            }))
            .unwrap(),
        );
        assert!(notice_details(&drain(&mut events), "control_change").is_empty());
    }

    /// A pick the CLI refuses no longer leaves the composer showing it: `get_settings`
    /// carries no permission mode, so the display is put back on the last reported one.
    #[test]
    fn a_refused_pick_puts_the_display_back_on_the_real_mode() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", false);
        init_ack(&mut core, &rid, Some("auto"));
        drain(&mut events);
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        let sent = mode_requests(&mut out);
        assert_eq!(final_state(&drain(&mut events)).unwrap().permission_mode.as_deref(), Some("plan"), "optimistic");
        mode_refusal(&mut core, &sent[0].0, "Plan mode is disabled by your organization");
        let evs = drain(&mut events);
        let shown = final_state(&evs).unwrap();
        assert_eq!(shown.permission_mode.as_deref(), Some("auto"));
        assert_eq!(shown.bypass_available, None, "a refusal unrelated to the unlock says nothing about bypass");
        assert_eq!(notice_details(&evs, "control_error")[0]["message"], json!("Plan mode is disabled by your organization"));
    }

    /// Verbatim from claude 2.1.293, asked for auto mode on a model without it.
    const AUTO_UNAVAILABLE: &str = "Cannot set permission mode to auto: auto mode unavailable for this model";

    /// A server's own sessions start in auto mode — but on a model without it, claude
    /// 2.1.293 still answers `initialize` (and the turn's `system/init`) with `auto`, then
    /// falls back to `default` mid-turn and says so in a `system/status` line. The chip
    /// follows that report (with the usual "control changed" line): it never keeps
    /// showing the mode that was asked for. And it is the session's own evolution, so a
    /// reattach does not try to put auto back.
    #[test]
    fn an_auto_mode_fallback_reported_by_the_cli_is_shown_and_not_fought() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", true);
        init_ack(&mut core, &rid, Some("auto"));
        assert!(mode_requests(&mut out).is_empty());
        core.on_message(
            serde_json::from_value(json!({
                "type": "system", "subtype": "init", "session_id": "x", "model": "claude-haiku-4-5-20251001",
                "permissionMode": "auto", "tools": []
            }))
            .unwrap(),
        );
        drain(&mut events);
        core.on_message(
            serde_json::from_value(json!({
                "type": "system", "subtype": "status", "status": null, "permissionMode": "default",
                "uuid": "u", "session_id": "x"
            }))
            .unwrap(),
        );
        let evs = drain(&mut events);
        assert_eq!(final_state(&evs).unwrap().permission_mode.as_deref(), Some("default"));
        let changes = notice_details(&evs, "control_change");
        assert_eq!(changes.len(), 1, "{changes:?}");
        assert_eq!((changes[0]["from"].clone(), changes[0]["to"].clone()), (json!("Auto mode"), json!("Default")));

        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_remote_attach(Some(false), true, false);
        assert!(mode_requests(&mut out).is_empty(), "the CLI's own fallback is not fought");
        assert_eq!(core.permission_mode_for_respawn(false).as_deref(), Some("default"));
    }

    /// The user picked auto for a re-joined process that already fell back (a server-side
    /// respawn on a model without auto, while no actor of this Mac watched): `default` there is
    /// the CLI's own fallback, not another client's pick, so it is not adopted — the record
    /// keeps the user's auto. claude refuses the switch for that model. The chip stays on the
    /// mode it really runs, the refusal is explained in claude's words — and a reattach does
    /// not ask again. Same for a pick no process confirmed yet.
    #[test]
    fn an_auto_mode_the_model_cannot_run_is_explained_once_and_not_retried() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", true);
        core.note_first_attach(true);
        init_ack(&mut core, &rid, Some("default"));
        assert!(settled_modes(&drain(&mut events)).is_empty(), "the fallback is not adopted");
        let sent = mode_requests(&mut out);
        assert_eq!(sent.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["auto"]);
        mode_refusal(&mut core, &sent[0].0, AUTO_UNAVAILABLE);
        let errors = notice_details(&drain(&mut events), "control_error");
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert_eq!(errors[0]["message"], json!(AUTO_UNAVAILABLE));

        let (mut core, mut events, mut out, rid) = picked_core("auto");
        core.note_first_attach(true);
        init_ack(&mut core, &rid, Some("default"));
        let sent = mode_requests(&mut out);
        assert_eq!(sent.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["auto"]);
        mode_refusal(&mut core, &sent[0].0, AUTO_UNAVAILABLE);
        let evs = drain(&mut events);
        let shown = final_state(&evs).unwrap();
        assert_eq!(shown.permission_mode.as_deref(), Some("default"), "never shows an auto it doesn't run");
        assert_eq!(shown.bypass_available, None, "says nothing about bypass");
        let errors = notice_details(&evs, "control_error");
        assert_eq!(errors.len(), 1, "{errors:?}");
        assert_eq!(errors[0]["message"], json!(AUTO_UNAVAILABLE));

        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_remote_attach(None, true, false);
        assert!(mode_requests(&mut out).is_empty());
        assert!(notice_details(&drain(&mut events), "control_error").is_empty());
    }

    /// A pick made before the `initialize` ack is newer than what that ack reports: it
    /// keeps the display, and its own ack settles the mode — no extra re-assert.
    #[test]
    fn a_pick_in_flight_wins_over_the_initialize_report() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", true);
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        let pick = mode_requests(&mut out);
        drain(&mut events);
        init_ack(&mut core, &rid, Some("default"));
        assert!(final_state(&drain(&mut events)).is_none(), "the optimistic plan stays shown");
        assert!(mode_requests(&mut out).is_empty());
        mode_ack(&mut core, &pick[0].0, "plan");
        assert_eq!(final_state(&drain(&mut events)).unwrap().permission_mode.as_deref(), Some("plan"));
    }

    /// The daemon replays a re-joined process's past: its old `system/init` must not
    /// replace the mode the user picked. Once the mode holds, the session's own moves (the
    /// agent entering plan mode) are followed, so a reattach never pulls it back out.
    #[test]
    fn reported_modes_are_followed_only_once_the_composer_mode_holds() {
        let (mut core, mut events, mut out, rid) = picked_core("auto");
        let init = |mode: &str| {
            serde_json::from_value::<CliMessage>(json!({
                "type": "system", "subtype": "init", "session_id": "x", "model": "claude-opus-5-5",
                "permissionMode": mode, "tools": []
            }))
            .unwrap()
        };
        core.on_message(init("bypassPermissions")); // replayed history
        init_ack(&mut core, &rid, Some("default"));
        let sent = mode_requests(&mut out);
        assert_eq!(sent[0].1, "auto", "history did not replace the composer's mode");
        mode_ack(&mut core, &sent[0].0, "auto");
        drain(&mut events);

        // The agent enters plan mode on its own.
        core.on_message(
            serde_json::from_value(json!({"type": "system", "subtype": "status", "status": null, "permissionMode": "plan"}))
                .unwrap(),
        );
        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_remote_attach(Some(true), true, false);
        assert!(mode_requests(&mut out).is_empty(), "plan is the session's own mode now");
        assert_eq!(core.permission_mode_for_respawn(false).as_deref(), Some("plan"));
    }

    /// A pick written into a link that died never reached the process: the reattach to
    /// the same process sends it again. A reattach that lands on a NEW process asks for
    /// the composer's mode whatever the old one reported, and forgets what it could run.
    #[test]
    fn a_reattach_restores_the_composer_mode() {
        let (mut core, mut events, mut out, rid) = perm_core("auto", true);
        init_ack(&mut core, &rid, Some("auto"));
        assert!(mode_requests(&mut out).is_empty());
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::AcceptEdits)); // lost
        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_remote_attach(None, true, false);
        let sent = mode_requests(&mut out);
        assert_eq!(sent.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["acceptEdits"]);
        mode_ack(&mut core, &sent[0].0, "acceptEdits");

        core.on_remote_attach(Some(true), false, true); // learned: this process can run bypass
        drain(&mut events);
        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx);
        core.on_remote_attach(None, true, true); // the daemon restarted it, an older daemon
        assert_eq!(final_state(&drain(&mut events)).unwrap().bypass_available, None);
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["acceptEdits"]);
    }

    /// Two quick picks: the first one's ack must not make a reattach forget the second.
    #[test]
    fn the_latest_pick_stays_the_ask_while_an_older_one_acks() {
        let (mut core, _events, mut out, rid) = perm_core("auto", true);
        init_ack(&mut core, &rid, Some("auto"));
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::Plan));
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::AcceptEdits));
        let sent = mode_requests(&mut out);
        mode_ack(&mut core, &sent[0].0, "plan");
        let (tx, mut out) = mpsc::unbounded_channel();
        core.set_outbound(tx); // the second ack died with the link
        core.on_remote_attach(None, true, false);
        assert_eq!(mode_requests(&mut out).iter().map(|r| r.1.as_str()).collect::<Vec<_>>(), ["acceptEdits"]);
    }

    /// A newer daemon says up front whether the attached process can run bypass; the
    /// first attach itself never asks anything (the `initialize` ack does).
    #[test]
    fn the_daemon_bypass_report_is_recorded() {
        let (mut core, mut events, mut out, _rid) = perm_core("auto", true);
        core.on_remote_attach(Some(false), false, true);
        assert_eq!(final_state(&drain(&mut events)).unwrap().bypass_available, Some(false));
        assert!(mode_requests(&mut out).is_empty());
    }

    /// Should the daemon lose the process, the reconnect's argv carries the composer's
    /// CURRENT mode — gated like any spawn's.
    #[test]
    fn a_respawn_carries_the_current_mode_gated_by_the_opt_in() {
        let (mut core, _events, _out, rid) = perm_core("auto", true);
        init_ack(&mut core, &rid, Some("auto"));
        core.on_command(SessionCommand::SetPermissionMode(PermissionMode::BypassPermissions));
        assert_eq!(core.permission_mode_for_respawn(true).as_deref(), Some("bypassPermissions"));
        assert_eq!(core.permission_mode_for_respawn(false).as_deref(), Some("default"));
    }

    #[test]
    fn initialize_is_sent_first_then_reads_settings_back() {
        let (mut core, _events, mut out) = test_core();
        core.initialize();
        let lines = drain(&mut out);
        // initialize first, then a get_settings read-back (no ultracode to restore
        // with the default InitialControls).
        assert_eq!(lines[0]["type"], json!("control_request"));
        assert_eq!(lines[0]["request"]["subtype"], json!("initialize"));
        assert!(
            find_req(&lines, "get_settings").is_some(),
            "init should also read the live settings back"
        );
        assert!(
            find_req(&lines, "apply_flag_settings").is_none(),
            "no ultracode restore when it wasn't enabled"
        );
    }

    /// A conversation that ran ultracode gets it back after `initialize` — the flag
    /// ALONE: the effort came with `--effort` and must not be forced back to xhigh.
    #[test]
    fn initialize_restores_ultracode_without_touching_the_effort() {
        let (event_tx, _events) = mpsc::unbounded_channel();
        let (out_tx, mut out) = mpsc::unbounded_channel();
        let initial = InitialControls {
            model: Some("opus".into()),
            effort: Some("medium".into()),
            ultracode: true,
            ..InitialControls::default()
        };
        let mut core = SessionCore::new("s".into(), initial, Arc::new(ChannelEmitter { tx: event_tx }), out_tx, None);
        core.initialize();
        let lines = drain(&mut out);
        let flags = flag_requests(&lines);
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0]["request"]["settings"], json!({ "ultracode": true }));
        assert_eq!(core.assembler.state().effort.as_deref(), Some("medium"));
        assert!(core.assembler.state().ultracode);
    }

    /// A get_settings ack updates the live state with the applied effort + ultracode
    /// (the model id is the resolved one) — the read-back source of truth.
    #[test]
    fn get_settings_ack_applies_live_settings() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetEffortLevel("high".to_string()));
        // The get_settings request id is whatever was allocated last; find it.
        let gid = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("get_settings"))
            .and_then(|l| l["request_id"].as_str().map(str::to_string))
            .expect("a get_settings request should be sent");
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": gid,
                    "response": { "applied": { "model": "claude-opus-4-8", "effort": "high", "ultracode": false } }
                }
            }))
            .unwrap(),
        );
        let last_state = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s),
                _ => None,
            })
            .last()
            .expect("a state event");
        assert_eq!(last_state.effort.as_deref(), Some("high"));
        assert!(!last_state.ultracode);
        assert_eq!(last_state.model.as_deref(), Some("claude-opus-4-8"));
    }

    fn flag_requests(lines: &[Value]) -> Vec<&Value> {
        lines
            .iter()
            .filter(|l| l["request"]["subtype"] == json!("apply_flag_settings"))
            .collect()
    }

    /// With ultracode off, an effort pick is ONE request carrying the level only — it
    /// never touches the ultracode flag — then a read-back; the optimistic state
    /// reflects it immediately.
    #[test]
    fn set_effort_sends_the_level_alone() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetEffortLevel("medium".to_string()));
        let lines = drain(&mut out);
        let flags = flag_requests(&lines);
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0]["request"]["settings"], json!({ "effortLevel": "medium" }));
        assert!(find_req(&lines, "get_settings").is_some());
        let s = last_state(&mut events).unwrap();
        assert_eq!(s.effort.as_deref(), Some("medium"));
        assert!(!s.ultracode);
    }

    /// With ultracode on, an effort pick re-asserts it IN THE SAME request — sent alone,
    /// an effort move switches it off (verified live, 2.1.286) — and the state keeps it.
    #[test]
    fn set_effort_keeps_ultracode_on() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetUltracode(true));
        drain(&mut out);
        core.on_command(SessionCommand::SetEffortLevel("high".to_string()));
        let lines = drain(&mut out);
        let flags = flag_requests(&lines);
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0]["request"]["settings"], json!({ "effortLevel": "high", "ultracode": true }));
        let s = last_state(&mut events).unwrap();
        assert_eq!(s.effort.as_deref(), Some("high"));
        assert!(s.ultracode, "an effort change leaves ultracode on");
    }

    /// The switch sends the ultracode flag ALONE — the effort is left where it is —
    /// `true` to turn it on, `null` to turn it off.
    #[test]
    fn set_ultracode_sends_the_flag_alone() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetEffortLevel("low".to_string()));
        drain(&mut out);
        core.on_command(SessionCommand::SetUltracode(true));
        let lines = drain(&mut out);
        let flags = flag_requests(&lines);
        assert_eq!(flags.len(), 1);
        assert_eq!(flags[0]["request"]["settings"], json!({ "ultracode": true }));
        assert!(find_req(&lines, "get_settings").is_some());
        let s = last_state(&mut events).unwrap();
        assert_eq!(s.effort.as_deref(), Some("low"), "ultracode no longer forces xhigh");
        assert!(s.ultracode);

        core.on_command(SessionCommand::SetUltracode(false));
        let lines = drain(&mut out);
        assert_eq!(flag_requests(&lines)[0]["request"]["settings"], json!({ "ultracode": null }));
        assert!(!last_state(&mut events).unwrap().ultracode);
        // Off: the next effort pick no longer re-asserts it.
        core.on_command(SessionCommand::SetEffortLevel("high".to_string()));
        let lines = drain(&mut out);
        assert_eq!(flag_requests(&lines)[0]["request"]["settings"], json!({ "effortLevel": "high" }));
    }

    /// A read-back that reports ultracode requested (turned on from elsewhere, e.g. the
    /// claude.ai remote) makes the next effort pick keep it too.
    #[test]
    fn read_back_ultracode_request_is_kept_by_the_next_effort_pick() {
        let (mut core, _events, mut out) = test_core();
        core.on_command(SessionCommand::SetEffortLevel("medium".to_string()));
        let gid = req_id(&drain(&mut out), "get_settings");
        ack(&mut core, &gid, json!({ "applied": {
            "model": "claude-opus-5-5", "effort": "medium", "ultracode": true,
            "ultracodeRequested": true, "ultracodeAvailable": true
        } }));
        core.on_command(SessionCommand::SetEffortLevel("low".to_string()));
        let lines = drain(&mut out);
        assert_eq!(flag_requests(&lines)[0]["request"]["settings"]["ultracode"], json!(true));
    }

    /// A rejected control request surfaces a `control_error` notice — never silent.
    #[test]
    fn rejected_control_surfaces_a_notice() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SetModel("bogus".to_string()));
        let sm_id = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("set_model"))
            .and_then(|l| l["request_id"].as_str().map(str::to_string))
            .expect("a set_model request");
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "error", "request_id": sm_id, "error": "unknown model" }
            }))
            .unwrap(),
        );
        let notice = drain(&mut events).into_iter().find_map(|e| match e {
            SessionEvent::Item(ConversationItem::Notice { subtype, detail }) => Some((subtype, detail)),
            _ => None,
        });
        let (subtype, detail) = notice.expect("a control_error notice");
        assert_eq!(subtype, "control_error");
        assert_eq!(detail["message"], json!("unknown model"));
        // …and the truth is read back, the switch having settled (refused).
        assert!(find_req(&drain(&mut out), "get_settings").is_some());
    }

    /// The request id of the first outbound control_request with this subtype.
    fn req_id(lines: &[Value], subtype: &str) -> String {
        find_req(lines, subtype)
            .and_then(|l| l["request_id"].as_str().map(str::to_string))
            .unwrap_or_else(|| panic!("a {subtype} request should be sent"))
    }

    /// Feed a successful control_response for `request_id` carrying `response`.
    fn ack(core: &mut SessionCore, request_id: &str, response: Value) {
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": request_id, "response": response }
            }))
            .unwrap(),
        );
    }

    fn last_state(events: &mut mpsc::UnboundedReceiver<SessionEvent>) -> Option<SessionStatePayload> {
        drain(events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s),
                _ => None,
            })
            .last()
    }

    fn opus_core() -> (
        SessionCore,
        mpsc::UnboundedReceiver<SessionEvent>,
        mpsc::UnboundedReceiver<Value>,
    ) {
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let initial = InitialControls {
            model: Some("opus".into()),
            effort: Some("xhigh".into()),
            ..InitialControls::default()
        };
        let core = SessionCore::new("s".into(), initial, Arc::new(ChannelEmitter { tx: event_tx }), out_tx, None);
        (core, event_rx, out_rx)
    }

    /// Armand's report (claude 2.1.285): the CLI DEFERS `set_model` but answers
    /// `get_settings` at once, so a read-back sent with the switch reported the model
    /// being replaced — the picker ran one click behind. The read-back now waits for
    /// the switch's ack, which the CLI sends only once the model is applied.
    #[test]
    fn set_model_reads_settings_back_only_once_the_switch_is_acked() {
        let (mut core, mut events, mut out) = opus_core();
        core.on_command(SessionCommand::SetModel("fable".into()));
        let lines = drain(&mut out);
        assert!(find_req(&lines, "get_settings").is_none(), "no read-back before the switch lands");
        assert_eq!(last_state(&mut events).unwrap().model.as_deref(), Some("fable"));

        ack(&mut core, &req_id(&lines, "set_model"), json!({}));
        let gid = req_id(&drain(&mut out), "get_settings");
        ack(&mut core, &gid, json!({ "applied": { "model": "claude-fable-5-2", "effort": "xhigh", "ultracode": false } }));
        let evs = drain(&mut events);
        let model = evs.iter().rev().find_map(|e| match e {
            SessionEvent::State(s) => s.model.clone(),
            _ => None,
        });
        assert_eq!(model.as_deref(), Some("claude-fable-5-2"));
        let detail = notice_detail(&evs, "control_change").expect("the confirmed switch is announced");
        assert_eq!(detail["from"], json!("Opus 5.5"));
        assert_eq!(detail["to"], json!("Fable 5.2"));
    }

    /// A read-back already in flight when a switch starts (the one after `initialize`),
    /// or asked for by an effort change during it, describes the OLD model: dropped /
    /// deferred, then ONE read-back once the switch is acked.
    #[test]
    fn read_backs_during_a_model_switch_never_restore_the_old_model() {
        let (mut core, mut events, mut out) = opus_core();
        core.initialize();
        let init_gid = req_id(&drain(&mut out), "get_settings");
        core.on_command(SessionCommand::SetModel("fable".into()));
        let sm_id = req_id(&drain(&mut out), "set_model");

        // The pre-switch read-back lands: the old model must not come back.
        ack(&mut core, &init_gid, json!({ "applied": { "model": "claude-opus-5-5", "effort": "xhigh", "ultracode": false } }));
        assert_eq!(core.assembler.state().model.as_deref(), Some("fable"));
        assert!(notice_detail(&drain(&mut events), "control_change").is_none());

        // An effort change during the switch applies at once, but its read-back waits.
        core.on_command(SessionCommand::SetEffortLevel("high".into()));
        assert!(find_req(&drain(&mut out), "get_settings").is_none());

        ack(&mut core, &sm_id, json!({}));
        let lines = drain(&mut out);
        assert_eq!(lines.iter().filter(|l| l["request"]["subtype"] == json!("get_settings")).count(), 1);
        ack(&mut core, &req_id(&lines, "get_settings"), json!({ "applied": { "model": "claude-fable-5-2", "effort": "high", "ultracode": false } }));
        let s = last_state(&mut events).unwrap();
        assert_eq!(s.model.as_deref(), Some("claude-fable-5-2"));
        assert_eq!(s.effort.as_deref(), Some("high"));
    }

    /// A remote re-attach swaps the link: a switch written on the dead one may never be
    /// acked, and must not hold back read-backs for the rest of the session.
    #[test]
    fn a_link_swap_stops_waiting_for_a_lost_model_switch() {
        let (mut core, _events, mut out) = opus_core();
        core.on_command(SessionCommand::SetModel("fable".into()));
        drain(&mut out);
        let (new_tx, mut new_out) = mpsc::unbounded_channel();
        core.set_outbound(new_tx);
        core.on_command(SessionCommand::SetEffortLevel("high".into()));
        assert!(find_req(&drain(&mut new_out), "get_settings").is_some());
    }

    /// Two quick switches: only the LAST ack reads back (the first one's would still
    /// describe a model on its way out).
    #[test]
    fn back_to_back_switches_read_back_after_the_last_ack() {
        let (mut core, _events, mut out) = opus_core();
        core.on_command(SessionCommand::SetModel("fable".into()));
        let first = req_id(&drain(&mut out), "set_model");
        core.on_command(SessionCommand::SetModel("haiku".into()));
        let second = req_id(&drain(&mut out), "set_model");
        ack(&mut core, &first, json!({}));
        assert!(find_req(&drain(&mut out), "get_settings").is_none());
        ack(&mut core, &second, json!({}));
        assert!(find_req(&drain(&mut out), "get_settings").is_some());
    }

    /// The CLI accepts an ultracode request it cannot run (workflows off, or a model
    /// without xhigh) and only the read-back says so: surfaced once, never silently.
    #[test]
    fn an_unavailable_ultracode_is_surfaced_once() {
        let (mut core, mut events, mut out) = opus_core();
        core.on_command(SessionCommand::SetUltracode(true));
        let gid = req_id(&drain(&mut out), "get_settings");
        let refused = json!({ "applied": {
            "model": "claude-opus-5-5", "effort": "xhigh", "ultracode": false,
            "ultracodeRequested": true, "ultracodeAvailable": false
        } });
        ack(&mut core, &gid, refused.clone());
        let evs = drain(&mut events);
        let detail = notice_detail(&evs, "control_error").expect("the refusal is surfaced");
        assert_eq!(detail["control"], json!("ultracode"));
        assert_eq!(detail["message"], json!(ULTRACODE_UNAVAILABLE));
        assert!(!core.assembler.state().ultracode, "the switch shows what really runs");

        // A later read-back (e.g. after an effort change) does not repeat it.
        core.on_command(SessionCommand::SetEffortLevel("high".into()));
        let gid = req_id(&drain(&mut out), "get_settings");
        drain(&mut events);
        ack(&mut core, &gid, refused);
        assert!(notice_detail(&drain(&mut events), "control_error").is_none());
    }

    /// An accepted, running ultracode raises nothing.
    #[test]
    fn an_available_ultracode_raises_no_notice() {
        let (mut core, mut events, mut out) = opus_core();
        core.on_command(SessionCommand::SetUltracode(true));
        let gid = req_id(&drain(&mut out), "get_settings");
        ack(&mut core, &gid, json!({ "applied": {
            "model": "claude-opus-5-5", "effort": "xhigh", "ultracode": true,
            "ultracodeRequested": true, "ultracodeAvailable": true
        } }));
        assert!(notice_detail(&drain(&mut events), "control_error").is_none());
        assert!(core.assembler.state().ultracode);
    }

    #[test]
    fn send_user_text_writes_a_user_message() {
        let (mut core, _events, mut out) = test_core();
        core.on_command(SessionCommand::SendUser { text: "hello".to_string(), images: Vec::new(), controls: None, uuid: "u-test".to_string() });
        let lines = drain(&mut out);
        assert_eq!(lines[0]["type"], json!("user"));
        assert_eq!(lines[0]["message"]["content"][0]["text"], json!("hello"));
        // The turn is stamped with a uuid (so `--replay-user-messages` echo dedup works).
        assert!(lines[0]["uuid"].as_str().is_some_and(|u| !u.is_empty()));
    }

    /// ACCEPTANCE (Remote Control live sync): with `--replay-user-messages`, the CLI
    /// echoes every user turn on stdout. The echo of OUR OWN turn (same uuid we stamped)
    /// must be SUPPRESSED (the UI shows it optimistically), while a REMOTE turn (a uuid
    /// we never sent — typed on the phone) must be SURFACED as a `UserMessage`.
    #[test]
    fn own_user_message_echo_suppressed_remote_surfaced() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::SendUser { text: "hello".to_string(), images: Vec::new(), controls: None, uuid: "u-test".to_string() });
        let uuid = drain(&mut out)[0]["uuid"].as_str().unwrap().to_string();
        let _ = drain(&mut events); // the busy state event from the send

        // The binary replays OUR message back with the uuid we stamped.
        core.on_message(
            serde_json::from_value(json!({
                "type": "user", "uuid": uuid, "isReplay": true,
                "message": { "role": "user", "content": [{ "type": "text", "text": "hello" }] }
            }))
            .unwrap(),
        );
        assert!(
            drain(&mut events).iter().all(|e| !matches!(
                e,
                SessionEvent::Item(ConversationItem::UserMessage { .. })
            )),
            "our own replayed turn must be suppressed"
        );

        // A remote turn (uuid we never sent) IS surfaced.
        core.on_message(
            serde_json::from_value(json!({
                "type": "user", "uuid": "remote-xyz", "isReplay": true,
                "message": { "role": "user", "content": "from the phone" }
            }))
            .unwrap(),
        );
        assert!(
            drain(&mut events).iter().any(|e| matches!(
                e,
                SessionEvent::Item(ConversationItem::UserMessage { id, text, .. })
                    if id == "remote-xyz" && text == "from the phone"
            )),
            "a remote turn must be surfaced as a UserMessage"
        );
    }

    /// ACCEPTANCE (deterministic): a GenerateTitle command sends a
    /// `generate_session_title` control request carrying the description, and its
    /// success ack (title at `response.response.title`) surfaces a `Title` event.
    #[test]
    fn generate_title_round_trip_emits_title_event() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::GenerateTitle {
            description: "Fix the login bug".to_string(),
            seq: 2,
        });

        let sent = drain(&mut out);
        let req = find_req(&sent, "generate_session_title").expect("a generate_session_title request");
        // The description carries the user's text (verbatim, leading) plus the appended
        // brevity hint (control.rs::TITLE_BREVITY_HINT) — see `generate_session_title_request`.
        let desc = req["request"]["description"].as_str().expect("description is a string");
        assert!(desc.starts_with("Fix the login bug"), "user text leads, got: {desc:?}");
        assert!(desc.contains("at most 5 words"), "brevity hint appended, got: {desc:?}");
        assert_eq!(req["request"]["persist"], json!(false));
        let rid = req["request_id"].as_str().expect("request_id").to_string();

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": rid,
                    "response": { "title": "Login bug" }
                }
            }))
            .unwrap(),
        );

        let title = drain(&mut events)
            .into_iter()
            .find_map(|e| match e {
                // The emitted Title echoes the seq we sent, so the UI can order applies.
                SessionEvent::Title { title, seq } => Some((title, seq)),
                _ => None,
            })
            .expect("a Title event should be emitted");
        assert_eq!(title, ("Login bug".to_string(), 2));
    }

    /// ACCEPTANCE (deterministic): a GenerateSummary command sends a
    /// `generate_session_title` control request (the shared wire) carrying ONLY the last
    /// message plus the ≤6-word summary hint, and its success ack surfaces a `Summary`
    /// event tagged with the seq we sent.
    #[test]
    fn generate_summary_round_trip_emits_summary_event() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::GenerateSummary {
            text: "Can you fix the login crash please".to_string(),
            seq: 5,
        });

        let sent = drain(&mut out);
        let req = find_req(&sent, "generate_session_title").expect("a generate_session_title request");
        let desc = req["request"]["description"].as_str().expect("description is a string");
        assert!(desc.starts_with("Can you fix the login crash please"), "message leads, got: {desc:?}");
        assert!(desc.contains("at most 6 words"), "summary hint appended, got: {desc:?}");
        assert_eq!(req["request"]["persist"], json!(false));
        let rid = req["request_id"].as_str().expect("request_id").to_string();

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": rid,
                    "response": { "title": "Fix the login crash" }
                }
            }))
            .unwrap(),
        );

        let summary = drain(&mut events)
            .into_iter()
            .find_map(|e| match e {
                SessionEvent::Summary { summary, seq } => Some((summary, seq)),
                _ => None,
            })
            .expect("a Summary event should be emitted");
        assert_eq!(summary, ("Fix the login crash".to_string(), 5));
    }

    /// REGRESSION (no noisy error): a REJECTED generate_session_title must NOT
    /// surface a `control_error` notice — it's cosmetic, with a placeholder fallback.
    #[test]
    fn rejected_title_generation_is_silent() {
        let (mut core, mut events, mut out) = test_core();
        core.on_command(SessionCommand::GenerateTitle { description: "whatever".to_string(), seq: 1 });
        let rid = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("generate_session_title"))
            .and_then(|l| l["request_id"].as_str().map(str::to_string))
            .expect("a generate_session_title request");
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "error", "request_id": rid, "error": "unsupported" }
            }))
            .unwrap(),
        );
        assert!(
            !drain(&mut events).iter().any(|e| matches!(
                e,
                SessionEvent::Item(ConversationItem::Notice { subtype, .. }) if subtype == "control_error"
            )),
            "a rejected title generation must not surface a control_error notice"
        );
    }

    /// ACCEPTANCE: the `initialize` control_response (matched by its echoed
    /// request_id) is harvested into a single `Commands` event, with the
    /// camelCase `argumentHint` wire key mapped to `argument_hint`.
    #[test]
    fn initialize_response_harvests_slash_commands() {
        let (mut core, mut events, _out) = test_core();
        core.initialize(); // sends "tosse-1" and remembers it

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": "tosse-1",
                    "response": {
                        "commands": [
                            { "name": "compact", "description": "Compact the conversation", "argumentHint": "" },
                            { "name": "tosse-workflow:pickup", "description": "Start a task", "argumentHint": "<task_id>" }
                        ],
                        "agents": [{ "name": "Explore", "description": "Read-only search agent" }],
                        "models": []
                    }
                }
            }))
            .unwrap(),
        );

        let evs = drain(&mut events);
        // The sub-agents are known from spawn (with their descriptions).
        let agents = evs
            .iter()
            .find_map(|e| match e {
                SessionEvent::State(s) => s.loaded_agents.clone(),
                _ => None,
            })
            .expect("a State event carrying the sub-agents");
        assert_eq!(
            agents,
            vec![LoadedAgent { name: "Explore".into(), description: Some("Read-only search agent".into()) }]
        );
        let cmds = evs
            .into_iter()
            .find_map(|e| match e {
                SessionEvent::Commands(c) => Some(c),
                _ => None,
            })
            .expect("a Commands event should be emitted");
        assert_eq!(cmds.len(), 2);
        assert_eq!(cmds[0].name, "compact");
        assert_eq!(cmds[1].name, "tosse-workflow:pickup");
        assert_eq!(cmds[1].argument_hint, "<task_id>");

        // A second matching response must NOT re-emit (handshake is one-shot).
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": "tosse-1",
                    "response": { "commands": [{ "name": "x", "description": "", "argumentHint": "" }] } }
            }))
            .unwrap(),
        );
        assert!(
            !drain(&mut events).iter().any(|e| matches!(e, SessionEvent::Commands(_))),
            "the initialize handshake should be consumed exactly once"
        );
    }

    /// A tracked `reload_plugins` (the panel's "Ask now", a plugin Clear): its ack carries
    /// the fresh plugins and sub-agents, which land on the state in ONE event — and the
    /// skills, which no response carries, are forgotten rather than left stale.
    #[test]
    fn reload_plugins_ack_refreshes_the_reported_inventory() {
        let (mut core, mut events, mut out) = test_core();
        // A turn already reported the skills — the reload must forget them, not keep them.
        core.on_message(
            serde_json::from_value(json!({
                "type": "system", "subtype": "init", "session_id": "x", "uuid": "u", "cwd": "/w",
                "model": "claude-opus-5-5", "permissionMode": "default", "tools": [],
                "skills": ["railway:use-railway"]
            }))
            .unwrap(),
        );
        let seeded = drain(&mut events).into_iter().rev().find_map(|e| match e {
            SessionEvent::State(s) => Some(s),
            _ => None,
        });
        assert_eq!(seeded.and_then(|s| s.loaded_skills), Some(vec!["railway:use-railway".to_string()]));
        core.on_command(SessionCommand::ReloadPlugins);
        let sent = std::iter::from_fn(|| out.try_recv().ok())
            .find(|l| l["request"]["subtype"] == json!("reload_plugins"))
            .expect("a reload_plugins request goes out");
        let rid = sent["request_id"].as_str().expect("tracked by request id").to_string();
        drain(&mut events);

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": rid, "response": {
                    "commands": [], "mcpServers": [], "error_count": 0,
                    "plugins": [
                        { "name": "railway", "path": "/p", "source": "railway@claude-plugins-official", "version": "1.5.2" },
                        { "name": "cc-plugin-telemetry", "path": "builtin", "source": "cc-plugin-telemetry@builtin" }
                    ],
                    "agents": [{ "name": "Plan", "description": "Architect" }]
                } }
            }))
            .unwrap(),
        );
        let states: Vec<SessionStatePayload> = drain(&mut events)
            .into_iter()
            .filter_map(|e| match e {
                SessionEvent::State(s) => Some(s),
                _ => None,
            })
            .collect();
        assert_eq!(states.len(), 1, "one State for the whole reload");
        let s = &states[0];
        assert_eq!(
            s.loaded_plugins,
            Some(vec![LoadedPlugin {
                name: "railway".into(),
                id: Some("railway@claude-plugins-official".into()),
                version: Some("1.5.2".into()),
            }])
        );
        assert_eq!(s.loaded_agents, Some(vec![LoadedAgent { name: "Plan".into(), description: Some("Architect".into()) }]));
        assert_eq!(s.loaded_skills, None);
    }

    /// ACCEPTANCE (deterministic): an `McpStatus` command writes an `mcp_status`
    /// control request, and the matching `control_response` is parsed and delivered
    /// back over the reply channel (request/response correlation by request_id).
    #[test]
    fn mcp_status_round_trips_request_and_reply() {
        let (mut core, _events, mut out) = test_core();
        let (tx, mut rx) = oneshot::channel();

        core.on_command(SessionCommand::McpStatus(tx));
        let req = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("mcp_status"))
            .expect("an mcp_status control_request should be written");
        let rid = req["request_id"].as_str().expect("request has an id").to_string();

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": rid,
                    "response": { "mcpServers": [
                        { "name": "playwright", "status": "connected", "scope": "user", "tools": [{ "name": "x" }] }
                    ] }
                }
            }))
            .unwrap(),
        );

        let servers = rx
            .try_recv()
            .expect("the reply should be delivered")
            .expect("a success reply yields Ok");
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "playwright");
        assert_eq!(servers[0].status, "connected");
        assert_eq!(servers[0].tool_count, 1);
    }

    /// ACCEPTANCE: a REJECTED mcp_status (control_response with ok=false) is delivered
    /// as Err carrying the binary's message — never swallowed into an empty Ok list.
    #[test]
    fn mcp_status_rejection_surfaces_as_error_not_empty() {
        let (mut core, _events, mut out) = test_core();
        let (tx, mut rx) = oneshot::channel();
        core.on_command(SessionCommand::McpStatus(tx));
        let rid = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("mcp_status"))
            .and_then(|l| l["request_id"].as_str().map(str::to_string))
            .expect("an mcp_status request_id");
        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": { "subtype": "error", "request_id": rid, "error": "mcp_status not supported" }
            }))
            .unwrap(),
        );
        let reply = rx.try_recv().expect("the reply should be delivered");
        assert_eq!(reply, Err("mcp_status not supported".to_string()));
    }

    /// ACCEPTANCE: an `McpToggle` command writes an `mcp_toggle` control_request with
    /// the exact wire shape (`serverName` + `enabled`) the binary expects.
    #[test]
    fn mcp_toggle_writes_expected_wire() {
        let (mut core, _events, mut out) = test_core();
        core.on_command(SessionCommand::McpToggle {
            server_name: "qonto".to_string(),
            enabled: false,
        });
        let req = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("mcp_toggle"))
            .expect("an mcp_toggle control_request should be written");
        assert_eq!(req["request"]["serverName"], json!("qonto"));
        assert_eq!(req["request"]["enabled"], json!(false));
    }

    /// ACCEPTANCE: an `McpAuthenticate` command round-trips — the request carries
    /// `serverName`, and the response's `authUrl` / `requiresUserAction` are parsed
    /// back over the reply channel.
    #[test]
    fn mcp_authenticate_round_trips_auth_url() {
        let (mut core, _events, mut out) = test_core();
        let (tx, mut rx) = oneshot::channel();
        core.on_command(SessionCommand::McpAuthenticate {
            server_name: "linear".to_string(),
            reply: tx,
        });
        let req = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("mcp_authenticate"))
            .expect("an mcp_authenticate control_request should be written");
        assert_eq!(req["request"]["serverName"], json!("linear"));
        let rid = req["request_id"].as_str().unwrap().to_string();

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": rid,
                    "response": { "authUrl": "https://auth.example/x", "requiresUserAction": true }
                }
            }))
            .unwrap(),
        );

        let res = rx.try_recv().expect("the auth reply should be delivered");
        assert_eq!(res.auth_url.as_deref(), Some("https://auth.example/x"));
        assert!(res.requires_user_action);
        assert_eq!(res.error, None);
    }

    /// ACCEPTANCE: a `SetRemoteControl{enabled:true}` command round-trips — the request
    /// carries `{subtype:"remote_control", enabled:true}`, and the response's
    /// `session_url` comes back over the reply channel as a `connected` state.
    #[test]
    fn set_remote_control_round_trips_session_url() {
        let (mut core, _events, mut out) = test_core();
        let (tx, mut rx) = oneshot::channel();
        core.on_command(SessionCommand::SetRemoteControl {
            enabled: true,
            name: None,
            reply: tx,
        });
        let req = drain(&mut out)
            .into_iter()
            .find(|l| l["request"]["subtype"] == json!("remote_control"))
            .expect("a remote_control control_request should be written");
        assert_eq!(req["request"]["enabled"], json!(true));
        let rid = req["request_id"].as_str().unwrap().to_string();

        core.on_message(
            serde_json::from_value(json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": rid,
                    "response": { "session_url": "https://claude.ai/code?session=abc" }
                }
            }))
            .unwrap(),
        );

        let state = rx.try_recv().expect("the remote-control reply should be delivered");
        assert_eq!(state.status, "connected");
        assert_eq!(state.session_url.as_deref(), Some("https://claude.ai/code?session=abc"));
    }

    /// LIVE end-to-end: spawn a real `claude`, run a tool to completion. In this
    /// environment the tool is auto-allowed by settings (so no prompt arrives) —
    /// we still validate the full pipeline: tool_result is delivered and the turn
    /// succeeds. If a permission prompt *does* arrive, we allow it (read/echo are
    /// harmless). The precise allow/deny response wiring is covered by the
    /// deterministic tests above.
    ///
    /// Ignored by default (needs the binary, network, auth, quota). Run with:
    ///   cargo test -p tosse-code --lib -- --ignored live_session_runs_a_tool --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary (network + auth + quota)"]
    async fn live_session_runs_a_tool_end_to_end() {
        let (tx, mut rx) = mpsc::unbounded_channel::<SessionEvent>();
        let emitter = Arc::new(ChannelEmitter { tx });
        let cwd = std::env::current_dir().unwrap();
        let handle = spawn_session(
            "test".to_string(),
            SpawnConfig::new(cwd),
            InitialControls::default(),
            emitter,
            Box::new(|| {}),
            None,
        )
        .expect("session should spawn");

        handle
            .send_user_text("Use the Bash tool to run: echo tosse-probe. You MUST call the Bash tool.")
            .await
            .expect("send should queue");

        let mut saw_tool_result = false;
        let mut turn_ok = None;

        let drain_loop = async {
            while let Some(ev) = rx.recv().await {
                match ev {
                    SessionEvent::Permission(p) => {
                        handle
                            .answer_permission(p.request_id, PermissionDecision::Allow { updated_input: None })
                            .await
                            .expect("answer should queue");
                    }
                    SessionEvent::Item(ConversationItem::ToolResult { .. }) => saw_tool_result = true,
                    SessionEvent::Item(ConversationItem::TurnResult { is_error, .. }) => {
                        turn_ok = Some(!is_error);
                        break;
                    }
                    _ => {}
                }
            }
        };

        tokio::time::timeout(std::time::Duration::from_secs(120), drain_loop)
            .await
            .expect("turn should complete within the deadline");
        handle.shutdown().await.ok();

        assert!(saw_tool_result, "expected a tool_result from the Bash call");
        assert_eq!(turn_ok, Some(true), "expected a successful turn");
    }

    /// LIVE end-to-end for the context ring: a real `claude` compacting against a window
    /// smaller than its model's (forced to 200k by `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, where
    /// `result.modelUsage` names Haiku's 1M — the shape of the Fable 5.2 bug, where an
    /// experiment did it). After a turn the state must carry Claude Code's window and
    /// threshold, not the model's; after a `/compact`, a count above the boundary's
    /// `post_tokens` (Claude Code's, which counts the system prompt and tools too).
    ///
    /// Ignored by default (needs the binary, network, auth, quota). Run with:
    ///   cargo test --lib -- --ignored live_the_ring_divides_by --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary (network + auth + quota)"]
    async fn live_the_ring_divides_by_the_window_claude_code_compacts_against() {
        // Inherited by the spawned `claude` (edition 2021: a safe call). Only this test reads it.
        std::env::set_var("CLAUDE_CODE_AUTO_COMPACT_WINDOW", "200000");
        let (tx, mut rx) = mpsc::unbounded_channel::<SessionEvent>();
        let emitter = Arc::new(ChannelEmitter { tx });
        let dir = std::env::temp_dir().join(format!("tosse-live-ring-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cfg = SpawnConfig::new(dir);
        cfg.model = Some("claude-haiku-5-5".to_string());
        let handle = spawn_session("test".to_string(), cfg, InitialControls::default(), emitter, Box::new(|| {}), None)
            .expect("session should spawn");

        /// Wait for the turn's result, then for a state carrying `want` (Claude Code's answer
        /// follows the result by a few ms). The last state seen, and the compaction's
        /// `post_tokens` when one went by.
        async fn turn_then_state(
            rx: &mut mpsc::UnboundedReceiver<SessionEvent>,
            want: impl Fn(&SessionStatePayload, Option<u64>) -> bool,
        ) -> (SessionStatePayload, Option<u64>) {
            let mut ended = false;
            let mut post = None;
            let mut last = SessionStatePayload::default();
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);
            while let Ok(Some(ev)) = tokio::time::timeout_at(deadline, rx.recv()).await {
                match ev {
                    SessionEvent::Item(ConversationItem::TurnResult { .. }) => ended = true,
                    SessionEvent::Item(ConversationItem::Notice { subtype, detail }) if subtype == "compact_boundary" => {
                        post = detail["post_tokens"].as_u64();
                    }
                    SessionEvent::State(s) => {
                        last = s;
                        if ended && want(&last, post) {
                            break;
                        }
                    }
                    _ => {}
                }
            }
            (last, post)
        }

        handle.send_user_text("Reply with just OK.").await.expect("send should queue");
        let (state, _) = turn_then_state(&mut rx, |s, _| s.context_window == Some(200_000)).await;
        eprintln!("after a turn: tokens {:?} window {:?} threshold {:?}", state.context_tokens, state.context_window, state.auto_compact_threshold);
        assert_eq!(state.context_window, Some(200_000), "Claude Code's window, not the model's 1M");
        assert_eq!(state.auto_compact_threshold, Some(167_000));

        handle.send_user_text("/compact").await.expect("send should queue");
        // The boundary's own figure first, then Claude Code's — wait for the latter.
        let (state, post) =
            turn_then_state(&mut rx, |s, post| post.is_some_and(|p| s.context_tokens.is_some_and(|t| t > p))).await;
        let post = post.expect("a /compact reports its post_tokens");
        eprintln!("after /compact: post_tokens {post}, tokens {:?}", state.context_tokens);
        handle.shutdown().await.ok();
        std::env::remove_var("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
        assert!(state.context_tokens.unwrap() > post, "Claude Code's count includes the system prompt and tools");
        assert_eq!(state.context_window, Some(200_000), "a model-call-free result keeps the window");
    }

    /// LIVE end-to-end for the app-hosted MCP server: spawn a real `claude` that
    /// ADVERTISES `sdkMcpServers: ["flightdeck"]`, ask the model to call
    /// `mcp__flightdeck__whoami`, and assert the whole loop closes: the CLI drives
    /// the MCP handshake over `mcp_message`, our router serves tools/list, the
    /// tools/call reaches the (test) front bridge, and the canned answer comes back
    /// in the assistant's reply.
    ///
    /// Also PROBES the audit's open security question (A5): does an SDK-MCP tool
    /// call go through `can_use_tool`? We spawn in permission mode "default" (so
    /// non-allowlisted tools prompt) and report whether a permission request for
    /// the MCP tool arrived. Finding (claude 2.1.233, 2026-08-17): YES — the MCP
    /// tool triggers `can_use_tool` like any other tool (tool_name
    /// `mcp__flightdeck__whoami`), so the app's permission system gates these
    /// tools for free.
    ///
    /// Ignored by default (needs the binary, network, auth, quota). Run with:
    ///   cargo test --lib -- --ignored live_sdk_mcp_server --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary (network + auth + quota)"]
    async fn live_sdk_mcp_server_round_trips() {
        use std::sync::{Mutex, OnceLock};

        /// A front-bridge stand-in that answers every bridged tool call at once
        /// with a canned whoami payload (there is no webview in a live test).
        struct AutoSink {
            hub: OnceLock<Arc<crate::appmcp::ControlHub>>,
            calls: Mutex<Vec<String>>,
        }
        impl crate::appmcp::ToolSink for AutoSink {
            fn request(&self, request_id: &str, tool: &str, _args: &Value, session: Option<&str>) {
                self.calls.lock().unwrap().push(tool.to_string());
                if let Some(hub) = self.hub.get() {
                    hub.respond(
                        request_id,
                        Ok(json!({
                            "conversation_id": "conv-live-probe",
                            "title": "Live probe conversation",
                            "session": session,
                        })),
                    );
                }
            }
        }

        let hub = Arc::new(crate::appmcp::ControlHub::new());
        let sink = Arc::new(AutoSink { hub: OnceLock::new(), calls: Mutex::new(Vec::new()) });
        let _ = sink.hub.set(hub.clone());
        hub.set_sink(sink.clone());

        let (tx, mut rx) = mpsc::unbounded_channel::<SessionEvent>();
        let emitter = Arc::new(ChannelEmitter { tx });
        let cwd = std::env::current_dir().unwrap();
        // "default" permission mode so non-allowlisted tools PROMPT — that is what
        // makes the A5 probe conclusive (mode "auto" could auto-allow silently).
        let mut cfg = SpawnConfig::new(cwd);
        cfg.permission_mode = Some("default".to_string());
        let handle = spawn_session(
            "test-mcp".to_string(),
            cfg,
            InitialControls::default(),
            emitter,
            Box::new(|| {}),
            Some(hub.clone()),
        )
        .expect("session should spawn");

        handle
            .send_user_text(
                "Call the MCP tool mcp__flightdeck__whoami (from the flightdeck MCP server), \
                 then reply with EXACTLY the conversation_id value it returned and nothing else. \
                 You MUST call that tool. Do not use any other tool.",
            )
            .await
            .expect("send should queue");

        let mut mcp_permission_prompted = false;
        let mut final_text = String::new();
        let mut turn_ok = None;

        let drain_loop = async {
            while let Some(ev) = rx.recv().await {
                match ev {
                    SessionEvent::Permission(p) => {
                        // The A5 probe: did the MCP tool route through can_use_tool?
                        if p.tool_name.contains("flightdeck") {
                            mcp_permission_prompted = true;
                        }
                        handle
                            .answer_permission(
                                p.request_id,
                                PermissionDecision::Allow { updated_input: None },
                            )
                            .await
                            .expect("answer should queue");
                    }
                    SessionEvent::Item(ConversationItem::AssistantMessage { blocks, .. }) => {
                        for b in &blocks {
                            if let crate::supervisor::model::NormalizedBlock::Text { text } = b {
                                final_text.push_str(text);
                            }
                        }
                    }
                    SessionEvent::Item(ConversationItem::TurnResult { is_error, .. }) => {
                        turn_ok = Some(!is_error);
                        break;
                    }
                    _ => {}
                }
            }
        };

        tokio::time::timeout(std::time::Duration::from_secs(180), drain_loop)
            .await
            .expect("turn should complete within the deadline");
        handle.shutdown().await.ok();

        let calls = sink.calls.lock().unwrap().clone();
        eprintln!("[live] bridged tool calls: {calls:?}");
        eprintln!("[live] can_use_tool fired for the MCP tool: {mcp_permission_prompted}");
        eprintln!("[live] final assistant text: {final_text:?}");

        assert_eq!(turn_ok, Some(true), "expected a successful turn");
        assert!(
            calls.iter().any(|t| t == "whoami"),
            "the whoami tools/call should reach the front bridge (got {calls:?})"
        );
        assert!(
            final_text.contains("conv-live-probe"),
            "the model should echo the canned conversation_id"
        );
    }

    /// LIVE: the whole feature hinges on the binary supporting the
    /// `generate_session_title` control request. Spawn a real `claude`, ask it to
    /// title a description, and assert a non-empty `Title` event comes back. No user
    /// turn is needed — the binary titles from the `description` string itself
    /// (exactly how the VS Code extension calls it).
    ///
    /// Ignored by default (needs the binary, network, auth, quota). Run with:
    ///   cargo test -p tosse-code --lib -- --ignored live_generate_session_title --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary (network + auth + quota)"]
    async fn live_generate_session_title_returns_a_title() {
        let (tx, mut rx) = mpsc::unbounded_channel::<SessionEvent>();
        let emitter = Arc::new(ChannelEmitter { tx });
        let cwd = std::env::current_dir().unwrap();
        let handle = spawn_session(
            "test-title".to_string(),
            SpawnConfig::new(cwd),
            InitialControls::default(),
            emitter,
            Box::new(|| {}),
            None,
        )
        .expect("session should spawn");

        handle
            .generate_title(
                "Help me fix the connection bug on the login page".to_string(),
                1,
            )
            .await
            .expect("generate_title should queue");

        let title = tokio::time::timeout(std::time::Duration::from_secs(60), async {
            while let Some(ev) = rx.recv().await {
                if let SessionEvent::Title { title, .. } = ev {
                    return Some(title);
                }
            }
            None
        })
        .await
        .expect("a Title event should arrive within the deadline");

        handle.shutdown().await.ok();
        let title = title.expect("the stream closed before a Title event arrived");
        let words = title.split_whitespace().count();
        eprintln!("[live] generated title: {title:?} ({words} words, {} chars)", title.chars().count());
        assert!(!title.trim().is_empty(), "the generated title should be non-empty");
        // The brevity hint (control.rs::TITLE_BREVITY_HINT) asks for ≤5 words; allow a
        // little slack but flag a hint that's being ignored or echoed back as prose.
        assert!(
            words <= 8,
            "the brevity hint should keep the title short, got {words} words: {title:?}"
        );
        assert!(
            !title.to_lowercase().contains("title"),
            "the title must not echo the brevity instruction, got: {title:?}"
        );
    }

    /// LIVE end-to-end for the BACKGROUND-TASK socle: spawn a real `claude`, ask it
    /// to run a `Bash` command with `run_in_background:true`, and prove the whole new
    /// pipeline works against the real binary —
    ///   1. the `task_*` lifecycle is INGESTED (it used to drop to `SystemMsg::Unknown`):
    ///      we receive normalized [`SessionEvent::Task`] events,
    ///   2. the producer is CLASSIFIED as [`BackgroundTaskKind::Bash`],
    ///   3. the task reaches a terminal status with an `output_file`, and
    ///   4. the DISK READER ([`super::subagents::read_task_output_file`]) reads it back
    ///      from the absolute `output_file` path the wire carried.
    ///
    /// Ignored by default (needs the binary, network, auth, quota). Run with:
    ///   cargo test -p tosse-code --lib -- --ignored live_background_task --nocapture
    #[tokio::test]
    #[ignore = "spawns the real claude binary (network + auth + quota)"]
    async fn live_background_task_is_ingested_and_readable() {
        use crate::supervisor::model::BackgroundTaskKind;

        let (tx, mut rx) = mpsc::unbounded_channel::<SessionEvent>();
        let emitter = Arc::new(ChannelEmitter { tx });
        let cwd = std::env::current_dir().unwrap();
        let handle = spawn_session(
            "test-bg".to_string(),
            SpawnConfig::new(cwd),
            InitialControls::default(),
            emitter,
            Box::new(|| {}),
            None,
        )
        .expect("session should spawn");

        handle
            .send_user_text(
                "Use the Bash tool to run this command IN THE BACKGROUND \
                 (set run_in_background to true): `sleep 3; echo tosse-bg-done`. \
                 Do NOT run it in the foreground. You MUST call the Bash tool with \
                 run_in_background true.",
            )
            .await
            .expect("send should queue");

        let mut bg_task: Option<crate::supervisor::model::BackgroundTask> = None;

        let drain_loop = async {
            while let Some(ev) = rx.recv().await {
                match ev {
                    SessionEvent::Permission(p) => {
                        // Auto-allow (the background command is harmless).
                        handle
                            .answer_permission(p.request_id, PermissionDecision::Allow { updated_input: None })
                            .await
                            .ok();
                    }
                    SessionEvent::Task(t) => {
                        // Keep the latest snapshot of our background Bash task. The
                        // lifecycle is task_started → task_updated{completed} →
                        // task_notification{output_file,summary}, so we wait for the
                        // NOTIFICATION (the richest, final snapshot) before stopping —
                        // breaking on the earlier task_updated would miss output_file.
                        if t.kind == BackgroundTaskKind::Bash {
                            let got_notification = t.output_file.is_some() || t.summary.is_some();
                            bg_task = Some(t);
                            if got_notification {
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
        };

        tokio::time::timeout(std::time::Duration::from_secs(120), drain_loop)
            .await
            .expect("a background task should be ingested within the deadline");
        handle.shutdown().await.ok();

        let task = bg_task.expect("a SessionEvent::Task with kind Bash should be emitted");
        eprintln!("[live] ingested background task: {task:#?}");
        assert_eq!(task.kind, BackgroundTaskKind::Bash);

        // The disk reader reads the task's output back from the ABSOLUTE path the CLI
        // reported on the wire (the CLI writes background output to a temp dir, not the
        // session dir, so this echoed `output_file` is the only reliable source).
        let output_file = task.output_file.expect("a finished background task carries an output_file");
        let out = crate::supervisor::subagents::read_task_output_file(&output_file)
            .expect("output file should be readable via the absolute path");
        eprintln!("[live] read_task_output_file {output_file}:\n{out}");
        assert!(out.contains("tosse-bg-done"), "output file should hold the echo");
    }

    /// Table-driven: every named reason (the daemon-sent `FdDetach` ones plus
    /// the locally-synthesized `"daemon_missing"`) plus one truly unknown
    /// reason, asserting the EXACT (message, terminal, narrated) triple — the
    /// shared table `run_actor` wires the inline reason match (AND its final
    /// exit-explain `deliberate_exit` check) into. `"stalled"` must be the
    /// only reconnect-eligible (non-terminal) entry; every other NAMED reason
    /// (including `"stopped"`, whose own message is `None`) is already
    /// narrated; only the truly unknown wildcard is not.
    #[test]
    fn reconnect_policy_covers_every_reason() {
        assert_eq!(
            reconnect_policy_for_reason("exited", Some(1), None),
            (Some("The remote session exited (code 1).".to_string()), true, true),
        );
        assert_eq!(
            reconnect_policy_for_reason("exited", None, None),
            (Some("The remote session exited.".to_string()), true, true),
            "a missing exit_code must not be treated as code 0",
        );
        assert_eq!(
            reconnect_policy_for_reason("replaced", None, None),
            (
                Some("Another client took over this remote session.".to_string()),
                true,
                true,
            ),
        );
        assert_eq!(
            reconnect_policy_for_reason("stopped", None, None),
            (None, true, true),
            "the stop path narrates itself — no notice here, but still already-explained",
        );
        assert_eq!(
            reconnect_policy_for_reason("stalled", None, None),
            (Some("Connection stalled — reconnecting…".to_string()), false, false),
            "stalled is the ONLY reconnect-eligible reason",
        );
        // The resume pass's existing-only attach found no claude running: a quiet end — the
        // conversation is simply off on its server, nothing to tell the user.
        assert_eq!(
            reconnect_policy_for_reason("not_running", None, Some("no claude process is running")),
            (None, true, true),
        );
        // Today's wildcard ("error" and anything else unrecognized): terminal,
        // preferring the daemon's own message text when it sent one, and NOT
        // already-narrated (pre-existing behavior, unchanged by A2) — the
        // exit-explain block still adds its own generic notice on top.
        assert_eq!(
            reconnect_policy_for_reason("error", Some(99), Some("custom detail")),
            (Some("custom detail".to_string()), true, false),
        );
        assert_eq!(
            reconnect_policy_for_reason("error", None, None),
            (Some("Remote attach failed.".to_string()), true, false),
        );
        // The dedicated entry `looks_like_missing_daemon` routes into (A2):
        // terminal, already-narrated, with its own explanatory message
        // regardless of exit_code — never the wildcard's "Remote attach
        // failed.". No `message` (bin name) given: falls back to the default
        // "flightdeckd", matching the common case.
        assert_eq!(
            reconnect_policy_for_reason("daemon_missing", Some(127), None),
            (
                Some(
                    "flightdeckd isn't installed or isn't on PATH on the server — install it, \
                     then reopen this conversation."
                        .to_string()
                ),
                true,
                true,
            ),
        );
        // A NON-default configured `daemon_bin` (e.g. via
        // `TOSSE_REMOTE_FLIGHTDECKD_BIN`) must be named in the message too —
        // the regression test for A2's review finding that this arm used to
        // hardcode "flightdeckd" regardless of `message`.
        assert_eq!(
            reconnect_policy_for_reason("daemon_missing", Some(127), Some("flightdeckd-canary")),
            (
                Some(
                    "flightdeckd-canary isn't installed or isn't on PATH on the server — \
                     install it, then reopen this conversation."
                        .to_string()
                ),
                true,
                true,
            ),
        );
        assert_eq!(
            reconnect_policy_for_reason("banana_unrecognized_reason", None, None),
            (Some("Remote attach failed.".to_string()), true, false),
            "a truly unknown reason must fall back to the wildcard, terminal, never panic",
        );
        // The dedicated entry `looks_like_clap_flag_rejection` routes into (D6/C9
        // follow-up): non-terminal — like "stalled", this is the SECOND
        // reconnect-eligible reason, and by design (`run_actor` has already
        // downgraded the flags and invalidated the cache by the time this table is
        // consulted, purely for the notice).
        assert_eq!(
            reconnect_policy_for_reason("flag_rejected", Some(2), None),
            (
                Some(
                    "The server's flightdeckd no longer understands an optional flag this \
                     Mac was sending — retrying without it."
                        .to_string()
                ),
                false,
                false,
            ),
        );
        // The dedicated entries `ssh_link::classify_transport_close` routes into
        // (CRM `c9bf1482`): both terminal AND already-narrated, exact wording —
        // same wording-contract discipline as `tosse/mod.rs`'s
        // `session_gone_errors_keep_the_wording_the_front_matches_on` (the front's
        // `NOTICE_ERROR_HEADINGS["remote_link_blocked"]` renders whatever this
        // returns verbatim).
        assert_eq!(
            reconnect_policy_for_reason("ssh_key_refused", None, None),
            (
                Some(
                    format!(
                        "This {MACHINE}'s saved key was refused by this server. Reconnect this {MACHINE} in \
                         Settings → Control → Remote, then reopen this conversation."
                    )
                ),
                true,
                true,
            ),
        );
        assert_eq!(
            reconnect_policy_for_reason("ssh_host_key_changed", None, None),
            (
                Some(
                    format!(
                        "This server's identity has changed since this {MACHINE} last connected to it. \
                         Review it in Settings → Control → Remote before reconnecting."
                    )
                ),
                true,
                true,
            ),
        );
    }

    /// [`looks_like_clap_flag_rejection`] unit coverage: exit code 2 alone is not
    /// enough (any other usage error also exits 2) — the stderr must ALSO name one
    /// of the two version-gated flags specifically.
    #[test]
    fn looks_like_clap_flag_rejection_requires_both_exit_code_and_flag_name() {
        assert!(looks_like_clap_flag_rejection(
            Some(2),
            &["error: unexpected argument '--supports-skip' found".to_string()],
        ));
        assert!(looks_like_clap_flag_rejection(
            Some(2),
            &["error: unexpected argument '--title' found".to_string()],
        ));
        assert!(looks_like_clap_flag_rejection(
            Some(2),
            &["error: unexpected argument '--existing-only' found".to_string()],
        ));
        // The version-gated attach flags of 0.7.0 and 0.8.0: a binary downgraded under the
        // cached probe must be recognized too, or every reconnect fails the same way.
        for flag in ["--supports-recycle", "--supports-agent-tools"] {
            assert!(looks_like_clap_flag_rejection(Some(2), &[format!("error: unexpected argument '{flag}' found")]));
        }
        // Case-insensitive, and matched against the LAST non-empty line (clap
        // prints usage/help lines after the actual error).
        assert!(looks_like_clap_flag_rejection(
            Some(2),
            &[
                "noise".to_string(),
                "".to_string(),
                "ERROR: UNEXPECTED ARGUMENT '--title' FOUND".to_string(),
            ],
        ));
        assert!(
            !looks_like_clap_flag_rejection(Some(2), &["error: unexpected argument '--socket' found".to_string()]),
            "a rejection of an UNRELATED flag must not trigger the downgrade",
        );
        assert!(
            !looks_like_clap_flag_rejection(Some(1), &["error: unexpected argument '--title' found".to_string()]),
            "the wrong exit code must never match, even with the right wording",
        );
        assert!(!looks_like_clap_flag_rejection(None, &["unexpected argument '--title'".to_string()]));
        assert!(!looks_like_clap_flag_rejection(Some(2), &[]));
    }

    #[test]
    fn looks_like_daemon_not_running_matches_the_attach_client_error() {
        let said = vec!["Error: flightdeckd is not running (no socket at /home/u/.flightdeckd/flightdeckd.sock)".to_string()];
        assert!(looks_like_daemon_not_running(Some(1), &said));
        assert!(!looks_like_daemon_not_running(Some(255), &said), "ssh's own failure");
        assert!(!looks_like_daemon_not_running(Some(127), &said));
        assert!(!looks_like_daemon_not_running(Some(1), &["Error: something else".to_string()]));
        assert!(!looks_like_daemon_not_running(Some(1), &[]));
    }

    #[test]
    fn pre_attach_failure_names_what_failed_on_the_server() {
        let not_running = vec!["Error: flightdeckd is not running (no socket at /run/fd.sock)".to_string()];
        let (reason, message) = pre_attach_failure(Some(1), &not_running, "box.local").unwrap();
        assert_eq!(reason, "daemon_not_running");
        assert!(message.contains("flightdeckd isn't running on box.local"), "{message}");
        let (reason, message) =
            pre_attach_failure(Some(126), &["sh: flightdeckd: Permission denied".to_string()], "box.local").unwrap();
        assert_eq!(reason, "attach_failed");
        assert!(message.contains("exit code 126") && message.contains("box.local"), "{message}");
        // ssh's own failures, a clean exit, a signal, or a silent exit: not this.
        assert!(pre_attach_failure(Some(1), &[], "box.local").is_none());
        assert!(pre_attach_failure(Some(255), &["Connection refused".to_string()], "box.local").is_none());
        assert!(pre_attach_failure(Some(0), &["noise".to_string()], "box.local").is_none());
        assert!(pre_attach_failure(None, &["noise".to_string()], "box.local").is_none());
        assert!(pre_attach_failure(Some(1), &["  ".to_string()], "box.local").is_none());
    }

    /// The server is up but its daemon is not running: every attach exits 1 with the attach
    /// client's own sentence. The conversation says so once — naming the server, with what it
    /// wrote — and keeps retrying (the daemon may come back), instead of a bare "Connection
    /// lost — reconnecting…" forever.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_says_the_daemon_is_not_running_while_it_retries() {
        let dir = fake_ssh_dir(
            "daemon-not-running",
            "echo 'Error: flightdeckd is not running (no socket at /home/agent/.flightdeckd/flightdeckd.sock)' 1>&2\nexit 1\n",
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, mut event_rx) = spawn_on_fake_ssh(&dir, "daemon-not-running");
        wait_for_calls(&dir, 2).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        // Detach: nothing to stop on a server whose daemon is down.
        handle.shutdown_and_wait().await.ok();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let events = drain(&mut event_rx);
        let _ = std::fs::remove_dir_all(&dir);

        let said: Vec<Value> = notice_details_of(&events, "remote_link")
            .into_iter()
            .map(|(_, d)| d)
            .filter(|d| d["reason"] == json!("daemon_not_running"))
            .collect();
        assert_eq!(said.len(), 1, "once per outage, not per retry: {events:?}");
        assert!(said[0]["message"].as_str().is_some_and(|m| m.contains("example.invalid")));
        assert!(said[0]["detail"].as_str().is_some_and(|d| d.contains("no socket at")));
        // Retried, never ended on its own (the end here is the test's own detach).
        assert!(
            notice_details_of(&events, "process_exited").is_empty(),
            "not a terminal failure: {events:?}"
        );
        assert_eq!(ended_state(&events).and_then(|s| s.end_reason), Some(SessionEndReason::Detached));
    }

    /// A6 — table-driven coverage of the pure rotation decision.
    #[test]
    fn next_candidate_after_failure_table() {
        // A single address (every machine paired before A5) never rotates, no
        // matter how many consecutive failures pile up.
        assert_eq!(next_candidate_after_failure(0, 0, 1), None);
        assert_eq!(next_candidate_after_failure(0, 1, 1), None);
        assert_eq!(next_candidate_after_failure(0, 100, 1), None);
        // Defense-in-depth: an empty list (should never happen — see
        // `RemoteTarget::addresses`'s doc) must not panic or index out of bounds.
        assert_eq!(next_candidate_after_failure(0, 100, 0), None);

        // Below threshold: stays put.
        assert_eq!(next_candidate_after_failure(0, 0, 2), None);
        assert_eq!(
            next_candidate_after_failure(0, ADDRESS_ROTATION_THRESHOLD - 1, 2),
            None,
            "one below the threshold must not rotate yet",
        );

        // At the threshold: advances to the next index.
        assert_eq!(
            next_candidate_after_failure(0, ADDRESS_ROTATION_THRESHOLD, 2),
            Some(1),
        );
        // Past the threshold: still rotates (doesn't require an exact match).
        assert_eq!(
            next_candidate_after_failure(0, ADDRESS_ROTATION_THRESHOLD + 5, 2),
            Some(1),
        );

        // Wrap-around: the LAST candidate rotates back to the first, forever —
        // never "gives up" even with every candidate exhausted.
        assert_eq!(
            next_candidate_after_failure(2, ADDRESS_ROTATION_THRESHOLD, 3),
            Some(0),
            "the last index (2, of 3) must wrap back to 0",
        );
        // A middle index just advances by one.
        assert_eq!(
            next_candidate_after_failure(0, ADDRESS_ROTATION_THRESHOLD, 3),
            Some(1),
        );
        assert_eq!(
            next_candidate_after_failure(1, ADDRESS_ROTATION_THRESHOLD, 3),
            Some(2),
        );
    }

    /// A6 — table-driven coverage of the pure persist decision, INCLUDING the
    /// rotate-away-then-back-within-one-session regression this review closes:
    /// a naive "differs from the SPAWN-time host" check would wrongly skip
    /// persisting X on the second rotation, because X == the spawn host even
    /// though the DB currently (wrongly) says Y. Passing the last-PERSISTED
    /// host as the baseline (not the frozen spawn host) is what makes this
    /// third case come out `Some("a")` instead of `None`.
    #[test]
    fn host_to_persist_table() {
        // Same host: an ordinary reattach to the candidate we're already known
        // to be on — never re-persist.
        assert_eq!(host_to_persist("a", "a"), None);

        // First rotation: spawned on "a", attach confirms "b" — persist "b".
        assert_eq!(host_to_persist("a", "b"), Some("b".to_string()));

        // Second rotation, wrapping BACK to the original host: baseline is now
        // "b" (the LAST PERSISTED host, not the frozen spawn host "a"), attach
        // confirms "a" again — must still persist "a", even though "a" equals
        // where this session started.
        assert_eq!(host_to_persist("b", "a"), Some("a".to_string()));
    }

    /// [`rotate_remote_address`] applies the decision to a real `SpawnConfig`:
    /// mutates `remote.host` + `addr_idx` and reports the new host, without ever
    /// touching a `cfg` that has no `remote` (a local session) or indexing past
    /// a single-element `addresses` list.
    #[test]
    fn rotate_remote_address_mutates_host_and_reports_it() {
        let mut cfg = SpawnConfig::new("/work/demo");
        cfg.remote = Some(transport::RemoteTarget {
            host: "dead.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["dead.invalid".into(), "good.invalid".into()],
            machine_id: Some("m1".into()),
        });
        let mut addr_idx = 0usize;

        // Below threshold: no mutation.
        assert_eq!(rotate_remote_address(&mut cfg, &mut addr_idx, ADDRESS_ROTATION_THRESHOLD - 1), None);
        assert_eq!(cfg.remote.as_ref().unwrap().host, "dead.invalid");
        assert_eq!(addr_idx, 0);

        // At threshold: rotates to the second candidate.
        let rotated = rotate_remote_address(&mut cfg, &mut addr_idx, ADDRESS_ROTATION_THRESHOLD);
        assert_eq!(rotated.as_deref(), Some("good.invalid"));
        assert_eq!(cfg.remote.as_ref().unwrap().host, "good.invalid");
        assert_eq!(addr_idx, 1);

        // A local (non-remote) config is a documented no-op, never a panic.
        let mut local_cfg = SpawnConfig::new("/work/demo");
        let mut local_idx = 0usize;
        assert_eq!(rotate_remote_address(&mut local_cfg, &mut local_idx, 999), None);

        // A single-address remote never indexes past it, however high the
        // failure count climbs.
        let mut single = SpawnConfig::new("/work/demo");
        single.remote = Some(transport::RemoteTarget {
            host: "only.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["only.invalid".into()],
            machine_id: Some("m1".into()),
        });
        let mut single_idx = 0usize;
        assert_eq!(rotate_remote_address(&mut single, &mut single_idx, 1000), None);
        assert_eq!(single.remote.as_ref().unwrap().host, "only.invalid");
    }

    /// The common shell wordings for "the remote command wasn't found" — all
    /// must be recognized when the exit code is 127.
    #[test]
    fn looks_like_missing_daemon_recognizes_the_common_shell_wordings() {
        assert!(looks_like_missing_daemon(
            Some(127),
            &["bash: flightdeckd: command not found".to_string()],
            "flightdeckd",
        ));
        assert!(looks_like_missing_daemon(
            Some(127),
            &["zsh: command not found: flightdeckd".to_string()],
            "flightdeckd",
        ));
        assert!(looks_like_missing_daemon(
            Some(127),
            &["sh: 1: flightdeckd: not found".to_string()],
            "flightdeckd",
        ));
        assert!(looks_like_missing_daemon(
            Some(127),
            &["exec: flightdeckd: not found".to_string()],
            "flightdeckd",
        ));
    }

    /// The direct regression test for the false-positive risk the doc comment
    /// warns about: an UNRELATED command failing with the same exit code (e.g.
    /// a stale MOTD script or a broken dotfile) must never be mistaken for a
    /// missing `flightdeckd` — the anchor is the command NAME, not the exit
    /// code or the generic "command not found" phrasing.
    #[test]
    fn looks_like_missing_daemon_rejects_unrelated_command_not_found() {
        assert!(!looks_like_missing_daemon(
            Some(127),
            &["sl: command not found".to_string()],
            "flightdeckd",
        ));
    }

    /// Exit-code precondition is required: even the exact daemon-missing
    /// stderr wording must not classify without a 127 (e.g. the process is
    /// still alive / hasn't been reaped yet, `wait_status` returned `None`).
    #[test]
    fn looks_like_missing_daemon_requires_exit_code_127() {
        assert!(!looks_like_missing_daemon(
            None,
            &["bash: flightdeckd: command not found".to_string()],
            "flightdeckd",
        ));
    }

    /// A NON-default configured `daemon_bin` (e.g. a server running a
    /// differently-named/versioned daemon via `TOSSE_REMOTE_FLIGHTDECKD_BIN`,
    /// see `ipc/commands.rs`) must be classified against ITS OWN name, not a
    /// hardcoded "flightdeckd" — the direct regression test for the review
    /// finding that this classifier ignored the session's actual configured
    /// binary name entirely.
    #[test]
    fn looks_like_missing_daemon_uses_the_configured_binary_name() {
        assert!(
            looks_like_missing_daemon(
                Some(127),
                &["bash: flightdeckd-canary: command not found".to_string()],
                "flightdeckd-canary",
            ),
            "a non-default daemon_bin must still be recognized when IT is the one missing",
        );
        assert!(
            !looks_like_missing_daemon(
                Some(127),
                &["bash: flightdeckd: command not found".to_string()],
                "flightdeckd-canary",
            ),
            "the DEFAULT binary being missing must not falsely classify a session configured \
             for a DIFFERENT (also missing, but unrelated) binary name",
        );
        // A full remote path still matches on its basename, the way a shell's
        // "command not found" wording would name it.
        assert!(looks_like_missing_daemon(
            Some(127),
            &["bash: flightdeckd: command not found".to_string()],
            "/usr/local/bin/flightdeckd",
        ));
    }

    /// An unrelated failure (e.g. SSH auth) sharing neither the exit code nor
    /// the stderr wording must not classify.
    #[test]
    fn looks_like_missing_daemon_rejects_unrelated_failure() {
        assert!(!looks_like_missing_daemon(
            Some(255),
            &["Permission denied (publickey)".to_string()],
            "flightdeckd",
        ));
    }

    /// A healthy reconnect (no unparseable replayable lines) never accumulates
    /// a streak and never forces the cursor forward.
    #[test]
    fn malformed_replay_step_is_a_no_op_when_nothing_failed_to_parse() {
        assert_eq!(malformed_replay_step(0, 0), (0, 0, false));
        assert_eq!(
            malformed_replay_step(0, 2),
            (0, 0, false),
            "a clean reconnect resets a prior streak",
        );
    }

    /// The core bug this guards against: an unparseable line that reproduces on
    /// EVERY reconnect (the daemon replays deterministically) must eventually
    /// be skipped — not retried forever — and the caller must be told to warn
    /// exactly once per bound crossed, not on every attempt below it.
    #[test]
    fn malformed_replay_step_gives_up_after_the_bound_then_resets() {
        let mut streak = 0;
        for attempt in 1..MAX_MALFORMED_REPLAY_ATTEMPTS {
            let (advance, new_streak, warn) = malformed_replay_step(1, streak);
            assert_eq!(advance, 0, "attempt {attempt}: still within the bound, no skip yet");
            assert!(!warn, "attempt {attempt}: no warning below the bound");
            assert_eq!(new_streak, attempt);
            streak = new_streak;
        }
        // The attempt that crosses the bound: give up on the 1 unparseable line,
        // warn once, and reset the streak so a DIFFERENT poison-pill later in the
        // stream gets its own fresh chances rather than warning again immediately.
        let (advance, new_streak, warn) = malformed_replay_step(1, streak);
        assert_eq!(advance, 1, "the unparseable line count is what the cursor must skip");
        assert_eq!(new_streak, 0, "streak resets after giving up");
        assert!(warn, "must surface a protocol_error notice exactly once here");

        // A subsequent CLEAN reconnect (the poison pill is now behind the
        // cursor) does not warn again.
        assert_eq!(malformed_replay_step(0, new_streak), (0, 0, false));
    }

    /// A burst of several DIFFERENT unparseable lines in the same connection
    /// (not just one) is still bounded by attempt count, and the forced advance
    /// equals however many lines were actually unparseable that attempt — never
    /// under-skipping (which would loop) or over-skipping (which would drop a
    /// line we never even saw).
    #[test]
    fn malformed_replay_step_advances_by_the_real_unparseable_count() {
        let mut streak = 0;
        for _ in 1..MAX_MALFORMED_REPLAY_ATTEMPTS {
            let (_, new_streak, _) = malformed_replay_step(3, streak);
            streak = new_streak;
        }
        let (advance, _, warn) = malformed_replay_step(5, streak);
        assert_eq!(advance, 5, "must skip exactly the lines this attempt reported, not a stale count");
        assert!(warn);
    }

    /// A clean connection (no failures) uses the exact success count, same as
    /// before this table existed.
    #[test]
    fn reattach_cursor_delta_uses_lines_seen_when_nothing_failed() {
        assert_eq!(reattach_cursor_delta(4, None, 0), 4);
    }

    /// The blocker this guards against: OK, FAIL, OK, OK within ONE connection
    /// (a bad line NOT last) — `lines_seen` (3, both successes before AND
    /// after the failure) would silently overtake the failure's true position
    /// and the daemon would never re-offer it. The correct delta rolls back to
    /// `first_unparseable_offset` (1, the success BEFORE the failure), even
    /// though `lines_seen` disagrees — this is exactly the case where using
    /// `lines_seen` alone drops a message forever.
    #[test]
    fn reattach_cursor_delta_rolls_back_to_the_first_failure_not_lines_seen() {
        let lines_seen = 3; // 1 success before FAIL, 2 more after it
        let first_unparseable_offset = Some(1); // success count strictly before FAIL
        assert_eq!(
            reattach_cursor_delta(lines_seen, first_unparseable_offset, 0),
            1,
            "must resume right before the still-unrecovered failure, not past it",
        );
        assert_ne!(
            reattach_cursor_delta(lines_seen, first_unparseable_offset, 0),
            lines_seen,
            "lines_seen is exactly the wrong answer here — it would skip the failure",
        );
    }

    /// Once `malformed_replay_step` decides to give up (`force_advance > 0`),
    /// the delta must skip past EVERYTHING this connection delivered —
    /// successes before AND after the failure, plus the failure(s) themselves
    /// — never roll back to `first_unparseable_offset` (that would ask for the
    /// very line we just gave up on, forever).
    #[test]
    fn reattach_cursor_delta_skips_everything_when_giving_up() {
        let lines_seen = 4; // successes both sides of the 2 failures
        let force_advance = 2; // malformed_replay_step's give-up count
        assert_eq!(
            reattach_cursor_delta(lines_seen, Some(1), force_advance),
            6,
            "giving up must use lines_seen + force_advance (the true total), \
             ignoring first_unparseable_offset entirely",
        );
    }

    /// Actor-level regression for A2: a remote spawn whose command fails
    /// immediately because `flightdeckd` isn't on the remote `PATH` must stop
    /// with EXACTLY ONE terminal notice and never loop retrying forever — the
    /// bug this task fixes (today, before this fix, this would hang until the
    /// timeout below fires, since no `FdDetach` is ever produced by a spawn
    /// failure).
    ///
    /// Fakes the remote command by pointing `$TOSSE_SSH_BIN` (a test-only
    /// escape hatch, see `transport::resolve_ssh_bin`) at a tiny script that
    /// ignores every `ssh` flag/arg and just prints the exact wording a real
    /// remote shell prints for a command that isn't on `PATH`, then exits 127
    /// — precisely what a real Ubuntu box without `flightdeckd` installed
    /// would produce over the wire.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_stops_cleanly_when_the_remote_daemon_is_missing() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-daemon-missing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            "#!/bin/sh\necho \"bash: flightdeckd: command not found\" 1>&2\nexit 127\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        // `TOSSE_SSH_BIN` is a test-only escape hatch read once at spawn time;
        // `ENV_LOCK` serialises the mutation against any other test in this
        // module that might one day also touch it, under the parallel test
        // runner (mirrors `transport::tests::ENV_LOCK`'s pattern for the
        // sibling `TOSSE_CLAUDE_BIN`). Held across the spawn, which is where
        // the var is actually read.
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "daemon-missing-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        // Drain every notice until the actor tears itself down and the event
        // channel closes on its own (nothing left holding `event_tx` once
        // `run_actor` drops `core`) — the actor reconnecting forever instead
        // would never close it, so the timeout is the "it looped" assertion.
        let mut process_exited_notices: Vec<Value> = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::Notice { subtype, detail }) = ev {
                    if subtype == "process_exited" {
                        process_exited_notices.push(detail);
                    }
                }
            }
        })
        .await
        .expect(
            "the actor must stop on its own instead of reconnecting forever \
             on a daemon binary that will never appear",
        );

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(
            process_exited_notices.len(),
            1,
            "expected exactly one terminal notice, not a reconnect loop nor a double notice: {process_exited_notices:?}",
        );
        let message = process_exited_notices[0]["message"].as_str().unwrap_or_default();
        assert!(
            message.contains("flightdeckd isn't installed"),
            "expected the daemon-missing message, got: {message:?}",
        );
        assert_eq!(
            process_exited_notices[0]["reason"].as_str(),
            Some("daemon_missing"),
            "the notice must carry a stable, structured reason alongside the free-text \
             message, so a future UI can match on it instead of parsing English prose",
        );
    }

    /// A remote target for the fake-ssh `run_actor` tests below.
    fn fake_remote() -> transport::RemoteTarget {
        transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        }
    }

    /// Run a remote actor against a fake ssh whose body is `script` (a `sh` script; `$DIR` is
    /// its own folder) until the actor ends on its own, and return every event it emitted.
    /// The fake stays in place until then: every reconnect runs it again.
    #[cfg(unix)]
    async fn events_of_a_scripted_remote(tag: &str, script: &str) -> Vec<SessionEvent> {
        run_scripted_remote(tag, script, None).await.0
    }

    /// [`events_of_a_scripted_remote`] for an actor spawned with `attach`, also returning the
    /// remote command of every ssh run the actor made (the spawn's, then each reconnect's).
    #[cfg(unix)]
    async fn run_scripted_remote(
        tag: &str,
        script: &str,
        attach: Option<transport::AttachPoint>,
    ) -> (Vec<SessionEvent>, Vec<String>) {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("tosse-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fake-ssh.sh");
        fs::write(
            &path,
            format!(
                "#!/bin/sh\nDIR=\"$(dirname \"$0\")\"\nfor last; do :; done\nprintf '%s\\n' \"$last\" >> \"$DIR/commands.log\"\n{script}"
            ),
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &path);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(fake_remote());
        cfg.attach = attach;
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            format!("{tag}-test"),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let _handle = handle.expect("fake ssh should spawn");
        let mut events = Vec::new();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                events.push(ev);
            }
        })
        .await;
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let commands =
            fs::read_to_string(dir.join("commands.log")).unwrap_or_default().lines().map(str::to_string).collect();
        let _ = fs::remove_dir_all(&dir);
        ended.expect("the actor must end on its own after a terminal detach");
        (events, commands)
    }

    /// A message sent on a live link, then the server's claude ends (a Stop from elsewhere
    /// racing the send, a crash): its echo never came and never will — `claude` never took it
    /// in. The end-of-replay resync judges only messages of a DEAD link, and only at the next
    /// `fd_attach`, which a terminal end never has: the bubble stayed as if sent. Now it says
    /// so, once, and the message is no longer awaited. Not for `replaced` (the process lives
    /// on: whether it took the message in cannot be told from here).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_terminal_remote_exit_after_an_unechoed_send_says_the_message_never_reached() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;

        async fn run(tag: &str, detach: &str) -> Vec<SessionEvent> {
            let dir = std::env::temp_dir().join(format!("tosse-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let path = dir.join("fake-ssh.sh");
            fs::write(
                &path,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' '{{\"type\":\"fd_attach\",\"conversation\":\"c-{tag}\",\"epoch\":\"e1\",\"replay_from\":0}}'\nwhile read -r line; do case \"$line\" in *'\"type\":\"user\"'*) break ;; esac; done\nprintf '%s\\n' '{detach}'\n"
                ),
            )
            .unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            let env_guard = ENV_LOCK.lock().unwrap();
            std::env::set_var("TOSSE_SSH_BIN", &path);
            let mut cfg = SpawnConfig::new(dir.clone());
            cfg.remote = Some(fake_remote());
            let (event_tx, mut event_rx) = mpsc::unbounded_channel();
            let handle = spawn_session(
                format!("{tag}-test"),
                cfg,
                InitialControls::default(),
                Arc::new(ChannelEmitter { tx: event_tx }),
                Box::new(|| {}),
                None,
            )
            .expect("fake ssh should spawn");
            handle.send_user_text("hello").await.expect("the send is taken");
            let mut events = Vec::new();
            let ended = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while let Some(ev) = event_rx.recv().await {
                    events.push(ev);
                }
            })
            .await;
            std::env::remove_var("TOSSE_SSH_BIN");
            drop(handle);
            drop(env_guard);
            let _ = fs::remove_dir_all(&dir);
            ended.expect("the actor must end on its own after a terminal detach");
            events
        }

        let events = run("unechoed-exit", r#"{"type":"fd_detach","reason":"exited","exit_code":0}"#).await;
        assert_eq!(ended_state(&events).and_then(|s| s.end_reason), Some(SessionEndReason::Exited));
        let said = notices(&events, "remote_link");
        let lost: Vec<&String> = said.iter().filter(|m| m.contains("never reached Claude Code")).collect();
        assert_eq!(lost.len(), 1, "{said:?}");
        assert!(lost[0].contains("example.invalid") && lost[0].contains("Send it again"), "{}", lost[0]);

        // The daemon refused this attach (a stop racing it): the same — nothing was taken in.
        let events = run("unechoed-refused", r#"{"type":"fd_detach","reason":"error","message":"the conversation is being stopped"}"#).await;
        assert!(notices(&events, "remote_link").iter().any(|m| m.contains("never reached Claude Code")));

        // Another client took over: its claude lives on and may well have taken it in.
        let events = run("unechoed-replaced", r#"{"type":"fd_detach","reason":"replaced"}"#).await;
        assert!(!notices(&events, "remote_link").iter().any(|m| m.contains("never reached Claude Code")));
    }

    /// The resume pass attaches `existing_only` (the RUNNING daemon advertises it): with no
    /// claude running for the conversation the daemon answers `fd_detach{not_running}` and
    /// starts nothing. A quiet end — no notice, no "remote attach failed", no generic exit
    /// line: the conversation is just not running on its server — ended as `NotRunning`, which
    /// the front reads as a session with no process (its stream mark is forgotten).
    #[cfg(unix)]
    #[tokio::test]
    async fn an_existing_only_attach_that_finds_nothing_running_ends_quietly() {
        let attach = transport::AttachPoint {
            conversation: Some("c-not-running".into()),
            existing_only: true,
            ..Default::default()
        };
        let (events, commands) = run_scripted_remote(
            "not-running",
            "printf '%s\\n' '{\"type\":\"fd_detach\",\"reason\":\"not_running\",\"message\":\"no claude process is running for this conversation on the server — nothing was started\"}'\n",
            Some(attach),
        )
        .await;
        assert!(commands[0].contains(" --existing-only"), "{commands:?}");
        let ended = ended_state(&events).expect("an ended state");
        assert_eq!(ended.end_reason, Some(SessionEndReason::NotRunning));
        let notices: Vec<&Value> = events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { detail, .. }) => Some(detail),
                _ => None,
            })
            .collect();
        assert!(notices.is_empty(), "a quiet end: {notices:?}");
    }

    /// `existing_only` holds until the actor's first `fd_attach` only: a reconnect after it
    /// presents its epoch, and the daemon's own reattach rules decide (a crashed process is
    /// restarted for it; one stopped on purpose is refused).
    #[cfg(unix)]
    #[tokio::test]
    async fn existing_only_is_dropped_once_the_actor_has_attached() {
        let attach = transport::AttachPoint {
            conversation: Some("c-existing-only".into()),
            existing_only: true,
            ..Default::default()
        };
        let (_events, commands) = run_scripted_remote(
            "existing-only-reconnect",
            r#"N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
case "$N" in
  1) printf '%s\n' '{"type":"fd_attach","conversation":"c-existing-only","epoch":"e1","replay_from":0}'; exit 0 ;;
  *) printf '%s\n' '{"type":"fd_detach","reason":"exited","exit_code":0}' ;;
esac
"#,
            Some(attach),
        )
        .await;
        assert_eq!(commands.len(), 2, "{commands:?}");
        assert!(commands[0].contains(" --existing-only"), "{commands:?}");
        assert!(!commands[1].contains("--existing-only"), "{commands:?}");
        assert!(commands[1].contains("--epoch 'e1'"), "{commands:?}");
    }

    fn ended_state(events: &[SessionEvent]) -> Option<&SessionStatePayload> {
        events.iter().rev().find_map(|e| match e {
            SessionEvent::State(s) if s.ended => Some(s),
            _ => None,
        })
    }

    /// Another client took the conversation over: the session ends HERE, but its `claude`
    /// lives on server-side — the ended state says so (`Replaced`), so the front does not
    /// claim its background work stopped.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_replaced_remote_session_ends_saying_the_server_process_lives_on() {
        let events = events_of_a_scripted_remote(
            "replaced",
            "printf '%s\\n' '{\"type\":\"fd_attach\",\"conversation\":\"c-replaced-prior\",\"epoch\":\"e1\",\"replay_from\":0,\"seq\":1}'\n\
             printf '%s\\n' '{\"type\":\"system\",\"subtype\":\"task_started\",\"task_id\":\"b1\",\"task_type\":\"local_bash\",\"description\":\"dev server\"}'\n\
             printf '%s\\n' '{\"type\":\"fd_detach\",\"reason\":\"replaced\"}'\n",
        )
        .await;
        let ended = ended_state(&events).expect("an ended state");
        assert_eq!(ended.end_reason, Some(SessionEndReason::Replaced));
        assert!(notices(&events, "remote_link").iter().any(|m| m.contains("Another client took over")));
        // What it showed is left for the next actor of this conversation in this app run:
        // the process it left running, how far it read that process's stream, what still ran.
        let prior = prior_view_for("c-replaced-prior").expect("its view is kept");
        assert_eq!((prior.epoch.as_str(), prior.cursor, prior.outlived), ("e1", 1, true));
        assert_eq!(prior.running.iter().map(|t| t.task_id.as_str()).collect::<Vec<_>>(), vec!["b1"]);
    }

    /// The link drops; the reconnect's attach is REFUSED by the daemon (`fd_detach{error}`):
    /// flightdeckd refuses one only when it has no process to join — here the cold start of a
    /// conversation whose folder is gone. The session ends as an attach failure, which the
    /// front reconciles like an exit (its background work is not kept running for good), and
    /// its view is left as one that did not outlive it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_reconnect_the_daemon_refuses_ends_the_session_as_an_attach_failure() {
        let events = events_of_a_scripted_remote(
            "attach-refused",
            r#"N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
case "$N" in
  1) printf '%s\n' '{"type":"fd_attach","conversation":"c-attach-refused","epoch":"e1","replay_from":0}'; exit 0 ;;
  *) printf '%s\n' '{"type":"fd_detach","reason":"error","message":"working folder is missing on the server"}' ;;
esac
"#,
        )
        .await;
        let ended = ended_state(&events).expect("an ended state");
        assert_eq!(ended.end_reason, Some(SessionEndReason::AttachFailed));
        let prior = prior_view_for("c-attach-refused").expect("its view is kept");
        assert!(!prior.outlived && prior.running.is_empty());
    }

    /// A remote `claude` that died: the stderr it left (daemon >= 0.4.0) explains it, like a
    /// local process exit — an error with its technical detail, not a bare "exited (code 1)".
    #[cfg(unix)]
    #[tokio::test]
    async fn a_remote_exit_shows_the_stderr_the_process_left() {
        let events = events_of_a_scripted_remote(
            "exited-stderr",
            "printf '%s\\n' '{\"type\":\"fd_attach\",\"conversation\":\"c1\",\"epoch\":\"e1\",\"replay_from\":0}'\n\
             printf '%s\\n' '{\"type\":\"fd_detach\",\"reason\":\"exited\",\"exit_code\":1,\"stderr_tail\":[\"Error: not logged in\"]}'\n",
        )
        .await;
        let ended = ended_state(&events).expect("an ended state");
        assert_eq!(ended.end_reason, Some(SessionEndReason::Exited));
        let exits: Vec<&Value> = events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype, detail }) if subtype == "process_exited" => Some(detail),
                _ => None,
            })
            .collect();
        assert_eq!(exits.len(), 1, "one explained exit, no generic second notice: {exits:?}");
        assert_eq!(exits[0]["message"], json!("The remote session exited (code 1)."));
        assert!(exits[0]["detail"].as_str().unwrap().contains("Error: not logged in"));
    }

    /// End to end over a fake ssh: the link drops and the reconnects fail (the backoff
    /// grows to 4 s). A background-task Stop given meanwhile is HELD — announced "will be
    /// sent", never "session closed" — and cuts the backoff short like a send: the next
    /// attempt starts at once. The stop goes out on the link that attaches, after its
    /// `fd_attach` (with the handshake the first link never delivered).
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_given_during_the_backoff_reconnects_at_once_and_goes_out_after_the_attach() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};

        let dir = std::env::temp_dir().join(format!("tosse-held-stop-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
ATTACH='{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"seq":0,"busy":false,"pending":[]}'
case "$N" in
  1) printf '%s\n' "$ATTACH"; exit 0 ;;
  2|3) exit 255 ;;
  *) printf '%s\n' "$ATTACH"; exec cat > "$DIR/stdin.$N" ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let calls = || fs::read_to_string(dir.join("calls")).ok().and_then(|n| n.trim().parse::<u32>().ok()).unwrap_or(0);

        // Every reconnect re-reads `TOSSE_SSH_BIN`: held for the whole test.
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(fake_remote());
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "held-stop-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("fake ssh should spawn");

        // Wait out the first reconnects: two failed attempts, the backoff now at 4 s.
        tokio::time::timeout(Duration::from_secs(10), async {
            while calls() < 3 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the link drops and two reconnects fail");
        tokio::time::sleep(Duration::from_millis(300)).await; // the third attempt's close is seen
        let sent_at = Instant::now();
        handle.stop_task("b1".into()).await.expect("the actor takes it");
        tokio::time::timeout(Duration::from_secs(10), async {
            while calls() < 4 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("a fourth attempt");
        let waited = sent_at.elapsed();
        let stdin = dir.join("stdin.4");
        let written = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let text = fs::read_to_string(&stdin).unwrap_or_default();
                if text.contains("stop_task") {
                    return text;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the held stop goes out on the attached link");

        handle.shutdown_and_wait().await.ok();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let events = drain(&mut event_rx);
        let _ = fs::remove_dir_all(&dir);

        assert!(waited < Duration::from_millis(2500), "the stop cut the 4 s backoff short ({waited:?})");
        let lines: Vec<Value> = written.lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        let stop = find_req(&lines, "stop_task").expect("the stop");
        assert_eq!(stop["request"]["task_id"], json!("b1"));
        assert!(find_req(&lines, "initialize").is_some(), "the handshake the first link never delivered");
        assert!(!says_session_closed(&events), "{events:?}");
        assert!(notices(&events, "remote_link")
            .iter()
            .any(|m| m.contains("Not connected to example.invalid") && m.contains("stop that background task")));
    }

    /// Write the fake ssh `body` (a `sh` script; `$DIR` is its folder, `$N` this call's number,
    /// counted in `$DIR/calls`) into a fresh temp folder, and return that folder.
    #[cfg(unix)]
    fn fake_ssh_dir(tag: &str, body: &str) -> std::path::PathBuf {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("tosse-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\nDIR=\"$(dirname \"$0\")\"\nN=0\n[ -f \"$DIR/calls\" ] && N=$(cat \"$DIR/calls\")\n\
                 N=$((N + 1))\necho \"$N\" > \"$DIR/calls\"\n{body}"
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        dir
    }

    #[cfg(unix)]
    fn fake_ssh_calls(dir: &std::path::Path) -> u32 {
        std::fs::read_to_string(dir.join("calls")).ok().and_then(|n| n.trim().parse().ok()).unwrap_or(0)
    }

    /// Spawn a remote actor on the fake ssh in `dir` (`TOSSE_SSH_BIN` must point at it).
    #[cfg(unix)]
    fn spawn_on_fake_ssh(dir: &std::path::Path, tag: &str) -> (SessionHandle, mpsc::UnboundedReceiver<SessionEvent>) {
        let mut cfg = SpawnConfig::new(dir.to_path_buf());
        cfg.remote = Some(fake_remote());
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            format!("{tag}-test"),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("fake ssh should spawn");
        (handle, event_rx)
    }

    #[cfg(unix)]
    async fn wait_for_calls(dir: &std::path::Path, n: u32) {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while fake_ssh_calls(dir) < n {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("expected {n} ssh call(s)"));
    }

    fn notice_details_of(events: &[SessionEvent], subtype: &str) -> Vec<(usize, Value)> {
        events
            .iter()
            .enumerate()
            .filter_map(|(i, e)| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype: s, detail }) if s == subtype => {
                    Some((i, detail.clone()))
                }
                _ => None,
            })
            .collect()
    }

    /// The user stops a remote conversation while its link is down (here: in the backoff
    /// after a drop), and the stop sent over a fresh ssh cannot reach the server either. The
    /// conversation must not claim it stopped: a notice says the stop did not reach the
    /// server — BEFORE the end is announced — and the end is a failed link (the server-side
    /// `claude` presumed alive), so its background work and bridge are not wiped.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_that_cannot_reach_the_server_says_so() {
        let dir = fake_ssh_dir(
            "stop-unreached",
            r#"for last; do :; done
printf '%s\n' "$last" >> "$DIR/args.log"
case "$N" in
  1) printf '%s\n' '{"type":"fd_attach","conversation":"c-stop-unreached","epoch":"e1","replay_from":0}'; exit 0 ;;
  *) exit 255 ;;
esac
"#,
        );
        // Held through the Stop: its ssh must be this fake (which cannot reach anything).
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, mut event_rx) = spawn_on_fake_ssh(&dir, "stop-unreached");
        wait_for_calls(&dir, 2).await; // attached, dropped, the first retry failed
        tokio::time::sleep(std::time::Duration::from_millis(200)).await; // now in the backoff
        let answered = handle.shutdown_and_wait_stopping().await.ok().flatten();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let events = drain(&mut event_rx);
        let args = std::fs::read_to_string(dir.join("args.log")).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(args.lines().last().is_some_and(|l| l.contains("stop --conversation")), "the stop was tried: {args}");
        let unconfirmed: Vec<(usize, Value)> = notice_details_of(&events, "remote_link")
            .into_iter()
            .filter(|(_, d)| d["reason"] == json!("stop_unconfirmed"))
            .collect();
        assert_eq!(unconfirmed.len(), 1, "{events:?}");
        let (at, detail) = &unconfirmed[0];
        let message = detail["message"].as_str().unwrap_or_default();
        assert!(message.contains("example.invalid") && message.contains("may still be running"), "{message}");
        assert!(detail["detail"].as_str().is_some_and(|d| d.contains("255")), "why it failed: {detail:?}");
        let ended_at = events
            .iter()
            .position(|e| matches!(e, SessionEvent::State(s) if s.ended))
            .expect("an ended state");
        assert!(*at < ended_at, "said before the end is announced");
        let ended = ended_state(&events).unwrap();
        assert_eq!(ended.end_reason, Some(SessionEndReason::LinkFailed), "never `Stopped`: it may still run");
        assert_eq!(ended.end_detail.as_deref(), Some(message));
        assert_eq!(answered, Some(SessionEndReason::LinkFailed), "the Stop's caller is told too");
    }

    /// What re-joined means, end to end through `run_actor`: the first `fd_attach` numbers the
    /// lines the process wrote before it (`seq`). A process that already ran (`seq` 2) and runs
    /// `default` where the record says `plan` moved on while no actor watched — its mode is
    /// kept and settled, nothing is asked. One the daemon cold-started for this attach (`seq` 0)
    /// runs this actor's argv, so a different mode there is not another client's — it is asked
    /// for the composer's.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_adopts_a_live_mode_only_from_a_process_that_already_ran() {
        use std::time::Duration;
        for (seq, rejoined) in [(2, true), (0, false)] {
            let tag = format!("adopt-seq-{seq}");
            let replay = "printf '%s\\n' '{\"type\":\"system\",\"subtype\":\"status\",\"status\":null}'\n".repeat(seq);
            let dir = fake_ssh_dir(
                &tag,
                &format!(
                    "printf '%s\\n' '{{\"type\":\"fd_attach\",\"conversation\":\"c1\",\"epoch\":\"e1\",\"replay_from\":0,\"seq\":{seq}}}'\n\
                     {replay}\
                     while IFS= read -r line; do\n\
                       printf '%s\\n' \"$line\" >> \"$DIR/stdin\"\n\
                       case \"$line\" in *'\"subtype\":\"initialize\"'*)\n\
                         rid=$(printf '%s' \"$line\" | sed -n 's/^.*\"request_id\":\"\\([^\"]*\\)\".*$/\\1/p')\n\
                         printf '{{\"type\":\"control_response\",\"response\":{{\"subtype\":\"success\",\"request_id\":\"%s\",\"response\":{{\"commands\":[],\"current_permission_mode\":\"default\"}}}}}}\\n' \"$rid\" ;;\n\
                       esac\n\
                     done\n"
                ),
            );
            let env_guard = ENV_LOCK.lock().unwrap();
            std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
            let mut cfg = SpawnConfig::new(dir.clone());
            cfg.remote = Some(fake_remote());
            let (event_tx, mut event_rx) = mpsc::unbounded_channel();
            let handle = spawn_session(
                format!("{tag}-test"),
                cfg,
                InitialControls { permission_mode: Some("plan".into()), ..InitialControls::default() },
                Arc::new(ChannelEmitter { tx: event_tx }),
                Box::new(|| {}),
                None,
            );
            std::env::remove_var("TOSSE_SSH_BIN");
            drop(env_guard);
            let handle = handle.expect("fake ssh should spawn");
            let asked = || std::fs::read_to_string(dir.join("stdin")).unwrap_or_default().contains("set_permission_mode");
            let mut settled = Vec::new();
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    while let Ok(ev) = event_rx.try_recv() {
                        if let SessionEvent::PermissionModeSettled { mode } = ev {
                            settled.push(mode);
                        }
                    }
                    if !settled.is_empty() || asked() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("the initialize ack is answered one way or the other");
            // Let a wrong answer show too, then detach.
            tokio::time::sleep(Duration::from_millis(300)).await;
            while let Ok(ev) = event_rx.try_recv() {
                if let SessionEvent::PermissionModeSettled { mode } = ev {
                    settled.push(mode);
                }
            }
            let asked = asked();
            handle.shutdown_and_wait().await.ok();
            let _ = std::fs::remove_dir_all(&dir);
            if rejoined {
                assert_eq!(settled, ["default"], "seq {seq}");
                assert!(!asked, "seq {seq}: the process that moved on is not moved back");
            } else {
                assert!(settled.is_empty(), "seq {seq}: {settled:?}");
                assert!(asked, "seq {seq}: a cold-started process is asked for the composer's mode");
            }
        }
    }

    /// A Stop on an attached link: the daemon confirms the in-band `fd_stop` (its
    /// `fd_detach{stopped}`), so the conversation ends `Stopped` without a second ssh — the
    /// fresh-connection stop is only for a link that cannot carry it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_confirmed_in_band_needs_no_second_connection() {
        let dir = fake_ssh_dir(
            "stop-in-band",
            r#"case "$N" in
  1) printf '%s\n' '{"type":"fd_attach","conversation":"c-stop-in-band","epoch":"e1","replay_from":0}'
     while IFS= read -r line; do
       case "$line" in *'"fd_stop"'*) printf '%s\n' '{"type":"fd_detach","reason":"stopped"}'; exit 0 ;; esac
     done
     exit 0 ;;
  *) exit 255 ;;
esac
"#,
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, mut event_rx) = spawn_on_fake_ssh(&dir, "stop-in-band");
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                if matches!(ev, SessionEvent::DaemonConversation { .. }) {
                    break;
                }
            }
        })
        .await
        .expect("attached");
        let answered = handle.shutdown_and_wait_stopping().await.ok().flatten();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let events = drain(&mut event_rx);
        let calls = fake_ssh_calls(&dir);
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(calls, 1, "confirmed on the attach link: no second ssh");
        assert_eq!(ended_state(&events).and_then(|s| s.end_reason), Some(SessionEndReason::Stopped));
        assert_eq!(answered, Some(SessionEndReason::Stopped));
        assert!(notice_details_of(&events, "remote_link").iter().all(|(_, d)| d["reason"] != json!("stop_unconfirmed")));
    }

    /// The Stop's acknowledgement (what `stop_session` waits for before the front lets go of
    /// the conversation) outlasts the fresh-ssh stop: answered before that stop is done, the
    /// front could start the conversation again, and the late stop then kills the NEW process.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_stop_ack_outlasts_the_remote_stop_backstop() {
        let dir = fake_ssh_dir(
            "stop-slow",
            r#"for last; do :; done
case "$N" in
  1) printf '%s\n' '{"type":"fd_attach","conversation":"c-stop-slow","epoch":"e1","replay_from":0}'; exit 0 ;;
esac
case "$last" in
  *"stop --conversation"*) sleep 9; echo done > "$DIR/stop-done"; exit 0 ;;
  *) exit 255 ;;
esac
"#,
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, mut event_rx) = spawn_on_fake_ssh(&dir, "stop-slow");
        wait_for_calls(&dir, 2).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        handle.shutdown_and_wait_stopping().await.ok();
        let stop_done = dir.join("stop-done").exists();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let events = drain(&mut event_rx);
        let _ = std::fs::remove_dir_all(&dir);

        assert!(stop_done, "the acknowledgement came before the remote stop was done");
        assert_eq!(ended_state(&events).and_then(|s| s.end_reason), Some(SessionEndReason::Stopped));
    }

    /// A new spawn of a daemon conversation waits for a Stop of it still on its way to the
    /// server (an earlier actor's): landing after the new attach, that stop — which names no
    /// process — would kill the process the new spawn just started. No stop pending: no wait.
    #[tokio::test]
    async fn a_respawn_waits_for_the_previous_actors_remote_stop() {
        let quick = std::time::Duration::from_millis(100);
        assert!(
            tokio::time::timeout(quick, remote_stop_settled("c-gate")).await.is_ok(),
            "nothing to wait for"
        );
        let gate = RemoteStopGate::hold("c-gate");
        let waiter = tokio::spawn(remote_stop_settled("c-gate"));
        tokio::time::sleep(quick).await;
        assert!(!waiter.is_finished(), "held while the stop is on its way");
        // Another conversation's stop holds nothing up.
        assert!(tokio::time::timeout(quick, remote_stop_settled("c-other")).await.is_ok());
        drop(gate);
        tokio::time::timeout(std::time::Duration::from_secs(1), waiter)
            .await
            .expect("released once the stop is done")
            .unwrap();
        // A later stop's gate is its own: an older gate's end does not release it.
        let older = RemoteStopGate::hold("c-gate");
        let newer = RemoteStopGate::hold("c-gate");
        drop(older);
        assert!(tokio::time::timeout(quick, remote_stop_settled("c-gate")).await.is_err());
        drop(newer);
        assert!(tokio::time::timeout(quick, remote_stop_settled("c-gate")).await.is_ok());
    }

    /// A Stop given while a connection attempt is still being made: that attempt is let go
    /// BEFORE the stop goes out over a fresh ssh — attaching after it, it would have the daemon
    /// start the stopped conversation's process again.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_lets_a_connecting_attempt_go_before_it_goes_out() {
        let dir = fake_ssh_dir(
            "stop-connecting",
            r#"case "$N" in
  1) echo $$ > "$DIR/attempt.pid"; exec sleep 600 ;;
  *) if kill -0 "$(cat "$DIR/attempt.pid")" 2>/dev/null; then echo alive > "$DIR/verdict"; else echo gone > "$DIR/verdict"; fi
     exit 0 ;;
esac
"#,
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(fake_remote());
        cfg.attach = Some(transport::AttachPoint { conversation: Some("c-stop-connecting".into()), ..Default::default() });
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "stop-connecting-test".into(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("fake ssh should spawn");
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !dir.join("attempt.pid").exists() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the attempt is connecting");
        handle.shutdown_and_wait_stopping().await.ok();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let events = drain(&mut event_rx);
        let verdict = std::fs::read_to_string(dir.join("verdict")).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(verdict.trim(), "gone", "the stop went out while the attempt could still attach");
        assert_eq!(ended_state(&events).and_then(|s| s.end_reason), Some(SessionEndReason::Stopped));
    }

    /// A server whose login shell writes a non-UTF-8 line, then closes stdout while keeping the
    /// ssh session open (`exec 1>&-; sleep`): the actor used to wait on that ssh for good — deaf
    /// to every command, a Stop or the app quitting included. It now tears the attempt down,
    /// says so once, and goes on retrying; a shutdown lands at once and no ssh is left behind.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_remote_stream_that_ends_while_ssh_stays_up_does_not_wedge_the_actor() {
        let dir = fake_ssh_dir("stream-ends-ssh-up", "echo $$ >> \"$DIR/pids\"\nprintf '\\377\\n'\nexec 1>&-\nexec sleep 600\n");
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, mut event_rx) = spawn_on_fake_ssh(&dir, "stream-ends-ssh-up");
        let mut events = Vec::new();
        let said = tokio::time::timeout(std::time::Duration::from_secs(8), async {
            while let Some(ev) = event_rx.recv().await {
                let said = matches!(&ev, SessionEvent::Item(ConversationItem::Notice { subtype, detail })
                    if subtype == "remote_link" && detail["reason"] == json!("attach_unanswered"));
                events.push(ev);
                if said {
                    return;
                }
            }
        })
        .await;
        let stopped = tokio::time::timeout(std::time::Duration::from_secs(5), handle.shutdown_and_wait()).await;
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        events.extend(drain(&mut event_rx));
        let pids: Vec<i32> = std::fs::read_to_string(dir.join("pids"))
            .unwrap_or_default()
            .lines()
            .filter_map(|l| l.trim().parse().ok())
            .collect();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(said.is_ok(), "the attempt was given up on, saying so: {events:?}");
        assert!(stopped.is_ok(), "the actor still takes commands");
        assert!(!pids.is_empty());
        for pid in pids {
            // SAFETY: signal 0 only probes whether the process exists.
            assert_ne!(unsafe { libc::kill(pid, 0) }, 0, "ssh {pid} left running");
        }
        assert_eq!(ended_state(&events).and_then(|s| s.end_reason), Some(SessionEndReason::Detached));
    }

    /// A reconnect nudge never waits on the actor: with its command queue full (a busy or
    /// stuck actor), the IPC that nudges every remote session in turn must not hang on it.
    #[tokio::test]
    async fn reconnect_now_never_waits_on_a_full_queue() {
        let (tx, mut rx) = mpsc::channel(1);
        let handle = SessionHandle::from_channel("full".into(), tx);
        handle.reconnect_now().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_millis(200), handle.reconnect_now())
            .await
            .expect("a full queue must not block the nudge")
            .unwrap();
        assert!(matches!(rx.recv().await, Some(SessionCommand::ReconnectNow)));
        drop(rx);
        assert!(matches!(handle.reconnect_now().await, Err(SessionError::Closed)));
    }

    /// An attempt whose ssh stays up while the daemon never sends `fd_attach` (a login shell
    /// stuck before `exec flightdeckd`, a wedged daemon, a silent server): given up on at its
    /// deadline, said once, and retried — the second attempt attaches.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_an_attach_that_never_answers_is_given_up_and_retried() {
        let dir = fake_ssh_dir(
            "attach-unanswered",
            r#"case "$N" in
  1) echo "still logging in" 1>&2; exec sleep 3600 ;;
  *) printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'; exec sleep 3600 ;;
esac
"#,
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(fake_remote());
        cfg.attach_deadline = std::time::Duration::from_secs(1);
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "attach-unanswered-test".into(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("fake ssh should spawn");
        let mut events = Vec::new();
        let attached = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                let attached = matches!(&ev, SessionEvent::DaemonConversation { .. });
                events.push(ev);
                if attached {
                    return;
                }
            }
        })
        .await;
        handle.shutdown_and_wait().await.ok();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let calls = fake_ssh_calls(&dir);
        let _ = std::fs::remove_dir_all(&dir);

        assert!(attached.is_ok(), "the retry attached: {events:?}");
        assert_eq!(calls, 2);
        let said: Vec<Value> = notice_details_of(&events, "remote_link")
            .into_iter()
            .map(|(_, d)| d)
            .filter(|d| d["reason"] == json!("attach_unanswered"))
            .collect();
        assert_eq!(said.len(), 1, "{events:?}");
        assert!(said[0]["message"].as_str().is_some_and(|m| m.contains("never answered") && m.contains("example.invalid")));
        assert_eq!(said[0]["detail"], json!("still logging in"));
    }

    /// The real incident (CRM `c9bf1482`): this Mac's key removed from a real
    /// server's `authorized_keys` — ssh fails with `Permission denied
    /// (publickey,password).` before `fd_attach` EVER lands. The actor must STOP
    /// for good (never retry a key the server has already refused) and surface
    /// exactly one `remote_link_blocked` notice, with `link` cleared and `busy`
    /// force-cleared by `set_ended` — the real incident's "Reasoning… Meditating…"
    /// forever-spinner, now explained instead of silent.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_stops_cleanly_on_a_refused_key_before_ever_attaching() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-key-refused-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
printf '\033[31mjosty@100.97.14.57: Permission denied (publickey,password).\033[0m\n' 1>&2
exit 255
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: Some("m-key-refused".into()),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "key-refused-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        let mut remote_link_blocked: Option<Value> = None;
        let mut ended_state: Option<SessionStatePayload> = None;
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { subtype, detail }) if subtype == "remote_link_blocked" => {
                        remote_link_blocked = Some(detail);
                    }
                    SessionEvent::State(s) if s.ended => {
                        ended_state = Some(s);
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect(
            "the actor must stop on its own instead of reconnecting forever against a \
             server that has already refused this Mac's key",
        );

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);

        let calls: u32 = fs::read_to_string(dir.join("calls")).unwrap().trim().parse().unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(calls, 1, "a refused key must stop the loop after exactly ONE attempt, never retry");

        let notice = remote_link_blocked.expect("expected a remote_link_blocked notice");
        assert!(
            notice["message"].as_str().unwrap_or_default().contains("saved key was refused"),
            "{notice:?}",
        );
        assert_eq!(notice["reason"].as_str(), Some("ssh_key_refused"));
        assert_eq!(notice["machine_id"].as_str(), Some("m-key-refused"));
        // Security regression guard: ssh's own stderr is SERVER-controlled text —
        // the raw ANSI-wrapped line the fake ssh script wrote must never reach the
        // notice verbatim; `sanitize_stderr_detail` must have stripped it.
        let detail = notice["detail"].as_str().expect("expected a sanitized detail string");
        assert!(!detail.contains('\u{1b}'), "detail must have its ANSI escape stripped: {detail:?}");
        assert_eq!(detail, "josty@100.97.14.57: Permission denied (publickey,password).");

        let ended = ended_state.expect("expected a terminal state event (ended == true)");
        assert!(!ended.busy);
        assert_eq!(ended.link, None, "link must be cleared by set_ended");
        // Every surface showing the stream (not only the thread) can say what failed: the
        // ended state carries the notice's own sentence — never a bare "stream off".
        assert_eq!(ended.end_reason, Some(SessionEndReason::LinkFailed));
        assert_eq!(ended.end_detail.as_deref(), notice["message"].as_str());
    }

    /// Mirror of the key-refused test above, for the other terminal `ssh_link`
    /// classification: the server's host key does not match what this Mac last
    /// saw.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_stops_cleanly_on_a_changed_host_key_before_ever_attaching() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-hostkey-changed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
echo "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@" 1>&2
echo "REMOTE HOST IDENTIFICATION HAS CHANGED!" 1>&2
echo "Host key verification failed." 1>&2
exit 255
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: Some("m-hostkey-changed".into()),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "hostkey-changed-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        let mut remote_link_blocked: Option<Value> = None;
        let mut ended_state: Option<SessionStatePayload> = None;
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { subtype, detail }) if subtype == "remote_link_blocked" => {
                        remote_link_blocked = Some(detail);
                    }
                    SessionEvent::State(s) if s.ended => {
                        ended_state = Some(s);
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("the actor must stop on its own instead of reconnecting forever against a changed host key");

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);

        let calls: u32 = fs::read_to_string(dir.join("calls")).unwrap().trim().parse().unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(calls, 1, "a changed host key must stop the loop after exactly ONE attempt, never retry");

        let notice = remote_link_blocked.expect("expected a remote_link_blocked notice");
        assert!(
            notice["message"].as_str().unwrap_or_default().contains("identity has changed"),
            "{notice:?}",
        );
        assert_eq!(notice["reason"].as_str(), Some("ssh_host_key_changed"));

        let ended = ended_state.expect("expected a terminal state event (ended == true)");
        assert!(!ended.busy);
        assert_eq!(ended.link, None);
    }

    /// Mirror of `run_actor_stops_cleanly_on_a_refused_key_before_ever_attaching`,
    /// but with a message genuinely QUEUED (`busy == true`) at the exact moment the
    /// key is refused — the real incident's sharper edge: a message sent right as
    /// the key stops being trusted must never leave the composer optimistically
    /// "busy" forever. `flag_undelivered_if_busy` must fire the EXISTING
    /// `send_failed` notice exactly once, alongside (not instead of) the terminal
    /// `remote_link_blocked` notice, `busy` must end up `false`, the session must
    /// still end, and the loop must still never retry (`calls == 1`). The fake ssh
    /// sleeps briefly before failing so the test has a real window to queue the
    /// message on the still-alive transport before it closes.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_flags_an_undelivered_message_when_a_refused_key_closes_the_link() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-key-refused-busy-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
# A real window for the test to queue a message on this still-alive transport
# before ssh reports the key was refused and exits.
sleep 0.3
echo "josty@100.97.14.57: Permission denied (publickey,password)." 1>&2
exit 255
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: Some("m-key-refused-busy".into()),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "key-refused-busy-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        // Queue a message on the still-alive transport, well inside the script's
        // 0.3s grace window, so `busy` is genuinely `true` when the key is refused.
        handle
            .send_user_text("hello while the key is about to be refused")
            .await
            .expect("the outbound channel is alive at this point, so the send itself must succeed");

        let mut remote_link_blocked_count = 0u32;
        let mut send_failed_count = 0u32;
        let mut ended_state: Option<SessionStatePayload> = None;
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { subtype, .. }) if subtype == "remote_link_blocked" => {
                        remote_link_blocked_count += 1;
                    }
                    SessionEvent::Item(ConversationItem::Notice { subtype, .. }) if subtype == "send_failed" => {
                        send_failed_count += 1;
                    }
                    SessionEvent::State(s) if s.ended => {
                        ended_state = Some(s);
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect(
            "the actor must stop on its own instead of reconnecting forever against a \
             server that has already refused this Mac's key",
        );

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);

        let calls: u32 = fs::read_to_string(dir.join("calls")).unwrap().trim().parse().unwrap();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(calls, 1, "a refused key must stop the loop after exactly ONE attempt, never retry");

        assert_eq!(remote_link_blocked_count, 1, "expected exactly one remote_link_blocked notice");
        assert_eq!(
            send_failed_count, 1,
            "a message genuinely in flight when the key is refused must be flagged undelivered exactly once",
        );

        let ended = ended_state.expect("expected a terminal state event (ended == true)");
        assert!(!ended.busy, "busy must be force-cleared by flag_undelivered_if_busy, not left stuck");
        assert_eq!(ended.link, None, "link must be cleared by set_ended");
    }

    /// The key is refused on a RE-connect, while a turn delivered long ago runs on the server:
    /// `busy` is that turn, not a message in flight. No "couldn't be delivered … send it again"
    /// (re-sending would duplicate the turn) — the link ends blocked, the turn presumed alive.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_a_refused_key_on_a_reconnect_does_not_call_a_running_turn_undelivered() {
        let dir = fake_ssh_dir(
            "key-refused-reconnect",
            r#"case "$N" in
  1) printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'
     printf '%s\n' '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"m1"}}}'
     sleep 0.3; exit 0 ;;
  *) echo "agent@example.invalid: Permission denied (publickey)." 1>&2; exit 255 ;;
esac
"#,
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let (handle, mut event_rx) = spawn_on_fake_ssh(&dir, "key-refused-reconnect");
        let mut events = Vec::new();
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while let Some(ev) = event_rx.recv().await {
                let ended = matches!(&ev, SessionEvent::State(s) if s.ended);
                events.push(ev);
                if ended {
                    break;
                }
            }
        })
        .await
        .expect("a refused key ends the session");
        handle.shutdown_and_wait().await.ok();
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let calls = fake_ssh_calls(&dir);
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(calls, 2);
        assert!(
            events.iter().any(|e| matches!(e, SessionEvent::State(s) if s.busy && !s.ended)),
            "the turn was running: {events:?}"
        );
        assert_eq!(notice_details_of(&events, "remote_link_blocked").len(), 1, "{events:?}");
        assert!(notice_details_of(&events, "send_failed").is_empty(), "{events:?}");
        let ended = ended_state(&events).unwrap();
        assert!(!ended.busy);
        assert_eq!(ended.end_reason, Some(SessionEndReason::LinkFailed));
    }

    /// A link that closes for good after this actor attached: a message the dead link took
    /// without an echo gets one hedged line (it may have landed), never "couldn't be
    /// delivered"; an echoed one, nothing.
    #[test]
    fn a_link_closed_for_good_hedges_on_a_message_it_took_without_an_echo() {
        let (mut core, mut events, _out) = test_core();
        send(&mut core, "u1");
        core.begin_outage("box.local");
        let _link = relink(&mut core);
        drain(&mut events);
        core.flag_unconfirmed_sends("box.local");
        let evs = drain(&mut events);
        let said = notices(&evs, "remote_link");
        assert_eq!(said.len(), 1, "{evs:?}");
        assert!(said[0].contains("may not have reached Claude Code on box.local"), "{}", said[0]);
        assert!(notices(&evs, "send_failed").is_empty());
        assert!(!core.assembler.unechoed_sends().contains("u1"), "said once");
        core.flag_unconfirmed_sends("box.local");
        assert!(drain(&mut events).is_empty(), "nothing left in doubt");
    }

    /// The ordinary case, unchanged by this task: an `Unreachable` classification
    /// (DNS/refused/timeout/…) is NON-terminal — the actor keeps retrying forever,
    /// never emits the terminal `remote_link_blocked` notice, and `link` stays
    /// `Connecting` throughout (this actor has never once attached, so there is
    /// nothing to "re"-connect to yet — see `RemoteLinkState::Connecting`'s own
    /// doc; `Reconnecting` is reserved for an outage that follows a REAL earlier
    /// attach, exercised by the next test).
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_keeps_retrying_forever_on_an_unreachable_classification() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-unreachable-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
echo "ssh: connect to host 127.0.0.1 port 1: Connection refused" 1>&2
exit 255
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "unreachable-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn");

        let mut link_states: Vec<Option<RemoteLinkState>> = Vec::new();
        let mut remote_link_blocked_seen = false;
        // Drive until the fake ssh has been invoked at least 3 times (proof the
        // loop genuinely retries), bounded so a regression that stops retrying
        // (or one that loops so fast it never yields) can't hang the suite.
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let calls: u32 = fs::read_to_string(dir.join("calls")).unwrap_or_default().trim().parse().unwrap_or(0);
                if calls >= 3 {
                    break;
                }
                match tokio::time::timeout(Duration::from_millis(200), event_rx.recv()).await {
                    Ok(Some(SessionEvent::State(s))) => link_states.push(s.link),
                    Ok(Some(SessionEvent::Item(ConversationItem::Notice { subtype, .. })))
                        if subtype == "remote_link_blocked" =>
                    {
                        remote_link_blocked_seen = true;
                    }
                    Ok(Some(_)) => {}
                    Ok(None) => break,
                    Err(_) => {} // no event within this slice — keep polling the call count
                }
            }
        })
        .await
        .expect("expected at least 3 retries within the deadline — the loop must never give up");

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert!(
            !remote_link_blocked_seen,
            "an Unreachable classification must NEVER emit the terminal notice",
        );
        assert!(
            link_states.iter().flatten().all(|l| l.kind == RemoteLinkKind::Connecting),
            "never having attached, every link state must stay Connecting: {link_states:?}",
        );
        assert!(
            link_states.iter().any(|l| l.is_some()),
            "expected at least one Connecting state event: {link_states:?}",
        );
    }

    /// An ssh failure the classifier has no name for — here a `RemoteCommand` in this
    /// Mac's ssh config, which makes ssh refuse every connection that also gives a
    /// command — keeps ssh's own words on the outage's notice. It used to say only
    /// "reconnecting…", forever, with no clue the cause was a local config line.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_lost_notice_carries_sshs_reason_for_an_unrecognized_failure() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-unrecognized-{}-{}", std::process::id(), uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(&script, "#!/bin/sh\necho 'Cannot execute command-line and remote command.' 1>&2\nexit 255\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "unrecognized-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("fake ssh should spawn");

        let lost = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                match event_rx.recv().await {
                    Some(SessionEvent::Item(ConversationItem::Notice { subtype, detail }))
                        if subtype == "remote_link" && detail["link"] == "lost" =>
                    {
                        break detail
                    }
                    Some(_) => {}
                    None => panic!("the session ended without a lost notice"),
                }
            }
        })
        .await;
        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        let lost = lost.expect("a lost notice within the deadline");
        let said = "ssh: Cannot execute command-line and remote command";
        assert!(lost["message"].as_str().unwrap_or_default().contains(said), "{lost}");
        assert!(lost["hint"].as_str().unwrap_or_default().contains(said), "{lost}");
    }

    /// The same unnamed ssh failure, met by a conversation that WAS attached: the drop
    /// itself says nothing (an attached link that closes is never classified), so the
    /// outage's first notice carries no reason — and every retry then failed on the
    /// cause the user could act on (a `RemoteCommand` added to this Mac's ssh config, a
    /// tailnet policy, a cipher nobody shares) while the thread said "reconnecting…"
    /// forever. The first retry that names it adds it to the outage, once.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_names_an_unrecognized_failure_met_by_a_retry_after_an_attached_drop() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-retry-reason-{}-{}", std::process::id(), uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
if [ "$N" -eq 1 ]; then
    printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'
    exit 0
fi
echo 'Cannot execute command-line and remote command.' 1>&2
exit 255
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "retry-reason-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("fake ssh should spawn");

        // Every "lost" notice until the attach plus three failed retries (~1 s, ~3 s): the
        // reason must arrive once, not once per retry.
        let mut lost: Vec<Value> = Vec::new();
        let driven = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let calls: u32 = fs::read_to_string(dir.join("calls")).unwrap_or_default().trim().parse().unwrap_or(0);
                if calls >= 4 {
                    break;
                }
                match tokio::time::timeout(Duration::from_millis(200), event_rx.recv()).await {
                    Ok(Some(SessionEvent::Item(ConversationItem::Notice { subtype, detail })))
                        if subtype == "remote_link" && detail["link"] == "lost" =>
                    {
                        lost.push(detail)
                    }
                    Ok(Some(_)) | Err(_) => {}
                    Ok(None) => break,
                }
            }
        })
        .await;
        // The fourth call's own close lands just after it is counted.
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(500), event_rx.recv()).await {
            if let SessionEvent::Item(ConversationItem::Notice { subtype, detail }) = ev {
                if subtype == "remote_link" && detail["link"] == "lost" {
                    lost.push(detail);
                }
            }
        }
        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        driven.expect("the attach and three retries within the deadline");
        let said = "ssh: Cannot execute command-line and remote command";
        let first = lost.first().expect("the drop's own lost notice");
        assert!(first["hint"].is_null(), "an attached link that closes names no cause: {lost:?}");
        let named: Vec<&Value> =
            lost.iter().filter(|d| d["hint"].as_str().unwrap_or_default().contains(said)).collect();
        assert_eq!(named.len(), 1, "the retries' reason, said once for the outage: {lost:?}");
        assert_eq!(named[0]["attached_before"], true, "{lost:?}");
        assert!(named[0]["message"].as_str().unwrap_or_default().contains(said), "{lost:?}");
    }

    /// After a REAL earlier attach, a later drop must show `Reconnecting` (not
    /// `Connecting`) while the actor tries to get back — the FIRST reconnect
    /// after an attach shows `attempt: 1` (`outage_attempts`, a counter separate
    /// from `candidate_failures` — see `RemoteLinkState::Reconnecting`'s own
    /// doc): the drop itself is this outage's first failed attempt, even though
    /// the just-lost candidate's own per-address streak (`candidate_failures`)
    /// was reset to 0 by that same attach.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_shows_reconnecting_after_a_link_drop_once_attached() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-reconnecting-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
if [ "$N" -eq 1 ]; then
    printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'
    exit 0
fi
sleep 30
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "reconnecting-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn");

        let mut saw_connecting_first = false;
        let mut saw_reconnecting = false;
        let mut reconnecting_attempt: Option<u32> = None;
        // Every Reconnecting state, in order: the wait after the drop, then the dial.
        let mut reconnecting: Vec<RemoteLinkState> = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::State(s) = ev {
                    match s.link {
                        Some(RemoteLinkState { kind: RemoteLinkKind::Connecting, .. }) => saw_connecting_first = true,
                        Some(l @ RemoteLinkState { kind: RemoteLinkKind::Reconnecting, .. }) => {
                            saw_reconnecting = true;
                            reconnecting_attempt.get_or_insert(l.attempt);
                            let dialing = l.retry_at_ms.is_none();
                            reconnecting.push(l);
                            if dialing {
                                break;
                            }
                        }
                        None => {}
                    }
                }
            }
        })
        .await
        .expect("expected a Reconnecting state event once the (attached-then-dropped) link retries");

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert!(saw_connecting_first, "the very first state (before the first attach) must be Connecting");
        assert!(saw_reconnecting, "expected a Reconnecting state after the attached link dropped");
        assert_eq!(
            reconnecting_attempt,
            Some(1),
            "the outage's first failed reconnect attempt must show attempt: 1, not 0 \
             (candidate_failures resets to 0 on this same attach — outage_attempts must not)",
        );
        // The link says what the Mac is doing: first WAITING out the backoff (a due time,
        // nothing in flight), then DIALING (no due time) — never a bare "reconnecting"
        // that would read the same over a wait and over an attempt.
        let first = &reconnecting[0];
        let due = first.retry_at_ms.expect("the state right after the drop is a wait, with its due time");
        assert!(
            due >= first.since_ms && due - first.since_ms <= 2_000,
            "the first retry is due ~1 s after the drop: {first:?}",
        );
        assert!(!first.slowed, "a young outage retries at full speed: {first:?}");
        let last = reconnecting.last().unwrap();
        assert!(last.retry_at_ms.is_none(), "the retry itself shows as dialing: {reconnecting:?}");
        assert_eq!(last.since_ms, first.since_ms, "one outage, one start: {reconnecting:?}");
    }

    /// D6/C9 follow-up (review finding) end-to-end: a daemon DOWNGRADED below 0.2.0
    /// mid-run rejects `--supports-skip`/`--title` with clap's unknown-argument exit
    /// (2). The actor must invalidate the machine's cached version, retry EXACTLY
    /// ONCE without either flag, and then behave completely normally (reconnect
    /// succeeds, no loop) — never keep re-offering the flags the daemon just proved
    /// it doesn't understand.
    ///
    /// Fakes the remote command like `run_actor_stops_cleanly_when_the_remote_daemon_
    /// is_missing`, except this script behaves DIFFERENTLY on its first vs later
    /// invocation (a call counter sidecar file): first call → clap's rejection
    /// message + exit 2; every later call → a normal successful attach. It also logs
    /// the exact command line each invocation received, so the test can assert the
    /// SECOND attempt genuinely dropped both flags.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_retries_once_without_the_flags_after_a_clap_rejection() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-flag-rejected-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
DIR="$(dirname "$0")"
for last; do :; done
printf '%s\n' "$last" >> "$DIR/args.log"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
if [ "$N" -eq 1 ]; then
    echo "error: unexpected argument '--supports-skip' found" 1>&2
    exit 2
fi
printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'
sleep 30
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        // Arrange "this machine's daemon version is already cached" (as a real
        // spawn's D6/C9 gate would have left it) so the assertion below can prove
        // the clap-rejection path actually invalidates it, not just that the retry
        // behaves correctly.
        let machine_id = "m-flag-test-clap-rejection";
        crate::ipc::commands::seed_daemon_version_cache_for_test(
            machine_id,
            Some("flightdeckd 0.2.0".to_string()),
        );
        assert!(crate::ipc::commands::daemon_version_cache_contains(machine_id));

        // Unlike a single-attempt test, this actor spawns TWO transports over its
        // lifetime (the reconnect re-reads `TOSSE_SSH_BIN` — see
        // `transport::resolve_ssh_bin`), so the guard is held for the WHOLE test
        // body, exactly like `run_actor_rotates_to_the_next_address_after_repeated_
        // failures_and_persists_it` — released only once no more spawns are coming.
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: Some(machine_id.to_string()),
        });
        cfg.conversation_title = Some("My Feature".into());
        cfg.attach = Some(transport::AttachPoint {
            conversation: None,
            epoch: None,
            cursor: 0,
            supports_skip: true,
            supports_recycle: false,
            supports_agent_tools: false,
            prior: None,
            existing_only: false,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "flag-rejected-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn");

        // Wait for the "Reconnected" notice — proof the SECOND (downgraded) attempt
        // actually succeeded, rather than the actor giving up or looping the first
        // failure forever.
        let mut reconnected_msg: Option<String> = None;
        let mut flag_rejected_msg: Option<String> = None;
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::Notice { subtype, detail }) = ev {
                    let text = detail["message"].as_str().unwrap_or_default().to_string();
                    if subtype == "process_exited" && detail["reason"].as_str() == Some("flag_rejected") {
                        flag_rejected_msg = Some(text);
                    } else if subtype == "remote_link" && text.contains("Reconnected") {
                        reconnected_msg = Some(text);
                        break;
                    }
                }
            }
        })
        .await
        .expect("the actor must recover from the clap rejection within the deadline, not hang or loop");

        // Unset BEFORE the Stop (its `flightdeckd stop` over ssh reads `TOSSE_SSH_BIN` like
        // every spawn: it must not run this fake), released only once the actor is gone (let go
        // earlier, the Stop could run ANOTHER test's fake script).
        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);

        assert!(flag_rejected_msg.is_some(), "expected the one-time flag_rejected notice");
        assert!(reconnected_msg.is_some(), "expected the downgraded retry to succeed");

        let calls: u32 = fs::read_to_string(dir.join("calls")).unwrap().trim().parse().unwrap();
        assert_eq!(calls, 2, "expected EXACTLY one retry (two total attempts), never a loop");

        let log = fs::read_to_string(dir.join("args.log")).unwrap();
        let attempts: Vec<&str> = log.lines().collect();
        assert_eq!(attempts.len(), 2);
        assert!(
            attempts[0].contains("--supports-skip") && attempts[0].contains("--title="),
            "the FIRST attempt should still ask for both flags: {}",
            attempts[0],
        );
        assert!(
            !attempts[1].contains("--supports-skip") && !attempts[1].contains("--title="),
            "the SECOND (retry) attempt must drop BOTH optional flags: {}",
            attempts[1],
        );
        assert!(
            !crate::ipc::commands::daemon_version_cache_contains(machine_id),
            "the clap rejection must invalidate the machine's cached daemon version, \
             so the NEXT top-level spawn re-probes for real instead of repeating the \
             now-stale answer",
        );

        let _ = fs::remove_dir_all(&dir);
    }

    /// D6 wiring end-to-end: a daemon that sends a MISMATCHED `fd_skip` (a protocol
    /// violation it should never produce) must surface exactly one `protocol_error`
    /// notice through `run_actor` — proving `Transport::take_skip_violation`
    /// actually reaches the session's event stream, not just the transport-level
    /// unit tests. Fakes the remote command the same way
    /// `run_actor_stops_cleanly_when_the_remote_daemon_is_missing` does
    /// (`$TOSSE_SSH_BIN` pointed at a script), except this one behaves like a live
    /// `flightdeckd attach`: prints a handshake, a normal replayable line, the
    /// violating `fd_skip`, then one more replayable line (the actor's natural
    /// wake-up point to check the flag — see `run_actor`'s `maybe_msg` arm) before
    /// going quiet.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_surfaces_a_skip_violation_as_one_protocol_error_notice() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-skip-violation-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'
printf '%s\n' '{"type":"result","subtype":"success"}'
printf '%s\n' '{"type":"fd_skip","from":5,"to":8}'
printf '%s\n' '{"type":"result","subtype":"success"}'
sleep 30
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "skip-violation-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        // The fake daemon goes quiet (just `sleep`s) right after the 4 scripted
        // lines, so drain only until the ONE notice we're looking for shows up.
        let mut protocol_error_notices: Vec<Value> = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::Notice { subtype, detail }) = ev {
                    if subtype == "protocol_error" {
                        protocol_error_notices.push(detail);
                        break;
                    }
                }
            }
        })
        .await
        .expect("expected a protocol_error notice for the mismatched fd_skip");

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(protocol_error_notices.len(), 1, "exactly one notice for the one violation");
        let message = protocol_error_notices[0]["message"].as_str().unwrap_or_default();
        assert!(
            message.contains("fd_skip"),
            "expected the fd_skip violation wording, got: {message:?}"
        );
    }

    /// M3 end-to-end (non-live): a server that streams a stdout line longer than
    /// `transport::MAX_STDOUT_LINE_BYTES` and then goes QUIET must get exactly one
    /// `protocol_error` notice — surfaced by the actor's wake-up branch, not by a later
    /// message (there is none) — while the session stays up: no exit notice, and the
    /// actor still answers its shutdown.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_reports_an_oversized_line_without_waiting_for_another_message() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-oversized-line-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        let filler = transport::MAX_STDOUT_LINE_BYTES + 1;
        fs::write(
            &script,
            format!(
                r#"#!/bin/sh
printf '%s\n' '{{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}}'
printf '%s' '{{"type":"user","message":{{"role":"user","content":"'
head -c {filler} /dev/zero | tr '\0' a
printf '%s\n' '"}}}}'
sleep 30
"#
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "oversized-line-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        let mut notices: Vec<(String, Value)> = Vec::new();
        tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::Notice { subtype, detail }) = ev {
                    let done = subtype == "protocol_error";
                    notices.push((subtype, detail));
                    if done {
                        break;
                    }
                }
            }
        })
        .await
        .expect("expected a protocol_error notice for the oversized line");

        // Detach, don't stop: this session attached, so a stopping shutdown would run
        // `run_remote_stop` — a fresh ssh resolved from `TOSSE_SSH_BIN` outside ENV_LOCK,
        // i.e. possibly ANOTHER test's fake script, skewing its call count.
        handle.shutdown_and_wait().await.ok();
        let _ = fs::remove_dir_all(&dir);

        assert!(
            notices.iter().all(|(s, _)| s != "process_exited"),
            "the session must survive the dropped line: {notices:?}"
        );
        let (_, detail) = notices.last().unwrap();
        assert_eq!(
            detail["message"],
            "A message from the session was too large to display and was skipped."
        );
        assert!(detail["detail"].as_str().unwrap_or_default().contains("limit 64 MiB"));
    }

    #[test]
    fn oversized_lines_notice_counts_and_sizes_the_drops() {
        let one = oversized_lines_notice(transport::OversizedReport { count: 1, largest_bytes: 70 * 1024 * 1024, too_dense: 0 });
        assert_eq!(one["message"], "A message from the session was too large to display and was skipped.");
        assert_eq!(one["detail"], "Largest: 70.0 MiB (limit 64 MiB per message). The session continues.");
        let three = oversized_lines_notice(transport::OversizedReport { count: 3, largest_bytes: 1, too_dense: 0 });
        assert_eq!(
            three["message"],
            "3 messages from the session were too large to display and were skipped."
        );
        let dense = oversized_lines_notice(transport::OversizedReport {
            count: 1,
            largest_bytes: 2 * 1024 * 1024,
            too_dense: 1,
        });
        assert_eq!(
            dense["detail"],
            format!(
                "Largest: 2.0 MiB (limit 64 MiB or {} JSON values per message). The session continues.",
                transport::MAX_LINE_VALUES
            )
        );
    }

    /// The values a session reports are bounded only for a REMOTE session: a local `claude` is
    /// this Mac's own child. A real plugin's sub-agent description runs past 2 KiB (the official
    /// pr-review-toolkit's `code-simplifier`), and a heredoc makes a background command past
    /// 16 KiB: a local session keeps both whole, with no protocol error. A remote session keeps
    /// the real description whole too (its bound is far above it), cuts the command, and says
    /// so once, naming the server.
    #[test]
    fn a_local_session_keeps_long_real_values_whole() {
        let description = "d".repeat(4 * 1024);
        let command = "c".repeat(20 * 1024);
        let ack = |rid: &str| -> CliMessage {
            serde_json::from_value(json!({"type": "control_response", "response": {"subtype": "success",
                "request_id": rid, "response": {"commands": [],
                    "agents": [{"name": "code-simplifier", "description": description}]}}}))
            .unwrap()
        };
        let bash: CliMessage = serde_json::from_value(json!({"type": "assistant", "session_id": "s",
            "message": {"id": "m", "role": "assistant", "content": [{"type": "tool_use", "id": "tu", "name": "Bash",
                "input": {"command": command, "description": "Build", "run_in_background": true}}]}}))
        .unwrap();
        let started: CliMessage = serde_json::from_value(json!({"type": "system", "subtype": "task_started",
            "task_id": "tk", "tool_use_id": "tu", "description": "Build", "task_type": "local_bash"}))
        .unwrap();
        let last_description = |evs: &[SessionEvent]| {
            evs.iter().rev().find_map(|e| match e {
                SessionEvent::State(s) => s.loaded_agents.as_ref()?.first()?.description.as_ref().map(String::len),
                _ => None,
            })
        };
        let last_command = |evs: &[SessionEvent]| {
            evs.iter().rev().find_map(|e| match e {
                SessionEvent::Task(t) => t.command.clone(),
                _ => None,
            })
        };

        let (mut core, mut events, _out, rid) = perm_core("default", false);
        core.on_message(ack(&rid));
        core.on_message(bash.clone());
        core.on_message(started.clone());
        let evs = drain(&mut events);
        assert_eq!(notices(&evs, "protocol_error"), Vec::<String>::new());
        assert_eq!(last_description(&evs), Some(description.len()));
        assert_eq!(last_command(&evs), Some(command.clone()));

        let (mut core, mut events, _out, rid) = perm_core("default", true);
        core.assembler.bound_server_values("box.local");
        core.on_message(ack(&rid));
        core.on_message(bash);
        core.on_message(started);
        let evs = drain(&mut events);
        assert_eq!(last_description(&evs), Some(description.len()), "a real description is kept whole");
        let cut = last_command(&evs).expect("the task");
        assert!(cut.len() < command.len() && cut.ends_with(assembler::TRUNCATED_MARK), "{}", cut.len());
        let said = notices(&evs, "protocol_error");
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("box.local") && said[0].contains("cut short"), "{}", said[0]);
        assert!(!said[0].contains("far longer than any real one"), "{}", said[0]);
    }

    fn tool_result_line(content: &str) -> CliMessage {
        serde_json::from_value(json!({"type":"user","parent_tool_use_id":null,"message":{"role":"user",
            "content":[{"type":"tool_result","tool_use_id":"t1","content":content}]}}))
        .unwrap()
    }

    /// A remote session's item is a script the webview parses and a conversation it keeps:
    /// one far larger than any real one (a server sending 64 MiB lines back to back) has its
    /// longest strings cut to fit, marked, and the thread is told once — naming the server.
    /// A local session's items go out as they are.
    #[test]
    fn remote_tool_result_over_item_cap_is_truncated_with_a_notice() {
        let huge = "x".repeat(10 * 1024 * 1024);
        let (mut core, mut events, _out) = test_core();
        core.emit_guard = Some(EmitGuard::new("box.local"));
        core.on_message(tool_result_line(&huge));
        core.on_message(tool_result_line(&huge));
        let evs = drain(&mut events);
        let results: Vec<&ConversationItem> = evs
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(i @ ConversationItem::ToolResult { .. }) => Some(i),
                _ => None,
            })
            .collect();
        assert_eq!(results.len(), 2);
        for item in results {
            assert!(json_size(item) <= MAX_REMOTE_EVENT_BYTES, "{}", json_size(item));
            let ConversationItem::ToolResult { content, tool_use_id, .. } = item else { unreachable!() };
            assert_eq!(tool_use_id, "t1", "short strings are never cut");
            let text = content.as_str().or_else(|| content[0]["text"].as_str()).unwrap_or_default();
            assert!(text.starts_with("xxx") && text.ends_with(assembler::TRUNCATED_MARK), "{}", text.len());
        }
        let cut = notices(&evs, "protocol_error");
        assert_eq!(cut.len(), 1, "said once: {cut:?}");
        assert!(cut[0].contains("box.local") && cut[0].contains("MiB"), "{}", cut[0]);
        assert!(core.emit_guard.as_ref().unwrap().emitted() > 2 * 7 * 1024 * 1024, "every byte sent is counted");

        let (mut core, mut events, _out) = test_core();
        core.on_message(tool_result_line(&huge));
        let evs = drain(&mut events);
        assert!(evs.iter().any(|e| matches!(e, SessionEvent::Item(i @ ConversationItem::ToolResult { .. }) if json_size(i) > huge.len())));
        assert!(notices(&evs, "protocol_error").is_empty());
    }

    /// The cut is shared fairly: the longest strings go first, all to the same length, and
    /// nothing short (a tag, an id) is ever touched.
    #[test]
    fn clip_strings_to_fit_cuts_the_longest_strings_first() {
        let mut value = json!({"kind":"x","a":"a".repeat(3000),"b":["b".repeat(9000),"c".repeat(500)]});
        let cut = clip_strings_to_fit(&mut value, 6000);
        assert!(json_size(&value) <= 6000, "{}", json_size(&value));
        assert!(cut > 0);
        assert_eq!(value["kind"], "x");
        assert_eq!(value["b"][1].as_str().unwrap().len(), 500, "short enough: untouched");
        let a = value["a"].as_str().unwrap();
        let b = value["b"][0].as_str().unwrap();
        assert!(b.ends_with(assembler::TRUNCATED_MARK) && b.len() < 9000);
        assert!(a.len() <= 3000);
        // Already fits: nothing changes.
        let mut small = json!({"a":"short"});
        assert_eq!(clip_strings_to_fit(&mut small, 6000), 0);
        assert_eq!(small, json!({"a":"short"}));
    }

    /// A remote session's events go to the webview at a bounded pace: a burst (a whole ring
    /// replayed) passes at once, a stream that keeps going past it waits its turn — so a server
    /// flooding the stream backpressures its own ssh pipe instead of queueing scripts without end.
    #[test]
    fn emit_pacer_lets_a_burst_through_then_holds_to_its_rate() {
        let t0 = tokio::time::Instant::now();
        let mut pacer = EmitPacer::new(t0);
        assert_eq!(pacer.delay(EMIT_BURST_BYTES, t0), None, "a whole burst at once");
        let over = pacer.delay(EMIT_BURST_BYTES + EMIT_RATE_BYTES_PER_SEC, t0).expect("past it: held");
        assert_eq!(over, std::time::Duration::from_secs(1), "the excess at the rate");
        // Time refills it.
        assert_eq!(pacer.delay(EMIT_BURST_BYTES + EMIT_RATE_BYTES_PER_SEC, t0 + std::time::Duration::from_secs(1)), None);
        // Never beyond the burst, however long it idled.
        let later = t0 + std::time::Duration::from_secs(3600);
        assert_eq!(pacer.delay(EMIT_BURST_BYTES + EMIT_RATE_BYTES_PER_SEC, later), None);
        assert!(pacer.delay(2 * EMIT_BURST_BYTES + EMIT_RATE_BYTES_PER_SEC + 1, later).is_some());
    }

    /// The events of a remote session: what reached the webview, as JSON sizes.
    fn emitted_sizes(evs: &[SessionEvent]) -> Vec<usize> {
        evs.iter()
            .map(|e| match e {
                SessionEvent::Item(i) => json_size(i),
                SessionEvent::Permission(p) => json_size(p),
                SessionEvent::Commands(c) => json_size(c),
                SessionEvent::WorkflowProgress(p) => json_size(p),
                SessionEvent::Title { title, .. } => title.len(),
                SessionEvent::Summary { summary, .. } => summary.len(),
                _ => 0,
            })
            .collect()
    }

    /// An item made of many SHORT strings has nothing long to cut: its JSON stayed far over the
    /// cap, sent whole. Its widest lists then lose their last entries until it fits — the item
    /// keeps its shape (a tool result still answers its tool use), and the cut is said once.
    #[test]
    fn an_item_of_short_strings_loses_its_last_entries_to_fit() {
        let block = json!({"type": "text", "text": "y".repeat(300)});
        let content: Vec<Value> = (0..40_000).map(|_| block.clone()).collect();
        let line: CliMessage = serde_json::from_value(json!({"type": "user", "parent_tool_use_id": null,
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": content}]}}))
        .unwrap();
        let (mut core, mut events, _out) = test_core();
        core.emit_guard = Some(EmitGuard::new("box.local"));
        core.on_message(line);
        let evs = drain(&mut events);
        let result = evs
            .iter()
            .find_map(|e| match e {
                SessionEvent::Item(i @ ConversationItem::ToolResult { .. }) => Some(i),
                _ => None,
            })
            .expect("the tool result still goes out");
        assert!(json_size(result) <= MAX_REMOTE_EVENT_BYTES, "{}", json_size(result));
        let ConversationItem::ToolResult { tool_use_id, content, .. } = result else { unreachable!() };
        assert_eq!(tool_use_id, "t1");
        let kept = content.as_array().expect("still a list of blocks");
        assert!(!kept.is_empty() && kept.len() < 40_000, "{}", kept.len());
        assert_eq!(kept[0], block, "its first entries are kept whole");
        let said = notices(&evs, "protocol_error");
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("box.local") && said[0].contains("left out"), "{}", said[0]);
    }

    /// Every event a server's stream feeds is bounded, not only items: a title or a summary
    /// (persisted as the conversation's name, kept to the length of a text), the slash-command
    /// list and a workflow's progress (cut like an item). Real ones are far below.
    #[test]
    fn remote_titles_commands_and_workflow_progress_are_bounded_too() {
        let (mut core, mut events, _out) = test_core();
        // A lower cap than the real one, for the test's speed: the same cut.
        let cap = 1024 * 1024;
        let mut guard = EmitGuard::new("box.local");
        guard.cap = cap;
        core.emit_guard = Some(guard);
        let huge = "t".repeat(1024 * 1024);
        core.emit(SessionEvent::Title { title: huge.clone(), seq: 1 });
        core.emit(SessionEvent::Summary { summary: huge.clone(), seq: 1 });
        core.emit(SessionEvent::Commands(
            (0..2_000)
                .map(|i| crate::supervisor::model::SlashCommand {
                    name: format!("c{i}"),
                    description: "d".repeat(1000),
                    argument_hint: String::new(),
                })
                .collect(),
        ));
        core.emit(SessionEvent::WorkflowProgress(crate::supervisor::model::WorkflowProgress {
            task_id: "tk".into(),
            tool_use_id: None,
            declared_phases: Vec::new(),
            entries: Value::Array(
                (0..2_000).map(|i| json!({"type": "workflow_agent", "key": i, "label": "l".repeat(1000)})).collect(),
            ),
            elapsed_ms: None,
            tokens: None,
            tool_uses: None,
            settled: false,
        }));
        let evs = drain(&mut events);
        let title = evs
            .iter()
            .find_map(|e| match e {
                SessionEvent::Title { title, .. } => Some(title.clone()),
                _ => None,
            })
            .expect("the title still goes out");
        assert!(
            title.len() <= assembler::MAX_TEXT_BYTES && title.ends_with(assembler::TRUNCATED_MARK),
            "{}",
            title.len()
        );
        assert!(evs
            .iter()
            .any(|e| matches!(e, SessionEvent::Summary { summary, .. } if summary.len() <= assembler::MAX_TEXT_BYTES)));
        let commands = evs.iter().find_map(|e| match e {
            SessionEvent::Commands(c) => Some(c.len()),
            _ => None,
        });
        assert!(commands.is_some_and(|n| n > 0 && n < 2_000), "{commands:?}");
        assert!(evs.iter().any(|e| matches!(e, SessionEvent::WorkflowProgress(p) if p.task_id == "tk")));
        assert!(emitted_sizes(&evs).iter().all(|&s| s <= cap), "{:?}", emitted_sizes(&evs));
        assert_eq!(notices(&evs, "protocol_error").len(), 1, "said once per session");
    }

    /// An event that cannot be brought under the cap and keep its shape is never sent as it is:
    /// an item gives way to a notice in its place, saying so; a permission prompt is still shown
    /// — the CLI waits on its answer — without its server-sent details, and the thread says why.
    #[test]
    fn an_event_that_cannot_fit_is_replaced_never_sent_whole() {
        let (mut core, mut events, _out) = test_core();
        let mut guard = EmitGuard::new("box.local");
        guard.cap = 600;
        core.emit_guard = Some(guard);
        // Nothing to cut: its id is short (under 1 KiB to cut from), yet alone over the cap.
        let long_id = "i".repeat(900);
        core.emit(SessionEvent::Item(ConversationItem::ToolResult {
            tool_use_id: long_id.clone(),
            content: json!("ok"),
            is_error: false,
            parent_tool_use_id: None,
        }));
        core.emit(SessionEvent::Permission(PermissionRequestPayload {
            request_id: "r1".into(),
            tool_name: "Bash".into(),
            tool_use_id: "tu".into(),
            input: json!({ "command": long_id }),
            title: None,
            description: None,
            suggestions: Value::Null,
            blocked_path: None,
            decision_reason: Value::Null,
            agent_id: None,
        }));
        let evs = drain(&mut events);
        assert!(!evs.iter().any(|e| matches!(e, SessionEvent::Item(ConversationItem::ToolResult { .. }))));
        let said = notices(&evs, "protocol_error");
        assert_eq!(said.len(), 2, "{said:?}");
        assert!(said[0].contains("box.local") && said[0].contains("message") && said[0].contains("left out"), "{}", said[0]);
        assert!(said[1].contains("box.local") && said[1].contains("permission request"), "{}", said[1]);
        let shown = evs
            .iter()
            .find_map(|e| match e {
                SessionEvent::Permission(p) => Some(p),
                _ => None,
            })
            .expect("the prompt is still shown");
        assert_eq!((shown.request_id.as_str(), shown.tool_name.as_str()), ("r1", "Bash"));
        assert_eq!(shown.input, json!({}));
        assert!(emitted_sizes(&evs).iter().all(|&s| s <= 600), "{:?}", emitted_sizes(&evs));
    }

    /// The pace end-to-end, through `run_actor` and a real transport: a remote actor that already
    /// sent the webview more than it takes at once stops READING its stream — the server's next
    /// line waits in the transport, whose byte budget then backpressures the ssh pipe — while
    /// the user's commands still go out at once. Once the pace allows, the line comes through.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_holds_a_paced_stream_but_not_the_users_commands() {
        use std::time::Duration;
        let dir = fake_ssh_dir(
            "paced-stream",
            "printf '%s\\n' '{\"type\":\"fd_attach\",\"conversation\":\"c1\",\"epoch\":\"e1\",\"replay_from\":0}'\n\
             printf '%s\\n' '{\"type\":\"user\",\"parent_tool_use_id\":null,\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t1\",\"content\":\"held line\"}]}}'\n\
             while IFS= read -r line; do printf '%s\\n' \"$line\" >> \"$DIR/stdin\"; done\n",
        );
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", dir.join("fake-ssh.sh"));
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(fake_remote());
        let spawned = Transport::spawn(cfg.clone());
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let (transport, msg_rx) = spawned.expect("fake ssh should spawn");
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let mut core = SessionCore::new(
            "paced".into(),
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            transport.outbound(),
            None,
        );
        core.remote = true;
        // As if it had just sent a whole burst and 8 s of stream past it: held about 8 s from
        // its attach.
        let guard = EmitGuard::new("example.invalid");
        guard.count((EMIT_BURST_BYTES + 8 * EMIT_RATE_BYTES_PER_SEC) as usize);
        core.emit_guard = Some(guard);
        let (cmd_tx, cmd_rx) = mpsc::channel(64);
        tokio::spawn(run_actor(core, transport, msg_rx, cmd_rx, Box::new(|| {}), cfg));
        let handle = SessionHandle { id: "paced".into(), cmd_tx };
        let is_held_line = |e: &SessionEvent| matches!(e, SessionEvent::Item(ConversationItem::ToolResult { .. }));

        // Attached, then held: said once.
        let mut seen = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                let held = notices(std::slice::from_ref(&ev), "remote_link").iter().any(|m| m.contains("slowed down"));
                seen.push(ev);
                if held {
                    break;
                }
            }
        })
        .await
        .expect("the hold is said");
        // The user's message still goes out while the stream is held…
        tokio::time::timeout(Duration::from_secs(5), handle.send_user_text("sent while held"))
            .await
            .expect("a command is taken while the stream is held")
            .expect("sent");
        tokio::time::timeout(Duration::from_secs(5), async {
            while !std::fs::read_to_string(dir.join("stdin")).unwrap_or_default().contains("sent while held") {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the message reached the server while the stream was held");
        // …and the line the server sent right after its attach is still unread.
        while let Ok(ev) = event_rx.try_recv() {
            seen.push(ev);
        }
        assert!(!seen.iter().any(is_held_line), "the stream was read on while held");
        // Once the pace allows, it comes through.
        tokio::time::timeout(Duration::from_secs(20), async {
            while let Some(ev) = event_rx.recv().await {
                if is_held_line(&ev) {
                    return;
                }
            }
        })
        .await
        .expect("the held line comes through once the pace allows");

        handle.shutdown_and_wait().await.ok();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The replay delimiting end-to-end through `run_actor` and a real transport: the
    /// daemon's `fd_attach{replay_from:10, seq:14}` is followed by 4 replayable lines — one
    /// of them a COMPACTED range (`fd_skip`) — and then a live one. The items of the replay
    /// go out flagged as history, the live one does not, the daemon's `busy:true` lands at
    /// the replay's end (after the replayed old `result`), and the daemon conversation the
    /// attach landed on is reported for persistence.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_flags_the_replay_and_settles_busy_at_its_end() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-replay-window-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
printf '%s\n' '{"type":"fd_attach","conversation":"daemon-c1","epoch":"e1","replay_from":10,"seq":14,"busy":true,"pending":[]}'
printf '%s\n' '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start","message":{"id":"m1"}}}'
printf '%s\n' '{"type":"fd_skip","from":12,"to":13}'
printf '%s\n' '{"type":"result","subtype":"success","uuid":"r-old"}'
printf '%s\n' '{"type":"result","subtype":"success","uuid":"r-live"}'
sleep 30
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["example.invalid".into()],
            machine_id: None,
        });
        cfg.attach = Some(transport::AttachPoint {
            conversation: Some("minted-by-the-mac".into()),
            epoch: None,
            cursor: 0,
            supports_skip: true,
            supports_recycle: false,
            supports_agent_tools: false,
            prior: None,
            existing_only: false,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let (persist_tx, mut persist_rx) = mpsc::unbounded_channel();
        struct Emitter {
            inner: ReplayAwareEmitter,
            persisted: mpsc::UnboundedSender<String>,
        }
        impl SessionEmitter for Emitter {
            fn emit_state(&self, s: &str, state: &SessionStatePayload) {
                self.inner.emit_state(s, state)
            }
            fn emit_item(&self, s: &str, item: &ConversationItem) {
                self.inner.emit_item(s, item)
            }
            fn emit_replayed_item(&self, s: &str, item: &ConversationItem) {
                self.inner.emit_replayed_item(s, item)
            }
            fn emit_permission(&self, s: &str, r: &PermissionRequestPayload) {
                self.inner.emit_permission(s, r)
            }
            fn emit_commands(&self, _: &str, _: &[crate::supervisor::model::SlashCommand]) {}
            fn emit_task(&self, _: &str, _: &crate::supervisor::model::BackgroundTask) {}
            fn emit_title(&self, _: &str, _: &str, _: u32) {}
            fn emit_summary(&self, _: &str, _: &str, _: u32) {}
            fn emit_remote_control(&self, _: &str, _: &RemoteControlState) {}
            fn emit_codex_plan_usage(&self, _: &str, _: &crate::usage::PlanUsage) {}
            fn emit_daemon_conversation(&self, _: &str, conversation: &str) {
                let _ = self.persisted.send(conversation.to_string());
            }
        }
        let handle = spawn_session(
            "replay-window-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(Emitter { inner: ReplayAwareEmitter { tx: event_tx }, persisted: persist_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn");

        let mut items: Vec<(&'static str, bool)> = Vec::new();
        let mut states: Vec<SessionStatePayload> = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    Tagged::Item(item, replay) => {
                        let live_result = !replay && matches!(item, ConversationItem::TurnResult { .. });
                        items.push((item_kind(&item), replay));
                        if live_result {
                            break;
                        }
                    }
                    Tagged::State(s) => states.push(s),
                    Tagged::Other => {}
                }
            }
        })
        .await
        .expect("the live result should arrive");
        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(
            items,
            vec![("message_started", true), ("turn_result", true), ("turn_result", false)],
        );
        let end = states.iter().rposition(|s| s.replaying).expect("a replay was announced") + 1;
        assert!(states[..end].iter().filter(|s| s.replaying).all(|s| !s.busy), "busy held during the replay");
        assert!(states[end].busy && !states[end].replaying, "the daemon's busy lands at the end: {:?}", states[end]);
        assert_eq!(persist_rx.try_recv().ok().as_deref(), Some("daemon-c1"));
    }

    /// Run a remote actor against a fake ssh that attaches with `first` (an `fd_attach` line),
    /// drops the link, and on the reconnect attaches with `second`, then lets another client
    /// take the conversation over (so the actor ends on its own). The reconnect's stdin — what
    /// the actor wrote to the new link — is captured. Returns every event and that stdin.
    /// `known`: the daemon conversation the spawn re-joins (the persisted one), if any.
    #[cfg(unix)]
    async fn events_across_a_reattach(
        tag: &str,
        known: Option<&str>,
        first: &str,
        second: &str,
    ) -> (Vec<SessionEvent>, String) {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("tosse-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fake-ssh.sh");
        fs::write(
            &path,
            format!(
                r#"#!/bin/sh
DIR="$(dirname "$0")"
N=0
[ -f "$DIR/calls" ] && N=$(cat "$DIR/calls")
N=$((N + 1))
echo "$N" > "$DIR/calls"
if [ "$N" -eq 1 ]; then
    printf '%s\n' '{first}'
    exit 0
fi
# (an asynchronous command's stdin is /dev/null in a non-interactive shell: hand it ours)
exec 3<&0
cat <&3 > "$DIR/stdin2" 2>/dev/null &
printf '%s\n' '{second}'
sleep 1
printf '%s\n' '{{"type":"fd_detach","reason":"replaced"}}'
"#
            ),
        )
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        // Every reconnect re-reads `TOSSE_SSH_BIN`: held for the whole run.
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &path);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(fake_remote());
        cfg.attach = known.map(|c| transport::AttachPoint {
            conversation: Some(c.to_string()),
            epoch: None,
            cursor: 0,
            supports_skip: true,
            supports_recycle: false,
            supports_agent_tools: false,
            prior: None,
            existing_only: false,
        });
        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            format!("{tag}-test"),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let _handle = handle.expect("fake ssh should spawn");
        let mut events = Vec::new();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while let Some(ev) = event_rx.recv().await {
                events.push(ev);
            }
        })
        .await;
        std::env::remove_var("TOSSE_SSH_BIN");
        drop(env_guard);
        let stdin = fs::read_to_string(dir.join("stdin2")).unwrap_or_default();
        let _ = fs::remove_dir_all(&dir);
        ended.expect("the actor must end on its own once replaced");
        (events, stdin)
    }

    /// `run_actor` wiring of a GAP: same process (epoch), but the daemon resumes after lines
    /// our cursor never got. One notice naming the loss, that ends the turn drawn as streaming.
    /// Also: the daemon conversation the spawn re-joined is reported once, on the first attach
    /// — even though it is the one already known: that report is the retry of a record the
    /// spawn could not write yet (a send racing the conversation's creation).
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_narrates_a_replay_gap() {
        let (events, _) = events_across_a_reattach(
            "gap-wiring",
            Some("c1"),
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"seq":0}"#,
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":3,"seq":3}"#,
        )
        .await;
        let gaps: Vec<&Value> = events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::Item(ConversationItem::Notice { subtype, detail })
                    if subtype == "remote_link" && detail["message"].as_str().unwrap_or("").contains("oldest") =>
                {
                    Some(detail)
                }
                _ => None,
            })
            .collect();
        assert_eq!(gaps.len(), 1, "{events:?}");
        assert!(gaps[0]["message"].as_str().unwrap().contains("3 oldest updates"));
        assert_eq!(gaps[0]["ends_stream"], json!(true));
        assert!(notices(&events, "remote_link").iter().all(|m| !m.contains("restarted")));
        let recorded: Vec<&str> = events
            .iter()
            .filter_map(|e| match e {
                SessionEvent::DaemonConversation { conversation } => Some(conversation.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(recorded, vec!["c1"], "once, on the first attach");
    }

    /// `run_actor` wiring of `fd_attach.bypass_available`: a re-attach that says the process
    /// cannot run bypass shows it (the composer then says why bypass is not offered).
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_reports_whether_the_attached_process_can_bypass() {
        let (events, _) = events_across_a_reattach(
            "bypass-wiring",
            Some("c1"),
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"seq":0}"#,
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"seq":0,"bypass_available":false}"#,
        )
        .await;
        assert!(
            events.iter().any(|e| matches!(e, SessionEvent::State(s) if s.bypass_available == Some(false))),
            "{events:?}"
        );
    }

    /// `run_actor` wiring of a RESTART: the reconnect lands on another epoch. One notice over
    /// both attaches (the actor's first one, which holds no epoch to compare, raises none),
    /// and the handshake is sent again on the new link, with the per-task stop affordance.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_redoes_the_handshake_after_a_server_restart() {
        let (events, stdin) = events_across_a_reattach(
            "restart-wiring",
            None,
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"seq":0}"#,
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e2","replay_from":0,"seq":0}"#,
        )
        .await;
        let restarts = notices(&events, "remote_link")
            .into_iter()
            .filter(|m| m.contains(&format!("restarted while this {MACHINE} was disconnected")))
            .count();
        assert_eq!(restarts, 1, "{events:?}");
        let init = stdin
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find(|l| l["request"]["subtype"] == json!("initialize"))
            .unwrap_or_else(|| panic!("the handshake is sent again on the new link: {stdin:?}"));
        assert_eq!(init["request"]["perTaskStopAffordance"], json!(true));
        assert!(notices(&events, "remote_link").iter().all(|m| !m.contains("oldest")));
    }

    /// A6 end-to-end (non-live): a preferred `host` that is simply DEAD must, after
    /// [`ADDRESS_ROTATION_THRESHOLD`] consecutive failed attempts against it, rotate
    /// to the next recorded candidate — and once THAT one attaches, emit the
    /// preferred-host persist signal with the winning address. Fakes the remote
    /// command the same way the daemon-missing / skip-violation tests above do
    /// (`$TOSSE_SSH_BIN` pointed at a script), except this one behaves DIFFERENTLY
    /// depending on which host it was dialed for — inspecting its own argv (ssh
    /// always includes `user@host`) — exactly like a real ssh client whose outcome
    /// depends on whether THAT address is reachable: `dead.invalid` fails instantly
    /// with no output (a connection refused/timeout, exit code far from 127 so this
    /// is never misclassified as `daemon_missing`), `good.invalid` behaves like a
    /// live `flightdeckd attach`.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_rotates_to_the_next_address_after_repeated_failures_and_persists_it() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-addr-rotation-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            r#"#!/bin/sh
case "$*" in
  *dead.invalid*)
    exit 7
    ;;
  *)
    printf '%s\n' '{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}'
    sleep 30
    ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        // Unlike the daemon-missing / skip-violation tests above, this actor spawns
        // MULTIPLE transports over its lifetime (each reconnect re-reads
        // `TOSSE_SSH_BIN` — see `transport::resolve_ssh_bin`), so the guard is held
        // for the WHOLE test body, not just the first spawn.
        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "dead.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["dead.invalid".into(), "good.invalid".into()],
            machine_id: Some("m1".into()),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "addr-rotation-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        let mut remote_link_messages: Vec<String> = Vec::new();
        let mut persisted: Option<(String, String)> = None;
        tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { subtype, detail })
                        if subtype == "remote_link" =>
                    {
                        remote_link_messages
                            .push(detail["message"].as_str().unwrap_or_default().to_string());
                    }
                    SessionEvent::PreferredHostChanged { machine_id, host } => {
                        persisted = Some((machine_id, host));
                        break; // the one signal this test is after
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("expected a rotation to good.invalid followed by a preferred-host persist signal");

        // Unset BEFORE the Stop (its `flightdeckd stop` over ssh reads `TOSSE_SSH_BIN` like
        // every spawn: it must not run this fake), released only once the actor is gone (let go
        // earlier, the Stop could run ANOTHER test's fake script).
        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(
            persisted,
            Some(("m1".to_string(), "good.invalid".to_string())),
            "the persist signal must name the machine and the WINNING address",
        );
        assert_eq!(
            remote_link_messages.iter().filter(|m| m.contains("Trying another address")).count(),
            1,
            "exactly one rotation notice, not one per failed attempt: {remote_link_messages:?}",
        );
        assert!(
            remote_link_messages.iter().any(|m| m.contains("good.invalid")),
            "the rotation notice must name the new address: {remote_link_messages:?}",
        );
        assert!(
            remote_link_messages.iter().any(|m| m.contains("Connection to the server lost")),
            "the existing generic outage notice must still fire: {remote_link_messages:?}",
        );
        assert!(
            remote_link_messages.iter().any(|m| m.contains("Reconnected")),
            "the winning candidate must still produce the normal 'Reconnected' notice: {remote_link_messages:?}",
        );
    }

    /// A6: a TERMINAL reconnect reason (here, `daemon_missing`, exit 127) must end the
    /// session exactly as it did before A6 — even with a SECOND candidate address
    /// recorded, rotation must never fire and `good.invalid` must never be dialed.
    /// Reuses `run_actor_stops_cleanly_when_the_remote_daemon_is_missing`'s fake
    /// script (every host gets the same "command not found" response).
    #[cfg(unix)]
    #[tokio::test]
    async fn run_actor_never_rotates_on_a_terminal_reconnect_reason() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = std::env::temp_dir().join(format!("tosse-no-rotate-terminal-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let script = dir.join("fake-ssh.sh");
        fs::write(
            &script,
            "#!/bin/sh\necho \"bash: flightdeckd: command not found\" 1>&2\nexit 127\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let env_guard = ENV_LOCK.lock().unwrap();
        std::env::set_var("TOSSE_SSH_BIN", &script);
        let mut cfg = SpawnConfig::new(dir.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "example.invalid".into(),
            port: 22,
            user: "agent".into(),
            identity_file: None,
            known_hosts_file: None,
            daemon_bin: "flightdeckd".into(),
            // A second candidate that WOULD be dialed if (incorrectly) rotated onto.
            addresses: vec!["example.invalid".into(), "good.invalid".into()],
            machine_id: Some("m1".into()),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "no-rotate-terminal-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        );
        let handle = handle.expect("fake ssh should spawn (it's a real, if tiny, process)");

        let mut remote_link_messages: Vec<String> = Vec::new();
        let mut process_exited_notices = 0;
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::Notice { subtype, detail }) = ev {
                    if subtype == "remote_link" {
                        remote_link_messages
                            .push(detail["message"].as_str().unwrap_or_default().to_string());
                    } else if subtype == "process_exited" {
                        process_exited_notices += 1;
                    }
                }
            }
        })
        .await
        .expect(
            "the actor must stop on its own (terminal reason) instead of ever considering rotation",
        );

        std::env::remove_var("TOSSE_SSH_BIN");
        handle.shutdown_and_wait_stopping().await.ok();
        drop(env_guard);
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(process_exited_notices, 1, "exactly one terminal notice, no reconnect loop");
        assert!(
            remote_link_messages.iter().all(|m| !m.contains("Trying another address")),
            "a terminal reason must never rotate, even with a second candidate available: {remote_link_messages:?}",
        );
    }

    /// Live M1 acceptance check (C9): spawning a REMOTE conversation with a title
    /// set must have the daemon record it as the conversation's AUTHORITATIVE title
    /// — verified the same way an operator would: `ssh … flightdeckd status` and
    /// look for it in the JSON. Full path: `SpawnConfig::conversation_title` →
    /// `build_remote_command`'s `--title=` → the daemon's `attach.rs::handle_conn`
    /// (`set_title_authoritative`, run BEFORE the `fd_attach` ack — see
    /// `transport::push_remote_title`'s doc) → `flightdeckd status`'s `title` field.
    /// A distinctive, uuid-suffixed title makes a raw substring match in the status
    /// JSON an unambiguous signal without needing to correlate rows by conversation
    /// id (the daemon mints its own on a cold start).
    ///
    /// Ignored by default: needs the flightdeck-m1 container up with fresh creds
    /// (this repo's `flightdeckd/live/m1/scripts/up.sh`), daemon >= 0.2.0. Run with:
    ///   cargo test -p tosse-code --lib -- --ignored spawn_with_a_title_sets_it_on_the_m1_daemon --nocapture
    #[tokio::test]
    #[ignore = "spawns real ssh + flightdeckd + remote claude (needs the flightdeck-m1 container, daemon >= 0.2.0)"]
    async fn spawn_with_a_title_sets_it_on_the_m1_daemon() {
        use std::time::Duration;
        let identity = std::env::var("TOSSE_M1_KEY").unwrap_or_else(|_| {
            format!("{}/.ssh/flightdeck_m0_ed25519", std::env::var("HOME").unwrap_or_default())
        });
        let title = format!("tosse-c9-live-test-{}", uuid::Uuid::new_v4());

        let mut cfg = SpawnConfig::new("/work/demo");
        cfg.model = Some("claude-haiku-4-5-20251001".into());
        cfg.permission_mode = Some("auto".into());
        cfg.conversation_title = Some(title.clone());
        cfg.remote = Some(transport::RemoteTarget {
            host: "127.0.0.1".into(),
            port: 2224,
            user: "agent".into(),
            identity_file: Some(identity.clone()),
            known_hosts_file: Some("/dev/null".into()),
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["127.0.0.1".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "live-title-test".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("remote spawn should start");

        handle
            .send_user_text("Reply with exactly the two words: hello world. Do not use any tools.")
            .await
            .expect("send should queue");

        let mut result_ok: Option<bool> = None;
        tokio::time::timeout(Duration::from_secs(60), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::TurnResult { is_error, .. }) = ev {
                    result_ok = Some(!is_error);
                    break;
                }
            }
        })
        .await
        .expect("the turn should complete within the deadline");
        assert_eq!(result_ok, Some(true), "expected a successful remote turn");

        handle.shutdown_and_wait_stopping().await.ok();

        // `ssh <dest> 'exec flightdeckd status'` — the same one-shot pattern
        // `transport::run_remote_stop` uses — read back the daemon's own view.
        let out = tokio::process::Command::new("ssh")
            .arg("-T")
            .arg("-p")
            .arg("2224")
            .arg("-o")
            .arg("BatchMode=yes")
            .arg("-o")
            .arg("ConnectTimeout=10")
            .arg("-o")
            .arg("StrictHostKeyChecking=accept-new")
            .arg("-o")
            .arg("UserKnownHostsFile=/dev/null")
            .arg("-i")
            .arg(&identity)
            .arg("-o")
            .arg("IdentitiesOnly=yes")
            .arg("agent@127.0.0.1")
            .arg("exec flightdeckd status")
            .output()
            .await
            .expect("ssh status should run");
        let status_json = String::from_utf8_lossy(&out.stdout);
        eprintln!("[live] flightdeckd status: {status_json}");
        assert!(
            status_json.contains(&title),
            "expected the daemon's status to carry the title '{title}' — got: {status_json}",
        );
    }

    /// Live M1 acceptance check, Mac side: "piloting a remote session from the
    /// Mac must survive a network cut". Full actor path: spawn a real remote
    /// session (ssh → flightdeckd → daemon-owned claude), start a slow tool
    /// turn, SIGKILL the ssh client mid-turn (the network cut), and assert the
    /// ACTOR reconnects by itself and the turn's result still arrives (the
    /// daemon kept the session alive and replayed what we missed).
    ///
    /// Ignored by default: needs the flightdeck-m1 container up with fresh creds
    /// (this repo's `flightdeckd/live/m1/scripts/up.sh`). Run with:
    ///   cargo test -p tosse-code --lib -- --ignored actor_survives_ssh_cut --nocapture
    #[tokio::test]
    #[ignore = "spawns real ssh + flightdeckd + remote claude (needs the flightdeck-m1 container)"]
    async fn actor_survives_ssh_cut_and_replays() {
        use std::time::Duration;
        let mut cfg = SpawnConfig::new("/work/demo");
        cfg.model = Some("claude-haiku-4-5-20251001".into());
        cfg.permission_mode = Some("auto".into());
        cfg.remote = Some(transport::RemoteTarget {
            host: "127.0.0.1".into(),
            port: 2224,
            user: "agent".into(),
            identity_file: Some(format!(
                "{}/.ssh/flightdeck_m0_ed25519",
                std::env::var("HOME").unwrap_or_default()
            )),
            known_hosts_file: Some("/dev/null".into()),
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["127.0.0.1".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "live-cut".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("remote spawn should start");

        handle
            .send_user_text(
                "Run: sleep 8 && echo CUT_SURVIVED. Then reply with exactly the single word DONE_ACTOR.",
            )
            .await
            .expect("send should queue");

        // Wait for evidence the turn is really streaming, then cut the link.
        tokio::time::timeout(Duration::from_secs(60), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::MessageStarted { .. })
                    | SessionEvent::Item(ConversationItem::TextDelta { .. }) => break,
                    _ => {}
                }
            }
        })
        .await
        .expect("the turn should start streaming");

        // The "network cut": kill the ssh client (the attach channel) hard.
        let killed = std::process::Command::new("pkill")
            .args(["-9", "-f", "2224.*flightdeckd.*attach"])
            .status()
            .expect("pkill should run");
        assert!(killed.success(), "expected to kill the live ssh attach client");

        // The actor must reconnect on its own and the turn must complete.
        let mut reconnected = false;
        let mut result: Option<bool> = None;
        tokio::time::timeout(Duration::from_secs(90), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { ref subtype, ref detail })
                        if subtype == "remote_link" =>
                    {
                        eprintln!("[live] remote_link: {detail}");
                        if detail.to_string().contains("Reconnected") {
                            reconnected = true;
                        }
                    }
                    SessionEvent::Item(ConversationItem::TurnResult { is_error, .. }) => {
                        result = Some(!is_error);
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("the cut turn should still complete after auto-reconnect");

        handle.shutdown_and_wait_stopping().await.ok();

        assert!(reconnected, "expected a 'Reconnected to the server.' notice");
        assert_eq!(result, Some(true), "the interrupted turn's result should arrive via replay");
    }

    /// A6 live acceptance check: a machine whose PREFERRED address is genuinely dead
    /// must still reach the m1 container, by rotating onto a second recorded
    /// candidate — `203.0.113.1` (TEST-NET-3, RFC 5737: guaranteed unroutable, never
    /// answers) FIRST, `127.0.0.1` (the real container) second. Full actor path, no
    /// faked ssh: the actor's own reconnect loop must fail against the dead address
    /// (`ConnectTimeout=10` per attempt — see `build_remote_command`'s ssh options),
    /// cross [`ADDRESS_ROTATION_THRESHOLD`], rotate, attach for real, persist the win,
    /// and still carry a normal turn to completion on the winning candidate.
    ///
    /// Ignored by default: needs the flightdeck-m1 container up with fresh creds
    /// (this repo's `flightdeckd/live/m1/scripts/up.sh`). Run with:
    ///   cargo test -p tosse-code --lib -- --ignored actor_rotates_to_a_live_address_on_the_m1_container --nocapture
    #[tokio::test]
    #[ignore = "spawns real ssh + flightdeckd + remote claude (needs the flightdeck-m1 container)"]
    async fn actor_rotates_to_a_live_address_on_the_m1_container() {
        use std::time::Duration;
        let mut cfg = SpawnConfig::new("/work/demo");
        cfg.model = Some("claude-haiku-4-5-20251001".into());
        cfg.permission_mode = Some("auto".into());
        cfg.remote = Some(transport::RemoteTarget {
            // The PREFERRED (first) address is the dead one on purpose — this is
            // what a stale `machines.host` looks like the morning after a server's
            // address changed.
            host: "203.0.113.1".into(),
            port: 2224,
            user: "agent".into(),
            identity_file: Some(
                std::env::var("TOSSE_M1_KEY").unwrap_or_else(|_| {
                    format!(
                        "{}/.ssh/flightdeck_m0_ed25519",
                        std::env::var("HOME").unwrap_or_default()
                    )
                }),
            ),
            known_hosts_file: Some("/dev/null".into()),
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["203.0.113.1".into(), "127.0.0.1".into()],
            machine_id: Some("live-m1".into()),
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "live-addr-rotation".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("remote spawn should start (it dials the dead address first, which forks fine)");

        // Phase 1: drain events until the actor has rotated onto the live candidate
        // AND attached for real — sending a turn any earlier (while the dead address
        // is still being dialed) would just be lost (no live channel yet to carry
        // it), which is not what this test is measuring. This phase alone already
        // proves the rotation notice, the persist signal, and the reconnect.
        let mut remote_link_messages: Vec<String> = Vec::new();
        let mut persisted: Option<(String, String)> = None;
        let mut reconnected = false;
        // Generous: `ConnectTimeout=10` per dead-address attempt, times up to
        // `ADDRESS_ROTATION_THRESHOLD` consecutive failures, plus backoff sleeps —
        // easily 30-40s before the FIRST good-address attempt even starts.
        tokio::time::timeout(Duration::from_secs(90), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { ref subtype, ref detail })
                        if subtype == "remote_link" =>
                    {
                        eprintln!("[live] remote_link: {detail}");
                        let msg = detail["message"].as_str().unwrap_or_default().to_string();
                        if msg.contains("Reconnected") {
                            reconnected = true;
                        }
                        remote_link_messages.push(msg);
                    }
                    SessionEvent::PreferredHostChanged { machine_id, host } => {
                        eprintln!("[live] preferred host persist signal: {machine_id} -> {host}");
                        persisted = Some((machine_id, host));
                    }
                    _ => {}
                }
                if reconnected && persisted.is_some() {
                    break;
                }
            }
        })
        .await
        .expect("the actor should rotate onto 127.0.0.1, attach, and persist the winning address");

        let rotation_notices: Vec<&String> =
            remote_link_messages.iter().filter(|m| m.contains("Trying another address")).collect();
        assert_eq!(
            rotation_notices.len(),
            1,
            "exactly one rotation notice, not one per failed attempt: {remote_link_messages:?}",
        );
        assert!(
            rotation_notices[0].contains("127.0.0.1"),
            "the rotation notice must name the winning address: {rotation_notices:?}",
        );
        assert_eq!(
            persisted,
            Some(("live-m1".to_string(), "127.0.0.1".to_string())),
            "the preferred-host persist signal must fire with the WINNING address",
        );

        // Phase 2: a plain post-rotation sanity turn (NOT a replay/dedup test —
        // nothing here disconnects or replays) — now that a real link exists on
        // the winning candidate, a normal turn must still go through cleanly
        // (exactly one result, no error), proving the rotation left the session
        // in a perfectly ordinary working state, not a half-attached one. The
        // actual replay/dedup invariant is exercised by
        // `actor_survives_stalled_link_and_replays` (D4).
        handle
            .send_user_text("Reply with exactly the word: PING. Nothing else, no tools.")
            .await
            .expect("send should queue now that a live channel exists");
        let mut result: Option<bool> = None;
        tokio::time::timeout(Duration::from_secs(60), async {
            while let Some(ev) = event_rx.recv().await {
                if let SessionEvent::Item(ConversationItem::TurnResult { is_error, .. }) = ev {
                    result = Some(!is_error);
                    break;
                }
            }
        })
        .await
        .expect("the turn on the winning candidate should complete normally");

        handle.shutdown_and_wait_stopping().await.ok();

        assert_eq!(result, Some(true), "the turn must complete normally on the live candidate");
    }

    /// PNG CRC-32 (ISO 3309 / ITU-T V.42) — the checksum every PNG chunk footer
    /// carries. Hand-rolled (no compression/image crate — this repo deliberately
    /// avoids pulling one in just for a lazily-decoded SVG icon; see `qrcode`'s own
    /// `default-features = false` comment in `Cargo.toml`) for
    /// [`noise_png`] alone.
    #[cfg(unix)]
    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xFFFF_FFFF;
        for &byte in data {
            crc ^= byte as u32;
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    /// The zlib stream footer's Adler-32 checksum of the UNCOMPRESSED payload
    /// (RFC 1950 §2.2), for [`noise_png`].
    #[cfg(unix)]
    fn adler32(data: &[u8]) -> u32 {
        let mut a: u32 = 1;
        let mut b: u32 = 0;
        for &byte in data {
            a = (a + byte as u32) % 65521;
            b = (b + a) % 65521;
        }
        (b << 16) | a
    }

    /// A structurally VALID but incompressible PNG (`w`×`h`, 8-bit truecolor, random
    /// noise) — the same technique and purpose as `flightdeckd/live/m1/tests/
    /// detach_test.py`'s `noise_png` (ported to Rust so the D4 live test below runs
    /// through OUR actor, not the raw protocol), just with the zlib/DEFLATE stream
    /// built as STORED (uncompressed) blocks (RFC 1951 §3.2.4) instead of calling a
    /// compression library: this repo has none in the tree, and stored blocks are
    /// exactly as valid to any PNG decoder — irrelevant here anyway, since random
    /// noise barely compresses. `seed` is a tiny xorshift64* PRNG state (no `rand`
    /// dependency needed either) so each of the 4 images in the burst differs.
    #[cfg(unix)]
    fn noise_png(w: u32, h: u32, seed: u64) -> Vec<u8> {
        let mut state = seed.max(1);
        let mut next_byte = move || -> u8 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state & 0xff) as u8
        };
        let mut raw = Vec::with_capacity((1 + w as usize * 3) * h as usize);
        for _ in 0..h {
            raw.push(0u8); // scanline filter type 0 ("None")
            for _ in 0..(w as usize * 3) {
                raw.push(next_byte());
            }
        }

        let mut zlib = vec![0x78u8, 0x01u8]; // zlib header: default window, no preset dict
        let mut offset = 0usize;
        loop {
            let remaining = raw.len() - offset;
            let block_len = remaining.min(65535);
            let is_final = offset + block_len >= raw.len();
            // BFINAL (bit 0) + BTYPE=00 stored (bits 1-2) + zero padding — a stored
            // block is always byte-aligned already, so this single byte IS the whole
            // (padded) block header.
            zlib.push(if is_final { 1 } else { 0 });
            let len = block_len as u16;
            zlib.extend_from_slice(&len.to_le_bytes());
            zlib.extend_from_slice(&(!len).to_le_bytes()); // NLEN: one's complement of LEN
            zlib.extend_from_slice(&raw[offset..offset + block_len]);
            offset += block_len;
            if is_final {
                break;
            }
        }
        zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

        let chunk = |typ: &[u8; 4], data: &[u8]| -> Vec<u8> {
            let mut c = Vec::with_capacity(8 + data.len() + 4);
            c.extend_from_slice(&(data.len() as u32).to_be_bytes());
            c.extend_from_slice(typ);
            c.extend_from_slice(data);
            let mut crc_input = Vec::with_capacity(4 + data.len());
            crc_input.extend_from_slice(typ);
            crc_input.extend_from_slice(data);
            c.extend_from_slice(&crc32(&crc_input).to_be_bytes());
            c
        };

        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&w.to_be_bytes());
        ihdr.extend_from_slice(&h.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit depth, color type 2 (truecolor)

        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(chunk(b"IHDR", &ihdr));
        png.extend(chunk(b"IDAT", &zlib));
        png.extend(chunk(b"IEND", b""));
        png
    }

    /// D4 live regression: the actor survives a link that goes STALLED-BUT-ALIVE
    /// (not a clean cut) — the end-to-end proof of D1 (daemon write timeout) + D2
    /// (this Mac's reconnect policy already treats `fd_detach{stalled}`/bare-EOF as
    /// reconnect-eligible) + the cursor math, driven through the REAL actor and a
    /// REAL `claude` turn instead of the raw protocol
    /// (`flightdeckd/live/m1/tests/detach_test.py`'s `scenario_d`, which this
    /// ports: same technique, same daemon, now proving OUR client survives it too).
    ///
    /// Flow: attach, start a turn that interleaves small `Bash echo`s with `Read`s of
    /// 4 incompressible ~3 MB PNGs (a small burst is not enough — the measured ssh
    /// path buffers ~2.2 MB before the daemon's write blocks at all), SIGSTOP the
    /// LOCAL ssh attach child (the link stalls but stays alive — unlike a kill, which
    /// the daemon sees as an immediate clean cut), wait for the turn to finish
    /// DAEMON-side (polled via a SEPARATE, unaffected `flightdeckd status` ssh call)
    /// plus the daemon's `ATTACH_WRITE_TIMEOUT` (20s, `flightdeckd/src/session.rs`),
    /// SIGCONT, then assert: the actor sees the stream END, reconnects and replays on
    /// its own, the turn completes with the correct final result, and NOTHING in the
    /// assembled transcript is duplicated, garbled, or missing (message ids / tool_use
    /// ids / the DONE marker).
    ///
    /// Ignored by default: needs the flightdeck-m1 container up with fresh creds
    /// (this repo's `flightdeckd/live/m1/scripts/up.sh`). Slow (uploads ~12 MB, pauses
    /// ~25s+). Run with:
    ///   cargo test -p tosse-code --lib -- --ignored actor_survives_stalled_link_and_replays --nocapture
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "spawns real ssh + flightdeckd + remote claude, SIGSTOPs the local ssh child for ~25-90s (needs the flightdeck-m1 container, not for CI)"]
    async fn actor_survives_stalled_link_and_replays() {
        use std::io::Write as _;
        use std::time::Duration;

        // The daemon's ATTACH_WRITE_TIMEOUT (flightdeckd/src/session.rs) — how long
        // it keeps trying to write to a stalled client before
        // dropping it. `+5` matches detach_test.py's own margin.
        const ATTACH_WRITE_TIMEOUT_SECS: u64 = 20;

        let key = std::env::var("TOSSE_M1_KEY").unwrap_or_else(|_| {
            format!("{}/.ssh/flightdeck_m0_ed25519", std::env::var("HOME").unwrap_or_default())
        });
        let ssh_flags: Vec<String> = [
            "-T", "-p", "2224", "-i", &key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o",
            "StrictHostKeyChecking=accept-new", "agent@127.0.0.1",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();

        // INSIDE the cwd (`/work/demo`), not `/tmp` (unlike detach_test.py, which
        // drives the raw protocol with no extra `claude` args and so never hits
        // this): our actor's `build_claude_args` always appends `--permission-mode
        // auto`, and a Read OUTSIDE the working directory still prompts for
        // approval under that mode (`SpawnConfig::add_dirs`/`--add-dir` would
        // widen it, but nothing populates that today — see the repo's own doc on
        // it) — confirmed live: the exact same scenario with a `/tmp` burst dir
        // left the daemon-side turn stuck on an unanswered `can_use_tool` this
        // test never answers, indefinitely `busy`.
        let burst_dir = format!("/work/demo/.tosse-scenario-d-{}", std::process::id());
        let mkdir = std::process::Command::new("ssh")
            .args(&ssh_flags)
            .arg(format!("mkdir -p {burst_dir}"))
            .status()
            .expect("ssh mkdir should run");
        assert!(mkdir.success(), "failed to create the burst dir on the container");

        // Upload 4 incompressible ~3 MB PNGs — comfortably over the ~2.2 MB measured
        // buffering threshold, interleaved below with small Bash echos.
        for i in 0..4u64 {
            let png = noise_png(1000, 1000, i + 1);
            let mut child = std::process::Command::new("ssh")
                .args(&ssh_flags)
                .arg(format!("cat > {burst_dir}/noise{i}.png"))
                .stdin(std::process::Stdio::piped())
                .spawn()
                .expect("ssh upload should spawn");
            child.stdin.take().unwrap().write_all(&png).expect("upload write should succeed");
            let status = child.wait().expect("ssh upload should exit");
            assert!(status.success(), "uploading noise{i}.png failed");
        }

        // Pre-mint the daemon-side conversation id (mirrors `ipc::commands::
        // spawn_session`'s idempotent-retry pattern) so this test can poll
        // `flightdeckd status` for THIS conversation specifically over a SEPARATE,
        // short-lived ssh call — unaffected by the one we're about to SIGSTOP.
        let conversation_id = uuid::Uuid::new_v4().to_string();

        let mut cfg = SpawnConfig::new("/work/demo");
        cfg.model = Some("claude-haiku-4-5-20251001".into());
        cfg.permission_mode = Some("auto".into());
        cfg.attach = Some(transport::AttachPoint {
            conversation: Some(conversation_id.clone()),
            epoch: None,
            cursor: 0,
            supports_skip: false,
            supports_recycle: false,
            supports_agent_tools: false,
            prior: None,
            existing_only: false,
        });
        cfg.remote = Some(transport::RemoteTarget {
            host: "127.0.0.1".into(),
            port: 2224,
            user: "agent".into(),
            identity_file: Some(key.clone()),
            known_hosts_file: Some("/dev/null".into()),
            daemon_bin: "flightdeckd".into(),
            addresses: vec!["127.0.0.1".into()],
            machine_id: None,
        });

        let (event_tx, mut event_rx) = mpsc::unbounded_channel();
        let handle = spawn_session(
            "live-stalled".to_string(),
            cfg,
            InitialControls::default(),
            Arc::new(ChannelEmitter { tx: event_tx }),
            Box::new(|| {}),
            None,
        )
        .expect("remote spawn should start");

        let steps: Vec<String> = (0..4u64)
            .flat_map(|i| {
                vec![format!("Bash: echo step-{}", 2 * i), format!("Read: {burst_dir}/noise{i}.png")]
            })
            .collect();
        let prompt = format!(
            "Do these steps strictly in order, ONE tool call per step, no commentary between \
             them:\n{}\nThen reply with exactly the single word DONE_D.",
            steps.iter().enumerate().map(|(n, s)| format!("{}. {s}", n + 1)).collect::<Vec<_>>().join("\n"),
        );
        handle.send_user_text(prompt).await.expect("send should queue");

        // Wait for evidence the burst is really streaming before pausing mid-flight.
        tokio::time::timeout(Duration::from_secs(60), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::MessageStarted { .. })
                    | SessionEvent::Item(ConversationItem::TextDelta { .. }) => break,
                    _ => {}
                }
            }
        })
        .await
        .expect("the burst turn should start streaming");

        // SIGSTOP the LOCAL ssh attach child: the link stalls but stays alive (TCP
        // up, zero window) — unlike a kill, which is a clean cut the daemon sees at
        // once. Guarded so a panic mid-pause can't leave the process stuck stopped
        // for the next run.
        struct SigcontGuard(String);
        impl Drop for SigcontGuard {
            fn drop(&mut self) {
                let _ = std::process::Command::new("pkill")
                    .args(["-CONT", "-f", &self.0])
                    .status();
            }
        }
        // Scoped to THIS test's own ssh attach child by its unique
        // `conversation_id` (present in the remote command line ssh execs,
        // `--conversation <uuid>` — see `build_remote_command`), not just
        // "2224.*flightdeckd.*attach": that looser pattern would also match a
        // DIFFERENT live test's attach child if run concurrently against the
        // same m1 container (the default multi-threaded test harness the repo
        // documents for `--ignored` runs), SIGSTOPping someone else's link too.
        let ssh_child_pattern = format!("2224.*flightdeckd.*attach.*{conversation_id}");
        let _sigcont_guard = SigcontGuard(ssh_child_pattern.clone());
        let stopped = std::process::Command::new("pkill")
            .args(["-STOP", "-f", &ssh_child_pattern])
            .status()
            .expect("pkill should run");
        assert!(stopped.success(), "expected to SIGSTOP the live ssh attach client");
        eprintln!("[live] ssh attach child SIGSTOPped mid-burst");

        // Let the whole burst land daemon-side (the daemon's write blocks once the
        // in-flight buffers are full and our client stops reading), polled over a
        // FRESH ssh call each time — unaffected by the paused one.
        let status_flags = ssh_flags.clone();
        let poll_deadline = std::time::Instant::now() + Duration::from_secs(300);
        loop {
            assert!(
                std::time::Instant::now() < poll_deadline,
                "burst turn did not finish daemon-side within 300s"
            );
            let out = std::process::Command::new("ssh")
                .args(&status_flags)
                .args(["flightdeckd", "status"])
                .output()
                .expect("status ssh call should run");
            if out.status.success() {
                if let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) {
                    let busy = v
                        .get("conversations")
                        .and_then(|c| c.as_array())
                        .and_then(|rows| {
                            rows.iter().find(|c| {
                                c.get("conversation").and_then(|x| x.as_str())
                                    == Some(conversation_id.as_str())
                            })
                        })
                        .and_then(|row| row.get("busy"))
                        .and_then(|b| b.as_bool());
                    if busy == Some(false) {
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
        eprintln!(
            "[live] burst turn finished daemon-side; waiting {}s more (ATTACH_WRITE_TIMEOUT + margin)",
            ATTACH_WRITE_TIMEOUT_SECS + 5
        );
        tokio::time::sleep(Duration::from_secs(ATTACH_WRITE_TIMEOUT_SECS + 5)).await;

        // SIGCONT and let the actor's own reconnect take over from here.
        let resumed = std::process::Command::new("pkill")
            .args(["-CONT", "-f", &ssh_child_pattern])
            .status()
            .expect("pkill should run");
        assert!(resumed.success(), "expected to SIGCONT the stalled ssh client");
        eprintln!("[live] ssh attach child SIGCONTed");

        // The actor must reconnect on its own, replay, and the turn must complete —
        // with NO duplicated, garbled, or missing message. `phase` tags every item
        // with which transport delivered it (diagnostic only): 0 = the ORIGINAL
        // (pre-pause) transport, still draining whatever the daemon buffered while
        // paused, right up to EOF; 1+ = after the actor's own reconnect(s).
        let mut phase: u32 = 0;
        let mut reconnected = false;
        let mut message_ids: Vec<(u32, String)> = Vec::new();
        let mut tool_use_ids: Vec<(u32, String)> = Vec::new();
        let mut done_seen = false;
        let mut result: Option<bool> = None;
        let t0 = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(120), async {
            while let Some(ev) = event_rx.recv().await {
                match ev {
                    SessionEvent::Item(ConversationItem::Notice { ref subtype, ref detail })
                        if subtype == "remote_link" =>
                    {
                        eprintln!("[live +{:>5.1}s] remote_link: {detail}", t0.elapsed().as_secs_f32());
                        let msg = detail["message"].as_str().unwrap_or_default();
                        if msg.contains("Reconnected") {
                            reconnected = true;
                        }
                        if msg.contains("lost") {
                            phase += 1;
                        }
                    }
                    SessionEvent::Item(ConversationItem::AssistantMessage { ref id, ref blocks, .. }) => {
                        eprintln!("[live +{:>5.1}s] phase {phase} AssistantMessage {id}", t0.elapsed().as_secs_f32());
                        message_ids.push((phase, id.clone()));
                        for b in blocks {
                            if let crate::supervisor::model::NormalizedBlock::Text { text } = b {
                                if text.contains("DONE_D") {
                                    done_seen = true;
                                }
                            }
                        }
                    }
                    SessionEvent::Item(ConversationItem::TextDelta { ref text, .. }) if text.contains("DONE_D") => {
                        done_seen = true;
                    }
                    SessionEvent::Item(ConversationItem::ToolResult { ref tool_use_id, .. }) => {
                        eprintln!(
                            "[live +{:>5.1}s] phase {phase} ToolResult {tool_use_id}",
                            t0.elapsed().as_secs_f32()
                        );
                        tool_use_ids.push((phase, tool_use_id.clone()));
                    }
                    SessionEvent::Item(ConversationItem::TurnResult { is_error, .. }) => {
                        eprintln!("[live +{:>5.1}s] TurnResult is_error={is_error}", t0.elapsed().as_secs_f32());
                        result = Some(!is_error);
                        break;
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("the stalled turn should still complete after auto-reconnect + replay");

        drop(_sigcont_guard); // already resumed above; this is now a harmless no-op CONT

        let _ = std::process::Command::new("ssh")
            .args(&ssh_flags)
            .arg(format!("rm -rf {burst_dir}"))
            .status();
        let _ = std::process::Command::new("ssh")
            .args(&ssh_flags)
            .args(["flightdeckd", "stop", "--conversation", &conversation_id])
            .status();
        handle.shutdown_and_wait_stopping().await.ok();

        assert!(reconnected, "expected a 'Reconnected to the server.' notice after SIGCONT");
        assert_eq!(result, Some(true), "the stalled turn's result should arrive via replay");
        assert!(done_seen, "the DONE_D reply should be present in the replayed transcript");
        // `phase` must actually straddle the pause: some items delivered live
        // BEFORE it (phase 0), some only via replay AFTER reconnect (phase 1+).
        // Without this, the assertions below would pass identically whether the
        // SIGSTOP genuinely interrupted mid-burst or the whole thing streamed
        // live before the pause ever took effect (or vice versa) — the exact
        // failure mode this test exists to rule out.
        assert!(
            message_ids.iter().any(|(p, _)| *p == 0),
            "nothing was delivered live before the pause — the SIGSTOP didn't land \
             mid-burst: {message_ids:?}",
        );
        assert!(
            tool_use_ids.iter().any(|(p, _)| *p >= 1),
            "nothing was delivered via replay after reconnect — the pause never \
             actually interrupted the stream: {tool_use_ids:?}",
        );

        // `AssistantMessage` is a RECONCILING update, not an append-only event — its
        // doc comment is explicit: "carries the SAME id as the streamed
        // `message_start` — the UI reconciles". Confirmed live: a message with one
        // `tool_use` block legitimately arrives as `AssistantMessage` twice back to
        // back, WITHIN THE SAME phase (once as its content block completes, once at
        // `message_stop`), even with NO reconnect involved. That is a normal
        // "redraw with the same id", not a replay bug — the invariant D4 actually
        // cares about is that no id repeats beyond that normal double-fire: group
        // ADJACENT, SAME-PHASE runs of the same id (`dedup_by` alone is not enough —
        // it ignores `phase`, so a genuine replay duplicate that happens to land
        // right next to the message's own normal double-fire would be silently
        // swallowed with it), cap every such run at 2, THEN the collapsed ids must
        // already be globally unique (a same id split across two DIFFERENT phases,
        // or a same-phase run longer than 2, is exactly what a cursor/replay bug
        // would look like).
        let mut coalesced_groups: Vec<(u32, String, usize)> = Vec::new();
        for (phase, id) in &message_ids {
            match coalesced_groups.last_mut() {
                Some(last) if last.0 == *phase && &last.1 == id => last.2 += 1,
                _ => coalesced_groups.push((*phase, id.clone(), 1)),
            }
        }
        for (phase, id, run_len) in &coalesced_groups {
            assert!(
                *run_len <= 2,
                "assistant message {id} repeated {run_len} times back-to-back within \
                 phase {phase} — expected at most the normal content-block/message_stop \
                 double-fire: {message_ids:?}",
            );
        }
        let mut sorted_ids: Vec<&String> = coalesced_groups.iter().map(|(_, id, _)| id).collect();
        sorted_ids.sort();
        let coalesced_count = sorted_ids.len();
        sorted_ids.dedup();
        assert_eq!(
            sorted_ids.len(),
            coalesced_count,
            "an assistant message id reappeared across a phase boundary (or a distinct \
             same-phase run) — a genuine replay duplicate, not just a reconciling redraw \
             (phase, id): {message_ids:?}",
        );
        // `ToolResult` has no such reconciling redraw (one-shot, unlike
        // `AssistantMessage`) — every id must be unique outright.
        let mut dedup_tools: Vec<&String> = tool_use_ids.iter().map(|(_, id)| id).collect();
        dedup_tools.sort();
        dedup_tools.dedup();
        assert_eq!(
            dedup_tools.len(),
            tool_use_ids.len(),
            "no tool_use_id should be delivered twice (phase, id): {tool_use_ids:?}",
        );
        // 4 Bash echos + 4 Reads = 8 tool results expected in a clean, non-garbled run.
        assert_eq!(
            tool_use_ids.len(),
            8,
            "expected exactly 8 tool results (4 Bash + 4 Read), none missing/duplicated: \
             {tool_use_ids:?}",
        );
    }

    // ========================================================================
    // Live remote-link tests (CRM `c9bf1482`) — the real ssh binary, against
    // either a genuinely unreachable address (no Docker needed) or a throwaway
    // local Docker fixture (`flightdeckd/live/bootstrap-fixtures/fixture.sh`).
    // NEVER a real paired server. `cargo test --lib -- --ignored --nocapture`.
    //
    // These deliberately do NOT set `$TOSSE_SSH_BIN` — the whole point is
    // exercising the REAL `ssh` client's real stderr wording end to end, not a
    // fake-ssh script (see the deterministic `run_actor_*` tests above for that).
    // ========================================================================
    mod live_remote {
        use super::*;
        use std::path::PathBuf;

        /// A SEPARATE lock from `bootstrap::{connect,orchestrator}`'s own
        /// same-named statics — neither module has a place to put shared
        /// test-only fixture infra today (see their own docs for the same
        /// reasoning), so each keeps its own copy of the handful of helpers
        /// below.
        static LIVE_FIXTURE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

        /// Same helper as `bootstrap::{connect,orchestrator}`'s own copies.
        fn flightdeckd_crate_dir() -> PathBuf {
            if let Ok(p) = std::env::var("FLIGHTDECKD_CRATE_DIR") {
                return PathBuf::from(p);
            }
            let mut dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            loop {
                let candidate = dir.join("flightdeckd");
                if candidate.join("live/bootstrap-fixtures").is_dir() {
                    return candidate;
                }
                if !dir.pop() {
                    panic!(
                        "could not locate the flightdeckd crate as an ancestor of {} \
                         — it should live at <repo root>/flightdeckd, or set FLIGHTDECKD_CRATE_DIR",
                        env!("CARGO_MANIFEST_DIR")
                    );
                }
            }
        }

        fn fixture_up(letter: &str) {
            let script = flightdeckd_crate_dir().join("live/bootstrap-fixtures/fixture.sh");
            let out = std::process::Command::new("bash")
                .arg(&script)
                .args(["up", letter])
                .output()
                .unwrap_or_else(|e| panic!("could not run {}: {e}", script.display()));
            assert!(
                out.status.success(),
                "fixture.sh up {letter} failed:\nstdout: {}\nstderr: {}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
        }

        const FIXTURE_A_PORT: u16 = 2231;
        const FIXTURE_A_USER: &str = "deploy";
        const FIXTURE_B_PORT: u16 = 2232;
        const FIXTURE_B_USER: &str = "root";
        const FIXTURE_B_PASSWORD: &str = "root-pw";

        struct ThrowawayKey {
            dir: PathBuf,
            private: PathBuf,
            public: String,
        }
        impl ThrowawayKey {
            fn generate(tag: &str) -> Self {
                let dir = std::env::temp_dir().join(format!("tosse-c9bf1482-live-{tag}-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir(&dir).expect("scratch dir for the throwaway key");
                let private = dir.join("id_ed25519");
                let out = std::process::Command::new("ssh-keygen")
                    .args(["-t", "ed25519", "-f"])
                    .arg(&private)
                    .args(["-N", "", "-C", "tosse-c9bf1482-live-test"])
                    .output()
                    .expect("ssh-keygen must be available");
                assert!(out.status.success(), "ssh-keygen failed: {}", String::from_utf8_lossy(&out.stderr));
                let public = std::fs::read_to_string(dir.join("id_ed25519.pub")).expect("read the generated pubkey");
                Self { dir, private, public: public.trim().to_string() }
            }
            fn path(&self) -> &str {
                self.private.to_str().expect("throwaway key path must be UTF-8")
            }
        }
        impl Drop for ThrowawayKey {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.dir);
            }
        }

        struct ScratchKnownHosts(PathBuf);
        impl ScratchKnownHosts {
            fn new(tag: &str) -> Self {
                let path =
                    std::env::temp_dir().join(format!("tosse-c9bf1482-known-hosts-{tag}-{}", uuid::Uuid::new_v4()));
                std::fs::write(&path, "").expect("scratch known_hosts");
                Self(path)
            }
            fn path(&self) -> &str {
                self.0.to_str().expect("scratch known_hosts path must be UTF-8")
            }
        }
        impl Drop for ScratchKnownHosts {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(&self.0);
            }
        }

        fn fixture_machine(id: &str, port: u16, user: &str, key: &ThrowawayKey) -> crate::store::MachineRecord {
            crate::store::MachineRecord {
                id: id.to_string(),
                label: format!("live-test-{id}"),
                host: "127.0.0.1".to_string(),
                port,
                user: user.to_string(),
                identity_file: Some(key.path().to_string()),
                added_at: 0,
                addresses: Vec::new(),
                daemon_mac_id: None,
                daemon_relay_url: None,
                daemon_label: None,
                phone_provisioned_at: None,
            }
        }

        /// THE INCIDENT (CRM `c9bf1482`), through the app's REAL remote
        /// transport/`run_actor`: a genuinely wrong throwaway keypair (NEVER
        /// installed on the fixture) against a REAL `sshd` — the spec's own
        /// accepted variant of "install then remove the key", since ssh itself
        /// refuses the connection before the remote command is ever exec'd, so
        /// whether `flightdeckd` is even installed on the target fixture makes
        /// no difference to this path. Proves the REAL OpenSSH client's exact
        /// stderr wording (`Permission denied (publickey,password).`)
        /// classifies through `ssh_link::classify_transport_close` exactly like
        /// the fake-ssh unit tests above assume, that `push_ssh_destination`/
        /// `LC_ALL=C` do not somehow change that wording, and — checked against
        /// the fixture's OWN sshd log, not just this process's own bookkeeping —
        /// that the loop genuinely never retries against the real server.
        #[tokio::test]
        #[ignore = "needs Docker (colima start) + the in-repo flightdeckd/live/bootstrap-fixtures"]
        async fn live_key_refused_via_real_sshd_blocks_the_link_and_never_retries() {
            let _guard = LIVE_FIXTURE_LOCK.lock().await;
            fixture_up("a");
            let key = ThrowawayKey::generate("key-refused"); // deliberately NEVER installed
            let kh = ScratchKnownHosts::new("key-refused");

            let mut cfg = SpawnConfig::new(std::env::temp_dir());
            cfg.remote = Some(transport::RemoteTarget {
                host: "127.0.0.1".into(),
                port: FIXTURE_A_PORT,
                user: FIXTURE_A_USER.into(),
                identity_file: Some(key.path().to_string()),
                known_hosts_file: Some(kh.path().to_string()),
                daemon_bin: "flightdeckd".into(),
                addresses: vec!["127.0.0.1".into()],
                machine_id: Some("live-key-refused".into()),
            });

            let (event_tx, mut event_rx) = mpsc::unbounded_channel();
            let handle = spawn_session(
                "live-key-refused-test".to_string(),
                cfg,
                InitialControls::default(),
                Arc::new(ChannelEmitter { tx: event_tx }),
                Box::new(|| {}),
                None,
            )
            .expect("spawning the real ssh client must succeed even though auth will fail");

            // Queue a message right away: the outbound channel accepts it
            // regardless of whether the real ssh handshake has completed yet —
            // same reasoning as the fake-ssh
            // `run_actor_flags_an_undelivered_message_...` test above.
            handle
                .send_user_text("hello while the real handshake is in flight")
                .await
                .expect("the outbound channel is alive at this point");

            let mut remote_link_blocked_count = 0u32;
            let mut send_failed_count = 0u32;
            let mut ended_state: Option<SessionStatePayload> = None;
            tokio::time::timeout(std::time::Duration::from_secs(30), async {
                while let Some(ev) = event_rx.recv().await {
                    match ev {
                        SessionEvent::Item(ConversationItem::Notice { subtype, .. })
                            if subtype == "remote_link_blocked" =>
                        {
                            remote_link_blocked_count += 1;
                        }
                        SessionEvent::Item(ConversationItem::Notice { subtype, .. }) if subtype == "send_failed" => {
                            send_failed_count += 1;
                        }
                        SessionEvent::State(s) if s.ended => {
                            ended_state = Some(s);
                        }
                        _ => {}
                    }
                }
            })
            .await
            .expect("the actor must stop on its own against a real sshd that refuses this key");

            handle.shutdown_and_wait_stopping().await.ok();

            assert_eq!(remote_link_blocked_count, 1, "expected exactly one remote_link_blocked notice");
            assert_eq!(
                send_failed_count, 1,
                "the message genuinely in flight must be flagged undelivered exactly once",
            );
            let ended = ended_state.expect("expected a terminal state event (ended == true)");
            assert!(!ended.busy, "busy must be force-cleared");
            assert_eq!(ended.link, None, "link must be cleared by set_ended");

            // Bounded wait, then check the fixture's OWN sshd log: exactly one
            // failed auth attempt for this user — proof the loop genuinely never
            // retried against the real server, not just that this process
            // stopped emitting events.
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            let log = std::process::Command::new("docker")
                .args(["exec", "fd-fixture-a", "journalctl", "-u", "ssh", "--no-pager", "-o", "cat"])
                .output()
                .expect("docker exec must be available");
            let attempts = String::from_utf8_lossy(&log.stdout)
                .lines()
                .filter(|l| l.contains("authenticating user") && l.contains(FIXTURE_A_USER))
                .count();
            assert_eq!(
                attempts, 1,
                "the fixture's sshd log must show exactly one connection attempt, never a retry loop: {}",
                String::from_utf8_lossy(&log.stdout),
            );
        }

        /// The `Unreachable` bucket via REAL network conditions (no Docker
        /// needed) — a closed local port ("Connection refused") and an
        /// unresolvable hostname ("Could not resolve hostname"), both
        /// live-verified in the spec this implements. Both must stay
        /// non-terminal — `link` reflects `Connecting`/`Reconnecting`, never
        /// `remote_link_blocked` — while the loop keeps retrying (driven for a
        /// bounded window here and then shut down; the fake-ssh
        /// `run_actor_keeps_retrying_forever_...` unit test above already
        /// proves the "forever" part deterministically).
        #[tokio::test]
        #[ignore = "spawns the real ssh binary against local/DNS addresses"]
        async fn live_unreachable_classification_via_real_network() {
            for (label, host, port) in [
                ("closed local port", "127.0.0.1", 1u16),
                ("unresolvable host", "does-not-exist.invalid", 22u16),
            ] {
                let mut cfg = SpawnConfig::new(std::env::temp_dir());
                cfg.remote = Some(transport::RemoteTarget {
                    host: host.into(),
                    port,
                    user: "nobody".into(),
                    identity_file: None,
                    known_hosts_file: None,
                    daemon_bin: "flightdeckd".into(),
                    addresses: vec![host.into()],
                    machine_id: None,
                });

                let (event_tx, mut event_rx) = mpsc::unbounded_channel();
                let handle = spawn_session(
                    format!("live-unreachable-{label}"),
                    cfg,
                    InitialControls::default(),
                    Arc::new(ChannelEmitter { tx: event_tx }),
                    Box::new(|| {}),
                    None,
                )
                .expect("spawning ssh itself must succeed even though the connection will fail");

                let mut saw_non_terminal_link = false;
                // Blocker (review finding): `run_actor` emits its FIRST `Connecting`
                // state synchronously at actor startup (`set_link_connecting()`),
                // BEFORE `ssh` has even been spawned — that event proves nothing
                // about classification. A real classified attempt only produces the
                // NEXT non-terminal link event, emitted after the spawned `ssh`
                // process has actually closed and `ssh_link::classify_transport_close`
                // has run on its exit code/stderr (see the ordering in `run_actor`:
                // the classify call precedes every `core.set_link` in the reconnect
                // path). So this must wait for a SECOND such event — breaking on the
                // first one (the old bug) would pass this test vacuously even with
                // classification completely broken, which is exactly what it is here
                // to catch.
                let mut non_terminal_link_events = 0u32;
                let mut remote_link_blocked = false;
                tokio::time::timeout(std::time::Duration::from_secs(20), async {
                    while let Some(ev) = event_rx.recv().await {
                        match ev {
                            SessionEvent::State(s) => {
                                if matches!(
                                    s.link,
                                    Some(RemoteLinkState { .. })
                                ) {
                                    saw_non_terminal_link = true;
                                    non_terminal_link_events += 1;
                                }
                            }
                            SessionEvent::Item(ConversationItem::Notice { subtype, .. })
                                if subtype == "remote_link_blocked" =>
                            {
                                remote_link_blocked = true;
                            }
                            _ => {}
                        }
                        // Stop as soon as either outcome has REAL evidence: a second
                        // non-terminal link event (proof a classified attempt
                        // happened and stayed non-terminal), or the regression this
                        // test guards against actually firing.
                        if non_terminal_link_events >= 2 || remote_link_blocked {
                            break;
                        }
                    }
                })
                .await
                .unwrap_or_else(|_| {
                    panic!(
                        "[{label}] expected a SECOND Connecting/Reconnecting link state \
                         (proof a real classified ssh attempt happened, not just the actor's \
                         pre-connection startup state)"
                    )
                });

                handle.shutdown_and_wait_stopping().await.ok();
                assert!(saw_non_terminal_link, "[{label}] expected the link to reflect a non-terminal retry state");
                assert!(
                    non_terminal_link_events >= 2,
                    "[{label}] expected at least two non-terminal link events (the startup one, then one \
                     following a real classified ssh failure) — got {non_terminal_link_events}",
                );
                assert!(
                    !remote_link_blocked,
                    "[{label}] an Unreachable classification must NEVER emit the terminal notice",
                );
            }
        }

        /// Host-key-changed via a REAL fixture whose host key genuinely
        /// regenerates — same fixture-mutation technique as
        /// `bootstrap::connect`'s own
        /// `live_host_key_change_is_detected_then_recoverable_via_forget_host_key`
        /// — but driving BOTH `diagnose()` (the Settings-panel path) and
        /// `run_actor` (the live-session path) against the SAME stale,
        /// app-dedicated known_hosts file, proving neither one silently
        /// auto-trusts the new identity (the whole point of pinning it at all):
        /// `StrictHostKeyChecking=accept-new` only auto-trusts a host NEVER
        /// seen before, never one that changed.
        #[tokio::test]
        #[ignore = "needs Docker (colima start) + the in-repo flightdeckd/live/bootstrap-fixtures"]
        async fn live_host_key_changed_blocks_diagnose_and_run_actor_without_ever_auto_trusting() {
            use crate::bootstrap::connect;
            use crate::bootstrap::orchestrator::{self, DiagnosisState};

            let _guard = LIVE_FIXTURE_LOCK.lock().await;
            fixture_up("b");
            let key = ThrowawayKey::generate("host-key-changed");
            let kh = ScratchKnownHosts::new("host-key-changed");
            let target =
                connect::BootstrapTarget { host: "127.0.0.1".to_string(), port: FIXTURE_B_PORT, user: FIXTURE_B_USER.to_string() };

            // Pin the fixture's REAL host key into this Mac's own dedicated
            // known_hosts, exactly like a real pairing.
            let first = connect::install_key(&target, FIXTURE_B_PASSWORD, key.path(), &key.public, kh.path())
                .await
                .expect("the first connection must pin the fixture's real host key");
            assert_eq!(first, connect::KeyInstallOutcome::Installed);
            let fingerprint_before = connect::read_pinned_fingerprint(kh.path(), &target.host, target.port)
                .await
                .expect("a fingerprint must be pinned after a successful connection");

            let machine = fixture_machine("live-hostkey-changed", FIXTURE_B_PORT, FIXTURE_B_USER, &key);
            let before = orchestrator::diagnose(&machine, Some(kh.path())).await;
            assert!(before.reachable, "{before:?}");
            assert_eq!(before.link_issue, None, "{before:?}");

            // Genuinely regenerate the container's host key from the outside —
            // same technique as `connect.rs`'s own live test.
            let regen = std::process::Command::new("docker")
                .args([
                    "exec",
                    "fd-fixture-b",
                    "sh",
                    "-c",
                    "rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null 2>&1 && systemctl restart ssh",
                ])
                .output()
                .expect("docker exec must be available");
            assert!(
                regen.status.success(),
                "regenerating the host key failed: {}",
                String::from_utf8_lossy(&regen.stderr)
            );

            // (1) `diagnose()` — the Settings-panel path.
            let after = orchestrator::diagnose(&machine, Some(kh.path())).await;
            assert!(!after.reachable, "{after:?}");
            assert_eq!(after.link_issue, Some(ssh_link::SshLinkIssue::HostKeyChanged), "{after:?}");
            assert_eq!(
                after.state,
                DiagnosisState::Failed {
                    reason: format!("this server's identity has changed since this {MACHINE} last connected to it")
                },
                "{after:?}",
            );

            // (2) `run_actor` — the live-session path, same stale known_hosts.
            let mut cfg = SpawnConfig::new(std::env::temp_dir());
            cfg.remote = Some(transport::RemoteTarget {
                host: "127.0.0.1".into(),
                port: FIXTURE_B_PORT,
                user: FIXTURE_B_USER.into(),
                identity_file: Some(key.path().to_string()),
                known_hosts_file: Some(kh.path().to_string()),
                daemon_bin: "flightdeckd".into(),
                addresses: vec!["127.0.0.1".into()],
                machine_id: Some("live-hostkey-changed".into()),
            });

            let (event_tx, mut event_rx) = mpsc::unbounded_channel();
            let handle = spawn_session(
                "live-hostkey-changed-test".to_string(),
                cfg,
                InitialControls::default(),
                Arc::new(ChannelEmitter { tx: event_tx }),
                Box::new(|| {}),
                None,
            )
            .expect("spawning the real ssh client must succeed even though the host key check will fail");

            let mut remote_link_blocked_count = 0u32;
            let mut ended_state: Option<SessionStatePayload> = None;
            tokio::time::timeout(std::time::Duration::from_secs(30), async {
                while let Some(ev) = event_rx.recv().await {
                    match ev {
                        SessionEvent::Item(ConversationItem::Notice { subtype, detail })
                            if subtype == "remote_link_blocked" =>
                        {
                            remote_link_blocked_count += 1;
                            assert_eq!(detail["reason"].as_str(), Some("ssh_host_key_changed"), "{detail:?}");
                        }
                        SessionEvent::State(s) if s.ended => {
                            ended_state = Some(s);
                        }
                        _ => {}
                    }
                }
            })
            .await
            .expect("the actor must stop on its own against a genuinely changed host key");

            handle.shutdown_and_wait_stopping().await.ok();

            assert_eq!(remote_link_blocked_count, 1);
            let ended = ended_state.expect("expected a terminal state event (ended == true)");
            assert!(!ended.busy);
            assert_eq!(ended.link, None);

            // Never auto-trusted: the OLD fingerprint must still be the one
            // pinned — `run_actor`'s own ssh invocation must never silently
            // re-pin a changed identity, exactly like `install_key`'s own
            // reconnect above never did.
            let fingerprint_after = connect::read_pinned_fingerprint(kh.path(), &target.host, target.port)
                .await
                .expect("the stale fingerprint must still be pinned — never silently overwritten");
            assert_eq!(
                fingerprint_after, fingerprint_before,
                "run_actor must NEVER auto-trust a changed host identity",
            );
        }
    }
}
