// TanStack Query wrappers around the TOSSE connection commands (Settings → TOSSE).
//
// TOSSE is the internal CRM, NOT an agent backend: this signs the human in to their own
// data, and the whole app works without it. The hooks nevertheless share the
// `["account-status"]` query-key prefix with the Claude/Codex accounts, because the sign-in
// completes through the same app-global `account_login` event — whose handler invalidates
// that prefix (see `useGlobalSessionEvents`), so the card refreshes itself for free.

import { useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { commands } from "./client";
import type {
  LocalRepoScan,
  Result,
  TosseAccountStatus,
  TosseBriefing,
  TosseOffBoardTask,
  TosseProjectRepo,
  TosseRepoLink,
  TosseRepoLinksPayload,
  TosseTask,
  TosseTaskDetail,
} from "./client";
import { accountStatusKey } from "./useAccounts";
// "The session is gone" vs "one request failed" — a wording CONTRACT with the Rust side,
// so it lives in its own tested module rather than as a local predicate here.
import { isSessionGone } from "./tosseErrors";
import {
  OFF_BOARD_SECTIONS,
  patchTaskAssignee,
  routeTaskStatus,
  type BoardCaches,
} from "../features/tosse/tosseModel";
import { refreshLinkedTaskMeta, useConversationsStore } from "../store/conversationsStore";
import { useDisplay } from "../store/display";

async function unwrap<T>(p: Promise<Result<T, string>>): Promise<T> {
  const res = await p;
  if (res.status === "error") throw new Error(res.error);
  return res.data;
}

export const tosseStatusKey = () => accountStatusKey("tosse");

/**
 * The TOSSE connection state. Deliberately cheap to keep mounted: the command answers
 * from the locally stored session and only reaches the network for the identity, so an
 * offline machine still reports "connected" instead of flapping to signed-out.
 */
export function useTosseConnection(enabled = true) {
  return useQuery<TosseAccountStatus>({
    queryKey: tosseStatusKey(),
    enabled,
    queryFn: () => unwrap(commands.tosseStatus()),
    staleTime: 30_000,
  });
}

/**
 * Whether TOSSE surfaces may show at all: the TOSSE tab preference is on AND the CRM is
 * signed in. ONE definition for every surface that asks (the view switcher, the header, the
 * conversation side panel), so they can never disagree about whether TOSSE "exists". Passing
 * the preference as `enabled` means a user who switched TOSSE off never runs the status query.
 */
export function useTosseAvailable(): boolean {
  const tosseTabEnabled = useDisplay((s) => s.tosseTasksView);
  const { data } = useTosseConnection(tosseTabEnabled);
  return tosseTabEnabled && data?.connected === true;
}

/**
 * Sign-in / sign-out actions. `loginStart` returns the authorization URL for the caller to
 * open; the flow then completes ASYNCHRONOUSLY when the browser hits the app's loopback
 * callback, and the outcome arrives as the `account_login` event with `backend: "tosse"`
 * (same shape as the Codex login).
 */
export function useTosseConnectionActions() {
  const qc = useQueryClient();
  // Both keys: the connection state AND everything derived from it. A sign-out that left
  // the repo links cached would keep the sidebar marks lit on a dead session.
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: tosseStatusKey() });
    invalidateTosseRepoLinks(qc);
  };
  const loginStart = useMutation({
    mutationFn: (): Promise<string> => unwrap(commands.tosseLoginStart()),
  });
  const loginCancel = useMutation({
    mutationFn: (): Promise<null> => unwrap(commands.tosseLoginCancel()),
  });
  const logout = useMutation({
    mutationFn: (): Promise<null> => unwrap(commands.tosseLogout()),
    // Refresh on BOTH outcomes: a failed revocation still signed us out locally, so the
    // card must stop showing a session that no longer exists on this Mac.
    onSettled: refresh,
  });
  // `refresh` is exposed because cancelling a sign-in needs it: cancelling only stops us
  // WAITING, and the browser round-trip may already have completed — in which case we are
  // connected and the card must not keep claiming otherwise until staleTime lapses.
  return { loginStart, loginCancel, logout, refresh };
}

