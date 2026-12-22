//! History restore — rebuild a past conversation from Claude's own transcript.
//!
//! Claude Code writes a full JSON-lines transcript for every session at
//! `<config>/projects/<cwd-slug>/<session_id>.jsonl`. When we resume a
//! conversation with `claude --resume`, the CLI does **not** re-stream that
//! history as stream-json — it just initializes and waits — so the live event
//! path delivers nothing and the UI would show an empty conversation.
//!
//! We read the transcript ourselves and normalize it into the same
//! [`ConversationItem`]s the live [`Assembler`](super::assembler) produces, so
//! the UI rebuilds the conversation identically (this is what the official VS
//! Code extension does on resume).
//!
//! We locate the file by scanning every project dir for `<session_id>.jsonl`
//! (session ids are unique UUIDs) rather than reimplementing Claude's cwd→slug
//! encoding, which is lossy: both `/` and `.` map to `-`, so the slug cannot be
//! inverted and is easy to get subtly wrong.

use std::collections::HashSet;
use std::io::BufRead;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use specta::Type;

use super::assembler::{
    cli_notice, context_used_from_usage, normalize_blocks, refusal_fallback_notice, retraction_key, session_usage_from_model_usage,
    token_usage_from,
};
use super::model::{CompactInfo, ContextFill, ConversationItem, GoalState, SessionUsage};

/// Claude's config dir: `$CLAUDE_CONFIG_DIR` if set, else `$HOME/.claude`. Shared
/// with [`super::subagents`], which reads the sibling task-artifact directories.
pub(crate) fn claude_config_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".claude"))
}

/// List the project directories under `<config>/projects` — the parent of every
/// session's transcript and its sibling task-artifact dir. A genuinely-absent
/// `projects/` dir → empty (the normal "nothing on disk yet" state); a permission/IO
/// error reading it is DISTINCT and logged before returning empty, so a real failure is
/// never silently equated with "absent" (finding #4). Shared with [`super::subagents`]
/// so this error policy lives in ONE place.
pub(crate) fn project_dirs(config_dir: &Path) -> Vec<PathBuf> {
    let projects = config_dir.join("projects");
    match std::fs::read_dir(&projects) {
        Ok(rd) => rd.flatten().map(|e| e.path()).collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => {
            eprintln!("[history] cannot read projects dir {}: {e}", projects.display());
            Vec::new()
        }
    }
}

/// Find the transcript for `session_id` by scanning every project dir under
/// `config_dir/projects` for `<session_id>.jsonl`.
///
/// Only for an id that cannot leave its project dir once joined to it
/// ([`super::subagents::is_safe_id`]): a session id is a UUID from the `claude` binary — but
/// a REMOTE conversation's comes from its server's stream, and a crafted one
/// (`../../../Documents/notes`) would otherwise read, and rewind or fork, any `*.jsonl` on
/// this Mac.
fn find_transcript(config_dir: &Path, session_id: &str) -> Option<PathBuf> {
    if !super::subagents::is_safe_id(session_id) {
        return None;
    }
    let file_name = format!("{session_id}.jsonl");
    project_dirs(config_dir)
        .into_iter()
        .map(|dir| dir.join(&file_name))
        .find(|candidate| candidate.is_file())
}

/// Whether `session_id`'s transcript is on THIS Mac. Unlike [`find_transcript`], a
/// transcript store that cannot be READ (permissions, I/O) is an `Err`, never "absent":
/// the caller ([`crate::store::Store::reconcile_path_routed_conversations`]) moves a
/// conversation to a server on absence, so a read failure must not pass for it.
pub fn transcript_exists_here(session_id: &str) -> std::io::Result<bool> {
    let config = claude_config_dir()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "no home directory"))?;
    transcript_exists_in(&config, session_id)
}

fn transcript_exists_in(config_dir: &Path, session_id: &str) -> std::io::Result<bool> {
    use std::io::{Error, ErrorKind};
    // Same rule as `find_transcript`: an id that could leave its project dir names no
    // transcript here.
    if !super::subagents::is_safe_id(session_id) {
        return Ok(false);
    }
    // The failing path rides in the message: "permission denied" alone says nothing
    // about what to fix.
    let at = |path: &Path, e: Error| Error::new(e.kind(), format!("{}: {e}", path.display()));
    let projects_dir = config_dir.join("projects");
    let projects = match std::fs::read_dir(&projects_dir) {
        Ok(rd) => rd,
        // No transcript store at all: genuinely no transcript here.
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(at(&projects_dir, e)),
    };
    let file_name = format!("{session_id}.jsonl");
    // One unreadable entry must not hide a transcript sitting in another: keep looking,
    // and only report the error when the transcript was found nowhere.
    let mut first_error: Option<Error> = None;
    for entry in projects {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                first_error.get_or_insert(at(&projects_dir, e));
                continue;
            }
        };
        let dir = entry.path();
        // Project dirs only — a stray file (`.DS_Store`) cannot hold a transcript. Follows
        // symlinks, like `find_transcript` and the CLI; a dangling link holds nothing.
        match std::fs::metadata(&dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                first_error.get_or_insert(at(&dir, e));
                continue;
            }
        }
        let candidate = dir.join(&file_name);
        match candidate.try_exists() {
            Ok(true) => return Ok(true),
            Ok(false) => {}
            Err(e) => {
                first_error.get_or_insert(at(&candidate, e));
            }
        }
    }
    match first_error {
        Some(e) => Err(e),
        None => Ok(false),
    }
}

/// How long Claude Code keeps a transcript after its last write, in days — its
/// `cleanupPeriodDays` setting (default 30; 0 = transcripts are not kept). Past that, a
/// MISSING transcript proves nothing: the CLI may simply have cleaned it up. When the
/// setting cannot be read, the SHORTEST retention (1 day) is assumed, so an unreadable
/// file makes absence count as evidence less, never more.
pub fn transcript_retention_days() -> u32 {
    const DEFAULT_DAYS: u32 = 30;
    let Some(config) = claude_config_dir() else { return 1 };
    transcript_retention_days_in(&config, DEFAULT_DAYS)
}

fn transcript_retention_days_in(config_dir: &Path, default_days: u32) -> u32 {
    let path = config_dir.join("settings.json");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return default_days,
        Err(e) => {
            eprintln!("[history] cannot read {}: {e}", path.display());
            return 1;
        }
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(v) => match v.get("cleanupPeriodDays") {
            None => default_days,
            Some(days) => days.as_u64().map(|d| d.min(u32::MAX as u64) as u32).unwrap_or(1),
        },
        Err(e) => {
            eprintln!("[history] cannot parse {}: {e}", path.display());
            1
        }
    }
}

/// Load and normalize the conversation history for `session_id`, returning the
/// ordered items the UI replays. An absent or unreadable transcript yields an
/// empty vec — "no history to show" is a normal state, not an error.
pub fn load_history(session_id: &str) -> Vec<ConversationItem> {
    match claude_config_dir() {
        Some(dir) => load_history_in(&dir, session_id),
        None => Vec::new(),
    }
}

/// Whether `session_id`'s transcript (on THIS Mac) is a session that runs in Code Mode, and so
/// must be resumed in it. The CLI writes `{"type":"repl-mode","replMode":true}` as the FIRST
/// line of each run of such a session, and none at all for an ordinary one. Resumed without
/// Code Mode (a terminal, say), the session moves to the ordinary tools FOR GOOD — its marker
/// then reads `"left":true`, and asking for Code Mode again is ignored (verified on 2.1.354; an
/// older CLI refused such a resume, exit 1). `false` when the transcript cannot be found or
/// read: an ordinary spawn is the safe default.
pub fn transcript_runs_in_code_mode(session_id: &str) -> bool {
    claude_config_dir()
        .and_then(|config| find_transcript(&config, session_id))
        .is_some_and(|path| code_mode_marker_in(&path))
}

/// How much of a transcript's head [`code_mode_marker_in`] reads: the marker is the first
/// line of a run, so a session's opening lines are enough.
const CODE_MODE_SCAN_LINES: usize = 64;

/// The testable core of [`transcript_runs_in_code_mode`]: a `repl-mode` line within the head
/// says the session started in Code Mode, and only then is the rest read for the line that says
/// it left. A substring pre-filter keeps the parsing to those few lines.
fn code_mode_marker_in(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let mut started = false;
    for (i, line) in std::io::BufReader::new(file).split(b'\n').enumerate() {
        if !started && i >= CODE_MODE_SCAN_LINES {
            return false;
        }
        let Ok(line) = line else {
            return started;
        };
        let line = String::from_utf8_lossy(&line);
        if !line.contains("\"repl-mode\"") {
            continue;
        }
        let Some(marker) = serde_json::from_str::<Value>(&line)
            .ok()
            .filter(|v| v.get("type").and_then(Value::as_str) == Some("repl-mode"))
        else {
            continue;
        };
        let is = |key: &str| marker.get(key).and_then(Value::as_bool) == Some(true);
        if is("left") || !is("replMode") {
            return false;
        }
        started = true;
    }
    started
}

/// The mtime (Unix ms) of `session_id`'s transcript file, or `None` if it can't
/// be located/stat'd. Claude rewrites the transcript on every message, so its
/// mtime is a reliable proxy for "time of the last message" — used to backfill
/// `last_activity_at` for conversations that predate that column (see
/// [`crate::store::Store::backfill_last_activity`]).
pub fn transcript_mtime_ms(session_id: &str) -> Option<i64> {
    let path = find_transcript(&claude_config_dir()?, session_id)?;
    let modified = std::fs::metadata(&path).ok()?.modified().ok()?;
    let ms = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    Some(ms as i64)
}

/// [`load_history`] against an explicit config dir — the testable core (no env).
fn load_history_in(config_dir: &Path, session_id: &str) -> Vec<ConversationItem> {
    match find_transcript(config_dir, session_id) {
        Some(path) => parse_transcript(&path),
        None => Vec::new(),
    }
}

/// Read a conversation's current context FILL (used tokens only) from its transcript,
/// so the UI can render the ring the moment the conversation is opened — before any
/// new live turn reports usage. Uses the most recent MAIN-thread, real-model assistant
/// `usage` (input + cache = prompt size).
///
/// `context_window` is deliberately left `None`: the transcript carries NO authoritative
/// window, and the model name can't tell e.g. Opus-200k from Opus-1M apart (both are
/// `claude-opus-4-8`). The window comes from the live `modelUsage` and the persisted
/// per-conversation cache on the front, never guessed here. Absent/empty transcript
/// → all-`None`.
pub fn load_context_fill(session_id: &str) -> ContextFill {
    match claude_config_dir() {
        Some(dir) => load_context_fill_in(&dir, session_id),
        None => ContextFill::default(),
    }
}

fn load_context_fill_in(config_dir: &Path, session_id: &str) -> ContextFill {
    let Some(path) = find_transcript(config_dir, session_id) else {
        return ContextFill::default();
    };
    let content = match std::fs::read_to_string(&path) {
        Ok(content) => content,
        // The ring is a soft indicator (the next live turn corrects it), so a read
        // failure stays non-fatal — but log a REAL IO error (vs a benign vanished
        // file) instead of silently defaulting, matching the module's policy.
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[history] cannot read transcript for context fill {}: {e}", path.display());
            }
            return ContextFill::default();
        }
    };
    context_fill_from_str(&content)
}

/// [`load_context_fill`]'s scan over a transcript's text — the one rule for this Mac's file and
/// for a server's copy ([`crate::remote_files`]).
pub(crate) fn context_fill_from_str(content: &str) -> ContextFill {
    let mut fill = ContextFill::default();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // Sub-agent (sidechain) turns run on their own window — never let them drive
        // the conversation's meter.
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        // A compaction resets the fill to its compacted size — what a conversation reopened
        // right after a `/compact` must show, not the full context that preceded it. The
        // breakdown described the old prompt, so it goes until the next real call.
        if entry.get("subtype").and_then(Value::as_str) == Some("compact_boundary") {
            let meta = entry.get("compactMetadata").unwrap_or(&Value::Null);
            if let Some(post) = CompactInfo::from_disk(meta).post_tokens {
                fill.context_tokens = Some(post);
                fill.context_usage = None;
            }
            continue;
        }
        let Some(message) = entry.get("message") else {
            continue;
        };
        // Skip non-real-model lines (a trailing `<synthetic>` compact-boundary / injected
        // message isn't a real model call and would mis-measure the fill).
        match message.get("model").and_then(Value::as_str) {
            Some(m) if !m.is_empty() && m != "<synthetic>" => {}
            _ => continue,
        }
        // The freshest main-thread usage wins (largest accumulated context); keep
        // scanning so the LAST one sticks.
        let usage = message.get("usage");
        if let Some(used) = usage.and_then(context_used_from_usage) {
            fill.context_tokens = Some(used);
        }
        // Its breakdown, from the same line — so a reopened conversation shows what its fill
        // is made of before a single new turn runs.
        if let Some(breakdown) = usage.and_then(token_usage_from) {
            fill.context_usage = Some(breakdown);
        }
    }
    fill
}

/// Reconstruct a conversation's active `/goal` from its on-disk transcript. The CLI records
/// goal state as `attachment` lines of `type:"goal_status"` (DISK-ONLY — never on the live
/// stream), so this is the only way to know a goal is active. Lifecycle snapshots:
/// - `{met:false, sentinel:true, condition}` → goal SET (now active).
/// - `{met:false, condition, reason}` (no sentinel) → still active, unmet check (freshest reason).
/// - `{met:true, condition, reason, …}` (no sentinel) → ACHIEVED → auto-cleared (inactive).
/// - `{met:true, sentinel:true, condition}` → manually CLEARED (inactive).
///
/// This is a FORWARD scan of the WHOLE file (not a tail read): the last un-terminated goal wins,
/// exactly what the CLI's own `restoreGoalFromTranscript` does — a goal set early and never
/// terminated is still active thousands of lines later, so no suffix of the file is enough. The
/// cost is kept off the JSON parser by a raw-substring pre-filter (see the loop). Returns `None`
/// when no goal is active. An absent/unreadable transcript yields `None` (soft signal, the next
/// turn-edge refetch corrects it).
pub fn load_active_goal(session_id: &str) -> Option<GoalState> {
    let dir = claude_config_dir()?;
    load_active_goal_in(&dir, session_id)
}

fn load_active_goal_in(config_dir: &Path, session_id: &str) -> Option<GoalState> {
    let path = find_transcript(config_dir, session_id)?;
    let content = match std::fs::read_to_string(&path) {
        Ok(content) => content,
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[history] cannot read transcript for goal scan {}: {e}", path.display());
            }
            return None;
        }
    };
    active_goal_from_transcript_str(&content)
}

/// The goal scan of [`load_active_goal`] over a transcript's TEXT (the parsing half, no IO).
/// Shared with [`crate::remote_files`]: for a conversation on a paired server, the server runs the
/// SAME raw-substring pre-filter (`grep -F goal_status / local-command-stdout`) and ships the lines
/// that pass it, in file order, MINUS any line longer than `remote_files::GOAL_LINE_MAX` (64 KiB).
/// Those are tool results that merely quote a marker: a real `goal_status` attachment or `/goal`
/// stdout is a few hundred bytes, so no line this scan acts on (see the PERF note below) is ever
/// dropped — and feeding what ships here yields what the whole file would.
pub(crate) fn active_goal_from_transcript_str(content: &str) -> Option<GoalState> {
    let mut active: Option<GoalState> = None;
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        // PERF — reject a line on RAW BYTES before ever handing it to serde. This scan is not
        // rare: it runs once per Flight Deck card at mount (`seedActiveGoalOnce` fires for EVERY
        // conversation in the fleet) and again on every turn edge of a goal-bearing conversation,
        // on top of the full-file pass `load_context_fill` already makes — over transcripts that
        // routinely weigh several MB. Parsing every line into a `Value` (allocating a whole tree
        // per line, tool results and base64 images included) to then drop >99% of them is the
        // dominant cost of the whole read.
        // SAFE because only two line shapes can carry goal state, and each one names itself
        // VERBATIM in the raw JSON text: a `goal_status` attachment spells `goal_status` in its
        // `type` field, and the `/goal` stdout line spells `local-command-stdout` inside its
        // content. Both markers are plain ASCII with no character a JSON writer escapes (no
        // quote, backslash, control char or non-ASCII), so they cannot hide behind `\uXXXX` —
        // the substring test is exact, not heuristic. It is also a strict SUPERSET filter: a
        // line that merely mentions the marker still gets parsed and is rejected by the real
        // checks below, so nothing changes but the work skipped.
        if !line.contains("goal_status") && !line.contains("local-command-stdout") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // Goals are session-scoped on the main thread; a sub-agent's own transcript must not
        // drive the parent conversation's goal (mirrors the context-fill scan).
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        match entry.get("type").and_then(Value::as_str) {
            Some("attachment") => {
                let Some(att) = entry.get("attachment") else { continue };
                if att.get("type").and_then(Value::as_str) != Some("goal_status") {
                    continue;
                }
                let met = att.get("met").and_then(Value::as_bool).unwrap_or(false);
                let sentinel = att.get("sentinel").and_then(Value::as_bool).unwrap_or(false);
                match (sentinel, met) {
                    // SET snapshot — a goal is now active. Reason arrives only after the first eval.
                    (true, false) => {
                        let condition = att
                            .get("condition")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        active = Some(GoalState { condition, reason: None });
                    }
                    // Terminal snapshots — manual clear (sentinel+met) or achieved (met). Goal gone.
                    (true, true) | (false, true) => {
                        active = None;
                    }
                    // Unmet check between turns — still active, carry the freshest evaluator reason.
                    (false, false) => {
                        if let Some(goal) = active.as_mut() {
                            if let Some(reason) = att.get("reason").and_then(Value::as_str) {
                                goal.reason = Some(reason.to_string());
                            }
                        }
                    }
                }
            }
            // The `/goal` local command prints a stdout the CLI treats as authoritative when it
            // announces the end of a goal ("Goal cleared: …", "Goal achieved…", "No goal set").
            // Honour it so a stale SET sentinel with no goal_status terminal — e.g. the goal was
            // cleared while our chip was showing it — never keeps the goal alive. Same shape
            // table as [`is_goal_command_noise`], so what we HIDE and what we ACT ON can't drift.
            Some("user") => {
                if let Some(inner) = local_command_stdout(&entry) {
                    if goal_stdout_head(&inner, &GOAL_STDOUT_TERMINAL) {
                        active = None;
                    }
                }
            }
            _ => {}
        }
    }
    active
}

/// Read a conversation's cumulative, all-agent token spend from its on-disk transcript — the
/// seed of the side panel's session total on reopen, before the first live `result` refreshes
/// it (see [`SessionUsage`]).
///
/// The source is the transcript's LAST `{"type":"cost-state", modelUsage, totalCostUSD, …}`
/// line: a DISK-ONLY record the CLI writes when its process exits (and before a resume/fork
/// switch), and the very line it restores its own counters from on `--resume`. So the seed is
/// the value a resumed process will carry on from — or, when the transcript has none (the
/// process was killed before it could write one, an older CLI), `None`: the total is unknown,
/// never zero. A session whose process is still running has no fresh line yet; its last one
/// (if any) is "as of the last close".
///
/// Cheap by construction: the line is normally the file's LAST, so only the tail is read, with
/// a raw-substring pre-filter before any JSON parse; the whole file is read only when the tail
/// has no such line (see [`read_last_matching_line`]).
pub fn load_session_usage(session_id: &str) -> Option<SessionUsage> {
    let dir = claude_config_dir()?;
    load_session_usage_in(&dir, session_id)
}

fn load_session_usage_in(config_dir: &Path, session_id: &str) -> Option<SessionUsage> {
    let path = find_transcript(config_dir, session_id)?;
    read_last_matching_line(&path, "\"cost-state\"", |entry| {
        if entry.get("type").and_then(Value::as_str) != Some("cost-state") {
            return None;
        }
        let cost = entry.get("totalCostUSD").and_then(Value::as_f64);
        session_usage_from_model_usage(entry.get("modelUsage")?, cost)
    })
}

/// How much of a JSON-lines file's END [`read_last_matching_line`] reads before falling back to
/// the whole file. A `cost-state` or `token_count` line weighs about a kilobyte; the room is for
/// whatever a session appended after it (a resumed turn's first lines).
const TAIL_READ_BYTES: u64 = 256 * 1024;

