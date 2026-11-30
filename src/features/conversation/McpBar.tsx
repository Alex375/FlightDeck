// Pinned list of the conversation's RUNNING background MCP tool calls — an MCP call that
// outlived the CLI's backgrounding threshold (2 min by default), or a job the server runs as
// an MCP task (`task_type:"mcp_task"`, verified live on 2.1.332). The MCP counterpart of
// <BashBar> / <MonitorBar>, in the same `.cv-bgagents` stack above the composer: one slim line
// per call — `<server>/<tool>`, the server's own progress line when it sends one, an "mcp" tag
// and a Stop button. A call drops out the moment it ends.
//
// Rows are not clickable: unlike a Bash command, an MCP call's result goes to the agent only
// (the CLI's `output_file` for it is never written), so there is no output to open.
//
// Only appears when the session was spawned with "Move long tasks to the background"
// (Settings → Claude Code → Behavior): without it the CLI keeps the call in the turn.

import type { BackgroundTask } from "../../ipc/client";
import { useBackgroundMcpTasks } from "../../store/backgroundTasksStore";
import { useStopTask } from "../../ipc/useCommands";
import { Ico } from "../../ui/kit";
import { StaticOrb } from "../../ui/orbs/ActivityOrb";
import { Tooltip } from "../../ui/Tooltip";
import { useIsCodex } from "./ConvMark";

export function McpBar({ session }: { session: string }) {
  // Claude-only: Codex has no background MCP calls, so the bar never shows an empty shell.
  const isCodex = useIsCodex(session);
  const rows = useBackgroundMcpTasks(session);
  const stopTask = useStopTask(session);

  if (isCodex || rows.length === 0) return null;

  return (
    <div className="cv-bgagents" aria-label="MCP calls running in the background">
      {rows.map((t) => (
        <div key={t.task_id} className="cv-bashrow">
          <Tooltip content={mcpRowExplain(t)} label={mcpRowExplain(t)} className="cv-bashrow-main cv-mcprow-main">
            <StaticOrb state="connecting" />
            <Ico name="plug" className="sm cv-monrow-ico" />
            <span className="cv-bashrow-cmd">{t.label ?? "MCP call"}</span>
            {t.progress ? <span className="cv-mcprow-progress">{t.progress}</span> : null}
            <span className="cv-monrow-tag">mcp</span>
          </Tooltip>
          <button
            type="button"
            className="cv-bgstop"
            title="Stop the MCP call"
            aria-label="Stop the MCP call"
            onClick={() => stopTask.mutate(t.task_id)}
          >
            <Ico name="stopc" className="sm" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** The row's hover text: what is running and where its result goes. */
export function mcpRowExplain(t: Pick<BackgroundTask, "label" | "progress">): string {
  const name = t.label ?? "This MCP call";
  const progress = t.progress ? ` (${t.progress})` : "";
  return `${name} is running in the background${progress}. The agent gets its result when it ends; Stop asks the server to cancel it.`;
}