export const tosseRepoLinksKey = ["tosse-repo-links"] as const;

/**
 * Refresh the repo-links query. Call it wherever the TOSSE SESSION changes.
 *
 * Without this the payload's `connected` flag — the gate every badge reads — stays stuck
 * for a full `staleTime`: sign in, and the marks simply do not appear for five minutes
 * (the feature reads as broken on first use); sign out, and they keep showing CRM names
 * and context for a session that no longer exists.
 */
export function invalidateTosseRepoLinks(qc: ReturnType<typeof useQueryClient>): void {
  void qc.invalidateQueries({ queryKey: tosseRepoLinksKey });
}

/**
 * How each Flight Deck folder maps to a TOSSE repository — the whole table in one query,
 * because the CRM's repository list is a single request and matching needs all of it.
 *
 * ONE shared query for every repo header: keyed globally (not per repo), so N sidebar
 * badges cost one fetch. A signed-out user gets `connected: false` for free — the command
 * returns before reading a single git remote.
 *
 * `enabled` lets the caller skip the work entirely when the feature is switched off in
 * Settings, so the display preference costs nothing rather than merely hiding the result.
 */
export function useTosseRepoLinks(enabled = true) {
  // The set of folders is an INPUT of the answer, so it belongs in the key: a repo added
  // since the last fetch has no entry in the payload, and the card would then describe that
  // absence as a fact about the folder ("it has no git remote"). Adding or removing a
  // folder now re-runs the match instead of waiting out `staleTime`.
  // `tosseRepoLinksKey` stays the PREFIX, so invalidating by it still matches every variant.
  const repoKey = useConversationsStore((s) => s.repos.map((r) => r.id).join(","));
  useRemoteOriginSweep(enabled, repoKey);
  return useQuery<TosseRepoLinksPayload>({
    queryKey: [...tosseRepoLinksKey, repoKey],
    enabled,
    queryFn: () => unwrap(commands.tosseRepoLinks()),
    // Repositories move rarely and each refetch shells out to `git` once per folder, so
    // this stays deliberately cold; the mutation below invalidates it on a real change.
    staleTime: 5 * 60_000,
  });
}

export const tosseRemoteOriginsKey = ["tosse-remote-origins"] as const;

/**
 * Ask each paired server for the `origin` of the folders that live on it, so a remote
 * repository matches its TOSSE entry BY ITSELF — the way a local one always has.
 *
 * It runs beside `useTosseRepoLinks`, never inside it: that query is what the sidebar
 * waits on at load, and an SSH round trip does not belong on that path. The answer lands
 * in SQLite, so the match is instant on every later load and still works with the server
 * switched off — the reason it is cached rather than merely awaited.
 *
 * Once per app run (`staleTime: Infinity`) — a repository's origin is set once and then
 * never again, so re-asking on every render would be pure noise on someone's server. The
 * folder list is in the key, so adding a remote folder does ask about it; the card's
 * Refresh button forces a re-ask for the rare case where an origin genuinely moved.
 *
 * ⚠️ The refetch is driven by a sweep COMPLETING (`dataUpdatedAt`), not by the VALUE of
 * `changed` changing. Watching the value silently lost the signal on a repeat: the server
 * is off at launch, the first sweep returns `changed: true` for some other folder, then
 * the user starts the server and presses Refresh — the second sweep reaches it, writes the
 * url, and returns `true` again. Same value, so the effect never fired and Refresh did
 * visibly nothing, in the exact situation it exists for. There is no loop to fear either
 * way: the two queries have different keys and the sweep is `staleTime: Infinity`, so
 * invalidating the links cannot re-trigger it.
 */
/**
 * Force the next sweep to ASK the servers again, instead of settling for what they said
 * last time. Behind a hook so the card stays free of query plumbing — and so the key has
 * one owner.
 *
 * The card's Refresh button needs it: a remote folder's url is cached, so re-running the
 * match alone would re-read the same answer and the button would do nothing in the exact
 * situation someone presses it (the server was off at launch; an origin really moved).
 */
export function useRefreshRemoteOrigins(): () => void {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: tosseRemoteOriginsKey });
}

