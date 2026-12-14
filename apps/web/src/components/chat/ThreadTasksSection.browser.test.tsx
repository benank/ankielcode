import { EnvironmentId, ThreadId, TurnItemId } from "@ankielcode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useQuietThreadProjection } from "../../state/entities";
import { ThreadTasksSection } from "./ThreadTasksSection";

vi.mock("../../state/entities", () => ({ useQuietThreadProjection: vi.fn() }));

it("shows a running command at ten seconds and removes it when the projection settles", async () => {
  const readThread = vi.mocked(useQuietThreadProjection);
  readThread.mockReturnValue(null);
  const stop = vi.fn(async () => {});
  const environmentId = EnvironmentId.make("local");
  const threadId = ThreadId.make("thread");
  const section = () => (
    <ThreadTasksSection
      environmentId={environmentId}
      threadId={threadId}
      activeTodoList={null}
      canStop
      stopping={false}
      onStop={stop}
    />
  );
  await using screen = await render(section());
  const startedAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  using _timers = fakeTimers({ now: DateTime.toEpochMillis(startedAt) });
  const command = {
    id: TurnItemId.make("command"),
    type: "command_execution",
    status: "running",
    input: "pnpm install",
    runId: null,
    startedAt,
  } as const;
  const setCommand = (status: "running" | "completed") =>
    readThread.mockReturnValue({
      environmentId,
      projection: { runs: [], turnItems: [{ ...command, status }] },
    } as unknown as ReturnType<typeof useQuietThreadProjection>);
  setCommand("running");
  await screen.rerender(section());
  await act(() => vi.advanceTimersByTimeAsync(9_999));
  expect(screen.container.textContent).toBe("");

  await act(() => vi.advanceTimersByTimeAsync(1));
  await expect.element(screen.getByText("pnpm install")).toBeVisible();
  await expect.element(screen.getByText("10s")).toBeVisible();
  await screen.getByRole("button", { name: "Stop thread" }).click();
  expect(stop).toHaveBeenCalledOnce();

  setCommand("completed");
  await screen.rerender(section());
  expect(screen.container.textContent).toBe("");
});
