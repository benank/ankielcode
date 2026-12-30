import { PixelStatus } from "../PixelStatus";
import {
  swarmWorkerStatus,
  type EnvironmentThreadShell,
} from "@ankielcode/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@ankielcode/client-runtime/environment";
import type { ScopedThreadRef } from "@ankielcode/contracts";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  CircleDotIcon,
  CirclePauseIcon,
  CircleStopIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPopup,
  DialogPanel,
} from "../ui/dialog";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { resolveSidebarThreadStatus } from "../Sidebar.logic";

export function SwarmRow({
  members,
  rowKey,
  parentKey,
  activeKey,
  onSelect,
}: {
  members: readonly (Parameters<typeof resolveSidebarThreadStatus>[0] &
    Pick<
      EnvironmentThreadShell,
      | "id"
      | "environmentId"
      | "title"
      | "lineage"
      | "latestRun"
      | "modelSelection"
      | "swarmActivity"
    >)[];
  rowKey: string;
  parentKey: string;
  activeKey: string | null;
  onSelect: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const size = members[0]?.lineage.swarm?.size ?? members.length;
  const label = gt("Swarm {count}", { count: size });
  const workers = members.map((thread) => {
    const status = swarmWorkerStatus(resolveSidebarThreadStatus(thread), thread.latestRun);
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const info =
      status === "failed" || status === "limited"
        ? {
            Icon: CircleAlertIcon,
            color: "text-destructive",
            text: status === "limited" ? gt("Usage limit") : gt("Failed"),
          }
        : status === "input" || status === "approval" || status === "waiting"
          ? {
              Icon: CirclePauseIcon,
              color: "text-warning",
              text:
                status === "approval"
                  ? gt("Pending Approval")
                  : status === "input"
                    ? gt("Awaiting Input")
                    : gt("Waiting"),
            }
          : status !== "done" && status !== "stopped"
            ? { Icon: CircleDotIcon, color: "text-info", text: gt("Working") }
            : status === "stopped"
              ? { Icon: CircleStopIcon, color: "text-muted-foreground", text: gt("Stopped") }
              : { Icon: CheckIcon, color: "text-success", text: gt("Done") };
    return { thread, ref, status, active: scopedThreadKey(ref) === activeKey, ...info };
  });
  const done = workers.filter((worker) => worker.status === "done").length;
  const finished = workers.every(({ status }) =>
    ["done", "stopped", "failed", "limited"].includes(status),
  );
  const attention = workers.some((worker) =>
    ["limited", "failed", "approval", "input"].includes(worker.status),
  );
  return (
    <li className="ps-6">
      <Dialog open={open} onOpenChange={setOpen}>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          data-swarm-row={rowKey}
          data-sidebar-row={rowKey}
          data-sidebar-parent={parentKey}
          className={cn(
            "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-sm text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            workers.some((w) => w.active) && "bg-sidebar-row-active",
          )}
        >
          {!finished && <PixelStatus kind="swarmLoop" />}
          <span>{label}</span>
          {attention && <CircleAlertIcon className="size-3.5 text-warning" />}
          <span className="ms-auto text-xs text-sidebar-muted-foreground tabular-nums">
            {done}/{size}
          </span>
        </button>
        <DialogPopup className={size > 20 ? "max-w-6xl" : "max-w-3xl"}>
          <DialogHeader>
            <DialogTitle>
              <span className="inline-flex items-center gap-2">
                <PixelStatus kind="swarm" />
                {label}
              </span>
            </DialogTitle>
            <DialogDescription>
              {gt("{done} of {count} completed", { done, count: size })} ·{" "}
              {members[0]?.modelSelection.model}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div
              className={cn(
                "grid gap-1.5 sm:grid-cols-2",
                size > 20 && "md:grid-cols-3 lg:grid-cols-5",
              )}
            >
              {workers.map(({ thread, ref, active, Icon, color, text }) => (
                <Tooltip key={thread.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => {
                          setOpen(false);
                          onSelect(ref);
                        }}
                        className={cn(
                          size > 20 ? "px-2 py-1" : "px-3 py-2",
                          "min-w-0 cursor-pointer rounded-lg border text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          active && "bg-accent",
                        )}
                      />
                    }
                  >
                    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Icon className={cn("size-3.5", color)} />
                      {text}
                      <span className="ms-auto tabular-nums">
                        {String((thread.lineage.swarm?.index ?? 0) + 1).padStart(2, "0")}
                      </span>
                    </span>
                    <span className="block truncate text-sm font-medium">{thread.title}</span>
                    {thread.swarmActivity?.slice(0, size > 20 ? 1 : 2).map((entry, index) => (
                      <span
                        key={entry}
                        className={cn(
                          "block truncate text-xs",
                          index ? "text-muted-foreground/75" : "text-muted-foreground",
                        )}
                      >
                        {entry}
                      </span>
                    ))}
                  </TooltipTrigger>
                  <TooltipPopup>
                    <div className="max-w-xs space-y-1 break-words">
                      <strong>{thread.title}</strong>
                      {thread.swarmActivity?.map((entry) => (
                        <p key={entry}>{entry}</p>
                      ))}
                    </div>
                  </TooltipPopup>
                </Tooltip>
              ))}
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </li>
  );
}
