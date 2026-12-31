import type { Path } from "effect/Path";

export type ShellCommandSafety =
  | { readonly safe: true }
  | { readonly safe: false; readonly reason: string };

interface Piece {
  readonly text: string;
  readonly quoted: boolean;
}

type Word = ReadonlyArray<Piece>;

type Token =
  | { readonly kind: "word"; readonly word: Word }
  | { readonly kind: "op"; readonly op: string; readonly fd?: string };

interface Redirect {
  readonly op: string;
  readonly fd: string | undefined;
  readonly target: string;
}

interface SimpleCommand {
  readonly assignments: ReadonlyArray<string>;
  readonly words: ReadonlyArray<Word>;
  readonly redirects: ReadonlyArray<Redirect>;
}

class Unsafe {
  readonly reason: string;
  constructor(reason: string) {
    this.reason = reason;
  }
}

function fail(reason: string): never {
  throw new Unsafe(reason);
}

// Longest first so `<<<` wins over `<<` and `<`.
const OPERATORS = [
  "<<<",
  "<<-",
  "&>>",
  "&&",
  "||",
  "|&",
  ";;",
  ";&",
  "<<",
  ">>",
  ">|",
  "<&",
  ">&",
  "<>",
  "&>",
  "<(",
  ">(",
  "|",
  "&",
  ";",
  "<",
  ">",
  "(",
  ")",
];