/** The sweep whose answer this app run has already acted on, so ONE sweep costs ONE
 *  refetch however many components are observing it.
 *
 *  ⚠️ Module-level on purpose. This hook runs inside `useTosseRepoLinks`, which every
 *  repo badge calls: with the effect alone, a sidebar of 8 repositories fired 8
 *  `invalidateQueries` in the same commit — 8 `tosse_repo_links` invocations, each one an
 *  HTTPS request to the CRM plus a `git remote get-url` per local folder, for a single
 *  logical refresh. Keyed by the sweep's completion stamp, which is exactly "this
 *  answer", so a later sweep still gets its one refetch. */
let actedOnSweepAt = 0;

function useRemoteOriginSweep(enabled: boolean, repoKey: string): void {
  const qc = useQueryClient();
  const { data: sweep, dataUpdatedAt } = useQuery({
    queryKey: [...tosseRemoteOriginsKey, repoKey],
    enabled,
    queryFn: () => unwrap(commands.tosseProbeRemoteOrigins()),
    staleTime: Infinity,
    // A server that is off is not a failure worth hammering: the folders keep their
    // cached answer, and the card says where they live.
    retry: false,
  });
  useEffect(() => {
    if (!dataUpdatedAt || !sweep) return;
    // A sweep that never ran (another one held the lock) is not an answer: the one that
    // DID run reports for itself.
    if (sweep.skipped) return;
    if (dataUpdatedAt <= actedOnSweepAt) return;
    actedOnSweepAt = dataUpdatedAt;
    void qc.invalidateQueries({ queryKey: tosseRepoLinksKey });
  }, [dataUpdatedAt, sweep, qc]);
}

/** What a sweep lost on its way to SQLite, for the surface that shows the folder.
 *
 *  An answer we paid an SSH round trip for and then failed to cache is invisible
 *  otherwise: the folder keeps reading as never-probed and Refresh looks inert. */
export function useRemoteOriginWriteErrors(): string[] {
  const repoKey = useConversationsStore((s) => s.repos.map((r) => r.id).join(","));
  const { data } = useQuery({
    queryKey: [...tosseRemoteOriginsKey, repoKey],
    enabled: false,
    queryFn: () => unwrap(commands.tosseProbeRemoteOrigins()),
  });
  return data?.writeErrors ?? [];
}

/** One folder's link, or `undefined` while the query is still loading / disabled. */
export function repoLinkFor(
  payload: TosseRepoLinksPayload | undefined,
  repoId: string,
): TosseRepoLink | undefined {
  return payload?.links.find((l) => l.repoId === repoId);
}

/**
 * Pin a folder to a TOSSE repository by hand (or clear it with `null`).
 *
 * Purely local — TOSSE has no field for a machine path and is never written to. The
 * account-status key is NOT touched: this changes an association, not the session.
 */
export function useLinkTosseRepository() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { repoId: string; repositoryId: string | null }): Promise<null> =>
      unwrap(commands.tosseLinkRepository(v.repoId, v.repositoryId)),
    // Refetch on success only: a failed write must leave the displayed link alone rather
    // than flicker to a state the database never accepted.
    onSuccess: () => qc.invalidateQueries({ queryKey: tosseRepoLinksKey }),
  });
}

export const localRepoScanKey = (urls: string[]) =>
  ["local-repo-scan", [...urls].sort().join("|")] as const;

/**
 * The clones of a project's repositories ALREADY on this Mac — including the ones Flight
 * Deck has never been told about.
 *
 * This is what turns "no folder is associated with this project" from a dead end into a
 * one-click answer: the repository is usually cloned, it was simply never added to the app.
 *
 * Local and on demand: it only runs when a dialog actually needs a folder (`enabled`), and
 * it reads `.git/config` rather than spawning git per folder — MEASURED at ~19 ms for a
 * whole home directory. `staleTime` is long because clones do not appear by the minute.
 */
