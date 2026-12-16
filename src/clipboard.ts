/**
 * Copies text to the macOS clipboard with pbcopy. The text goes through
 * stdin, never through arguments or a shell. Never throws.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { safeErrorLabel } from "./auth.ts";

/** The system pbcopy, by absolute path, so nothing earlier on PATH receives the URL. */
export const PBCOPY = "/usr/bin/pbcopy";

export type ClipboardResult =
  | { readonly status: "copied" }
  | { readonly status: "unsupported" } // not macOS
  | { readonly status: "unavailable" } // pbcopy not found
  | { readonly status: "failed"; readonly detail: string };

interface ChildLike {
  readonly stdin: {
    on(event: "error", listener: (error: Error) => void): unknown;
    end(text: string): unknown;
  } | null;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "close",
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
  kill(): unknown;
}

type SpawnLike = (
  command: string,
  args: readonly string[],
  options: { stdio: ["pipe", "ignore", "ignore"]; shell: false },
) => ChildLike;

export const CLIPBOARD_TIMEOUT_MS = 3000;

export function copyToClipboard(
  text: string,
  platform: string = process.platform,
  spawn: SpawnLike = nodeSpawn as unknown as SpawnLike,
  timeoutMs: number = CLIPBOARD_TIMEOUT_MS,
): Promise<ClipboardResult> {
  if (platform !== "darwin") return Promise.resolve({ status: "unsupported" });
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const finish = (result: ClipboardResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(result);
    };
    let child: ChildLike;
    try {
      child = spawn(PBCOPY, [], {
        stdio: ["pipe", "ignore", "ignore"],
        shell: false,
      });
    } catch (error) {
      finish({ status: "failed", detail: safeErrorLabel(error) });
      return;
    }
    timer = setTimeout(() => {
      child.kill();
      finish({ status: "failed", detail: "timed out" });
    }, timeoutMs);
    child.once("error", (error) => {
      finish(
        (error as { code?: unknown }).code === "ENOENT"
          ? { status: "unavailable" }
          : { status: "failed", detail: safeErrorLabel(error) },
      );
    });
    child.once("close", (code, signal) => {
      finish(
        code === 0
          ? { status: "copied" }
          : {
              status: "failed",
              detail:
                code === null
                  ? `signal ${signal ?? "unknown"}`
                  : `exit code ${code}`,
            },
      );
    });
    if (child.stdin === null) {
      child.kill();
      finish({ status: "failed", detail: "no input stream" });
      return;
    }
    // An early exit of pbcopy surfaces as EPIPE here; "close" reports it.
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  });
}
