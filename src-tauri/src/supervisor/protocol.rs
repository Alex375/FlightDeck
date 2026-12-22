//! Wire types for the Claude Code stream-json protocol (CLI v2.1.178).
//!
//! Clean-room model of the messages the `claude` binary emits on stdout when
//! driven in persistent bidirectional `stream-json` mode. Derived from the spec
//! at `docs/claude-code-protocol.md` and validated against the checked-in ground
//! truth fixture (`fixtures/capture_text.jsonl`).
//!
//! Scope note (subtask 1 = transport): this module only needs to *classify and
//! deserialize* inbound lines without losing data. The top-level [`CliMessage`]
//! enum is modeled fully; payloads that belong to later layers are kept as
//! [`serde_json::Value`] on purpose:
//!   - the control-channel bodies (`control_request` / `control_response`) get
//!     typed in subtask 2 (control channel),
//!   - the assistant/user content blocks and stream-event deltas get assembled
//!     in subtask 3 (IPC / assembler).
//!
//! Every variant tolerates unknown fields (serde ignores them by default) and
//! every `#[serde(tag = ...)]` enum has an `Unknown` catch-all, so a future CLI
//! build never makes the reader drop a whole line.

use serde::Deserialize;
use serde_json::Value;

/// A single top-level JSON-lines message emitted by the `claude` binary on
/// stdout. Discriminated by the `"type"` field.
///
/// `tool_use` / `tool_result` are intentionally absent: per the protocol they
/// are *content blocks* inside an `assistant` / `user` message, never top-level
/// message types.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CliMessage {
    /// Session lifecycle (`init`, `status`, …).
    System(SystemMsg),
    /// An assembled assistant message (carries usage / model / tool-input
    /// snapshots; the authoritative `stop_reason` & final usage come from the
    /// `stream_event{message_delta}` and `result` lines — see spec §3.6).
    Assistant(AssistantMsg),
    /// A user turn echo, or — more importantly — the delivery vehicle for a
    /// `tool_result` content block.
    User(UserMsg),
    /// End-of-turn summary (cost, usage, duration, denials).
    Result(ResultMsg),
    /// Incremental SSE delta (only emitted with `--include-partial-messages`).
    StreamEvent(StreamEventMsg),
    /// Rate-limit status snapshot.
    RateLimitEvent(RateLimitMsg),
    /// The predicted next user prompt (the terminal's "prompt suggestion"), emitted a
    /// few seconds AFTER a turn's `result` — and only when `initialize.promptSuggestions`
    /// opted in. Verified live against 2.1.286. The binary stays silent whenever the next
    /// step isn't obvious, so most turns produce none.
    PromptSuggestion(PromptSuggestionMsg),
    /// The conversation was thrown away and goes on empty, under another session id: `/clear`
    /// (`trigger:"clear"`), a plan approved with the context cleared… Live on 2.1.354.
    ConversationReset {
        #[serde(default, deserialize_with = "lenient")]
        uuid: Option<String>,
    },
    /// Control channel — typed in subtask 2; kept raw here.
    ControlRequest(Value),
    /// Control channel — typed in subtask 2; kept raw here.
    ControlResponse(Value),
    /// Abort an in-flight inbound control request we are answering.
    ControlCancelRequest {
        request_id: String,
    },
    /// Housekeeping heartbeat — consume, never reply.
    KeepAlive,
    /// Housekeeping transcript mirror — consume.
    TranscriptMirror(Value),
    /// flightdeckd handshake: first line of every remote attach stream. Carries
    /// the daemon-side conversation id, the claude-process epoch and where the
    /// replay starts — the session actor's reconnect state. Never emitted by
    /// `claude` itself; local sessions never see it.
    FdAttach(FdAttachMsg),
    /// flightdeckd goodbye: the daemon is closing this attach stream. The
    /// `reason` decides whether the actor may auto-reconnect: `"stalled"` is
    /// the ONLY reconnect-eligible reason — `"replaced"`, `"stopped"`,
    /// `"exited"`, `"error"` and any other/unknown reason all mean NO. See
    /// `session.rs::reconnect_policy_for_reason`, the single table this is
    /// decided by (keep this comment in sync with it).
    FdDetach(FdDetachMsg),
    /// flightdeckd reattach-replay compaction (D6, daemon >= 0.2.0, opt-in via
    /// `flightdeckd attach --supports-skip`): the daemon replaces a run of
    /// replayable lines that are already COMPLETE in its ring with this one frame
    /// instead of re-streaming them verbatim — an INCLUSIVE `[from, to]` range of
    /// replayable seqs. Only ever sent to a client that asked for it. Never
    /// forwarded past `transport::reader_loop`, which folds it straight into the
    /// connection's replayable-line bookkeeping (`Transport::lines_seen`) — see
    /// that module's `apply_fd_skip`.
    FdSkip(FdSkipMsg),
    /// NOT a wire message: the in-band marker `transport::reader_loop` inserts right after
    /// the LAST line of a reattach replay — the `fd_attach.seq − fd_attach.replay_from`
    /// replayable lines (an `fd_skip` range counting for every line it stands for, and so does
    /// a line too long to read, dropped) the daemon pushes between its `fd_attach` and the live
    /// tail. Everything the session actor reads
    /// between an `FdAttach` and this marker is HISTORY re-delivered, not activity happening
    /// now — see `session.rs::run_actor`. Never sent for an empty replay (the actor resolves
    /// that one at `FdAttach` itself), never deserialized (`skip`: a line naming this type
    /// falls through to [`Self::Unknown`] like any other unmodeled `"type"`).
    #[serde(skip)]
    FdReplayEnd,
    /// NOT a wire message: the in-band marker `transport::reader_loop` inserts inside a reattach
    /// replay of the daemon's whole history, right behind the line where an EARLIER actor of
    /// the same conversation (in this app run) stopped receiving that same process's stream
    /// (`transport::PriorView`): the replayed lines after it are still history to this actor,
    /// but NEWS to the front — they happened while no actor watched. Never sent when no such
    /// actor ran, nor for a replay of another process. Never deserialized, like
    /// [`Self::FdReplayEnd`].
    #[serde(skip)]
    FdReplayNews,
    /// Forward-compat catch-all for any `"type"` we do not model yet.
    #[serde(other)]
    Unknown,
}

