const SAFE_DISPLAY_ARG = /^[\w@%+=:,./-]+$/u;
const ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const REDACTED = "[REDACTED]";
// Bound tokenization and quoting of untrusted chat blocks on both sides of the desktop bridge.
const MAX_COMMAND_LENGTH = 4096;

// Any whitespace but a plain space can make the shown command differ from the parsed one, as can
// invisible characters and unpaired surrogates (replaced during UTF-8 encoding for SSH).
const UNSAFE_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]|[^\S ]/u;
// The remote shell would expand or act on these; the command is sent quoted, so they would run
// with another meaning than in a terminal.
const UNQUOTED_SHELL_CHARACTER = /[;&|<>`()$*?[{]/u;
const DOUBLE_QUOTED_EXPANSION = /[\w{([@*#?$!-]/u;

// Every other sudo option is refused: they open a shell, change where the password comes from,
// or manage sudo's own state.
const SUDO_FLAGS = new Set(["E", "H", "P"]);
const SUDO_VALUE_OPTIONS = new Set(["u", "g", "D"]);
const SUDO_LONG_FLAGS = new Set(["--preserve-env", "--preserve-groups", "--set-home"]);
const SUDO_LONG_VALUE_OPTIONS = new Set(["--user", "--group", "--chdir"]);

function tokenize(command: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === " ") {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end === -1) return null;
      word = (word ?? "") + command.slice(index + 1, end);
      index = end;
      continue;
    }
    if (char === '"') {
      word ??= "";
      for (index += 1; command[index] !== '"'; index += 1) {
        const quoted = command[index];
        const next = command[index + 1];
        if (quoted === undefined || quoted === "`") return null;
        if (quoted === "$" && next !== undefined && DOUBLE_QUOTED_EXPANSION.test(next)) return null;
        if (quoted === "\\" && next !== undefined && '$`"\\'.includes(next)) {
          word += next;
          index += 1;
        } else {
          word += quoted;
        }
      }
      continue;
    }
    if (char === "\\") {
      const next = command[index + 1];
      if (next === undefined) return null;
      word = (word ?? "") + next;
      index += 1;
      continue;
    }
    if (char === "{" && command[index + 1] === "}") {
      word = `${word ?? ""}{}`;
      index += 1;
      continue;
    }
    if (UNQUOTED_SHELL_CHARACTER.test(char)) return null;
    if (char === "#" && word === null) return null;
    if (char === "~" && (word === null || /[=:]$/u.test(word))) return null;
    word = (word ?? "") + char;
  }
  if (word !== null) words.push(word);
  return words;
}

/** Splits sudo's own options and environment assignments from the command they apply to. */
function splitSudoPrefix(
  args: readonly string[],
): { readonly prefix: readonly string[]; readonly command: readonly string[] } | null {
  let index = 0;
  for (; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      const command = args.slice(index + 1);
      // Only the removed `--` kept these from being read as options or assignments.
      const executable = command[0];
      if (!executable || executable.startsWith("-") || ENVIRONMENT_ASSIGNMENT.test(executable)) {
        return null;
      }
      return { prefix: args.slice(0, index), command };
    }
    if (ENVIRONMENT_ASSIGNMENT.test(arg)) continue;
    if (!arg.startsWith("-")) break;
    if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const name = equals === -1 ? arg : arg.slice(0, equals);
      if (SUDO_LONG_VALUE_OPTIONS.has(name)) {
        if (equals === -1) index += 1;
      } else if (!SUDO_LONG_FLAGS.has(name) || (equals !== -1 && name !== "--preserve-env")) {
        return null;
      }
      continue;
    }
    if (arg === "-") return null;
    for (let flag = 1; flag < arg.length; flag += 1) {
      if (SUDO_FLAGS.has(arg[flag]!)) continue;
      if (!SUDO_VALUE_OPTIONS.has(arg[flag]!)) return null;
      if (flag === arg.length - 1) index += 1;
      break;
    }
  }
  const command = args.slice(index);
  if (command.length === 0 || command[0] === "") return null;
  return { prefix: args.slice(0, index), command };
}

/**
 * Parses a single-line `sudo <cmd...>` into the arguments after `sudo`, or null when it is not a
 * plain sudo command. Anything a shell would expand is refused rather than sent literally.
 */
export function parseSimpleSudoCommand(command: string): readonly string[] | null {
  if (command.length > MAX_COMMAND_LENGTH) return null;
  const trimmed = command.trim();
  if (UNSAFE_CHARACTER.test(trimmed)) return null;
  const words = tokenize(trimmed);
  if (words === null || words[0] !== "sudo") return null;
  const split = splitSudoPrefix(words.slice(1));
  return split === null ? null : [...split.prefix, ...split.command];
}

// The remote login shell reads this. fish treats a backslash inside single quotes as an escape, so
// `'a\'` would leave the quote open there; a quote or backslash goes outside the quotes instead.
const quotePosix = (value: string) => `'${value.replace(/['\\]/gu, (char) => `'\\${char}'`)}'`;

// The first sudo runs nothing and reads the password. Then the shell drops that stdin and prints the
// ready marker, and only after it does the command start: it could print the prompt itself.
// `sh` must outlive the first sudo, because sudo remembers the sign-in by parent process.
const REMOTE_SUDO_SCRIPT =
  'sudo -S -p "$0" -v || exit; exec </dev/null; printf %s "$1" >&2; shift; sudo -n "$@"; exit $?';

export interface RemoteSudoMarkers {
  /** Printed on stderr when sudo wants the password on stdin. sudo expands `%` in it. */
  readonly prompt: string;
  /** Printed on stderr before the command starts. A prompt after it is not sudo's. */
  readonly ready: string;
}

/** The remote command line for parsed arguments. */
export function formatRemoteSudoCommand(
  args: readonly string[],
  markers: RemoteSudoMarkers,
): string {
  const split = splitSudoPrefix(args);
  if (split === null) throw new Error("Expected a parsed sudo command");
  const { prefix, command } = split;
  return [
    "sh -c",
    ...[REMOTE_SUDO_SCRIPT, markers.prompt, markers.ready, ...prefix, "--", ...command].map(
      quotePosix,
    ),
  ].join(" ");
}

export function formatDisplaySudoCommand(args: readonly string[]): string {
  return ["sudo", ...args.map((arg) => (SAFE_DISPLAY_ARG.test(arg) ? arg : quotePosix(arg)))].join(
    " ",
  );
}

export function scrubSecretFromOutput(text: string, secret: string): string {
  return secret.length === 0 ? text : text.replaceAll(secret, () => REDACTED);
}
