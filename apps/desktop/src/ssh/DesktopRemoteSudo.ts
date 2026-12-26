// oxlint-disable-next-line effecttsgo/node-builtin-import -- Hash the SSH route synchronously before it reaches the credential file.
import * as NodeCrypto from "node:crypto";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopRemoteSudoHost,
  DesktopRemoteSudoRunInput,
  DesktopRemoteSudoRunResult,
  DesktopRemoteSudoSaveInput,
  DesktopRemoteSudoStatus,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  formatDisplaySudoCommand,
  formatRemoteSudoCommand,
  parseSimpleSudoCommand,
  type RemoteSudoMarkers,
  scrubSecretFromOutput,
} from "@t3tools/shared/remoteSudo";
import { buildSshHostSpecEffect, parseSshResolveOutput } from "@t3tools/ssh/command";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { msg } from "gt-i18n";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronTouchId from "../electron/ElectronTouchId.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopRemoteSudoStore from "./DesktopRemoteSudoStore.ts";

const SSH_PATH = "/usr/bin/ssh";
// Package upgrades take minutes; past this the app stops waiting for an answer.
const RUN_TIMEOUT = "15 minutes";
// Close stdin if authentication stalls. Never answer a late prompt.
const PROMPT_TIMEOUT = "60 seconds";
const MAX_OUTPUT_CHARS = 200_000;

export class DesktopRemoteSudoInvalidPasswordError extends Schema.TaggedError<DesktopRemoteSudoInvalidPasswordError>()(
  "DesktopRemoteSudoInvalidPasswordError",
  {},
) {
  override get message(): string {
    return "The sudo password must be a single line and cannot be empty.";
  }
}

export class DesktopRemoteSudoAddressChangedError extends Schema.TaggedError<DesktopRemoteSudoAddressChangedError>()(
  "DesktopRemoteSudoAddressChangedError",
  {},
) {
  override get message(): string {
    return "SSH no longer connects to the address the sudo password was entered for.";
  }
}

export class DesktopRemoteSudo extends Context.Service<
  DesktopRemoteSudo,
  {
    readonly getStatus: (
      host: DesktopRemoteSudoHost,
    ) => Effect.Effect<DesktopRemoteSudoStatus, DesktopRemoteSudoStore.DesktopRemoteSudoStoreError>;
    readonly saveCredential: (
      input: DesktopRemoteSudoSaveInput,
    ) => Effect.Effect<
      void,
      | DesktopRemoteSudoInvalidPasswordError
      | DesktopRemoteSudoAddressChangedError
      | DesktopRemoteSudoStore.DesktopRemoteSudoStoreError
      | DesktopRemoteSudoStore.DesktopRemoteSudoEncryptionUnavailableError
    >;
    readonly removeCredential: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean, DesktopRemoteSudoStore.DesktopRemoteSudoStoreError>;
    readonly run: (input: DesktopRemoteSudoRunInput) => Effect.Effect<DesktopRemoteSudoRunResult>;
  }
>()("@t3tools/desktop/ssh/DesktopRemoteSudo") {}

interface Endpoint {
  readonly hostname: string;
  readonly username: string;
  readonly port: number;
  /** The alias and settings that can lead the same address to another machine. */
  readonly route: string;
}

// Behind another jump host, or checked under another key alias, one address is another machine.
const ROUTE_SETTING =
  /^(?:proxyjump|proxycommand|hostkeyalias|userknownhostsfile|globalknownhostsfile|knownhostscommand) /u;

const formatAddress = ({ hostname, username, port }: Endpoint) => {
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  return `${username}@${host}${port === 22 ? "" : `:${port}`}`;
};

// ProxyCommand and KnownHostsCommand can contain secrets. Persist only the route digest.
const formatDestination = ({ hostname, username, port, route }: Endpoint) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([hostname, username, port, route]))
    .digest("hex");

interface CapturedOutput {
  text: string;
  truncated: boolean;
}

const capture = <E>(stream: Stream.Stream<string, E>, output: CapturedOutput) =>
  stream.pipe(
    // Keeps draining past the cap, or a full pipe would block the remote command.
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        const room = MAX_OUTPUT_CHARS - output.text.length;
        output.text += chunk.slice(0, room);
        output.truncated ||= chunk.length > room;
      }),
    ),
  );