/// See [`CliMessage::FdAttach`]. Wire shape: flightdeckd `frames::fd_attach`.
#[derive(Debug, Clone, Deserialize)]
pub struct FdAttachMsg {
    pub conversation: String,
    pub epoch: String,
    /// The cursor position the replay starts AFTER (lines with seq > this).
    pub replay_from: u64,
    /// The daemon's current sequence number: the seq of the last line in its ring, so the
    /// `seq − replay_from` replayable lines that follow this frame are the REPLAY (history
    /// re-delivered), and only what comes after them is live. `0` from a daemon that omits it
    /// — read as an empty replay, i.e. exactly the pre-delimiting behavior.
    #[serde(default)]
    pub seq: u64,
    /// The daemon's OWN turn state, applied by the actor at the END of the replay that
    /// follows (never before it — see `session.rs::resync_turn_state`). On flightdeckd
    /// 0.2.0 it is client-driven, blind to turns the CLI starts on its own: `true` is
    /// trusted, `false` only proves that a message we wrote on a dead link and never saw
    /// echoed was lost. From 0.4.0 (cap `busy-from-output`) it is read from claude's own
    /// output, those turns included: `false` is then the truth. `None` = an older daemon
    /// without the field.
    #[serde(default)]
    pub busy: Option<bool>,
    /// The outstanding can_use_tool request ids server-side; locally-pending
    /// prompts NOT in this list are stale (answered/withdrawn while detached)
    /// and get resolved away. `None` = an older daemon without the field.
    #[serde(default)]
    pub pending: Option<Vec<String>>,
    /// The `uuid` of the last client `user` lines the daemon handed to this `claude` process
    /// (cap `delivered-uuids`, flightdeckd >= 0.4.0): a message we wrote on a link that died,
    /// unechoed and missing from it, never reached `claude` — whatever [`Self::busy`] says.
    /// `None` = a daemon without the field.
    #[serde(default)]
    pub delivered: Option<Vec<String>>,
    /// Whether the daemon actually honours `--supports-skip` for this attach
    /// (D6). `Some(true)` = it may send [`CliMessage::FdSkip`] frames during the
    /// replay; absent/`Some(false)` = it ignored the flag (an older daemon, or
    /// one that decided not to compact this replay) — nothing to react to: no
    /// `fd_skip` frames simply never arrive, and the client behaves exactly as
    /// it always has. Kept for diagnostics/forward-compat; no client-side branch
    /// depends on it today.
    #[serde(default)]
    pub skip: Option<bool>,
    /// Whether the attached claude process can run `bypassPermissions` (it was launched
    /// with the unlock flag, or in bypass) — it may be a process this Mac did not start
    /// (a phone's, or one from an earlier spawn), so the spawn-time opt-in alone does not
    /// say. `None` = an older daemon without the field.
    #[serde(default)]
    pub bypass_available: Option<bool>,
    /// The RUNNING daemon's version (flightdeckd >= 0.4.0) — which can differ from the binary
    /// on disk after an upgrade that has not restarted the daemon. `None` from an older one.
    /// Kept for diagnostics: behavior gates on [`Self::caps`], never on a version string.
    #[serde(default)]
    pub version: Option<String>,
    /// What the running daemon supports (flightdeckd >= 0.4.0, `frames::DAEMON_CAPS`), each
    /// name a contract with this client — e.g. `pending-dialogs`: [`Self::pending`] lists
    /// EVERY inbound request awaiting an answer, elicitations included, not only
    /// `can_use_tool`. `None` from an older daemon: every capability absent.
    #[serde(default)]
    pub caps: Option<Vec<String>>,
    /// The background tasks running NOW, from the daemon's own task registry (cap
    /// `attach-tasks`, flightdeckd >= 0.6.0) — which never forgets a running task, unlike its
    /// replay ring: a task whose `task_started` and every level naming it were evicted is known
    /// from here alone (see `session.rs::end_attach_replay`). `None` from an older daemon.
    #[serde(default)]
    pub background: Option<Vec<DaemonTaskEntry>>,
}

/// One entry of `fd_attach.background` (flightdeckd `tasks::Task::attach_entry`): the shape of a
/// `background_tasks_changed` level entry, plus what the daemon knows beyond it.
#[derive(Debug, Clone, Deserialize)]
pub struct DaemonTaskEntry {
    pub task_id: String,
    #[serde(default)]
    pub ambient: Option<bool>,
    #[serde(default)]
    pub task_type: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// The daemon's classification (`agent` / `workflow` / `bash` / `monitor` / `other`): it
    /// saw the launching tool call, so it alone tells a `Monitor` from a background `Bash` —
    /// both `local_bash`.
    #[serde(default)]
    pub kind: Option<String>,
    /// The tool call that launched it.
    #[serde(default)]
    pub tool_use_id: Option<String>,
    /// A `Bash` task's command.
    #[serde(default)]
    pub command: Option<String>,
}

impl FdAttachMsg {
    /// How many replayable lines of HISTORY follow this frame before the live tail (an
    /// `fd_skip{from,to}` stands for `to − from + 1` of them). The ONE formula both sides of
    /// the window use — `transport::reader_loop`, which marks its end in-band, and
    /// `session.rs::run_actor`, which opens it — so they can never disagree on whether a
    /// replay is empty. The daemon replays exactly the ring entries with `replay_from < seq'
    /// <= seq`, contiguous by construction.
    pub fn replay_len(&self) -> u64 {
        self.seq.saturating_sub(self.replay_from)
    }
}

/// See [`CliMessage::FdDetach`]. Wire shape: flightdeckd `frames::fd_detach`.
#[derive(Debug, Clone, Deserialize)]
pub struct FdDetachMsg {
    pub reason: String,
    #[serde(default)]
    pub exit_code: Option<i64>,
    /// Human-readable detail (attach errors).
    #[serde(default)]
    pub message: Option<String>,
    /// `reason:"exited"` only (flightdeckd >= 0.4.0, cap `stderr-tail`): the last lines
    /// (at most 80, oldest first) the server-side `claude` wrote on stderr — what explains a
    /// remote process that died (an expired login, a flag an older CLI rejects, a bad
    /// working folder, a crash), which the exit code alone cannot. `None` from an older
    /// daemon; possibly empty.
    #[serde(default)]
    pub stderr_tail: Option<Vec<String>>,
}

/// See [`CliMessage::FdSkip`]. Wire shape: flightdeckd `frames::fd_skip`. `from`/`to`
/// are an INCLUSIVE range of replayable seqs the daemon skipped — never `0` and never
/// crossing zero lines (a daemon would just omit the frame instead of sending an empty
/// range), but nothing here assumes `to >= from`; the transport-side bookkeeping
/// (`transport::apply_fd_skip`) treats a malformed range as a protocol violation like
/// any other cursor mismatch rather than trusting it blindly.
#[derive(Debug, Clone, Deserialize)]
pub struct FdSkipMsg {
    pub from: u64,
    pub to: u64,
}

impl CliMessage {
    /// Stable, lowercase discriminant string — handy for logging and tests.
    pub fn kind(&self) -> &'static str {
        match self {
            CliMessage::System(_) => "system",
            CliMessage::Assistant(_) => "assistant",
            CliMessage::User(_) => "user",
            CliMessage::Result(_) => "result",
            CliMessage::StreamEvent(_) => "stream_event",
            CliMessage::RateLimitEvent(_) => "rate_limit_event",
            CliMessage::PromptSuggestion(_) => "prompt_suggestion",
            CliMessage::ConversationReset { .. } => "conversation_reset",
            CliMessage::ControlRequest(_) => "control_request",
            CliMessage::ControlResponse(_) => "control_response",
            CliMessage::ControlCancelRequest { .. } => "control_cancel_request",
            CliMessage::KeepAlive => "keep_alive",
            CliMessage::TranscriptMirror(_) => "transcript_mirror",
            CliMessage::FdAttach(_) => "fd_attach",
            CliMessage::FdDetach(_) => "fd_detach",
            CliMessage::FdSkip(_) => "fd_skip",
            CliMessage::FdReplayEnd => "fd_replay_end",
            CliMessage::FdReplayNews => "fd_replay_news",
            CliMessage::Unknown => "unknown",
        }
    }

    /// `true` when the message fell through to the forward-compat catch-all,
    /// i.e. the CLI emitted a top-level `"type"` we do not model.
    pub fn is_unknown(&self) -> bool {
        matches!(self, CliMessage::Unknown)
    }
}

/// A field read when it has the expected type and taken as absent otherwise. For lines we only
/// inform the user from: a later CLI changing one field must not lose the whole line (which, on
/// a server conversation, also holds back the position its stream is resumed from).
fn lenient<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(d: D) -> Result<Option<T>, D::Error> {
    Ok(serde_json::from_value(Value::deserialize(d)?).ok())
}