const REDIRECT_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<", "<&", ">&"]);
const WORD_BREAK = new Set([" ", "\t", "\n", "|", "&", ";", "<", ">", "(", ")"]);
const EXPANSION_START = /[A-Za-z_0-9{(@*#?$!-]/;

const valueOf = (word: Word) => word.map((piece) => piece.text).join("");

function readWord(source: string, start: number): { word: Word; end: number } {
  const pieces: Array<Piece> = [];
  let i = start;
  const push = (text: string, quoted: boolean) => pieces.push({ text, quoted });
  while (i < source.length) {
    const char = source[i]!;
    if (WORD_BREAK.has(char)) break;
    if (char === "\\") {
      const next = source[i + 1];
      if (next === undefined) fail("dangling escape");
      if (next !== "\n") push(next!, true);
      i += 2;
      continue;
    }
    if (char === "'") {
      const close = source.indexOf("'", i + 1);
      if (close === -1) fail("unterminated single quote");
      push(source.slice(i + 1, close), true);
      i = close + 1;
      continue;
    }
    if (char === '"') {
      i += 1;
      let text = "";
      for (;;) {
        const inner = source[i];
        if (inner === undefined) fail("unterminated double quote");
        if (inner === '"') break;
        if (inner === "`") fail("command substitution");
        if (inner === "$" && EXPANSION_START.test(source[i + 1] ?? "")) {
          fail(source[i + 1] === "(" ? "command substitution" : "variable expansion");
        }
        if (inner === "\\" && '$`"\\\n'.includes(source[i + 1] ?? "")) {
          if (source[i + 1] !== "\n") text += source[i + 1];
          i += 2;
          continue;
        }
        text += inner;
        i += 1;
      }
      push(text, true);
      i += 1;
      continue;
    }
    if (char === "`") fail("command substitution");
    if (char === "$") {
      const next = source[i + 1] ?? "";
      if (next === "'" || next === '"') fail("ANSI-C or locale quoting");
      if (EXPANSION_START.test(next)) {
        fail(next === "(" ? "command substitution" : "variable expansion");
      }
    }
    push(char, false);
    i += 1;
  }
  return { word: pieces, end: i };
}

function tokenize(source: string): Array<Token> {
  const tokens: Array<Token> = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === " " || char === "\t") {
      i += 1;
      continue;
    }
    if (char === "\\" && source[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (char === "\n") {
      tokens.push({ kind: "op", op: "\n" });
      i += 1;
      continue;
    }
    if (char === "#") {
      const newline = source.indexOf("\n", i);
      i = newline === -1 ? source.length : newline;
      continue;
    }
    const fd = /^\d+(?=[<>])/.exec(source.slice(i))?.[0];
    const opStart = i + (fd?.length ?? 0);
    const op = OPERATORS.find((candidate) => source.startsWith(candidate, opStart));
    if (op !== undefined) {
      if (op === "(" || op === ")") fail("subshell or grouping");
      if (op === "<(" || op === ">(") fail("process substitution");
      if (op === "&") fail("background job");
      if (op === ";;" || op === ";&") fail("case terminator");
      if (op.startsWith("<<")) fail("heredoc or here-string");
      if (op === "<>") fail("read-write redirection");
      tokens.push(fd === undefined ? { kind: "op", op } : { kind: "op", op, fd });
      i = opStart + op.length;
      continue;
    }
    const { word, end } = readWord(source, i);
    tokens.push({ kind: "word", word });
    i = end;
  }
  return tokens;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

function parse(source: string): Array<SimpleCommand> {
  const tokens = tokenize(source);
  const commands: Array<SimpleCommand> = [];
  let current: { assignments: Array<string>; words: Array<Word>; redirects: Array<Redirect> } = {
    assignments: [],
    words: [],
    redirects: [],
  };
  let pendingSeparator: string | undefined;
  const isEmpty = () =>
    current.words.length === 0 &&
    current.assignments.length === 0 &&
    current.redirects.length === 0;
  const finish = (separator: string) => {
    if (isEmpty()) {
      if (separator === "\n") return;
      fail("empty command");
    }
    if (current.words.length === 0) fail("redirection or assignment without a command");
    commands.push(current);
    current = { assignments: [], words: [], redirects: [] };
    pendingSeparator = separator === "\n" ? ";" : separator;
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token.kind === "word") {
      const value = valueOf(token.word);
      const head = token.word[0];
      if (
        current.words.length === 0 &&
        head !== undefined &&
        !head.quoted &&
        ASSIGNMENT.test(value)
      ) {
        current.assignments.push(value);
      } else {
        current.words.push(token.word);
      }
      continue;
    }
    if (REDIRECT_OPS.has(token.op)) {
      const target = tokens[index + 1];
      if (target?.kind !== "word") fail("redirection without a target");
      index += 1;
      current.redirects.push({ op: token.op, fd: token.fd, target: valueOf(target.word) });
      continue;
    }
    if (token.fd !== undefined) fail("unsupported redirection");
    finish(token.op === "|&" ? "|" : token.op);
  }
  if (!isEmpty()) {
    if (current.words.length === 0) fail("redirection or assignment without a command");
    commands.push(current);
  } else if (pendingSeparator === "|" || pendingSeparator === "&&" || pendingSeparator === "||") {
    fail("dangling operator");
  }
  if (commands.length === 0) fail("empty command");
  return commands;
}

function checkBraceExpansion(word: Word) {
  const chars = word.flatMap((piece) =>
    piece.quoted ? [...piece.text].map(() => "") : [...piece.text],
  );
  const raw = chars.join("\u0000");
  if (raw === "{" || raw === "}") fail("command grouping");
  const opens: Array<number> = [];
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === "{") opens.push(i);
    if (chars[i] === "}" && opens.length > 0) {
      const open = opens.pop()!;
      const inner = chars.slice(open + 1, i);
      const hasComma = inner.includes(",");
      const hasRange = inner.some((char, at) => char === "." && inner[at + 1] === ".");
      if (hasComma || hasRange) fail("brace expansion");
    }
  }
}

function checkTilde(word: Word) {
  const head = word[0];
  if (head === undefined || head.quoted || !head.text.startsWith("~")) return;
  const value = valueOf(word);
  if (value !== "~" && !value.startsWith("~/")) fail("tilde expansion of another user's home");
}

// Quoted glob characters are literal, so mask them out before treating a word as a pattern.
const globPattern = (word: Word) =>
  word
    .map((piece) => (piece.quoted ? piece.text.replace(/[*?[]/g, "\u0000") : piece.text))
    .join("");

const HAS_GLOB = /[*?[]/;

const SENSITIVE_SEGMENTS: ReadonlyArray<RegExp> = [
  /^\.ssh$/,
  /^\.aws$/,
  /^\.gnupg$/,
  /^\.kube$/,
  /^\.docker$/,
  /^\.netrc$/,
  /^\.git-credentials$/,
  /^\.pgpass$/,
  /^\.password-store$/,
  /^\.vault-token$/,
  /^\.npmrc$/,
  /^\.pypirc$/,
  /^\.envrc$/,
  /^\.credentials\.json$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.(pem|key|p12|pfx)$/,
  /^(shadow|gshadow|master\.passwd|sudoers)$/,
  /^environ$/,
];
const ENV_FILE = /^\.env(\..*)?$/;
const SAFE_ENV_FILE = /^\.env\.(example|sample|template|dist|defaults)$/;
const HOME_SENSITIVE_SEGMENTS = new Set([".ankiel", ".claude", ".codex", ".config", "keychains"]);
// Concrete names a glob segment is tested against; a glob that could match one is rejected.
const SENSITIVE_SAMPLES = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".netrc",
  ".git-credentials",
  ".pgpass",
  ".password-store",
  ".vault-token",
  ".npmrc",
  ".pypirc",
  ".envrc",
  ".env",
  ".env.local",
  ".env.production",
  ".credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "server.pem",
  "server.key",
  "cert.p12",
  "cert.pfx",
  "shadow",
  "gshadow",
  "master.passwd",
  "sudoers",
  "environ",
];
const HOME_SAMPLES = [...HOME_SENSITIVE_SEGMENTS];

const isSensitiveName = (segment: string) =>
  SENSITIVE_SEGMENTS.some((pattern) => pattern.test(segment)) ||
  (ENV_FILE.test(segment) && !SAFE_ENV_FILE.test(segment));

function globMatcher(segment: string): RegExp {
  let source = "";
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]!;
    if (char === "*") source += i === 0 ? "(?!\\.).*" : ".*";
    else if (char === "?") source += i === 0 ? "(?!\\.)." : ".";
    else if (char === "[") {
      const close = segment.indexOf("]", i + 2);
      source += ".";
      if (close !== -1) i = close;
    } else source += char.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i");
}

const isHomeRooted = (path: string) =>
  path === "~" ||
  path.startsWith("~/") ||
  path.startsWith("..") ||
  /^\/(users|home)\/[^/]+(\/|$)/.test(path) ||
  /^\/(var\/)?root(\/|$)/.test(path);

export function sensitivePath(path: string): boolean {
  const lower = path.toLowerCase();
  const homeRooted = isHomeRooted(lower);
  for (const segment of lower.split("/")) {
    if (segment === "") continue;
    if (HAS_GLOB.test(segment)) {
      // A glob of nothing but wildcards matches too much to judge, and cannot reach dotfiles.
      if (!/[^*?[\]\u0000]/.test(segment)) continue;
      const matcher = globMatcher(segment);
      if (SENSITIVE_SAMPLES.some((sample) => matcher.test(sample))) return true;
      if (homeRooted && HOME_SAMPLES.some((sample) => matcher.test(sample))) return true;
      continue;
    }
    const literal = segment.replace(/\u0000/g, "");
    if (isSensitiveName(literal)) return true;
    if (homeRooted && HOME_SENSITIVE_SEGMENTS.has(literal)) return true;
  }
  return false;
}

function pathCandidates(pattern: string): Array<string> {
  const candidates = [pattern];
  const equals = pattern.indexOf("=");
  if (equals !== -1) candidates.push(pattern.slice(equals + 1));
  if (/^-[A-Za-z]./.test(pattern)) candidates.push(pattern.slice(2));
  return candidates;
}

function checkSensitive(pattern: string) {
  if (pathCandidates(pattern).some(sensitivePath)) fail("references a sensitive path");
}

const BROAD_SEARCH_ROOTS =
  /^(\/|~\/?|\/(users|home)\/?|\/(users|home)\/[^/]+\/?|\/(var\/)?root\/?|\/private\/?)$/i;

const SAFE_ENV_NAMES = new Set([
  "LANG",
  "LANGUAGE",
  "TZ",
  "NO_COLOR",
  "FORCE_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
  "TERM",
  "COLUMNS",
  "LINES",
  "GIT_PAGER",
  "PAGER",
]);

function checkAssignment(assignment: string) {
  const [, name] = ASSIGNMENT.exec(assignment)!;
  const value = assignment.slice(name!.length + 1);
  if (name === "PAGER" || name === "GIT_PAGER") {
    if (value !== "" && value !== "cat") fail(`environment variable ${name}`);
    return;
  }
  if (!SAFE_ENV_NAMES.has(name!) && !name!.startsWith("LC_")) fail(`environment variable ${name}`);
}

function checkRedirect(redirect: Redirect) {
  if (redirect.op === "<") return checkSensitive(redirect.target);
  if ((redirect.op === ">&" || redirect.op === "<&") && /^(\d+|-)$/.test(redirect.target)) return;
  if (redirect.op === "<&") fail("input duplication from a file");
  if (redirect.target !== "/dev/null") fail("writes to a file");
}

type ArgRule = (args: ReadonlyArray<string>) => string | undefined;

const optionArgs = (args: ReadonlyArray<string>) => {
  const end = args.indexOf("--");
  return (end === -1 ? args : args.slice(0, end)).filter(
    (arg) => arg.startsWith("-") && arg !== "-",
  );
};

const positionals = (args: ReadonlyArray<string>, valueFlags: ReadonlyArray<string> = []) => {
  const result: Array<string> = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return [...result, ...args.slice(i + 1)];
    if (valueFlags.includes(arg)) i += 1;
    else if (!arg.startsWith("-") || arg === "-") result.push(arg);
  }
  return result;
};

