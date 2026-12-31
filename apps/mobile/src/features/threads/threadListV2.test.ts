import { EnvironmentId, RunId, ThreadId } from "@ankielcode/contracts";
import { expect, it } from "vite-plus/test";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { makeThreadShellFixture } from "../../test-fixtures";
import { buildThreadListV2ListItems, isThreadListV2RowSelected } from "./threadListV2";

it("highlights the swarm for any open member in the same environment", () => {
  const thread = makeThreadShellFixture();
  const worker = makeThreadShellFixture({ id: ThreadId.make("worker") });
  const row = { thread, branch: { parentKey: "root", depth: 1, swarm: [thread, worker] } };
  const selected = scopedThreadKey(worker.environmentId, worker.id);

  expect(isThreadListV2RowSelected(row, selected)).toBe(true);
  expect(
    isThreadListV2RowSelected(row, scopedThreadKey(EnvironmentId.make("other"), worker.id)),
  ).toBe(false);
  expect(isThreadListV2RowSelected(row, null)).toBe(false);
  expect(isThreadListV2RowSelected({ thread }, selected)).toBe(false);
  expect(isThreadListV2RowSelected({ thread: worker }, selected)).toBe(true);
});

it("keeps the same overview mounted when another worker becomes most recently active", () => {
  const makeMember = (index: number) => {
    const thread = makeThreadShellFixture({ id: ThreadId.make(`worker-${index}`) });
    return {
      ...thread,
      lineage: { ...thread.lineage, swarm: { index, size: 2, runId: RunId.make("run") } },
    };
  };
  const first = makeMember(0);
  const second = makeMember(1);
  const branch = { parentKey: "root", depth: 1, swarm: [first, second] };
  const rowKey = (thread: typeof first) =>
    buildThreadListV2ListItems({
      items: [
        {
          thread,
          branch,
          variant: "slim",
          snoozed: false,
          pinned: false,
          wokeAt: null,
          isLast: true,
        },
      ],
      pendingTasks: [],
    })[0]!.key;

  expect(rowKey(first)).toBe(rowKey(second));
});
