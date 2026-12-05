import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type ServerModelRouterStatus } from "@ankielcode/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { ModelRouterStatusRow } from "./ModelRouterStatusRow";

const atoms = vi.hoisted(() => {
  return import("effect/reactivity").then(({ AsyncResult, Atom }) => ({
    allowedToRead: Atom.make(false),
    allowedToReset: Atom.make(false),
    status: Atom.make<AsyncResult.AsyncResult<ServerModelRouterStatus | null>>(
      AsyncResult.initial(),
    ),
  }));
});
vi.mock("../../state/server", async () => {
  const { allowedToRead, allowedToReset, status } = await atoms;
  return {
    serverEnvironment: {
      modelRouterStatusAtom: () => status,
      getModelRouterStatus: { permissionAtom: () => allowedToRead },
      resetModelRouterAdaptation: { permissionAtom: () => allowedToReset },
    },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("./settingsLayout", () => ({
  SettingsRow: (props: { title: ReactNode; description: ReactNode; control: ReactNode }) => (
    <div>
      {props.title}
      {props.description}
      {props.control}
    </div>
  ),
}));

vi.mock(import("gt-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useGT: () => (text: string) => text,
}));

describe("model router settings", () => {
  it.each([
    { read: false, write: false, updates: 3, disabled: true },
    { read: true, write: false, updates: 3, disabled: true },
    { read: true, write: true, updates: 0, disabled: true },
    { read: true, write: true, updates: 3, disabled: false },
  ])(
    "gates reset with read=$read, write=$write and $updates learned updates",
    async ({ read, write, disabled, updates }) => {
      const registry = AtomRegistry.make();
      onTestFinished(() => registry.dispose());
      const { allowedToRead, allowedToReset, status } = await atoms;
      registry.set(allowedToRead, read);
      registry.set(allowedToReset, write);
      registry.set(
        status,
        AsyncResult.success({
          bundleAvailable: true,
          adaptationUpdates: updates,
          adaptedSlots: [],
          lastUpdatedAt: null,
        }),
      );
      const html = renderToStaticMarkup(
        <RegistryContext.Provider value={registry}>
          <ModelRouterStatusRow environmentId={EnvironmentId.make("env")} />
        </RegistryContext.Provider>,
      );
      if (!read) {
        expect(html).toBe("");
        return;
      }
      expect(html).toContain("Router bundle loaded");
      expect(html).toContain("Reset learned preferences");
      expect(html.includes('disabled=""')).toBe(disabled);
    },
  );
});