// GNU getopt and git accept unambiguous long-option prefixes, so `--outp` must count as `--output`.
const deniedFlag = (
  args: ReadonlyArray<string>,
  denied: { readonly short?: string; readonly long?: ReadonlyArray<string> },
) =>
  optionArgs(args).find((arg) => {
    if (arg.startsWith("--")) {
      const name = arg.split("=", 1)[0]!;
      return name.length > 2 && (denied.long ?? []).some((long) => long.startsWith(name));
    }
    return Array.from(arg.slice(1)).some((char) => (denied.short ?? "").includes(char));
  });

const denyFlags =
  (denied: { readonly short?: string; readonly long?: ReadonlyArray<string> }): ArgRule =>
  (args) => {
    const flag = deniedFlag(args, denied);
    return flag === undefined ? undefined : `${flag} can write files or run commands`;
  };

const allowAll: ArgRule = () => undefined;

const FIND_DENIED = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const JQ_VALUE_FLAGS: Record<string, number> = {
  "--arg": 2,
  "--argjson": 2,
  "--slurpfile": 2,
  "--rawfile": 2,
  "--indent": 1,
};

// Program files and modules are never read here, so they could hide an env read.
const jqRule: ArgRule = (args) => {
  const denied = denyFlags({ long: ["--argfile"] })(args);
  if (denied) return denied;
  const programFile = deniedFlag(args, { short: "fL", long: ["--from-file", "--library-path"] });
  if (programFile) return `jq ${programFile} loads a program that is not checked`;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const skip = JQ_VALUE_FLAGS[arg];
    if (skip !== undefined) {
      i += skip;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") continue;
    if (/\b(import|include)\b/.test(arg)) return "jq modules are not checked";
    return /\$ENV|(^|[^A-Za-z0-9_$])env\b/.test(arg) ? "reads environment variables" : undefined;
  }
  return undefined;
};

