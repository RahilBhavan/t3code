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
    ["/usr/bin/sudo   systemctl restart nginx", ["systemctl", "restart", "nginx"]],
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
    "sudo --",
    "sudo -u postgres",
    "apt update",
    "sudoedit /etc/hosts",
    "echo sudo ls",
    "sudo ls\nsudo rm x",
    "sudo ls\u202etxt",
    "sudo\u00a0ls",
    "sudo ls; rm x",
    "sudo ls && rm x",
    "sudo ls | tee x",
    "sudo ls > x",
    "sudo cat < x",
    "sudo echo `id`",
    "sudo echo $(id)",
    'sudo echo "`id`"',
    'sudo echo "$(id)"',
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
    "sudo --login",
    "sudo -s",
    "sudo --shell ls",
    "sudo -S ls",
    "sudo --stdin ls",
    "sudo -A ls",
    "sudo --askpass ls",
    "sudo -e /etc/hosts",
    "sudo --edit /etc/hosts",
    "sudo -v",
    "sudo -k ls",
    "sudo -K",
    "sudo -Es",
    "sudo '-S' ls",
    "sudo --log",
    "sudo -p x ls",
    "sudo -- -i",
  ])("rejects %j", (command) => {
    expect(parseSimpleSudoCommand(command)).toBeNull();
  });
});

it("quotes every argument for the remote shell and keeps sudo's options before the command", () => {
  expect(formatRemoteSudoCommand(["echo", "it's", "$(id)", "--"])).toBe(
    `sudo -S -p '' -- 'echo' 'it'\\''s' '$(id)' '--'`,
  );
  expect(formatRemoteSudoCommand(["-u", "postgres", "A=1", "psql", "-l"])).toBe(
    `sudo -S -p '' '-u' 'postgres' 'A=1' -- 'psql' '-l'`,
  );
  // fish reads a backslash before the closing quote as an escape and would run the next argument.
  expect(formatRemoteSudoCommand(["echo", "a\\", "; id; #"])).toBe(
    `sudo -S -p '' -- 'echo' 'a'\\\\'' '; id; #'`,
  );
  expect(formatRemoteSudoCommand(["id"], "it's__prompt__")).toBe(
    `sudo -S -p 'it'\\''s__prompt__' -- 'id'`,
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
