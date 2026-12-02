import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { makeBpeTokenizer, studentText, TokenizerJson } from "./bpeTokenizer.ts";

const added = (content: string, options: { normalized: boolean; lstrip?: boolean }) => ({
  content,
  single_word: false,
  lstrip: options.lstrip ?? false,
  rstrip: false,
  normalized: options.normalized,
  special: !options.normalized,
});

// A byte-level BPE in the router bundle's format, with merges, a pruned vocab (no "z" or "q"),
// a stripping special token, and normalized whitespace-run tokens.
const tokenizerJson = Schema.decodeUnknownSync(TokenizerJson)({
  added_tokens: [
    added("[CLS]", { normalized: false }),
    added("[SEP]", { normalized: false }),
    added("[PAD]", { normalized: false }),
    added("[MASK]", { normalized: false, lstrip: true }),
    added("  ", { normalized: true }),
    added("   ", { normalized: true }),
  ],
  normalizer: { type: "NFC" },
  pre_tokenizer: { type: "ByteLevel", add_prefix_space: false, use_regex: true },
  post_processor: {
    type: "TemplateProcessing",
    single: [
      { SpecialToken: { id: "[CLS]" } },
      { Sequence: { id: "A" } },
      { SpecialToken: { id: "[SEP]" } },
    ],
    special_tokens: { "[CLS]": { ids: [33] }, "[SEP]": { ids: [34] } },
  },
  model: {
    type: "BPE",
    unk_token: null,
    continuing_subword_prefix: null,
    end_of_word_suffix: null,
    byte_fallback: false,
    vocab: Object.fromEntries(
      [
        ..."helo",
        "Ġ",
        ..."wrdcaf",
        "Ã",
        "©",
        ..."'sti",
        "Ċ",
        "ĉ",
        "he",
        "ll",
        "hell",
        "hello",
        "Ġw",
        "or",
        "Ġwor",
        "Ġworl",
        "Ġworld",
        "Ã©",
        "ca",
        "caf",
        "cafÃ©",
        "'s",
      ].map((token, id) => [token, id]),
    ),
    merges: "h e|l l|he ll|hell o|Ġ w|o r|Ġw or|Ġwor l|Ġworl d|Ã ©|c a|ca f|caf Ã©|' s".split("|"),
  },
});

describe("makeBpeTokenizer", () => {
  // Expected ids come from HuggingFace `tokenizers` encoding the same tokenizer.json.
  it.each([
    ["hello world", [33, 22, 27, 34]],
    ["hello  world", [33, 22, 37, 5, 24, 2, 7, 34]],
    ["hello   world", [33, 22, 38, 5, 24, 2, 7, 34]],
    ["hello\t[MASK]", [33, 22, 36, 34]],
    ["[CLS]hello[SEP]", [33, 33, 22, 34, 34]],
    ["café", [33, 31, 34]],
    ["zzhello q", [33, 22, 4, 34]],
    ["it's hello", [33, 16, 15, 32, 4, 22, 34]],
    ["hello\nworld", [33, 22, 17, 5, 24, 2, 7, 34]],
  ])("encodes %j like tokenizers", (text, ids) => {
    expect(makeBpeTokenizer(tokenizerJson, 64).encode(text)).toEqual(ids);
  });

  it("truncates content to leave room for the template's special tokens", () => {
    const tokenizer = makeBpeTokenizer(tokenizerJson, 8);
    expect(tokenizer.encode("hello world hello world hello world")).toEqual([
      33, 22, 27, 4, 22, 27, 4, 34,
    ]);
    expect(tokenizer.padId).toBe(35);
  });
});

describe("studentText", () => {
  const teacher = { mode: "teacher", max_chars: 2000, max_len: 512 } as const;

  it("cuts long prompts to Clef's head and tail window at spaces", () => {
    const prompt = Array.from({ length: 1000 }, (_, i) => `w${i}`).join(" ");
    const [head, tail] = studentText({
      prompt,
      isSubagent: false,
      turnOrdinal: 2,
      config: teacher,
    }).split("\n[... truncated ...]\n");
    expect(head?.startsWith("[user] turn 3\nw0 w1 ")).toBe(true);
    expect(head?.endsWith("15 w316 w317")).toBe(true);
    expect(tail?.startsWith("w901 w902 w9")).toBe(true);
    expect(head!.length + tail!.length + 21).toBe(2008);
  });

  it("counts code points, not UTF-16 units, as Python does", () => {
    const text = studentText({
      prompt: "🚀".repeat(2500),
      isSubagent: true,
      turnOrdinal: 0,
      config: teacher,
    });
    expect(text.split("\n[... truncated ...]\n").map((part) => Array.from(part).length)).toEqual([
      1502, 495,
    ]);
  });

  it("strips the whitespace Python's str.strip() strips", () => {
    expect(
      studentText({
        prompt: "  \u001chi﻿ \u0085",
        isSubagent: true,
        turnOrdinal: 0,
        config: { ...teacher, mode: "pilot" },
      }),
    ).toBe("[subagent] hi﻿");
    expect(
      studentText({ prompt: " 　fix it\n", isSubagent: false, turnOrdinal: 4, config: teacher }),
    ).toBe("[user] turn 5\nfix it");
  });
});