/// `system` messages, discriminated by `"subtype"`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "subtype", rename_all = "snake_case")]
pub enum SystemMsg {
    /// First message of a session: carries `session_id`, the available tools,
    /// the model, the permission mode, etc.
    Init(Box<InitMsg>),
    /// Transient activity status (`requesting`, `compacting`, …).
    ///
    /// A compaction is bracketed by two of these (VERIFIED live, 2.1.286): `status:"compacting"`
    /// when it starts, then `status:null` + `compact_result:"success"|"failed"` when it ends,
    /// a failure adding the reason in `compact_error`. Both compact fields are read as raw
    /// JSON so an unexpected type can never fail the whole line — it also carries the
    /// permission mode.
    Status {
        status: Option<String>,
        #[serde(rename = "permissionMode")]
        permission_mode: Option<String>,
        session_id: Option<String>,
        #[serde(default)]
        compact_result: Option<Value>,
        #[serde(default)]
        compact_error: Option<Value>,
    },
    /// A background task was created (a sub-agent `Agent` run, a `Workflow` run, a
    /// `Bash run_in_background`, or a `Monitor` watch). Carries the `task_type` and
    /// the correlating `tool_use_id` so the assembler can classify the producer.
    TaskStarted(TaskStartedMsg),
    /// Live progress for a running task (the only one a `Workflow` emits per agent:
    /// `description = "<phase>: <label>"`). Coarse on the wire by design — the rich
    /// detail (tokens, transcripts) is read from disk.
    TaskProgress(TaskProgressMsg),
    /// A task's state changed (`patch.status` = `completed` / `failed` / …). The
    /// terminal transition for `Bash`/`Monitor`/`Agent`; `end_time` is ignored.
    TaskUpdated(TaskUpdatedMsg),
    /// A task finished, with the summary and (for sub-agents) the usage roll-up and
    /// the `output_file` to read its full result from on disk.
    TaskNotification(TaskNotificationMsg),
    /// `system/background_tasks_changed` — the FULL set of live background tasks, with
    /// REPLACE semantics, emitted whenever membership changes (start, end, kill, a
    /// foreground task moved to the background) or an entry's `ambient` flag flips. A
    /// LEVEL signal beside the `task_*` edges: the CLI documents it as the cure for "a
    /// missed bookend wedging a stale running indicator". Per process: nothing is sent at
    /// startup. `None` tolerates a malformed payload instead of dropping the line.
    BackgroundTasksChanged {
        #[serde(default)]
        tasks: Option<Vec<LiveTaskEntry>>,
    },
    /// `system/bridge_state` — Remote Control ("bridge") health, emitted while a
    /// session is bridged to claude.ai/code. The core consumes it to DOWNGRADE an
    /// active bridge: `state:"disconnected"` (the remote surface went away), or a bridge that
    /// broke — `failed` / `policy_disabled` (`error` on an older CLI), with a `detail`. It
    /// never drives "connected" (that comes
    /// from the `remote_control` control response) — so it is intercepted here, not
    /// rendered as a normal message. Both fields are optional for forward-compat.
    BridgeState {
        state: Option<String>,
        detail: Option<String>,
    },
    /// `system/commands_changed` — the CLI PUSHES a fresh slash-command catalogue
    /// mid-session (a plugin was toggled, installed, or hot-reloaded). Without it the
    /// `/` menu only ever refreshes at `initialize` or on an explicit refetch, so it
    /// goes stale as soon as the command set changes under a live session. Same shape
    /// as the `initialize` response's catalogue; `commands` is optional because the
    /// push may be a bare invalidation signal.
    CommandsChanged {
        #[serde(default)]
        commands: Option<Vec<Value>>,
    },
    /// Routine subtypes we deliberately do NOT render, listed explicitly so they never
    /// reach [`Self::Unknown`].
    ///
    /// This matters because `Unknown` is the app's protocol-drift canary: if ordinary
    /// traffic fell into it, its warning would fire on every normal session and a
    /// genuinely new subtype would be indistinguishable from the noise. The set below
    /// is what actually occurs on this machine's transcripts (`api_error`,
    /// `local_command`, `stop_hook_summary`, `turn_duration`, `informational`) plus the
    /// ones the spec documents. (`compact_boundary`, listed among them, IS rendered.)
    ///
    /// ⚠️ `api_error` is the most frequent by far (199 occurrences across this machine's
    /// transcripts). On the 2.1.220 binary it was `yield`ed into the live message stream too,
    /// carrying `{level:"error", error, retryInMs, retryAttempt, maxRetries, source}` where
    /// `source` is `connection_retry` | `request_retry`. A current CLI sends
    /// [`Self::ApiRetry`] live instead (captured on 2.1.354 with the network cut) and keeps
    /// this shape for the transcript; both are read, for the servers that run an older one.
    ///
    /// It produces NO thread notice on purpose: each one announces a retry the CLI
    /// performs by itself, the turn continues, and a genuinely failed turn already
    /// surfaces through `result` (`api_error_status` → ErrorBlock) — one bubble per
    /// retry would be noise. What it DOES drive is transient session state:
    /// `retryAttempt`/`maxRetries` become [`crate::supervisor::model::RetryState`], so the
    /// UI can say "reconnecting, 2/3" instead of showing a turn that merely appears to
    /// hang. The assembler clears it as soon as anything else arrives from the model
    /// (`Assembler::clear_retry`), which is the proof the connection came back.
    #[serde(rename = "api_error")]
    ApiError {
        #[serde(default)]
        error: Value,
        // camelCase on the wire (`rename_all` on this enum renames VARIANTS, not fields).
        #[serde(default, rename = "retryAttempt")]
        retry_attempt: Option<u32>,
        #[serde(default, rename = "maxRetries")]
        max_retries: Option<u32>,
    },
    /// The live twin of [`Self::ApiError`] on a current CLI: the turn's API call failed and
    /// Claude Code waits before trying again. `error` is a category (`overloaded`,
    /// `rate_limit`, `server_error`, `unknown` for a connection that never got through…),
    /// `error_status` the HTTP status when there was an answer. `usage_limit` is there only
    /// while it waits for the account's usage limit to reset — up to hours.
    #[serde(rename = "api_retry")]
    ApiRetry {
        #[serde(default, deserialize_with = "lenient")]
        attempt: Option<u32>,
        #[serde(default, deserialize_with = "lenient")]
        max_retries: Option<u32>,
        #[serde(default, deserialize_with = "lenient")]
        error_status: Option<u32>,
        #[serde(default, deserialize_with = "lenient")]
        error: Option<String>,
        /// `{rate_limit_type?, resets_at}` (unix seconds), kept raw: a shape we do not expect
        /// must not lose the line.
        #[serde(default)]
        usage_limit: Value,
    },
    #[serde(rename = "local_command")]
    LocalCommand,
    #[serde(rename = "stop_hook_summary")]
    StopHookSummary,
    /// The conversation was compacted (summarized to free context). `compact_metadata` =
    /// `{trigger:"manual"|"auto", pre_tokens, post_tokens?, duration_ms?, …}` — kept raw and
    /// read leniently by [`crate::supervisor::model::CompactInfo::from_wire`]. Rendered as a
    /// thread separator.
    #[serde(rename = "compact_boundary")]
    CompactBoundary {
        #[serde(default)]
        compact_metadata: Value,
        /// The line's own identity — lets the front keep one separator when a remote
        /// reattach replay re-delivers it.
        #[serde(default)]
        uuid: Option<String>,
    },
    #[serde(rename = "turn_duration")]
    TurnDuration,
    /// A sentence the CLI addresses to the user. `level`: `info` shows only in its transcript
    /// viewer, `notice` / `suggestion` / `warning` in the conversation itself (the Agent SDK's
    /// own wording); `tool_use_id` marks the progress of one tool call. Rendered through
    /// `assembler::cli_notice` — e.g. (live, 2.1.354) "Claude can't use thinking from another
    /// organization…" on a resume under another account.
    #[serde(rename = "informational")]
    Informational {
        #[serde(default, deserialize_with = "lenient")]
        content: Option<String>,
        #[serde(default, deserialize_with = "lenient")]
        level: Option<String>,
        #[serde(default, deserialize_with = "lenient")]
        tool_use_id: Option<String>,
        #[serde(default, deserialize_with = "lenient")]
        uuid: Option<String>,
    },
    /// The CLI's transient notification queue (`{key, text, priority}`). Only what it says of
    /// Code Mode is read: the ONE place it tells a session asked to run in Code Mode does not
    /// (`key:"code-mode-opt-in"`, live on 2.1.354).
    #[serde(rename = "notification")]
    Notification {
        #[serde(default, deserialize_with = "lenient")]
        key: Option<String>,
        #[serde(default, deserialize_with = "lenient")]
        text: Option<String>,
        #[serde(default, deserialize_with = "lenient")]
        uuid: Option<String>,
    },
    #[serde(rename = "thinking_tokens")]
    ThinkingTokens,
    /// The model refused a message and the CLI re-ran it on another one. `retracted_message_uuids`
    /// names the lines of the refused attempt already delivered; kept as a raw value so a list of
    /// an unexpected shape reads as "nothing named" rather than losing the whole line.
    #[serde(rename = "model_refusal_fallback")]
    ModelRefusalFallback {
        #[serde(default)]
        content: Option<String>,
        #[serde(default)]
        original_model: Option<String>,
        #[serde(default)]
        fallback_model: Option<String>,
        /// `"session"`: the main thread fell back. `"local"`: a sub-agent or side question did.
        /// Absent on older CLIs, which means `"session"`.
        #[serde(default)]
        scope: Option<String>,
        #[serde(default)]
        retracted_message_uuids: Option<Value>,
        #[serde(default)]
        uuid: Option<String>,
    },
    /// A refusal with no retry. Routine: the CLI's own error message states it in the thread.
    #[serde(rename = "model_refusal_no_fallback")]
    ModelRefusalNoFallback,
    /// An MCP server confirmed a URL-mode elicitation is complete (VERIFIED live, 2.1.293:
    /// `{mcp_server_name, elicitation_id}`, emitted after the user accepted and the server
    /// sent `notifications/elicitation/complete`). Routine: the card left the screen when
    /// the user accepted, and the tool's own result follows — nothing to show.
    #[serde(rename = "elicitation_complete")]
    ElicitationComplete,
    /// A subtype we do not model at all — the drift canary. Reaching this arm should be
    /// rare enough that its log line is worth reading.
    #[serde(other)]
    Unknown,
}

