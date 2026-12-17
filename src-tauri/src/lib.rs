pub mod accounts;
pub mod agentspend;
pub mod appmcp;
pub mod artifact_host;
// Unix-only: `mkfifo`/process-group signalling/SSH have no Windows equivalent, and
// nothing outside this module (no IPC command yet) needs it to exist cross-platform —
// unlike e.g. `power/mod.rs`, which stubs itself per-OS because the front calls its
// commands regardless of platform.
#[cfg(unix)]
pub mod bootstrap;
pub mod cli_update;
pub mod display_sync;
pub mod edit_menu;
pub mod extensions;
pub mod fs;
pub mod git;
mod ipc;
#[cfg(target_os = "linux")]
pub mod linux_secrets;
pub mod memoryfile;
pub mod platform;
pub mod plugins;
pub mod power;
pub mod remote_files;
pub mod remote_status;
pub mod search;
pub mod server_launch;
pub mod secret_vault;
pub mod sound;
pub mod ssh_link;
pub mod store;
pub mod supervisor;
pub mod tailscale;
pub mod terminal;
pub mod tosse;
pub mod usage;
pub mod voice;
pub mod wake;

use ipc::commands::{
    answer_permission, app_control_respond, copy_entry, create_dir, create_file, create_worktree,
    delete_conversation,
    create_subagent_definition, delete_repo, delete_to_trash, fetch_known_agents,
    fetch_slash_commands, list_subagent_routing, read_claude_memory, set_subagent_baseline,
    set_subagent_effort, set_subagent_model, claude_spend, write_claude_memory,
    generate_conversation_title, generate_message_summary, get_plan_usage, git_branches, git_commit,
    git_commit_file_diff,
    git_commit_files, git_diff, git_fetch, git_log, git_pull, git_push, git_status,
    interrupt_session, local_machine_name, reconnect_remote_sessions, list_disk_conversations, list_extensions, list_marketplaces,
    list_plugin_contents, get_output_style, set_output_style, get_auto_compact_window,
    set_auto_compact_window, mcp_permission_rules,
    apply_session_overrides, fetch_global_mcp_status,
    list_worktrees, load_persisted_state, take_folder_routing_report, load_session_context, load_session_goal, load_session_usage,
    load_session_history, load_conversation_history, remote_conversation_states, stop_remote_conversations,
    list_server_conversations, last_server_conversations, load_server_session_history,
    list_live_sessions, resync_live_sessions, take_view_crashes,
    load_subagent_transcript, load_workflow_journal, load_workflow_phases, load_workflow_run,
    upload_attachment,
    unwatch_workflow_journal, watch_workflow_journal,
    mcp_authenticate, mcp_clear_auth, mcp_reconnect, mcp_status, mcp_toggle, open_in_terminal,
    platform_limits,
    cancel_queued_message, list_session_models, rewind_files, send_queued_message_now,
    account_claude_login_cancel, account_claude_login_code, account_claude_login_start,
    account_claude_login_in_flight, account_claude_logout, account_claude_status,
    claude_account_capture_identity,
    claude_account_create, claude_account_identity, claude_account_remove, claude_accounts_list,
    claude_default_identity,
    set_conversation_claude_account, account_codex_login_cancel,
    account_codex_login_start, account_codex_logout, account_codex_status,
    claude_available, claude_cli_status, claude_cli_update, set_claude_cli_auto_update,
    codex_available, codex_archive, codex_compact, codex_fork, codex_list_extensions,
    codex_list_hooks, codex_list_models, codex_list_plugins, codex_list_skills,
    codex_load_history, codex_marketplace_add, codex_marketplace_remove,
    codex_marketplace_upgrade, codex_plugin_contents,
    codex_set_mcp_enabled, codex_set_plugin_enabled, codex_set_skill_enabled,
    path_exists, ping, prime_history_index, publish_control_event, push_remote_conversation_title,
    read_dir, read_file, read_image,
    read_task_output,
    refresh_plugin_marketplaces, reload_plugins, set_prompt_suggestions_paused,
    fork_conversation, remove_worktree, rename_entry, reveal_in_finder, request_user_attention,
    list_alert_sounds, play_alert_sound, open_user_sounds_dir,
    check_rewind_target, rewind_conversation, search_conversations, global_search,
    cancel_global_search,
    send_message, set_active_conversation, set_all_marketplaces_auto_update, set_effort_level,
    set_marketplace_auto_update, set_model,
    edit_menu_native, set_awake, set_permission_mode, set_plugin_enabled, set_remote_control, set_ui_zoom,
    set_ultracode, sleep_lock_status, set_sleep_disabled, install_sleep_lock_grant,
    remove_sleep_lock_grant, power_source,
    scan_local_git_repos, spawn_session, stat_files, stop_session, stop_task, update_plugin,
    terminal_close, terminal_open, terminal_resize, terminal_write, unwatch_dir, upsert_conversation,
    tosse_briefing, tosse_create_task, tosse_link_repository, tosse_login_cancel,
    tosse_link_project_repo, tosse_live_start, tosse_live_stop,
    tosse_login_start, tosse_logout, tosse_project_repos,
    tosse_probe_remote_origins, tosse_repo_links, tosse_set_project_status,
    tosse_set_task_assignee, tosse_set_task_status, tosse_status, tosse_task_detail, tosse_web_url,
    tosse_tasks_by_status, tosse_reschedule_task, tosse_add_task_blocker, tosse_archive_task,
    set_voice_bridge, voice_bridge_status,
    voice_agent_status, set_voice_agent_key, clear_voice_agent_key, voice_agent_client_secret,
    wake_word_status, set_wake_word_config,
    app_control_tools, folder_tree,
    remote_status, set_remote, rotate_remote_mac_token, reset_remote_secrets, hand_over_keychain_key, phone_provisioning_status, phone_revocation_status, retry_phone_provisioning,
    artifact_host_close, artifact_host_hide, artifact_host_open_claude_url, artifact_host_reload,
    artifact_host_set_bounds,
    artifact_host_show,
    add_machine, delete_machine, generate_connect_key, generate_machine_key, list_remote_dir, list_remote_repos,
    prepare_remote_dir, list_local_dir, list_local_repos, prepare_local_dir,
    upsert_repo, watch_dir, wipe_all_data, worktree_status, write_file, HistoryIndex, Sessions,
};
use bootstrap::align::{
    align_machine, align_machine_if_due, machine_align_state, set_machine_keep_aligned, AlignRegistry, MachineAlignEvent,
};
use bootstrap::connect::{bootstrap_check_host_key, bootstrap_forget_host_key};
use bootstrap::orchestrator::{
    bootstrap_cancel, bootstrap_resume, bootstrap_server, machine_diagnose, machine_reachability, machine_repair,
    BootstrapSessions,
    ServerLocks,
};
use bootstrap::server_setup::{cancel_claude_login, restart_claude_login, start_claude_login, submit_claude_login_code};
use ipc::events::{
    AccountLoginEvent, AppControlRequestEvent, FsChangeEvent, FsWatchErrorEvent,
    SessionCodexPlanUsageEvent,
    SessionCommandsEvent, SessionExtensionsChangedEvent, SessionMessageEvent,
    SessionPermissionEvent, SessionPermissionResolvedEvent, SessionPermissionSettledEvent, SessionPromptSuggestionEvent, SessionRemoteControlEvent, SessionStateEvent, SessionSummaryEvent,
    SessionTaskEvent, SessionTitleEvent, SessionWorkflowProgressEvent, BootstrapProgressEvent, HostKeyFingerprintEvent, ServerLoginPromptEvent, ServerLoginResultEvent,
    TerminalExitEvent, TerminalOutputEvent,
    TosseCrmEvent, TosseLiveStateEvent, WakeWordEvent, WorkflowJournalEvent,
};
use tauri_specta::{collect_commands, collect_events, Builder, Event};
use ipc::remote_devices::{
    list_remote_devices, pair_remote_device, retire_legacy_pairing, retry_device_provisioning, revoke_remote_device,
};
use ipc::server_launch::{
    server_launch_begin, server_launch_check, server_launch_copy, server_launch_end, server_launch_finish,
    server_launch_transfer, server_launch_worktree, this_machine_name, ServerLaunchProgressEvent,
};

