import { expect, it } from "@effect/vitest";
import { splitSharedServerPatch } from "./sharedSettings.ts";

it("shares routing and quota recovery settings across environments", () => {
  const patch = {
    autoModelRouting: true,
    autoFailoverLimitedThreads: true,
    autoResumeLimitedThreads: false,
  };
  expect(splitSharedServerPatch(patch)).toEqual({ sharedPatch: patch, localPatch: {} });
});
