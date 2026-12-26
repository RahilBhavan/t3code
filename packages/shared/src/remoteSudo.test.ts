import { describe, expect, it } from "vite-plus/test";

import {
  formatDisplaySudoCommand,
  formatRemoteSudoCommand,
  parseSimpleSudoCommand,
  scrubSecretFromOutput,
} from "./remoteSudo.ts";

describe("parseSimpleSudoCommand", () => {
  it.each([
    ["sudo apt-get update\n", ["apt-get", "update"]],
    ["sudo   systemctl restart nginx", ["systemctl", "restart", "nginx"]],
    [`sudo sh -c 'echo "a; b" > /etc/x'`, ["sh", "-c", 'echo "a; b" > /etc/x']],
    [`sudo echo "it's \\"\\$5\\"" a\\ b ''`, ["echo", `it's "$5"`, "a b", ""]],
    ["sudo find /tmp -exec ls {} +", ["find", "/tmp", "-exec", "ls", "{}", "+"]],
    ["sudo -Hu postgres psql -l", ["-Hu", "postgres", "psql", "-l"]],
    ["sudo DEBIAN_FRONTEND=noninteractive apt -y -s x", undefined],
    ["sudo -E -- ls -i", ["-E", "ls", "-i"]],
  ])("parses %s", (command, args) => {
    expect(parseSimpleSudoCommand(command)).toEqual(args ?? command.split(" ").slice(1));
  });

  it.each([
    "",
    "sudo",
    "sudo -u postgres",
    "apt update",
    "/usr/bin/sudo ls",
    "sudoedit /etc/hosts",
    "echo sudo ls",
    "sudo ls\nsudo rm x",
    "sudo ls\u202etxt",
    "sudo\u00a0ls",
    "sudo ls; rm x",
    "sudo ls | tee x",
    "sudo ls > x",
    "sudo echo `id`",
    'sudo echo "`id`"',
    'sudo echo "$HOME"',
    "sudo echo $HOME",
    "sudo rm /tmp/*",
    "sudo ls ~/x",
    "sudo cp x{,.bak}",
    "sudo ls # list",
    "sudo echo 'open",
    'sudo echo "open',
    "sudo ls \\",
    "sudo -i",
    "sudo -s",
    "sudo -S ls",
    "sudo -A ls",
    "sudo -e /etc/hosts",
    "sudo -v",
    "sudo -k ls",
    "sudo -Es",
    "sudo '-S' ls",
    "sudo --log",
    "sudo -p x ls",
    "sudo -- -i",
    "sudo -- ''",
    "sudo echo path\u034f",
    "sudo echo path\ud800",
    `sudo echo ${"x".repeat(4096)}`,
  ])("rejects %j", (command) => {
    expect(parseSimpleSudoCommand(command)).toBeNull();
  });
});

it("reads the password before the command starts, and quotes every argument", () => {
  const markers = { prompt: "P", ready: "R" };
  expect(() => formatRemoteSudoCommand(["-i"], markers)).toThrow();
  const script = `sh -c 'sudo -S -p "$0" -v || exit; exec </dev/null; printf %s "$1" >&2; shift; sudo -n "$@"; exit $?' 'P' 'R'`;
  expect(formatRemoteSudoCommand(["echo", "it's", "$(id)", "--"], markers)).toBe(
    `${script} '--' 'echo' 'it'\\''s' '$(id)' '--'`,
  );
  expect(formatRemoteSudoCommand(["-u", "postgres", "A=1", "psql", "-l"], markers)).toBe(
    `${script} '-u' 'postgres' 'A=1' '--' 'psql' '-l'`,
  );
  // fish reads a backslash before the closing quote as an escape and would run the next argument.
  expect(formatRemoteSudoCommand(["echo", "a\\", "; id; #"], markers)).toBe(
    `${script} '--' 'echo' 'a'\\\\'' '; id; #'`,
  );
});

it("shows a command that parses back to the same arguments", () => {
  const args = ["sh", "-c", "echo it's; ls", "a\\", ""];
  expect(formatDisplaySudoCommand(["apt-get", "update"])).toBe("sudo apt-get update");
  expect(parseSimpleSudoCommand(formatDisplaySudoCommand(args))).toEqual(args);
});

it("redacts every copy of the secret literally", () => {
  expect(scrubSecretFromOutput("a.$&b a.$&b axb", "a.$&b")).toBe("[REDACTED] [REDACTED] axb");
  expect(scrubSecretFromOutput("text", "")).toBe("text");
});
