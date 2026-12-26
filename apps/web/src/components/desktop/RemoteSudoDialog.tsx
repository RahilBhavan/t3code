import { RegistryContext } from "@effect/atom-react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { DesktopRemoteSudoRunResult } from "@t3tools/contracts/ipc";
import { formatDisplaySudoCommand, parseSimpleSudoCommand } from "@t3tools/shared/remoteSudo";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, FingerprintIcon } from "lucide-react";
import { use, useId, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  isRemoteSudoRequestOpen,
  remoteSudoHostAtom,
  sameRemoteSudoHost,
  type RemoteSudoRequest,
} from "../../remoteSudo";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";

function CommandResult({ result }: { readonly result: DesktopRemoteSudoRunResult }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const output = [result.stdout, result.stderr]
    .map((text) => text.trimEnd())
    .filter((text) => text.length > 0)
    .join("\n");
  return (
    <div className="space-y-2">
      <div className="flex min-h-7 items-center justify-between gap-2">
        {result.exitCode === null ? (
          <span />
        ) : (
          <Badge variant={result.exitCode === 0 ? "success" : "error"}>
            {gt`Exit ${{ code: String(result.exitCode) }}`}
          </Badge>
        )}
        {output.length > 0 ? (
          <Button size="xs" variant="outline" onClick={() => copyToClipboard(output)}>
            {isCopied ? <CheckIcon /> : <CopyIcon />}
            {isCopied ? gt`Copied` : gt`Copy output`}
          </Button>
        ) : null}
      </div>
      {output.length > 0 ? (
        <pre
          dir="ltr"
          className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs"
        >
          {output}
        </pre>
      ) : (
        <p className="text-sm text-muted-foreground">
          <T>The command printed no output.</T>
        </p>
      )}
    </div>
  );
}