/// Dev/demo seed for the SSH "machine boundary": when `$TOSSE_SEED_REMOTE_HOST` and
/// `$TOSSE_SEED_REMOTE_PATH` (the repo path ON THAT SERVER) are set, ensure a remote
/// server + a repo on it + one conversation exist, so the app opens already connected
/// over SSH — a shortcut past the pairing UI for quick verification. Optional env:
/// `_PORT` (22), `_USER` (root), `_IDENTITY` (private key path), `_MACHINE`/`_NAME`
/// (labels). Idempotent (fixed ids) and a complete no-op without the env vars.
fn seed_remote_demo_if_requested(store: &store::Store) {
    let (Some(host), Some(path)) = (
        std::env::var("TOSSE_SEED_REMOTE_HOST").ok().filter(|s| !s.is_empty()),
        std::env::var("TOSSE_SEED_REMOTE_PATH").ok().filter(|s| !s.is_empty()),
    ) else {
        return;
    };
    let port: u16 = std::env::var("TOSSE_SEED_REMOTE_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(22);
    let user = std::env::var("TOSSE_SEED_REMOTE_USER").unwrap_or_else(|_| "root".to_string());
    let identity_file = std::env::var("TOSSE_SEED_REMOTE_IDENTITY").ok().filter(|s| !s.is_empty());
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let machine = store::MachineRecord {
        id: "seed-machine".to_string(),
        label: std::env::var("TOSSE_SEED_REMOTE_MACHINE").unwrap_or_else(|_| format!("{user}@{host}")),
        host,
        port,
        user,
        identity_file,
        added_at: now,
        addresses: Vec::new(),
        daemon_mac_id: None,
        daemon_relay_url: None,
        daemon_label: None,
        phone_provisioned_at: None,
    };
    if let Err(e) = store.upsert_machine(&machine) {
        eprintln!("[seed] failed to upsert remote demo machine: {e}");
        return;
    }
    let repo = store::RepoRecord {
        id: "remote-demo".to_string(),
        path: path.clone(),
        added_at: now,
        machine_id: Some(machine.id.clone()),
    };
    if let Err(e) = store.upsert_repo(&repo) {
        eprintln!("[seed] failed to upsert remote demo repo: {e}");
        return;
    }
    let conv = store::ConversationRecord {
        id: "remote-demo-conv".to_string(),
        name: std::env::var("TOSSE_SEED_REMOTE_NAME")
            .unwrap_or_else(|_| format!("Remote demo ({})", machine.label)),
        repo_id: repo.id.clone(),
        cwd: path,
        created_at: now,
        last_activity_at: now,
        session_id: None,
        backend: "claude".to_string(),
        model: None,
        effort: None,
        ultracode: false,
        permission_mode: None,
        clean_output: None,
        pending_reminder: None,
        tosse_task_id: None,
        tosse_task_title: None,
        tosse_task_status: None,
        claude_account_id: None,
    };
    if let Err(e) = store.upsert_conversation(&conv) {
        eprintln!("[seed] failed to upsert remote demo conversation: {e}");
        return;
    }
    eprintln!(
        "[seed] remote demo ready: conversation \"{}\" in {} on {}",
        conv.name, repo.path, machine.label
    );
}

/// Declare the IPC contract (commands + events) once. Shared by `run()` and the
/// TS-bindings export so they can never drift.

fn ipc_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(collect_commands![
            ping,
            edit_menu_native,
            spawn_session,
            claude_available,
            local_machine_name,
            codex_available,
            codex_list_models,
            codex_list_skills,
            codex_compact,
            codex_list_extensions,
            codex_fork,
            codex_archive,
            codex_load_history,
            codex_set_skill_enabled,
            codex_set_mcp_enabled,
            codex_set_plugin_enabled,
            codex_list_plugins,
            codex_plugin_contents,
            codex_list_hooks,
            codex_marketplace_add,
            codex_marketplace_remove,
            codex_marketplace_upgrade,
            account_claude_status,
            account_claude_login_start,
            account_claude_login_code,
            account_claude_login_cancel,
            account_claude_logout,
            account_claude_login_in_flight,
            claude_accounts_list,
            claude_account_create,
            claude_account_capture_identity,
            claude_default_identity,
            claude_account_identity,
            claude_account_remove,
            set_conversation_claude_account,
            account_codex_status,
            account_codex_login_start,
            account_codex_login_cancel,
            account_codex_logout,
            tosse_status,
            tosse_login_start,
            tosse_login_cancel,
            tosse_logout,
            tosse_live_start,
            tosse_live_stop,
            tosse_repo_links,
            tosse_probe_remote_origins,
            tosse_link_repository,
            tosse_project_repos,
            tosse_link_project_repo,
            scan_local_git_repos,
            tosse_briefing,
            tosse_tasks_by_status,
            tosse_web_url,
            tosse_task_detail,
            tosse_set_task_status,
            tosse_reschedule_task,
            tosse_add_task_blocker,
            tosse_archive_task,
            tosse_set_task_assignee,
            tosse_set_project_status,
            tosse_create_task,
            fetch_slash_commands,
            list_subagent_routing,
            set_subagent_model,
            create_subagent_definition,
            set_subagent_baseline,
            set_subagent_effort,
            claude_spend,
            read_claude_memory,
            write_claude_memory,
            fetch_known_agents,
            load_session_history,
            load_session_context,
            load_session_usage,
            load_session_goal,
            load_conversation_history,
            remote_conversation_states,
            stop_remote_conversations,
            list_live_sessions,
            resync_live_sessions,
            take_view_crashes,
            check_rewind_target,
            rewind_conversation,
            fork_conversation,
            load_subagent_transcript,
            load_workflow_run,
            load_workflow_journal,
            watch_workflow_journal,
            unwatch_workflow_journal,
            load_workflow_phases,
            list_disk_conversations,
            list_server_conversations,
            last_server_conversations,
            load_server_session_history,
            prime_history_index,
            search_conversations,
            global_search,
            cancel_global_search,
            read_task_output,
            upload_attachment,
            get_plan_usage,
            send_message,
            answer_permission,
            set_permission_mode,
            set_model,
            set_effort_level,
            set_ultracode,
            set_remote_control,
            generate_conversation_title,
            generate_message_summary,
            interrupt_session,
            reconnect_remote_sessions,
            mcp_status,
            mcp_toggle,
            mcp_reconnect,
            mcp_clear_auth,
            mcp_authenticate,
            list_session_models,
            rewind_files,
            cancel_queued_message,
            send_queued_message_now,
            stop_session,
            stop_task,
            open_in_terminal,
            platform_limits,
            request_user_attention,
            list_alert_sounds,
            play_alert_sound,
            open_user_sounds_dir,
            list_worktrees,
            worktree_status,
            create_worktree,
            remove_worktree,
            list_extensions,
            set_plugin_enabled,
            get_output_style,
            set_output_style,
            get_auto_compact_window,
            set_auto_compact_window,
            mcp_permission_rules,
            apply_session_overrides,
            fetch_global_mcp_status,
            list_plugin_contents,
            list_marketplaces,
            set_marketplace_auto_update,
            set_all_marketplaces_auto_update,
            refresh_plugin_marketplaces,
            update_plugin,
            reload_plugins,
            set_prompt_suggestions_paused,
            path_exists,
            git_status,
            git_diff,
            git_log,
            git_branches,
            git_commit_files,
            git_commit_file_diff,
            git_commit,
            git_push,
            git_pull,
            git_fetch,
            read_dir,
            read_file,
            read_image,
            stat_files,
            write_file,
            watch_dir,
            unwatch_dir,
            create_file,
            create_dir,
            rename_entry,
            copy_entry,
            delete_to_trash,
            reveal_in_finder,
            terminal_open,
            terminal_write,
            terminal_resize,
            terminal_close,
            load_persisted_state,
            take_folder_routing_report,
            upsert_repo,
            delete_repo,
            generate_machine_key,
            generate_connect_key,
            add_machine,
            delete_machine,
            list_remote_repos,
            list_remote_dir,
            prepare_remote_dir,
            list_local_dir,
            list_local_repos,
            prepare_local_dir,
            upsert_conversation,
            push_remote_conversation_title,
            delete_conversation,
            set_active_conversation,
            wipe_all_data,
            set_awake,
            sleep_lock_status,
            set_sleep_disabled,
            install_sleep_lock_grant,
            remove_sleep_lock_grant,
            power_source,
            set_ui_zoom,
            claude_cli_status,
            claude_cli_update,
            set_claude_cli_auto_update,
            app_control_respond,
            publish_control_event,
            voice_bridge_status,
            set_voice_bridge,
            voice_agent_status,
            set_voice_agent_key,
            clear_voice_agent_key,
            voice_agent_client_secret,
            wake_word_status,
            set_wake_word_config,
            app_control_tools,
            folder_tree,
            remote_status,
            set_remote,
            rotate_remote_mac_token,
            reset_remote_secrets,
            hand_over_keychain_key,
            phone_provisioning_status,
            phone_revocation_status,
            retry_phone_provisioning,
            list_remote_devices,
            pair_remote_device,
            revoke_remote_device,
            retire_legacy_pairing,
            retry_device_provisioning,
            start_claude_login,
            restart_claude_login,
            submit_claude_login_code,
            cancel_claude_login,
            bootstrap_check_host_key,
            bootstrap_forget_host_key,
            bootstrap_server,
            bootstrap_resume,
            bootstrap_cancel,
            machine_diagnose,
            machine_reachability,
            machine_repair,
            align_machine,
            align_machine_if_due,
            machine_align_state,
            set_machine_keep_aligned,
            artifact_host_show,
            artifact_host_set_bounds,
            artifact_host_hide,
            artifact_host_reload,
            artifact_host_close,
            artifact_host_open_claude_url,
            server_launch_begin,
            server_launch_check,
            server_launch_transfer,
            server_launch_copy,
            server_launch_worktree,
            server_launch_finish,
            server_launch_end,
            this_machine_name,
        ])
        .events(collect_events![
            SessionStateEvent,
            SessionMessageEvent,
            SessionPermissionEvent,
            SessionPermissionResolvedEvent,
            SessionCommandsEvent,
            SessionTaskEvent,
            SessionWorkflowProgressEvent,
            SessionTitleEvent,
            SessionSummaryEvent,
            SessionPromptSuggestionEvent,
            SessionPermissionSettledEvent,
            SessionRemoteControlEvent,
            SessionCodexPlanUsageEvent,
            SessionExtensionsChangedEvent,
            AccountLoginEvent,
            TosseCrmEvent,
            TosseLiveStateEvent,
            FsChangeEvent,
            FsWatchErrorEvent,
            WorkflowJournalEvent,
            TerminalOutputEvent,
            TerminalExitEvent,
            AppControlRequestEvent,
            WakeWordEvent,
            ServerLoginPromptEvent,
            ServerLoginResultEvent,
            HostKeyFingerprintEvent,
            BootstrapProgressEvent,
            MachineAlignEvent,
            ServerLaunchProgressEvent,
            artifact_host::ArtifactHostEvent,
            edit_menu::EditMenuEvent,
        ])
}

