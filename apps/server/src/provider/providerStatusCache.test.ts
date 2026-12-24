import { assert, it } from "@effect/vitest";

import { appendRetainedModels } from "./providerStatusCache.ts";

it("retains pinned ids without letting stale aliases and defaults shadow new releases", () => {
  const live = {
    slug: "new",
    name: "New",
    aliases: ["family"],
    isDefault: true,
    isCustom: false,
    capabilities: null,
  };
  const older = { ...live, slug: "previous", name: "Previous", aliases: ["family", "v1"] };
  const merged = appendRetainedModels([live], [older, { ...live, slug: "family" }]);
  assert.deepEqual(
    merged.map((model) => [model.slug, model.aliases, model.isDefault]),
    [
      ["new", ["family"], true],
      ["previous", ["v1"], undefined],
    ],
  );
});
