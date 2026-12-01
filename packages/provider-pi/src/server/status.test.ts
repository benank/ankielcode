import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { PiSettings } from "../settings.ts";
import {
  parseModelServerListing,
  PiModelServerListingError,
  PiModelServerRejectedKeyError,
  PiModelServerUnreachableError,
  type PiModelServer,
  type PiModelServerError,
  type PiModelServerModel,
} from "./modelServer.ts";
import { checkPiProviderStatus, discoverPiCommandsForCwd } from "./status.ts";

const HOST = "http://spark.local:8080";
const decodePiSettings = Schema.decodeSync(PiSettings);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Pi 0.90 answering discovery; it lists the model server's models only when the extension registers them. */
const fakePiSpawner = (registers: boolean, spawned?: Array<ReadonlyArray<string>>) =>
  ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const args = ChildProcess.isStandardCommand(command) ? command.args.map(String) : [];
      spawned?.push(args);
      const env = ChildProcess.isStandardCommand(command) ? (command.options.env ?? {}) : {};
      const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      if (args.includes("--version")) {
        yield* Queue.offer(stdout, encoder.encode("0.90.0\n"));
        yield* Queue.end(stdout);
      }
      const serverModels = env["ANKIEL_PI_MODEL_SERVER_MODELS"];
      const models = [
        { provider: "anthropic", id: "claude-login", name: "From the user's Pi login" },
        ...(registers && typeof serverModels === "string"
          ? JSON.parse(serverModels).map(
              (model: { readonly id: string; readonly name: string }) => ({
                provider: env["ANKIEL_PI_MODEL_SERVER_PROVIDER"],
                id: model.id,
                name: model.name,
              }),
            )
          : []),
      ];
      let buffered = "";
      const answer = (line: string) => {
        const request = JSON.parse(line) as { readonly id?: string; readonly type: string };
        const data =
          request.type === "get_available_models"
            ? { models }
            : request.type === "get_commands"
              ? { commands: [] }
              : {};
        const response = {
          type: "response",
          id: request.id,
          command: request.type,
          success: true,
          data,
        };
        return Queue.offer(stdout, encoder.encode(`${JSON.stringify(response)}\n`));
      };
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(999_999_999),
        exitCode: args.includes("--version")
          ? Effect.succeed(ChildProcessSpawner.ExitCode(0))
          : Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) => {
          buffered += decoder.decode(chunk);
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          return Effect.forEach(lines.filter(Boolean), answer, { discard: true });
        }),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

const llamaSwapModels = parseModelServerListing({
  data: [
    { id: "inkling-2-mini", name: "Inkling 2 Mini", status: { value: "loaded" } },
    { id: "inkling-pi", name: "Inkling 2 Mini (Pi-tuned)", status: { value: "unloaded" } },
  ],
})!;

const probe = (
  listModels: Effect.Effect<ReadonlyArray<PiModelServerModel>, PiModelServerError>,
  registers = true,
) => {
  const server: PiModelServer = {
    providerName: "ankiel-spark",
    baseUrl: `${HOST}/v1`,
    host: HOST,
    apiKey: "",
    listModels,
    readRunning: Effect.undefined,
  };
  const settings = decodePiSettings({
    enabled: true,
    modelServerUrl: `${HOST}/v1`,
    customModels: ["ankiel-spark/added-by-hand", "anthropic/custom-login-model"],
  });
  return checkPiProviderStatus(settings, {}, undefined, undefined, {
    server,
    extensionPath: "/cache/pi-ankiel-mcp-extension.ts",
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakePiSpawner(registers)));
};

