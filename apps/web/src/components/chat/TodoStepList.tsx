import type { OrchestrationV2PlanStep } from "@ankielcode/contracts";
import { useState } from "react";

import { observeVisibleAnimation } from "../../lib/visibleAnimation";
import { cn } from "../../lib/utils";

type StepStatus = OrchestrationV2PlanStep["status"];

export function TodoStepList({
  steps,
  explanation,
  live,
  framed = true,
}: {
  readonly steps: ReadonlyArray<OrchestrationV2PlanStep>;
  readonly explanation?: string | undefined;
  /** Its run is still working, so a running step spins rather than holding still. */
  readonly live: boolean;
  /** False inside a surface that already draws its own card. */
  readonly framed?: boolean;
}) {
  return (
    <div
      className={cn(
        "max-h-96 overflow-auto select-text",
        framed ? "rounded-xl border border-border/60 bg-card/40 px-3.5 py-3" : "px-2.5 py-1",
      )}
    >
      {explanation ? (
        <p className="mb-2.5 text-xs leading-relaxed text-muted-foreground">{explanation}</p>
      ) : null}
      <ol className="flex flex-col gap-2.5 text-sm leading-5">
        {steps.map((step) => (
          <TodoStepRow key={step.id} step={step} live={live} />
        ))}
      </ol>
    </div>
  );
}

function TodoStepRow({
  step,
  live,
}: {
  readonly step: OrchestrationV2PlanStep;
  readonly live: boolean;
}) {
  // Only a change seen while open animates, so expanding an old list stays still.
  const [initialStatus] = useState(step.status);
  const changed = step.status !== initialStatus;
  return (
    <li className="flex min-w-0 items-start gap-2.5">
      <span className="grid h-5 shrink-0 place-items-center">
        <StepIcon key={step.status} status={step.status} live={live} animate={changed} />
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 break-words",
          step.status === "running" ? "font-medium text-foreground" : "text-muted-foreground",
          step.status === "completed" && "text-muted-foreground/75",
        )}
      >
        {step.text}
      </span>
    </li>
  );
}

function StepIcon({
  status,
  live,
  animate,
}: {
  readonly status: StepStatus;
  readonly live: boolean;
  readonly animate: boolean;
}) {
  if (status === "running" && live) {
    return (
      <svg
        aria-hidden
        viewBox="0 0 16 16"
        ref={observeVisibleAnimation}
        className="size-4 motion-safe:visible-animate-spin"
      >
        <circle
          cx="8"
          cy="8"
          r="6.25"
          fill="none"
          strokeWidth="1.5"
          className="stroke-foreground/15"
        />
        <circle
          cx="8"
          cy="8"
          r="6.25"
          fill="none"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray="11 40"
          className="stroke-foreground"
        />
      </svg>
    );
  }
  return (
    <span aria-hidden className="relative grid size-4 place-items-center">
      {animate && status === "completed" ? (
        <span className="absolute inset-0 rounded-full border border-muted-foreground opacity-0 motion-safe:animate-step-ping" />
      ) : null}
      <svg
        viewBox="0 0 16 16"
        className={cn("size-4 overflow-visible", animate && "motion-safe:animate-step-in")}
      >
        {status === "pending" ? (
          <circle
            cx="8"
            cy="8"
            r="6.25"
            fill="none"
            strokeWidth="1.5"
            strokeDasharray="2.2 2.7"
            className="stroke-muted-foreground/55"
          />
        ) : status === "running" ? (
          <>
            <circle
              cx="8"
              cy="8"
              r="6.25"
              fill="none"
              strokeWidth="1.5"
              className="stroke-foreground/60"
            />
            <circle cx="8" cy="8" r="2.5" className="fill-foreground/60" />
          </>
        ) : (
          <>
            <circle cx="8" cy="8" r="7" className="fill-muted-foreground/20" />
            <path
              d="M5.1 8.2l2 2 3.9-4"
              fill="none"
              strokeWidth="1.6"
              strokeDasharray="12"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={cn("stroke-muted-foreground", animate && "motion-safe:animate-check-draw")}
            />
          </>
        )}
      </svg>
    </span>
  );
}