/// `system/task_started` — a background task was created. The four producers share
/// this shape; they are told apart by `task_type` plus the `tool_use` named by
/// `tool_use_id` (`local_agent`→Agent; `local_workflow`/`Workflow`→workflow run;
/// `local_bash`+`Bash`→background shell; `local_bash`+`Monitor`→watch). The large
/// `prompt` field is read for a workflow only (it is the run's script — see `prompt`).
///
/// ⚠️ Despite the name, not every task is BACKGROUND work. The CLI registers a task for
/// a foreground sub-agent and for a foreground `Bash` that outlives ~2 s (so it can be
/// moved to the background later), flagged `is_backgrounded:false` — on the main thread
/// AND inside a sub-agent (`owned_by_subagent`). And `ambient` tasks (memory
/// consolidation, auto-mode scan, forked skills…) are housekeeping, not activity.
/// Verified against the 2.1.286 binary's schema and its own consumer, which skips both.
#[derive(Debug, Clone, Deserialize)]
pub struct TaskStartedMsg {
    pub task_id: String,
    /// The CLI's id of THIS RUN of the task (verified on 2.1.293): "equal on every task_*
    /// event … of that run. A resumed task keeps its task_id and gets a new one. The run ids
    /// of one task sort, by plain string comparison, in the order the runs opened". The only
    /// wire identity that tells two runs of one sub-agent apart (a wake re-uses the task_id)
    /// while staying the same across re-deliveries of one run (a reattach replay). `None`
    /// from an older CLI and for a task the process did not register.
    pub run_id: Option<String>,
    pub tool_use_id: Option<String>,
    pub description: Option<String>,
    /// Only sub-agent (`Agent`) tasks carry this (e.g. `"Explore"`).
    pub subagent_type: Option<String>,
    /// `"local_agent"` (sub-agent), `"local_bash"` (Bash-bg AND Monitor) or
    /// `"local_workflow"` (a `Workflow` run — verified live on 2.1.293; older binaries
    /// omitted it). Combined with the tool name to classify the kind.
    pub task_type: Option<String>,
    /// A workflow's whole script (the Workflow tool's `script`, `meta` block included) —
    /// the stream's only copy of its declared phases WITH their details, which the live
    /// view shows from t=0. Other producers carry their own (ignored) prompt here.
    pub prompt: Option<String>,
    /// `false` = registered in the FOREGROUND, its spawning tool call blocking on it; a
    /// later move to the background arrives as `task_updated.patch.is_backgrounded`.
    /// Set for `local_agent` and `local_bash` only (absent before CLI 2.1.283).
    pub is_backgrounded: Option<bool>,
    /// `true` for a `local_bash` launched from inside a sub-agent. NOT set on a nested
    /// sub-agent — that one is told by `spawn_depth > 1`.
    pub owned_by_subagent: Option<bool>,
    /// Nesting depth of a `local_agent`: 1 for a top-level spawn, N+1 under a depth-N one.
    pub spawn_depth: Option<u32>,
    /// "Ambient/housekeeping task. Consumers should hide this from the inline
    /// transcript" — always also `ambient`, but read on its own in case a CLI drops one.
    pub skip_transcript: Option<bool>,
    /// "True for tasks that are not activity (…); hosts should exclude them from
    /// activity indicators."
    pub ambient: Option<bool>,
    /// NOT from `claude`: added by flightdeckd (>= 0.4.0, cap `launch-enrich`) to a
    /// `local_agent` start keyed on something other than its launching `Agent` call — a
    /// `SendMessage` wake, possibly in a later claude process — read from the sub-agent's
    /// sidecar on the SERVER, whose disk this Mac cannot read. The launch the woken agent's
    /// own messages stream under. `None` everywhere else (a local session, an older daemon).
    pub fd_launch_tool_use_id: Option<String>,
}

/// `system/task_progress` — a live progress tick. Emitted per workflow agent as
/// `description = "<phase>: <label>"`; rare for the other producers.
#[derive(Debug, Clone, Deserialize)]
pub struct TaskProgressMsg {
    pub task_id: String,
    /// See [`TaskStartedMsg::run_id`].
    pub run_id: Option<String>,
    pub tool_use_id: Option<String>,
    pub description: Option<String>,
    /// A workflow's FULL per-agent snapshot (2.1.293, verified live — fixture
    /// `capture_workflow_progress_live.jsonl`): one `workflow_phase{index,title}` per
    /// DECLARED phase from the first tick, and one `workflow_agent{index,label,phaseIndex,
    /// phaseTitle,agentId,model,state,…}` per agent — queued ones included (no `agentId`
    /// yet). The same per-entry shape as the end-of-run manifest's `workflowProgress`, so
    /// it is kept RAW like that one. Absent on a tick that only moved progress counters
    /// (the CLI attaches it at most every 10 s then): absent means UNCHANGED, never empty.
    /// `Option` so an explicit `null` deserializes instead of dropping the line.
    pub workflow_progress: Option<Value>,
    /// The run-level roll-up so far (`duration_ms` is the CLI's own clock since the run
    /// started). Same shape as on [`TaskNotificationMsg`].
    pub usage: Option<TaskUsage>,
    /// The tick's human progress line. Read for an MCP task, where it carries the
    /// server's own progress (`"27% · step 4/15"`, verified live on 2.1.332) while
    /// `description` stays `<server>/<tool>`.
    pub summary: Option<String>,
}