const yqRule: ArgRule = (args) =>
  denyFlags({ short: "is", long: ["--inplace", "--split-exp"] })(args) ??
  (args.some((arg) => /\b(str)?env\(|\$ENV/.test(arg)) ? "reads environment variables" : undefined);

const uniqRule: ArgRule = (args) =>
  positionals(args, ["-f", "-s", "-w"]).length > 1 ? "uniq writes its second operand" : undefined;

const lessRule: ArgRule = (args) =>
  args.some((arg) => arg.startsWith("+"))
    ? "initial pager commands can run programs"
    : denyFlags({ short: "oO", long: ["--log-file", "--LOG-FILE"] })(args);

const batRule: ArgRule = (args) =>
  positionals(args)[0] === "cache"
    ? "bat cache writes files"
    : denyFlags({ long: ["--pager"] })(args);

const commandRule: ArgRule = (args) =>
  /^-[pvV]*[vV][pvV]*$/.test(args[0] ?? "") ? undefined : "command runs another program";

const SENSITIVE_SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);

const GIT_DIFF_DENIED = { long: ["--output", "--ext-diff"] };

const flagAllowed = (arg: string, allowed: ReadonlyArray<string>) =>
  allowed.some((flag) =>
    flag.endsWith("=") ? arg.startsWith(flag) || arg === flag.slice(0, -1) : arg === flag,
  );

const onlyFlags = (
  args: ReadonlyArray<string>,
  allowed: ReadonlyArray<string>,
  shortCluster: RegExp,
) => optionArgs(args).find((arg) => !flagAllowed(arg, allowed) && !shortCluster.test(arg));

const GIT_BRANCH_FLAGS = [
  "--all",
  "--remotes",
  "--verbose",
  "--list",
  "--show-current",
  "--color=",
  "--no-color",
  "--column=",
  "--no-column",
  "--sort=",
  "--format=",
  "--contains=",
  "--no-contains=",
  "--merged=",
  "--no-merged=",
  "--points-at=",
  "--ignore-case",
  "--omit-empty",
  "--abbrev=",
  "--no-abbrev",
];

