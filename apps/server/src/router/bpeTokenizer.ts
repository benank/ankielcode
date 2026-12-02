import * as Schema from "effect/Schema";

const AddedToken = Schema.Struct({
  content: Schema.String,
  single_word: Schema.Literal(false),
  lstrip: Schema.Boolean,
  rstrip: Schema.Boolean,
  normalized: Schema.Boolean,
});

const TemplatePiece = Schema.Union([
  Schema.Struct({ SpecialToken: Schema.Struct({ id: Schema.String }) }),
  Schema.Struct({ Sequence: Schema.Struct({ id: Schema.Literal("A") }) }),
]);

/** The subset of a HuggingFace `tokenizer.json` this encoder reproduces; anything else fails to decode. */
export const TokenizerJson = Schema.Struct({
  added_tokens: Schema.Array(AddedToken),
  normalizer: Schema.NullOr(Schema.Struct({ type: Schema.Literal("NFC") })),
  pre_tokenizer: Schema.Struct({
    type: Schema.Literal("ByteLevel"),
    add_prefix_space: Schema.Literal(false),
    use_regex: Schema.Literal(true),
  }),
  post_processor: Schema.Struct({
    type: Schema.Literal("TemplateProcessing"),
    single: Schema.Array(TemplatePiece),
    special_tokens: Schema.Record(
      Schema.String,
      Schema.Struct({ ids: Schema.Array(Schema.Number) }),
    ),
  }),
  model: Schema.Struct({
    type: Schema.Literal("BPE"),
    unk_token: Schema.NullOr(Schema.String),
    continuing_subword_prefix: Schema.Null,
    end_of_word_suffix: Schema.Null,
    byte_fallback: Schema.Literal(false),
    vocab: Schema.Record(Schema.String, Schema.Number),
    merges: Schema.Array(
      Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.String])]),
    ),
  }),
});
export type TokenizerJson = typeof TokenizerJson.Type;

export interface BpeTokenizer {
  readonly padId: number;
  readonly encode: (text: string) => ReadonlyArray<number>;
}

// Oniguruma's Unicode `\s` (what HF's Rust regex sees). JS `\s` adds U+FEFF and drops U+0085.
const WS =
  "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const BYTE_LEVEL_SPLIT = new RegExp(
  `'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^${WS}\\p{L}\\p{N}]+|[${WS}]+(?![^${WS}])|[${WS}]+`,
  "gu",
);
const IS_WS = new RegExp(`^[${WS}]$`, "u");

const BYTE_TO_CHAR = (() => {
  const printable = (byte: number) =>
    (byte >= 0x21 && byte <= 0x7e) ||
    (byte >= 0xa1 && byte <= 0xac) ||
    (byte >= 0xae && byte <= 0xff);
  const table: string[] = [];
  let shifted = 0;
  for (let byte = 0; byte < 256; byte++) {
    table.push(String.fromCharCode(printable(byte) ? byte : 256 + shifted++));
  }
  return table;
})();

// Byte-level symbols never contain NUL, so no merge can name this one.
const UNK_SYMBOL = "\u0000unk";

interface Merge {
  readonly rank: number;
  readonly pos: number;
  readonly merged: string;
}

/** Binary min-heap on (rank, pos). */
class MergeQueue {
  private readonly heap: Merge[] = [];

  push(merge: Merge) {
    const heap = this.heap;
    heap.push(merge);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(heap[i]!, heap[parent]!)) break;
      [heap[i], heap[parent]] = [heap[parent]!, heap[i]!];
      i = parent;
    }
  }

  pop(): Merge | undefined {
    const heap = this.heap;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length === 0 || last === undefined) return top;
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let smallest = i;
      if (left < heap.length && before(heap[left]!, heap[smallest]!)) smallest = left;
      if (right < heap.length && before(heap[right]!, heap[smallest]!)) smallest = right;
      if (smallest === i) return top;
      [heap[i], heap[smallest]] = [heap[smallest]!, heap[i]!];
      i = smallest;
    }
  }
}

const before = (a: Merge, b: Merge) => a.rank < b.rank || (a.rank === b.rank && a.pos < b.pos);

type AddedToken = TokenizerJson["added_tokens"][number] & { readonly id: number };

interface AddedMatcher {
  readonly byFirstChar: ReadonlyMap<string, ReadonlyArray<AddedToken>>;
}