export function useLocalRepoScan(urls: string[], enabled: boolean) {
  return useQuery<LocalRepoScan>({
    queryKey: localRepoScanKey(urls),
    enabled: enabled && urls.length > 0,
    queryFn: () => unwrap(commands.scanLocalGitRepos(urls)),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export const tosseProjectReposKey = ["tosse-project-repos"] as const;

/**
 * Which local folder each TOSSE project's work happens in, as the user pinned it.
 *
 * Local data (SQLite), so this never touches the network and stays valid offline — it is
 * what lets "Start" work on a task whose project was already answered for, whatever the
 * CRM is doing. One shared query for the whole view; there are a handful of rows.
 */
export function useTosseProjectRepos(enabled = true) {
  return useQuery<TosseProjectRepo[]>({
    queryKey: tosseProjectReposKey,
    enabled,
    queryFn: () => unwrap(commands.tosseProjectRepos()),
    // Only this app writes them, and the mutation below invalidates on success.
    staleTime: Infinity,
  });
}

/** Pin a TOSSE project to a local folder, or forget the pin with `null`. */
export function useLinkTosseProjectRepo() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { projectId: string; repoId: string | null }): Promise<null> =>
      unwrap(commands.tosseLinkProjectRepo(v.projectId, v.repoId)),
    // Success only: a refused write must leave the displayed folder alone rather than
    // flicker to one the database never stored.
    onSuccess: () => qc.invalidateQueries({ queryKey: tosseProjectReposKey }),
  });
}

// ── Tasks view ──────────────────────────────────────────────────────────────────────

export const tosseBriefingKey = ["tosse-briefing"] as const;
/** Prefix shared by every single-task query — invalidate this to refresh whichever task
 *  panel is open, whatever its id. */
export const tosseTaskKeyPrefix = ["tosse-task"] as const;
export const tosseTaskKey = (id: string) => [...tosseTaskKeyPrefix, id] as const;

/**
 * Everything the tasks view shows, in one query.
 *
 * Refetched when the window regains focus, because the CRM is also edited in a browser and
 * by agents through the MCP: coming back to Flight Deck should not show yesterday's board.
 * `staleTime` keeps switching views from re-fetching on every tab click.
 */
export function useTosseBriefing(enabled = true) {
  const qc = useQueryClient();
  return useQuery<TosseBriefing>({
    queryKey: tosseBriefingKey,
    enabled,
    queryFn: async () => {
      try {
        const briefing = await unwrap(commands.tosseBriefing());
        // The CRM was just read, so this is the moment to re-stamp the title + status
        // every LINKED conversation keeps its own copy of. Done here rather than in a
        // component effect because the answer belongs to the fetch, not to whichever
        // view happens to be mounted: the delete warning reads that copy, and it must
        // not go stale just because the tasks view was never opened this run.
        refreshLinkedTaskMeta(
          [...briefing.projects.flatMap((p) => p.tasks), ...briefing.generalTasks].map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
          })),
        );
        return briefing;
      } catch (e) {
        // A session that died between two refreshes has to reach the CONNECTION state, or
        // the tab stays up over a board it can no longer load: every retry fails the same
        // way, and the one thing that would fix it — signing in again — is in a Settings
        // tab the view never points at. Re-reading the status makes the tab withdraw and
        // the card explain why. The error still propagates, so nothing is swallowed.
        if (isSessionGone(e)) void qc.invalidateQueries({ queryKey: tosseStatusKey() });
        throw e;
      }
    },
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}

export const tosseWebUrlKey = ["tosse-web-url"] as const;

/**
 * Where TOSSE lives in a browser — the origin behind every "Open in TOSSE" link.
 *
 * Never expires: it comes from the OAuth metadata, which is discovered once per run and
 * cached in the core, so refetching would only re-ask a question whose answer cannot change
 * under us. A failure leaves the links out rather than rendering ones that lead nowhere —
 * the caller says so on the surface that would have carried them.
 */
export function useTosseWebUrl(enabled = true) {
  return useQuery<string>({
    queryKey: tosseWebUrlKey,
    enabled,
    queryFn: () => unwrap(commands.tosseWebUrl()),
    staleTime: Infinity,
    retry: false,
  });
}

/**
 * The prefix every off-board list shares, so one invalidation covers them all — a status
 * write can move a task between ANY two of them and we would otherwise have to remember to
 * name each list at every call site.
 */