const gitBranch: ArgRule = (args) => {
  const bad = onlyFlags(args, GIT_BRANCH_FLAGS, /^-[arvli]+$/);
  if (bad !== undefined) return `git branch ${bad} is not read-only`;
  const listing = optionArgs(args).some((arg) => arg === "--list" || /^-[arvi]*l/.test(arg));
  return positionals(args).length > 0 && !listing
    ? "git branch with a name creates a branch"
    : undefined;
};

const GIT_TAG_FLAGS = [
  "--list",
  "--sort=",
  "--contains=",
  "--no-contains=",
  "--points-at=",
  "--merged=",
  "--no-merged=",
  "--format=",
  "--color=",
  "--column=",
  "--no-column",
  "--ignore-case",
  "--omit-empty",
];

const gitTag: ArgRule = (args) => {
  if (args.length === 0) return undefined;
  const bad = onlyFlags(args, GIT_TAG_FLAGS, /^-([li]+|n\d*)$/);
  if (bad !== undefined) return `git tag ${bad} is not read-only`;
  const listing = optionArgs(args).some((arg) => arg === "--list" || /^-i*l/.test(arg));
  return listing ? undefined : "git tag without --list creates a tag";
};

const GIT_CONFIG_MODES = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"];
const GIT_CONFIG_FLAGS = [
  ...GIT_CONFIG_MODES,
  "--global",
  "--local",
  "--system",
  "--worktree",
  "--show-origin",
  "--show-scope",
  "--name-only",
  "-z",
  "--null",
  "--includes",
  "--no-includes",
  "--type=",
  "--bool",
  "--int",
  "--path",
  "--default=",
  "--all",
  "--regexp",
  "--url=",
  "--value=",
];

const gitConfig: ArgRule = (args) => {
  const verb = args[0];
  const flags = optionArgs(args);
  const reading =
    verb === "get" || verb === "list" || flags.some((flag) => GIT_CONFIG_MODES.includes(flag));
  if (!reading) return "git config without --get or --list can write";
  const bad = flags.find((flag) => !flagAllowed(flag, GIT_CONFIG_FLAGS));
  return bad === undefined ? undefined : `git config ${bad} is not read-only`;
};

const gitRemote: ArgRule = ([verb, ...rest]) => {
  if (verb === undefined || verb === "-v" || verb === "--verbose")
    return rest.length === 0 ? undefined : "git remote arguments";
  if (verb === "show")
    return onlyFlags(rest, [], /^-n$/) === undefined ? undefined : "git remote show flags";
  if (verb === "get-url")
    return onlyFlags(rest, ["--push", "--all"], /^$/) === undefined
      ? undefined
      : "git remote get-url flags";
  return `git remote ${verb} is not read-only`;
};

const gitStash: ArgRule = ([verb, ...rest]) =>
  verb === "list" || verb === "show"
    ? denyFlags(GIT_DIFF_DENIED)(rest)
    : `git stash ${verb ?? ""}`.trim() + " changes the working tree";

const gitSymbolicRef: ArgRule = (args) =>
  deniedFlag(args, { short: "dm", long: ["--delete"] }) !== undefined ||
  positionals(args, ["-m"]).length > 1
    ? "git symbolic-ref can update a ref"
    : undefined;

const GIT_SUBCOMMANDS: Record<string, ArgRule> = {
  status: allowAll,
  diff: denyFlags(GIT_DIFF_DENIED),
  log: denyFlags(GIT_DIFF_DENIED),
  show: denyFlags(GIT_DIFF_DENIED),
  "rev-parse": allowAll,
  describe: allowAll,
  "ls-files": allowAll,
  "ls-tree": allowAll,
  blame: allowAll,
  shortlog: allowAll,
  grep: denyFlags({ short: "O", long: ["--open-files-in-pager"] }),
  "merge-base": allowAll,
  "rev-list": allowAll,
  "symbolic-ref": gitSymbolicRef,
  "name-rev": allowAll,
  "check-ignore": allowAll,
  config: gitConfig,
  branch: gitBranch,
  tag: gitTag,
  remote: gitRemote,
  stash: gitStash,
};

const GIT_GLOBAL_FLAGS = [
  "--no-pager",
  "-P",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--no-replace-objects",
];

