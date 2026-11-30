// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import {
  ProviderDriverKind,
  settingsSecretLiteral,
  type ServerProvider,
} from "@ankielcode/contracts";
import { PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@ankielcode/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@ankielcode/provider-core/server/ProviderHost";
import { piUsageReader } from "./usage.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import { createPiAdapterV2, type PiAdapterV2DriverEnv } from "./adapter.ts";
import { materializePiAnkielMcpExtension } from "./mcpInjection.ts";
import {
  makePiModelLoadFollower,
  makePiModelServer,
  withRunningCatalogLoadStates,
  type PiModelLoadFollower,
  type PiModelServerRunningStates,
} from "./modelServer.ts";
import { ProviderDriverError } from "@ankielcode/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@ankielcode/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@ankielcode/provider-core/server/driver";
import type { ServerProviderDraft } from "@ankielcode/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@ankielcode/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@ankielcode/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@ankielcode/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = ProviderDriverKind.make("pi");
const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: DRIVER_KIND,
  npmPackageName: "@earendil-works/pi-coding-agent",
  mise: { tool: "pi" },
  nativeUpdate: { args: ["update", "--self"] },
});

export type PiDriverEnv =
  | PiAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const processEnv = yield* mergeProviderInstanceEnvironment(environment);
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const effectiveConfig = { ...config, enabled } satisfies PiSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );

    const textGeneration = yield* makePiTextGeneration(
      effectiveConfig,
      processEnv,
      host.compatibility,
    );

    const modelServer = yield* makePiModelServer({
      instanceId,
      url: effectiveConfig.modelServerUrl,
      apiKey: settingsSecretLiteral(effectiveConfig.modelServerApiKey),
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    // The status probe needs Ankiel's extension only to register the model server's models.
    const probeModelServer =
      modelServer === undefined
        ? Effect.undefined
        : materializePiAnkielMcpExtension(host.paths.providerStatusCacheDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.orElseSucceed(() => undefined),
            Effect.map((extensionPath) => ({ server: modelServer, extensionPath })),
          );

    // Made once the snapshot exists; a probe that finishes before then leaves it to the next probe.
    let loadFollower: PiModelLoadFollower | undefined;
    const checkProvider = fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(
      Effect.ignore,
      Effect.andThen(probeModelServer),
      Effect.flatMap((modelServerLaunch) =>
        checkPiProviderStatus(
          effectiveConfig,
          processEnv,
          probeCwd,
          host.compatibility,
          modelServerLaunch,
        ),
      ),
      Effect.map(stampIdentity),
      Effect.tap((probed) => loadFollower?.afterProbe(probed.models) ?? Effect.void),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider, modelServer?.providerName).pipe(
          Effect.map(stampIdentity),
        ),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, getSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              // Load states can change while enrichment runs; it only adds the version advisory.
              publishSnapshot: (enriched) =>
                getSnapshot.pipe(
                  Effect.flatMap((latest) =>
                    publishSnapshot({ ...enriched, models: latest.models }),
                  ),
                ),
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    const onModelServerRunning = (running: PiModelServerRunningStates) =>
      modelServer === undefined
        ? Effect.void
        : snapshot.updateSnapshot((current) => ({
            ...current,
            models: withRunningCatalogLoadStates(current.models, modelServer.providerName, running),
          }));
    if (modelServer !== undefined) {
      loadFollower = yield* makePiModelLoadFollower({
        server: modelServer,
        getModels: snapshot.getSnapshot.pipe(Effect.map((current) => current.models)),
        onRunning: onModelServerRunning,
      });
    }

    const orchestrationAdapter = yield* createPiAdapterV2(
      { instanceId, displayName, accentColor, environment, enabled, config },
      modelServer === undefined || loadFollower === undefined
        ? undefined
        : { modelServer, onModelServerRunning, watchingModelLoad: loadFollower.watching },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi orchestration adapter.",
            cause,
          }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "Failed to discover Pi workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, commands]) => ({
                ...machineSnapshot,
                ...commands,
                slashCommandsPending: false,
              })),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