/// Export the typed TS client into `src/ipc/bindings.ts`. Used by `run()` in
/// debug builds and by the `export_bindings_is_in_sync` test.
#[cfg(debug_assertions)]
fn export_bindings(builder: &Builder<tauri::Wry>) -> Result<(), Box<dyn std::error::Error>> {
    builder.export(
        // u64/i64 (e.g. timestamps, PIDs, sizes) -> TS `number`. JS-safe below
        // 2^53, which covers ms timestamps. Default behavior forbids BigInt
        // outright; switch to BigInt/String later if a value can exceed 2^53.
        // @ts-nocheck header: the generated file imports helpers it may not use
        // (e.g. TAURI_CHANNEL), which trips our strict noUnusedLocals.
        specta_typescript::Typescript::default()
            .bigint(specta_typescript::BigIntExportBehavior::Number)
            .header("// @ts-nocheck\n"),
        "../src/ipc/bindings.ts",
    )?;
    Ok(())
}

/// Sentinels wrapping the PATH the probe prints, so any rc-file noise on stdout
/// (an asdf/nvm banner, a stray `echo` in `.zshrc`) can never be mistaken for a
/// PATH entry — we read only what sits between them.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const PATH_START: &str = "__TOSSE_PATH_START__";
#[cfg(any(target_os = "macos", target_os = "linux"))]
const PATH_END: &str = "__TOSSE_PATH_END__";

/// Pull the PATH printed between our sentinels out of the probe's stdout,
/// ignoring anything an rc file emitted around it. `None` when the markers are
/// absent (treat as a failed probe and keep our own PATH).
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn extract_sentinel_path(stdout: &str) -> Option<&str> {
    let start = stdout.find(PATH_START)? + PATH_START.len();
    let rest = &stdout[start..];
    let end = rest.find(PATH_END)?;
    Some(&rest[..end])
}

/// Merge `resolved` (the login shell's PATH) ahead of `current` (ours), dropping
/// empties and duplicates while preserving order. When `resolved == current` the
/// duplicates collapse back onto it and the result equals the input — so dev
/// (terminal-launched: the inherited PATH already IS the login-shell PATH) is left
/// byte-for-byte unchanged.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn merge_paths(resolved: &str, current: &str) -> String {
    use std::collections::HashSet;
    let mut seen = HashSet::new();
    resolved
        .split(':')
        .chain(current.split(':'))
        .filter(|p| !p.is_empty() && seen.insert(*p))
        .collect::<Vec<_>>()
        .join(":")
}