export const tosseOffBoardKeyPrefix = ["tosse-offboard"] as const;
export const tosseOffBoardKey = (status: string) => ["tosse-offboard", status] as const;

/**
 * The tasks of one status the briefing structurally omits — `Backlog` and `En attente`.
 *
 * One extra request per status, and deliberately cold ones: these are what you are NOT
 * working on, so they do not need to track the board minute by minute. They are still
 * invalidated by the writes below, so moving a task into or out of either is reflected.
 */
export function useTosseOffBoard(status: string, enabled = true) {
  return useQuery<TosseOffBoardTask[]>({
    queryKey: tosseOffBoardKey(status),
    enabled,
    queryFn: () => unwrap(commands.tosseTasksByStatus(status)),
    staleTime: 5 * 60_000,
  });
}

/**
 * The ONE way a single task is fetched — shared by the detail panel and by the linked-task
 * reconcile, so a query key can never end up with two different `queryFn`s (whichever
 * observer happens to trigger the fetch would then decide what the other one gets).
 *
 * Re-stamps the linked conversation's denormalised copy, for the same reason the briefing
 * does: the answer belongs to the FETCH, not to whichever view is mounted. This is the path
 * that reaches a task the briefing structurally cannot carry — a finished one — and it is
 * what stops the delete dialog from asking about work that is already done.
 *
 * A failure re-stamps nothing, so the copy stays at its last known value: the documented
 * offline behaviour, and the conservative direction (the guard keeps asking rather than
 * quietly giving up on a task that may well still be live).
 */
export function taskDetailQuery(taskId: string) {
  return {
    queryKey: tosseTaskKey(taskId),
    queryFn: async (): Promise<TosseTaskDetail> => {
      const detail = await unwrap(commands.tosseTaskDetail(taskId));
      refreshLinkedTaskMeta([
        { id: detail.task.id, title: detail.task.title, status: detail.task.status },
      ]);
      return detail;
    },
    staleTime: 30_000,
  };
}

/** One task in full — fetched only when a row is opened (the briefing omits the Markdown). */
export function useTosseTaskDetail(taskId: string | null) {
  return useQuery<TosseTaskDetail>({
    ...taskDetailQuery(taskId ?? ""),
    enabled: taskId != null,
  });
}

/** Apply `f` to the cached briefing, if there is one. Returns the previous value so a
 *  failed write can put it back exactly as it was. */
function patchBriefing(
  qc: ReturnType<typeof useQueryClient>,
  f: (b: TosseBriefing) => TosseBriefing,
): TosseBriefing | undefined {
  const previous = qc.getQueryData<TosseBriefing>(tosseBriefingKey);
  if (previous) qc.setQueryData<TosseBriefing>(tosseBriefingKey, f(previous));
  return previous;
}

/** Every board cache as one value, and the way back. `null` means "nothing cached" and is
 *  carried as such — see {@link BoardCaches}. */
function readBoardCaches(qc: ReturnType<typeof useQueryClient>): BoardCaches {
  const offBoard: Record<string, TosseOffBoardTask[] | null> = {};
  for (const status of OFF_BOARD_SECTIONS) {
    offBoard[status] = qc.getQueryData<TosseOffBoardTask[]>(tosseOffBoardKey(status)) ?? null;
  }
  return {
    briefing: qc.getQueryData<TosseBriefing>(tosseBriefingKey) ?? null,
    offBoard,
  };
}

/** The off-board list a task is currently sitting in, if any — what a status write is about to
 *  take it OUT of, and therefore half of what the refetch has to cover. */
function findOffBoardStatus(caches: BoardCaches, taskId: string): string | null {
  for (const [status, rows] of Object.entries(caches.offBoard)) {
    if (rows?.some((r) => r.task.id === taskId)) return status;
  }
  return null;
}

/** Write the caches back — the same call restores a snapshot on rollback and installs the
 *  optimistic patch, so the two can never diverge in shape. */