const gitRule: ArgRule = (args) => {
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) break;
    if (arg === "-C") {
      if (args[i + 1] === undefined) return "git -C without a path";
      i += 1;
      continue;
    }
    if (
      GIT_GLOBAL_FLAGS.includes(arg) ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=")
    )
      continue;
    return `git ${arg} is not an allowed global option`;
  }
  const subcommand = args[i];
  if (subcommand === undefined) return "git without a subcommand";
  const rule = GIT_SUBCOMMANDS[subcommand];
  return rule === undefined ? `git ${subcommand} is not read-only` : rule(args.slice(i + 1));
};

const cdRule: ArgRule = (args) => {
  let seenDoubleDash = false;
  let dirs = 0;
  for (const arg of args) {
    if (!seenDoubleDash && arg === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith("-") && arg !== "-") {
      if (!/^-[LP]+$/.test(arg)) return `cd ${arg} is not an allowed option`;
      continue;
    }
    dirs += 1;
    if (dirs > 1) return "cd with multiple directory arguments";
  }
  return undefined;
};

const SED_PRINT_EXPR =
  /^\s*(?:\d+|\$)(?:\s*,\s*(?:\d+|\$))?\s*p(?:\s*;\s*(?:\d+|\$)(?:\s*,\s*(?:\d+|\$))?\s*p)*\s*$/;

const sedRule: ArgRule = (args) => {
  let quiet = false;
  const expressions: Array<string> = [];
  let seenDoubleDash = false;
  let positionalCount = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!seenDoubleDash && arg === "--") {
      seenDoubleDash = true;
      continue;
    }
    if (!seenDoubleDash && arg.startsWith("-") && arg.length > 1) {
      if (arg === "-n" || arg === "--quiet" || arg === "--silent") {
        quiet = true;
        continue;
      }
      if (arg === "-E" || arg === "-r" || arg === "--regexp-extended") continue;
      if (arg === "-e" || arg === "--expression") {
        const expr = args[i + 1];
        if (expr === undefined) return "sed -e without an expression";
        expressions.push(expr);
        i += 1;
        continue;
      }
      if (arg.startsWith("--expression=")) {
        expressions.push(arg.slice("--expression=".length));
        continue;
      }
      if (/^-[nEr]+$/.test(arg)) {
        if (arg.includes("n")) quiet = true;
        continue;
      }
      return `sed ${arg} is not read-only`;
    }
    if (expressions.length === 0 && positionalCount === 0) {
      expressions.push(arg);
    } else {
      positionalCount += 1;
    }
  }
  if (!quiet || expressions.length === 0) return "sed without -n print range is not read-only";
  const unsafeExpr = expressions.find((expr) => !SED_PRINT_EXPR.test(expr));
  return unsafeExpr === undefined ? undefined : "sed expression is not a simple line-range print";
};

const COMMANDS: Record<string, ArgRule> = {
  cd: cdRule,
  sed: sedRule,
  cat: allowAll,
  head: allowAll,
  tail: allowAll,
  wc: allowAll,
  stat: allowAll,
  file: denyFlags({ short: "C", long: ["--compile"] }),
  nl: allowAll,
  less: lessRule,
  more: lessRule,
  bat: batRule,
  cut: allowAll,
  tr: allowAll,
  sort: denyFlags({ short: "o", long: ["--output", "--compress-program"] }),
  uniq: uniqRule,
  diff: allowAll,
  cmp: allowAll,
  comm: allowAll,
  jq: jqRule,
  yq: yqRule,
  ls: allowAll,
  ll: allowAll,
  la: allowAll,
  tree: denyFlags({ short: "oR" }),
  pwd: allowAll,
  which: allowAll,
  type: allowAll,
  command: commandRule,
  dirname: allowAll,
  basename: allowAll,
  realpath: allowAll,
  readlink: allowAll,
  rg: denyFlags({ long: ["--pre", "--hostname-bin"] }),
  grep: allowAll,
  egrep: allowAll,
  fgrep: allowAll,
  ag: denyFlags({ long: ["--pager"] }),
  fd: denyFlags({ short: "xX", long: ["--exec", "--exec-batch"] }),
  find: (args) => {
    const action = args.find((arg) => FIND_DENIED.has(arg));
    return action === undefined ? undefined : `find ${action} can write files or run commands`;
  },
  echo: allowAll,
  printf: allowAll,
  true: allowAll,
  false: allowAll,
  test: allowAll,
  "[": allowAll,
  git: gitRule,
};

