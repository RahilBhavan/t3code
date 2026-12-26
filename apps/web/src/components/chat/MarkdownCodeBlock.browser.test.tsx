import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Suspense } from "react";
import { expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";

import { render, stubGlobal } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import { openRemoteSudoDialog } from "../../remoteSudo";
import { RemoteSudoDialogHost } from "../LazyRootDialogs";
import { MarkdownCodeBlock, SuspenseShikiCodeBlock } from "./MarkdownCodeBlock";

it("copies a fenced command without the fence's closing newline", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <MarkdownCodeBlock
      code={"sudo pacman -S patchelf\n"}
      language="bash"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>sudo pacman -S patchelf</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("sudo pacman -S patchelf"));
});

it("offers Touch ID for a plain sudo command and runs it after a one-step setup", async () => {
  await ensureClientSettingsHydrated();
  const target = { alias: "mini", hostname: "mini.local", username: null, port: null };
  const environmentId = EnvironmentId.make("mini");
  const address = "dana@mini.local";
  const calls: unknown[] = [];
  using _bridge = stubGlobal("desktopBridge", {
    getRemoteSudoStatus: async () => ({
      supported: true,
      canPromptTouchId: true,
      encryptionAvailable: true,
      hasSavedPassword: false,
      address,
    }),
    saveRemoteSudoCredential: async (input: unknown) => {
      calls.push(["save", input]);
      return { saved: true };
    },
    runRemoteSudoCommand: async (input: { command: string }) => {
      calls.push(["run", input]);
      const rejected = calls.length === 2;
      if (rejected) return { status: "wrong_password", stdout: "", stderr: "", exitCode: 1 };
      return {
        status: "completed",
        command: input.command,
        exitCode: 0,
        stdout: "all up to date",
        stderr: "",
        durationMs: 5,
      };
    },
  });
  const block = (command: string) => (
    <>
      <MarkdownCodeBlock
        code={`${command}\n`}
        language="bash"
        fenceTitle={null}
        theme="light"
        isStreaming={false}
        onRunShellCommand={() => undefined}
        onRunSudoCommand={(sudo) =>
          openRemoteSudoDialog({ environmentId, label: "Mac mini", target }, sudo)
        }
      >
        <pre>{command}</pre>
      </MarkdownCodeBlock>
      <RemoteSudoDialogHost />
    </>
  );
  await using screen = await render(block("sudo ls | tee out"), { router: false }); // Reads no route state.
  const button = screen.getByRole("button", { name: "Run with Touch ID" });
  await expect.element(screen.getByRole("button", { name: "Run in terminal" })).toBeVisible();
  await expect.element(button).not.toBeInTheDocument();

  await screen.rerender(block("sudo apt update"));
  await button.click();
  await userEvent.type(page.getByLabelText("Sudo password"), "hunter2");
  await page.getByRole("button", { name: "Save & Continue with Touch ID" }).click();

  await vi.waitFor(() =>
    expect(page.getByRole("alert").element().textContent).toContain("sudo did not accept"),
  );
  expect(page.getByRole("button", { name: "Remove saved password" }).elements()).toHaveLength(1);
  await userEvent.type(page.getByLabelText("Sudo password"), "hunter3");
  await page.getByRole("button", { name: "Save & Continue with Touch ID" }).click();

  await expect.element(page.getByText("Exit 0")).toBeVisible();
  await expect.element(page.getByText("all up to date")).toBeVisible();
  expect(calls).toEqual([
    ["save", { environmentId, target, address, password: "hunter2" }],
    ["run", { environmentId, target, command: "sudo apt update" }],
    ["save", { environmentId, target, address, password: "hunter3" }],
    ["run", { environmentId, target, command: "sudo apt update" }],
  ]);
});

it("keeps line breaks and completed lines' DOM while streaming", async () => {
  const block = (code: string) => (
    <Suspense>
      <SuspenseShikiCodeBlock
        // oxlint-disable-next-line shadcn/no-unknown-classes -- the Markdown fence class that names the language
        className="language-ts"
        code={code}
        themeName="pierre-light"
        isStreaming
      />
    </Suspense>
  );
  await using screen = await render(block("const a = 1;\nconst b = 2;"), { router: false });
  const code = () => screen.container.querySelector(".chat-markdown-shiki code");
  await vi.waitFor(() => expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;"));
  const firstLine = code()?.querySelector(".line");

  await screen.rerender(block("const a = 1;\nconst b = 2;\nconst c = 3;"));
  expect(code()?.textContent).toBe("const a = 1;\nconst b = 2;\nconst c = 3;");
  expect(code()?.querySelector(".line")).toBe(firstLine);
});
