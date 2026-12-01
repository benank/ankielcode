import {
  DEFAULT_SERVER_SETTINGS,
  type ProjectId,
  type ServerSettings,
} from "@ankielcode/contracts";
import {
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@ankielcode/provider-core/server/compatibility";
import * as ProviderHost from "@ankielcode/provider-core/server/ProviderHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

export interface TestProviderHostOptions {
  readonly cwd?: string;
  readonly settings?: ServerSettings;
  readonly runBackgroundWork?: boolean;
  readonly compatibility?: ProviderCompatibilityLookup;
  /** Folders that belong to a project, by cwd; without it the host keeps no projects. */
  readonly projects?: Readonly<Record<string, ProjectId>>;
}

export class TestProviderHostSettings extends Context.Service<
  TestProviderHostSettings,
  { readonly set: (settings: ServerSettings) => Effect.Effect<void> }
>()("@ankielcode/provider-testing/TestProviderHost/TestProviderHostSettings") {}

export const layer = (
  options: TestProviderHostOptions = {},
): Layer.Layer<
  ProviderHost.ProviderHost | TestProviderHostSettings,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "ankiel-provider-host-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const providerStatusCacheDir = path.join(baseDir, "caches");
      const attachmentsDir = path.join(stateDir, "attachments");
      for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
      }
      const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
      const changes = yield* PubSub.unbounded<ServerSettings>();
      const update = (f: (current: ServerSettings) => ServerSettings) =>
        Ref.updateAndGet(settings, f).pipe(
          Effect.flatMap((next) => PubSub.publish(changes, next)),
          Effect.asVoid,
        );
      const credentials = new Map<string, Uint8Array>();
      const host = ProviderHost.ProviderHost.of({
        compatibility: options.compatibility ?? noCompatibilityPolicy,
        paths: {
          cwd: options.cwd ?? process.cwd(),
          baseDir,
          stateDir,
          providerStatusCacheDir,
          attachmentsDir,
        },
        settings: {
          get: Ref.get(settings),
          withSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
          changes: Stream.fromPubSub(changes),
          subscribe: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        },
        shouldRunBackgroundWork: Effect.fn("ProviderHost.shouldRunBackgroundWork")(function () {
          return Effect.succeed(options.runBackgroundWork ?? true);
        }),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        ...(options.projects === undefined
          ? {}
          : {
              projects: {
                idForCwd: (cwd: string) => Effect.succeed(options.projects?.[cwd] ?? null),
                setProviderProjectTrust: (projectId, instanceId, trust) =>
                  update((current) => {
                    const entry = current.projectSettingsOverrides[projectId];
                    return {
                      ...current,
                      projectSettingsOverrides: {
                        ...current.projectSettingsOverrides,
                        [projectId]: {
                          ...entry,
                          providerInstances: {
                            ...entry?.providerInstances,
                            [instanceId]: {
                              ...entry?.providerInstances?.[instanceId],
                              projectTrust: trust,
                            },
                          },
                        },
                      },
                    };
                  }),
              },
            }),
        credentials: Effect.fn("ProviderHost.credentials")(function (namespace, bindingId) {
          return Effect.sync(() => {
            const key = `${namespace}:${bindingId}`;
            return {
              binding: { owner: "ankiel" as const, key },
              get: Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
              set: (value: Uint8Array) => Effect.sync(() => void credentials.set(key, value)),
              remove: Effect.sync(() => void credentials.delete(key)),
            };
          });
        }),
      });
      return Context.make(ProviderHost.ProviderHost, host).pipe(
        Context.add(TestProviderHostSettings, {
          set: (next) => update(() => next),
        }),
      );
    }),
  );
