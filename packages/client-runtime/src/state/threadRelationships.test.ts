import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ThreadId,
  type OrchestrationV2Subagent,
} from "@ankielcode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { presentThreadShell } from "./models.ts";
import { v2Now, v2Projection, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  deriveThreadRelationshipGraph,
  immediateThreadRelationships,
  orderWebThreadLineageRows,
} from "./threadRelationships.ts";
import { buildThreadNavigationTree } from "./threadShell.ts";
import { deriveThreadTurnSubagents, orderSubagentsByActivity } from "./threadSubagents.ts";

const parent = v2ThreadShell;
const olderTime = DateTime.add(v2Now, { minutes: 1 });
const newerTime = DateTime.add(v2Now, { minutes: 2 });
const resumedTime = DateTime.add(v2Now, { minutes: 3 });

function child(id: string, createdAt: DateTime.Utc) {
  return {
    ...parent,
    id: ThreadId.make(id),
    lineage: {
      rootThreadId: parent.id,
      parentThreadId: parent.id,
      relationshipToParent: "subagent" as const,
    },
    createdAt,
    updatedAt: createdAt,
  };
}

function task(childThreadId: ThreadId, updatedAt: DateTime.Utc): OrchestrationV2Subagent {
  const id = NodeId.make(childThreadId);
  return {
    id,
    threadId: parent.id,
    runId: null,
    parentNodeId: id,
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: parent.providerInstanceId,
    providerThreadId: null,
    childThreadId,
    nativeTaskRef: null,
    prompt: "",
    title: childThreadId,
    model: null,
    status: "completed",
    result: null,
    startedAt: olderTime,
    completedAt: updatedAt,
    updatedAt,
  };
}

it("orders nested subagent threads by their latest activity after a follow-up", () => {
  const older = child("older", olderTime);
  const newer = child("newer", newerTime);
  const environmentId = EnvironmentId.make("local");
  const rootKey = `${environmentId}:${parent.id}`;
  const nestedIds = (threads: ReadonlyArray<typeof parent>) =>
    buildThreadNavigationTree(threads.map((thread) => presentThreadShell(environmentId, thread)))
      .rowsByRoot.get(rootKey)
      ?.map(({ thread }) => thread.id);

  expect(nestedIds([parent, older, newer])).toEqual([newer.id, older.id]);
  expect(nestedIds([parent, { ...older, updatedAt: resumedTime }, newer])).toEqual([
    older.id,
    newer.id,
  ]);
});

it("orders lineage agents with and without a shell by their latest activity", () => {
  const older = child("older", olderTime);
  const newer = child("newer", newerTime);
  const omitted = ThreadId.make("omitted");
  const graph = deriveThreadRelationshipGraph({
    threads: [parent, { ...older, updatedAt: resumedTime }, newer],
    projection: {
      ...v2Projection,
      subagents: [
        task(older.id, olderTime),
        task(newer.id, newerTime),
        task(omitted, DateTime.add(resumedTime, { minutes: 1 })),
      ],
    },
  });

  const rows = orderWebThreadLineageRows({
    graph,
    rows: immediateThreadRelationships(graph, parent.id),
    currentThreadId: parent.id,
    mergeTargetThreadId: null,
  });
  expect(rows.map(({ threadId }) => threadId)).toEqual([omitted, older.id, newer.id]);
});

it("uses the child's follow-up activity when ordering the mobile Agents sheet", () => {
  const older = task(ThreadId.make("older"), olderTime);
  const newer = task(ThreadId.make("newer"), newerTime);
  const turn = deriveThreadTurnSubagents({ runs: [], subagents: [older, newer] });
  expect(turn).not.toBeNull();

  const orderedIds = (olderUpdatedAt?: DateTime.Utc) =>
    orderSubagentsByActivity(turn!.subagents, (id) =>
      id === older.childThreadId ? olderUpdatedAt : undefined,
    ).map(({ id }) => id);

  expect(orderedIds()).toEqual([newer.id, older.id]);
  expect(orderedIds(resumedTime)).toEqual([older.id, newer.id]);
});
