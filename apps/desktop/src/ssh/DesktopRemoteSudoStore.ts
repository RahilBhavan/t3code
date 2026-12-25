import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import { remoteStateKey } from "@t3tools/ssh/command";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopAppIdentity from "../app/DesktopAppIdentity.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";

const CredentialDocument = Schema.Struct({
  version: Schema.Literal(1),
  /** Encrypted passwords in base64, by SSH target key. */
  credentials: Schema.Record(Schema.String, Schema.String),
});
type CredentialDocument = typeof CredentialDocument.Type;
const CredentialDocumentJson = Schema.fromJsonString(CredentialDocument);
const decodeCredentialDocument = Schema.decodeEffect(CredentialDocumentJson);
const encodeCredentialDocument = Schema.encodeEffect(CredentialDocumentJson);

const EMPTY_DOCUMENT: CredentialDocument = { version: 1, credentials: {} };

export class DesktopRemoteSudoStoreError extends Schema.TaggedError<DesktopRemoteSudoStoreError>()(
  "DesktopRemoteSudoStoreError",
  {
    operation: Schema.Literals(["locate", "read", "encrypt", "write"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the saved sudo passwords on this Mac.`;
  }
}

export class DesktopRemoteSudoEncryptionUnavailableError extends Schema.TaggedError<DesktopRemoteSudoEncryptionUnavailableError>()(
  "DesktopRemoteSudoEncryptionUnavailableError",
  {},
) {
  override get message(): string {
    return "macOS Keychain encryption is unavailable, so the sudo password was not saved.";
  }
}

export class DesktopRemoteSudoStore extends Context.Service<
  DesktopRemoteSudoStore,
  {
    readonly hasCredential: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<boolean, DesktopRemoteSudoStoreError>;
    readonly saveCredential: (
      target: DesktopSshEnvironmentTarget,
      password: Redacted.Redacted<string>,
    ) => Effect.Effect<
      void,
      DesktopRemoteSudoStoreError | DesktopRemoteSudoEncryptionUnavailableError
    >;
    readonly removeCredential: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<boolean, DesktopRemoteSudoStoreError>;
    /** Main process only: no IPC method may return this. None when it no longer decrypts. */
    readonly readCredential: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, DesktopRemoteSudoStoreError>;
  }
>()("@t3tools/desktop/ssh/DesktopRemoteSudoStore") {}

const make = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const writeLock = yield* Semaphore.make(1);

  const keyFor = (target: DesktopSshEnvironmentTarget) =>
    remoteStateKey(target).pipe(Effect.provideService(Digest.Digest, digest));

  // Electron's own profile, never the T3 home: a user can place that on a shared or synced disk.
  const documentPath = appIdentity.resolveUserDataPath.pipe(
    Effect.map((directory) => path.join(directory, "remote-sudo-credentials.json")),
    Effect.mapError((cause) => new DesktopRemoteSudoStoreError({ operation: "locate", cause })),
  );

  const readDocument = Effect.fn("desktop.remoteSudoStore.readDocument")(function* () {
    const raw = yield* fileSystem.readFileString(yield* documentPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError((cause) => new DesktopRemoteSudoStoreError({ operation: "read", cause })),
    );
    if (Option.isNone(raw)) return EMPTY_DOCUMENT;
    // Passwords can be typed again, so a damaged file must not block saving new ones.
    return yield* decodeCredentialDocument(raw.value).pipe(
      Effect.catch(() =>
        Effect.logWarning("Ignored an unreadable remote sudo credential file.").pipe(
          Effect.as(EMPTY_DOCUMENT),
        ),
      ),
    );
  });

  const writeDocument = Effect.fn("desktop.remoteSudoStore.writeDocument")(function* (
    document: CredentialDocument,
  ) {
    const filePath = yield* documentPath;
    const temporaryPath = `${filePath}.tmp`;
    yield* Effect.gen(function* () {
      const encoded = yield* encodeCredentialDocument(document);
      yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
      yield* fileSystem.writeFileString(temporaryPath, `${encoded}\n`, { mode: 0o600 });
      yield* fileSystem.rename(temporaryPath, filePath);
    }).pipe(
      Effect.mapError((cause) => new DesktopRemoteSudoStoreError({ operation: "write", cause })),
    );
  });

  return DesktopRemoteSudoStore.of({
    hasCredential: Effect.fn("desktop.remoteSudoStore.hasCredential")(function* (target) {
      const { credentials } = yield* readDocument();
      return Object.hasOwn(credentials, yield* keyFor(target));
    }),
    saveCredential: Effect.fn("desktop.remoteSudoStore.saveCredential")(
      function* (target, password) {
        const encryptError = (cause: unknown) =>
          new DesktopRemoteSudoStoreError({ operation: "encrypt", cause });
        if (!(yield* safeStorage.isEncryptionAvailable.pipe(Effect.mapError(encryptError)))) {
          return yield* new DesktopRemoteSudoEncryptionUnavailableError();
        }
        const encrypted = yield* safeStorage
          .encryptString(Redacted.value(password))
          .pipe(Effect.mapError(encryptError));
        const { credentials } = yield* readDocument();
        yield* writeDocument({
          version: 1,
          credentials: { ...credentials, [yield* keyFor(target)]: Base64.encode(encrypted) },
        });
      },
      (effect) => writeLock.withPermit(effect),
    ),
    removeCredential: Effect.fn("desktop.remoteSudoStore.removeCredential")(
      function* (target) {
        const { credentials } = yield* readDocument();
        const { [yield* keyFor(target)]: removed, ...rest } = credentials;
        if (removed === undefined) return false;
        yield* writeDocument({ version: 1, credentials: rest });
        return true;
      },
      (effect) => writeLock.withPermit(effect),
    ),
    readCredential: Effect.fn("desktop.remoteSudoStore.readCredential")(function* (target) {
      const { credentials } = yield* readDocument();
      const encoded = credentials[yield* keyFor(target)];
      if (encoded === undefined) return Option.none();
      return yield* Effect.fromResult(Base64.decode(encoded)).pipe(
        Effect.flatMap((encrypted) => safeStorage.decryptString(encrypted)),
        Effect.map((password) => Redacted.make(password)),
        Effect.option,
      );
    }),
  });
});

export const layer = Layer.effect(DesktopRemoteSudoStore, make);
