/**
 * A file that disappears between lstat and open. node:fs/promises is wrapped so
 * that the removal happens at exactly that point.
 */
import {
  existsSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openLocalFile, openPromptedPath } from "../../src/local-file.ts";

const hook = vi.hoisted(() => ({
  beforeOpen: undefined as ((path: string) => void) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: (...args: Parameters<typeof actual.open>) => {
      hook.beforeOpen?.(String(args[0]));
      return actual.open(...args);
    },
  };
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bb-upload-race-"));
});

afterEach(() => {
  hook.beforeOpen = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("a literal file removed after lstat found it", () => {
  it("is not replaced by the unescaped path", async () => {
    const literal = join(dir, "a\\ b.txt");
    writeFileSync(literal, "literal");
    writeFileSync(join(dir, "a b.txt"), "another file");
    const attempts: string[] = [];
    hook.beforeOpen = (path) => {
      if (path === literal && existsSync(literal)) unlinkSync(literal);
    };

    await expect(
      openPromptedPath(literal, (path) => {
        attempts.push(path);
        return openLocalFile(path);
      }),
    ).rejects.toMatchObject({
      name: "LocalFileError",
      absent: false,
      message: expect.stringContaining("changed while it was being opened"),
    });
    expect(attempts).toEqual([literal]);
    expect(existsSync(literal)).toBe(false);
  });
});
