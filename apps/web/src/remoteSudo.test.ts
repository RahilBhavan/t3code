import { SshConnectionProfile, SshConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

import type { RemoteOpenState } from "./remoteOpen";
import { resolveRemoteSudoTarget } from "./remoteSudo";
import { forgetRemoteSudoPassword } from "./remoteSudoPassword";

const environmentId = EnvironmentId.make("environment-1");
const target = { alias: "sol", hostname: "sol.local", username: null, port: 2222 };
const sshRoute = {
  target: new SshConnectionTarget({ environmentId, label: "sol", connectionId: "ssh-1" }),
  profile: Option.some(
    new SshConnectionProfile({ connectionId: "ssh-1", environmentId, label: "sol", target }),
  ),
};
const advertised: RemoteOpenState = {
  mode: "remote-links",
  host: { kind: "tailscale", host: "sol.tail1234.ts.net", username: "ada" },
};

it("prefers the SSH route, then the host the environment advertises", () => {
  expect(resolveRemoteSudoTarget([sshRoute], advertised)).toEqual(target);
  expect(resolveRemoteSudoTarget([], advertised)).toEqual({
    alias: "sol.tail1234.ts.net",
    hostname: "sol.tail1234.ts.net",
    username: "ada",
    port: null,
  });
});

it("offers nothing for this Mac or a host without SSH", () => {
  expect(resolveRemoteSudoTarget([], { mode: "local-exec" })).toBeNull();
  expect(resolveRemoteSudoTarget([], { mode: "remote-unavailable" })).toBeNull();
});

it("distinguishes an absent credential from a failed deletion before removing the environment", async () => {
  const removeRemoteSudoCredential = vi
    .fn()
    .mockResolvedValueOnce({ removed: false })
    .mockRejectedValueOnce(new Error("write failed"));
  vi.stubGlobal("window", {
    desktopBridge: {
      getClientPlatform: () => "darwin",
      runRemoteSudoCommand: vi.fn(),
      removeRemoteSudoCredential,
    },
  });
  try {
    expect(await forgetRemoteSudoPassword(environmentId)).toBe(true);
    expect(await forgetRemoteSudoPassword(environmentId)).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});
