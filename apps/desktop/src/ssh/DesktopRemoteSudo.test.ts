import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopAppIdentity from "../app/DesktopAppIdentity.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronTouchId from "../electron/ElectronTouchId.ts";
import * as DesktopRemoteSudo from "./DesktopRemoteSudo.ts";
import * as DesktopRemoteSudoStore from "./DesktopRemoteSudoStore.ts";

const TARGET = { alias: "mini", hostname: "mini.local", username: "dana", port: 2222 };
const PASSWORD = "hunter2-secret";

const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: Uint8Array) => new TextDecoder().decode(value);

const setup = Effect.fnUntraced(function* (
  options: {
    readonly approve?: boolean;
    readonly stdout?: string;
    readonly stderr?: (promptSentinel: string) => readonly string[];
    /** Whether the command runs until its stdin ends, rather than exiting by itself. */
    readonly readsStdin?: boolean;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const userData = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-remote-sudo-" });
  const events: string[] = [];
  const spawned: Array<{ command: string; args: readonly string[]; stdin: string[] }> = [];
  const started = yield* Deferred.make<void>();

  const spawner = ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("unexpected pipe");
      events.push("spawn");
      const stdin = command.options.stdin as {
        readonly stream: Stream.Stream<Uint8Array>;
        readonly endOnDone: boolean;
      };
      assert.isTrue(stdin.endOnDone);
      const args = command.args.map((arg) => (Redacted.isRedacted(arg) ? "<redacted>" : arg));
      const promptSentinel = /-p '([^']+)'/u.exec(args.at(-1)!)![1]!;
      const written: string[] = [];
      spawned.push({ command: command.command, args, stdin: written });
      const stdinEnd = yield* stdin.stream.pipe(
        Stream.runForEach((chunk) => Effect.sync(() => written.push(decode(chunk)))),
        Effect.forkScoped,
      );
      yield* Deferred.succeed(started, undefined);
      const exitCode = (
        options.readsStdin === false ? Effect.void : Effect.asVoid(Fiber.await(stdinEnd))
      ).pipe(Effect.as(ChildProcessSpawner.ExitCode(3)));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(3) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(encode(options.stdout ?? "")),
        stderr: Stream.fromIterable(
          (options.stderr ?? ((prompt) => [prompt]))(promptSentinel).map(encode),
        ),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const layer = DesktopRemoteSudo.layer.pipe(
    Layer.provide(DesktopRemoteSudoStore.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, "darwin"),
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(DesktopAppIdentity.DesktopAppIdentity, {
          configure: Effect.void,
          resolveUserDataPath: Effect.succeed(userData),
        }),
        Layer.succeed(ElectronTouchId.ElectronTouchId, {
          canPrompt: Effect.succeed(true),
          prompt: (reason) =>
            Effect.sync(() => {
              events.push(`touch-id: ${reason}`);
              return options.approve ?? true;
            }),
        }),
        Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
          selectedStorageBackend: Effect.succeedNone,
          isEncryptionAvailable: Effect.succeed(true),
          encryptString: (value) =>
            Effect.succeed(encode(`locked:${value.split("").reverse().join("")}`)),
          decryptString: (value) =>
            Effect.sync(() => {
              events.push("decrypt");
              return decode(value).slice("locked:".length).split("").reverse().join("");
            }),
        }),
      ),
    ),
  );
  const remoteSudo = yield* Effect.service(DesktopRemoteSudo.DesktopRemoteSudo).pipe(
    Effect.provide(layer),
  );
  return { remoteSudo, events, spawned, started, userData };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("DesktopRemoteSudo", (it) => {
  it.effect("runs over ssh after Touch ID, answering sudo's prompt once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { remoteSudo, events, spawned, userData } = yield* setup({
        stdout: `got ${PASSWORD}\n`,
        // Split across chunks, as a pipe may deliver it.
        stderr: (prompt) => [
          `lecture\n${prompt.slice(0, 9)}`,
          prompt.slice(9),
          "echo hunter2-",
          "secret\n",
        ],
      });
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });

      const result = yield* remoteSudo.run({ target: TARGET, command: "sudo apt-get update\n" });

      assert.deepStrictEqual(events, [
        "touch-id: run sudo apt-get update on dana@mini",
        "decrypt",
        "spawn",
      ]);
      const ssh = spawned[0]!;
      assert.strictEqual(ssh.command, "/usr/bin/ssh");
      assert.deepStrictEqual(ssh.stdin, [`${PASSWORD}\n`]);
      assert.deepStrictEqual(ssh.args.slice(-4, -1), ["-T", "--", "dana@mini"]);
      assert.match(
        ssh.args.at(-1)!,
        /^sudo -S -p '__t3_sudo_prompt_[0-9a-f]{32}__' -- 'apt-get' 'update'$/u,
      );
      assert.includeMembers(ssh.args.slice(), [
        "BatchMode=yes",
        "ConnectTimeout=10",
        "StrictHostKeyChecking=yes",
        "2222",
      ]);
      assert.notInclude(ssh.args.join(" "), PASSWORD);
      assert.deepInclude(result, {
        status: "completed",
        command: "sudo apt-get update",
        exitCode: 3,
        stdout: "got [REDACTED]\n",
        stderr: "lecture\necho [REDACTED]\n",
      });
      for (const file of yield* fileSystem.readDirectory(userData)) {
        const path = `${userData}/${file}`;
        assert.notInclude(yield* fileSystem.readFileString(path), PASSWORD);
        assert.strictEqual((yield* fileSystem.stat(path)).mode & 0o777, 0o600);
      }
    }),
  );

  it.effect("reports a wrong password when sudo asks again, and sends it only once", () =>
    Effect.gen(function* () {
      const { remoteSudo, spawned } = yield* setup({
        stderr: (prompt) => [prompt, `Sorry, try again.\n${prompt}`],
      });
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      const result = yield* remoteSudo.run({ target: TARGET, command: "sudo ls" });
      assert.strictEqual(result.status, "wrong_password");
      assert.deepStrictEqual(spawned[0]!.stdin, [`${PASSWORD}\n`]);
    }),
  );

  it.effect("never sends the password when sudo exits without asking for it", () =>
    Effect.gen(function* () {
      const { remoteSudo, spawned } = yield* setup({
        readsStdin: false,
        stdout: "done\n",
        stderr: () => ["__t3_sudo_prompt_not_this_run__\n"],
      });
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      const result = yield* remoteSudo.run({ target: TARGET, command: "sudo ls" });
      assert.deepInclude(result, {
        status: "completed",
        exitCode: 3,
        stdout: "done\n",
        stderr: "__t3_sudo_prompt_not_this_run__\n",
      });
      assert.deepStrictEqual(spawned[0]!.stdin, []);
    }),
  );

  it.effect("ends stdin without the password when a command waits on it unprompted", () =>
    Effect.gen(function* () {
      const { remoteSudo, spawned, started } = yield* setup({ stderr: () => [] });
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      const run = yield* remoteSudo
        .run({ target: TARGET, command: "sudo tee /etc/motd" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust("60 seconds");
      assert.strictEqual((yield* Fiber.join(run)).status, "completed");
      assert.deepStrictEqual(spawned[0]!.stdin, []);
    }),
  );

  it.effect("drops a password cut off by the output limit", () =>
    Effect.gen(function* () {
      const { remoteSudo } = yield* setup({
        stdout: `${"x".repeat(200_000 - 7)}${PASSWORD}`,
      });
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      const result = yield* remoteSudo.run({ target: TARGET, command: "sudo cat big" });
      assert.match(result.stdout, /^x+\n\[truncated\]$/u);
    }),
  );

  it.effect("never decrypts or runs ssh when Touch ID is cancelled", () =>
    Effect.gen(function* () {
      const { remoteSudo, events, spawned } = yield* setup({ approve: false });
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      const result = yield* remoteSudo.run({ target: TARGET, command: "sudo ls" });
      assert.strictEqual(result.status, "cancelled");
      assert.deepStrictEqual(events, ["touch-id: run sudo ls on dana@mini"]);
      assert.deepStrictEqual(spawned, []);
    }),
  );

  it.effect("checks the command again before asking for Touch ID", () =>
    Effect.gen(function* () {
      const { remoteSudo, events } = yield* setup();
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      for (const command of ["sudo ls; rm x", "sudo -s", "rm x"]) {
        assert.strictEqual((yield* remoteSudo.run({ target: TARGET, command })).status, "error");
      }
      assert.deepStrictEqual(events, []);
    }),
  );

  it.effect("keeps each host's password separate and forgets a removed one", () =>
    Effect.gen(function* () {
      const { remoteSudo, events } = yield* setup();
      yield* remoteSudo.saveCredential({ target: TARGET, password: PASSWORD });
      const other = { ...TARGET, hostname: "other.local" };
      const run = (target: typeof TARGET) => remoteSudo.run({ target, command: "sudo ls" });

      assert.strictEqual((yield* run(other)).status, "not_configured");
      assert.isTrue((yield* remoteSudo.getStatus(TARGET)).hasSavedPassword);
      assert.isTrue(yield* remoteSudo.removeCredential(TARGET));
      assert.isFalse(yield* remoteSudo.removeCredential(TARGET));
      assert.isFalse((yield* remoteSudo.getStatus(TARGET)).hasSavedPassword);
      assert.strictEqual((yield* run(TARGET)).status, "not_configured");
      assert.deepStrictEqual(events, []);
    }),
  );

  it.effect("refuses a password that would spill past sudo's one line", () =>
    Effect.gen(function* () {
      const { remoteSudo } = yield* setup();
      const error = yield* remoteSudo
        .saveCredential({ target: TARGET, password: `${PASSWORD}\nid` })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "DesktopRemoteSudoInvalidPasswordError");
      assert.notInclude(error.message, PASSWORD);
    }),
  );
});