function writeBoardCaches(qc: ReturnType<typeof useQueryClient>, caches: BoardCaches): void {
  if (caches.briefing) qc.setQueryData(tosseBriefingKey, caches.briefing);
  for (const [status, rows] of Object.entries(caches.offBoard)) {
    if (rows) qc.setQueryData(tosseOffBoardKey(status), rows);
  }
}

/**
 * Reassign a task — from the side panel's task card, a board row's avatar or the detail
 * panel's chip.
 *
 * Optimistic, like the status: the avatar changes everywhere the task is drawn the instant a
 * person is picked — every board cache ({@link patchTaskAssignee}) AND the task's own detail
 * query, which the side panel and the detail panel read. A refusal puts every one of them
 * back exactly as it was, and the caller shows the reason. On settle, every view holding the
 * task re-reads it.
 */
export function useSetTosseTaskAssignee() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { taskId: string; assignedTo: string }): Promise<null> =>
      unwrap(commands.tosseSetTaskAssignee(v.taskId, v.assignedTo)),
    onMutate: async ({ taskId, assignedTo }) => {
      // In-flight refetches stopped FIRST, for the same reason as the status write: a response
      // that left before the patch would otherwise land on top of it, and a rollback would
      // then "restore" that stale answer.
      await Promise.all([
        qc.cancelQueries({ queryKey: tosseBriefingKey }),
        qc.cancelQueries({ queryKey: tosseOffBoardKeyPrefix }),
        qc.cancelQueries({ queryKey: tosseTaskKey(taskId) }),
      ]);
      const previous = readBoardCaches(qc);
      const previousDetail = qc.getQueryData<TosseTaskDetail>(tosseTaskKey(taskId));
      writeBoardCaches(qc, patchTaskAssignee(previous, taskId, assignedTo));
      if (previousDetail) {
        qc.setQueryData<TosseTaskDetail>(tosseTaskKey(taskId), {
          ...previousDetail,
          task: { ...previousDetail.task, assignedTo },
        });
      }
      return { previous, previousDetail };
    },
    onError: (_e, { taskId }, ctx) => {
      if (!ctx) return;
      writeBoardCaches(qc, ctx.previous);
      if (ctx.previousDetail) qc.setQueryData(tosseTaskKey(taskId), ctx.previousDetail);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: tosseBriefingKey });
      void qc.invalidateQueries({ queryKey: tosseOffBoardKeyPrefix });
      void qc.invalidateQueries({ queryKey: tosseTaskKeyPrefix });
    },
  });
}

/**
 * Move a task to another status.
 *
 * Optimistic: the row jumps to its new section immediately, because the whole point of
 * doing this here rather than in the browser is that it feels local. If the server refuses
 * (a blocked task, an expired session), the previous state is restored WHOLE and the caller
 * shows the reason — a silent revert on the next refetch would look like a bug.
 *
 * ⚠️ The patch spans EVERY cache the board draws from, not just the briefing
 * ({@link routeTaskStatus}). Two of the six statuses live in separate lists, and patching
 * only the briefing made a move to « En attente » look like a deletion: the row left the
 * briefing (which excludes that status) and did not appear in the section right below it,
 * where the user had just sent it, until a refetch landed. The rollback snapshot is taken
 * across all of them for the same reason.
 */
