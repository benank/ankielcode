import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@ankielcode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { noCompatibilityPolicy } from "./compatibility.ts";
import { makeManagedServerProvider } from "./managedProvider.ts";
import * as ProviderHost from "./ProviderHost.ts";

const makeTestProviderHost = () =>
  Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: noCompatibilityPolicy,
      paths: {
        cwd: "/tmp",
        baseDir: "/tmp",
        stateDir: "/tmp",
        providerStatusCacheDir: "/tmp",
        attachmentsDir: "/tmp",
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(true),
      resolveAttachmentPath: (attachment) => `/tmp/${attachment.id}`,
      credentials: (namespace, bindingId) =>
        Effect.succeed({
          binding: { owner: "ankiel" as const, key: `${namespace}:${bindingId}` },
          get: Effect.succeedNone,
          set: () => Effect.void,
          remove: Effect.void,
        }),
    }),
  );

const makeSnapshot = (label: string, checkedAt: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: {
    status: "authenticated",
    type: label === "Claude Pro Subscription" ? "pro" : "max20",
    label,
  },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  continuation: { groupKey: "claude:default" },
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  usageLimits: {
    checkedAt,
    windows: [],
  },
});

describe("makeManagedServerProvider", () => {
  it.effect(
    "invalidates the usage cache on periodic interval refreshes so subscription changes land",
    () =>
      Effect.gen(function* () {
        const livePlan = yield* Ref.make("Claude Ultra Subscription");
        const cachedPlan = yield* Ref.make<string | null>(null);
        let tick = 0;

        const provider = yield* makeManagedServerProvider({
          resolveMaintenance: () =>
            Effect.succeed({
              provider: ProviderDriverKind.make("claudeAgent"),
              packageName: null,
              update: null,
            }),
          getSettings: Effect.succeed({}),
          streamSettings: Stream.empty,
          haveSettingsChanged: () => false,
          initialSnapshot: () =>
            Effect.succeed(makeSnapshot("Claude Ultra Subscription", "2026-12-01T00:00:00.000Z")),
          invalidateUsageCache: Ref.set(cachedPlan, null),
          refreshInterval: Duration.minutes(5),
          checkProvider: Effect.gen(function* () {
            const cached = yield* Ref.get(cachedPlan);
            const plan = cached ?? (yield* Ref.get(livePlan));
            yield* Ref.set(cachedPlan, plan);
            tick += 1;
            return makeSnapshot(plan, `2026-12-01T00:0${tick}:00.000Z`);
          }),
        });

        // Let the forked startup probe settle.
        yield* TestClock.adjust(Duration.millis(1));
        assert.strictEqual((yield* provider.getSnapshot).auth.label, "Claude Ultra Subscription");

        // Subscription changes on the backend while the probe cache is still populated.
        yield* Ref.set(livePlan, "Claude Pro Subscription");

        // Advance to the next periodic refresh; it must invalidate the cache and pick up Pro.
        yield* TestClock.adjust(Duration.minutes(5));
        assert.strictEqual((yield* provider.getSnapshot).auth.label, "Claude Pro Subscription");
      }).pipe(Effect.provide(makeTestProviderHost())),
  );

  it.effect("invalidates the usage cache on explicit refresh", () =>
    Effect.gen(function* () {
      const livePlan = yield* Ref.make("Claude Ultra Subscription");
      const cachedPlan = yield* Ref.make<string | null>(null);
      let tick = 0;

      const provider = yield* makeManagedServerProvider({
        resolveMaintenance: () =>
          Effect.succeed({
            provider: ProviderDriverKind.make("claudeAgent"),
            packageName: null,
            update: null,
          }),
        getSettings: Effect.succeed({}),
        streamSettings: Stream.empty,
        haveSettingsChanged: () => false,
        initialSnapshot: () =>
          Effect.succeed(makeSnapshot("Claude Ultra Subscription", "2026-12-01T00:00:00.000Z")),
        invalidateUsageCache: Ref.set(cachedPlan, null),
        refreshInterval: Duration.minutes(5),
        checkProvider: Effect.gen(function* () {
          const cached = yield* Ref.get(cachedPlan);
          const plan = cached ?? (yield* Ref.get(livePlan));
          yield* Ref.set(cachedPlan, plan);
          tick += 1;
          return makeSnapshot(plan, `2026-12-01T00:0${tick}:00.000Z`);
        }),
      });

      yield* TestClock.adjust(Duration.millis(1));
      assert.strictEqual((yield* provider.getSnapshot).auth.label, "Claude Ultra Subscription");

      yield* Ref.set(livePlan, "Claude Pro Subscription");
      const refreshed = yield* provider.refresh;
      assert.strictEqual(refreshed.auth.label, "Claude Pro Subscription");
    }).pipe(Effect.provide(makeTestProviderHost())),
  );
});