const makeAddedMatcher = (tokens: ReadonlyArray<AddedToken>): AddedMatcher => {
  const byFirstChar = new Map<string, Array<AddedToken>>();
  for (const token of tokens) {
    if (token.content.length === 0) continue;
    const first = token.content[0]!;
    const list = byFirstChar.get(first) ?? [];
    list.push(token);
    byFirstChar.set(first, list);
  }
  for (const list of byFirstChar.values()) list.sort((a, b) => b.content.length - a.content.length);
  return { byFirstChar };
};

type Segment = { readonly id: number } | { readonly text: string };

/** Leftmost-longest added-token split, absorbing whitespace for `lstrip`/`rstrip` like HF does. */
const splitAdded = (text: string, matcher: AddedMatcher): Segment[] => {
  const segments: Segment[] = [];
  let emitted = 0;
  let index = 0;
  while (index < text.length) {
    const token = matcher.byFirstChar
      .get(text[index]!)
      ?.find((candidate) => text.startsWith(candidate.content, index));
    if (token === undefined) {
      index++;
      continue;
    }
    let start = index;
    let end = index + token.content.length;
    while (token.lstrip && start > emitted && IS_WS.test(text[start - 1]!)) start--;
    while (token.rstrip && end < text.length && IS_WS.test(text[end]!)) end++;
    if (start > emitted) segments.push({ text: text.slice(emitted, start) });
    segments.push({ id: token.id });
    emitted = end;
    index = end;
  }
  if (emitted < text.length) segments.push({ text: text.slice(emitted) });
  return segments;
};

export const makeBpeTokenizer = (config: TokenizerJson, maxLength: number): BpeTokenizer => {
  const vocab = new Map(Object.entries(config.model.vocab));
  const ranks = new Map<string, number>();
  config.model.merges.forEach((merge, rank) => {
    const key = typeof merge === "string" ? merge : `${merge[0]} ${merge[1]}`;
    if (!ranks.has(key)) ranks.set(key, rank);
  });
  const unkId = config.model.unk_token === null ? undefined : vocab.get(config.model.unk_token);
  // HF ignores the ids written in `added_tokens`: a token keeps its vocab id or takes the next free one.
  const addedIds = new Map<string, number>();
  for (const { content } of config.added_tokens) {
    if (addedIds.has(content)) continue;
    const highest = Math.max(-1, ...addedIds.values());
    addedIds.set(content, vocab.get(content) ?? Math.max(vocab.size, highest + 1));
  }
  const added = config.added_tokens.map((token) => ({
    ...token,
    id: addedIds.get(token.content)!,
  }));
  const tokenId = (content: string) => addedIds.get(content) ?? vocab.get(content);
  const rawMatcher = makeAddedMatcher(added.filter((token) => !token.normalized));
  const normalizedMatcher = makeAddedMatcher(added.filter((token) => token.normalized));
  const normalize = (text: string) => (config.normalizer === null ? text : text.normalize("NFC"));

  const prefix: number[] = [];
  const suffix: number[] = [];
  let seenSequence = false;
  for (const piece of config.post_processor.single) {
    if ("Sequence" in piece) {
      seenSequence = true;
      continue;
    }
    const ids = config.post_processor.special_tokens[piece.SpecialToken.id]?.ids ?? [];
    (seenSequence ? suffix : prefix).push(...ids);
  }
  const contentBudget = Math.max(0, maxLength - prefix.length - suffix.length);

  const utf8 = new TextEncoder();
  // HF's `Word::merge_all`: a linked list of symbols and a merge queue popped lowest rank first,
  // then leftmost, so long words stay O(n log n).
  const bpe = (word: string, out: number[]) => {
    const symbols: string[] = [];
    for (const char of word) {
      if (vocab.has(char)) symbols.push(char);
      else if (unkId !== undefined) symbols.push(UNK_SYMBOL);
    }
    const next = symbols.map((_, i) => (i + 1 < symbols.length ? i + 1 : -1));
    const prev = symbols.map((_, i) => i - 1);
    const alive = symbols.map(() => true);
    const queue = new MergeQueue();
    const enqueue = (left: number) => {
      const right = next[left]!;
      if (left < 0 || right < 0) return;
      const rank = ranks.get(`${symbols[left]} ${symbols[right]}`);
      if (rank !== undefined)
        queue.push({ rank, pos: left, merged: symbols[left]! + symbols[right]! });
    };
    for (let i = 0; i < symbols.length - 1; i++) enqueue(i);
    for (let top = queue.pop(); top !== undefined; top = queue.pop()) {
      const right = next[top.pos]!;
      if (!alive[top.pos] || right < 0 || symbols[top.pos]! + symbols[right]! !== top.merged)
        continue;
      if (!ranks.has(`${symbols[top.pos]} ${symbols[right]}`)) continue;
      symbols[top.pos] = top.merged;
      alive[right] = false;
      next[top.pos] = next[right]!;
      if (next[top.pos]! >= 0) prev[next[top.pos]!] = top.pos;
      enqueue(prev[top.pos]!);
      enqueue(top.pos);
    }
    for (let i = symbols.length > 0 ? 0 : -1; i >= 0; i = next[i]!) {
      out.push(symbols[i] === UNK_SYMBOL ? unkId! : vocab.get(symbols[i]!)!);
    }
  };
  const encodePlain = (text: string, out: number[]) => {
    for (const match of text.matchAll(BYTE_LEVEL_SPLIT)) {
      let mapped = "";
      for (const byte of utf8.encode(match[0])) mapped += BYTE_TO_CHAR[byte]!;
      bpe(mapped, out);
    }
  };

  return {
    padId: tokenId("[PAD]") ?? tokenId("<pad>") ?? tokenId("<|padding|>") ?? 0,
    encode: (text) => {
      const content: number[] = [];
      for (const raw of splitAdded(text, rawMatcher)) {
        if ("id" in raw) {
          content.push(raw.id);
          continue;
        }
        for (const segment of splitAdded(normalize(raw.text), normalizedMatcher)) {
          if ("id" in segment) content.push(segment.id);
          else encodePlain(segment.text, content);
        }
      }
      return [...prefix, ...content.slice(0, contentBudget), ...suffix];
    },
  };
};

