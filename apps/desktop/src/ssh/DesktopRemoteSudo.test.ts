import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
const HOST = { environmentId: EnvironmentId.make("mini"), target: TARGET };
const ADDRESS = "dana@mini.local:2222";
const SAVED = { ...HOST, address: ADDRESS };
const PASSWORD = "hunter2-secret";

const encode = (value: string) => new TextEncoder().encode(value);
const decode = (value: Uint8Array) => new TextDecoder().decode(value);

const setup = Effect.fnUntraced(function* (
  options: {
    readonly approve?: boolean;
    readonly onPrompt?: () => void;
    readonly stdout?: string;
    readonly stderr?: (prompt: string, ready: string) => readonly string[];
    /** Whether the command runs until its stdin ends, rather than exiting by itself. */
    readonly readsStdin?: boolean;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const userData = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-remote-sudo-" });
  const events: string[] = [];
  const spawned: Array<{ command: string; args: readonly string[]; stdin: string[] }> = [];
  const started = yield* Deferred.make<void>();
  // What `ssh -G` answers; a test changes it to move the alias to another machine.
  const ssh = { hostname: "mini.local", route: "", resolving: Effect.void as Effect.Effect<void> };

  const spawner = ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("unexpected pipe");
      if (command.args.includes("-G")) {
        const resolved = `user dana\nhostname ${ssh.hostname}\nport 2222\n${ssh.route}`;
        yield* ssh.resolving;
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(2),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(encode(resolved)),
          stderr: Stream.empty,
          all: Stream.make(encode(resolved)),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }
      events.push("spawn");
      const stdin = command.options.stdin as {
        readonly stream: Stream.Stream<Uint8Array>;
        readonly endOnDone: boolean;
      };
      assert.isTrue(stdin.endOnDone);
      const args = command.args.map((arg) => (Redacted.isRedacted(arg) ? "<redacted>" : arg));
      const [, prompt, ready] = / '(__t3_sudo_prompt_[^']+)' '(__t3_sudo_ready_[^']+)'/u.exec(
        args.at(-1)!,
      )!;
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
          (options.stderr ?? ((asked, ready) => [asked, ready]))(prompt!, ready!).map(encode),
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
              options.onPrompt?.();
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
  return { remoteSudo, events, spawned, started, userData, ssh };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("DesktopRemoteSudo", (it) => {
  it.effect("runs over ssh after Touch ID, answering sudo's prompt once", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { remoteSudo, events, spawned, userData } = yield* setup({
        stdout: `got ${PASSWORD}\n`,
        // Split across chunks, as a pipe may deliver it.
        stderr: (prompt, ready) => [
          `lecture\n${prompt.slice(0, 9)}`,
          prompt.slice(9),
          "echo hunter2-",
          "secret\n",
          ready.slice(0, 6),
          ready.slice(6),
        ],
      });
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });

      const result = yield* remoteSudo.run({ ...HOST, command: "sudo apt-get update\n" });

      assert.deepStrictEqual(events, [
        "touch-id: run sudo apt-get update on dana@mini.local:2222",
        "decrypt",
        "spawn",
      ]);
      const ssh = spawned[0]!;
      assert.strictEqual(ssh.command, "/usr/bin/ssh");
      assert.deepStrictEqual(ssh.stdin, [`${PASSWORD}\n`]);
      assert.deepStrictEqual(ssh.args.slice(-4, -1), ["-T", "--", "dana@mini"]);
      assert.match(
        ssh.args.at(-1)!,
        /^sh -c 'sudo .*' '__t3_sudo_prompt_[0-9a-f]{32}__' '__t3_sudo_ready_[0-9a-f]{32}__' '--' 'apt-get' 'update'$/u,
      );
      assert.includeMembers(ssh.args.slice(), [
        "BatchMode=yes",
        "ForkAfterAuthentication=no",
        "SessionType=default",
        "StdinNull=no",
        "PermitLocalCommand=no",
        "ConnectTimeout=10",
        "StrictHostKeyChecking=yes",
        "2222",
        "HostName=mini.local",
        "User=dana",
        "ControlPath=none",
        "ForwardAgent=no",
        "ClearAllForwardings=yes",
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
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const result = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.strictEqual(result.status, "wrong_password");
      assert.deepStrictEqual(spawned[0]!.stdin, [`${PASSWORD}\n`]);
    }),
  );

  it.effect("never sends the password to a prompt printed after the command starts", () =>
    Effect.gen(function* () {
      const { remoteSudo, spawned } = yield* setup({
        // sudo needed no password; the command prints the prompt itself, in the same chunk or later.
        stderr: (prompt, ready) => [`${ready}${prompt}`, prompt, "done\n"],
      });
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const result = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.deepInclude(result, { status: "completed", exitCode: 3, stderr: "done\n" });
      assert.deepStrictEqual(spawned[0]!.stdin, []);
    }),
  );

  it.effect("drops a password cut off by the output limit", () =>
    Effect.gen(function* () {
      const { remoteSudo } = yield* setup({
        stdout: `${"x".repeat(200_000 - 7)}${PASSWORD}`,
      });
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const result = yield* remoteSudo.run({ ...HOST, command: "sudo cat big" });
      assert.match(result.stdout, /^x+\n\[truncated\]$/u);
    }),
  );

  it.effect("never decrypts or runs ssh when Touch ID is cancelled", () =>
    Effect.gen(function* () {
      const { remoteSudo, events, spawned } = yield* setup({ approve: false });
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const result = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.strictEqual(result.status, "cancelled");
      assert.deepStrictEqual(events, ["touch-id: run sudo ls on dana@mini.local:2222"]);
      assert.deepStrictEqual(spawned, []);
    }),
  );

  it.effect("checks the command again before asking for Touch ID", () =>
    Effect.gen(function* () {
      const { remoteSudo, events } = yield* setup();
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      for (const command of ["sudo ls; rm x", "sudo -s", "rm x"]) {
        assert.strictEqual((yield* remoteSudo.run({ ...HOST, command })).status, "error");
      }
      assert.deepStrictEqual(events, []);
    }),
  );

  it.effect("uses a password only for its own environment and forgets a removed one", () =>
    Effect.gen(function* () {
      const { remoteSudo, events } = yield* setup();
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      // Another environment's server can advertise this host as its own.
      const other = { ...HOST, environmentId: EnvironmentId.make("other") };

      const refused = yield* remoteSudo.run({ ...other, command: "sudo ls" });
      assert.strictEqual(refused.status, "not_configured");
      assert.isFalse(yield* remoteSudo.removeCredential(other.environmentId));
      assert.isTrue((yield* remoteSudo.getStatus(HOST)).hasSavedPassword);
      assert.isTrue(yield* remoteSudo.removeCredential(HOST.environmentId));
      const forgotten = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.strictEqual(forgotten.status, "not_configured");
      assert.deepStrictEqual(events, []);
    }),
  );

  it.effect("does not claim a damaged file was cleared and drops obsolete routes on save", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { remoteSudo, userData } = yield* setup();
      const file = `${userData}/remote-sudo-credentials.json`;
      yield* fs.writeFileString(file, "{");
      const result = yield* Effect.result(remoteSudo.removeCredential(HOST.environmentId));
      assert.strictEqual(result._tag, "Failure");
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          version: 1,
          credentials: { old: { destination: "synthetic-proxy-route", encryptedPassword: "old" } },
        }),
      );
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      assert.notInclude(yield* fs.readFileString(file), "synthetic-proxy-route");
      assert.isTrue((yield* remoteSudo.getStatus(HOST)).hasSavedPassword);
    }),
  );

  it.effect("hides proxy secrets and rejects relabelled credentials", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { remoteSudo, userData, ssh, spawned, events } = yield* setup();
      const file = `${userData}/remote-sudo-credentials.json`;
      ssh.route = "proxycommand proxy --token synthetic-proxy-token\n";
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const original = yield* fileSystem.readFileString(file);
      assert.notInclude(original, "synthetic-proxy-token");
      const other = { ...HOST, environmentId: EnvironmentId.make("other") };
      yield* fileSystem.writeFileString(file, original.replace('"mini"', '"other"'));
      const renamed = yield* remoteSudo.run({ ...other, command: "sudo ls" });
      assert.strictEqual(renamed.status, "not_configured");

      ssh.route = "";
      yield* fileSystem.writeFileString(file, original);
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const updated = yield* fileSystem.readFileString(file);
      const destination = /"destination":"[0-9a-f]{64}"/u;
      yield* fileSystem.writeFileString(
        file,
        original.replace(destination, updated.match(destination)![0]),
      );
      const redirected = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.strictEqual(redirected.status, "not_configured");
      assert.lengthOf(
        events.filter((event) => event === "decrypt"),
        2,
      );
      assert.deepStrictEqual(spawned, []);
    }),
  );

  it.effect("keeps the password when the alias now leads to another machine", () =>
    Effect.gen(function* () {
      const { remoteSudo, events, spawned, ssh } = yield* setup();
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      ssh.route = "proxyjump other-bastion\n";
      const rerouted = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.strictEqual(rerouted.status, "not_configured");
      assert.isTrue((yield* remoteSudo.getStatus(HOST)).hasOutdatedPassword);
      ssh.route = "";
      const renamed = { ...HOST, target: { ...TARGET, alias: "mini-2" } };
      const aliased = yield* remoteSudo.run({ ...renamed, command: "sudo ls" });
      assert.strictEqual(aliased.status, "not_configured");
      ssh.hostname = "elsewhere.local";

      const result = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.deepInclude(result, {
        status: "not_configured",
        address: "dana@elsewhere.local:2222",
      });
      const saved = yield* remoteSudo
        .saveCredential({ ...SAVED, password: PASSWORD })
        .pipe(Effect.flip);
      assert.strictEqual(saved._tag, "DesktopRemoteSudoAddressChangedError");
      assert.deepStrictEqual(events, []);
      assert.deepStrictEqual(spawned, []);
    }),
  );

  it.effect("rechecks the route before decrypting if SSH settings changed during Touch ID", () =>
    Effect.gen(function* () {
      const { remoteSudo, events, ssh } = yield* setup({
        onPrompt: () => {
          ssh.route = "hostkeyalias another-host\n";
        },
      });
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const result = yield* remoteSudo.run({ ...HOST, command: "sudo ls" });
      assert.strictEqual(result.status, "error");
      assert.deepStrictEqual(events, ["touch-id: run sudo ls on dana@mini.local:2222"]);
    }),
  );

  it.effect("does not bring a password back when its environment is removed during a save", () =>
    Effect.gen(function* () {
      const { remoteSudo, ssh } = yield* setup();
      const resolving = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      ssh.resolving = Deferred.succeed(resolving, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
      );
      const save = yield* remoteSudo
        .saveCredential({ ...SAVED, password: PASSWORD })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(resolving);
      const remove = yield* remoteSudo
        .removeCredential(HOST.environmentId)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      ssh.resolving = Effect.void;
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(save);
      yield* Fiber.join(remove);
      assert.isFalse((yield* remoteSudo.getStatus(HOST)).hasSavedPassword);
    }),
  );

  it.effect("does not start a command again while it is still running", () =>
    Effect.gen(function* () {
      const { remoteSudo, spawned, started } = yield* setup({ stderr: () => [] });
      yield* remoteSudo.saveCredential({ ...SAVED, password: PASSWORD });
      const run = remoteSudo.run({ ...HOST, command: "sudo tee /etc/motd" });
      const first = yield* run.pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      assert.strictEqual((yield* run).status, "error");
      assert.strictEqual(spawned.length, 1);
      yield* TestClock.adjust("60 seconds");
      assert.deepInclude(yield* Fiber.join(first), { status: "error", exitCode: null });
      assert.deepStrictEqual(spawned[0]!.stdin, []);
    }),
  );

  it.effect("refuses a password that would spill past sudo's one line", () =>
    Effect.gen(function* () {
      const { remoteSudo } = yield* setup();
      const error = yield* remoteSudo
        .saveCredential({ ...SAVED, password: `${PASSWORD}\nid` })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "DesktopRemoteSudoInvalidPasswordError");
      assert.notInclude(error.message, PASSWORD);
    }),
  );
});