/// Restore the user's real shell `PATH` into our own environment.
///
/// A macOS GUI app launched from Finder / Dock / Spotlight does NOT inherit the
/// user's shell PATH — it gets a minimal `/usr/bin:/bin:/usr/sbin:/sbin`. So the
/// `claude` binary (typically in `~/.local/bin`), and every tool it later spawns
/// (`git`, `node`, `rg`…), are unresolvable: the session silently fails to start
/// and messages appear to do nothing. (In dev the app is launched from a terminal,
/// inherits the full PATH, and this never bites — which is why it only breaks the
/// installed bundle.)
///
/// Linux has the same gap: an app started from a `.desktop` launcher gets the
/// session's PATH, without what `.bashrc`/`.zshrc` add (nvm, asdf, often
/// `~/.local/bin`). The same probe fixes it; nothing here is macOS-specific.
///
/// Fix: ask the user's login+interactive shell for its real PATH and merge it into
/// ours, so every child process resolves the same binaries a terminal would. The
/// merge is order-stable and de-duplicated, so it is a no-op when the PATH is
/// already rich. Best-effort and time-boxed off-thread: a missing or slow shell
/// must never block startup.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn repair_env_path() {
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::time::Duration;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let (tx, rx) = mpsc::channel();
    // The login shell sources rc files that may be slow (nvm, asdf…) or even hang;
    // run it off-thread and abandon it past the deadline so boot can't wedge.
    std::thread::spawn(move || {
        let out = std::process::Command::new(&shell)
            // -l login (.zprofile/.bash_profile) + -i interactive (.zshrc, where
            // brew/asdf/nvm extend PATH) + -c. `command printf` + sentinels isolate
            // the value from any rc-file stdout noise.
            .arg("-lic")
            .arg(format!("command printf '{PATH_START}%s{PATH_END}' \"$PATH\""))
            // Null stdin so an rc that reads stdin can't block us; null stderr to
            // keep rc noise off ours. Only stdout (the sentinel value) is captured.
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output();
        let _ = tx.send(out);
    });

    // Time-box: a slow/hung login shell must never wedge boot. The abandoned shell
    // is short-lived and OS-reaped.
    let stdout = match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(out)) if out.status.success() => String::from_utf8_lossy(&out.stdout).into_owned(),
        _ => return, // timed out, shell missing, or non-zero exit — keep our PATH
    };
    let Some(resolved) = extract_sentinel_path(&stdout).map(str::trim) else {
        return; // markers absent (polluted/garbled output) — keep our PATH
    };
    if resolved.is_empty() {
        return;
    }

    let current = std::env::var("PATH").unwrap_or_default();
    let merged = merge_paths(resolved, &current);
    // Only touch the env when the merge actually adds something (dev no-op).
    if merged != current {
        std::env::set_var("PATH", merged);
    }
}

/// The bundle filename legacy installs still carry: they predate the "Flight Deck"
/// rebrand and the auto-updater replaces the bundle IN PLACE, keeping its old name.
#[cfg(target_os = "macos")]
const LEGACY_BUNDLE_NAME: &str = "Tosse Code.app";
/// The bundle filename matching the current display name ("Flight Deck").
#[cfg(target_os = "macos")]
const CURRENT_BUNDLE_NAME: &str = "Flight Deck.app";

/// Pure decision for the one-time bundle rename: the path the running `.app` should
/// be renamed to, or `None` when no migration is needed. Split from the filesystem
/// work so the guard is unit-tested.
///
/// Fires ONLY when the bundle is EXACTLY `Tosse Code.app`; after the rename the name
/// no longer matches, so it can never fire twice (no relaunch loop). Dev builds and
/// the `/build-*` test bundles carry other names and are left untouched.
#[cfg(target_os = "macos")]
fn legacy_bundle_rename_target(bundle_path: &std::path::Path) -> Option<std::path::PathBuf> {
    (bundle_path.file_name()?.to_str()? == LEGACY_BUNDLE_NAME)
        .then(|| bundle_path.with_file_name(CURRENT_BUNDLE_NAME))
}

/// The running `.app` bundle path, derived from the executable
/// (`…/Foo.app/Contents/MacOS/<bin>` → `…/Foo.app`). `None` when the layout doesn't
/// match — e.g. `cargo run` / `tauri dev` from `target/`, where there is no bundle.
#[cfg(target_os = "macos")]
fn running_bundle_path() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let bundle = exe.parent()?.parent()?.parent()?; // pop MacOS/, Contents/ → Foo.app
    (bundle.extension()?.to_str()? == "app").then(|| bundle.to_path_buf())
}

/// One-time self-heal for installs that predate the "Flight Deck" rebrand.
///
/// The display name is "Flight Deck" (productName), but the auto-updater replaces the
/// bundle IN PLACE, so an install first set up as `Tosse Code.app` keeps that
/// FILENAME forever. macOS derives the Spotlight/Finder name from the filename
/// (verified: `kMDItemDisplayName` tracks `kMDItemFSName`, NOT `CFBundleDisplayName`)
/// → such installs still surface as "Tosse Code" in Spotlight though the Dock/menus
/// read "Flight Deck". We can't rename users' bundles from the release side, so the
/// app renames ITSELF on launch, re-registers with LaunchServices, and relaunches.
///
/// The IDENTIFIER (`com.tosse.desktop`) is untouched → data dir, TCC grants and the
/// signing DR are all preserved (they key on identifier + certificate, never the
/// filename). Fail-safe: any failure (not a bundle, unwritable `/Applications`,
/// target already present, rename error) leaves the app running normally under its
/// old name — we relaunch ONLY after a successful rename, so a failure never loops.
#[cfg(target_os = "macos")]
fn migrate_legacy_bundle_name() {
    let Some(bundle) = running_bundle_path() else {
        return;
    };
    let Some(target) = legacy_bundle_rename_target(&bundle) else {
        return;
    };
    if target.exists() {
        return; // never clobber a `Flight Deck.app` already sitting alongside.
    }
    if std::fs::rename(&bundle, &target).is_err() {
        return; // unwritable (admin-owned /Applications, read-only DMG) → keep old name.
    }

    // Refresh LaunchServices so Spotlight/Finder pick up the new filename immediately.
    let _ = std::process::Command::new(
        "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister",
    )
    .arg("-f")
    .arg(&target)
    .status();

    // Hand off to the renamed bundle (the Dock tile / aliases still point at the old
    // path until the process restarts) and exit this instance. `-n` is REQUIRED: the
    // in-place rename keeps this live process registered under the same identifier
    // (`com.tosse.desktop`), so a bare `open` would just re-activate this dying
    // instance instead of launching a fresh copy — and the `exit(0)` right below
    // would then leave the app quit with nothing relaunched. `-n` forces a new
    // instance deterministically, independent of that race.
    let _ = std::process::Command::new("/usr/bin/open")
        .arg("-n")
        .arg(&target)
        .spawn();
    std::process::exit(0);
}

