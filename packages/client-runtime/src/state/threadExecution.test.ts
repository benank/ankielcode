import {
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@ankielcode/contracts";
import { describe, expect, it } from "@effect/vitest";

import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { presentThreadShell } from "./models.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EnvironmentId } from "@ankielcode/contracts";
import { deriveRunningCommands, deriveThreadActivityRun } from "./threadExecution.ts";

const instanceId = ProviderInstanceId.make("pi_local_models");
const slug = "ankiel-pi_local_models/Qwen/Qwen3-Coder";

it("lists commands still executing across turns without duplicating registered background work", () => {
  const runId = RunId.make("rolled-back");
  const command = {
    id: TurnItemId.make("command"),
    threadId: v2ThreadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: v2Now,
    completedAt: null,
    updatedAt: v2Now,
    type: "command_execution",
    input: '/bin/sh -lc "pnpm install"',
  } satisfies OrchestrationV2TurnItem;
  const earlierRunId = RunId.make("earlier-run");
  const projection = {
    runs: [
      { ...loadingProjection().runs[0]!, id: runId, status: "rolled_back" as const },
      { ...loadingProjection().runs[0]!, id: earlierRunId, status: "completed" as const },
    ],
    turnItems: [
      { ...command, runId: earlierRunId },
      { ...command, id: TurnItemId.make("awaiting-approval"), status: "pending" as const },
      { ...command, id: TurnItemId.make("rolled-back-command"), runId },
      { ...command, id: TurnItemId.make("finished-command"), status: "completed" as const },
      { ...command, id: TurnItemId.make("background-command") },
    ],
  };
  expect(
    deriveRunningCommands(projection, [
      { kind: "command", taskId: "shell", itemId: TurnItemId.make("background-command") },
    ]).map(({ id, command }) => ({ id, command })),
  ).toEqual([{ id: command.id, command: "pnpm install" }]);
});

function loadingProjection(startupPhase: string | null = "model-load") {
  const session = {
    id: ProviderSessionId.make("session-1"),
    driver: ProviderDriverKind.make("pi"),
    providerInstanceId: instanceId,
    status: "running",
    ...(startupPhase === null ? {} : { startupPhase }),
  } as unknown as OrchestrationV2ProviderSession;
  return {
    ...v2Projection,
    runs: [
      {
        id: RunId.make("run-1"),
        threadId: v2ThreadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: slug },
        providerThreadId: null,
        userMessageId: MessageId.make("message-1"),
        rootNodeId: null,
        activeAttemptId: null,
        status: "starting" as const,
        requestedAt: v2Now,
        startedAt: v2Now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    providerSessions: [session],
  };
}

describe("deriveThreadActivityRun", () => {
  it.each(["auto", "failover"] as const)("retains %s routing on the activity run", (routedBy) => {
    const projection = loadingProjection();
    expect(
      deriveThreadActivityRun({
        ...projection,
        runs: [{ ...projection.runs[0]!, routedBy }],
      })?.routedBy,
    ).toBe(routedBy);
    expect(
      presentThreadShell(EnvironmentId.make("test"), {
        ...v2ThreadShell,
        routingMode: "auto",
      }).routingMode,
    ).toBe("auto");
  });

  it.each([
    {
      case: "the catalog name",
      models: [{ slug, name: "Qwen3 Coder", isCustom: false, capabilities: null }],
      label: "Loading Qwen3 Coder",
    },
    { case: "the model id without a catalog", models: [], label: "Loading Qwen/Qwen3-Coder" },
  ])("names the model a model server is loading by $case", ({ models, label }) => {
    const providers = [
      { instanceId, driver: ProviderDriverKind.make("pi"), models },
    ] satisfies ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>;
    expect(deriveThreadActivityRun(loadingProjection(), providers)?.providerStartingLabel).toBe(
      label,
    );
  });

  const attemptId = RunAttemptId.make("attempt-1");
  const providerTurnId = ProviderTurnId.make("provider-turn-1");

  // A turn Pi has opened, with Pi's untrusted-folder notice ahead of any model output.
  function openedTurnProjection(
    startupPhase: string | null,
    itemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]>,
  ) {
    const projection = loadingProjection(startupPhase);
    return {
      ...projection,
      runs: projection.runs.map((run) => ({
        ...run,
        status: "running" as const,
        activeAttemptId: attemptId,
      })),
      providerTurns: [
        {
          id: providerTurnId,
          runAttemptId: attemptId,
          ordinal: 1,
          status: "running",
        } as unknown as OrchestrationV2ProviderTurn,
      ],
      turnItems: itemTypes.map(
        (type, index) =>
          ({
            id: TurnItemId.make(`item-${index}`),
            runId: RunId.make("run-1"),
            providerTurnId,
            type,
          }) as unknown as OrchestrationV2TurnItem,
      ),
    };
  }
  const providers = [
    {
      instanceId,
      driver: ProviderDriverKind.make("pi"),
      models: [{ slug, name: "Qwen3 Coder", isCustom: false, capabilities: null }],
    },
  ] satisfies ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver" | "models">>;

  it("keeps naming the loading model after a notice arrives ahead of its output", () => {
    expect(
      deriveThreadActivityRun(openedTurnProjection("model-load", ["system_notice"]), providers)
        ?.providerStartingLabel,
    ).toBe("Loading Qwen3 Coder");
  });

  it("flags only a model load for the loading light", () => {
    expect(
      deriveThreadActivityRun(openedTurnProjection("model-load", []), providers)?.modelLoading,
    ).toBe(true);
    expect(
      deriveThreadActivityRun(openedTurnProjection("mcp", []), providers)?.modelLoading,
    ).toBeUndefined();
  });

  it("drops the loading label once the model answers and Pi clears the phase", () => {
    const run = deriveThreadActivityRun(
      openedTurnProjection(null, ["system_notice", "assistant_message"]),
      providers,
    );
    expect(run?.providerStartingLabel).toBeUndefined();
    expect(run?.modelLoading).toBeUndefined();
  });

  it("still hides other startup phases once the run has any provider item", () => {
    expect(
      deriveThreadActivityRun(openedTurnProjection("mcp", ["system_notice"]), providers)
        ?.providerStartingLabel,
    ).toBeUndefined();
  });
});
