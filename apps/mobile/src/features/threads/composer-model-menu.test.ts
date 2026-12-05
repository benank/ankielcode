import { ProviderInstanceId } from "@ankielcode/contracts";
import { expect, it } from "@effect/vitest";
import type { ModelOption } from "../../lib/modelOptions";
import { buildComposerModelMenu } from "./composer-model-menu";

it("puts Auto first and keeps the resolved model available as a manual choice", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const option = {
    key: "codex:gpt-5.4",
    providerKey: "codex",
    providerLabel: "Codex",
    label: "GPT-5.4",
    selection,
  } as ModelOption;
  const menu = buildComposerModelMenu({
    options: [option],
    currentOption: option,
    selection,
    descriptors: [],
    ultrathinkPromptControlled: false,
    favoriteKeys: null,
    disabled: false,
    permissionsLabel: undefined,
    auto: { title: "Auto", subtitle: "", selected: true },
    labels: {
      on: "On",
      off: "Off",
      ultrathink: "Ultrathink",
      fastMode: "Fast mode",
      favorites: "Favorites",
      moreModels: "More models",
      runtime: "Runtime",
      threadSettings: "Thread settings",
      loadStates: { loaded: "Loaded", loading: "Loading", unloaded: "Unloaded" },
    },
  });
  expect(menu.actions[0]).toMatchObject({
    id: "auto-model",
    image: "ankiel_menu_icon",
    state: "on",
  });
  expect(menu.intents.get("auto-model")).toEqual({ kind: "auto" });
  const modelAction = menu.actions
    .flatMap(({ subactions }) => subactions ?? [])
    .find(({ title }) => title === option.label);
  expect(modelAction?.state).toBe("off");
  expect(menu.intents.get(modelAction!.id!)).toMatchObject({ kind: "model", option });
});