function safeOutput(
  output: CapturedOutput,
  password: string,
  { prompt, ready }: RemoteSudoMarkers,
): string {
  const scrubbed = scrubSecretFromOutput(
    output.text.replaceAll(prompt, "").replaceAll(ready, ""),
    password,
  );
  if (!output.truncated) return scrubbed;
  // The cut can fall inside the password or a marker, which the scrub would then miss.
  const unsafe = Math.max(password.length, prompt.length, ready.length);
  return `${scrubbed.slice(0, Math.max(0, scrubbed.length - unsafe))}\n[truncated]`;
}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const store = yield* DesktopRemoteSudoStore.DesktopRemoteSudoStore;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const touchId = yield* ElectronTouchId.ElectronTouchId;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;

  const readAvailability = Effect.fn("desktop.remoteSudo.readAvailability")(function* () {
    const supported = platform === "darwin";
    const canPromptTouchId = supported && (yield* touchId.canPrompt);
    const encryptionAvailable =
      supported &&
      (yield* safeStorage.isEncryptionAvailable.pipe(Effect.orElseSucceed(() => false)));
    const reason = !supported
      ? m(msg("Touch ID for sudo needs T3 Code on a Mac."))
      : !canPromptTouchId
        ? m(
            msg(
              "Touch ID is not available on this Mac right now. Check that a fingerprint is set up in System Settings and that the sensor is reachable.",
            ),
          )
        : !encryptionAvailable
          ? m(msg("T3 Code cannot reach the macOS Keychain, so it cannot protect a password."))
          : undefined;
    return {
      supported,
      canPromptTouchId,
      encryptionAvailable,
      ...(reason === undefined ? {} : { reason }),
    };
  });

  // An alias can come from a remote server or change in ~/.ssh/config, so what ssh makes of it now,
  // not the alias, decides which password may be used.
  const resolveEndpoint = Effect.fn("desktop.remoteSudo.resolveEndpoint")(
    function* (target: DesktopSshEnvironmentTarget) {
      const hostSpec = yield* buildSshHostSpecEffect(target);
      const port = target.port === null ? [] : ["-p", String(target.port)];
      const output = yield* spawner.string(
        ChildProcess.make(SSH_PATH, ["-G", ...port, "--", hostSpec], { extendEnv: true }),
      );
      const resolved = parseSshResolveOutput("", output);
      return resolved.hostname === "" || resolved.username === null || resolved.port === null
        ? Option.none<Endpoint>()
        : Option.some<Endpoint>({
            hostname: resolved.hostname,
            username: resolved.username,
            port: resolved.port,
            // `%n` in a setting stands for the alias, and ssh -G does not always expand it.
            route: [
              hostSpec,
              ...output.split(/\r?\n/u).filter((line) => ROUTE_SETTING.test(line)),
            ].join("\n"),
          });
    },
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => Option.none<Endpoint>()),
  );

  const runOverSsh = Effect.fn("desktop.remoteSudo.runOverSsh")(
    function* (
      target: DesktopSshEnvironmentTarget,
      endpoint: Endpoint,
      args: readonly string[],
      password: Redacted.Redacted<string>,
      markers: RemoteSudoMarkers,
      stdout: CapturedOutput,
      stderr: CapturedOutput,
    ) {
      const hostSpec = yield* buildSshHostSpecEffect(target);
      // Track the handshake even if a large login banner fills the output buffer.
      const prompted = yield* Deferred.make<boolean>();
      let ready = false;
      let prompts = 0;
      let tail = "";
      const observe = (chunk: string): Effect.Effect<unknown> => {
        if (ready) return Effect.void;
        const text = tail + chunk;
        ready = text.includes(markers.ready);
        if (ready) return Deferred.succeed(prompted, false);
        const first = text.indexOf(markers.prompt);
        // Retain a partial marker across chunks, but never count a complete one twice.
        tail = text.slice(1 - Math.max(markers.prompt.length, markers.ready.length));
        if (first === -1) return Effect.void;
        prompts += text.indexOf(markers.prompt, first + markers.prompt.length) === -1 ? 1 : 2;
        return Deferred.succeed(prompted, prompts === 1);
      };
      const stdin = Deferred.await(prompted).pipe(
        Effect.timeoutOrElse({
          duration: PROMPT_TIMEOUT,
          orElse: () => Effect.succeed(false),
        }),
        Effect.map((send) =>
          send
            ? Stream.make(new TextEncoder().encode(`${Redacted.value(password)}\n`))
            : Stream.empty,
        ),
        Stream.unwrap,
      );
      // `runSshCommand` logs a failed command's output, which could hold an echoed password.
      const child = yield* spawner.spawn(
        ChildProcess.make(
          SSH_PATH,
          [
            // The alias still selects keys and jump hosts; these pin it to the approved address.
            "-o",
            // ssh expands `%` here, which an IPv6 zone contains.
            `HostName=${endpoint.hostname.replaceAll("%", "%%")}`,
            "-o",
            `User=${endpoint.username}`,
            "-p",
            String(endpoint.port),
            // A shared connection skips the host key check and may lead somewhere else.
            "-o",
            "ControlMaster=no",
            "-o",
            "ControlPath=none",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "ForwardX11=no",
            "-o",
            "BatchMode=yes",
            // Host defaults must not detach the child or replace our command or stdin.
            "-o",
            "ForkAfterAuthentication=no",
            "-o",
            "SessionType=default",
            "-o",
            "StdinNull=no",
            "-o",
            "PermitLocalCommand=no",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "RemoteCommand=none",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            // Never send the password to a host whose key is new or changed.
            "-o",
            "StrictHostKeyChecking=yes",
            "-T",
            "--",
            hostSpec,
            formatRemoteSudoCommand(args, markers),
          ],
          {
            extendEnv: true,
            forceKillAfter: "1 second",
            stdin: { stream: stdin, endOnDone: true },
          },
        ),
      );
      const [, , exitCode] = yield* Effect.all(
        [
          capture(child.stdout.pipe(Stream.decodeText()), stdout),
          capture(child.stderr.pipe(Stream.decodeText(), Stream.tap(observe)), stderr),
          child.exitCode.pipe(
            Effect.map(Number),
            Effect.ensuring(Deferred.succeed(prompted, false)),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode, ready, prompts };
    },
    Effect.scoped,
    Effect.timeoutOption(RUN_TIMEOUT),
  );

  // A save still asking ssh for the address must not finish after its environment was removed.
  const credentialLock = yield* Semaphore.make(1);
  // Reopening the dialog must not start a command that is still running.
  const running = new Set<string>();

  const run = Effect.fn("desktop.remoteSudo.run")(function* ({
    environmentId,
    target,
    command,
  }: DesktopRemoteSudoRunInput) {
    const args = parseSimpleSudoCommand(command);
    const displayCommand = args === null ? command : formatDisplaySudoCommand(args);
    const startedAt = yield* Clock.currentTimeMillis;
    const finish = Effect.fnUntraced(function* (
      result: Partial<DesktopRemoteSudoRunResult> & Pick<DesktopRemoteSudoRunResult, "status">,
    ) {
      return {
        command: displayCommand,
        exitCode: null,
        stdout: "",
        stderr: "",
        durationMs: (yield* Clock.currentTimeMillis) - startedAt,
        ...result,
      };
    });

    if (args === null) {
      return yield* finish({
        status: "error",
        error: m(msg("Only a single plain sudo command can run with Touch ID.")),
      });
    }
    const { reason } = yield* readAvailability();
    if (reason !== undefined) return yield* finish({ status: "unavailable", error: reason });

    const runKey = `${environmentId}\n${displayCommand}`;
    if (running.has(runKey)) {
      return yield* finish({
        status: "error",
        error: m(msg("This command is already running on the host.")),
      });
    }
    running.add(runKey);
    return yield* Effect.gen(function* () {
      const endpoint = Option.getOrUndefined(yield* resolveEndpoint(target));
      if (endpoint === undefined) {
        return yield* finish({
          status: "error",
          error: m(msg("SSH could not find the address of this host.")),
        });
      }
      const address = formatAddress(endpoint);
      const destination = formatDestination(endpoint);
      const savedDestination = yield* store.savedDestination(environmentId);
      if (savedDestination === undefined)
        return yield* finish({ status: "not_configured", address });
      if (savedDestination !== destination) {
        return yield* finish({
          status: "not_configured",
          address,
          error: m(msg("The address of this host changed. Enter its sudo password again.")),
        });
      }
      const approved = yield* touchId.prompt(
        m(msg`run ${{ command: displayCommand }} on ${{ target: address }}`),
      );
      if (!approved) return yield* finish({ status: "cancelled" });

      // The fingerprint prompt can stay open while SSH settings change. A pinned hostname
      // alone cannot prevent a different proxy or host key alias from redirecting the login.
      const current = yield* resolveEndpoint(target);
      if (Option.isNone(current) || formatDestination(current.value) !== destination) {
        return yield* finish({
          status: "error",
          error: m(msg("The address of this host changed. Enter its sudo password again.")),
        });
      }
      const password = yield* store.readCredential(environmentId, destination);
      if (Option.isNone(password)) {
        return yield* finish({
          status: "not_configured",
          error: m(msg("The saved password can no longer be read. Enter it again.")),
        });
      }

      const stdout: CapturedOutput = { text: "", truncated: false };
      const stderr: CapturedOutput = { text: "", truncated: false };
      const markers: RemoteSudoMarkers = {
        prompt: `__t3_sudo_prompt_${Hex.encode(yield* random.randomBytes(16))}__`,
        ready: `__t3_sudo_ready_${Hex.encode(yield* random.randomBytes(16))}__`,
      };
      const runResult = yield* runOverSsh(
        target,
        endpoint,
        args,
        password.value,
        markers,
        stdout,
        stderr,
      ).pipe(Effect.result);
      const secret = Redacted.value(password.value);
      const output = {
        stdout: safeOutput(stdout, secret, markers),
        stderr: safeOutput(stderr, secret, markers),
      };
      if (runResult._tag === "Failure") {
        return yield* finish({
          status: "error",
          ...output,
          error: m(msg("SSH could not run the command.")),
        });
      }
      if (Option.isNone(runResult.success)) {
        return yield* finish({
          status: "error",
          ...output,
          error: m(
            msg("T3 Code stopped waiting for the command. It may still be running on the host."),
          ),
        });
      }
      const { exitCode, ready, prompts } = runResult.success.value;
      // SSH can exit successfully without running our wrapper (e.g. a forced command).
      // Another prompt may also mean MFA. Never retry or discard the credential.
      if (!ready) {
        return yield* finish({
          status: prompts > 1 ? "wrong_password" : "error",
          error: m(msg("SSH could not run the command.")),
          ...output,
        });
      }
      return yield* finish({ status: "completed", ...output, exitCode });
    }).pipe(
      Effect.catchTags({
        DesktopRemoteSudoStoreError: (error) => finish({ status: "error", error: error.message }),
      }),
      Effect.ensuring(Effect.sync(() => running.delete(runKey))),
    );
  });

  return DesktopRemoteSudo.of({
    getStatus: Effect.fn("desktop.remoteSudo.getStatus")(function* ({ environmentId, target }) {
      const availability = yield* readAvailability();
      if (!availability.supported) return { ...availability, hasSavedPassword: false };
      const savedDestination = yield* store.savedDestination(environmentId);
      const endpoint = Option.getOrUndefined(yield* resolveEndpoint(target));
      if (endpoint === undefined) {
        return {
          ...availability,
          hasSavedPassword: false,
          hasOutdatedPassword: savedDestination !== undefined,
          reason: m(msg("SSH could not find the address of this host.")),
        };
      }
      const address = formatAddress(endpoint);
      const destination = formatDestination(endpoint);
      return {
        ...availability,
        address,
        hasSavedPassword: savedDestination === destination,
        hasOutdatedPassword: savedDestination !== undefined && savedDestination !== destination,
      };
    }),
    saveCredential: Effect.fn("desktop.remoteSudo.saveCredential")(
      function* ({ environmentId, target, address, password }) {
        // sudo reads one line, so the rest of a longer password would reach the command's stdin.
        if (password.length === 0 || /[\r\n\0]/u.test(password)) {
          return yield* new DesktopRemoteSudoInvalidPasswordError();
        }
        const endpoint = yield* resolveEndpoint(target);
        if (Option.isNone(endpoint) || formatAddress(endpoint.value) !== address) {
          return yield* new DesktopRemoteSudoAddressChangedError();
        }
        yield* store.saveCredential(
          environmentId,
          formatDestination(endpoint.value),
          Redacted.make(password),
        );
      },
      (effect) => credentialLock.withPermit(effect),
    ),
    removeCredential: Effect.fn("desktop.remoteSudo.removeCredential")(
      (environmentId) => store.removeCredential(environmentId),
      (effect) => credentialLock.withPermit(effect),
    ),
    run,
  });
});

export const layer = Layer.effect(DesktopRemoteSudo, make);