export function useSetTosseTaskStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { taskId: string; status: string; title?: string }): Promise<null> =>
      unwrap(commands.tosseSetTaskStatus(v.taskId, v.status)),
    onMutate: async ({ taskId, status }) => {
      // Stop any refetch already in flight FIRST — briefing AND off-board lists. Without
      // this, a response that left before our patch can land after it and overwrite the
      // optimistic board with pre-write data — and, if the write then fails, our rollback
      // would "restore" that stale answer as if it were the state the user had.
      await Promise.all([
        qc.cancelQueries({ queryKey: tosseBriefingKey }),
        qc.cancelQueries({ queryKey: tosseOffBoardKeyPrefix }),
      ]);
      const previous = readBoardCaches(qc);
      // Which off-board list the task is LEAVING, read before the patch moves it. Together
      // with the destination this is the whole set of lists a refetch can change.
      const from = findOffBoardStatus(previous, taskId);
      writeBoardCaches(qc, routeTaskStatus(previous, taskId, status));
      return { previous, from };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) writeBoardCaches(qc, ctx.previous);
    },
    onSettled: (_d, _e, { status }, ctx) => {
      void qc.invalidateQueries({ queryKey: tosseBriefingKey });
      // ⚠️ Only the lists this write can actually have changed — the one it left and the one
      // it arrived in. Invalidating the whole prefix refetched BOTH off-board lists on every
      // move, including « À faire » → « En cours », which cannot touch either: three CRM round
      // trips for a checkbox tick, and again after the SSE burst maps the same event to the
      // same keys.
      for (const s of new Set([ctx?.from, status].filter(Boolean) as string[])) {
        if (OFF_BOARD_SECTIONS.includes(s as (typeof OFF_BOARD_SECTIONS)[number])) {
          void qc.invalidateQueries({ queryKey: tosseOffBoardKey(s) });
        }
      }
      // The WHOLE `tosse-task` prefix, not just the task we wrote. Ticking a SUBTASK writes
      // the subtask's id, while the panel on screen is keyed by its PARENT — invalidating
      // only the written id refreshed a query nobody was looking at, so the checkbox never
      // moved and success looked exactly like failure. At most a couple of task queries are
      // ever cached (one open panel), so the wider invalidation costs nothing.
      void qc.invalidateQueries({ queryKey: tosseTaskKeyPrefix });
    },
  });
}

/** Start / pause / finish a project. Same optimistic contract as the task status. */
export function useSetTosseProjectStatus() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { projectId: string; status: string; name?: string }): Promise<null> =>
      unwrap(commands.tosseSetProjectStatus(v.projectId, v.status)),
    onMutate: async ({ projectId, status }) => {
      // Same reason as the task mutation: an in-flight refetch must not land on top of the
      // optimistic board, or the rollback restores that stale answer instead of the truth.
      await qc.cancelQueries({ queryKey: tosseBriefingKey });
      return {
        previous: patchBriefing(qc, (b) => ({
          ...b,
          projects: b.projects.map((p) => (p.id === projectId ? { ...p, status } : p)),
          pausedProjects: b.pausedProjects.map((p) =>
            p.id === projectId ? { ...p, status } : p,
          ),
        })),
      };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.previous) qc.setQueryData(tosseBriefingKey, ctx.previous);
    },
    // Always refetch: a project that changed state moves BETWEEN `projects` and
    // `pausedProjects` (and takes its tasks with it), which is the server's call to make.
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: tosseBriefingKey });
      // …and the off-board lists with it. They carry a `project` on every row, and the board
      // BUILDS a card out of those rows for any project the briefing does not name (see
      // `offBoardProjectCards`). So finishing a project whose queue is parked makes it drop
      // out of the briefing while its parked rows stay in this 5-minute cache — and the card
      // the user just closed is fabricated straight back onto the board. The task mutation
      // already invalidates the same prefix; this one was missed.
      void qc.invalidateQueries({ queryKey: tosseOffBoardKeyPrefix });
    },
  });
}

/**
 * Create a task in a project, with the status of the group it was typed into.
 *
 * NOT optimistic: the created row's id comes from the server, and inventing a temporary one
 * would make the row un-clickable (its detail panel would 404) for as long as the request
 * takes. The input clears on success only, so a refused creation keeps what was typed.
 */
export function useCreateTosseTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      projectId: string;
      title: string;
      status: string;
      kind?: string | null;
      priority?: string | null;
      assignedTo?: string | null;
    }): Promise<TosseTask> =>
      unwrap(
        commands.tosseCreateTask(
          v.projectId,
          v.title,
          v.status,
          v.kind ?? null,
          v.priority ?? null,
          v.assignedTo ?? null,
        ),
      ),
    onSuccess: (created, v) => {
      // Seed the cache with what the server returned so the row appears without waiting for
      // the refetch, then reconcile.
      patchBriefing(qc, (b) => ({
        ...b,
        projects: b.projects.map((p) =>
          p.id === v.projectId ? { ...p, tasks: [...p.tasks, created] } : p,
        ),
      }));
    },
    // Refetch on BOTH outcomes, not just success. A creation can fail on the way BACK — the
    // task exists in the CRM but the response was lost (dropped connection, a Railway
    // restart mid-flight). Refetching only on success left that task invisible here, so the
    // obvious move — retype it and press enter again — filed it a second time. Now the board
    // refreshes either way, and a task that WAS created shows up next to the error instead
    // of inviting a duplicate.
    onSettled: () => void qc.invalidateQueries({ queryKey: tosseBriefingKey }),
  });
}

