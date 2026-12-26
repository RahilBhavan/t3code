import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export const remoteSudoBridge = () => {
  const bridge = window.desktopBridge;
  return bridge?.runRemoteSudoCommand !== undefined && bridge.getClientPlatform() === "darwin"
    ? bridge
    : undefined;
};

/** Removing an environment leaves no screen that could remove its saved password. */
export async function forgetRemoteSudoPassword(environmentId: EnvironmentId) {
  await settlePromise(async () => remoteSudoBridge()?.removeRemoteSudoCredential?.(environmentId));
}