// Python's `str.strip()` set: `str.isspace()` also covers U+001C-U+001F and U+0085, not U+FEFF.
const PY_SPACE =
  "\\t\\n\\v\\f\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const IS_PY_SPACE = new RegExp(`^[${PY_SPACE}]$`, "u");
// A scan, not a `[...]+$` regex, which backtracks quadratically on long inner whitespace runs.
const pyStrip = (text: string) => {
  let start = 0;
  let end = text.length;
  while (start < end && IS_PY_SPACE.test(text[start]!)) start++;
  while (end > start && IS_PY_SPACE.test(text[end - 1]!)) end--;
  return text.slice(start, end);
};
const TRUNCATION_MARKER = "\n[... truncated ...]\n";

/** Clef's head + tail window, cut at spaces. Lengths count code points, as Python does. */
const truncatePrompt = (text: string, limit: number, headFraction = 0.75): string => {
  const chars = Array.from(pyStrip(text));
  if (chars.length <= limit) return chars.join("");
  const budget = limit - TRUNCATION_MARKER.length;
  const headLength = Math.floor(budget * headFraction);
  let head = chars.slice(0, headLength);
  let tail = chars.slice(chars.length - (budget - headLength));
  if (head.slice(-200).includes(" ")) head = head.slice(0, head.lastIndexOf(" "));
  if (tail.slice(0, 200).includes(" ")) tail = tail.slice(tail.indexOf(" ") + 1);
  return head.join("") + TRUNCATION_MARKER + tail.join("");
};

export const StudentTextConfig = Schema.Struct({
  mode: Schema.Literals(["teacher", "pilot"]),
  max_chars: Schema.Number,
  max_len: Schema.Number,
});
export type StudentTextConfig = typeof StudentTextConfig.Type;

/** The encoder input exactly as the student was trained on it (`onnx_student.student_text`). */
export const studentText = (input: {
  readonly prompt: string;
  readonly isSubagent: boolean;
  readonly turnOrdinal: number;
  readonly config: StudentTextConfig;
}): string => {
  const role = input.isSubagent ? "[subagent]" : "[user]";
  return input.config.mode === "pilot"
    ? `${role} ${pyStrip(input.prompt)}`
    : `${role} turn ${input.turnOrdinal + 1}\n${truncatePrompt(input.prompt, input.config.max_chars)}`;
};
