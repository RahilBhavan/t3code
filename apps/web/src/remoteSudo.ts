import { useAtomValue } from "@effect/atom-react";
import { connectionRoutes, type ConnectionRoute } from "@t3tools/client-runtime/connection";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopRemoteSudoHost,
  DesktopRemoteSudoStatus,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { create } from "zustand";

import { randomUUID } from "./lib/utils";
import { firstSshTarget, remoteOpenResolutionAtom, type RemoteOpenState } from "./remoteOpen";
import { environmentPresentations } from "./state/presentation";

export interface RemoteSudoHost extends DesktopRemoteSudoHost {
  readonly label: string;
}

export interface RemoteSudoRequest {
  readonly key: string;
  readonly host: RemoteSudoHost;
  /** Null when opened from Settings to manage the saved password. */
  readonly command: string | null;
  /** Null when the desktop app could not report it. */
  readonly status: Promise<DesktopRemoteSudoStatus | null>;
}

const remoteSudoBridge = () => {
  const bridge = window.desktopBridge;
  return bridge?.runRemoteSudoCommand !== undefined && bridge.getClientPlatform() === "darwin"
    ? bridge
    : undefined;
};

const sameHost = (left: RemoteSudoHost, right: RemoteSudoHost) =>
  left.label === right.label &&
  left.target.alias === right.target.alias &&
  left.target.hostname === right.target.hostname &&
  left.target.username === right.target.username &&
  left.target.port === right.target.port;

/** An environment paired over Tailscale or the LAN has no SSH route, but its server advertises one. */
export function resolveRemoteSudoTarget(
  routes: ReadonlyArray<ConnectionRoute>,
  openState: RemoteOpenState,
): DesktopSshEnvironmentTarget | null {
  if (openState.mode !== "remote-links") return null;
  const { host, username } = openState.host;
  return (
    firstSshTarget(routes) ?? {
      alias: host,
      hostname: host,
      username: username ?? null,
      port: null,
    }
  );
}

// Config pushes recreate presentations; an equal host must not re-render every code block.
const remoteSudoHostAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): RemoteSudoHost | null => {
    if (remoteSudoBridge() === undefined) return null;
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation === null) return null;
    const target = resolveRemoteSudoTarget(
      connectionRoutes(presentation.entry),
      get(remoteOpenResolutionAtom(environmentId)).state,
    );
    if (target === null) return null;
    const next = {
      environmentId,
      label: presentation.entry.target.label,
      target,
    };
    const previous = get.self<RemoteSudoHost | null>();
    return previous._tag === "Some" && previous.value !== null && sameHost(previous.value, next)
      ? previous.value
      : next;
  }).pipe(Atom.withLabel(`remote-sudo-host:${environmentId}`)),
);
const NO_REMOTE_SUDO_HOST_ATOM = Atom.make<RemoteSudoHost | null>(null);

/** The environment's SSH host when this Mac can approve sudo on it with Touch ID. */
export function useRemoteSudoHost(environmentId: EnvironmentId | null): RemoteSudoHost | null {
  return useAtomValue(
    environmentId === null ? NO_REMOTE_SUDO_HOST_ATOM : remoteSudoHostAtom(environmentId),
  );
}

export const useRemoteSudoRequest = create<{ request: RemoteSudoRequest | null }>(() => ({
  request: null,
}));

export function openRemoteSudoDialog(host: RemoteSudoHost, command: string | null = null) {
  const status = settlePromise(async () =>
    window.desktopBridge?.getRemoteSudoStatus?.({
      environmentId: host.environmentId,
      target: host.target,
    }),
  ).then((result) => (AsyncResult.isSuccess(result) ? (result.value ?? null) : null));
  useRemoteSudoRequest.setState({ request: { key: randomUUID(), host, command, status } });
}

export const isRemoteSudoRequestOpen = (request: RemoteSudoRequest) =>
  useRemoteSudoRequest.getState().request === request;

export function closeRemoteSudoDialog(request: RemoteSudoRequest) {
  if (isRemoteSudoRequestOpen(request)) {
    useRemoteSudoRequest.setState({ request: null });
  }
}

/** Removing an environment leaves no screen that could remove its saved password. */
export async function forgetRemoteSudoPassword(environmentId: EnvironmentId) {
  await settlePromise(async () => remoteSudoBridge()?.removeRemoteSudoCredential?.(environmentId));
}
