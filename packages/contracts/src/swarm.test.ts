import { expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "./providerInstance.ts";
import { formatSwarmCommand, parseSwarmCommand, swarmReasoning, SWARM_MODEL } from "./swarm.ts";

it("reserves only a leading swarm command with a bounded size", () => {
  expect(parseSwarmCommand("/swarm research this")).toMatchObject({
    size: 10,
    model: SWARM_MODEL,
    prompt: "research this",
  });
  for (const text of [
    "/swarm:0 test",
    "/swarm:51 test",
    "/swarm:4 test",
    "quote /swarm test",
    "/swarm:5:abc:%xx test",
    "/swarming",
  ])
    expect(parseSwarmCommand(text)).toBeNull();
});
it("round trips the worker selection independently of message text", () => {
  const instanceId = ProviderInstanceId.make("opencode-work");
  const model = "cloud/acme:fast";
  const source = formatSwarmCommand(50, instanceId, model, "medium");
  expect(parseSwarmCommand(source + " test\nnext")).toEqual({
    source,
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
