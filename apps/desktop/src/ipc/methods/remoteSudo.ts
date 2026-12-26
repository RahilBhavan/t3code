import {
  DesktopRemoteSudoHostSchema,
  DesktopRemoteSudoRemoveResultSchema,
  DesktopRemoteSudoRunInputSchema,
  DesktopRemoteSudoRunResultSchema,
  DesktopRemoteSudoSaveInputSchema,
  DesktopRemoteSudoSaveResultSchema,
  DesktopRemoteSudoStatusSchema,
} from "@t3tools/contracts/ipc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as DesktopRemoteSudo from "../../ssh/DesktopRemoteSudo.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getRemoteSudoStatus = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_REMOTE_SUDO_STATUS_CHANNEL,
  payload: DesktopRemoteSudoHostSchema,
  result: DesktopRemoteSudoStatusSchema,
  handler: Effect.fn("desktop.ipc.remoteSudo.getStatus")(function* (host) {
    const remoteSudo = yield* DesktopRemoteSudo.DesktopRemoteSudo;
    return yield* remoteSudo.getStatus(host);
  }),
});

export const saveRemoteSudoCredential = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SAVE_REMOTE_SUDO_CREDENTIAL_CHANNEL,
  payload: DesktopRemoteSudoSaveInputSchema,
  result: DesktopRemoteSudoSaveResultSchema,
  handler: Effect.fn("desktop.ipc.remoteSudo.saveCredential")(function* (input) {
    const remoteSudo = yield* DesktopRemoteSudo.DesktopRemoteSudo;
    yield* remoteSudo.saveCredential(input);
    return { saved: true as const };
  }),
});

export const removeRemoteSudoCredential = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REMOVE_REMOTE_SUDO_CREDENTIAL_CHANNEL,
  payload: EnvironmentId,
  result: DesktopRemoteSudoRemoveResultSchema,
  handler: Effect.fn("desktop.ipc.remoteSudo.removeCredential")(function* (environmentId) {
    const remoteSudo = yield* DesktopRemoteSudo.DesktopRemoteSudo;
    return { removed: yield* remoteSudo.removeCredential(environmentId) };
  }),
});

export const runRemoteSudoCommand = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RUN_REMOTE_SUDO_COMMAND_CHANNEL,
  payload: DesktopRemoteSudoRunInputSchema,
  result: DesktopRemoteSudoRunResultSchema,
  handler: Effect.fn("desktop.ipc.remoteSudo.runCommand")(function* (input) {
    const remoteSudo = yield* DesktopRemoteSudo.DesktopRemoteSudo;
    return yield* remoteSudo.run(input);
  }),
});