/// The first line, scanning a JSON-lines file BACKWARDS, that contains `marker` verbatim and
/// that `pick` accepts once parsed — what a reader of the LAST record of some kind needs.
///
/// Reads the file's last [`TAIL_READ_BYTES`] first, and the whole file only when that tail
/// holds no accepted line. The tail's first line may be cut in half: it simply fails to parse
/// and is skipped, and the full read then sees it whole. `marker` is a PRE-FILTER only (a line
/// without it is never parsed; a line with it is still checked by `pick`), so a message that
/// merely mentions the marker cannot pass for the record. An absent or unreadable file is
/// `None` — logged when it is a real IO error, since the caller shows "unknown" either way.
pub(crate) fn read_last_matching_line<T>(
    path: &Path,
    marker: &str,
    pick: impl Fn(&Value) -> Option<T>,
) -> Option<T> {
    use std::io::{Read, Seek, SeekFrom};
    let scan = |content: &str| {
        content
            .lines()
            .rev()
            .filter(|line| line.contains(marker))
            .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok().and_then(|v| pick(&v)))
    };
    let log = |e: &std::io::Error| {
        if e.kind() != std::io::ErrorKind::NotFound {
            eprintln!("[history] cannot read {}: {e}", path.display());
        }
    };
    let mut file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) => {
            log(&e);
            return None;
        }
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len > TAIL_READ_BYTES {
        let mut tail = Vec::with_capacity(TAIL_READ_BYTES as usize);
        let read = file
            .seek(SeekFrom::Start(len - TAIL_READ_BYTES))
            .and_then(|_| file.read_to_end(&mut tail));
        match read {
            // Lossy: the cut can land inside a multi-byte character, which only ever spoils
            // the cut (first) line — the one that is incomplete anyway.
            Ok(_) => {
                if let Some(found) = scan(&String::from_utf8_lossy(&tail)) {
                    return Some(found);
                }
            }
            Err(e) => log(&e),
        }
    }
    match std::fs::read_to_string(path) {
        Ok(content) => scan(&content),
        Err(e) => {
            log(&e);
            None
        }
    }
}

/// The inner text of a `user` line whose content is a single `<local-command-stdout>…</…>`
/// (what a LOCAL slash command like `/goal` prints back). `None` for any other user line.
fn local_command_stdout(entry: &Value) -> Option<String> {
    let content = entry.get("message")?.get("content")?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|b| {
                (b.get("type").and_then(Value::as_str) == Some("text"))
                    .then(|| b.get("text").and_then(Value::as_str))
                    .flatten()
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => return None,
    };
    let t = text.trim();
    let inner = t.strip_prefix("<local-command-stdout>")?;
    Some(inner.strip_suffix("</local-command-stdout>").unwrap_or(inner).to_string())
}

/// The `/goal` local-command stdout shapes that announce the goal is GONE. Authoritative for
/// [`load_active_goal_in`]: seeing one drops the active goal even without a `goal_status` terminal.
/// `Goal cleared: <condition>` and `No goal set` are the two the CLI's non-interactive `/goal clear`
/// handler actually returns; `Goal achieved` is an Ink/TUI label kept as belt-and-braces — it can
/// only ever clear a goal that the matching `goal_status{met:true}` line clears anyway.
const GOAL_STDOUT_TERMINAL: [&str; 3] = ["Goal cleared", "Goal achieved", "No goal set"];

/// The remaining `/goal` stdout shapes — they REPORT a goal rather than end it: the `Goal set: …`
/// confirmation and the bare `/goal` status line, whose real shape is
/// `Goal active: <condition> (<n> turns)` (optionally followed by a `\nLast check: …` line). Read
/// verbatim out of the CLI's own non-interactive `/goal` handler. ⚠️ There is NO `Goal: …` stdout —
/// that spelling is an Ink/TUI label only, so a `"Goal:"` head would hide nothing the CLI emits and
/// could only ever swallow an UNRELATED command's output. Thread noise like the terminal ones, but
/// they must stay OUT of [`GOAL_STDOUT_TERMINAL`]: a status query that dropped the goal would blank
/// the chip on the very command that asks what the goal is.
///
/// Deliberately ABSENT: `Goal condition is limited to N characters (got M)`. It IS a `/goal` stdout,
/// but it reports a set that FAILED — and since the `/goal` send itself is silent (no user bubble),
/// hiding it too would leave the user with zero feedback that their goal never took.
const GOAL_STDOUT_INFO: [&str; 2] = ["Goal set", "Goal active"];

/// Does this `<local-command-stdout>` text OPEN on one of `heads`?
///
/// Deliberately an explicit table instead of the blanket `"Goal "` prefix this used to be: that
/// broad test claimed EVERY local command whose output happens to start with the word "Goal"
/// ("Goal oriented review complete", "Goal weights updated", …) and, since a match means the
/// message is dropped from the thread, it would have made another command's output vanish with no
/// trace — exactly the silent loss the zero-silent-error rule forbids. A head only matches when
/// the text ENDS there or continues with punctuation/space, so "Goal settings…" can't pass as
/// "Goal set" and "Goal activity log" can't pass as "Goal active". Shapes are read verbatim out of
/// the CLI's non-interactive `/goal` handler (see also memory `goal-feature-wire`).
fn goal_stdout_head(inner: &str, heads: &[&str]) -> bool {
    let inner = inner.trim_start();
    heads.iter().any(|head| match inner.strip_prefix(head) {
        Some(rest) => {
            let ends_here = |c: char| c.is_whitespace() || c.is_ascii_punctuation();
            rest.is_empty() || rest.starts_with(ends_here)
        }
        None => false,
    })
}

/// Is this user-message text pure `/goal` PLUMBING that the dedicated goal UI (target icon +
/// composer chip) represents, and must NOT appear in the thread? Two families stay hidden:
///   - every `/goal` `<local-command-stdout>` response (set / cleared / achieved / bare status /
///     "No goal set") — the known shapes ONLY, never a stdout that merely opens on "Goal";
///   - a `/goal clear` or bare-status ECHO — clearing/querying is chip plumbing.
///
/// A `/goal <condition>` SET echo is DELIBERATELY not noise: the user asked to SEE the goal they
/// set, so it flows through as a normal user message and renders as a "Goal set" card (front
/// `goalCommand.tsx`). The two are told apart by the echo's `<command-args>`: empty or "clear" =
/// plumbing, a real condition = SET. (Live, our own SET echo never reaches here — it is dropped as
/// `was_ours` and shown by the optimistic bubble; this governs the reload path and remote SETs.)
pub(crate) fn is_goal_command_noise(text: &str) -> bool {
    let t = text.trim_start();
    if t.starts_with("<command-name>/goal</command-name>") {
        return goal_echo_is_plumbing(t);
    }
    if let Some(rest) = t.strip_prefix("<local-command-stdout>") {
        return goal_stdout_head(rest, &GOAL_STDOUT_TERMINAL)
            || goal_stdout_head(rest, &GOAL_STDOUT_INFO);
    }
    false
}

/// A `/goal` command echo is plumbing (drop it) when its `<command-args>` are empty (a bare status
/// query) or exactly "clear" — the cases the target chip already represents. A real condition is a
/// SET and must render in the thread. A missing `<command-args>` tag counts as empty → plumbing.
fn goal_echo_is_plumbing(echo: &str) -> bool {
    let args = command_args(echo).unwrap_or("").trim();
    args.is_empty() || args.eq_ignore_ascii_case("clear")
}

/// The inner text of a slash-command echo's `<command-args>…</command-args>`, if present. Tolerates
/// a missing closing tag (the CLI has shipped unterminated wrappers — see `strip_wrapper`) by
/// taking the remainder, so an unterminated SET still counts as a real condition rather than empty.
fn command_args(text: &str) -> Option<&str> {
    let start = text.find("<command-args>")? + "<command-args>".len();
    let rest = &text[start..];
    Some(match rest.find("</command-args>") {
        Some(end) => &rest[..end],
        None => rest,
    })
}

/// What to do with a `user` line the CLI injected but did NOT flag (no `isMeta` on disk,
/// no `isSynthetic` live) — the shapes that leak on BOTH surfaces because there is no
/// provenance field to key on, only the text itself.
pub(crate) enum InjectedText {
    /// Pure plumbing a dedicated UI already represents → drop it from the thread.
    Drop,
    /// Real information that the human nonetheless did not say → surface it as a timeline
    /// notice, never as a user bubble. Dropping these outright would be a silent loss.
    Notice { subtype: &'static str, message: String },
}

/// The two `[Request interrupted by user…]` lines the CLI writes when a turn is cut short
/// (Stop, a denied tool, or a session teardown). Matched by EXACT equality, not by prefix:
/// across 3 559 real transcripts all 126 occurrences are the bare sentence alone on the
/// line, and an exact test can never swallow a human message that merely opens with these
/// words. Neither carries `isMeta`, `isSynthetic` nor `isSidechain` — the text is the only
/// signal there is.
const INTERRUPTED_LINES: [&str; 2] = [
    "[Request interrupted by user]",
    "[Request interrupted by user for tool use]",
];

/// Classify a `user` line's text when no provenance flag is available.
///
/// Shared by BOTH surfaces on purpose — `history.rs::push_user_text` (reload) and
/// `assembler.rs::ingest_user` (live) call this one body, the pattern already proven by
/// [`is_goal_command_noise`]: one implementation, two call sites, no way for the two
/// renderings of the same line to drift apart.
///
/// `None` = a genuine human turn; render the bubble.
pub(crate) fn classify_injected_text(text: &str) -> Option<InjectedText> {
    let t = text.trim();
    // `/goal` plumbing — the dedicated goal UI (target icon + composer chip) represents it.
    if is_goal_command_noise(t) {
        return Some(InjectedText::Drop);
    }
    if INTERRUPTED_LINES.contains(&t) {
        return Some(InjectedText::Notice {
            subtype: "interrupted",
            message: t.trim_start_matches('[').trim_end_matches(']').to_string(),
        });
    }
    // The stdout of any OTHER local slash command ("Compacted", "Set model to opus",
    // "Login successful", …). Real feedback — show it, attributed to the command rather
    // than to the user. `/goal`'s own stdout never reaches here (dropped above).
    if let Some(inner) = strip_wrapper(t, "local-command-stdout") {
        let message = inner.trim().to_string();
        return Some(if message.is_empty() || is_compact_stdout(&message) {
            // Nothing to show and nothing lost — an empty stdout carries no information, and
            // `/compact`'s "Compacted" is said better by the compaction separator (the
            // `compact_boundary` that precedes it, on both surfaces).
            InjectedText::Drop
        } else {
            InjectedText::Notice { subtype: "command_output", message }
        });
    }
    // The wrapper the CLI puts around locally-run command output. DISK-ONLY in practice
    // (`isMeta:true`, and a live probe never saw it on stdout), so this is defensive: if a
    // future binary stops flagging it, it still can't become a bubble.
    if strip_wrapper(t, "local-command-caveat").is_some() {
        return Some(InjectedText::Drop);
    }
    None
}

/// `/compact`'s own stdout ("Compacted", seen with and without a trailing space). A FAILED
/// `/compact` says something else, so it still reaches the thread.
fn is_compact_stdout(message: &str) -> bool {
    message
        .strip_prefix("Compacted")
        .is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric()))
}

/// Is this user line the echo of a `/compact` command? Field order varies across CLI versions
/// (`<command-name>` first today, `<command-message>` first on older transcripts).
fn is_compact_command_echo(text: &str) -> bool {
    text.trim_start().starts_with('<') && text.contains("<command-name>/compact</command-name>")
}

/// The inner text of `<tag>…</tag>` when `t` is exactly that wrapper, else `None`.
/// The closing tag is tolerated as missing (the CLI has shipped unterminated wrappers).
fn strip_wrapper<'a>(t: &'a str, tag: &str) -> Option<&'a str> {
    let inner = t.strip_prefix(&format!("<{tag}>"))?;
    Some(inner.strip_suffix(&format!("</{tag}>")).unwrap_or(inner))
}

/// The attribution envelope one conversation wraps around a message it sends another through
/// the app's `send_message` / `create_conversation` tools (mirror of the front's
/// `agentMessage.ts`). ⚠️ NOT `<agent-message>`: the claude CLI owns that tag — it frames a
/// sub-agent's hand-back as `<agent-message from="…">` and its renderer matches it.
const AGENT_MESSAGE_OPEN: &str = "<flightdeck-message>";
const AGENT_MESSAGE_CLOSE: &str = "</flightdeck-message>";

/// Does this text OPEN on an agent-message envelope (the front's strict gate — prose that merely
/// mentions the tag never does)?
pub(crate) fn is_agent_message(text: &str) -> bool {
    text.trim_start().starts_with(AGENT_MESSAGE_OPEN)
}

/// What an agent-to-agent message SAYS: the body of its attribution envelope (mirror of the
/// front's `agentMessage.ts` parse: strict open-on-the-tag gate, body from the first `<body>`
/// to the LAST `</body>`). A listing shows the message, never the tags. Anything else —
/// including an envelope with an empty body — comes back unchanged.
pub(crate) fn unwrap_agent_message(text: &str) -> &str {
    let Some(rest) = text.trim_start().strip_prefix(AGENT_MESSAGE_OPEN) else {
        return text;
    };
    let Some(open) = rest.find("<body>") else {
        return text;
    };
    let start = open + "<body>".len();
    let end = rest
        .rfind("</body>")
        .filter(|&e| e >= start)
        .or_else(|| rest.rfind(AGENT_MESSAGE_CLOSE).filter(|&e| e >= start))
        .unwrap_or(rest.len());
    let body = rest[start..end].trim();
    if body.is_empty() {
        text
    } else {
        body
    }
}

/// Strip the `<ide_opened_file>…</ide_opened_file>` banner the IDE integration PREPENDS to
/// a real prompt, in the same content array. Unlike everything in
/// [`classify_injected_text`], this one must NOT drop the line: the human's actual message
/// follows it and would be lost with it.
pub(crate) fn strip_ide_banner(text: &str) -> &str {
    let t = text.trim_start();
    let Some(rest) = t.strip_prefix("<ide_opened_file>") else {
        return text;
    };
    match rest.split_once("</ide_opened_file>") {
        Some((_, after)) => after.trim_start_matches('\n'),
        // Unterminated banner: nothing trustworthy follows, keep the text as-is rather
        // than guess where it ends.
        None => text,
    }
}

fn parse_transcript(path: &Path) -> Vec<ConversationItem> {
    match std::fs::read_to_string(path) {
        Ok(content) => restore_items_from_str(&content),
        // `find_transcript` already proved the file exists, so NotFound is a rare race
        // (deleted underfoot) — still "nothing to show", not an error.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        // A REAL read error (permissions / IO) on a file we know exists: don't
        // collapse it to an empty conversation — say the history couldn't be read.
        Err(e) => {
            eprintln!("[history] cannot read transcript {}: {e}", path.display());
            vec![history_notice(format!(
                "Unable to read this conversation's history: {e}"
            ))]
        }
    }
}

/// A MAIN conversation transcript's text, restored into the items the UI replays — the one
/// rule for this Mac's file and for a server's copy ([`crate::remote_files`]). Sidechain
/// (sub-agent) turns are skipped: the root Task/Agent tool_use + its result still show, and
/// the sub-agent's own transcript is read separately (see [`super::subagents`]).
pub(crate) fn restore_items_from_str(content: &str) -> Vec<ConversationItem> {
    let (mut items, skipped) = parse_transcript_str(content, true);
    // Malformed lines were silently dropped before — restoring fewer turns than
    // the transcript holds, with no hint. Surface it as a timeline notice so a
    // partially-restored conversation is never silently incomplete.
    if skipped > 0 {
        items.push(history_notice(format!(
            "{skipped} history line(s) were unreadable — some messages may be missing."
        )));
    }
    items
}

/// A timeline notice carrying a history-restore problem (unreadable / partially
/// corrupt transcript). Rendered as a visible error bubble by the UI — restoring a
/// conversation must never drop messages silently.
pub(crate) fn history_notice(message: String) -> ConversationItem {
    ConversationItem::Notice {
        subtype: "history_error".to_string(),
        detail: json!({ "message": message }),
    }
}

/// The [`retraction_key`] of every line a refusal fallback took back. The transcript keeps the
/// refused attempt, so a reload must drop it as the live thread did, the way the CLI's own
/// reader does. The substring test spares a fleet of ordinary transcripts any extra parsing.
fn retracted_line_keys(content: &str) -> HashSet<String> {
    let mut keys = HashSet::new();
    for line in content.lines().filter(|l| l.contains("retractedMessageUuids")) {
        let Ok(entry) = serde_json::from_str::<Value>(line.trim()) else { continue };
        let retracts = match entry.get("type").and_then(Value::as_str) {
            Some("user" | "assistant") => true,
            Some("system") => entry.get("subtype").and_then(Value::as_str) == Some("model_refusal_fallback"),
            _ => false,
        };
        if !retracts {
            continue;
        }
        let uuids = entry.get("retractedMessageUuids").and_then(Value::as_array);
        keys.extend(uuids.into_iter().flatten().filter_map(Value::as_str).map(|u| retraction_key(u).to_string()));
    }
    keys
}

/// Normalize a JSON-lines transcript into [`ConversationItem`]s plus the COUNT of
/// malformed lines that had to be skipped (so the caller can surface a "history may be
/// incomplete" notice). When `skip_sidechain` is true, sub-agent (`isSidechain:true`)
/// turns are dropped — the behavior the main conversation restore wants. A SUB-AGENT's
/// own transcript is itself entirely sidechain, so [`super::subagents`] calls this with
/// `skip_sidechain = false` to keep every line.
pub(crate) fn parse_transcript_str(
    content: &str,
    skip_sidechain: bool,
) -> (Vec<ConversationItem>, usize) {
    let mut items = Vec::new();
    let mut skipped = 0usize;
    // A MANUAL compaction's separator, held back until the next rendered item. On disk the
    // boundary is written BEFORE the `/compact` echo that caused it, while live the user's
    // `/compact` bubble is shown first and the separator lands under it — so the reload
    // places it after that echo to read the same way. Any other item flushes it in place.
    let mut pending_compact: Option<ConversationItem> = None;
    let retracted = retracted_line_keys(content);
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            skipped += 1; // tolerate a malformed line, never abort the restore — but count it
            continue;
        };
        if skip_sidechain && entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if entry.get("type").and_then(Value::as_str) != Some("system")
            && entry.get("uuid").and_then(Value::as_str).is_some_and(|u| retracted.contains(retraction_key(u)))
        {
            continue;
        }
        let before = items.len();
        match entry.get("type").and_then(Value::as_str) {
            Some("user") => push_user(&entry, &mut items),
            Some("assistant") => push_assistant(&entry, &mut items),
            // The one attachment that carries a turn: a message another conversation sent, or
            // a sub-agent's report, landing mid-turn (see `push_queued_agent_message`).
            Some("attachment") => push_queued_agent_message(&entry, &mut items),
            // The one `system` line rendered: a compaction → the thread separator.
            Some("system") if entry.get("subtype").and_then(Value::as_str) == Some("compact_boundary") => {
                if let Some(held) = pending_compact.take() {
                    items.push(held);
                }
                let info = CompactInfo::from_disk(entry.get("compactMetadata").unwrap_or(&Value::Null));
                let manual = info.trigger.as_deref() == Some("manual");
                let mut notice = info.into_notice();
                // The line's identity, as the live path stamps it: a remote attach replaying the
                // same line over this restored history then keeps ONE separator.
                if let (ConversationItem::Notice { detail, .. }, Some(uuid)) =
                    (&mut notice, entry.get("uuid").and_then(Value::as_str).filter(|u| !u.is_empty()))
                {
                    detail["source_id"] = Value::String(uuid.to_string());
                }
                if manual {
                    pending_compact = Some(notice);
                } else {
                    items.push(notice);
                }
                continue;
            }
            Some("system") if entry.get("subtype").and_then(Value::as_str) == Some("model_refusal_fallback") => {
                let text = |key: &str| entry.get(key).and_then(Value::as_str);
                items.push(refusal_fallback_notice(
                    text("content"),
                    text("originalModel"),
                    text("fallbackModel"),
                    text("uuid"),
                ));
            }
            // A warning the CLI addressed to the user, as the live thread shows it.
            Some("system")
                if entry.get("subtype").and_then(Value::as_str) == Some("informational")
                    && entry.get("toolUseID").is_none() =>
            {
                let text = |key: &str| entry.get(key).and_then(Value::as_str);
                items.extend(cli_notice(text("content"), text("level"), text("uuid")));
            }
            // mode / other system lines / file-history-snapshot / summary / … —
            // bookkeeping the UI does not render.
            _ => {}
        }
        if items.len() > before {
            if let Some(held) = pending_compact.take() {
                match &items[before..] {
                    [ConversationItem::UserMessage { text, .. }] if is_compact_command_echo(text) => {
                        items.push(held)
                    }
                    _ => items.insert(before, held),
                }
            }
        }
    }
    if let Some(held) = pending_compact {
        items.push(held);
    }
    (items, skipped)
}

