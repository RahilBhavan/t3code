import type {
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
  scrubSecretFromOutput,
} from "@t3tools/shared/remoteSudo";
import { baseSshArgs, buildSshHostSpecEffect } from "@t3tools/ssh/command";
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
// Without a prompt by now, sudo needed no password and the command may be waiting for stdin to end.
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

export class DesktopRemoteSudo extends Context.Service<
  DesktopRemoteSudo,
  {
    readonly getStatus: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<DesktopRemoteSudoStatus, DesktopRemoteSudoStore.DesktopRemoteSudoStoreError>;
    readonly saveCredential: (
      input: DesktopRemoteSudoSaveInput,
    ) => Effect.Effect<
      void,
      | DesktopRemoteSudoInvalidPasswordError
      | DesktopRemoteSudoStore.DesktopRemoteSudoStoreError
      | DesktopRemoteSudoStore.DesktopRemoteSudoEncryptionUnavailableError
    >;
    readonly removeCredential: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<boolean, DesktopRemoteSudoStore.DesktopRemoteSudoStoreError>;
    readonly run: (input: DesktopRemoteSudoRunInput) => Effect.Effect<DesktopRemoteSudoRunResult>;
  }
>()("@t3tools/desktop/ssh/DesktopRemoteSudo") {}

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

/** Runs `onFound` once, when `needle` has arrived. It may be split across chunks. */
const onFirst = <E>(
  stream: Stream.Stream<string, E>,
  needle: string,
  onFound: Effect.Effect<unknown>,
) => {
  let recent = "";
  let found = false;
  return stream.pipe(
    Stream.tap((chunk) => {
      if (found) return Effect.void;
      recent += chunk;
      found = recent.includes(needle);
      recent = recent.slice(1 - needle.length);
      return found ? onFound : Effect.void;
    }),
  );
};

function safeOutput(output: CapturedOutput, password: string, promptSentinel: string): string {
  const scrubbed = scrubSecretFromOutput(output.text.replaceAll(promptSentinel, ""), password);
  if (!output.truncated) return scrubbed;
  // The cut can fall inside the password or the sentinel, which the scrub would then miss.
  const unsafe = Math.max(password.length, promptSentinel.length);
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

  const runOverSsh = Effect.fn("desktop.remoteSudo.runOverSsh")(
    function* (
      target: DesktopSshEnvironmentTarget,
      args: readonly string[],
      password: Redacted.Redacted<string>,
      promptSentinel: string,
      stdout: CapturedOutput,
      stderr: CapturedOutput,
    ) {
      const hostSpec = yield* buildSshHostSpecEffect(target);
      // Whether sudo asked for the password. An unread one would be the command's to read.
      const prompted = yield* Deferred.make<boolean>();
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
            ...baseSshArgs(target, { batchMode: "yes" }),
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
            formatRemoteSudoCommand(args, promptSentinel),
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
          capture(
            onFirst(
              child.stderr.pipe(Stream.decodeText()),
              promptSentinel,
              Deferred.succeed(prompted, true),
            ),
            stderr,
          ),
          child.exitCode.pipe(
            Effect.map(Number),
            Effect.ensuring(Deferred.succeed(prompted, false)),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return exitCode;
    },
    Effect.scoped,
    Effect.timeoutOption(RUN_TIMEOUT),
  );

  const run = Effect.fn("desktop.remoteSudo.run")(function* ({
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

    return yield* Effect.gen(function* () {
      if (!(yield* store.hasCredential(target))) return yield* finish({ status: "not_configured" });

      const host = target.alias.trim() || target.hostname;
      const targetLabel = target.username ? `${target.username}@${host}` : host;
      const approved = yield* touchId.prompt(
        m(msg`run ${{ command: displayCommand }} on ${{ target: targetLabel }}`),
      );
      if (!approved) return yield* finish({ status: "cancelled" });

      const password = yield* store.readCredential(target);
      if (Option.isNone(password)) {
        return yield* finish({
          status: "not_configured",
          error: m(msg("The saved password can no longer be read. Enter it again.")),
        });
      }

      const stdout: CapturedOutput = { text: "", truncated: false };
      const stderr: CapturedOutput = { text: "", truncated: false };
      const promptSentinel = `__t3_sudo_prompt_${Hex.encode(yield* random.randomBytes(16))}__`;
      const exitCode = yield* runOverSsh(
        target,
        args,
        password.value,
        promptSentinel,
        stdout,
        stderr,
      ).pipe(Effect.result);
      const secret = Redacted.value(password.value);
      const output = {
        stdout: safeOutput(stdout, secret, promptSentinel),
        stderr: safeOutput(stderr, secret, promptSentinel),
      };
      if (exitCode._tag === "Failure") {
        return yield* finish({
          status: "error",
          ...output,
          error: m(msg("SSH could not run the command.")),
        });
      }
      if (Option.isNone(exitCode.success)) {
        return yield* finish({
          status: "error",
          ...output,
          error: m(
            msg("T3 Code stopped waiting for the command. It may still be running on the host."),
          ),
        });
      }
      // sudo asks again only after it rejects the first answer.
      const rejected = exitCode.success.value !== 0 && stderr.text.split(promptSentinel).length > 2;
      return yield* finish({
        status: rejected ? "wrong_password" : "completed",
        ...output,
        exitCode: exitCode.success.value,
      });
    }).pipe(
      Effect.catchTags({
        DesktopRemoteSudoStoreError: (error) => finish({ status: "error", error: error.message }),
      }),
    );
  });

  return DesktopRemoteSudo.of({
    getStatus: Effect.fn("desktop.remoteSudo.getStatus")(function* (target) {
      const availability = yield* readAvailability();
      return {
        ...availability,
        hasSavedPassword: availability.supported && (yield* store.hasCredential(target)),
      };
    }),
    saveCredential: Effect.fn("desktop.remoteSudo.saveCredential")(function* ({
      target,
      password,
    }) {
      // sudo reads one line, so the rest of a longer password would reach the command's stdin.
      if (password.length === 0 || /[\r\n\0]/u.test(password)) {
        return yield* new DesktopRemoteSudoInvalidPasswordError();
      }
      yield* store.saveCredential(target, Redacted.make(password));
    }),
    removeCredential: store.removeCredential,
    run,
  });
});

export const layer = Layer.effect(DesktopRemoteSudo, make);
