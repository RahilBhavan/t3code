import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Electron from "electron";

export class ElectronTouchId extends Context.Service<
  ElectronTouchId,
  {
    /** False without an enrolled fingerprint, a reachable sensor, or while Touch ID is locked out. */
    readonly canPrompt: Effect.Effect<boolean>;
    /** True only after a successful scan. Electron rejects a cancel and a failed scan alike. */
    readonly prompt: (reason: string) => Effect.Effect<boolean>;
  }
>()("@t3tools/desktop/electron/ElectronTouchId") {}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;

  return ElectronTouchId.of({
    canPrompt: Effect.sync(
      () => platform === "darwin" && Electron.systemPreferences.canPromptTouchID(),
    ),
    prompt: Effect.fn("ElectronTouchId.prompt")((reason) =>
      Effect.promise(() =>
        Electron.systemPreferences.promptTouchID(reason).then(
          () => true,
          () => false,
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(ElectronTouchId, make);