function checkCommand(command: SimpleCommand) {
  command.assignments.forEach(checkAssignment);
  command.redirects.forEach(checkRedirect);
  for (const word of command.words) {
    checkBraceExpansion(word);
    checkTilde(word);
    checkSensitive(globPattern(word));
  }
  const [nameWord, ...argWords] = command.words;
  const name = valueOf(nameWord!);
  if (name.includes("/")) fail("command path instead of a command name");
  if (name !== "[" && HAS_GLOB.test(globPattern(nameWord!))) fail("glob in command name");
  const rule = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (rule === undefined) fail(`${name} is not a known read-only command`);
  const args = argWords.map(valueOf);
  if (SENSITIVE_SEARCHERS.has(name) && args.some((arg) => BROAD_SEARCH_ROOTS.test(arg))) {
    fail("searches file contents under a home or root directory");
  }
  const reason = rule!(args);
  if (reason !== undefined) fail(reason);
}

/** Fail-closed check that a bash/sh/zsh command only reads. Anything it cannot prove read-only is unsafe. */
export function classifyShellCommand(command: string): ShellCommandSafety {
  try {
    parse(command).forEach(checkCommand);
    return { safe: true };
  } catch (error) {
    if (error instanceof Unsafe) return { safe: false, reason: error.reason };
    throw error;
  }
}

/** Return the one literal operand of a simple file read. Never infer operands from a preview. */
export function shellReadFile(command: string): string | undefined {
  try {
    const calls = parse(command);
    const call = calls[0];
    if (!call || calls.length !== 1 || call.redirects.length || call.assignments.length) return;
    checkCommand(call);
    const [name, ...args] = call.words.map(valueOf);
    const file = args.pop();
    if (!file || /^[-~]/.test(file) || HAS_GLOB.test(file) || file.split("/").includes(".."))
      return;
    if (args.at(-1) === "--") args.pop();
    if (name === "cat" && !args.length) return file;
    if (name === "wc" && args.every((arg) => /^-[clmw]+$/.test(arg))) return file;
    if (name === "ls" && args.every((arg) => /^-[alhdA1]+$/.test(arg))) return file;
    if (
      (name === "head" || name === "tail") &&
      (!args.length || /^-n ?[0-9]+$|^-[0-9]+$/.test(args.join(" ")))
    )
      return file;
  } catch (error) {
    if (!(error instanceof Unsafe)) throw error;
  }
}

// An external working-directory grant covers repository metadata, never shell
// redirects, other working directories or arbitrary file operands.
export function isGitWorkingDirectoryRead(command: string): boolean {
  try {
    return parse(command).every((call) => {
      checkCommand(call);
      if (call.assignments.length || call.redirects.length) return false;
      const [name, verb, ...args] = call.words.map(valueOf);
      if (name !== "git") return false;
      if (verb === "branch")
        return args.every((arg) => /^(?:-[arv]+|--all|--show-current|--list)$/.test(arg));
      if (verb === "status")
        return args.every((arg) =>
          /^(?:-[sb]+|--short|--branch|--porcelain(?:=v[12])?)$/.test(arg),
        );
      if (verb !== "log") return false;
      const delimiter = args.indexOf("--");
      const options = delimiter < 0 ? args : args.slice(0, delimiter);
      const paths = delimiter < 0 ? [] : args.slice(delimiter + 1);
      return (
        options.every((arg) =>
          /^(?:-[0-9]+|-n[0-9]*|[0-9]+|--(?:stat|oneline|all|graph|name-only|name-status|no-merges|decorate|(?:skip|max-count)=[0-9]+|date=[a-z-]+|(?:pretty|format)=[a-zA-Z0-9 %.:,=_()-]+))$/.test(
            arg,
          ),
        ) &&
        paths.every((arg) =>
          arg.split("/").every((part) => /^[\w.-]+$/.test(part) && part !== ".."),
        )
      );
    });
  } catch (error) {
    if (error instanceof Unsafe) return false;
    throw error;
  }
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9:._-]*$/;

interface PatternTool {
  readonly groups?: ReadonlySet<string>;
  readonly runVerbs?: ReadonlySet<string>;
}

const NODE_RUN_VERBS = new Set(["run", "run-script", "exec", "x", "dlx"]);