/// A webview whose web content process died (WebKit killed it — memory pressure, a crash) is
/// reloaded, as the runtime's own default does. The MAIN view's reload starts a front with
/// nothing while every session keeps running here, so it is counted: the reloaded front says
/// what happened and picks the live sessions back up (`take_view_crashes`,
/// `list_live_sessions`). The reload is sent from another thread: on the main thread the
/// runtime would run it inline, inside this WebKit callback.
#[cfg(target_os = "macos")]
fn on_view_crash(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder.on_web_content_process_terminate(|webview| {
        use tauri::Manager;
        let label = webview.label().to_string();
        eprintln!("[app] the web content process of webview {label:?} terminated; reloading it");
        if label == "main" {
            webview
                .app_handle()
                .state::<ipc::commands::ViewCrashes>()
                .0
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        let webview = webview.clone();
        std::thread::spawn(move || {
            if let Err(e) = webview.reload() {
                eprintln!("[app] failed to reload webview {label:?}: {e}");
            }
        });
    })
}

/// No such hook outside macOS (the runtime offers none).
#[cfg(not(target_os = "macos"))]
fn on_view_crash(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
}

/// Release builds keep a Rust panic fatal, as it was under `panic = "abort"`: the default
/// hook still prints the message, then the process aborts before any unwinding starts.
///
/// The release profile unwinds only so that an Objective-C exception raised beneath one
/// of tao's method overrides can reach NSApplication's handler (see `[profile.release]`
/// in Cargo.toml). An Objective-C exception is not a Rust panic and never reaches this
/// hook, so it still unwinds; a Rust panic does not — no half-dead actor or poisoned lock
/// left running behind a panicked task.
#[cfg(not(debug_assertions))]
fn keep_rust_panics_fatal() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_hook(info);
        std::process::abort();
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Started by the version being replaced, only to receive the remote-access keychain key
    // (`secret_vault`): take it and leave, before anything of the app starts.
    if let Some(code) = secret_vault::adopt_if_asked() {
        std::process::exit(code);
    }

    #[cfg(not(debug_assertions))]
    keep_rust_panics_fatal();

    // Legacy installs first set up as `Tosse Code.app` rename themselves to
    // `Flight Deck.app` and relaunch — before any other startup work, so the hand-off
    // is immediate. No-op on fresh installs and in dev (not a `.app` bundle).
    #[cfg(target_os = "macos")]
    migrate_legacy_bundle_name();

    // Restore the user's PATH before we spawn any child process (the lazy `claude`
    // session, any tool it runs). See fn doc.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    repair_env_path();

    let specta_builder = ipc_builder();

    // Generate the TS client into src/ipc/bindings.ts (debug builds only).
    #[cfg(debug_assertions)]
    export_bindings(&specta_builder).expect("failed to export typescript bindings");

    on_view_crash(tauri::Builder::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Secure auto-update (signature-verified) + relaunch after install.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // OS notifications (agent done / needs attention).
        .plugin(tauri_plugin_notification::init())
        // Wire commands through tauri-specta (replaces generate_handler!).
        .invoke_handler(specta_builder.invoke_handler())
        // The live session registry, reachable from every command.
        .manage(Sessions::new())
        // The cached full-text search index over on-disk conversations (history panel).
        .manage(HistoryIndex::new())
        // The global "search everything" (files + conversations): supersede counter and the
        // per-transcript conversation cache.
        .manage(search::GlobalSearch::new())
        // The editor's single active filesystem watch (live file/tree refresh).
        .manage(fs::FsWatcher::new())
        // Live watches on running workflows' journals (per-agent progress from disk).
        .manage(supervisor::workflow_watch::WorkflowWatchers::new())
        // The live integrated terminals (one PTY-backed shell per conversation).
        .manage(terminal::Terminals::new())
        // The single app-wide macOS keep-awake assertion (managed `caffeinate` child).
        .manage(power::Caffeinate::new())
        // The shared Codex app-server: lazy (spawned on the first Codex conversation),
        // one process multiplexing every Codex thread. An Arc so a conversation actor
        // can hold it beyond the spawning command's lifetime.
        .manage(std::sync::Arc::new(supervisor::codex::CodexServer::new()))
        // The app-control hub: the app-hosted MCP servers' shared core (front
        // bridge + fleet event journal + voice-bridge runtime). An Arc so each
        // Claude session actor can hold it beyond the spawning command.
        .manage(std::sync::Arc::new(appmcp::ControlHub::new()))
        // The wake-word detector: sole owner of the always-on mic capture +
        // on-device inference. An Arc so a blocking `apply` can run off-thread.
        .manage(std::sync::Arc::new(wake::WakeController::new()))
        // In-flight server-side `claude auth login` drives (bootstrap::server_setup).
        // An Arc so `start_claude_login`'s spawned actor can hold it beyond the
        // spawning command's own lifetime.
        .manage(std::sync::Arc::new(bootstrap::server_setup::LoginSessions::new()))
        // In-flight / paused B11 bootstrap-pipeline runs (`bootstrap_server`/
        // `bootstrap_resume`/`bootstrap_cancel`). An Arc for the same reason as
        // `LoginSessions` just above.
        .manage(std::sync::Arc::new(BootstrapSessions::new()))
        // B_lifecycle-#7: per-server serialization for `bootstrap_server`/
        // `bootstrap_resume`/`machine_repair` — an Arc so a `ServerLockGuard` can
        // outlive the spawning command's own lifetime across a paused pipeline run.
        .manage(std::sync::Arc::new(ServerLocks::new()))
        // Server alignment (`bootstrap::align`): each paired server's last pass, and the
        // per-server gate that keeps passes single-file.
        .manage(std::sync::Arc::new(AlignRegistry::new()))
        // C10: last known phone-provisioning outcome per paired daemon, for
        // Settings' per-server status row. An Arc so the background hooks
        // (`add_machine`, `set_remote`) can record into it after their spawning
        // command has already returned.
        .manage(std::sync::Arc::new(appmcp::provision::ProvisionRegistry::new()))
        // Same idea, revoke-side (C10's critical fix): last known outcome of
        // forgetting the OLD phone token per daemon, populated by `set_remote`'s
        // regenerate-pairing sweep.
        .manage(std::sync::Arc::new(appmcp::provision::RevokeRegistry::new()))
        // Last outcome per (sealed-channel device, server) this run, for Settings.
        .manage(std::sync::Arc::new(appmcp::device_provision::DeviceProvisionRegistry::new()))
        // The in-app claude.ai artifact host: the one native child webview the artifact viewer
        // lays over the side region (created lazily, on the first hosted artifact shown).
        .manage(artifact_host::ArtifactHost::new())
        // How many times the main window's web content process died (see `on_view_crash`).
        .manage(ipc::commands::ViewCrashes::default())
        .setup(move |app| {
            use tauri::Manager;

            // Mount the Specta events on this app instance (REQUIRED for events).
            specta_builder.mount_events(app);

            // macOS menu: rebuild the standard menu but WITHOUT "Close Window"
            // (Cmd+W). The default menu binds Cmd+W to closing the window, which on
            // this single-window app quits it — and a native menu accelerator fires
            // before the webview, so the editor's "close the active tab" Cmd+W could
            // never win. Dropping the item frees Cmd+W for the editor (and prevents
            // an accidental quit); Quit (Cmd+Q), Edit (copy/paste/undo…) and Minimize
            // stay intact — Undo/Redo as our own items, routed by `edit_menu`.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{MenuBuilder, SubmenuBuilder};
                let app_menu = SubmenuBuilder::new(app, "Flight Deck")
                    .hide()
                    .hide_others()
                    .show_all()
                    .separator()
                    .quit()
                    .build()?;
                let edit = edit_menu::submenu(app)?;
                let window_menu = SubmenuBuilder::new(app, "Window")
                    .minimize()
                    .build()?;
                let menu = MenuBuilder::new(app)
                    .items(&[&app_menu, &edit, &window_menu])
                    .build()?;
                app.set_menu(menu)?;
            }
            edit_menu::install(app);

            // Re-fit the main webview to its window after a display-scale change (a fullscreen
            // window replugged into a 1x screen was left at twice the window's size).
            display_sync::install(app);

            // Tell the TOSSE credential store which bundle this is, BEFORE anything can
            // touch the Keychain. Its item used to be one fixed name shared by every build,
            // so a `/build-app` test build refreshing its token revoked production's and
            // signed both out; test builds now get their own item, production keeps the
            // historic one (renaming it there would orphan every existing install's).
            tosse::set_bundle_identifier(app.config().identifier.clone());
            // Same per-identity isolation for the voice agent's OpenAI key item:
            // a test build must never read or clobber production's key.
            voice::set_bundle_identifier(app.config().identifier.clone());

            // Open the persistence store in the app data dir (created if absent).
            // The store is the single owner of SQLite; the rest of the core and
            // the UI see domain records via IPC, never rows. dev and the bundled
            // app share the same identifier -> the same db -> a unified list.
            let data_dir = app
                .path()
                .app_data_dir()
                .expect("no app data dir available");
            std::fs::create_dir_all(&data_dir).expect("failed to create app data dir");
            // The closed-lid keep-awake (`pmset disablesleep`) and its safety net. Its
            // ownership marker lives in the data dir, so it is created here, and the launch
            // reconcile runs right away: a previous run that died ARMED (crash, dead
            // battery) left sleep disabled system-wide, and nothing but us re-enables it.
            // Off the setup thread (it shells out to pmset/sudo); the error — typically
            // the authorization is gone, so the Mac is STILL sleepless — is logged here and
            // shown by the front's first status read (owned + disabled + not granted).
            {
                let sleep_lock = std::sync::Arc::new(power::SleepLock::new(&data_dir));
                app.manage(sleep_lock.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(e) = sleep_lock.reconcile_at_launch() {
                        eprintln!("sleep lock launch reconcile failed: {e}");
                    }
                });
            }
            let store = store::Store::open(&data_dir.join("tosse.db"))
                .expect("failed to open the persistence store");
            // Remote-access secrets are sealed at rest under a keychain key
            // (`secret_vault`): load it (made on first use), then seal what an older build
            // left in clear. A key that can't be loaded is recorded on the store — remote
            // access then says why instead of dialing, and nothing is minted over it.
            if let Some(keys) = secret_vault::system_key_store(&app.config().identifier) {
                let has_sealed = store.has_sealed_secrets().unwrap_or_else(|e| {
                    eprintln!("[vault] could not look for sealed secrets ({e}) — a missing key counts as lost");
                    true
                });
                store.set_vault(secret_vault::open_vault(keys.as_ref(), has_sealed));
                if let Some((reason, _)) = store.vault_problem() {
                    eprintln!("[vault] {reason}");
                }
                match store.seal_plaintext_secrets() {
                    Ok(0) => {}
                    Ok(n) => eprintln!("[vault] sealed {n} remote-access secret(s) an older build left in clear"),
                    Err(e) => eprintln!("[vault] could not seal the remote-access secrets left in clear: {e}"),
                }
            }
            // Backfill activity timestamps for conversations created before the
            // `last_activity_at` column existed, so the sidebar's recency order is
            // correct for historical conversations on first launch. The transcript
            // mtime is the proxy for "last message"; created_at is the fallback.
            // No-op once every row is filled (best-effort: a failure here must not
            // block startup — the sidebar simply keeps the unbackfilled order).
            if let Err(e) =
                store.backfill_last_activity(supervisor::history::transcript_mtime_ms)
            {
                eprintln!("last_activity_at backfill failed: {e}");
            }
            // Re-attach conversations an older version ran on the WRONG machine (it routed
            // spawns by path, before folders were (machine, path)) — one-shot, on evidence
            // from this Mac's transcripts. Before the front hydrates, so it loads the
            // repaired rows; the report waits in its slot for the front to announce it.
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let retention_ms =
                i64::from(supervisor::history::transcript_retention_days()) * 24 * 60 * 60 * 1000;
            // A server that IS this Mac under this login (a loopback pairing) gives no
            // evidence — see the pass.
            let this_mac = store::db::ThisMac {
                host_names: ipc::commands::this_mac_host_names(),
                user: ipc::commands::this_mac_login(),
            };
            let routing_report = match store.reconcile_path_routed_conversations(
                supervisor::history::transcript_exists_here,
                || uuid::Uuid::new_v4().to_string(),
                now_ms,
                retention_ms,
                &this_mac,
            ) {
                Ok(report) => report,
                Err(e) => {
                    eprintln!("folder routing repair failed: {e}");
                    Some(store::FolderRoutingReport {
                        error: Some(format!(
                            "Couldn't check conversations an earlier version may have run on another \
                             machine ({e}) — the check runs again at the next launch."
                        )),
                        ..Default::default()
                    })
                }
            };
            app.manage(ipc::commands::FolderRoutingReportSlot(std::sync::Mutex::new(routing_report)));
            // Dev/demo: seed a remote (SSH) conversation when asked, so the app opens
            // already connected to a remote container (see TOSSE_SEED_REMOTE_*). No-op
            // on a normal run (env vars unset).
            seed_remote_demo_if_requested(&store);
            // Sweep orphaned SSH pairing keys left under ssh_keys/ by an abandoned
            // pairing attempt (pre-A3 leak: `server-<uuid>` / `{slug}-{uuid}` files
            // never claimed nor cleaned up — 7+ existed on Armand's machine). Runs once
            // per app launch, here rather than gated per-call, since this is the
            // earliest point the store (and so the referenced-key set) is open.
            // `load_state` failing degrades to "skip the sweep entirely" (fail-safe —
            // see `sweep_orphan_ssh_keys`), never to blocking startup — but, unlike a
            // bare `.ok()`, the real error is logged first (mirrors the
            // `backfill_last_activity` handling right above), so a genuine store-read
            // failure (corrupt table, locked db, …) leaves a diagnostic trail instead
            // of silently disabling the sweep.
            // `ssh_keys/` holds every paired server's private key: narrow it to 0700 if
            // an older version left it at the umask's default (security review L17).
            // Best-effort — a failure is logged, never fatal to startup.
            match ipc::commands::tighten_private_dir(&data_dir.join("ssh_keys")) {
                Ok(true) => eprintln!("[ssh_keys] narrowed the key directory to owner-only (0700)"),
                Ok(false) => {}
                Err(e) => eprintln!("[ssh_keys] could not narrow the key directory to 0700: {e}"),
            }
            // ssh used to read the dedicated known-hosts path split on its space and pin
            // into `~/Library/Application`: carry those pins over once, before any ssh runs,
            // so no paired server is re-pinned blindly (see the function's doc).
            match bootstrap::connect::migrate_split_known_hosts_once(&store, &data_dir.join("remote_known_hosts")) {
                Ok(Some(report)) if report.stray.is_some() => eprintln!(
                    "[known_hosts] carried {} host key(s) over from {} ({} already there, {} left out: \
                     a different key is saved for that server); that file is left in place",
                    report.copied,
                    report.stray.as_deref().map(|p| p.display().to_string()).unwrap_or_default(),
                    report.duplicates,
                    report.conflicts,
                ),
                Ok(_) => {}
                Err(e) => eprintln!(
                    "[known_hosts] could not carry over the host keys ssh saved outside Flight Deck's \
                     known-hosts file: {e} — tried again at the next launch"
                ),
            }
            // A removed server whose phone access is not confirmed withdrawn yet — a
            // legacy token or an encrypted phone — keeps its key until it is (M10,
            // `delete_machine_core`): those keys count as referenced too
            // (`machines_holding_keys`) — an unreadable list skips the sweep (fail-safe).
            let machines_for_sweep = match store.machines_holding_keys() {
                Ok(machines) => Some(machines),
                Err(e) => {
                    eprintln!("[ssh_keys] orphan sweep skipped: could not read which servers hold a key: {e}");
                    None
                }
            };
            ipc::commands::sweep_orphan_ssh_keys(
                &data_dir.join("ssh_keys"),
                machines_for_sweep.as_deref(),
            );
            app.manage(store);

            // Retry withdrawing this Mac's phone pairing from servers removed while
            // they could not confirm it (M10), then revoke the phone token an older
            // `flightdeckd init` minted on paired servers not cleaned yet — in the
            // background, never blocking startup, one server after another; each is a
            // no-op without such a server.
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let store = handle.state::<store::Store>();
                    let data_dir = handle.path().app_data_dir().ok();
                    let known_hosts =
                        data_dir.as_ref().map(|d| d.join("remote_known_hosts").to_string_lossy().into_owned());
                    let ssh_keys = data_dir.as_ref().map(|d| d.join("ssh_keys"));
                    ipc::commands::retry_removed_server_revocations(&store, known_hosts.as_deref(), ssh_keys.as_deref())
                        .await;
                    appmcp::provision::clean_init_phone_tokens_at_launch(&store, known_hosts.as_deref()).await;
                    // Sealed-channel devices: provision what a server lacks, remove
                    // what a revoke still owes (one server after another).
                    let registry = (*handle.state::<std::sync::Arc<appmcp::device_provision::DeviceProvisionRegistry>>()).clone();
                    let hub = (*handle.state::<std::sync::Arc<appmcp::ControlHub>>()).clone();
                    // Phones whose keys all expired long ago are revoked for good (§7.6).
                    let purge = |store: &store::Store| {
                        match ipc::remote_devices::purge_expired_devices(store, &hub, appmcp::devices::now_ms()) {
                            Ok(gone) if !gone.is_empty() => eprintln!("[devices] revoked {} expired phone(s)", gone.len()),
                            Ok(_) => {}
                            Err(e) => eprintln!("[devices] could not purge expired phones: {e}"),
                        }
                    };
                    purge(&store);
                    appmcp::device_provision::sync_devices_on_all_machines(&store, known_hosts.as_deref(), &registry).await;
                    // Then every 10 minutes, while something is still owed (a server
                    // that was off, a removal not confirmed): a revoked phone must not
                    // keep a key on a server until the next launch. Idle otherwise — no
                    // ssh round trip when every server is up to date.
                    let mut tick = tokio::time::interval(std::time::Duration::from_secs(600));
                    tick.tick().await;
                    loop {
                        tick.tick().await;
                        purge(&store);
                        ipc::commands::retry_removed_server_revocations(&store, known_hosts.as_deref(), ssh_keys.as_deref())
                            .await;
                        if appmcp::device_provision::sync_owed(&store, &registry) {
                            appmcp::device_provision::sync_devices_on_all_machines(&store, known_hosts.as_deref(), &registry)
                                .await;
                        }
                    }
                });
            }

            // App-control hub: install its front outlet AND its revocation sink
            // (C10's critical fix — `relay::connect_once` clears a queued phone
            // revocation only once it has actually sent that frame, so the sink
            // must be installed before `apply_remote` below can ever connect),
            // then start the voice bridge if it was left enabled (the honest
            // outcome — including a failed bind — lands in `voice_bridge_status`
            // for the Settings UI).
            {
                let hub = (*app.state::<std::sync::Arc<appmcp::ControlHub>>()).clone();
                let emitter = std::sync::Arc::new(ipc::events::AppControlEmitter {
                    app: app.handle().clone(),
                });
                hub.set_sink(emitter.clone());
                hub.set_revocation_sink(emitter.clone());
                hub.set_mac_token_sink(emitter);
                // Sealed-channel phones: what their own sealed calls change is
                // persisted through this sink (the hub never touches the store).
                hub.set_device_sink(std::sync::Arc::new(ipc::remote_devices::DeviceStoreSink {
                    app: app.handle().clone(),
                }));
                let cfg = ipc::commands::load_voice_config(&app.state::<store::Store>());
                if cfg.enabled {
                    tauri::async_runtime::spawn(async move { hub.apply_voice(cfg).await });
                }
            }

            // Wake word: wire the detection sink to a WakeWordEvent, then arm the
            // detector if it was left enabled. `apply` loads the models and opens
            // the mic (blocking, up to a few seconds), so run it off the setup
            // thread — its honest outcome lands in `wake_word_status`.
            {
                let wake = (*app.state::<std::sync::Arc<wake::WakeController>>()).clone();
                let emit_handle = app.handle().clone();
                wake.set_on_detect(std::sync::Arc::new(move |phrase: &str, score: f32| {
                    let ev = ipc::events::WakeWordEvent { phrase: phrase.to_string(), score };
                    if let Err(e) = ev.emit(&emit_handle) {
                        eprintln!("[wake] failed to emit WakeWordEvent: {e}");
                    }
                }));
                let cfg =
                    ipc::commands::load_wake_config(app.handle(), &app.state::<store::Store>());
                if cfg.enabled {
                    let wake = wake.clone();
                    std::thread::spawn(move || {
                        // Without an OpenAI key every detection is dropped, so the
                        // mic stays off — paused, choice kept (`require_voice_key`).
                        let has_key = voice::status().configured;
                        let _ = wake.apply(wake::require_voice_key(cfg, has_key));
                    });
                }
            }

            // Remote access (phone): always seed the relay config into the hub so
            // Settings can render the pairing QR, and dial the relay out if it was
            // left enabled (apply_remote stores the config either way, then only
            // connects when enabled).
            {
                let hub = (*app.state::<std::sync::Arc<appmcp::ControlHub>>()).clone();
                let cfg = ipc::commands::load_remote_config(&app.state::<store::Store>());
                // The sealed-channel devices first: the first connect authorizes them.
                hub.set_devices(ipc::remote_devices::load_live_devices(&app.state::<store::Store>()));
                tauri::async_runtime::spawn(async move { hub.apply_remote(cfg).await });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tosse-code")
        .run(|app_handle, event| {
            // On app exit, tear every live session down so we never orphan a
            // `claude` child (nor any of its tool/MCP grandchildren — each session
            // runs in its own process group and the actor's ladder signals the
            // whole group; see `supervisor::transport`). Request shutdown on every
            // session, then wait until the registry drains — each actor evicts
            // itself once its process is reaped — capped so quit never hangs.
            if let tauri::RunEvent::Exit = event {
                use std::time::{Duration, Instant};
                use tauri::Manager;
                // Kill every integrated-terminal shell so we never orphan one.
                app_handle.state::<terminal::Terminals>().kill_all();
                // Release the macOS keep-awake assertion so we never orphan the
                // `caffeinate` child holding the Mac awake forever. (Release never fails;
                // the child also self-terminates via `-w <pid>` if we somehow don't reach
                // here — see `power::Caffeinate::hold`.)
                let _ = app_handle.state::<power::Caffeinate>().set_awake(false);
                // Re-enable sleep if the closed-lid flag is ours: unlike `caffeinate`, it is
                // SYSTEM STATE that outlives us. Synchronous (a ~50 ms `sudo -n`) so the
                // flag is clear before the process is gone; the deadman is the belt for the
                // paths that never reach here. See `power::SleepLock`.
                if let Err(e) = app_handle
                    .state::<std::sync::Arc<power::SleepLock>>()
                    .release_at_exit()
                {
                    eprintln!("could not re-enable sleep at quit: {e}");
                }
                // Cancel every in-flight server-side claude sign-in, so quitting Flight
                // Deck never leaves the local ssh process — and the remote `claude auth
                // login` it's driving, possibly still blocked on the "paste code" prompt
                // — orphaned. Bounded the same way the session/Codex teardowns below are.
                let login_sessions = app_handle
                    .state::<std::sync::Arc<bootstrap::server_setup::LoginSessions>>();
                tauri::async_runtime::block_on(async {
                    login_sessions.cancel_all().await;
                    let deadline = Duration::from_secs(6);
                    let start = Instant::now();
                    while !login_sessions.is_empty().await && start.elapsed() < deadline {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                });
                let sessions = app_handle.state::<Sessions>();
                let handles = sessions.handles();
                if !handles.is_empty() {
                    tauri::async_runtime::block_on(async {
                        // Each request bounded: an actor whose command queue is full must not
                        // freeze the quit (this runs on the main thread) before the deadline
                        // below even starts.
                        for handle in &handles {
                            let _ = tokio::time::timeout(Duration::from_millis(500), handle.shutdown()).await;
                        }
                        let deadline = Duration::from_secs(6);
                        let start = Instant::now();
                        while !sessions.is_empty() && start.elapsed() < deadline {
                            tokio::time::sleep(Duration::from_millis(50)).await;
                        }
                    });
                }
                // Belt: tear the shared Codex app-server down so its MCP children are
                // never orphaned. The per-session shutdowns above already trigger this
                // when the last Codex thread closes (its actor's `close_thread`), but a
                // leaked server is reaped here too. Bounded so quit never hangs. NB the
                // group-SIGKILL sweep can't reach `setsid` MCP children — only this
                // graceful path (stdin EOF) does (see `supervisor::codex::transport`).
                let codex_server =
                    app_handle.state::<std::sync::Arc<supervisor::codex::CodexServer>>();
                tauri::async_runtime::block_on(async {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(6),
                        codex_server.shutdown_all(),
                    )
                    .await;
                });
            }
        });
}

