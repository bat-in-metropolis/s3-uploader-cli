/** Drives the real @inquirer/prompts prompts through in-memory streams. */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { promptForFilePath } from "../../src/prompts.ts";
import { InterruptedError } from "../../src/terminal.ts";

function type(keys: string): Promise<string> {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const result = promptForFilePath({ input, output });
  setTimeout(() => input.write(keys), 20);
  return result;
}

describe("promptForFilePath", () => {
  it.each([
    "/Users/example/Documents/report.pdf",
    "report.pdf",
    "~/Documents/Quarterly Report.pdf",
    "/tmp/Bob's and Al's \"final\".pdf",
    "/tmp/Résumé – 日本語.pdf",
    "'/tmp/quoted.pdf'",
    "/tmp/back\\slash $HOME $(x) *.pdf",
    " /tmp/outer spaces.pdf ",
  ])("returns %j exactly as entered", async (path) => {
    await expect(type(`${path}\r`)).resolves.toBe(path);
  });

  it("returns an empty string for an empty answer", async () => {
    await expect(type("\r")).resolves.toBe("");
  });

  it("turns Ctrl+C into InterruptedError", async () => {
    await expect(type("\u0003")).rejects.toBeInstanceOf(InterruptedError);
  });
});
