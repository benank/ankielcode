import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RolloutRecord = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("compacted"),
      payload: Schema.Struct({
        message: Schema.String,
        window_number: Schema.optional(Schema.Number),
        compaction_response_id: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
    Schema.Struct({
      type: Schema.Literal("event_msg"),
      payload: Schema.Struct({
        type: Schema.Literal("item_completed"),
        item: Schema.Struct({ type: Schema.Literal("ContextCompaction"), id: Schema.String }),
      }),
    }),
  ]),
);
const decodeRolloutRecord = Schema.decodeUnknownOption(RolloutRecord);

// Codex emits the same item for audio-budget checkpoints and model compaction. The
// checkpoint precedes the completed item, and an audio checkpoint has no model response.
function compactionItems(rollout: string): Map<string, boolean> {
  const items = new Map<string, boolean>();
  let audioCheckpoint: boolean | undefined;
  for (const line of rollout.split("\n")) {
    if (!line.includes('"compacted"') && !line.includes('"ContextCompaction"')) continue;
    const record = decodeRolloutRecord(line);
    if (Option.isNone(record)) continue;
    if (record.value.type === "compacted") {
      const { message, window_number, compaction_response_id } = record.value.payload;
      audioCheckpoint =
        message === "" && window_number !== undefined && compaction_response_id === null;
    } else {
      if (audioCheckpoint !== undefined) items.set(record.value.payload.item.id, audioCheckpoint);
      audioCheckpoint = undefined;
    }
  }
  return items;
}

const readCompactionItems = Effect.fn("readCompactionItems")(
  function* (fileSystem: FileSystem.FileSystem, path: string, tailBytes: bigint) {
    const info = yield* fileSystem.stat(path);
    if (info.type !== "File") return undefined;
    const file = yield* fileSystem.open(path, { flag: "r" });
    const offset = info.size > tailBytes ? info.size - tailBytes : 0n;
    yield* file.seek(offset, "start");
    const buffer = yield* file.readAlloc(Number(info.size - offset));
    if (Option.isNone(buffer)) return undefined;
    return {
      items: compactionItems(new TextDecoder().decode(buffer.value)),
      hasEarlierRecords: offset > 0n,
    };
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

export const isAudioCompactionItem = Effect.fn("isAudioCompactionItem")(function* (
  fileSystem: FileSystem.FileSystem,
  path: string,
  itemId: string,
) {
  const recent = yield* readCompactionItems(fileSystem, path, 512n * 1024n);
  const match = recent?.items.get(itemId);
  if (match !== undefined || !recent?.hasEarlierRecords) return match === true;
  const expanded = yield* readCompactionItems(fileSystem, path, 8n * 1024n * 1024n);
  return expanded?.items.get(itemId) === true;
});

export const readAudioCompactionItemIds = Effect.fn("readAudioCompactionItemIds")(function* (
  fileSystem: FileSystem.FileSystem,
  path: string,
) {
  const history = yield* readCompactionItems(fileSystem, path, 64n * 1024n * 1024n);
  return new Set(
    history?.items
      .entries()
      .filter(([, isAudio]) => isAudio)
      .map(([id]) => id),
  );
});
