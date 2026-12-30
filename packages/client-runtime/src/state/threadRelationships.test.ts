import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  RunId,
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
import { buildThreadNavigationTree, visibleThreadNavigationTree } from "./threadShell.ts";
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

it("groups all 50 workers by coordinating run, keeping ordinary children separate", () => {
  const env = EnvironmentId.make("local");
  const members = Array.from({ length: 50 }, (_, index) => {
    const thread = child("worker-" + index, index === 24 ? newerTime : olderTime);
    return {
      ...thread,
      lineage: { ...thread.lineage, swarm: { index, size: 50, runId: RunId.make("first") } },
    };
  });
  const another = child("another", olderTime);
  const tree = buildThreadNavigationTree(
    [
      parent,
      child("plain", olderTime),
      ...members,
      {
        ...another,
        lineage: { ...another.lineage, swarm: { index: 0, size: 10, runId: RunId.make("second") } },
      },
    ].map((t) => presentThreadShell(env, t)),
    DateTime.toEpochMillis(resumedTime),
  );
  const visible = visibleThreadNavigationTree(tree, new Set(), null);
  const rows = visible.rowsByRoot.get(env + ":" + parent.id);
  expect(rows).toHaveLength(3);
  expect(rows?.[0]?.branch.swarm?.map((t) => t.id)).toEqual(members.map((t) => t.id));
  expect(visible.overflowRoots.size).toBe(0);
});

it("expires a swarm together 30 minutes after its last completion and restores it on new work", () => {
  const env = EnvironmentId.make("local");
  const workers = [olderTime, newerTime].map((completedAt, index) => {
    const worker = child("worker-" + index, resumedTime);
    return {
      ...worker,
      latestRunId: RunId.make("task-" + index),
      status: "completed" as const,
      latestRunCompletedAt: completedAt,
      lineage: { ...worker.lineage, swarm: { index, size: 2, runId: RunId.make("swarm") } },
    };
  });
  const expiry = DateTime.toEpochMillis(newerTime) + 30 * 60 * 1000;
  const treeAt = (time: number, active = false) =>
    visibleThreadNavigationTree(
      buildThreadNavigationTree(
        [parent, ...workers].map((t) =>
          presentThreadShell(
            env,
            t.id === workers[0]?.id && active ? { ...t, subagentTurnActive: true } : t,
          ),
        ),
        time,
      ),
      new Set(),
      null,
    );
  const before = treeAt(expiry - 1);
  expect(before.nextExpiry).toBe(expiry);
  expect(before.rowsByRoot.get(env + ":" + parent.id)?.[0]?.branch.swarm).toHaveLength(2);
  expect(treeAt(expiry).rowsByRoot.size).toBe(0);
  expect(treeAt(expiry, true).rowsByRoot.size).toBe(1);
});

it("orders nested subagent threads by their latest activity after a follow-up", () => {
  const older = child("older", olderTime);
  const newer = child("newer", newerTime);
  const environmentId = EnvironmentId.make("local");
  const rootKey = `${environmentId}:${parent.id}`;
  const nestedIds = (threads: ReadonlyArray<typeof parent>) =>
    buildThreadNavigationTree(
      threads.map((thread) => presentThreadShell(environmentId, thread)),
      DateTime.toEpochMillis(resumedTime),
    )
      .rowsByRoot.get(rootKey)
      ?.map(({ thread }) => thread.id);

  expect(nestedIds([parent, older, newer])).toEqual([newer.id, older.id]);
  expect(nestedIds([parent, { ...older, updatedAt: resumedTime }, newer])).toEqual([
    older.id,
    newer.id,
  ]);
});

it("orders a working child before older siblings even while its shell timestamp lags", () => {
  const environmentId = EnvironmentId.make("local");
  const rows = buildThreadNavigationTree(
    [
      parent,
      child("other", newerTime),
      {
        ...child("working", olderTime),
        latestRunId: RunId.make("run"),
        status: "running" as const,
        latestRunStartedAt: resumedTime,
      },
    ].map((thread) => presentThreadShell(environmentId, thread)),
    DateTime.toEpochMillis(resumedTime),
  );
  expect(rows.rowsByRoot.get(`${environmentId}:${parent.id}`)?.[0]?.thread.id).toBe("working");
});

it("limits only recent read children and keeps active and unseen work past expiry", () => {
  const environmentId = EnvironmentId.make("local");
  const key = `${environmentId}:${parent.id}`;
  const now = DateTime.add(v2Now, { hours: 1 });
  const recent = Array.from({ length: 6 }, (_, i) =>
    child(String(i + 1), DateTime.add(v2Now, { minutes: i + 1 })),
  );
  const done = {
    ...child("unread", v2Now),
    latestRunId: RunId.make("done"),
    status: "completed" as const,
    latestRunCompletedAt: v2Now,
    lastVisitedAt: DateTime.subtract(v2Now, { seconds: 1 }),
  };
  const shells = [
    parent,
    ...recent,
    child("expired", v2Now),
    done,
    { ...child("native", v2Now), subagentTurnActive: true },
    { ...child("running", v2Now), latestRunId: RunId.make("run"), status: "running" as const },
  ].map((thread) => presentThreadShell(environmentId, thread));
  const view = (expanded: boolean, at = now) => {
    const tree = buildThreadNavigationTree(shells, DateTime.toEpochMillis(at));
    const visible = visibleThreadNavigationTree(tree, new Set(expanded ? [key] : []), null);
    return [
      visible.rowsByRoot.get(key)?.map((row) => row.thread.id),
      visible.overflowRoots.has(key),
    ];
  };
  expect(view(false)).toEqual([["6", "5", "4", "3", "2", "native", "running", "unread"], true]);
  expect(view(true)).toEqual([["6", "5", "4", "3", "2", "1", "native", "running", "unread"], true]);
  expect(view(false, DateTime.add(now, { minutes: 1 }))).toEqual([
    ["6", "5", "4", "3", "2", "native", "running", "unread"],
    false,
  ]);
});

it("keeps a working grandchild reachable when its parent ages out", () => {
  const environmentId = EnvironmentId.make("local");
  const key = `${environmentId}:${parent.id}`;
  const middle = child("middle", v2Now);
  const working = child("working", newerTime);
  const tree = buildThreadNavigationTree(
    [
      parent,
      middle,
      child("other", olderTime),
      {
        ...working,
        lineage: { ...working.lineage, parentThreadId: middle.id },
        subagentTurnActive: true,
      },
    ].map((thread) => presentThreadShell(environmentId, thread)),
    DateTime.toEpochMillis(DateTime.add(v2Now, { hours: 1 })),
  );
  const visible = visibleThreadNavigationTree(tree, new Set(), null);
  expect(visible.rowsByRoot.get(key)?.map((row) => [row.thread.id, row.branch])).toEqual([
    ["working", { parentKey: key, depth: 1 }],
    ["other", { parentKey: key, depth: 1 }],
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