/// `system/task_updated` — a state patch. We read `patch.status`; `end_time` and any
/// other patched fields are tolerated and ignored.
///
/// `task_id` is REQUIRED on purpose: it is the stable correlation key tying every
/// `task_*` of a task together, and a line without it is unaddressable — so a missing
/// `task_id` deliberately fails this variant and the transport drops the line (logged).
#[derive(Debug, Clone, Deserialize)]
pub struct TaskUpdatedMsg {
    pub task_id: String,
    /// See [`TaskStartedMsg::run_id`].
    pub run_id: Option<String>,
    /// `Option` (not `#[serde(default)]`) so BOTH a missing `patch` AND an explicit
    /// `"patch":null` deserialize to `None` instead of failing the whole line.
    pub patch: Option<TaskPatch>,
}

/// The `patch` object of a `task_updated`. `end_time` (epoch ms) is intentionally NOT
/// captured — duration is sourced from the `task_notification` usage roll-up, and
/// per-producer duration for tasks whose notification omits usage is a concern of the
/// (future) fleet view, not this socle. `error` / `total_paused_ms` are tolerated, unread.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TaskPatch {
    pub status: Option<String>,
    /// `true` when a FOREGROUND task was moved to the background mid-run (a message sent
    /// while a foreground sub-agent runs, a turn interrupted during a long `Bash`…).
    pub is_backgrounded: Option<bool>,
}

/// `system/task_notification` — a task finished. Carries the final `status`, a human
/// `summary`, the `output_file` to read the full result from, and (for sub-agents) a
/// `usage` roll-up.
#[derive(Debug, Clone, Deserialize)]
pub struct TaskNotificationMsg {
    pub task_id: String,
    /// See [`TaskStartedMsg::run_id`].
    pub run_id: Option<String>,
    pub tool_use_id: Option<String>,
    pub status: Option<String>,
    pub output_file: Option<String>,
    pub summary: Option<String>,
    /// Machine-readable stop reason, when the CLI gives one. Only `"worker_restart"` so far
    /// (2.1.293); the background time limit and memory pressure are named in `summary`
    /// alone — see `assembler::stop_cause`.
    pub reason: Option<String>,
    /// `Option` (not `#[serde(default)]`) so BOTH a missing `usage` AND an explicit
    /// `"usage":null` deserialize to `None` instead of failing the whole line.
    pub usage: Option<TaskUsage>,
    /// Same housekeeping flags as on [`TaskStartedMsg`] — they matter here for a task we
    /// only learn about at its end (its `task_started` was missed).
    pub skip_transcript: Option<bool>,
    pub ambient: Option<bool>,
}

/// One entry of a `system/background_tasks_changed` payload.
#[derive(Debug, Clone, Deserialize)]
pub struct LiveTaskEntry {
    pub task_id: String,
    /// The flag can FLIP while the task runs (a watcher becoming ambient), which the
    /// level re-announces — `task_started` only carried its first value.
    pub ambient: Option<bool>,
    /// The task's kind as `task_started` names it (`local_bash`, `local_agent`,
    /// `local_workflow`; verified 2.1.293). The only word on it left for a task whose
    /// `task_started` a remote ring evicted.
    #[serde(default)]
    pub task_type: Option<String>,
    /// The name the agent gave the task (`task_started.description`).
    #[serde(default)]
    pub description: Option<String>,
}

/// The `usage` roll-up on a `task_notification` (present for sub-agents). All fields
/// are optional — a producer that does not track a metric simply omits it.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TaskUsage {
    pub total_tokens: Option<u64>,
    pub tool_uses: Option<u64>,
    pub duration_ms: Option<u64>,
}

/// `system/init` — the session bootstrap message.
///
/// Only the fields the supervisor needs are typed; the CLI sends many more
/// (mcp_servers, slash_commands, memory_paths, …) which serde ignores. `plugins`,
/// `skills` and `agents` ARE captured (raw, parsed leniently in `control`): they are
/// what the running binary actually loaded, the only truthful inventory for a REMOTE
/// session — the on-disk scan ([`crate::extensions`]) reads THIS Mac and is valid for a
/// local repository only. The live MCP status is queried on demand via the
/// `mcp_status` control request (NOT the init snapshot, which shows servers stuck
/// at `pending`). Field casing on the wire is mixed, hence the renames.
#[derive(Debug, Clone, Deserialize)]
pub struct InitMsg {
    pub session_id: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    #[serde(rename = "permissionMode")]
    pub permission_mode: Option<String>,
    /// The active output style (`default`/`Concise`/`Proactive`/`Explanatory`/
    /// `Learning`, or a custom one). Re-emitted each turn, so the UI reflects the
    /// style the RUNNING binary is actually using — the ground truth against the
    /// user-global `outputStyle` we persist in `settings.json`. Absent on old CLIs.
    pub output_style: Option<String>,
    #[serde(default)]
    pub tools: Vec<String>,
    pub claude_code_version: Option<String>,
    #[serde(rename = "apiKeySource")]
    pub api_key_source: Option<String>,
    pub uuid: Option<String>,
    /// The plugins this binary loaded (`[{name, path, source, version}]`) — the only
    /// truthful list for a REMOTE session (the on-disk inventory reads this Mac). Kept
    /// RAW and parsed leniently by `control::loaded_plugins_from_array`: a strictly typed
    /// field whose shape drifts would fail the WHOLE init, and the session with it.
    #[serde(default)]
    pub plugins: Option<Value>,
    /// The skill NAMES the binary loaded (bare, or `plugin:skill` for a plugin's).
    /// Raw for the same reason as `plugins`.
    #[serde(default)]
    pub skills: Option<Value>,
    /// The sub-agent NAMES the binary knows (built-ins included). Names only here; the
    /// `initialize` / `reload_plugins` responses carry their descriptions. Raw, like `plugins`.
    #[serde(default)]
    pub agents: Option<Value>,
    /// The protocol features this binary advertises (`["interrupt_receipt_v1",
    /// "interrupt_send_now_v1", …]`), re-emitted each turn. Raw for the same reason as
    /// `plugins`: a drifting shape must not fail the whole init.
    #[serde(default)]
    pub capabilities: Option<Value>,
}

/// `assistant` message. The inner `message` (Anthropic message shape with its
/// `content[]` blocks) is kept raw; the assembler (subtask 3) parses it.
#[derive(Debug, Clone, Deserialize)]
pub struct AssistantMsg {
    pub message: Value,
    pub session_id: Option<String>,
    pub uuid: Option<String>,
    pub request_id: Option<String>,
    pub parent_tool_use_id: Option<String>,
    /// Wire uuids of earlier lines this message replaces after a refusal. Raw for the same
    /// reason as `retracted_message_uuids`: a surprise here must not cost the message itself.
    pub supersedes: Option<Value>,
}

