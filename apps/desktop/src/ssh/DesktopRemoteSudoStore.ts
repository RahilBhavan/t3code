import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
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
  /** By environment ID, so one environment can never use another's password. */
  credentials: Schema.Record(
    Schema.String,
    Schema.Struct({ destination: Schema.String, encryptedPassword: Schema.String }),
  ),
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
    /** The SSH destination the environment's password was saved for. */
    readonly savedDestination: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<string | undefined, DesktopRemoteSudoStoreError>;
    readonly saveCredential: (
      environmentId: EnvironmentId,
      destination: string,
      password: Redacted.Redacted<string>,
    ) => Effect.Effect<
      void,
      DesktopRemoteSudoStoreError | DesktopRemoteSudoEncryptionUnavailableError
    >;
    readonly removeCredential: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean, DesktopRemoteSudoStoreError>;
    /** Main process only: no IPC method may return this. None when it no longer decrypts. */
    readonly readCredential: (
      environmentId: EnvironmentId,
      destination: string,
    ) => Effect.Effect<Option.Option<Redacted.Redacted<string>>, DesktopRemoteSudoStoreError>;
  }
>()("@t3tools/desktop/ssh/DesktopRemoteSudoStore") {}

// Bind the password to its owner inside the encrypted value. Both fields outside it are
// editable, and the previous single-line password format must never match this prefix.
const credentialPrefix = (environmentId: EnvironmentId, destination: string) =>
  `${JSON.stringify([environmentId, destination])}\n`;

const make = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writeLock = yield* Semaphore.make(1);

  // Electron's own profile, never the T3 home: a user can place that on a shared or synced disk.
  const documentPath = appIdentity.resolveUserDataPath.pipe(
    Effect.map((directory) => path.join(directory, "remote-sudo-credentials.json")),
    Effect.mapError((cause) => new DesktopRemoteSudoStoreError({ operation: "locate", cause })),
  );

  const readDocument = Effect.fn("desktop.remoteSudoStore.readDocument")(function* (
    forRemoval = false,
  ) {
    const raw = yield* fileSystem.readFileString(yield* documentPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError((cause) => new DesktopRemoteSudoStoreError({ operation: "read", cause })),
    );
    if (Option.isNone(raw)) return EMPTY_DOCUMENT;
    // A damaged file can be replaced by a new save, but never report a successful
    // removal when we could not determine whether the entry was present.
    if (forRemoval) {
      return yield* decodeCredentialDocument(raw.value).pipe(
        Effect.mapError(
          () =>
            new DesktopRemoteSudoStoreError({
              operation: "read",
              cause: "Invalid credential file",
            }),
        ),
      );
    }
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
      // Older test builds stored SSH command lines here. Those passwords lack the
      // encrypted binding and cannot be reused. Drop stale entries on the next write.
      const credentials = Object.fromEntries(
        Object.entries(document.credentials).filter(([, entry]) =>
          /^[a-f0-9]{64}$/u.test(entry.destination),
        ),
      );
      const encoded = yield* encodeCredentialDocument({ ...document, credentials });
      yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
      yield* fileSystem.writeFileString(temporaryPath, `${encoded}\n`, { mode: 0o600 });
      yield* fileSystem.rename(temporaryPath, filePath);
    }).pipe(
      Effect.mapError((cause) => new DesktopRemoteSudoStoreError({ operation: "write", cause })),
    );
  });

  return DesktopRemoteSudoStore.of({
    savedDestination: Effect.fn("desktop.remoteSudoStore.savedDestination")(
      function* (environmentId) {
        return (yield* readDocument()).credentials[environmentId]?.destination;
      },
    ),
    saveCredential: Effect.fn("desktop.remoteSudoStore.saveCredential")(
      function* (environmentId, destination, password) {
        const encryptError = (cause: unknown) =>
          new DesktopRemoteSudoStoreError({ operation: "encrypt", cause });
        if (!(yield* safeStorage.isEncryptionAvailable.pipe(Effect.mapError(encryptError)))) {
          return yield* new DesktopRemoteSudoEncryptionUnavailableError();
        }
        const encrypted = yield* safeStorage
          .encryptString(credentialPrefix(environmentId, destination) + Redacted.value(password))
          .pipe(Effect.mapError(encryptError));
        const { credentials } = yield* readDocument();
        yield* writeDocument({
          version: 1,
          credentials: {
            ...credentials,
            [environmentId]: { destination, encryptedPassword: Base64.encode(encrypted) },
          },
        });
      },
      (effect) => writeLock.withPermit(effect),
    ),
    removeCredential: Effect.fn("desktop.remoteSudoStore.removeCredential")(
      function* (environmentId) {
        const { credentials } = yield* readDocument(true);
        const { [environmentId]: removed, ...rest } = credentials;
        if (removed === undefined) return false;
        yield* writeDocument({ version: 1, credentials: rest });
        return true;
      },
      (effect) => writeLock.withPermit(effect),
    ),
    readCredential: Effect.fn("desktop.remoteSudoStore.readCredential")(
      function* (environmentId, destination) {
        const { credentials } = yield* readDocument();
        const saved = credentials[environmentId];
        if (saved === undefined || saved.destination !== destination) return Option.none();
        const decrypted = yield* Effect.fromResult(Base64.decode(saved.encryptedPassword)).pipe(
          Effect.flatMap((encrypted) => safeStorage.decryptString(encrypted)),
          Effect.option,
        );
        const prefix = credentialPrefix(environmentId, destination);
        if (Option.isNone(decrypted) || !decrypted.value.startsWith(prefix)) return Option.none();
        const password = decrypted.value.slice(prefix.length);
        return password.length === 0 || /[\r\n\0]/u.test(password)
          ? Option.none()
          : Option.some(Redacted.make(password));
      },
    ),
  });
});

export const layer = Layer.effect(DesktopRemoteSudoStore, make);
