import { expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "./providerInstance.ts";
import { formatSwarmCommand, parseSwarmCommand, swarmReasoning, SWARM_MODEL } from "./swarm.ts";

it("recognizes standalone swarm requests and leaves literal text alone", () => {
  expect(parseSwarmCommand("/swarm research this")).toMatchObject({
    size: 10,
    model: SWARM_MODEL,
    prompt: "research this",
  });
  for (const text of [
    "/swarm:0 test",
    "/swarm:51 test",
    "/swarm:4 test",
    "swarms and swarming",
    "src/swarm.ts",
    "the swarm.ts file",
    "[my swarm notes](notes.md)",
    'read @"my swarm notes.txt"',
    "my-swarm swarm_id",
    "use `a swarm here`",
    "example\n```\nswarm it\n```",
    "a \\swarm example",
    "/swarm:5:abc:%xx test",
    "/swarming",
  ])
    expect(parseSwarmCommand(text)).toBeNull();
});
it("keeps the position of a single chip and preserves the task on both sides", () => {
  expect(parseSwarmCommand("swarm it")).toMatchObject({ size: 10, start: 0, end: 5, prompt: "it" });
  expect(parseSwarmCommand("💡 please Swarm this, then swarm again")).toMatchObject({
    start: 10,
    end: 15,
    source: "Swarm",
    prompt: "💡 please swarm this, then swarm again",
  });
  expect(parseSwarmCommand("look here\nthen /swarm:25 it")).toMatchObject({
    size: 25,
    prompt: "look here\nthen swarm it",
  });
  expect(parseSwarmCommand("research this swarm!")).toMatchObject({ prompt: "research this!" });
  expect(parseSwarmCommand("read `swarm` then swarm")).toMatchObject({ start: 18 });
});
it("round trips the worker selection independently of message text", () => {
  const instanceId = ProviderInstanceId.make("opencode-work");
  const model = "cloud/acme:fast";
  const source = formatSwarmCommand(50, instanceId, model, "medium");
  expect(parseSwarmCommand(source + " test\nnext")).toEqual({
    source,
    start: 0,
    end: source.length,
    size: 50,
    instanceId,
    model,
    effort: "medium",
    prompt: "test\nnext",
  });
});
it("prefers high while honoring explicit levels and model-specific defaults", () => {
  const descriptor = {
    id: "variant",
    type: "select" as const,
    label: "Reasoning",
    options: ["low", "high", "max"].map((id) => ({ id, label: id, isDefault: id === "low" })),
  };
  expect(swarmReasoning([descriptor])?.choice.id).toBe("high");
  expect(swarmReasoning([descriptor], "max")?.choice.id).toBe("max");
  expect(swarmReasoning([{ ...descriptor, promptInjectedValues: ["high"] }])?.choice.id).toBe(
    "low",
  );
  expect(swarmReasoning([])).toBeNull();
});