/// `user` message (user turn echo, or `tool_result` delivery). Inner `message`
/// kept raw for the assembler.
#[derive(Debug, Clone, Deserialize)]
pub struct UserMsg {
    pub message: Value,
    pub session_id: Option<String>,
    pub uuid: Option<String>,
    pub parent_tool_use_id: Option<String>,
    /// Injected/meta user lines (command output, system reminders, the queued-message
    /// "while you were working" wrapper) carry `isMeta:true` and are NOT real turns.
    /// ⚠️ DISK-ONLY: the live stdout wire never carries this name — see [`Self::is_synthetic`],
    /// which is the same flag under the name the CLI actually emits. Kept because the
    /// transcript shape is parsed with these same types.
    #[serde(rename = "isMeta")]
    pub is_meta: Option<bool>,
    /// The LIVE-wire counterpart of [`Self::is_meta`]: every `user` line the CLI injects
    /// ITSELF (skill bodies, the `[Image: original WxH…]` downscale note, stop-hook
    /// feedback, continuation nudges, plugin-injected prompts, the `/compact` summary)
    /// carries `isSynthetic:true` on stdout, and NEVER `isMeta`.
    ///
    /// VERIFIED against claude 2.1.217, both by live probe and by reading the binary: all
    /// three `case"user"` emitters yield
    /// `{type:"user", …, isSynthetic: o.isMeta || o.isVisibleInTranscriptOnly}`, the public
    /// zod schema for the `user` type declares `isSynthetic` and no `isMeta`, and the
    /// inverse converter maps `isMeta: t.isSynthetic`. It is a deliberate rename, not an
    /// omission — which is why the `is_meta` guard was dead code on the live path and every
    /// injected line leaked as a fake user bubble (LIVE-ONLY: a reload reads the on-disk
    /// `isMeta:true` twin and drops it, so the ghost vanished when you came back).
    ///
    /// ⚠️ It is a SUPERSET of the disk flag (`isMeta || isVisibleInTranscriptOnly`), so the
    /// reload guard in `history.rs::push_user` must honour BOTH source flags or the two
    /// surfaces drift again — see that function.
    #[serde(rename = "isSynthetic")]
    pub is_synthetic: Option<bool>,
    /// `true` on a user turn RE-EMITTED by `--replay-user-messages` (a live echo). The
    /// UI splices these into the right spot (they can arrive out-of-order vs the
    /// streaming reply); a transcript restore, by contrast, is already chronological and
    /// is appended. Absent (→ `None`) on transcript lines.
    #[serde(rename = "isReplay")]
    pub is_replay: Option<bool>,
    /// On the PERSISTED transcript, a user line injected as a tool_use's expansion (e.g.
    /// the `SKILL.md` body a `Skill` tool_use expands into) carries `sourceToolUseID` = the
    /// spawning tool_use's id. ⚠️ On the LIVE stdout wire the CLI OMITS this (AND `isMeta`)
    /// on that line — proven by `live_capture_skill_body_replay` (both came back `None`
    /// live, `isMeta:true` + `sourceToolUseID` only on disk). So it is NOT a live-safe
    /// distinguisher; live, that body is recognised by [`Self::is_synthetic`]. Kept for the
    /// disk shape and future wire changes.
    #[serde(rename = "sourceToolUseID")]
    pub source_tool_use_id: Option<String>,
    /// Who a CLI-injected line speaks for. A sub-agent's final report (its `SubagentHandback`
    /// call) is injected into the main thread as an `isSynthetic` line carrying
    /// `origin:{kind:"peer", from, senderTaskId, name, body, handback:true}` — the one injected
    /// line the thread SHOWS (see `history::is_handback_origin`). VERIFIED live on 2.1.293, both
    /// mid-turn and at a turn start; a top-level field that survives the stream (unlike
    /// `isMeta`). Kept raw: other kinds (`task-notification`, `human`) carry other fields, and a
    /// strictly-typed foreign shape would fail the whole line.
    #[serde(default)]
    pub origin: Option<Value>,
    /// When the CLI produced the line (ISO 8601, UTC — `Date.toISOString()`), on the
    /// server's clock for a remote session. Most `user` lines carry it (the `task_*` lines
    /// never do): it is how a background task's start is known for a line delivered LATE —
    /// a remote reattach replay re-delivers lines minutes after they happened (see
    /// `assembler::line_time_ms`).
    #[serde(default)]
    pub timestamp: Option<String>,
}

/// `result` — emitted at the end of every turn (NOT end of session; the session
/// stays alive for the next user message while stdin remains open).
#[derive(Debug, Clone, Deserialize)]
pub struct ResultMsg {
    pub subtype: String,
    #[serde(default)]
    pub is_error: bool,
    /// Final assistant text, or structured output. String in the common case.
    pub result: Option<Value>,
    /// API-level error status on an errored turn (e.g. `"overloaded"`). Present on the
    /// wire (often `null`); kept raw so a non-string shape can't fail the whole line,
    /// and surfaced as a typed error heading by the assembler.
    #[serde(default)]
    pub api_error_status: Value,
    pub stop_reason: Option<String>,
    pub session_id: Option<String>,
    pub uuid: Option<String>,
    pub num_turns: Option<u64>,
    pub duration_ms: Option<u64>,
    /// Wall-clock time spent in model/API calls this turn (cumulative — can exceed
    /// `duration_ms` when calls overlap). Surfaced as the "model time" breakdown.
    pub duration_api_ms: Option<u64>,
    /// Time-to-first-token this turn (ms). Captured for future use; not yet displayed.
    pub ttft_ms: Option<u64>,
    pub total_cost_usd: Option<f64>,
    /// Aggregate usage; shape varies per message kind, kept raw.
    #[serde(default)]
    pub usage: Value,
    /// Per-model usage map (`{"claude-opus-4-8[1m]": {inputTokens, contextWindow, …}}`).
    /// camelCase inner fields; kept raw and read by the assembler to surface the
    /// context-window size. Absent on some result subtypes → defaults to `null`.
    #[serde(default, rename = "modelUsage")]
    pub model_usage: Value,
    /// Why the turn's loop stopped (`"completed"`, …). A user interrupt ends it on
    /// `"aborted_streaming"` (cut mid-reply) or `"aborted_tools"` (cut during / waiting on a
    /// tool) — verified live, claude 2.1.293 — with a `subtype:"error_during_execution"`,
    /// `is_error:true` result the assembler normalizes to an `interrupted` turn.
    pub terminal_reason: Option<String>,
}

/// `stream_event` — an incremental SSE delta wrapped with session metadata.
/// The inner `event` (message_start / content_block_* / message_*) is parsed by
/// the assembler in subtask 3.
#[derive(Debug, Clone, Deserialize)]
pub struct StreamEventMsg {
    pub event: Value,
    pub session_id: Option<String>,
    pub parent_tool_use_id: Option<String>,
    pub uuid: Option<String>,
    /// Present only on the `message_start` event.
    pub ttft_ms: Option<u64>,
}

/// `prompt_suggestion`. See [`CliMessage::PromptSuggestion`].
#[derive(Debug, Clone, Deserialize)]
pub struct PromptSuggestionMsg {
    pub suggestion: String,
    pub uuid: Option<String>,
    pub session_id: Option<String>,
}

/// `rate_limit_event`. Inner info kept raw (camelCase fields on the wire).
#[derive(Debug, Clone, Deserialize)]
pub struct RateLimitMsg {
    pub rate_limit_info: Value,
    pub session_id: Option<String>,
    pub uuid: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real text turn captured live from `claude` v2.1.178.
    const CAPTURE: &str = include_str!("fixtures/capture_text.jsonl");