/// A `user` transcript line is either a real prompt (string or text blocks) or
/// the delivery vehicle for `tool_result` blocks.
fn push_user(entry: &Value, items: &mut Vec<ConversationItem>) {
    // Lines the CLI injected rather than the human typing them (command output, system
    // reminders, skill bodies, the `[Image: …]` downscale note, …) are not real turns.
    //
    // ⚠️ THREE flags, not one. Live, the wire folds them into a single `isSynthetic`
    // (`isMeta || isVisibleInTranscriptOnly` — see `UserMsg::is_synthetic`), so the reload
    // must honour the same union or the two surfaces disagree: `/compact`'s continuation
    // summary carries `isCompactSummary` + `isVisibleInTranscriptOnly` and NO `isMeta`,
    // which is exactly how a 14-20 KB internal summary used to render as a user bubble.
    let injected = ["isMeta", "isVisibleInTranscriptOnly", "isCompactSummary"]
        .iter()
        .any(|flag| entry.get(flag).and_then(Value::as_bool) == Some(true));
    let Some(content) = entry.get("message").and_then(|m| m.get("content")) else {
        return;
    };
    if injected {
        // …except a sub-agent's final report: injected too, but it is the agent's answer and
        // the thread shows it (same gate as the live `ingest_user`). This shape is the report
        // delivered at a turn START, hence not mid-turn — a mid-turn one is an attachment.
        if is_handback_origin(entry.get("origin")) {
            if let Some(text) = text_of(content) {
                push_handback(entry_uuid(entry, items), text, false, items);
            }
        }
        return;
    }
    let uuid = entry
        .get("uuid")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    match content {
        Value::String(text) => push_user_text(&uuid, text, items),
        Value::Array(blocks) => {
            let mut text = String::new();
            let mut has_image = false;
            for b in blocks {
                match b.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(t) = b.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                text.push('\n');
                            }
                            text.push_str(t);
                        }
                    }
                    Some("image") => has_image = true,
                    Some("tool_result") => items.push(ConversationItem::ToolResult {
                        tool_use_id: b
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                        content: b.get("content").cloned().unwrap_or(Value::Null),
                        is_error: b.get("is_error").and_then(Value::as_bool).unwrap_or(false),
                        parent_tool_use_id: None,
                    }),
                    _ => {}
                }
            }
            // An image-only human turn (no text block) still gets a bubble on reload —
            // a "[image]" placeholder, consistent with the history-list excerpt — instead
            // of vanishing (the base64 itself is never rendered as text).
            if text.trim().is_empty() && has_image {
                push_user_text(&uuid, "[image]", items);
            } else {
                push_user_text(&uuid, &text, items);
            }
        }
        _ => {}
    }
}

fn push_user_text(uuid: &str, text: &str, items: &mut Vec<ConversationItem>) {
    // Strip the IDE's "user opened a file" banner glued in front of a real prompt before
    // anything else — the prompt itself must survive.
    let text = strip_ide_banner(text);
    if text.trim().is_empty() {
        return;
    }
    // Injected lines with no provenance flag (`/goal` plumbing, `[Request interrupted by
    // user]`, another command's stdout). Same body as the live path — see
    // [`classify_injected_text`].
    match classify_injected_text(text) {
        Some(InjectedText::Drop) => return,
        Some(InjectedText::Notice { subtype, message }) => {
            // `source_id`: the line's identity, as the live path stamps it — a remote attach
            // replaying this line over the restored history keeps ONE notice (never rendered).
            let mut detail = json!({ "message": message });
            if !uuid.is_empty() {
                detail["source_id"] = Value::String(uuid.to_string());
            }
            items.push(ConversationItem::Notice { subtype: subtype.to_string(), detail });
            return;
        }
        None => {}
    }
    // Already restored from its `queued_command` attachment (it landed mid-turn): never twice.
    if is_agent_message(text) && has_user_message(items, text) {
        return;
    }
    items.push(ConversationItem::UserMessage {
        id: uuid.to_string(),
        text: text.to_string(),
        parent_tool_use_id: None,
        // A transcript restore is already chronological → appended, never spliced.
        replay: false,
        mid_turn: false,
    });
}

fn has_user_message(items: &[ConversationItem], text: &str) -> bool {
    items
        .iter()
        .any(|i| matches!(i, ConversationItem::UserMessage { text: t, .. } if t == text))
}

/// A message another conversation sent while this one was mid-turn.
///
/// ⚠️ The CLI writes NO `user` line for a prompt it queued and injected into a running turn:
/// the only trace on disk is an `attachment{type:"queued_command", prompt}` line at the
/// injection point (verified on 2.1.272). Skipping attachments made such a message vanish on
/// reload — and with it the target of the sender's jump to its arrival.
///
/// Scoped to the app's own envelope on purpose. A human's queued prompt restored here would
/// get rewind/fork controls whose text locator only knows `user` lines, and the CLI's own
/// queued lines (task notifications) are plumbing. The one CLI line restored is a sub-agent's
/// hand-back (`origin.handback`): its report, which the thread shows on both surfaces.
fn push_queued_agent_message(entry: &Value, items: &mut Vec<ConversationItem>) {
    let Some(att) = entry.get("attachment") else {
        return;
    };
    if att.get("type").and_then(Value::as_str) != Some("queued_command") {
        return;
    }
    if is_handback_origin(att.get("origin").or_else(|| entry.get("origin"))) {
        if let Some(text) = att.get("prompt").and_then(text_of) {
            push_handback(entry_uuid(entry, items), text, true, items);
        }
        return;
    }
    if [entry, att]
        .iter()
        .any(|v| v.get("isMeta").and_then(Value::as_bool) == Some(true))
    {
        return;
    }
    let Some(text) = att.get("prompt").and_then(text_of) else {
        return;
    };
    if !is_agent_message(&text) || has_user_message(items, &text) {
        return;
    }
    items.push(ConversationItem::UserMessage {
        id: entry_uuid(entry, items),
        text,
        parent_tool_use_id: None,
        replay: false,
        mid_turn: true,
    });
}

/// Is this line a sub-agent's final report — its `SubagentHandback` call, which the CLI
/// injects into the parent thread as `origin:{kind:"peer", handback:true, from, senderTaskId,
/// name, body}`? The line is flagged injected (`isMeta` on disk, `isSynthetic` live) like every
/// other CLI line, but it is the one the thread must SHOW: without it a background agent's
/// report appeared nowhere, only the summary the model wrote of it. Keyed on this structural
/// origin, never on the text, so a prompt quoting the frame can't pass for a report.
pub(crate) fn is_handback_origin(origin: Option<&Value>) -> bool {
    origin.is_some_and(|o| {
        o.get("kind").and_then(Value::as_str) == Some("peer")
            && o.get("handback").and_then(Value::as_bool) == Some(true)
    })
}

/// A sub-agent's report, restored as the user line it arrived as (the front's
/// `parseSubagentHandback` turns its `<agent-message>` frame into a report card, never a
/// bubble). `mid_turn` = it landed while the parent was working (a `queued_command`
/// attachment) rather than opening a turn of its own (a `user` line).
fn push_handback(id: String, text: String, mid_turn: bool, items: &mut Vec<ConversationItem>) {
    if text.trim().is_empty() {
        return;
    }
    items.push(ConversationItem::UserMessage {
        id,
        text,
        parent_tool_use_id: None,
        replay: false,
        mid_turn,
    });
}

/// A message's text: a plain string, or its text blocks joined by newlines.
fn text_of(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(blocks) => Some(
            blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n"),
        ),
        _ => None,
    }
}

/// A transcript line's uuid, or a position-derived stand-in when it has none (the store keys
/// a turn by its id, so an empty one would collide).
fn entry_uuid(entry: &Value, items: &[ConversationItem]) -> String {
    entry
        .get("uuid")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map_or_else(|| format!("queued-{}", items.len()), str::to_string)
}

/// An `assistant` transcript line carries an Anthropic `message` with the same
/// `content[]` shape the live assembler normalizes.
fn push_assistant(entry: &Value, items: &mut Vec<ConversationItem>) {
    let Some(message) = entry.get("message") else {
        return;
    };
    let id = message
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let blocks = normalize_blocks(message.get("content"));
    if blocks.is_empty() {
        return;
    }
    // The CLI may persist one logical assistant turn (same message id) across
    // several lines; merge them into a single message so the UI shows one bubble
    // and the store's id-dedup never drops the later blocks.
    if !id.is_empty() {
        if let Some(ConversationItem::AssistantMessage {
            id: prev_id,
            blocks: prev_blocks,
            ..
        }) = items.last_mut()
        {
            if *prev_id == id {
                prev_blocks.extend(blocks);
                return;
            }
        }
    }
    items.push(ConversationItem::AssistantMessage {
        id,
        blocks,
        parent_tool_use_id: None,
        // Claude targets rewind/fork by prompt text — no Codex turn id.
        turn_id: None,
    });
}

// ============================================================================
// Rewind — truncate a conversation's transcript at a chosen message.
//
// "Resume from here" cuts the on-disk transcript so the conversation ends
// just before a genuine human-prompt boundary, then the app re-spawns
// `claude --resume` on the shortened file. VERIFIED (live probe, binary 2.1.187):
// resume HONOURS a truncated transcript — the dropped turns do not survive in the
// resumed context, and there is no hidden cache; the file is resolved by the
// cwd→slug mapping, so the same `session_id` file under the conversation's cwd is
// read fresh. Cutting ONLY at a genuine human-prompt boundary guarantees the kept
// history always ends on a COMPLETE assistant response — never a dangling `tool_use`
// whose `tool_result` (delivered as a later `user` line) was dropped.
// ============================================================================

/// What a rewind removed, returned to the UI.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct RewindOutcome {
    /// For a USER-message rewind, the text of the removed prompt so the composer can be
    /// re-seeded with it ("go back to this prompt"). `None` for an assistant-message rewind
    /// (its response is kept; the user just continues with a new message).
    pub removed_prompt: Option<String>,
    /// How many transcript lines were dropped. `0` means nothing followed the target —
    /// a no-op (the conversation already ended there), and the file is left untouched.
    pub removed_lines: usize,
}

/// The result of a fork ("branch a new conversation here"): the freshly-written
/// branch conversation (ready to bring into the app via `reactivateDiskConversation`) and,
/// for a USER-message fork, the removed prompt text to seed the new conversation's composer.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ForkOutcome {
    pub conversation: DiskConversation,
    pub removed_prompt: Option<String>,
}

/// The prompt text of a GENUINE human turn at line `i` (a real bubble the user sees) —
/// `None` for a tool_result delivery, a meta/sidechain line, or an assistant line.
/// Reuses [`first_user_text`] so a cut boundary matches exactly what the history excerpt
/// treats as a prompt. Gating on `type == "user"` is required: `first_user_text` alone
/// would also return an assistant line's text blocks.
fn human_prompt_at(parsed: &[Option<Value>], i: usize) -> Option<String> {
    let v = parsed.get(i)?.as_ref()?;
    if v.get("type").and_then(Value::as_str) != Some("user") {
        return None;
    }
    first_user_text(v)
}

/// A stable comparison key for matching a LIVE user turn's text (from the front) against an
/// on-disk human-prompt line, tolerant of the two shapes the SAME action takes on each side:
/// - a slash command typed live ("/foo bar") vs its persisted header
///   ("&lt;command-name&gt;/foo&lt;/command-name&gt;…") — both reduce to the command token "/foo";
/// - the image placeholder ("[image]") stays itself;
/// - a plain prompt maps to itself.
/// MUST mirror the front's `promptMatchKey` (ConductorThread) so occurrence counting agrees.
fn prompt_match_key(text: &str) -> String {
    let t = text.trim();
    // Persisted slash-command header → the command name only.
    if let Some(name) = extract_tag(t, "command-name") {
        return name.trim().to_string();
    }
    // Raw slash command typed live → its command token (drop args so "/foo a" ≡ the header).
    if t.starts_with('/') {
        return t.split_whitespace().next().unwrap_or(t).to_string();
    }
    t.to_string()
}

/// Text between `<tag>` and `</tag>`, if present.
fn extract_tag(text: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let rest = &text[start..];
    let end = rest.find(&close)?;
    Some(rest[..end].to_string())
}

/// The removed prompt as USABLE composer text: `None` for the image placeholder (nothing to
/// re-type), the reconstructed "/cmd args" for a persisted slash-command header, else the
/// text verbatim. Keeps the composer re-seed clean instead of dumping raw &lt;command-*&gt; XML.
fn clean_prompt_for_composer(text: &str) -> Option<String> {
    if text.trim() == "[image]" {
        return None;
    }
    if let Some(name) = extract_tag(text, "command-name") {
        let args = extract_tag(text, "command-args").unwrap_or_default();
        let args = args.trim();
        let name = name.trim();
        return Some(if args.is_empty() { name.to_string() } else { format!("{name} {args}") });
    }
    Some(text.to_string())
}

/// Resolve where to cut the transcript for a rewind/fork at `target_id`, returning the cut
/// line index (keep `[0, cut)`, drop the rest) and, for a USER target, the removed prompt as
/// clean composer text.
///
/// - USER target: located by its top-level `uuid` (= the front's user `Turn.id` for a
///   RESUMED conversation). A LIVE turn instead carries a synthetic front id (`user_N`) that
///   never appears on disk, so we FALL BACK to matching by [`prompt_match_key`] over
///   `target_text` (tolerant of slash/image shapes). `occurrence` (the front's index among
///   identical-key prompts) disambiguates repeats — critical since short prompts ("ok",
///   "continue") recur; without it the fallback would silently cut at the LAST repeat. An
///   occurrence the disk does NOT have is REFUSED, never re-pointed at another repeat (see
///   the note at the match below). The cut lands ON the prompt (it and everything after are
///   dropped). Refused on the first prompt (would leave an unresumable, turn-less file).
/// - ASSISTANT target: located by `message.id` (stable both live and on disk). The cut lands
///   at the NEXT genuine human prompt, keeping the whole response + its tool_results intact.
fn resolve_cut(
    raw: &[&str],
    parsed: &[Option<Value>],
    target_id: &str,
    target_is_user: bool,
    target_text: Option<&str>,
    occurrence: Option<usize>,
) -> Result<(usize, Option<String>), String> {
    if target_is_user {
        // 1. Exact top-level `uuid` match (a resumed conversation's real transcript id).
        let mut ti = (0..raw.len()).find(|&i| {
            parsed[i].as_ref().and_then(|v| v.get("uuid").and_then(Value::as_str)) == Some(target_id)
                && human_prompt_at(parsed, i).is_some()
        });
        // 2. Fallback for a LIVE turn (synthetic id): match by key, disambiguated by the
        //    front's occurrence index; fall back to the LAST match only if unspecified.
        if ti.is_none() {
            if let Some(text) = target_text {
                let key = prompt_match_key(text);
                let matches: Vec<usize> = (0..raw.len())
                    .filter(|&i| human_prompt_at(parsed, i).map(|t| prompt_match_key(&t)) == Some(key.clone()))
                    .collect();
                ti = match occurrence {
                    // ⚠️ An occurrence the transcript does NOT have means the front and the
                    // disk disagree about WHICH of the identical prompts this is (a turn the
                    // file never persisted, a live-only synthetic turn shifting the count).
                    // NEVER slide to another repeat: the rewind truncates IN PLACE, so cutting
                    // at the LAST "ok" when the user clicked the FIRST destroys every turn in
                    // between and still reports success. Refuse and say so. The fork shares
                    // this locator and refuses too: it is non-destructive, but branching at a
                    // prompt the user did not click is just as silently wrong, and the remedy
                    // is the same one line of advice (reload → real on-disk uuids, path 1).
                    Some(o) if !matches.is_empty() => Some(*matches.get(o).ok_or_else(|| {
                        format!(
                            "This message no longer lines up with the transcript: the app is \
                             targeting repeat #{} of an identical prompt, but only {} of them \
                             are on disk. Reload the conversation and try again.",
                            o + 1,
                            matches.len()
                        )
                    })?),
                    // No line matches the key at all → the generic "not found" below.
                    Some(_) => None,
                    // No disambiguation asked for: the LAST match, as before.
                    None => matches.last().copied(),
                };
            }
        }
        let ti = ti.ok_or_else(|| "target message not found in the transcript".to_string())?;
        let has_prior_turn = (0..ti).any(|i| human_prompt_at(parsed, i).is_some());
        if !has_prior_turn {
            return Err(
                "Cannot resume before the first message of the conversation.".to_string(),
            );
        }
        let removed = human_prompt_at(parsed, ti).and_then(|t| clean_prompt_for_composer(&t));
        Ok((ti, removed))
    } else {
        // An assistant turn may span several lines sharing one `message.id` — take its
        // LAST line, then cut at the NEXT genuine human prompt after it.
        let mut ai = None;
        for i in (0..raw.len()).rev() {
            let is_target = parsed[i]
                .as_ref()
                .and_then(|v| v.get("message").and_then(|m| m.get("id")).and_then(Value::as_str))
                == Some(target_id);
            if is_target {
                ai = Some(i);
                break;
            }
        }
        let ai = ai.ok_or_else(|| "target response not found in the transcript".to_string())?;
        let next_human = (ai + 1..raw.len()).find(|&i| human_prompt_at(parsed, i).is_some());
        Ok((next_human.unwrap_or(raw.len()), None))
    }
}

/// Read a transcript and split it into raw (verbatim) lines + their parsed values, kept
/// index-aligned. Shared by rewind and fork.
fn read_transcript_lines(path: &Path) -> Result<(String, Vec<Option<Value>>), String> {
    let content = std::fs::read_to_string(path)
        .map_err(|e| format!("could not read the transcript: {e}"))?;
    let parsed: Vec<Option<Value>> =
        content.lines().map(|l| serde_json::from_str::<Value>(l.trim()).ok()).collect();
    Ok((content, parsed))
}

/// Can a rewind at `target_id` be resolved? Runs exactly [`rewind_transcript`]'s locator and
/// throws the result away — READ-ONLY, nothing is truncated.
///
/// Exists because rewinding is a two-step move whose steps can't be reordered: the live
/// session must be stopped BEFORE the file is truncated (an alive writer would corrupt it),
/// but a target that can't be located only fails at truncation time — so an unresolvable
/// target used to kill the session and THEN report failure, leaving the user with a dead
/// session, an error banner, and the message still there. Ask first, kill second.
pub fn check_rewind_target(
    session_id: &str,
    target_id: &str,
    target_is_user: bool,
    target_text: Option<&str>,
    occurrence: Option<usize>,
) -> Result<(), String> {
    let config_dir =
        claude_config_dir().ok_or_else(|| "Claude config directory not found".to_string())?;
    let path = find_transcript(&config_dir, session_id)
        .ok_or_else(|| "conversation transcript not found".to_string())?;
    let (content, parsed) = read_transcript_lines(&path)?;
    let raw: Vec<&str> = content.lines().collect();
    resolve_cut(&raw, &parsed, target_id, target_is_user, target_text, occurrence).map(|_| ())
}

/// Truncate `session_id`'s transcript at `target_id` (rewind the conversation IN PLACE).
/// Env wrapper around the testable [`rewind_transcript_in`] core. See [`resolve_cut`].
pub fn rewind_transcript(
    session_id: &str,
    target_id: &str,
    target_is_user: bool,
    target_text: Option<&str>,
    occurrence: Option<usize>,
) -> Result<RewindOutcome, String> {
    let config_dir = claude_config_dir()
        .ok_or_else(|| "Claude config directory not found".to_string())?;
    rewind_transcript_in(&config_dir, session_id, target_id, target_is_user, target_text, occurrence)
}