const PATTERN_TOOLS: Record<string, PatternTool> = {
  git: { groups: new Set(["stash", "remote", "worktree", "submodule", "notes", "bisect"]) },
  npm: { runVerbs: NODE_RUN_VERBS },
  pnpm: { runVerbs: NODE_RUN_VERBS },
  yarn: { runVerbs: NODE_RUN_VERBS },
  bun: { runVerbs: NODE_RUN_VERBS },
  vp: { groups: new Set(["test"]), runVerbs: new Set(["run", "exec"]) },
  vpr: {},
  cargo: {},
  go: { runVerbs: new Set(["run"]) },
  make: {},
  uv: { runVerbs: new Set(["run", "tool"]) },
  deno: { runVerbs: new Set(["run", "task"]) },
};

const SAFE_PATTERN_REDIRECT = (redirect: Redirect) =>
  ((redirect.op === ">&" || redirect.op === "<&") && /^(\d+|-)$/.test(redirect.target)) ||
  (redirect.op !== "<" && redirect.op !== "<&" && redirect.target === "/dev/null");

/**
 * A session approval key for a single subcommand-style invocation (`git diff`, `vp test run`).
 * Anything compound, unknown, or wrapped returns undefined so it is never pattern-cached.
 */
export function normalizeCommandApprovalPattern(command: string): string | undefined {
  let commands: Array<SimpleCommand>;
  try {
    commands = parse(command);
  } catch (error) {
    if (error instanceof Unsafe) return undefined;
    throw error;
  }
  if (commands.length !== 1) return undefined;
  const [only] = commands;
  if (only!.assignments.length > 0 || !only!.redirects.every(SAFE_PATTERN_REDIRECT))
    return undefined;
  const words = only!.words.map(valueOf);
  const [name, ...args] = words;
  const tool = Object.hasOwn(PATTERN_TOOLS, name!) ? PATTERN_TOOLS[name!] : undefined;
  if (tool === undefined) return undefined;
  const subcommand = args[0];
  if (subcommand === undefined) return name;
  if (!IDENTIFIER.test(subcommand)) return undefined;
  const key = [name!, subcommand];
  const next = args[1];
  if (tool.groups?.has(subcommand)) {
    if (next !== undefined && IDENTIFIER.test(next)) key.push(next);
    return key.join(" ");
  }
  if (tool.runVerbs?.has(subcommand)) {
    if (next === undefined || !IDENTIFIER.test(next)) return undefined;
    key.push(next);
  }
  return key.join(" ");
}

export function isReviewPathWithin(path: Path, root: string, file: string) {
  const relative = path.relative(root, file);
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !sensitivePath(relative.replaceAll("\\", "/"))
  );
}

const INTERPRETER = /^(?:node(?:js)?|python(?:\d+(?:\.\d+)?)?|tsx|ts-node|bash|sh|zsh)$/;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|pyw?|sh|bash|zsh)$/i;
export const isScriptFile = (file: string) => SCRIPT_FILE.test(file);

// This is evidence selection, never a safety classification. Dynamic invocations
// need a reviewer that can inspect the workspace instead of guessing from a name.
export function reviewScriptPaths(command: string): readonly string[] | "inspect" {
  let commands: SimpleCommand[];
  try {
    commands = parse(command);
  } catch (error) {
    if (!(error instanceof Unsafe)) throw error;
    return /\b(?:node|python[\d.]*|tsx|bash|sh|zsh)\b/.test(command) ? "inspect" : [];
  }
  const paths = new Set<string>();
  let changedDirectory = false;
  for (const { words } of commands) {
    const [program, ...args] = words.map(valueOf);
    if (!program) continue;
    const name = program.split("/").at(-1)!;
    if (name === "cd" || name === "pushd" || name === "popd") changedDirectory = true;
    if (INTERPRETER.test(name)) {
      const inline = /^(?:node|tsx|ts-node)/.test(name)
        ? ["-e", "--eval", "-p", "--print"]
        : ["-c"];
      if (inline.includes(args[0] ?? "") && args[1]) continue;
      const script = args[0] === "--" ? args[1] : args[0];
      if (!script || script.startsWith("-") || !isScriptFile(script)) return "inspect";
      paths.add(script);
    } else if (isScriptFile(program)) {
      paths.add(program);
    } else if (args.some((arg) => INTERPRETER.test(arg) || isScriptFile(arg))) {
      return "inspect";
    }
  }
  return changedDirectory && paths.size > 0 ? "inspect" : [...paths];
}