describe("checkPiProviderStatus with a model server", () => {
  it.effect("lists only the server's models, which cannot generate text", () =>
    Effect.gen(function* () {
      const snapshot = yield* probe(Effect.succeed(llamaSwapModels));
      expect({
        status: snapshot.status,
        auth: snapshot.auth.status,
        supportsTextGeneration: snapshot.supportsTextGeneration,
        models: snapshot.models.map((model) => ({
          slug: model.slug,
          subProvider: model.subProvider,
          loadState: model.loadState,
          supportsTextGeneration: model.supportsTextGeneration,
        })),
      }).toEqual({
        status: "ready",
        auth: "authenticated",
        supportsTextGeneration: false,
        models: [
          {
            slug: "ankiel-spark/inkling-2-mini",
            subProvider: undefined,
            loadState: "loaded",
            supportsTextGeneration: false,
          },
          {
            slug: "ankiel-spark/inkling-pi",
            subProvider: undefined,
            loadState: "unloaded",
            supportsTextGeneration: false,
          },
        ],
      });
    }),
  );

  it.effect("keeps a Clef decision model out of the chat models", () =>
    Effect.gen(function* () {
      const listing = parseModelServerListing({
        data: [{ id: "clef-flash", name: "Clef-Flash" }, { id: "inkling-pi" }],
      })!;
      const snapshot = yield* probe(Effect.succeed(listing));
      expect(snapshot.models.map((model) => model.slug)).toEqual(["ankiel-spark/inkling-pi"]);
      expect(snapshot.decisionModels?.map((model) => model.slug)).toEqual([
        "ankiel-spark/clef-flash",
      ]);
    }),
  );

  it.effect.each([
    {
      case: "a rejected key",
      listing: Effect.fail(new PiModelServerRejectedKeyError({ host: HOST, status: 401 })),
      expected: {
        status: "error",
        auth: "unauthenticated",
        message: new PiModelServerRejectedKeyError({ host: HOST, status: 401 }).message,
      },
    },
    {
      case: "an unreachable server",
      listing: Effect.fail(new PiModelServerUnreachableError({ host: HOST, cause: "refused" })),
      expected: {
        status: "error",
        auth: "unknown",
        message: new PiModelServerUnreachableError({ host: HOST, cause: "refused" }).message,
      },
    },
    {
      case: "a malformed listing",
      listing: Effect.fail(new PiModelServerListingError({ host: HOST })),
      expected: {
        status: "error",
        auth: "unknown",
        message: new PiModelServerListingError({ host: HOST }).message,
      },
    },
    {
      case: "an empty listing",
      listing: Effect.succeed([]),
      expected: {
        status: "warning",
        auth: "unknown",
        message: `The model server at ${HOST} lists no models. Configure a model on it, then refresh this provider.`,
      },
    },
    {
      case: "a Pi that does not register the models",
      listing: Effect.succeed(llamaSwapModels),
      registers: false,
      expected: {
        status: "error",
        auth: "unauthenticated",
        message: `Pi did not register the models of the model server at ${HOST}. Update Pi, then refresh this provider.`,
      },
    },
  ])("reports $case", ({ listing, registers, expected }) =>
    Effect.gen(function* () {
      const snapshot = yield* probe(listing, registers);
      expect({
        status: snapshot.status,
        auth: snapshot.auth.status,
        message: snapshot.message,
      }).toEqual(expected);
      expect(snapshot.models.some((model) => model.slug === "default")).toBe(false);
    }),
  );
});

describe("discoverPiCommandsForCwd", () => {
  it.effect.each([
    { case: "the project's trust", launchArgs: "", trust: "trusted", flags: ["--approve"] },
    { case: "the project's decline", launchArgs: "", trust: "untrusted", flags: ["--no-approve"] },
    { case: "no flag without an answer", launchArgs: "", trust: undefined, flags: [] },
    {
      case: "the launch arguments over the project's answer",
      launchArgs: "--no-approve",
      trust: "trusted",
      flags: ["--no-approve"],
    },
  ] as const)("scans with $case", ({ launchArgs, trust, flags }) =>
    Effect.gen(function* () {
      const spawned: Array<ReadonlyArray<string>> = [];
      yield* discoverPiCommandsForCwd(
        decodePiSettings({ enabled: true, launchArgs }),
        {},
        "/workspace/project",
        trust,
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakePiSpawner(false, spawned),
        ),
      );
      expect(spawned[0]?.filter((arg) => ["--approve", "--no-approve"].includes(arg))).toEqual(
        flags,
      );
    }),
  );
});