fn rewind_transcript_in(
    config_dir: &Path,
    session_id: &str,
    target_id: &str,
    target_is_user: bool,
    target_text: Option<&str>,
    occurrence: Option<usize>,
) -> Result<RewindOutcome, String> {
    let path = find_transcript(config_dir, session_id)
        .ok_or_else(|| "conversation transcript not found".to_string())?;
    let (content, parsed) = read_transcript_lines(&path)?;
    let raw: Vec<&str> = content.lines().collect();

    let (cut_index, removed_prompt) =
        resolve_cut(&raw, &parsed, target_id, target_is_user, target_text, occurrence)?;

    let removed_lines = raw.len() - cut_index;
    if removed_lines == 0 {
        // Nothing after the target — the conversation already ends here. Leave the file
        // untouched (a no-op the UI can surface as "nothing to rewind").
        return Ok(RewindOutcome { removed_prompt, removed_lines: 0 });
    }

    // Rewrite the kept lines verbatim via a temp file + atomic rename, so a crash
    // mid-write can never leave a half-truncated (corrupt) transcript in place.
    let kept = &raw[..cut_index];
    let body = if kept.is_empty() { String::new() } else { format!("{}\n", kept.join("\n")) };
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("transcript");
    let tmp = path.with_file_name(format!(".{file_name}.rewind-tmp"));
    std::fs::write(&tmp, &body)
        .map_err(|e| format!("could not write the truncated transcript: {e}"))?;
    std::fs::rename(&tmp, &path)
        .map_err(|e| format!("could not replace the transcript: {e}"))?;

    Ok(RewindOutcome { removed_prompt, removed_lines })
}

/// Fork a NEW conversation branched at `target_id` (NON-destructive: the original
/// transcript is untouched). Writes the kept history to a fresh `<new_uuid>.jsonl` in the
/// SAME project dir (so `--resume` resolves it under the same cwd slug), rewriting each
/// line's `sessionId` to the new id, then head-reads it back into a [`DiskConversation`]
/// the UI turns into a real conversation. Env wrapper around [`fork_transcript_in`].
pub fn fork_transcript(
    session_id: &str,
    target_id: &str,
    target_is_user: bool,
    target_text: Option<&str>,
    occurrence: Option<usize>,
) -> Result<ForkOutcome, String> {
    let config_dir = claude_config_dir()
        .ok_or_else(|| "Claude config directory not found".to_string())?;
    fork_transcript_in(&config_dir, session_id, target_id, target_is_user, target_text, occurrence)
}

fn fork_transcript_in(
    config_dir: &Path,
    session_id: &str,
    target_id: &str,
    target_is_user: bool,
    target_text: Option<&str>,
    occurrence: Option<usize>,
) -> Result<ForkOutcome, String> {
    let path = find_transcript(config_dir, session_id)
        .ok_or_else(|| "conversation transcript not found".to_string())?;
    let (content, parsed) = read_transcript_lines(&path)?;
    let raw: Vec<&str> = content.lines().collect();

    let (cut_index, removed_prompt) =
        resolve_cut(&raw, &parsed, target_id, target_is_user, target_text, occurrence)?;

    // The branch needs a fresh session id AND filename (a session id IS its file stem). Write
    // it beside the original so the cwd→slug resolution that `--resume` relies on still holds.
    let new_id = uuid::Uuid::new_v4().to_string();
    let new_path = path.with_file_name(format!("{new_id}.jsonl"));

    // Rewrite each kept line's `sessionId` to the new id (parsed, not verbatim, since the id
    // is embedded per line); a rare unparseable line is copied through as-is.
    let mut out = String::new();
    for (i, line) in raw[..cut_index].iter().enumerate() {
        match &parsed[i] {
            Some(v) => {
                let mut v = v.clone();
                if v.get("sessionId").is_some() {
                    v["sessionId"] = Value::String(new_id.clone());
                }
                out.push_str(&v.to_string());
                out.push('\n');
            }
            None => {
                out.push_str(line);
                out.push('\n');
            }
        }
    }
    std::fs::write(&new_path, &out)
        .map_err(|e| format!("could not write the forked conversation: {e}"))?;

    // Head-read the new file back into the same row shape the history panel uses.
    let conversation = scan_disk_conversation(&new_path)
        .ok_or_else(|| "the forked conversation could not be re-read".to_string())?;
    Ok(ForkOutcome { conversation, removed_prompt })
}

// ============================================================================
// On-disk conversation HISTORY (the search-history panel).
//
// Lists EVERY conversation transcript on disk — including ones the app has
// forgotten (no SQLite row, "orphans") — with the cheap head-read metadata the
// panel shows, plus a cached full-text search index. The PREVIEW reuses
// [`load_history`] (a full parse of one transcript), so nothing here re-renders
// messages. Two passes by design (finding #Option-A): the LIST is a bounded
// head-read so the panel opens instantly; the heavier full-text INDEX is built
// lazily off that path (see the `HistoryIndex` managed state on the IPC side).
// ============================================================================

/// How far into a transcript the listing head-read scans before giving up on the
/// optional `ai-title`. The cwd and first human message sit in the first lines and
/// trigger an early break; this only bounds the worst case of a title-less file, so
/// we never read a whole (possibly huge) transcript just to LIST it.
/// Shared with the Codex rollout scanner ([`super::codex::history`]).
pub(crate) const HEAD_SCAN_LINES: usize = 256;

/// The identifying excerpt (first human message) is flattened to one line and capped
/// at this many chars. Shared with the Codex rollout scanner so both backends' rows
/// truncate identically.
pub(crate) const EXCERPT_CHARS: usize = 120;

/// Once the cwd + first human message are known, how many more lines to read looking
/// for the optional `ai-title` before stopping. The title line sits right after the
/// first user+assistant exchange, so a small window catches it; a title-LESS
/// transcript (every Tosse-native conversation — the binary is asked NOT to persist a
/// title) then costs only a couple of parses instead of the full HEAD_SCAN_LINES cap.
const TITLE_GRACE_LINES: usize = 24;

/// Per-conversation searchable-body cap (bytes). Bounds the index's memory and
/// per-query scan on a very long conversation; the overflow is dropped (logged once
/// per build — never a silent truncation). Shared with the Codex rollout indexer.
pub(crate) const INDEX_BODY_CAP: usize = 200_000;

/// One conversation discovered on disk — the cheap "head-read" row the history panel
/// lists. NO full parse here (that's [`load_history`], used by the preview). Field
/// names are snake_case to match the other IPC payloads; the front consumes this
/// shape directly (it is a transient view, not a persisted domain record).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct DiskConversation {
    /// Claude's session UUID (= transcript file stem). Join key to a SQLite row and
    /// the `--resume` target.
    pub session_id: String,
    /// Real absolute cwd the session ran in (read from the transcript itself — the
    /// dir slug is lossy and can't be inverted back to a path).
    pub cwd: String,
    /// Repo root derived from `cwd` (an app worktree segment stripped). Drives the
    /// panel's repo grouping and the repo to (re)create on reactivation.
    pub repo_root: String,
    /// Git branch captured in the transcript, if any (a label hint).
    pub git_branch: Option<String>,
    /// Auto-generated title (`ai-title` line), if the CLI wrote one — the nicest
    /// label for an orphan that has no SQLite name.
    pub title: Option<String>,
    /// First human message, flattened + capped — the row's identifying line.
    pub excerpt: String,
    /// Transcript mtime (Unix ms) ≈ time of the last message. Recency sort key.
    pub mtime_ms: i64,
    /// Agent backend this conversation ran on (`"claude"` | `"codex"`). Drives the
    /// panel's backend badge and — on reactivation — which conversation `kind` (and
    /// which cold-history reader) the front creates. Claude rows read from `~/.claude`
    /// transcripts; Codex rows from `~/.codex` rollouts.
    pub backend: String,
    /// The paired server whose disk holds this conversation's transcript (`MachineRecord.id`),
    /// `None` = this Mac. A conversation is the pair (machine, session): its preview is read
    /// THERE and it is reopened as a conversation running THERE — never resolved by its path
    /// on this Mac, where the same path can name another folder or nothing.
    #[serde(default)]
    pub machine_id: Option<String>,
}

/// App convention: a worktree lives at `<repo>/.claude/worktrees/<branch>` (see the
/// `EnterWorktree` tooling). Roll such a cwd back up to `<repo>` so every worktree of
/// a repo groups under — and reactivates into — the one repo, matching the front's
/// existing longest-prefix association. A non-worktree cwd is its own root.
pub fn repo_root_from_cwd(cwd: &str) -> String {
    match cwd.find("/.claude/worktrees/") {
        Some(idx) => cwd[..idx].to_string(),
        None => cwd.to_string(),
    }
}

/// List every conversation found on disk, most-recent-first — BOTH backends: Claude's
/// transcripts (`~/.claude/projects`) and Codex's rollouts (`~/.codex/sessions`), merged
/// and re-sorted so a mixed history reads as one recency-ordered list.
pub fn list_disk_conversations() -> Vec<DiskConversation> {
    let mut out = match claude_config_dir() {
        Some(dir) => list_disk_conversations_in(&dir),
        None => Vec::new(),
    };
    out.extend(super::codex::list_codex_disk_conversations());
    // Re-sort the merged set: each backend's scan is internally ordered, but the two
    // interleave by time (a recent Codex thread must sit above an older Claude one).
    out.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms));
    out
}

fn list_disk_conversations_in(config_dir: &Path) -> Vec<DiskConversation> {
    let mut out: Vec<DiskConversation> = transcript_files_in(config_dir)
        .iter()
        .filter_map(|path| scan_disk_conversation(path))
        .collect();
    out.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms));
    out
}

/// Every main-thread transcript file under `<config>/projects/*/` — the exact set the disk
/// listing ([`list_disk_conversations_in`]) and the search index ([`build_search_index_in`])
/// read, and the global search ([`crate::search`]) enumerates. Top-level
/// `<session_id>.jsonl` only: a sub-agent's transcript lives in a `subagents/` sub-dir,
/// never a conversation of its own. Unordered.
pub(crate) fn transcript_files_in(config_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for dir in project_dirs(config_dir) {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in rd.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            out.push(path);
        }
    }
    out
}

/// Milliseconds since the Unix epoch of a file's mtime, `0` when unavailable. The
/// recency key shared by the disk listing ([`scan_disk_conversation`]) and the search
/// index ([`index_one`]) — kept in one place so the two always order conversations the
/// same way.
pub(crate) fn file_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Bounded head-read of one transcript → its listing row, or `None` for an
/// empty/aborted session (no human message) which is filtered out as noise. Shared with
/// the global search, which caches these rows per file so a typing-driven search does
/// not re-read every transcript head.
pub(crate) fn scan_disk_conversation(path: &Path) -> Option<DiskConversation> {
    let session_id = path.file_stem()?.to_str()?.to_string();
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ms = file_mtime_ms(&meta);

    let file = std::fs::File::open(path).ok()?;
    let reader = std::io::BufReader::new(file);
    // An unreadable line ends the head-read, as it always did.
    let lines = reader.lines().map_while(Result::ok);
    scan_conversation_lines(session_id, mtime_ms, lines)
}

/// [`scan_disk_conversation`] over a transcript's lines, wherever they were read — this Mac's
/// file, or the lines a paired server's pre-filter shipped
/// ([`crate::remote_files::history`]). The row is `backend: "claude"`, `machine_id: None`; a
/// server's reader stamps its own machine.
pub(crate) fn scan_conversation_lines<S: AsRef<str>>(
    session_id: String,
    mtime_ms: i64,
    lines: impl Iterator<Item = S>,
) -> Option<DiskConversation> {
    let mut cwd: Option<String> = None;
    let mut git_branch: Option<String> = None;
    let mut title: Option<String> = None;
    let mut excerpt: Option<String> = None;
    // The line index after which to stop once cwd + excerpt are known (a short grace
    // window to still catch an `ai-title` line). `None` until both are found.
    let mut settle_at: Option<usize> = None;

    for (i, line) in lines.enumerate().take(HEAD_SCAN_LINES) {
        let line = line.as_ref().trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if cwd.is_none() {
            if let Some(c) = entry.get("cwd").and_then(Value::as_str) {
                if !c.is_empty() {
                    cwd = Some(c.to_string());
                }
            }
        }
        if git_branch.is_none() {
            if let Some(b) = entry.get("gitBranch").and_then(Value::as_str) {
                if !b.is_empty() {
                    git_branch = Some(b.to_string());
                }
            }
        }
        match entry.get("type").and_then(Value::as_str) {
            Some("ai-title") => {
                if let Some(t) = entry.get("aiTitle").and_then(Value::as_str) {
                    let t = t.trim();
                    if !t.is_empty() {
                        title = Some(t.to_string());
                    }
                }
            }
            Some("user") if excerpt.is_none() => {
                if let Some(t) = first_user_text(&entry) {
                    excerpt = Some(flatten_truncate(&t, EXCERPT_CHARS));
                }
            }
            _ => {}
        }
        // A title is the best label, but the excerpt is REQUIRED (the noise filter below
        // drops a row with none) and the cwd is what groups it under a repo. A recent CLI
        // writes the `ai-title` line FIRST — before any user message — so breaking on the
        // title alone would return here with no excerpt and silently drop every such
        // conversation from the list (while `index_one`, which reads the whole file, still
        // indexes it → list/index diverge and search hits get dropped on the front). Only
        // stop early once everything is actually in hand.
        if cwd.is_some() && excerpt.is_some() && title.is_some() {
            break;
        }
        // Otherwise, once cwd + excerpt are known, read only a short grace window more
        // (to catch a title) then stop — so the common title-less case stays cheap.
        if cwd.is_some() && excerpt.is_some() {
            match settle_at {
                None => settle_at = Some(i + TITLE_GRACE_LINES),
                Some(limit) if i >= limit => break,
                _ => {}
            }
        }
    }

    // Noise filter: no human message → aborted/empty session, never listed. Kept in
    // lock-step with `index_one`'s filter so the index never holds a row the list can't
    // show (else a search hit would be silently dropped on the front).
    let excerpt = excerpt?;
    let cwd = cwd.unwrap_or_default();
    let repo_root = repo_root_from_cwd(&cwd);
    Some(DiskConversation {
        session_id,
        cwd,
        repo_root,
        git_branch,
        title,
        excerpt,
        mtime_ms,
        backend: "claude".to_string(),
        machine_id: None,
    })
}

/// The text of a `user` transcript line IF it is a real human prompt — `None` for a
/// meta / sidechain line or a `tool_result`-only delivery (no human text). Mirrors
/// [`push_user`]'s filtering so the listed excerpt is the same first prompt the
/// preview shows.
///
/// ⚠️ "Mirrors" is load-bearing and was once only half-true: this ran two of the flag
/// checks and NONE of the text ones, so 134 real conversations were listed (and indexed,
/// and — with no ai-title — NAMED) by raw plumbing XML their own thread deliberately hides.
/// Every filter `push_user`/`push_user_text` applies must be applied here too.
fn first_user_text(entry: &Value) -> Option<String> {
    let injected = ["isMeta", "isVisibleInTranscriptOnly", "isCompactSummary"]
        .iter()
        .any(|flag| entry.get(flag).and_then(Value::as_bool) == Some(true));
    if injected {
        return None;
    }
    if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let content = entry.get("message").and_then(|m| m.get("content"))?;
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => {
            let mut t = String::new();
            let mut has_image = false;
            for b in blocks {
                match b.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(s) = b.get("text").and_then(Value::as_str) {
                            if !t.is_empty() {
                                t.push(' ');
                            }
                            t.push_str(s);
                        }
                    }
                    Some("image") => has_image = true,
                    _ => {}
                }
            }
            // An image-only human turn (e.g. a screenshot sent with no caption) is real
            // content — give it a placeholder excerpt so the conversation is still listed
            // and indexed, instead of being discarded as an empty "noise" session.
            if t.trim().is_empty() && has_image {
                return Some("[image]".to_string());
            }
            t
        }
        _ => return None,
    };
    // Same text-level filtering as the thread: an excerpt must never show what the
    // conversation itself hides (a `/goal` echo, `[Request interrupted by user]`, another
    // command's stdout), and the IDE banner must be peeled off the prompt it precedes.
    let text = strip_ide_banner(&text);
    if text.trim().is_empty() || classify_injected_text(text).is_some() {
        None
    } else {
        Some(unwrap_agent_message(text).to_string())
    }
}

/// The concatenated text blocks of an `assistant` line (for the search body).
fn assistant_text(entry: &Value) -> String {
    let Some(Value::Array(blocks)) = entry.get("message").and_then(|m| m.get("content")) else {
        return String::new();
    };
    let mut t = String::new();
    for b in blocks {
        if b.get("type").and_then(Value::as_str) == Some("text") {
            if let Some(s) = b.get("text").and_then(Value::as_str) {
                if !t.is_empty() {
                    t.push(' ');
                }
                t.push_str(s);
            }
        }
    }
    t
}

/// Who wrote a searchable message — the two kinds of conversation text that search covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MessageRole {
    User,
    Assistant,
}

impl MessageRole {
    /// The wire spelling (`"user"` | `"assistant"`) the IPC payloads carry.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            MessageRole::User => "user",
            MessageRole::Assistant => "assistant",
        }
    }
}

/// One searchable message of a conversation: a main-thread human prompt or the assistant's
/// prose — never tool output, thinking, or a sub-agent's turn. Produced by the per-backend
/// extractors ([`searchable_message`] here, its Codex twin in `codex::history`), which are
/// the SINGLE definition of "what a conversation says" shared by the history-panel index and
/// the global search, so the two can never disagree on what is findable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SearchableMessage {
    pub role: MessageRole,
    pub text: String,
}

/// The searchable message carried by ONE transcript line, if any: a real human prompt
/// ([`first_user_text`] — same filtering as the thread) or a non-empty assistant prose
/// ([`assistant_text`]). Sub-agent (`isSidechain`) lines are excluded — they run on their
/// own thread, consistent with the main-thread preview.
fn searchable_message(entry: &Value) -> Option<SearchableMessage> {
    if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    match entry.get("type").and_then(Value::as_str) {
        Some("user") => first_user_text(entry).map(|text| SearchableMessage {
            role: MessageRole::User,
            text,
        }),
        Some("assistant") => {
            let text = assistant_text(entry);
            (!text.is_empty()).then_some(SearchableMessage {
                role: MessageRole::Assistant,
                text,
            })
        }
        _ => None,
    }
}

/// Call `f` with every parseable JSON line of `path`, in order. Lines are decoded LOSSILY
/// (one odd byte never hides the rest of the file) and a malformed/partial line is skipped
/// — the last line of a transcript being appended live is routinely incomplete. Only a real
/// I/O failure (open/read) is an error, returned so the caller can surface it. Shared by the
/// Claude and Codex full-file message extractors.
pub(crate) fn for_each_json_line(path: &Path, mut f: impl FnMut(&Value)) -> std::io::Result<()> {
    let file = std::fs::File::open(path)?;
    let mut reader = std::io::BufReader::new(file);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        if reader.read_until(b'\n', &mut buf)? == 0 {
            return Ok(());
        }
        let line = String::from_utf8_lossy(&buf);
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(entry) = serde_json::from_str::<Value>(line) {
            f(&entry);
        }
    }
}

/// Every searchable message of one Claude transcript, in order — the full, UNCAPPED
/// per-message view of the text [`index_one`] folds into one capped body. `Err` only when
/// the file cannot be opened/read.
pub(crate) fn searchable_messages(path: &Path) -> std::io::Result<Vec<SearchableMessage>> {
    let mut out = Vec::new();
    for_each_json_line(path, |entry| {
        if let Some(message) = searchable_message(entry) {
            out.push(message);
        }
    })?;
    Ok(out)
}

/// Collapse all whitespace to single spaces and cap at `max` chars (… elided).
pub(crate) fn flatten_truncate(s: &str, max: usize) -> String {
    let flat = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        flat
    } else {
        let head: String = flat.chars().take(max).collect();
        format!("{head}…")
    }
}