// ── Flight Deck: taking a task OFF the deck ──────────────────────────────────────────

/**
 * After a write that moved a task, re-stamp the conversations linked to it at once — rather
 * than one refetch later. That copy is what the Flight Deck watches to close a conversation
 * whose task just left « En cours » (see `DeckConversationsHost`), so the user who clicked
 * « Done » sees it happen, not a few seconds afterwards.
 */
function restampLinked(taskId: string, title: string | undefined, status: string): void {
  const conv = useConversationsStore.getState().conversations.find((c) => c.tosseTaskId === taskId);
  if (!conv) return;
  refreshLinkedTaskMeta([{ id: taskId, title: title ?? conv.tosseTaskTitle ?? "", status }]);
}

/** Every cache a move between « En cours » / « À faire » / done / archived can change. */
function invalidateAfterMove(qc: ReturnType<typeof useQueryClient>): void {
  void qc.invalidateQueries({ queryKey: tosseBriefingKey });
  void qc.invalidateQueries({ queryKey: tosseOffBoardKeyPrefix });
  void qc.invalidateQueries({ queryKey: tosseTaskKeyPrefix });
}

/**
 * Postpone a task: back to `status` (« À faire ») with a new start date-time, in ONE write —
 * the CRM moves it back to « En cours » on its own once that moment has passed.
 *
 * Not optimistic: it is a deliberate gesture made from a dialog that shows its own progress,
 * and a board that briefly lies about a date is worse than a spinner.
 */
export function useRescheduleTosseTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { taskId: string; status: string; dueDate: string; title?: string }): Promise<null> =>
      unwrap(commands.tosseRescheduleTask(v.taskId, v.status, v.dueDate)),
    onSuccess: (_d, v) => restampLinked(v.taskId, v.title, v.status),
    onSettled: () => invalidateAfterMove(qc),
  });
}

/**
 * Mark a task as blocked by another one, and move it to `status` (« À faire »): the CRM keeps
 * it there until the blocker is done, then moves it back to « En cours ».
 *
 * Two writes, in the order that fails safe: the relation FIRST — a refused relation (a cycle,
 * an unknown task) leaves the task exactly where it was. If the relation went through but
 * the status did not, the error says so, because « blocked but still in progress » is a
 * state the user must hear about, not discover.
 */
export function useBlockTosseTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { taskId: string; blockerId: string; status: string; title?: string }): Promise<null> => {
      await unwrap(commands.tosseAddTaskBlocker(v.taskId, v.blockerId));
      try {
        await unwrap(commands.tosseSetTaskStatus(v.taskId, v.status));
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        throw new Error(`The blocker was recorded, but the task could not be moved to « ${v.status} »: ${why}`);
      }
      return null;
    },
    onSuccess: (_d, v) => restampLinked(v.taskId, v.title, v.status),
    onSettled: () => invalidateAfterMove(qc),
  });
}

/**
 * Move a task to a status from the Flight Deck (« Fait », « Archivé », « En cours »), and
 * re-stamp its conversations right away. Same write as the board's status menu, without its
 * optimistic patch: the deck shows the gesture's own progress instead.
 */
export function useMoveDeckTask() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { taskId: string; status: string; title?: string }): Promise<null> =>
      // « Archivé » is the CRM's DELETE (it archives the subtasks too and frees what the task
      // was blocking); any other status is a plain write.
      v.status === "Archivé"
        ? unwrap(commands.tosseArchiveTask(v.taskId))
        : unwrap(commands.tosseSetTaskStatus(v.taskId, v.status)),
    onSuccess: (_d, v) => restampLinked(v.taskId, v.title, v.status),
    onSettled: () => invalidateAfterMove(qc),
  });
}
