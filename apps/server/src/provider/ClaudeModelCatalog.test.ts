import { ProviderInstanceId } from "@ankielcode/contracts";
import { assert, describe, it } from "@effect/vitest";

import { compileClaudeModelSelection } from "../claudeModelOptions.ts";
import {
  type ClaudeModelCatalog,
  resolveClaudeModelSlug,
  withClaudeCodeModelRoutes,
} from "./ClaudeModelCatalog.ts";

const base: ClaudeModelCatalog = {
  models: [
    {
      model: {
        slug: "claude-opus-8-1",
        name: "Claude Opus 8.1",
        isCustom: false,
        aliases: ["opus", "opus-8.1"],
        isDefault: true,
        capabilities: null,
      },
      runtime: {},
      compatibility: {},
    },
  ],
};

const row = (value: string, resolvedModel: string) => ({
  value,
  resolvedModel,
  displayName: value,
  description: "",
});

describe("Claude Code model discovery", () => {
  it("follows a moving alias without changing pinned selections or duplicating the default", () => {
    const next = "claude-opus-8-2";
    const catalog = withClaudeCodeModelRoutes(base, [
      row("default", next),
      {
        ...row("opus", next),
        supportsEffort: true,
        supportedEffortLevels: ["high", "max"],
        supportsFastMode: true,
      },
      row(next, next),
    ]);
    assert.strictEqual(resolveClaudeModelSlug(catalog, "opus"), next);
    assert.strictEqual(resolveClaudeModelSlug(base, "opus"), "claude-opus-8-1");
    assert.strictEqual(resolveClaudeModelSlug(catalog, "opus-8.1"), "claude-opus-8-1");
    assert.deepEqual(
      catalog.models.filter(({ model }) => model.isDefault).map(({ model }) => model.slug),
      [next],
    );
    assert.lengthOf(catalog.models, 2);
    assert.strictEqual(
      catalog.models.find(({ model }) => model.slug === next)?.model.name,
      "Claude Opus 8.2",
    );
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const selected = compileClaudeModelSelection(
      {
        instanceId,
        model: "opus",
        options: [
          { id: "effort", value: "max" },
          { id: "fastMode", value: true },
        ],
      },
      catalog,
    );
    assert.strictEqual(selected.apiModelId, next);
    assert.strictEqual(selected.effort, "max");
    assert.strictEqual(selected.settings.fastMode, true);
    assert.isUndefined(compileClaudeModelSelection({ instanceId, model: next }, catalog).effort);
    assert.strictEqual(
      compileClaudeModelSelection({ instanceId, model: "claude-opus-8-1" }, catalog).apiModelId,
      "claude-opus-8-1",
    );
  });

  it("discovers a default-only release and routes cloud ids via the advertised value", () => {
    const catalog = withClaudeCodeModelRoutes(base, [
      row("default", "claude-nova-9"),
      row("opus", "us.anthropic.claude-opus-9-v1"),
    ]);
    assert.strictEqual(
      catalog.models.find(({ model }) => model.isDefault)?.model.slug,
      "claude-nova-9",
    );
    assert.strictEqual(resolveClaudeModelSlug(catalog, "opus"), "claude-opus-9");
    assert.strictEqual(
      compileClaudeModelSelection(
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-9" },
        catalog,
      ).apiModelId,
      "opus",
    );
  });

  it("preserves custom aliases and gateway ids, and never lists the default sentinel", () => {
    const catalog = withClaudeCodeModelRoutes(
      base,
      [
        row("default", ""),
        row("opus", "claude-opus-8-2"),
        row("gateway/model-v2", "gateway/model-v2"),
        row("gateway/model-v2[1m]", "gateway/model-v2"),
      ],
      ["opus"],
    );
    assert.strictEqual(resolveClaudeModelSlug(catalog, "opus"), "opus");
    assert.sameMembers(
      catalog.models.map(({ model }) => model.slug),
      ["claude-opus-8-1", "claude-opus-8-2", "gateway/model-v2"],
    );
  });
});
