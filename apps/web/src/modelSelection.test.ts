import { ProviderInstanceId, type ServerProvider } from "@ankielcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { withPermissionReviewModels } from "./modelSelection";

const model = (slug: string) => ({ slug, name: slug, isCustom: false, capabilities: null });

const provider = (instanceId: string, extra: Partial<ServerProvider> = {}) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: "pi",
    supportsTextGeneration: false,
    models: [{ ...model(`ankiel-${instanceId}/inkling-pi`), supportsTextGeneration: false }],
    ...extra,
  }) as unknown as ServerProvider;

describe("withPermissionReviewModels", () => {
  it("offers a model server's chat and decision models as reviewers, and nothing else", () => {
    const spark = provider("spark", { decisionModels: [model("ankiel-spark/clef-flash")] });
    const other = provider("pi");
    const [reviewSpark, reviewOther] = withPermissionReviewModels(
      {
        providerInstances: {
          [ProviderInstanceId.make("spark")]: {
            driver: "pi",
            enabled: true,
            config: { modelServerUrl: "http://spark.local:9292/v1" },
          },
        },
      } as never,
      [spark, other],
    );
    expect(reviewSpark?.supportsTextGeneration).toBe(true);
    expect(reviewSpark?.models.map((entry) => [entry.slug, entry.supportsTextGeneration])).toEqual([
      ["ankiel-spark/clef-flash", true],
      ["ankiel-spark/inkling-pi", true],
    ]);
    expect(reviewOther).toBe(other);
    expect(spark.models.map((entry) => entry.slug)).toEqual(["ankiel-spark/inkling-pi"]);
  });
});