// ---- Full-text search index ------------------------------------------------

/// A conversation's full searchable text, built once and cached (see the
/// `HistoryIndex` managed state on the IPC side). Holds the FOLDED (lowercased +
/// accent-stripped) haystacks for matching plus the original body for snippets.
pub struct IndexedConversation {
    pub session_id: String,
    /// The paired server this conversation lives on, `None` = this Mac — carried onto its
    /// [`SearchHit`] so a hit joins the row of the right machine.
    pub machine_id: Option<String>,
    title_fold: String,
    excerpt_fold: String,
    body_fold: String,
    /// Original (unfolded) body, for cutting a readable snippet around a hit. Has the
    /// SAME char count as `body_fold` ([`fold`] is 1 char → 1 char), so a char index
    /// into one maps to the other.
    body: String,
    mtime_ms: i64,
}

impl IndexedConversation {
    /// Build an index row from raw (unfolded) `title`/`excerpt`/`body`. Used by the Codex
    /// backend, which derives the same searchable shape from a rollout — keeping the
    /// folding + field layout in ONE place so Claude and Codex rows score identically
    /// (and the [`fold`] 1-char→1-char snippet invariant holds for both).
    pub(crate) fn from_text(
        session_id: String,
        title: &str,
        excerpt: &str,
        body: String,
        mtime_ms: i64,
    ) -> Self {
        IndexedConversation {
            session_id,
            machine_id: None,
            title_fold: fold(title),
            excerpt_fold: fold(excerpt),
            body_fold: fold(&body),
            body,
            mtime_ms,
        }
    }

    /// The searchable body, as indexed (tests compare two readers of one transcript).
    #[cfg(test)]
    pub(crate) fn body(&self) -> &str {
        &self.body
    }
}

/// A search result: which conversation matched, its relevance score, and a short
/// snippet around the first body hit (empty when only title/excerpt matched).
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SearchHit {
    pub session_id: String,
    /// Where the matching conversation lives (`None` = this Mac): a hit is the pair
    /// (machine, session), like the row it ranks.
    #[serde(default)]
    pub machine_id: Option<String>,
    pub score: i64,
    pub snippet: String,
}

/// Build the full-text index over every main-thread transcript of BOTH backends
/// (Claude transcripts + Codex rollouts). Heavy (reads each file in full) — callers run
/// it once, off the panel-open path, and cache it.
pub fn build_search_index() -> Vec<IndexedConversation> {
    let mut out = match claude_config_dir() {
        Some(dir) => build_search_index_in(&dir),
        None => Vec::new(),
    };
    out.extend(super::codex::build_codex_search_index());
    out
}

fn build_search_index_in(config_dir: &Path) -> Vec<IndexedConversation> {
    transcript_files_in(config_dir)
        .iter()
        .filter_map(|path| index_one(path))
        .collect()
}

pub(crate) fn index_one(path: &Path) -> Option<IndexedConversation> {
    let session_id = path.file_stem()?.to_str()?.to_string();
    let mtime_ms = std::fs::metadata(path)
        .ok()
        .map(|m| file_mtime_ms(&m))
        .unwrap_or(0);
    let file = std::fs::File::open(path).ok()?;
    let reader = std::io::BufReader::new(file);
    index_conversation_lines(session_id, mtime_ms, reader.lines().map_while(Result::ok))
}

/// [`index_one`] over a transcript's lines, wherever they were read (this Mac's file, or what a
/// paired server's pre-filter shipped) — the ONE definition of a conversation's searchable text.
/// `machine_id: None`; a server's reader stamps its own.
pub(crate) fn index_conversation_lines<S: AsRef<str>>(
    session_id: String,
    mtime_ms: i64,
    lines: impl Iterator<Item = S>,
) -> Option<IndexedConversation> {
    let mut title = String::new();
    let mut excerpt = String::new();
    let mut body = String::new();
    let mut truncated = false;

    for line in lines {
        let line = line.as_ref().trim();
        if line.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        // Sub-agent turns run on their own thread — keep them out of the
        // conversation's search text (consistent with the main-thread preview).
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        if entry.get("type").and_then(Value::as_str) == Some("ai-title") {
            if let Some(t) = entry.get("aiTitle").and_then(Value::as_str) {
                title = t.to_string();
            }
            continue;
        }
        // The body is exactly the searchable messages (human prompts + assistant prose),
        // defined once in `searchable_message` and shared with the global search.
        if let Some(message) = searchable_message(&entry) {
            if message.role == MessageRole::User && excerpt.is_empty() {
                excerpt = flatten_truncate(&message.text, EXCERPT_CHARS);
            }
            append_capped(&mut body, &message.text, INDEX_BODY_CAP, &mut truncated);
        }
    }
    if truncated {
        eprintln!("[history] search index: body for {session_id} capped at {INDEX_BODY_CAP} bytes");
    }
    // Same noise filter as the list (`scan_disk_conversation`): a transcript with no
    // human message is an aborted/empty session. Keeping the two in lock-step means the
    // index never contains a conversation the list can't display — otherwise a search
    // hit on such a row would be silently dropped by the front (it joins hits to the
    // listed rows by session_id).
    if excerpt.trim().is_empty() {
        return None;
    }
    Some(IndexedConversation {
        session_id,
        machine_id: None,
        title_fold: fold(&title),
        excerpt_fold: fold(&excerpt),
        body_fold: fold(&body),
        body,
        mtime_ms,
    })
}

/// Append `add` to `body` (space-separated) unless already at the byte cap. Caps at
/// `cap` + at most one message — bounds memory without an O(n²) char recount. Shared
/// with the Codex rollout indexer so both backends' bodies grow the same way.
pub(crate) fn append_capped(body: &mut String, add: &str, cap: usize, truncated: &mut bool) {
    if body.len() >= cap {
        *truncated = true;
        return;
    }
    if !body.is_empty() {
        body.push(' ');
    }
    body.push_str(add);
}

/// Lowercase + strip common Latin diacritics so search ignores case AND accents
/// ("déployé" ⇄ "deploye", "AUTH" ⇄ "auth"). Deliberately **1 char → 1 char** (NOT
/// `str::to_lowercase`, which can change length, e.g. ß→ss) so a folded match
/// position maps back to the original body for snippets. Covers the French/Latin
/// accents that actually occur in these transcripts, not every Unicode case.
fn fold(s: &str) -> String {
    s.chars().map(fold_char).collect()
}

fn fold_char(c: char) -> char {
    match c {
        'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' | 'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
        'Ç' | 'ç' => 'c',
        'È' | 'É' | 'Ê' | 'Ë' | 'è' | 'é' | 'ê' | 'ë' => 'e',
        'Ì' | 'Í' | 'Î' | 'Ï' | 'ì' | 'í' | 'î' | 'ï' => 'i',
        'Ñ' | 'ñ' => 'n',
        'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' | 'ò' | 'ó' | 'ô' | 'õ' | 'ö' => 'o',
        'Ù' | 'Ú' | 'Û' | 'Ü' | 'ù' | 'ú' | 'û' | 'ü' => 'u',
        'Ý' | 'Ÿ' | 'ý' | 'ÿ' => 'y',
        other => other.to_ascii_lowercase(),
    }
}

