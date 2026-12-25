import { useAtomValue } from "@effect/atom-react";
import { lazy, Suspense, useEffect } from "react";

import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";
import { closeRemoteSudoDialog, useRemoteSudoRequest } from "../remoteSudo";
import { mcpAppDialogRequestAtom } from "./mcp/useInAnotherAppDialogStore";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);
const LazyUseInAnotherAppDialog = lazy(() =>
  import("./mcp/UseInAnotherAppDialog").then((module) => ({
    default: module.UseInAnotherAppDialog,
  })),
);
const LazyRemoteSudoDialog = lazy(() =>
  import("./desktop/RemoteSudoDialog").then((module) => ({ default: module.RemoteSudoDialog })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

/** Hosted at the root: a chat row unmounts when it scrolls away, and would drop a running command. */
export function RemoteSudoDialogHost() {
  const request = useRemoteSudoRequest((state) => state.request);
  if (request === null) return null;
  const close = () => closeRemoteSudoDialog(request);
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyRemoteSudoDialog request={request} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}

/** Hosted once at the root, so Cmd-K and Settings can open it from anywhere. */
export function UseInAnotherAppDialogHost() {
  const request = useAtomValue(mcpAppDialogRequestAtom);
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyUseInAnotherAppDialog requested={request.environmentId} />
    </Suspense>
  );
}