    /// The spec's strongest de-risking lever (§7): every line of a real session
    /// must deserialize into a *known* variant — never erroring, never falling
    /// through to `Unknown`. Re-capture and re-run on every CLI upgrade.
    #[test]
    fn ground_truth_capture_round_trips_into_known_variants() {
        let mut msgs = Vec::new();
        for (i, line) in CAPTURE.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let msg: CliMessage = serde_json::from_str(line)
                .unwrap_or_else(|e| panic!("line {i} failed to parse: {e}\n{line}"));
            assert!(!msg.is_unknown(), "line {i} fell through to Unknown:\n{line}");
            if let CliMessage::System(sys) = &msg {
                assert!(
                    !matches!(sys, SystemMsg::Unknown),
                    "line {i} system subtype fell through to Unknown:\n{line}"
                );
            }
            msgs.push(msg);
        }

        // Exact ordered sequence of a real text turn (see docs §3.x).
        let kinds: Vec<&str> = msgs.iter().map(CliMessage::kind).collect();
        assert_eq!(
            kinds,
            vec![
                "system",           // init
                "system",           // status
                "rate_limit_event", //
                "stream_event",     // message_start
                "stream_event",     // content_block_start
                "stream_event",     // content_block_delta
                "stream_event",     // content_block_delta
                "assistant",        // assembled (side-band snapshot)
                "stream_event",     // content_block_stop
                "stream_event",     // message_delta
                "stream_event",     // message_stop
                "result",           // success
            ],
            "captured message sequence drifted — re-capture against the current CLI"
        );
    }

    #[test]
    fn init_message_exposes_session_metadata() {
        let line = CAPTURE.lines().next().expect("fixture has lines");
        match serde_json::from_str::<CliMessage>(line).unwrap() {
            CliMessage::System(SystemMsg::Init(init)) => {
                assert!(init.session_id.is_some(), "init must carry a session_id");
                assert!(init.model.is_some(), "init must carry a model");
                assert!(!init.tools.is_empty(), "init must list available tools");
                assert!(init.permission_mode.is_some(), "init must carry permissionMode");
            }
            other => panic!("first line should be system/init, got {}", other.kind()),
        }
    }

    #[test]
    fn result_message_reports_success() {
        let line = CAPTURE.lines().last().expect("fixture has a last line");
        match serde_json::from_str::<CliMessage>(line).unwrap() {
            CliMessage::Result(r) => {
                assert_eq!(r.subtype, "success");
                assert!(!r.is_error);
                assert_eq!(r.stop_reason.as_deref(), Some("end_turn"));
                assert_eq!(r.result.as_ref().and_then(Value::as_str), Some("hello world"));
            }
            other => panic!("last line should be result, got {}", other.kind()),
        }
    }

    /// Ground truth for the background-task lifecycle (captured on `claude` 2.1.186).
    /// Every line — the four producers' `task_*` events plus the spawning `assistant`
    /// tool_use blocks — must deserialize into a KNOWN variant, never `Unknown`, and
    /// all four `task_*` subtypes must be present. Re-capture on every CLI upgrade.
    const TASKS_CAPTURE: &str = include_str!("fixtures/capture_tasks.jsonl");

    #[test]
    fn task_lifecycle_capture_round_trips_into_known_variants() {
        let (mut started, mut progress, mut updated, mut notified) = (0, 0, 0, 0);
        for (i, line) in TASKS_CAPTURE.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let msg: CliMessage = serde_json::from_str(line)
                .unwrap_or_else(|e| panic!("line {i} failed to parse: {e}\n{line}"));
            assert!(!msg.is_unknown(), "line {i} fell through to Unknown:\n{line}");
            if let CliMessage::System(sys) = &msg {
                assert!(
                    !matches!(sys, SystemMsg::Unknown),
                    "line {i} system subtype fell through to Unknown:\n{line}"
                );
                match sys {
                    SystemMsg::TaskStarted(_) => started += 1,
                    SystemMsg::TaskProgress(_) => progress += 1,
                    SystemMsg::TaskUpdated(_) => updated += 1,
                    SystemMsg::TaskNotification(_) => notified += 1,
                    _ => {}
                }
            }
        }
        // Four producers each emit started + updated + notification; only the
        // workflow emits a progress tick.
        assert_eq!(started, 4, "expected one task_started per producer");
        assert!(progress >= 1, "expected at least the workflow's task_progress");
        assert_eq!(updated, 4, "expected one task_updated per producer");
        assert_eq!(notified, 4, "expected one task_notification per producer");
    }

    /// A REAL capture (2.1.286, `capture_tasks_live.jsonl`; the one above is the older
    /// hand-shaped shape, kept for the legacy `subagents/agent-<id>.jsonl` path and the
    /// Workflow producer): every line parses into a known variant — the
    /// `background_tasks_changed` level included — and the flags telling FOREGROUND tasks
    /// apart come through.
    const TASKS_LIVE_CAPTURE: &str = include_str!("fixtures/capture_tasks_live.jsonl");

    #[test]
    fn live_task_capture_parses_levels_and_foreground_flags() {
        let (mut levels, mut foreground, mut owned) = (0, 0, 0);
        for (i, line) in TASKS_LIVE_CAPTURE.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
            let msg: CliMessage = serde_json::from_str(line)
                .unwrap_or_else(|e| panic!("line {i} failed to parse: {e}\n{line}"));
            assert!(!msg.is_unknown(), "line {i} fell through to Unknown:\n{line}");
            match &msg {
                CliMessage::System(SystemMsg::Unknown) => panic!("line {i} subtype fell through:\n{line}"),
                CliMessage::System(SystemMsg::BackgroundTasksChanged { tasks }) => {
                    assert!(tasks.is_some(), "line {i}: the level's task list must parse");
                    levels += 1;
                }
                CliMessage::System(SystemMsg::TaskStarted(t)) => {
                    if t.is_backgrounded == Some(false) {
                        foreground += 1;
                    }
                    if t.owned_by_subagent == Some(true) {
                        owned += 1;
                    }
                }
                _ => {}
            }
        }
        assert_eq!(levels, 6, "one level per membership change");
        assert_eq!(foreground, 3, "main-thread fg Bash, the sub-agent's fg Bash, the fg sub-agent");
        assert_eq!(owned, 1, "only the Bash the sub-agent ran");
    }

    #[test]
    fn task_started_exposes_classification_fields() {
        // The sub-agent line carries task_type + subagent_type; the Bash-bg line
        // carries task_type local_bash (told from Monitor by the tool name later).
        let agent: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"task_started","task_id":"t1","tool_use_id":"tu1","description":"d","subagent_type":"Explore","task_type":"local_agent"}"#,
        )
        .unwrap();
        match agent {
            CliMessage::System(SystemMsg::TaskStarted(t)) => {
                assert_eq!(t.task_id, "t1");
                assert_eq!(t.tool_use_id.as_deref(), Some("tu1"));
                assert_eq!(t.task_type.as_deref(), Some("local_agent"));
                assert_eq!(t.subagent_type.as_deref(), Some("Explore"));
            }
            other => panic!("expected task_started, got {}", other.kind()),
        }
    }

    #[test]
    fn task_notification_reads_usage_rollup() {
        let n: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"task_notification","task_id":"t1","status":"completed","summary":"done","usage":{"total_tokens":42,"tool_uses":2,"duration_ms":100}}"#,
        )
        .unwrap();
        match n {
            CliMessage::System(SystemMsg::TaskNotification(t)) => {
                assert_eq!(t.status.as_deref(), Some("completed"));
                let usage = t.usage.expect("usage present");
                assert_eq!(usage.total_tokens, Some(42));
                assert_eq!(usage.tool_uses, Some(2));
                assert_eq!(usage.duration_ms, Some(100));
            }
            other => panic!("expected task_notification, got {}", other.kind()),
        }
    }

    /// An explicit `"patch":null` / `"usage":null` (not just a missing key) must NOT
    /// fail the whole line — it deserializes to `None` (finding #7).
    #[test]
    fn explicit_null_patch_and_usage_do_not_drop_the_line() {
        let updated: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"task_updated","task_id":"t1","patch":null}"#,
        )
        .unwrap();
        assert!(matches!(updated, CliMessage::System(SystemMsg::TaskUpdated(t)) if t.patch.is_none()));
        let notif: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"task_notification","task_id":"t1","status":"completed","usage":null}"#,
        )
        .unwrap();
        assert!(matches!(notif, CliMessage::System(SystemMsg::TaskNotification(t)) if t.usage.is_none()));
    }

    /// Captured live from 2.1.286 (`initialize.promptSuggestions: true`). Must not
    /// fall through to `Unknown`.
    #[test]
    fn prompt_suggestion_line_deserializes() {
        let msg: CliMessage = serde_json::from_str(
            r#"{"type":"prompt_suggestion","suggestion":"yes","uuid":"592e29e6-9d04-4c3f-ba0b-81893e7e0e4a","session_id":"62510dae-de04-4678-81a3-406bda65d630"}"#,
        )
        .unwrap();
        match msg {
            CliMessage::PromptSuggestion(p) => assert_eq!(p.suggestion, "yes"),
            other => panic!("expected prompt_suggestion, got {}", other.kind()),
        }
    }

    #[test]
    fn unknown_type_is_tolerated_not_an_error() {
        let msg: CliMessage =
            serde_json::from_str(r#"{"type":"some_future_type","foo":1}"#).unwrap();
        assert!(msg.is_unknown());
    }

    /// D6: `fd_skip{from,to}` parses into a known variant, never `Unknown`.
    #[test]
    fn fd_skip_parses_the_inclusive_range() {
        let msg: CliMessage =
            serde_json::from_str(r#"{"type":"fd_skip","from":2,"to":5}"#).unwrap();
        match msg {
            CliMessage::FdSkip(s) => {
                assert_eq!(s.from, 2);
                assert_eq!(s.to, 5);
            }
            other => panic!("expected fd_skip, got {}", other.kind()),
        }
    }

    /// `fd_attach.skip` is optional: an older daemon (or one that ignored
    /// `--supports-skip` for this attach) omits it entirely, and that must NOT
    /// fail the handshake — see [`FdAttachMsg::skip`]'s doc for why nothing
    /// client-side branches on this either way.
    #[test]
    fn fd_attach_skip_field_is_optional() {
        let without: CliMessage = serde_json::from_str(
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}"#,
        )
        .unwrap();
        assert!(matches!(without, CliMessage::FdAttach(a) if a.skip.is_none()));

        let with: CliMessage = serde_json::from_str(
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"skip":true}"#,
        )
        .unwrap();
        assert!(matches!(with, CliMessage::FdAttach(a) if a.skip == Some(true)));
    }

    /// `fd_attach.bypass_available` (flightdeckd's own `frames::fd_attach`): read when a
    /// daemon sends it, `None` from an older one — which must still attach.
    #[test]
    fn fd_attach_bypass_availability_is_optional() {
        let older: CliMessage = serde_json::from_str(
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"busy":false,"pending":[]}"#,
        )
        .unwrap();
        assert!(matches!(older, CliMessage::FdAttach(a) if a.bypass_available.is_none()));
        let newer: CliMessage = serde_json::from_str(
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"bypass_available":false}"#,
        )
        .unwrap();
        assert!(matches!(newer, CliMessage::FdAttach(a) if a.bypass_available == Some(false)));
    }

    /// `fd_attach.background` (cap `attach-tasks`) in the daemon's own wire shape
    /// (`tasks::Task::attach_entry`: absent fields omitted), `None` from an older daemon.
    #[test]
    fn fd_attach_background_is_read_in_the_daemons_shape() {
        let older: CliMessage =
            serde_json::from_str(r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0}"#).unwrap();
        assert!(matches!(older, CliMessage::FdAttach(a) if a.background.is_none()));
        let newer: CliMessage = serde_json::from_str(
            r#"{"type":"fd_attach","conversation":"c1","epoch":"e1","replay_from":0,"background":[
                {"task_id":"bt","kind":"bash","task_type":"local_bash","description":"dev server","tool_use_id":"tu_dev","command":"pnpm dev"},
                {"task_id":"dr","kind":"other","task_type":"dream","ambient":true}]}"#,
        )
        .unwrap();
        let CliMessage::FdAttach(a) = newer else { panic!("expected fd_attach") };
        let bg = a.background.unwrap();
        assert_eq!(bg.len(), 2);
        assert_eq!(bg[0].kind.as_deref(), Some("bash"));
        assert_eq!(bg[0].command.as_deref(), Some("pnpm dev"));
        assert_eq!(bg[0].tool_use_id.as_deref(), Some("tu_dev"));
        assert_eq!(bg[1].ambient, Some(true));
        assert!(bg[1].description.is_none());
    }

    #[test]
    fn control_messages_classify_without_typing_their_bodies() {
        let req: CliMessage = serde_json::from_str(
            r#"{"type":"control_request","request_id":"abc","request":{"subtype":"can_use_tool"}}"#,
        )
        .unwrap();
        assert_eq!(req.kind(), "control_request");

        let cancel: CliMessage =
            serde_json::from_str(r#"{"type":"control_cancel_request","request_id":"abc"}"#).unwrap();
        assert!(matches!(cancel, CliMessage::ControlCancelRequest { .. }));
    }

    /// Lines captured live on 2.1.354: a warning meant for the user, and the notification that
    /// says a session is not in the Code Mode it was asked to run in.
    #[test]
    fn informational_and_notification_lines_carry_their_text() {
        let info: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"informational","content":"This session was in Code Mode (experimental), which is off here.","level":"warning","uuid":"e6d974fe-0cae-4009-864f-4dc807dfd9bc","session_id":"s","written_at":"2026-12-21T21:03:38.261Z"}"#,
        )
        .unwrap();
        assert!(matches!(
            info,
            CliMessage::System(SystemMsg::Informational { level: Some(l), content: Some(_), tool_use_id: None, .. }) if l == "warning"
        ));
        let note: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"notification","key":"code-mode-opt-in","text":"Code Mode (experimental) isn't available","code_mode_refusal":"entrypoint","priority":"high","color":"warning","uuid":"8c97492d-a6ce-487d-98df-9ce82895d04d","session_id":"s"}"#,
        )
        .unwrap();
        assert!(matches!(note, CliMessage::System(SystemMsg::Notification { key: Some(k), .. }) if k == "code-mode-opt-in"));
        // A field of another type than today's costs that field, not the line.
        let odd: CliMessage = serde_json::from_str(
            r#"{"type":"system","subtype":"api_retry","attempt":2,"max_retries":null,"error_status":"529","error":{"kind":"x"}}"#,
        )
        .unwrap();
        assert!(matches!(
            odd,
            CliMessage::System(SystemMsg::ApiRetry { attempt: Some(2), max_retries: None, error_status: None, error: None, .. })
        ));
    }

    /// The line captured live (claude 2.1.293) after a URL elicitation the user accepted:
    /// a routine subtype, not drift.
    #[test]
    fn elicitation_complete_is_a_known_system_subtype() {
        let line = r#"{"type":"system","subtype":"elicitation_complete","mcp_server_name":"probe","elicitation_id":"el-probe-1","uuid":"010a2240-6c49-4411-927d-600e4cd1caf9","session_id":"cb080600-72c2-4466-80c2-f468bca4a079"}"#;
        let msg: CliMessage = serde_json::from_str(line).unwrap();
        assert!(matches!(msg, CliMessage::System(SystemMsg::ElicitationComplete)));
    }
}