/// Score every indexed conversation against `query`, best-first (recency breaks
/// ties). A conversation matches only when EVERY query term is found (AND); a term
/// matches by accent/case-insensitive substring across title/excerpt/body, with a
/// light edit-distance-1 fallback on the short fields so a small typo still finds a
/// conversation by its title.
pub fn score_index<'a>(index: impl IntoIterator<Item = &'a IndexedConversation>, query: &str) -> Vec<SearchHit> {
    let terms: Vec<String> = fold(query).split_whitespace().map(str::to_string).collect();
    if terms.is_empty() {
        return Vec::new();
    }
    // (score, mtime, hit) so the recency tiebreak survives the projection to SearchHit.
    let mut scored: Vec<(i64, i64, SearchHit)> = Vec::new();
    for conv in index {
        let mut score = 0i64;
        let mut all = true;
        for term in &terms {
            let mut term_score = 0i64;
            if conv.title_fold.contains(term.as_str()) {
                term_score += 100;
            }
            if conv.excerpt_fold.contains(term.as_str()) {
                term_score += 40;
            }
            let body_hits = conv.body_fold.matches(term.as_str()).count();
            if body_hits > 0 {
                term_score += 10 + (body_hits.min(5) as i64) * 2;
            }
            // Typo tolerance: short fields only (cheap) and only if nothing matched.
            if term_score == 0 && term.chars().count() >= 4 {
                if fuzzy_token_match(&conv.title_fold, term) {
                    term_score += 25;
                } else if fuzzy_token_match(&conv.excerpt_fold, term) {
                    term_score += 15;
                }
            }
            if term_score == 0 {
                all = false;
                break;
            }
            score += term_score;
        }
        if all {
            let snippet = snippet_around(&conv.body, &conv.body_fold, &terms);
            scored.push((
                score,
                conv.mtime_ms,
                SearchHit {
                    session_id: conv.session_id.clone(),
                    machine_id: conv.machine_id.clone(),
                    score,
                    snippet,
                },
            ));
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
    scored.into_iter().map(|(_, _, h)| h).collect()
}

/// A short readable snippet of the ORIGINAL body around the first term hit, or empty
/// when no term hits the body (title/excerpt-only match). Works in CHAR indices
/// because [`fold`] is 1 char → 1 char, so `body_fold` and `body` align by char.
fn snippet_around(body: &str, body_fold: &str, terms: &[String]) -> String {
    let mut pos: Option<usize> = None;
    for t in terms {
        if let Some(byte) = body_fold.find(t.as_str()) {
            let char_idx = body_fold[..byte].chars().count();
            pos = Some(pos.map_or(char_idx, |p| p.min(char_idx)));
        }
    }
    let Some(pos) = pos else {
        return String::new();
    };
    // Map the char window [pos-40, pos+80) to byte offsets in a single pass, instead of
    // collecting the whole body into a `Vec<char>` just to slice it (the body is capped at
    // INDEX_BODY_CAP, so that Vec was up to ~200K elements allocated per hit). We stop as
    // soon as the window's end is reached — reaching it proves there is more body after the
    // snippet, which is exactly the trailing-"…" condition.
    let start_char = pos.saturating_sub(40);
    let end_char = pos + 80;
    let mut byte_start = 0usize;
    let mut byte_end: Option<usize> = None;
    for (ci, (bi, _)) in body.char_indices().enumerate() {
        if ci == start_char {
            byte_start = bi;
        }
        if ci == end_char {
            byte_end = Some(bi);
            break;
        }
    }
    let core = match byte_end {
        Some(b) => &body[byte_start..b],
        None => &body[byte_start..],
    };
    let mut s = core.split_whitespace().collect::<Vec<_>>().join(" ");
    if start_char > 0 {
        s = format!("…{s}");
    }
    if byte_end.is_some() {
        s.push('…');
    }
    s
}

/// True if any alphanumeric token of `haystack_fold` is within edit distance 1 of
/// `term` (both already folded).
fn fuzzy_token_match(haystack_fold: &str, term: &str) -> bool {
    haystack_fold
        .split(|c: char| !c.is_alphanumeric())
        .any(|tok| !tok.is_empty() && within_edit_distance_1(tok, term))
}

/// Levenshtein distance ≤ 1 (one insertion, deletion, or substitution).
fn within_edit_distance_1(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    let (mut i, mut j, mut edits) = (0usize, 0usize, 0u32);
    while i < a.len() && j < b.len() {
        if a[i] == b[j] {
            i += 1;
            j += 1;
            continue;
        }
        edits += 1;
        if edits > 1 {
            return false;
        }
        match a.len().cmp(&b.len()) {
            std::cmp::Ordering::Equal => {
                i += 1;
                j += 1;
            } // substitution
            std::cmp::Ordering::Greater => i += 1, // deletion from `a`
            std::cmp::Ordering::Less => j += 1,    // insertion into `a`
        }
    }
    // Any unconsumed tail is one more edit.
    edits as usize + (a.len() - i) + (b.len() - j) <= 1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::supervisor::model::NormalizedBlock;
    use std::io::Write;

    /// The head of a real Code Mode transcript (2.1.332): the `repl-mode` marker opens it.
    /// An ordinary session has no such line at all.
    #[test]
    fn code_mode_marker_is_read_from_the_transcript_head() {
        let base = std::env::temp_dir().join(format!("tosse-hist-codemode-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let write = |name: &str, lines: &[&str]| {
            let path = base.join(name);
            std::fs::write(&path, lines.join("\n")).unwrap();
            path
        };
        let code_mode = write(
            "cm.jsonl",
            &[
                r#"{"type":"repl-mode","replMode":true,"sessionId":"245e5b77-010f-44a5-82e7-4be1dbfaab39"}"#,
                r#"{"type":"session-owner","sessionId":"245e5b77-010f-44a5-82e7-4be1dbfaab39"}"#,
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"count words"}}"#,
            ],
        );
        let ordinary = write(
            "plain.jsonl",
            &[
                r#"{"type":"session-owner","sessionId":"d1ce047e-03cc-4b43-ba55-da2cac01edf5"}"#,
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"talk about repl-mode"}}"#,
            ],
        );
        let switched_off = write("off.jsonl", &[r#"{"type":"repl-mode","replMode":false}"#]);
        // Resumed without Code Mode (2.1.354): the head still says it started in it.
        let left = write(
            "left.jsonl",
            &[
                r#"{"type":"repl-mode","replMode":true,"sessionId":"97b99a19-a35d-425f-b009-05e6c122f509"}"#,
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"what is \"repl-mode\"?"}}"#,
                r#"{"type":"repl-mode","replMode":true,"left":true,"sessionId":"97b99a19-a35d-425f-b009-05e6c122f509"}"#,
            ],
        );
        assert!(!code_mode_marker_in(&left), "left Code Mode for good");
        let results =
            (code_mode_marker_in(&code_mode), code_mode_marker_in(&ordinary), code_mode_marker_in(&switched_off));
        let missing = code_mode_marker_in(&base.join("nope.jsonl"));
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(results, (true, false, false));
        assert!(!missing, "an unreadable transcript is an ordinary spawn");
    }

    /// Write a transcript fixture into a fake config dir and load it back through
    /// the glob-by-session-id path, asserting the normalized items match a real
    /// (user → assistant → tool) exchange.
    #[test]
    fn loads_user_assistant_and_tool_result_from_transcript() {
        // Isolated temp config dir so the test never touches the real ~/.claude.
        let base = std::env::temp_dir().join(format!("tosse-hist-{}", std::process::id()));
        let proj = base.join("projects").join("-some-cwd");
        std::fs::create_dir_all(&proj).unwrap();
        let session_id = "11111111-2222-3333-4444-555555555555";
        let mut f = std::fs::File::create(proj.join(format!("{session_id}.jsonl"))).unwrap();
        // A meta user line (skipped), a real prompt, an assistant turn with a
        // tool_use, the tool_result delivery, then the final assistant text. The
        // assistant turn is split across two same-id lines to exercise merging.
        let lines = [
            r#"{"type":"user","isMeta":true,"uuid":"m0","message":{"role":"user","content":"<system-reminder>"}}"#,
            r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"list the files"}}"#,
            r#"{"type":"assistant","uuid":"a1","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"sure"}]}}"#,
            r#"{"type":"assistant","uuid":"a2","message":{"id":"msg_1","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls"}}]}}"#,
            r#"{"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"a.txt","is_error":false}]}}"#,
            r#"{"type":"assistant","uuid":"a3","message":{"id":"msg_2","role":"assistant","content":[{"type":"text","text":"done"}]}}"#,
            // A sidechain line must be ignored.
            r#"{"type":"assistant","isSidechain":true,"uuid":"a4","message":{"id":"msg_9","role":"assistant","content":[{"type":"text","text":"subagent"}]}}"#,
        ];
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
        drop(f);

        let items = load_history_in(&base, session_id);
        std::fs::remove_dir_all(&base).ok();

        // user prompt, assistant(text+tool_use merged), tool_result, assistant(text)
        assert_eq!(items.len(), 4, "got {items:#?}");
        match &items[0] {
            ConversationItem::UserMessage { text, .. } => assert_eq!(text, "list the files"),
            other => panic!("expected UserMessage, got {other:?}"),
        }
        match &items[1] {
            ConversationItem::AssistantMessage { id, blocks, .. } => {
                assert_eq!(id, "msg_1");
                assert_eq!(blocks.len(), 2, "split same-id lines should merge");
                assert!(matches!(&blocks[0], NormalizedBlock::Text { text } if text == "sure"));
                assert!(matches!(&blocks[1], NormalizedBlock::ToolUse { name, .. } if name == "Bash"));
            }
            other => panic!("expected AssistantMessage, got {other:?}"),
        }
        match &items[2] {
            ConversationItem::ToolResult { tool_use_id, is_error, .. } => {
                assert_eq!(tool_use_id, "toolu_1");
                assert!(!is_error);
            }
            other => panic!("expected ToolResult, got {other:?}"),
        }
        match &items[3] {
            ConversationItem::AssistantMessage { id, .. } => assert_eq!(id, "msg_2"),
            other => panic!("expected AssistantMessage, got {other:?}"),
        }
    }

    /// `transcript_exists_in` feeds a repair that MOVES a conversation to a server when
    /// its transcript is absent here — so absence must be real: no store at all is
    /// "absent", a stray file in `projects/` is skipped, and an unreadable store is an
    /// error rather than "absent".
    #[test]
    fn transcript_exists_in_tells_absent_from_unreadable() {
        let base = std::env::temp_dir().join(format!("tosse-hist-exists-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        assert!(!transcript_exists_in(&base, "s1").unwrap(), "no transcript store at all");

        let projects = base.join("projects");
        std::fs::create_dir_all(projects.join("-p")).unwrap();
        std::fs::write(projects.join(".DS_Store"), b"x").unwrap();
        assert!(!transcript_exists_in(&base, "s1").unwrap(), "a stray file is no project dir");
        std::fs::write(projects.join("-p").join("s1.jsonl"), b"{}").unwrap();
        assert!(transcript_exists_in(&base, "s1").unwrap());
        assert!(!transcript_exists_in(&base, "s2").unwrap());

        // A symlinked project dir is followed (like `find_transcript` and the CLI); a
        // dangling link holds nothing.
        let elsewhere = base.join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        std::fs::write(elsewhere.join("s3.jsonl"), b"{}").unwrap();
        std::os::unix::fs::symlink(&elsewhere, projects.join("-linked")).unwrap();
        std::os::unix::fs::symlink(base.join("gone"), projects.join("-dangling")).unwrap();
        assert!(transcript_exists_in(&base, "s3").unwrap(), "found through the symlink");
        assert!(!transcript_exists_in(&base, "s4").unwrap(), "a dangling link is skipped, not an error");

        // `projects` exists but is not a readable directory: an error, never "absent".
        let broken = base.join("broken");
        std::fs::create_dir_all(&broken).unwrap();
        std::fs::write(broken.join("projects"), b"not a dir").unwrap();
        let err = transcript_exists_in(&broken, "s1").unwrap_err();
        assert!(err.to_string().contains("projects"), "the error names the path: {err}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// One unreadable project dir must not hide a transcript in another — and when the
    /// transcript is nowhere to be found, the unread dir makes it an error, not "absent".
    #[test]
    fn transcript_exists_in_looks_past_an_unreadable_project_dir() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("tosse-hist-locked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let projects = base.join("projects");
        let locked = projects.join("-a-locked");
        std::fs::create_dir_all(&locked).unwrap();
        std::fs::create_dir_all(projects.join("-b-open")).unwrap();
        std::fs::write(projects.join("-b-open").join("s1.jsonl"), b"{}").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();

        let found = transcript_exists_in(&base, "s1");
        let missing = transcript_exists_in(&base, "s2");
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_dir_all(&base);

        assert!(found.unwrap(), "the readable dir holds it");
        let err = missing.unwrap_err();
        assert!(err.to_string().contains("-a-locked"), "the error names the unread dir: {err}");
    }

    #[test]
    fn transcript_retention_reads_cleanup_period_days_and_assumes_the_shortest_when_unsure() {
        let base = std::env::temp_dir().join(format!("tosse-hist-retention-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        assert_eq!(transcript_retention_days_in(&base, 30), 30, "no settings.json: the CLI default");
        let settings = base.join("settings.json");
        std::fs::write(&settings, r#"{"model":"opus"}"#).unwrap();
        assert_eq!(transcript_retention_days_in(&base, 30), 30, "not set: the CLI default");
        std::fs::write(&settings, r#"{"cleanupPeriodDays":7}"#).unwrap();
        assert_eq!(transcript_retention_days_in(&base, 30), 7);
        std::fs::write(&settings, r#"{"cleanupPeriodDays":0}"#).unwrap();
        assert_eq!(transcript_retention_days_in(&base, 30), 0, "0 = transcripts are not kept");
        std::fs::write(&settings, r#"{"cleanupPeriodDays":"soon"}"#).unwrap();
        assert_eq!(transcript_retention_days_in(&base, 30), 1, "unreadable value: the shortest");
        std::fs::write(&settings, "{ not json").unwrap();
        assert_eq!(transcript_retention_days_in(&base, 30), 1, "malformed file: the shortest");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn missing_transcript_is_empty_not_an_error() {
        let base = std::env::temp_dir().join("tosse-hist-nope-dir");
        assert!(load_history_in(&base, "does-not-exist").is_empty());
        // Same for the context fill: no transcript → nothing seeded, not an error.
        assert_eq!(load_context_fill_in(&base, "does-not-exist"), ContextFill::default());
    }

    /// REGRESSION (task 2247ebd6): a MODEL-invoked skill's SKILL.md body lands on disk as a
    /// `user` line with `isMeta:true` (a text-block array opening on "Base directory for this
    /// skill:"). On restore it MUST be skipped — mirroring the live assembler — so a reloaded
    /// conversation never shows the body as a fake user bubble. Exercises `push_user` directly.
    #[test]
    fn skill_body_line_is_skipped_on_restore() {
        let entry: Value = serde_json::from_str(
            r#"{"type":"user","isMeta":true,"uuid":"m1","message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: /x/.claude/skills/done\n\n# Done\n…body…"}]}}"#,
        )
        .unwrap();
        let mut items = Vec::new();
        push_user(&entry, &mut items);
        assert!(items.is_empty(), "a skill's isMeta body must be skipped on restore");
    }

    /// REGRESSION (silent error): a malformed transcript line is tolerated (the good
    /// turns still restore) BUT no longer vanishes silently — a `history_error` notice
    /// is appended so the user knows the restored conversation may be incomplete.
    #[test]
    fn malformed_transcript_line_surfaces_a_history_error_notice() {
        let base = std::env::temp_dir().join(format!("tosse-hist-bad-{}", std::process::id()));
        let proj = base.join("projects").join("-some-cwd");
        std::fs::create_dir_all(&proj).unwrap();
        let session_id = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
        let mut f = std::fs::File::create(proj.join(format!("{session_id}.jsonl"))).unwrap();
        writeln!(
            f,
            r#"{{"type":"user","uuid":"u1","message":{{"role":"user","content":"hi"}}}}"#
        )
        .unwrap();
        writeln!(f, "{{ this is not valid json").unwrap();
        drop(f);

        let items = load_history_in(&base, session_id);
        std::fs::remove_dir_all(&base).ok();

        // The good line still restores…
        assert!(
            items
                .iter()
                .any(|i| matches!(i, ConversationItem::UserMessage { text, .. } if text == "hi")),
            "the well-formed turn must still be restored"
        );
        // …and the skipped malformed line surfaces a visible notice.
        assert!(
            items
                .iter()
                .any(|i| matches!(i, ConversationItem::Notice { subtype, .. } if subtype == "history_error")),
            "a skipped malformed line must surface a history_error notice"
        );
    }

    #[test]
    fn context_fill_uses_latest_real_main_thread_usage() {
        let base = std::env::temp_dir().join(format!("tosse-ctx-{}", std::process::id()));
        let proj = base.join("projects").join("-some-cwd");
        std::fs::create_dir_all(&proj).unwrap();
        let session_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let mut f = std::fs::File::create(proj.join(format!("{session_id}.jsonl"))).unwrap();
        let lines = [
            // An early small turn…
            r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","model":"claude-opus-4-8","usage":{"input_tokens":100,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":5}}}"#,
            // …then the latest real main-thread turn — this one must win.
            r#"{"type":"assistant","uuid":"a2","message":{"id":"m2","model":"claude-opus-4-8","usage":{"input_tokens":5000,"cache_creation_input_tokens":9000,"cache_read_input_tokens":15000,"output_tokens":12}}}"#,
            // A sidechain turn with bigger numbers must be ignored.
            r#"{"type":"assistant","isSidechain":true,"uuid":"a3","message":{"id":"m9","model":"claude-haiku-4-5","usage":{"input_tokens":999999,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}"#,
            // A trailing `<synthetic>` line (compact boundary / injection) must NOT
            // reset the fill — it isn't a real model call.
            r#"{"type":"assistant","uuid":"a4","message":{"id":"s","model":"<synthetic>","usage":{"input_tokens":0,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":0}}}"#,
        ];
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
        drop(f);

        let fill = load_context_fill_in(&base, session_id);
        std::fs::remove_dir_all(&base).ok();

        // 5000 + 9000 + 15000 = 29000 from the latest real main-thread turn (the
        // sidechain and the trailing synthetic line are both skipped).
        assert_eq!(fill.context_tokens, Some(29_000));
        // The window is NEVER inferred from the transcript (name can't tell 200k from
        // 1M) — it's sourced live / from the front cache.
        assert_eq!(fill.context_window, None);
    }

    /// A real `/compact`, as claude 2.1.286 writes it to disk (captured, see the fixture): the
    /// boundary line precedes the `/compact` echo that caused it.
    const CAPTURE_COMPACT_DISK: &str = include_str!("fixtures/capture_compact_disk.jsonl");

    fn notices<'a>(items: &'a [ConversationItem], wanted: &str) -> Vec<&'a Value> {
        items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::Notice { subtype, detail } if subtype == wanted => Some(detail),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_manual_compaction_restores_as_a_separator_under_its_command() {
        let (items, skipped) = parse_transcript_str(CAPTURE_COMPACT_DISK, true);
        assert_eq!(skipped, 0);
        let compactions = notices(&items, "compact_boundary");
        assert_eq!(compactions.len(), 1, "exactly one separator, got {items:?}");
        let d = compactions[0];
        assert_eq!(d["trigger"], "manual");
        assert_eq!(d["pre_tokens"], 36488);
        assert_eq!(d["post_tokens"], 5964);
        assert_eq!(d["duration_ms"], 13250);
        // Placed like the live thread shows it: the `/compact` bubble, THEN the separator —
        // although the boundary comes first on disk.
        let echo = items
            .iter()
            .position(|i| matches!(i, ConversationItem::UserMessage { text, .. } if is_compact_command_echo(text)))
            .expect("the /compact echo stays a user turn");
        let sep = items
            .iter()
            .position(|i| matches!(i, ConversationItem::Notice { subtype, .. } if subtype == "compact_boundary"))
            .unwrap();
        assert_eq!(sep, echo + 1, "the separator must sit right under the /compact bubble");
        // "Compacted" is said by the separator; the summary is never a bubble.
        assert!(notices(&items, "command_output").is_empty(), "got {items:?}");
        assert!(!items.iter().any(
            |i| matches!(i, ConversationItem::UserMessage { text, .. } if text.contains("This session is being continued"))
        ));
    }

    /// The transcript keeps the refused attempt: a reload must show what the live thread showed.
    #[test]
    fn a_refusal_fallback_reloads_as_it_ran_live() {
        let transcript = [
            r#"{"type":"assistant","uuid":"aaaaaaaa-0000-4000-8000-000000000001","message":{"id":"m_refused","role":"assistant","content":[{"type":"text","text":"refused"}]}}"#,
            r#"{"type":"assistant","uuid":"bbbbbbbb-0000-4000-8000-000000000002","message":{"id":"m_answer","role":"assistant","content":[{"type":"text","text":"answer"}]}}"#,
            // Named by a block-derived uuid: only the shared prefix matches the line above.
            r#"{"type":"system","subtype":"model_refusal_fallback","uuid":"n1","content":"Flagged. Switched to Opus 5.5.","originalModel":"claude-fable-5-2","fallbackModel":"claude-opus-5-5","retractedMessageUuids":["aaaaaaaa-0000-4000-8000-0000000000ff"]}"#,
        ]
        .join("\n");
        let (items, skipped) = parse_transcript_str(&transcript, true);
        assert_eq!(skipped, 0);
        let answers: Vec<&str> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::AssistantMessage { id, .. } => Some(id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(answers, ["m_answer"]);
        let notice = notices(&items, "model_refusal_fallback");
        assert_eq!(notice.len(), 1);
        assert_eq!(notice[0]["message"], "Flagged. Switched to Opus 5.5.");
        assert_eq!(notice[0]["to"], "Opus 5.5");
        assert_eq!(notice[0]["source_id"], "n1");
    }

    /// `retractedMessageUuids` on a line of another kind names nothing: only the lines the CLI
    /// reads it from may take a message back.
    #[test]
    fn only_a_retracting_line_retracts_on_reload() {
        let transcript = [
            r#"{"type":"assistant","uuid":"aaaaaaaa-0000-4000-8000-000000000001","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"kept"}]}}"#,
            r#"{"type":"attachment","uuid":"x","retractedMessageUuids":["aaaaaaaa-0000-4000-8000-000000000001"]}"#,
        ]
        .join("\n");
        let (items, _) = parse_transcript_str(&transcript, true);
        assert!(items.iter().any(|i| matches!(i, ConversationItem::AssistantMessage { id, .. } if id == "m1")));
    }

    #[test]
    fn an_auto_compaction_restores_in_place_and_a_held_one_never_vanishes() {
        let auto = r#"{"type":"system","subtype":"compact_boundary","content":"Conversation compacted","compactMetadata":{"trigger":"auto","preTokens":970407,"postTokens":24986,"durationMs":108596}}"#;
        let after = r#"{"type":"assistant","uuid":"a9","message":{"id":"m9","role":"assistant","content":[{"type":"text","text":"continuing"}]}}"#;
        let (items, _) = parse_transcript_str(&format!("{auto}\n{after}"), true);
        assert!(matches!(&items[0], ConversationItem::Notice { subtype, .. } if subtype == "compact_boundary"));
        assert_eq!(items.len(), 2);

        // A manual boundary followed by something OTHER than its echo is flushed in place,
        // and one at the very end of the file is not lost.
        let manual = r#"{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"manual","preTokens":10}}"#;
        let (items, _) = parse_transcript_str(&format!("{manual}\n{after}"), true);
        assert!(matches!(&items[0], ConversationItem::Notice { subtype, .. } if subtype == "compact_boundary"));
        let (items, _) = parse_transcript_str(manual, true);
        assert_eq!(notices(&items, "compact_boundary").len(), 1);
    }

    #[test]
    fn compact_stdout_is_dropped_but_other_command_output_stays() {
        for s in ["<local-command-stdout>Compacted </local-command-stdout>", "<local-command-stdout>Compacted</local-command-stdout>"] {
            assert!(matches!(classify_injected_text(s), Some(InjectedText::Drop)), "{s}");
        }
        assert!(matches!(
            classify_injected_text("<local-command-stdout>Set model to opus</local-command-stdout>"),
            Some(InjectedText::Notice { subtype: "command_output", .. })
        ));
        // A word that merely starts the same way is not /compact's stdout.
        assert!(matches!(
            classify_injected_text("<local-command-stdout>Compactedness</local-command-stdout>"),
            Some(InjectedText::Notice { .. })
        ));
    }

    #[test]
    fn context_fill_after_a_compaction_is_the_compacted_size() {
        let base = std::env::temp_dir().join(format!("tosse-ctx-compact-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";
        let lines: Vec<&str> = CAPTURE_COMPACT_DISK.lines().collect();
        write_transcript(&base, "-some-cwd", sid, &lines);
        let fill = load_context_fill_in(&base, sid);
        std::fs::remove_dir_all(&base).ok();
        // The boundary's postTokens, not the ~36k of the last call before it.
        assert_eq!(fill.context_tokens, Some(5964));
        // That call's breakdown no longer sums to the fill.
        assert_eq!(fill.context_usage, None);
    }

    #[test]
    fn session_usage_seed_reads_the_last_cost_state_line() {
        let base = std::env::temp_dir().join(format!("tosse-usage-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "11111111-2222-3333-4444-555555555555";
        write_transcript(
            &base,
            "-some-cwd",
            sid,
            &[
                // An OLDER close of the session…
                r#"{"type":"cost-state","sessionId":"x","totalCostUSD":0.5,"modelUsage":{"claude-opus-5":{"inputTokens":10,"outputTokens":20,"thinkingTokens":5,"cacheReadInputTokens":300,"cacheCreationInputTokens":40,"costUSD":0.5}}}"#,
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}"#,
                // A message that merely MENTIONS the record is not the record.
                r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"what is \"cost-state\"?"}}"#,
                // …then the latest one: it wins, both models counted, thinking not added.
                r#"{"type":"cost-state","sessionId":"x","totalCostUSD":1.25,"modelUsage":{"claude-haiku-4-5":{"inputTokens":2228,"outputTokens":31,"thinkingTokens":0,"cacheReadInputTokens":0,"cacheCreationInputTokens":0,"costUSD":0.002},"claude-opus-5":{"inputTokens":12,"outputTokens":607,"thinkingTokens":242,"cacheReadInputTokens":1000,"cacheCreationInputTokens":79877,"costUSD":1.248}}}"#,
                r#"{"type":"user","uuid":"u3","message":{"role":"user","content":"resumed"}}"#,
            ],
        );
        let u = load_session_usage_in(&base, sid).expect("a cost-state line is on disk");
        assert_eq!(
            u.total,
            crate::supervisor::model::TokenUsage {
                input: 2228 + 12,
                cache_creation: 79877,
                cache_read: 1000,
                output: 31 + 607,
            }
        );
        assert_eq!(u.cost_usd, Some(1.25));
        assert_eq!(u.per_model[0].model, "claude-opus-5");

        // No record at all (a killed process, an older CLI): unknown, never zero.
        let none = "66666666-2222-3333-4444-555555555555";
        write_transcript(
            &base,
            "-some-cwd",
            none,
            &[r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}"#],
        );
        assert_eq!(load_session_usage_in(&base, none), None);
        // No transcript at all (a remote conversation, a new one).
        assert_eq!(load_session_usage_in(&base, "missing"), None);
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn last_matching_line_falls_back_to_the_whole_file_past_the_tail() {
        let base = std::env::temp_dir().join(format!("tosse-tail-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        std::fs::create_dir_all(&base).unwrap();
        let path = base.join("t.jsonl");
        let mut f = std::fs::File::create(&path).unwrap();
        writeln!(f, r#"{{"type":"cost-state","n":1}}"#).unwrap();
        // Far more than the tail window after the record, none of it matching.
        let filler = format!(r#"{{"type":"user","pad":"{}"}}"#, "x".repeat(1000));
        for _ in 0..(TAIL_READ_BYTES / 1000 + 50) {
            writeln!(f, "{filler}").unwrap();
        }
        drop(f);
        let pick = |v: &Value| v.get("n").and_then(Value::as_u64);
        assert_eq!(read_last_matching_line(&path, "\"cost-state\"", pick), Some(1));
        // A record inside the tail is found without the full read, and the LAST one wins.
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(f, r#"{{"type":"cost-state","n":2}}"#).unwrap();
        writeln!(f, "{filler}").unwrap();
        drop(f);
        assert_eq!(read_last_matching_line(&path, "\"cost-state\"", pick), Some(2));
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn active_goal_tracks_set_unmet_achieved_and_clear() {
        let base = std::env::temp_dir().join(format!("tosse-goal-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();

        // (1) A goal SET (sentinel + not met) then TWO unmet checks with different reasons → still
        //     active, and the FRESHEST (last) reason wins (exercises the overwrite across turns).
        let sid1 = "11111111-1111-1111-1111-111111111111";
        write_transcript(&base, "-p", sid1, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"all tests pass"}}"#,
            r#"{"type":"assistant","uuid":"a","message":{"model":"claude-opus-4-8"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"condition":"all tests pass","reason":"5 tests still failing"}}"#,
            r#"{"type":"assistant","uuid":"b","message":{"model":"claude-opus-4-8"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"condition":"all tests pass","reason":"3 tests still failing"}}"#,
        ]);
        let g = load_active_goal_in(&base, sid1).expect("goal active");
        assert_eq!(g.condition, "all tests pass");
        assert_eq!(g.reason.as_deref(), Some("3 tests still failing")); // the LAST reason, not "5 tests"

        // (2) Goal ACHIEVED (met, no sentinel) → cleared.
        let sid2 = "22222222-2222-2222-2222-222222222222";
        write_transcript(&base, "-p", sid2, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"all tests pass"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":true,"condition":"all tests pass","reason":"all green","iterations":2}}"#,
        ]);
        assert_eq!(load_active_goal_in(&base, sid2), None);

        // (3) Goal manually CLEARED (sentinel + met) → cleared.
        let sid3 = "33333333-3333-3333-3333-333333333333";
        write_transcript(&base, "-p", sid3, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"ship it"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":true,"sentinel":true,"condition":"ship it"}}"#,
        ]);
        assert_eq!(load_active_goal_in(&base, sid3), None);

        // (4) Re-setting after a clear → the NEW goal is active.
        let sid4 = "44444444-4444-4444-4444-444444444444";
        write_transcript(&base, "-p", sid4, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":true,"sentinel":true,"condition":"old goal"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"new goal"}}"#,
        ]);
        let g4 = load_active_goal_in(&base, sid4).expect("re-set goal active");
        assert_eq!(g4.condition, "new goal");

        // (5) No goal at all, and a sidechain goal_status must never drive the parent.
        let sid5 = "55555555-5555-5555-5555-555555555555";
        write_transcript(&base, "-p", sid5, &[
            r#"{"type":"assistant","uuid":"a","message":{"model":"claude-opus-4-8"}}"#,
            r#"{"type":"attachment","isSidechain":true,"attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"subagent goal"}}"#,
        ]);
        assert_eq!(load_active_goal_in(&base, sid5), None);

        // (6) A `/goal clear` stdout clears a stale SET sentinel even with no goal_status terminal
        //     (the CLI's own "Goal cleared:" / "No goal set" is authoritative).
        let sid6 = "66666666-6666-6666-6666-666666666666";
        write_transcript(&base, "-p", sid6, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"ship it"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal cleared: ship it</local-command-stdout>"}}"#,
        ]);
        assert_eq!(load_active_goal_in(&base, sid6), None);

        let sid7 = "77777777-7777-7777-7777-777777777777";
        write_transcript(&base, "-p", sid7, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"stale"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>No goal set</local-command-stdout>"}}"#,
        ]);
        assert_eq!(load_active_goal_in(&base, sid7), None);

        // (8) An "achieved" stdout is terminal too…
        let sid8 = "88888888-8888-8888-8888-888888888881";
        write_transcript(&base, "-p", sid8, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"ship it"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal achieved: ship it</local-command-stdout>"}}"#,
        ]);
        assert_eq!(load_active_goal_in(&base, sid8), None);

        // (9) …but ANOTHER command's stdout must never clear the goal, even when it opens on the
        //     word "Goal" (the shape table is explicit precisely so this can't happen), and the
        //     `Goal set:` confirmation of our own goal obviously doesn't end it either.
        let sid9 = "99999999-9999-9999-9999-999999999999";
        write_transcript(&base, "-p", sid9, &[
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"ship it"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal set: ship it</local-command-stdout>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal oriented review finished</local-command-stdout>"}}"#,
            // And a bare `/goal` STATUS query reports the goal — asking what the goal is must
            // never be what drops it (that is why "Goal active" lives in the INFO table only).
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal active: ship it (3 turns)\nLast check: still red</local-command-stdout>"}}"#,
        ]);
        let g9 = load_active_goal_in(&base, sid9).expect("goal still active");
        assert_eq!(g9.condition, "ship it");

        std::fs::remove_dir_all(&base).ok();
    }

    /// A conversation on a paired server ships only the lines its server's `grep -F` pre-filter
    /// keeps (`goal_status` / `local-command-stdout`), not the transcript. The scan over those
    /// lines alone must reach the SAME verdict as over the whole file — including a goal set
    /// early and never terminated, and an unmet check whose reason is the latest.
    #[test]
    fn goal_scan_over_prefiltered_lines_matches_the_whole_transcript() {
        let lines = [
            r#"{"type":"user","message":{"role":"user","content":"hi"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"sentinel":true,"condition":"ship it"}}"#,
            r#"{"type":"assistant","uuid":"a","message":{"model":"claude-opus-4-8","content":[{"type":"text","text":"working"}]}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal set: ship it</local-command-stdout>"}}"#,
            r#"{"type":"assistant","uuid":"b","message":{"model":"claude-opus-4-8"}}"#,
            r#"{"type":"attachment","attachment":{"type":"goal_status","met":false,"condition":"ship it","reason":"2 failing"}}"#,
            r#"{"type":"assistant","uuid":"c","message":{"model":"claude-opus-4-8"}}"#,
        ];
        let whole = lines.join("\n");
        let filtered: Vec<&str> = lines
            .iter()
            .copied()
            .filter(|l| l.contains("goal_status") || l.contains("local-command-stdout"))
            .collect();
        assert_eq!(filtered.len(), 3, "the pre-filter drops every non-goal line");
        let full = active_goal_from_transcript_str(&whole);
        assert_eq!(active_goal_from_transcript_str(&filtered.join("\n")), full);
        assert_eq!(full.unwrap().reason.as_deref(), Some("2 failing"));
    }

    #[test]
    fn goal_command_noise_is_recognized_and_dropped_on_reload() {
        // The `/goal` echo + its local stdout are recognized as noise — every known shape:
        // set / cleared / achieved / bare status / "No goal set".
        assert!(is_goal_command_noise("<command-name>/goal</command-name>\n  <command-args>clear</command-args>"));
        assert!(is_goal_command_noise("<local-command-stdout>Goal set: all tests pass</local-command-stdout>"));
        assert!(is_goal_command_noise("<local-command-stdout>Goal cleared: x</local-command-stdout>"));
        assert!(is_goal_command_noise("<local-command-stdout>Goal achieved: x</local-command-stdout>"));
        // The bare `/goal` status query, in the CLI's verbatim shape — multi-line when it carries
        // the evaluator's last check. The old blanket `"Goal "` prefix hid this one; a `"Goal:"`
        // head (the TUI label, never a stdout) would NOT, leaking it back into the thread.
        assert!(is_goal_command_noise(
            "<local-command-stdout>Goal active: all tests pass (3 turns)\nLast check: 2 suites red</local-command-stdout>"
        ));
        assert!(is_goal_command_noise("<local-command-stdout>No goal set</local-command-stdout>"));
        // …but a real user message and another command's stdout are NOT.
        assert!(!is_goal_command_noise("please set a goal"));
        assert!(!is_goal_command_noise("<command-name>/compact</command-name>"));
        assert!(!is_goal_command_noise("<local-command-stdout>Context compacted</local-command-stdout>"));
        // Above all, an UNRELATED command whose stdout merely opens on the word "Goal" must stay
        // in the thread — the old blanket `"Goal "` prefix silently swallowed it.
        assert!(!is_goal_command_noise("<local-command-stdout>Goal-oriented refactor complete</local-command-stdout>"));
        assert!(!is_goal_command_noise("<local-command-stdout>Goal oriented review finished</local-command-stdout>"));
        // …and a head only counts when the sentence opener ENDS there ("Goal set" ≠ "Goal settings").
        assert!(!is_goal_command_noise("<local-command-stdout>Goal settings updated</local-command-stdout>"));
        assert!(!is_goal_command_noise("<local-command-stdout>Goal activity log written</local-command-stdout>"));
        // `Goal: …` is NOT a `/goal` output (the status line is `Goal active: …`) — a project
        // slash command whose result opens that way must stay in the thread.
        assert!(!is_goal_command_noise("<local-command-stdout>Goal: 120% of quota</local-command-stdout>"));
        // A `/goal` set that FAILED must stay visible: the send itself is silent, so hiding the
        // error too would tell the user nothing at all (zero-silent-error).
        assert!(!is_goal_command_noise(
            "<local-command-stdout>Goal condition is limited to 500 characters (got 812)</local-command-stdout>"
        ));
        // A `/goal <condition>` SET echo is NOT noise: the user wants to SEE the goal they set, so
        // it flows through as a user message and renders as a "Goal set" card — including a
        // multi-line condition.
        assert!(!is_goal_command_noise(
            "<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>ship the whole site</command-args>"
        ));
        assert!(!is_goal_command_noise(
            "<command-name>/goal</command-name>\n<command-args>do X\nthen Y</command-args>"
        ));
        // …but the clearing / bare-status echoes stay plumbing (the target chip represents them):
        // an explicit `clear`, empty args, and no `<command-args>` tag at all.
        assert!(is_goal_command_noise(
            "<command-name>/goal</command-name>\n<command-args>clear</command-args>"
        ));
        assert!(is_goal_command_noise(
            "<command-name>/goal</command-name>\n<command-args></command-args>"
        ));
        assert!(is_goal_command_noise("<command-name>/goal</command-name>"));

        // On reload: the SET echo flows through as a user message (→ "Goal set" card downstream),
        // while the clear echo and ALL `/goal` stdouts are dropped. Real turns are kept.
        let base = std::env::temp_dir().join(format!("tosse-goalnoise-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "88888888-8888-8888-8888-888888888888";
        write_transcript(&base, "-p", sid, &[
            r#"{"type":"user","message":{"role":"user","content":"hello"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<command-name>/goal</command-name>\n<command-args>ship the site</command-args>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Goal set: ship the site</local-command-stdout>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<command-name>/goal</command-name>\n<command-args>clear</command-args>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>No goal set</local-command-stdout>"}}"#,
        ]);
        let path = find_transcript(&base, sid).unwrap();
        let (items, _) = parse_transcript_str(&std::fs::read_to_string(&path).unwrap(), true);
        // A session id that would leave its project dir is never followed — even to a real
        // transcript (a remote conversation's id comes from its server's stream).
        let crafted = format!("../-p/{sid}");
        assert!(find_transcript(&base, &crafted).is_none());
        assert!(!transcript_exists_in(&base, &crafted).unwrap());
        std::fs::remove_dir_all(&base).ok();
        let users: Vec<_> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::UserMessage { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(users.len(), 2, "kept: the real turn + the SET echo; dropped: clear echo + stdouts");
        assert_eq!(users[0], "hello");
        assert!(
            users[1].contains("<command-args>ship the site</command-args>"),
            "the SET echo must survive as the card's source, got {:?}",
            users[1]
        );
    }

    /// Injected lines with no provenance flag at all. They must never be user bubbles, and —
    /// because they carry real information — must not vanish either: they become notices.
    #[test]
    fn unflagged_injected_lines_become_notices_not_bubbles() {
        for (text, want_subtype) in [
            ("[Request interrupted by user]", "interrupted"),
            ("[Request interrupted by user for tool use]", "interrupted"),
            ("<local-command-stdout>Set model to opus</local-command-stdout>", "command_output"),
        ] {
            let mut items = Vec::new();
            push_user_text("u1", text, &mut items);
            assert!(
                matches!(&items[..], [ConversationItem::Notice { subtype, .. }] if subtype == want_subtype),
                "{text:?} must render as a {want_subtype} notice, got {items:?}"
            );
        }
        // A human message that merely MENTIONS an interrupt is a real turn (the interrupt
        // markers are matched by exact equality, never as a prefix).
        let mut items = Vec::new();
        push_user_text("u2", "[Request interrupted by user] happens too often, fix it", &mut items);
        assert!(matches!(&items[..], [ConversationItem::UserMessage { .. }]));
    }

    /// A restored notice carries its line's uuid as `source_id`, exactly as the live path stamps
    /// it — a remote attach replaying the same line over this restored history must find it
    /// there (the front keys a sourced notice by it) instead of drawing it a second time.
    #[test]
    fn restored_notices_carry_their_lines_identity() {
        let transcript = [
            r#"{"type":"user","uuid":"u9","message":{"role":"user","content":"[Request interrupted by user]"}}"#,
            r#"{"type":"system","subtype":"compact_boundary","uuid":"c9","compactMetadata":{"trigger":"auto","preTokens":150000}}"#,
        ]
        .join("\n");
        let (items, _) = parse_transcript_str(&transcript, true);
        let sources: Vec<_> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::Notice { detail, .. } => detail.get("source_id").and_then(Value::as_str),
                _ => None,
            })
            .collect();
        assert_eq!(sources, vec!["u9", "c9"], "got {items:?}");
    }

    /// The compaction summary carries `isCompactSummary` + `isVisibleInTranscriptOnly` and NO
    /// `isMeta` — a 14-20 KB internal digest that used to render as a message the user sent.
    #[test]
    fn the_compaction_summary_is_not_a_user_turn() {
        let line = r#"{"type":"user","isCompactSummary":true,"isVisibleInTranscriptOnly":true,"uuid":"c1","message":{"role":"user","content":"This session is being continued from a previous conversation…"}}"#;
        let (items, _) = parse_transcript_str(line, true);
        assert!(items.is_empty(), "the compaction summary must not be a bubble, got {items:?}");
    }

    /// The IDE banner is PREPENDED to a real prompt in the same content array — it has to be
    /// stripped, not dropped, or the human's actual message goes with it.
    #[test]
    fn the_ide_banner_is_stripped_and_the_prompt_survives() {
        let mut items = Vec::new();
        push_user_text(
            "u3",
            "<ide_opened_file>The user opened /a/b.md in the IDE.</ide_opened_file>\nfix the typo",
            &mut items,
        );
        assert!(
            matches!(&items[..], [ConversationItem::UserMessage { text, .. }] if text == "fix the typo"),
            "got {items:?}"
        );
    }

    /// The history excerpt must hide exactly what the thread hides — it is the row label, and
    /// for an untitled conversation it becomes the name it is restored under.
    #[test]
    fn the_excerpt_skips_what_the_thread_hides() {
        let hidden = [
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"Base directory for this skill: /x"}}"#,
            r#"{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"This session is being continued…"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"[Request interrupted by user]"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<local-command-stdout>Compacted</local-command-stdout>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<command-name>/goal</command-name>"}}"#,
        ];
        for line in hidden {
            let v: Value = serde_json::from_str(line).unwrap();
            assert_eq!(first_user_text(&v), None, "must not be an excerpt: {line}");
        }
        // …while a real prompt still is one.
        let v: Value =
            serde_json::from_str(r#"{"type":"user","message":{"role":"user","content":"hello"}}"#).unwrap();
        assert_eq!(first_user_text(&v).as_deref(), Some("hello"));
    }

    #[test]
    fn an_agent_message_is_listed_by_what_it_says() {
        let envelope = "<flightdeck-message>\n<from>Refactor auth</from>\n<message-id>m1</message-id>\n\
                        <body>\nPlease rebase on dev\n</body>\n</flightdeck-message>";
        let v = serde_json::json!({ "type": "user", "message": { "role": "user", "content": envelope } });
        assert_eq!(first_user_text(&v).as_deref(), Some("Please rebase on dev"));
        // Tag-looking text inside the body stays part of it.
        assert_eq!(
            unwrap_agent_message("<flightdeck-message>\n<body>\na </body> b\n</body>\n</flightdeck-message>"),
            "a </body> b"
        );
        // Prose that merely mentions the tag, and an empty envelope, are left alone.
        assert_eq!(
            unwrap_agent_message("what is <flightdeck-message>?"),
            "what is <flightdeck-message>?"
        );
        let empty = "<flightdeck-message>\n<body>\n</body>\n</flightdeck-message>";
        assert_eq!(unwrap_agent_message(empty), empty);
        // The claude CLI's own frame is not ours.
        let cli = "<agent-message from=\"a1\">\n<body>\nreport\n</body>\n</agent-message>";
        assert!(!is_agent_message(cli));
        assert_eq!(unwrap_agent_message(cli), cli);
    }

    #[test]
    fn a_mid_turn_agent_message_is_restored_from_its_queued_command() {
        // The CLI writes no `user` line for a message it injected into a running turn — only a
        // `queued_command` attachment. Ours comes back (flagged mid-turn); nothing else does.
        let envelope = "<flightdeck-message>\n<from>A</from>\n<message-id>m1</message-id>\n\
                        <body>\nhi\n</body>\n</flightdeck-message>";
        let lines = [
            serde_json::json!({ "type": "user", "uuid": "u1", "message": { "role": "user", "content": "go" } }),
            serde_json::json!({ "type": "attachment", "uuid": "att-1", "attachment": {
                "type": "queued_command", "commandMode": "prompt",
                "prompt": [{ "type": "text", "text": envelope }] } }),
            // CLI plumbing queued the same way stays out: a task notification…
            serde_json::json!({ "type": "attachment", "uuid": "att-2", "attachment": {
                "type": "queued_command", "commandMode": "task-notification",
                "prompt": "<task-notification>\n<task-id>t</task-id>\n</task-notification>" } }),
            // …an `isMeta` line with no hand-back origin (even one shaped like our envelope)…
            serde_json::json!({ "type": "attachment", "uuid": "att-3", "attachment": {
                "type": "queued_command", "commandMode": "prompt", "isMeta": true, "prompt": envelope } }),
            // …and a human's queued prompt (its rewind locator only knows `user` lines).
            serde_json::json!({ "type": "attachment", "uuid": "att-4", "attachment": {
                "type": "queued_command", "commandMode": "prompt", "prompt": "also do Y" } }),
            // The same envelope written again as a plain line is not duplicated.
            serde_json::json!({ "type": "user", "uuid": "u-dup", "message": { "role": "user", "content": envelope } }),
        ];
        let content = lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        let (items, skipped) = parse_transcript_str(&content, true);
        assert_eq!(skipped, 0);
        let users: Vec<(&str, &str, bool)> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::UserMessage { id, text, mid_turn, .. } => {
                    Some((id.as_str(), text.as_str(), *mid_turn))
                }
                _ => None,
            })
            .collect();
        assert_eq!(users, vec![("u1", "go", false), ("att-1", envelope, true)]);
    }

    /// CRM bfb7978a: a sub-agent's report is restored in BOTH of its on-disk shapes — a
    /// `user` line when it opened a turn, a `queued_command` attachment when it landed
    /// mid-turn — keyed on `origin.handback`, never on the text.
    #[test]
    fn subagent_handbacks_are_restored_in_both_disk_shapes() {
        let origin = |from: &str| {
            serde_json::json!({ "kind": "peer", "from": from, "senderTaskId": from,
                                "body": "[Subagent hand-back] …\n  report", "handback": true })
        };
        let frame = |from: &str| {
            format!("<agent-message from=\"{from}\">\n[Subagent hand-back] … The report follows:\n  report\n</agent-message>")
        };
        let turn_start = format!("Another Claude session sent a message:\n{}\n\nThat \"other Claude session\"…", frame("a1"));
        let lines = [
            serde_json::json!({ "type": "user", "uuid": "u1", "message": { "role": "user", "content": "go" } }),
            serde_json::json!({ "type": "attachment", "uuid": "att-1", "attachment": {
                "type": "queued_command", "commandMode": "prompt", "isMeta": true,
                "origin": origin("a2"), "prompt": frame("a2") } }),
            serde_json::json!({ "type": "user", "uuid": "h1", "isMeta": true, "origin": origin("a1"),
                                "message": { "role": "user", "content": turn_start } }),
            // The SAME frame text without the origin mark is plumbing, like any `isMeta` line.
            serde_json::json!({ "type": "user", "uuid": "h2", "isMeta": true,
                                "message": { "role": "user", "content": frame("a3") } }),
        ];
        let content = lines.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
        let (items, _) = parse_transcript_str(&content, true);
        let users: Vec<(&str, bool)> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::UserMessage { id, mid_turn, .. } => Some((id.as_str(), *mid_turn)),
                _ => None,
            })
            .collect();
        assert_eq!(users, vec![("u1", false), ("att-1", true), ("h1", false)]);
        assert!(items.iter().any(|i| matches!(i, ConversationItem::UserMessage { text, .. } if *text == turn_start)));
    }

    #[test]
    fn repo_root_rolls_a_worktree_cwd_up_to_the_repo() {
        // An app worktree cwd rolls up to the repo root…
        assert_eq!(
            repo_root_from_cwd("/Users/me/Repos/tosse-code/.claude/worktrees/feat-x"),
            "/Users/me/Repos/tosse-code"
        );
        // …a plain cwd is its own root.
        assert_eq!(repo_root_from_cwd("/Users/me/Repos/other"), "/Users/me/Repos/other");
    }

    #[test]
    fn fold_strips_case_and_accents_one_to_one() {
        let folded = fold("Déployé l'AUTH à Çà");
        assert_eq!(folded, "deploye l'auth a ca");
        // 1 char -> 1 char: the folded string has the same char count as the input.
        let src = "Déjà ÀÉÎÕÜ";
        assert_eq!(fold(src).chars().count(), src.chars().count());
    }

    #[test]
    fn edit_distance_1_accepts_one_typo_rejects_two() {
        assert!(within_edit_distance_1("deploy", "deploy")); // identical
        assert!(within_edit_distance_1("auth", "audh")); // one substitution
        assert!(within_edit_distance_1("auth", "auths")); // one insertion
        assert!(within_edit_distance_1("auths", "auth")); // one deletion
        assert!(!within_edit_distance_1("auth", "xyzw")); // 4 substitutions
        assert!(!within_edit_distance_1("auth", "authzz")); // length gap > 1
    }

    /// Write a transcript file `<session_id>.jsonl` with the given JSON lines under a
    /// fake `<base>/projects/<slug>/` dir.
    fn write_transcript(base: &Path, slug: &str, session_id: &str, lines: &[&str]) {
        let proj = base.join("projects").join(slug);
        std::fs::create_dir_all(&proj).unwrap();
        let mut f = std::fs::File::create(proj.join(format!("{session_id}.jsonl"))).unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
    }

    #[test]
    fn list_disk_conversations_scans_titles_excerpts_and_skips_noise_and_subagents() {
        let base = std::env::temp_dir().join(format!("tosse-list-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        // A normal conversation: cwd, a first human prompt, and an ai-title line.
        write_transcript(
            &base,
            "-Users-me-Repos-app",
            "11111111-1111-1111-1111-111111111111",
            &[
                r#"{"type":"queue-operation","cwd":"/Users/me/Repos/app"}"#,
                r#"{"type":"user","userType":"external","cwd":"/Users/me/Repos/app","gitBranch":"main","uuid":"u1","message":{"role":"user","content":"Fix the login scroll bug"}}"#,
                r#"{"type":"ai-title","aiTitle":"Login scroll fix","sessionId":"11111111-1111-1111-1111-111111111111"}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"sure"}]}}"#,
            ],
        );
        // An orphan-style conversation in a WORKTREE cwd, no ai-title.
        write_transcript(
            &base,
            "-Users-me-Repos-app--claude-worktrees-feat-x",
            "22222222-2222-2222-2222-222222222222",
            &[
                r#"{"type":"user","cwd":"/Users/me/Repos/app/.claude/worktrees/feat-x","message":{"role":"user","content":"Add a dark mode toggle"}}"#,
            ],
        );
        // An aborted session: only a meta line and a tool_result delivery → no human
        // message → must be filtered out as noise.
        write_transcript(
            &base,
            "-Users-me-Repos-app",
            "33333333-3333-3333-3333-333333333333",
            &[
                r#"{"type":"user","isMeta":true,"cwd":"/x","message":{"role":"user","content":"<system-reminder>"}}"#,
                r#"{"type":"user","cwd":"/x","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"out"}]}}"#,
            ],
        );
        // A sub-agent transcript lives in a `subagents/` sub-dir → never listed.
        let sub = base.join("projects").join("-Users-me-Repos-app").join("subagents");
        std::fs::create_dir_all(&sub).unwrap();
        let mut f = std::fs::File::create(sub.join("agent-deadbeef.jsonl")).unwrap();
        writeln!(
            f,
            r#"{{"type":"user","isSidechain":true,"cwd":"/Users/me/Repos/app","message":{{"role":"user","content":"subagent task"}}}}"#
        )
        .unwrap();
        drop(f);

        let mut got = list_disk_conversations_in(&base);
        std::fs::remove_dir_all(&base).ok();

        // Two real conversations; the aborted one and the sub-agent are excluded.
        assert_eq!(got.len(), 2, "got {got:#?}");
        got.sort_by(|a, b| a.session_id.cmp(&b.session_id));

        let normal = &got[0];
        assert_eq!(normal.session_id, "11111111-1111-1111-1111-111111111111");
        assert_eq!(normal.title.as_deref(), Some("Login scroll fix"));
        assert_eq!(normal.excerpt, "Fix the login scroll bug");
        assert_eq!(normal.cwd, "/Users/me/Repos/app");
        assert_eq!(normal.repo_root, "/Users/me/Repos/app");
        assert_eq!(normal.git_branch.as_deref(), Some("main"));

        let orphan = &got[1];
        assert_eq!(orphan.title, None);
        assert_eq!(orphan.excerpt, "Add a dark mode toggle");
        // The worktree cwd rolled up to the repo root for grouping/reactivation.
        assert_eq!(orphan.repo_root, "/Users/me/Repos/app");
        assert_eq!(orphan.cwd, "/Users/me/Repos/app/.claude/worktrees/feat-x");
    }

    /// Regression: a recent Claude CLI writes the `ai-title` line as the VERY FIRST line
    /// of the transcript, before any user message. The head-scan must not stop on that
    /// title before it has read the excerpt (the noise filter requires one) — otherwise
    /// the whole conversation is dropped from the list while `index_one` (which reads the
    /// full file) still indexes it, so the list/index diverge and search hits on the row
    /// get silently dropped on the front. This is exactly what hid every recent
    /// conversation from the history panel.
    #[test]
    fn list_includes_conversations_whose_transcript_opens_with_ai_title() {
        let base =
            std::env::temp_dir().join(format!("tosse-list-aititle-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        write_transcript(
            &base,
            "-Users-me-Repos-app",
            "44444444-4444-4444-4444-444444444444",
            &[
                // ai-title FIRST, no cwd on it, the human prompt comes after.
                r#"{"type":"ai-title","aiTitle":"Recent CLI conversation","sessionId":"44444444-4444-4444-4444-444444444444"}"#,
                r#"{"type":"user","cwd":"/Users/me/Repos/app","gitBranch":"main","message":{"role":"user","content":[{"type":"text","text":"Hello, plenty of recent work"}]}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"ok"}]}}"#,
            ],
        );

        let got = list_disk_conversations_in(&base);
        std::fs::remove_dir_all(&base).ok();

        assert_eq!(got.len(), 1, "ai-title-first conversation must be listed: {got:#?}");
        let c = &got[0];
        assert_eq!(c.session_id, "44444444-4444-4444-4444-444444444444");
        assert_eq!(c.title.as_deref(), Some("Recent CLI conversation"));
        assert_eq!(c.excerpt, "Hello, plenty of recent work");
        assert_eq!(c.cwd, "/Users/me/Repos/app");
        assert_eq!(c.repo_root, "/Users/me/Repos/app");
        assert_eq!(c.git_branch.as_deref(), Some("main"));
    }

    /// A two-exchange transcript: bookkeeping line, prompt P1 + its assistant reply
    /// (split across two same-id lines with a tool_use/result), prompt P2 + its reply.
    /// Shared by the rewind tests.
    fn rewind_fixture(base: &Path, session_id: &str) {
        write_transcript(
            base,
            "-p",
            session_id,
            &[
                r#"{"type":"queue-operation","cwd":"/p"}"#,
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"first prompt"}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"msg_1","content":[{"type":"tool_use","id":"tool_1","name":"Bash","input":{"command":"ls"}}]}}"#,
                r#"{"type":"user","uuid":"tr1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tool_1","content":"a.txt"}]}}"#,
                r#"{"type":"assistant","uuid":"a2","message":{"id":"msg_1","content":[{"type":"text","text":"first answer"}]}}"#,
                r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"second prompt"}}"#,
                r#"{"type":"assistant","uuid":"a3","message":{"id":"msg_2","content":[{"type":"text","text":"second answer"}]}}"#,
            ],
        );
    }

    /// A USER rewind on the SECOND prompt drops it and everything after, returns the
    /// removed prompt text (to re-seed the composer), and keeps the first full exchange
    /// (including the tool_result) — the truncated file ends on a complete response.
    #[test]
    fn rewind_user_message_drops_it_and_everything_after() {
        let base = std::env::temp_dir().join(format!("tosse-rw-user-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "11111111-1111-1111-1111-111111111111";
        rewind_fixture(&base, sid);

        let outcome = rewind_transcript_in(&base, sid, "u2", true, None, None).expect("rewind ok");
        assert_eq!(outcome.removed_prompt.as_deref(), Some("second prompt"));
        assert_eq!(outcome.removed_lines, 2, "drop P2 + its answer");

        // The truncated transcript restores to exactly the first exchange.
        let items = load_history_in(&base, sid);
        std::fs::remove_dir_all(&base).ok();
        let user_texts: Vec<_> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::UserMessage { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(user_texts, vec!["first prompt"], "second prompt is gone");
        assert!(
            items
                .iter()
                .any(|i| matches!(i, ConversationItem::AssistantMessage { id, .. } if id == "msg_1")),
            "the first answer (and its tool_result) are kept"
        );
        assert!(
            !items
                .iter()
                .any(|i| matches!(i, ConversationItem::AssistantMessage { id, .. } if id == "msg_2")),
            "the second answer is gone"
        );
    }

    /// An ASSISTANT rewind keeps the whole targeted response (cutting at the NEXT human
    /// prompt), so the first answer + its tool_result survive and the second exchange is
    /// dropped; nothing is re-seeded into the composer.
    #[test]
    fn rewind_assistant_message_keeps_the_response_cuts_at_next_prompt() {
        let base = std::env::temp_dir().join(format!("tosse-rw-ai-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "22222222-2222-2222-2222-222222222222";
        rewind_fixture(&base, sid);

        // Target the first response by its message id; the cut lands at "second prompt".
        let outcome = rewind_transcript_in(&base, sid, "msg_1", false, None, None).expect("rewind ok");
        assert_eq!(outcome.removed_prompt, None);
        assert_eq!(outcome.removed_lines, 2, "drop P2 + its answer");

        let items = load_history_in(&base, sid);
        std::fs::remove_dir_all(&base).ok();
        assert!(
            items
                .iter()
                .any(|i| matches!(i, ConversationItem::AssistantMessage { id, .. } if id == "msg_1")),
            "the targeted response is kept whole"
        );
        assert!(
            !items
                .iter()
                .any(|i| matches!(i, ConversationItem::UserMessage { text, .. } if text == "second prompt")),
            "the next prompt (and beyond) is dropped"
        );
    }

    /// Rewinding the FIRST prompt is refused (it would leave an unresumable, turn-less
    /// transcript) — the defensive backstop behind the UI's own gating.
    #[test]
    fn rewind_first_user_message_is_refused() {
        let base = std::env::temp_dir().join(format!("tosse-rw-first-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "33333333-3333-3333-3333-333333333333";
        rewind_fixture(&base, sid);
        let err = rewind_transcript_in(&base, sid, "u1", true, None, None).unwrap_err();
        std::fs::remove_dir_all(&base).ok();
        assert!(err.contains("first message"), "got: {err}");
    }

    /// A rewind whose target has nothing after it is a no-op: 0 lines removed and the
    /// transcript is left byte-for-byte untouched.
    #[test]
    fn rewind_last_response_is_a_noop() {
        let base = std::env::temp_dir().join(format!("tosse-rw-noop-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "44444444-4444-4444-4444-444444444444";
        rewind_fixture(&base, sid);
        let path = base.join("projects").join("-p").join(format!("{sid}.jsonl"));
        let before = std::fs::read_to_string(&path).unwrap();

        // "msg_2" is the last response — nothing follows it.
        let outcome = rewind_transcript_in(&base, sid, "msg_2", false, None, None).expect("rewind ok");
        assert_eq!(outcome.removed_lines, 0);
        let after = std::fs::read_to_string(&path).unwrap();
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(before, after, "a no-op rewind must not touch the file");
    }

    /// An unknown target id surfaces an error rather than silently truncating.
    #[test]
    fn rewind_unknown_target_errors() {
        let base = std::env::temp_dir().join(format!("tosse-rw-unk-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "55555555-5555-5555-5555-555555555555";
        rewind_fixture(&base, sid);
        let err = rewind_transcript_in(&base, sid, "does-not-exist", true, None, None).unwrap_err();
        std::fs::remove_dir_all(&base).ok();
        assert!(err.contains("not found"), "got: {err}");
    }

    /// A LIVE user turn carries a synthetic front id (`user_N`) that is NOT on disk, so the
    /// exact-uuid match fails — the rewind must FALL BACK to matching the prompt TEXT.
    #[test]
    fn rewind_user_falls_back_to_text_when_id_is_synthetic() {
        let base = std::env::temp_dir().join(format!("tosse-rw-txt-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "66666666-6666-6666-6666-666666666666";
        rewind_fixture(&base, sid);
        // Front id "user_3" doesn't exist on disk; the text "second prompt" does.
        let outcome = rewind_transcript_in(&base, sid, "user_3", true, Some("second prompt"), None)
            .expect("rewind ok via text fallback");
        assert_eq!(outcome.removed_prompt.as_deref(), Some("second prompt"));
        assert_eq!(outcome.removed_lines, 2);
        std::fs::remove_dir_all(&base).ok();
    }

    /// Two IDENTICAL live prompts: the `occurrence` index disambiguates so a rewind targets
    /// the one the user clicked (the EARLIER "ok"), not the last text match.
    #[test]
    fn rewind_user_uses_occurrence_to_pick_the_right_duplicate() {
        let base = std::env::temp_dir().join(format!("tosse-rw-occ-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "88888888-8888-8888-8888-888888888888";
        write_transcript(
            &base,
            "-p",
            sid,
            &[
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"start"}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"r1"}]}}"#,
                r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"ok"}}"#,
                r#"{"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"r2"}]}}"#,
                r#"{"type":"user","uuid":"u3","message":{"role":"user","content":"ok"}}"#,
                r#"{"type":"assistant","uuid":"a3","message":{"id":"m3","content":[{"type":"text","text":"r3"}]}}"#,
            ],
        );
        // Live ids are synthetic → text fallback. occurrence=1 = the SECOND "ok" (u3): drop
        // it + its answer only (2 lines). occurrence=0 = the FIRST "ok" (u2): drop 4 lines.
        let later = rewind_transcript_in(&base, sid, "user_x", true, Some("ok"), Some(1)).unwrap();
        assert_eq!(later.removed_lines, 2, "occurrence 1 targets the later duplicate");

        // Re-seed the fixture (the first rewind truncated it) and target the FIRST "ok".
        write_transcript(
            &base,
            "-p",
            sid,
            &[
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"start"}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"r1"}]}}"#,
                r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"ok"}}"#,
                r#"{"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"r2"}]}}"#,
                r#"{"type":"user","uuid":"u3","message":{"role":"user","content":"ok"}}"#,
                r#"{"type":"assistant","uuid":"a3","message":{"id":"m3","content":[{"type":"text","text":"r3"}]}}"#,
            ],
        );
        let earlier = rewind_transcript_in(&base, sid, "user_x", true, Some("ok"), Some(0)).unwrap();
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(earlier.removed_lines, 4, "occurrence 0 targets the earlier duplicate");
    }

    /// An `occurrence` the transcript does NOT hold means the front and the disk disagree
    /// about WHICH identical prompt is targeted (a turn the file never persisted, a live-only
    /// synthetic turn shifting the count). The cut must be REFUSED — sliding onto another
    /// repeat would truncate IN PLACE at the wrong boundary and still report success. The
    /// fork shares the locator and refuses identically (no stray branch written).
    #[test]
    fn rewind_out_of_range_occurrence_is_refused_and_leaves_the_file_intact() {
        let base = std::env::temp_dir().join(format!("tosse-rw-occ-oob-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
        write_transcript(
            &base,
            "-p",
            sid,
            &[
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"start"}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"r1"}]}}"#,
                r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"ok"}}"#,
                r#"{"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"r2"}]}}"#,
                r#"{"type":"user","uuid":"u3","message":{"role":"user","content":"ok"}}"#,
                r#"{"type":"assistant","uuid":"a3","message":{"id":"m3","content":[{"type":"text","text":"r3"}]}}"#,
            ],
        );
        let dir = base.join("projects").join("-p");
        let path = dir.join(format!("{sid}.jsonl"));
        let before = std::fs::read_to_string(&path).unwrap();

        // The front sees THREE "ok" turns but only two reached the disk: clicking the FIRST
        // one sends occurrence=2, which used to land on the LAST "ok" and wipe what lay
        // between. Both the destructive rewind and the non-destructive fork must refuse.
        let err = rewind_transcript_in(&base, sid, "user_x", true, Some("ok"), Some(2)).unwrap_err();
        let fork_err =
            fork_transcript_in(&base, sid, "user_x", true, Some("ok"), Some(2)).unwrap_err();
        let after = std::fs::read_to_string(&path).unwrap();
        let files = std::fs::read_dir(&dir).unwrap().count();
        std::fs::remove_dir_all(&base).ok();

        assert!(err.contains("Reload the conversation"), "the refusal must say what to do; got: {err}");
        assert!(fork_err.contains("Reload the conversation"), "the fork shares the locator; got: {fork_err}");
        assert_eq!(before, after, "a refused rewind must not touch the transcript");
        assert_eq!(files, 1, "a refused fork must not write a branch");
    }

    /// A live slash-command turn (front sends "/done"; disk holds the <command-name> header)
    /// resolves via prompt_match_key, and the composer re-seed is the clean command, not XML.
    #[test]
    fn rewind_user_matches_slash_command_across_wrapper_and_cleans_the_reseed() {
        let base = std::env::temp_dir().join(format!("tosse-rw-slash-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "99999999-9999-9999-9999-999999999999";
        write_transcript(
            &base,
            "-p",
            sid,
            &[
                r#"{"type":"user","uuid":"u1","message":{"role":"user","content":"hello"}}"#,
                r#"{"type":"assistant","uuid":"a1","message":{"id":"m1","content":[{"type":"text","text":"hi"}]}}"#,
                r#"{"type":"user","uuid":"u2","message":{"role":"user","content":"<command-message>compact</command-message>\n<command-name>/compact</command-name>\n<command-args>keep tests</command-args>"}}"#,
                r#"{"type":"assistant","uuid":"a2","message":{"id":"m2","content":[{"type":"text","text":"done"}]}}"#,
            ],
        );
        // Front live text is the raw "/compact keep tests"; must still match the header line.
        let outcome = rewind_transcript_in(&base, sid, "user_9", true, Some("/compact keep tests"), None)
            .expect("slash match ok");
        std::fs::remove_dir_all(&base).ok();
        // The re-seed is the reconstructed clean command, never the raw <command-*> wrapper.
        assert_eq!(outcome.removed_prompt.as_deref(), Some("/compact keep tests"));
        assert_eq!(outcome.removed_lines, 2);
    }

    /// A fork writes a NEW transcript (leaving the original intact) that head-reads back into
    /// a DiskConversation, and keeps history up to the cut (user target → before the prompt).
    #[test]
    fn fork_writes_a_new_branch_leaving_the_original_intact() {
        let base = std::env::temp_dir().join(format!("tosse-fork-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        let sid = "77777777-7777-7777-7777-777777777777";
        rewind_fixture(&base, sid);
        let orig_path = base.join("projects").join("-p").join(format!("{sid}.jsonl"));
        let orig_before = std::fs::read_to_string(&orig_path).unwrap();

        // Fork at the second prompt (branch keeps only the first exchange).
        let outcome = fork_transcript_in(&base, sid, "u2", true, None, None).expect("fork ok");
        assert_eq!(outcome.removed_prompt.as_deref(), Some("second prompt"));
        // The new session id differs and its file exists under the same project dir.
        assert_ne!(outcome.conversation.session_id, sid);
        let new_path = base
            .join("projects")
            .join("-p")
            .join(format!("{}.jsonl", outcome.conversation.session_id));
        assert!(new_path.is_file(), "the branch transcript must exist");
        // The ORIGINAL is untouched (non-destructive).
        assert_eq!(std::fs::read_to_string(&orig_path).unwrap(), orig_before);
        // The branch restores to exactly the first exchange (second prompt dropped).
        let items = load_history_in(&base, &outcome.conversation.session_id);
        std::fs::remove_dir_all(&base).ok();
        let user_texts: Vec<_> = items
            .iter()
            .filter_map(|i| match i {
                ConversationItem::UserMessage { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(user_texts, vec!["first prompt"], "branch keeps only up to the cut");
    }

    #[test]
    fn search_index_ranks_matches_does_and_and_tolerates_a_typo() {
        let base = std::env::temp_dir().join(format!("tosse-search-{}", std::process::id()));
        std::fs::remove_dir_all(&base).ok();
        // Conv A: the WORD "authentification" is in the TITLE (should rank highest for
        // "auth"); body also mentions déploiement.
        write_transcript(
            &base,
            "-p",
            "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            &[
                r#"{"type":"ai-title","aiTitle":"Refonte authentification"}"#,
                r#"{"type":"user","message":{"role":"user","content":"Le déploiement casse"}}"#,
                r#"{"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"je regarde le login"}]}}"#,
            ],
        );
        // Conv B: "auth" only appears deep in the BODY (lower score than a title hit).
        write_transcript(
            &base,
            "-p",
            "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            &[
                r#"{"type":"user","message":{"role":"user","content":"corrige le bouton"}}"#,
                r#"{"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"il faut revoir l'auth du serveur"}]}}"#,
            ],
        );
        let index = build_search_index_in(&base);
        std::fs::remove_dir_all(&base).ok();
        assert_eq!(index.len(), 2);

        // "auth": both match; the TITLE hit (A) ranks above the body-only hit (B).
        let hits = score_index(&index, "auth");
        assert_eq!(hits.len(), 2, "got {hits:#?}");
        assert_eq!(hits[0].session_id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");

        // Accent-insensitive: "deploiement" (no accent) finds A's body "déploiement".
        let hits = score_index(&index, "deploiement");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
        assert!(hits[0].snippet.contains("déploiement"), "snippet: {:?}", hits[0].snippet);

        // AND across terms: only A has BOTH "auth" and "deploiement".
        let hits = score_index(&index, "auth deploiement");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");

        // Typo tolerance on the title: "authentificaton" (missing an 'i') still finds A.
        let hits = score_index(&index, "authentificaton");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].session_id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");

        // Empty query → no hits (the front shows the full unfiltered list instead).
        assert!(score_index(&index, "   ").is_empty());
    }

    #[test]
    fn snippet_around_windows_on_char_boundaries_with_ellipses() {
        // Helper: fold the body the way the index does, so the term position aligns.
        let snip = |body: &str, term: &str| snippet_around(body, &fold(body), &[term.to_string()]);

        // Hit deep inside a long body → trimmed on BOTH sides (leading + trailing "…").
        // The window straddles multi-byte accents ("é"), exercising the char→byte mapping.
        let long = format!("{}café déployé serveur {}", "mot ".repeat(40), "fin ".repeat(40));
        let mid = snip(&long, "deploye");
        assert!(mid.starts_with('…'), "leading ellipsis: {mid:?}");
        assert!(mid.ends_with('…'), "trailing ellipsis: {mid:?}");
        assert!(mid.contains("café déployé serveur"), "window content: {mid:?}");

        // Hit near the START → no leading "…", but trailing "…" (more body after).
        let head = snip(&format!("déployé {}", "mot ".repeat(60)), "deploye");
        assert!(!head.starts_with('…'), "no leading ellipsis at start: {head:?}");
        assert!(head.ends_with('…'), "trailing ellipsis: {head:?}");

        // Hit near the END → leading "…", but no trailing "…" (body ends here).
        let tail = snip(&format!("{}déployé", "mot ".repeat(60)), "deploye");
        assert!(tail.starts_with('…'), "leading ellipsis: {tail:?}");
        assert!(!tail.ends_with('…'), "no trailing ellipsis at end: {tail:?}");
        assert!(tail.contains("déployé"), "keeps the accented hit: {tail:?}");

        // Title/excerpt-only match (no body hit) → empty snippet.
        assert_eq!(snip("rien ici", "absent"), "");
    }
}
