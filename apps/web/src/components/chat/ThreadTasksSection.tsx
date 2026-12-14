import { scopeThreadRef } from "@ankielcode/client-runtime/environment";
import {
  deriveRunningCommands,
  runningCommandDeadline,
  type RunningCommand,
} from "@ankielcode/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@ankielcode/contracts";
import { T, useGT } from "gt-react";
import { SquareIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { tickTextContent } from "../../lib/tickTextContent";
import type { deriveActiveTodoList } from "../../session-logic";
import { useQuietThreadProjection } from "../../state/entities";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_ICON_CLASS } from "./threadDetailsPanelStyles";
import { formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";
import { TodoStepList } from "./TodoStepList";

export function ThreadTasksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly activeTodoList: ReturnType<typeof deriveActiveTodoList>;
  readonly canStop: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
}) {
  const gt = useGT();
  const { environmentId, threadId, activeTodoList } = props;
  const projection = useQuietThreadProjection(scopeThreadRef(environmentId, threadId))?.projection;
  const commands = deriveRunningCommands(projection ?? null);
  const showCommands = useDeadlinePassed(runningCommandDeadline(environmentId, commands[0]));
  const [requestingStop, setRequestingStop] = useState(false);
  const stopping = requestingStop || props.stopping;
  const stop = async () => {
    if (stopping || !props.canStop) return;
    setRequestingStop(true);
    await props.onStop();
    setRequestingStop(false);
  };

  if (!activeTodoList && !showCommands) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-tasks-heading"
      title={
        activeTodoList
          ? gt("Tasks {done}/{total}", {
              done: activeTodoList.steps.filter((step) => step.status === "completed").length,
              total: activeTodoList.steps.length,
            })
          : gt("Running commands")
      }
      separated={false}
      actions={
        showCommands && props.canStop ? (
          <ThreadDetailsControl part="meta" disabled={stopping} onClick={() => void stop()}>
            {stopping ? (
              <>
                <Spinner size="xs" />
                <T>Stopping...</T>
              </>
            ) : (
              <>
                <SquareIcon aria-hidden className="size-2.5 fill-current" />
                <T>Stop thread</T>
              </>
            )}
          </ThreadDetailsControl>
        ) : null
      }
    >
      <div>
        {activeTodoList ? <TodoStepList steps={activeTodoList.steps} live framed={false} /> : null}
        {showCommands ? (
          <ul className="m-0 list-none p-0" aria-label={gt("Running commands")}>
            {commands.map((command) => (
              <RunningCommandRow key={command.id} environmentId={environmentId} command={command} />
            ))}
          </ul>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

function RunningCommandRow({
  environmentId,
  command,
}: {
  readonly environmentId: EnvironmentId;
  readonly command: RunningCommand;
}) {
  const visible = useDeadlinePassed(runningCommandDeadline(environmentId, command));
  if (!visible) return null;
  const start = new Date(command.startedAtMs).toISOString();
  return (
    <li className="flex min-h-8 min-w-0 items-center gap-2.5 px-2.5 text-xs">
      <TerminalIcon aria-hidden className={THREAD_DETAILS_PANEL_ICON_CLASS} />
      <Tooltip>
        <TooltipTrigger render={<code className="min-w-0 flex-1 truncate" />} tabIndex={0}>
          {command.command}
        </TooltipTrigger>
        <TooltipPopup side="left" variant="code" className="max-w-96 break-all whitespace-pre-wrap">
          {command.command}
        </TooltipPopup>
      </Tooltip>
      <span
        className="shrink-0 text-muted-foreground tabular-nums"
        ref={tickTextContent(() => formatWorkingTimerNow(start, environmentId), true)}
      />
    </li>
  );
}