export function RemoteSudoDialog({
  request,
  onClose,
}: {
  readonly request: RemoteSudoRequest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const registry = use(RegistryContext);
  const { host, command } = request;
  const { environmentId, target } = host;
  const args = command === null ? null : parseSimpleSudoCommand(command);
  const status = use(request.status);
  const [address, setAddress] = useState(status?.address);
  const [hasPassword, setHasPassword] = useState(status?.hasSavedPassword === true);
  const [hasOutdated, setHasOutdated] = useState(status?.hasOutdatedPassword === true);
  const [replacing, setReplacing] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"saving" | "removing" | "running" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DesktopRemoteSudoRunResult | null>(null);
  const formId = useId();
  const passwordId = useId();

  const unavailable =
    status === null
      ? gt`T3 Code could not check Touch ID on this Mac.`
      : status.supported &&
          status.canPromptTouchId &&
          status.encryptionAvailable &&
          address !== undefined
        ? null
        : (status.reason ?? gt`Touch ID is not available on this Mac.`);
  const settingUp = unavailable === null && (!hasPassword || replacing);

  // The dialog outlives its chat row. Recheck the route at each IPC boundary, including
  // between saving the password and asking for Touch ID.
  const stillCurrent = () => {
    if (!isRemoteSudoRequestOpen(request)) return false;
    if (sameRemoteSudoHost(host, registry.get(remoteSudoHostAtom(environmentId)))) return true;
    onClose();
    return false;
  };

  const run = async (sudoCommand: string) => {
    if (!stillCurrent()) return;
    setBusy("running");
    setError(null);
    setResult(null);
    const ran = await settlePromise(async () =>
      window.desktopBridge?.runRemoteSudoCommand?.({
        environmentId,
        target,
        command: sudoCommand,
      }),
    );
    setBusy(null);
    const next = AsyncResult.isSuccess(ran) ? ran.value : undefined;
    if (next === undefined) {
      setError(gt`The command could not run.`);
      return;
    }
    if (next.status === "not_configured") {
      setHasPassword(false);
      setAddress(next.address ?? address);
      // An error here means a password is still saved, but can no longer be used.
      setHasOutdated(next.error !== undefined);
    }
    if (next.status === "wrong_password") {
      setReplacing(true);
      setError(
        gt`sudo asked again. Check your password or use the terminal for multi-factor authentication.`,
      );
    } else if (next.status === "cancelled") setError(gt`Touch ID was cancelled. Nothing ran.`);
    else if (next.status !== "completed") setError(next.error ?? null);
    if (next.status === "completed" || next.stdout !== "" || next.stderr !== "") setResult(next);
  };

  const save = async () => {
    if (!stillCurrent()) return;
    setPassword("");
    setBusy("saving");
    setError(null);
    const saved = await settlePromise(async () =>
      window.desktopBridge?.saveRemoteSudoCredential?.({
        environmentId,
        target,
        address: address ?? "",
        password,
      }),
    );
    setBusy(null);
    if (!AsyncResult.isSuccess(saved) || saved.value?.saved !== true) {
      setError(gt`The password could not be saved.`);
      return;
    }
    setHasPassword(true);
    setHasOutdated(false);
    setReplacing(false);
    if (command !== null) await run(command);
  };

  const remove = async () => {
    if (!stillCurrent()) return;
    setPassword("");
    setBusy("removing");
    setError(null);
    const removed = await settlePromise(async () =>
      window.desktopBridge?.removeRemoteSudoCredential?.(environmentId),
    );
    setBusy(null);
    if (!AsyncResult.isSuccess(removed) || removed.value === undefined) {
      setError(gt`The password could not be removed.`);
      return;
    }
    setHasPassword(false);
    setHasOutdated(false);
    setResult(null);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {command === null || settingUp
              ? gt`Touch ID for sudo`
              : result !== null
                ? host.label
                : gt`Run on ${{ host: host.label }}?`}
          </DialogTitle>
          {settingUp ? (
            <DialogDescription>
              <T>
                This Mac encrypts the sudo password for <Var>{host.label}</Var> with Keychain. After
                you approve a command, T3 sends the password over SSH if sudo asks. Only use this
                with a host and agents you trust. Programs running under your remote account can
                read the password in transit on the host.
              </T>
            </DialogDescription>
          ) : command === null && hasPassword ? (
            <DialogDescription>
              <T>
                The sudo password for <Var>{host.label}</Var> is saved on this Mac.
              </T>
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <p dir="ltr" className="font-mono text-xs text-muted-foreground">
              {address}
            </p>
            {command === null ? null : (
              <div className="space-y-2">
                <pre
                  dir="ltr"
                  className="max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-md border bg-muted/40 px-3 py-2 font-mono text-sm"
                >
                  {args === null ? command : formatDisplaySudoCommand(args)}
                </pre>
                {result !== null ? null : (
                  <p className="text-xs text-muted-foreground">
                    <T>Runs in your home folder on the host, not in the project folder.</T>
                  </p>
                )}
              </div>
            )}
            {settingUp ? (
              <form
                id={formId}
                className="grid gap-1.5"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (password.length > 0 && busy === null) void save();
                }}
              >
                <Label htmlFor={passwordId}>
                  <T>Sudo password</T>
                </Label>
                <Input
                  id={passwordId}
                  type="password"
                  autoComplete="off"
                  autoFocus
                  disabled={busy !== null}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
              </form>
            ) : null}
            {busy === "running" ? (
              <p className="text-sm text-muted-foreground">
                <T>
                  Approve with Touch ID. Once the command starts, it keeps running if you close this
                  window.
                </T>
              </p>
            ) : null}
            {(unavailable ?? error) ? (
              <p role="alert" className="text-sm text-destructive">
                {unavailable ?? error}
              </p>
            ) : null}
            {result === null ? null : <CommandResult result={result} />}
          </div>
        </DialogPanel>
        <DialogFooter>
          {hasPassword || hasOutdated ? (
            <div className="sm:me-auto">
              <Button variant="ghost-destructive" disabled={busy !== null} onClick={remove}>
                <T>Remove saved password</T>
              </Button>
            </div>
          ) : null}
          <Button variant="outline" onClick={onClose}>
            {result === null ? gt`Cancel` : gt({ context: "button, closes the dialog" })`Close`}
          </Button>
          {settingUp ? (
            <Button type="submit" form={formId} disabled={busy !== null || password.length === 0}>
              {command === null ? gt`Save password` : gt`Save & Continue with Touch ID`}
            </Button>
          ) : unavailable !== null ? null : command === null ? (
            <Button disabled={busy !== null} onClick={() => setReplacing(true)}>
              <T>Replace password</T>
            </Button>
          ) : result === null ? (
            <Button disabled={busy !== null} onClick={() => void run(command)}>
              {busy === "running" ? <Spinner /> : <FingerprintIcon />}
              {busy === "running" ? gt`Running…` : gt`Use Touch ID`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
