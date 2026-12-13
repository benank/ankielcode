import * as NodeServices from "@effect/platform-node/NodeServices";
import { expandHomePath } from "@ankielcode/provider-core/server/pathExpansion";
import * as HostProcess from "@ankielcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqlite from "node:sqlite";
import { readAudioCompactionItemIds } from "../../orchestration-v2/Adapters/codexCompactionCheckpoint.ts";

const decodeProviderHomes = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      providerInstances: Schema.Record(
        Schema.String,
        Schema.Struct({
          config: Schema.optional(
            Schema.Struct({
              homePath: Schema.optional(Schema.String),
              shadowHomePath: Schema.optional(Schema.String),
            }),
          ),
        }),
      ),
    }),
  ),
);

function getRolloutPath(databasePath: string, threadId: string): string | undefined {
  try {
    using database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    const row = database.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(threadId);
    return typeof row?.rollout_path === "string" ? row.rollout_path : undefined;
  } catch {
    return undefined;
  }
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const candidates = yield* sql<{
    readonly itemId: string;
    readonly threadId: string;
    readonly nativeItemId: string;
    readonly nativeThreadId: string;
    readonly instanceId: string | null;
  }>`
    SELECT item.turn_item_id AS itemId, item.thread_id AS threadId,
      json_extract(item.payload_json, '$.nativeItemRef.nativeId') AS nativeItemId,
      json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') AS nativeThreadId,
      provider.provider_instance_id AS instanceId
    FROM orchestration_v2_projection_turn_items item
    JOIN orchestration_v2_projection_provider_threads provider USING (provider_thread_id)
    WHERE item.type = 'compaction' AND item.status = 'completed'
      AND provider.driver = 'codex'
      AND json_type(item.payload_json, '$.nativeItemRef.nativeId') = 'text'
      AND json_type(provider.payload_json, '$.nativeThreadRef.nativeId') = 'text'
  `;
  if (candidates.length === 0) return;

  const [database] = yield* sql<{ readonly file: string }>`
    SELECT file FROM pragma_database_list WHERE name = 'main'
  `;
  if (!database?.file) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const providerHomes = yield* fs
    .readFileString(path.join(path.dirname(database.file), "settings.json"))
    .pipe(
      Effect.map(decodeProviderHomes),
      Effect.orElseSucceed(() => Option.none()),
    );
  const defaultHome = environment.CODEX_HOME?.trim() || path.join(home, ".codex");

  for (const items of Map.groupBy(candidates, (item) => item.nativeThreadId).values()) {
    const first = items[0]!;
    const config =
      Option.getOrUndefined(providerHomes)?.providerInstances[first.instanceId ?? "codex"]?.config;
    const homes = new Set([config?.shadowHomePath?.trim(), config?.homePath?.trim(), defaultHome]);
    for (const codexHome of homes) {
      if (!codexHome) continue;
      const rollout = getRolloutPath(
        path.join(expandHomePath(codexHome, home), "state_5.sqlite"),
        first.nativeThreadId,
      );
      if (!rollout || !rollout.endsWith(".jsonl")) continue;
      const audioItems = yield* readAudioCompactionItemIds(fs, rollout);
      const confirmed = items.filter((item) => audioItems.has(item.nativeItemId));
      for (const [threadId, threadItems] of Map.groupBy(confirmed, (item) => item.threadId)) {
        const ids = sql.in(threadItems.map((item) => item.itemId));
        yield* sql`
          DELETE FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id IN ${ids}
        `;
        yield* sql`
          DELETE FROM orchestration_v2_events
          WHERE thread_id = ${threadId} AND event_type = 'turn-item.updated'
            AND json_extract(payload_json, '$.id') IN ${ids}
        `;
      }
      if (confirmed.length > 0) break;
    }
  }
}).pipe(Effect.provide(NodeServices.layer));
