import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const ERROR_MESSAGE = 17;

// Antigravity 1.4 renders the error details as a Go map.
const mapQuotaError = Buffer.from(
  "agent executor error: Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
// With a Google account it writes "STATUS (code NNN): message", then the HTTP body as JSON.
const jsonQuotaError = (metadata: string) =>
  Buffer.from(
    `\u0012cRESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 6m7s.\u001aHTTP 429 Too Many Requests\n\n{\n  "error": {\n    "code": 429,\n    "details": [\n      {\n        "@type": "type.googleapis.com/google.rpc.ErrorInfo",\n        "domain": "cloudcode-pa.googleapis.com",\n        "metadata": {\n${metadata}\n          "uiMessage": "true"\n        },\n        "reason": "QUOTA_EXHAUSTED"\n      },\n      {\n        "@type": "type.googleapis.com/google.rpc.RetryInfo",\n        "retryDelay": "367.872063658s"\n      }\n    ],\n    "status": "RESOURCE_EXHAUSTED"\n  }\n}`,
  );

describe("watchAntigravityPromptOutcome", () => {
  it.effect("reads the quota reset from either error detail format", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const turn = (error: Uint8Array) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
            insert.run(nextIndex++, USER_INPUT, Buffer.from("Run the fixture."));
            insert.run(nextIndex++, ERROR_MESSAGE, error);
          } finally {
            database.close();
          }
          return (yield* check({ stopReason: "end_turn" }))?.failure;
        });

      for (const [error, resetAt] of [
        // An unparsable timestamp falls back to the quota delay, which outranks the retry delay.
        [mapQuotaError, "1970-01-01T01:00:00.000Z"],
        [
          jsonQuotaError(
            '          "quotaResetDelay": "6m7.872063658s",\n          "quotaResetTimeStamp": "2026-12-27T21:23:29Z",',
          ),
          "2026-12-27T21:23:29.000Z",
        ],
        [jsonQuotaError('          "quotaResetDelay": "1m30s",'), "1970-01-01T00:01:30.000Z"],
      ] as const) {
        assert.deepEqual(yield* turn(error), {
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt,
        });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
