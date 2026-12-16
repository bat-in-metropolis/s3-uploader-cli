/** Drives copyToClipboard with a fake spawn; the real pbcopy never runs here. */
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard } from "../../src/clipboard.ts";

class FakeChild extends EventEmitter {
  readonly written: string[] = [];
  killed = false;
  stdin: (EventEmitter & { end(text: string): void }) | null;
  constructor(withStdin = true) {
    super();
    const stdin = Object.assign(new EventEmitter(), {
      end: (text: string) => {
        this.written.push(text);
      },
    });
    this.stdin = withStdin ? stdin : null;
  }
  kill() {
    this.killed = true;
  }
}

function fakeSpawn(child: FakeChild, after?: (child: FakeChild) => void) {
  return vi.fn(() => {
    if (after) queueMicrotask(() => after(child));
    return child;
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("copyToClipboard", () => {
  it("runs pbcopy without a shell or arguments and writes the text, unchanged, to stdin", async () => {
    const child = new FakeChild();
    const spawn = fakeSpawn(child, (c) => c.emit("close", 0, null));
    const url = "https://example.s3.us-west-2.amazonaws.com/a%20b.pdf";
    await expect(copyToClipboard(url, "darwin", spawn)).resolves.toEqual({
      status: "copied",
    });
    // By absolute path: a pbcopy earlier on PATH never receives the URL.
    expect(spawn).toHaveBeenCalledWith("/usr/bin/pbcopy", [], {
      stdio: ["pipe", "ignore", "ignore"],
      shell: false,
    });
    expect(child.written).toEqual([url]);
  });

  it("does nothing outside macOS", async () => {
    const spawn = vi.fn();
    await expect(copyToClipboard("x", "linux", spawn)).resolves.toEqual({
      status: "unsupported",
    });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports a missing pbcopy", async () => {
    const child = new FakeChild();
    const spawn = fakeSpawn(child, (c) =>
      c.emit(
        "error",
        Object.assign(new Error("spawn pbcopy ENOENT"), { code: "ENOENT" }),
      ),
    );
    await expect(copyToClipboard("x", "darwin", spawn)).resolves.toEqual({
      status: "unavailable",
    });
  });

  it.each([
    [1, null, "exit code 1"],
    [null, "SIGTERM", "signal SIGTERM"],
  ])("reports a failed pbcopy (%s, %s)", async (code, signal, detail) => {
    const child = new FakeChild();
    const spawn = fakeSpawn(child, (c) => c.emit("close", code, signal));
    await expect(copyToClipboard("x", "darwin", spawn)).resolves.toEqual({
      status: "failed",
      detail,
    });
  });

  it("gives up and stops pbcopy after the timeout", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const result = copyToClipboard("x", "darwin", fakeSpawn(child), 3000);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(result).resolves.toEqual({
      status: "failed",
      detail: "timed out",
    });
    expect(child.killed).toBe(true);
  });

  it("survives a broken stdin pipe and reports the exit", async () => {
    const child = new FakeChild();
    const spawn = fakeSpawn(child, (c) => {
      c.stdin?.emit(
        "error",
        Object.assign(new Error("EPIPE"), { code: "EPIPE" }),
      );
      c.emit("close", 1, null);
    });
    await expect(copyToClipboard("x", "darwin", spawn)).resolves.toEqual({
      status: "failed",
      detail: "exit code 1",
    });
  });

  it("reports a spawn that throws", async () => {
    const spawn = vi.fn(() => {
      throw Object.assign(new Error("x"), { name: "SpawnError" });
    });
    await expect(copyToClipboard("x", "darwin", spawn)).resolves.toEqual({
      status: "failed",
      detail: "SpawnError",
    });
  });

  it("reports a child without stdin", async () => {
    const child = new FakeChild(false);
    await expect(
      copyToClipboard("x", "darwin", fakeSpawn(child)),
    ).resolves.toEqual({
      status: "failed",
      detail: "no input stream",
    });
    expect(child.killed).toBe(true);
  });
});