#[cfg(all(test, debug_assertions))]
mod tests {
    use super::*;

    /// Regenerate `src/ipc/bindings.ts` from the live IPC contract. Running the
    /// test suite keeps the committed TS bindings in sync with the Rust types.
    #[test]
    fn export_bindings_regenerates_ts_client() {
        export_bindings(&ipc_builder()).expect("bindings export should succeed");
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod path_repair_tests {
    use super::*;

    #[test]
    fn merge_puts_resolved_first_and_dedupes_in_order() {
        // Resolved entries lead; duplicates already present in `current` are not
        // repeated; current-only entries are appended.
        let merged = merge_paths(
            "/opt/homebrew/bin:/usr/bin",
            "/usr/bin:/bin:/sbin",
        );
        assert_eq!(merged, "/opt/homebrew/bin:/usr/bin:/bin:/sbin");
    }

    #[test]
    fn merge_drops_empty_segments() {
        assert_eq!(merge_paths(":/a::/b:", "/a:"), "/a:/b");
    }

    #[test]
    fn merge_is_noop_when_resolved_equals_current() {
        // Dev: the inherited PATH already IS the login-shell PATH -> identical
        // output, so repair_env_path's `merged != current` guard skips set_var.
        let current = "/opt/homebrew/bin:/usr/bin:/bin";
        assert_eq!(merge_paths(current, current), current);
    }

    #[test]
    fn extract_reads_value_between_sentinels() {
        let stdout = format!("{PATH_START}/a:/b{PATH_END}");
        assert_eq!(extract_sentinel_path(&stdout), Some("/a:/b"));
    }

    #[test]
    fn extract_ignores_rc_file_noise_around_the_value() {
        // An rc file printed a banner before AND after the real value.
        let stdout = format!(
            "Restored session: 42\n{PATH_START}/opt/homebrew/bin:/usr/bin{PATH_END}\nwelcome!\n"
        );
        assert_eq!(
            extract_sentinel_path(&stdout),
            Some("/opt/homebrew/bin:/usr/bin"),
        );
    }

    #[test]
    fn extract_returns_none_when_markers_absent() {
        assert_eq!(extract_sentinel_path("/usr/bin:/bin no markers here"), None);
    }
}

#[cfg(all(test, target_os = "macos"))]
mod bundle_migration_tests {
    use super::*;
    use std::path::{Path, PathBuf};

    #[test]
    fn renames_the_exact_legacy_bundle() {
        assert_eq!(
            legacy_bundle_rename_target(Path::new("/Applications/Tosse Code.app")),
            Some(PathBuf::from("/Applications/Flight Deck.app")),
        );
    }

    #[test]
    fn renames_in_place_wherever_the_bundle_lives() {
        // Self-heal works from any location the user put it (as long as it's writable
        // at runtime) — only the filename is swapped, the parent dir is preserved.
        assert_eq!(
            legacy_bundle_rename_target(Path::new("/Users/me/Desktop/Tosse Code.app")),
            Some(PathBuf::from("/Users/me/Desktop/Flight Deck.app")),
        );
    }

    #[test]
    fn already_renamed_is_a_noop() {
        // After the rename the name no longer matches → the migration never fires
        // twice, so a successful rename can't produce a relaunch loop.
        assert_eq!(
            legacy_bundle_rename_target(Path::new("/Applications/Flight Deck.app")),
            None,
        );
    }

    #[test]
    fn leaves_dev_and_test_bundles_alone() {
        // Only the EXACT legacy name migrates; everything else is left untouched.
        for name in [
            "Flight Deck dev build.app", // /build-dev
            "FlightDeck feat-x.app",     // /build-app
            "Tosse Code Test State.app", // test-state overlay
            "Tosse Code.app.bak",        // not exactly the legacy name
            "Tosse Code",                // no .app at all
        ] {
            let p = PathBuf::from("/Applications").join(name);
            assert_eq!(
                legacy_bundle_rename_target(&p),
                None,
                "should not migrate {name}",
            );
        }
    }
}
