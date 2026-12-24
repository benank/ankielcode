import { assert, it } from "@effect/vitest";

import { applyModelCatalog } from "./ModelCatalog.ts";
import { buildServerProvider } from "./snapshotProbe.ts";

it("keeps a new harness default and its aliases when the manifest still names its predecessor", () => {
  const previous = { slug: "previous", name: "Previous", isCustom: false, capabilities: null };
  const latest = {
    ...previous,
    slug: "latest",
    name: "Latest",
    aliases: ["auto"],
    isDefault: true,
  };
  const provider = buildServerProvider({
    presentation: { displayName: "Example" },
    enabled: true,
    checkedAt: "2026-01-01T00:00:00Z",
    models: [previous, latest],
    probe: {
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
    },
  });
  const result = applyModelCatalog(provider, {
    defaultChatModel: previous.slug,
    models: [{ ...previous, status: "current", adapter: undefined, profileAdapter: undefined }],
  });
  assert.deepEqual(result.models, [previous, latest]);
});
