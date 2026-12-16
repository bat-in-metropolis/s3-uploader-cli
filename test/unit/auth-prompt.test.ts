/** Drives the real @inquirer/prompts confirm prompt through in-memory streams. */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { confirmSsoLogin } from "../../src/auth.ts";
import { InterruptedError } from "../../src/terminal.ts";

function answer(keys: string): Promise<boolean> {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const result = confirmSsoLogin(
    'Run "aws sso login --profile example-sso" now?',
    {
      input,
      output,
    },
  );
  setTimeout(() => input.write(keys), 20);
  return result;
}

describe("confirmSsoLogin", () => {
  it("defaults to No when Enter is pressed", async () => {
    await expect(answer("\r")).resolves.toBe(false);
  });

  it("accepts an explicit yes", async () => {
    await expect(answer("y\r")).resolves.toBe(true);
  });

  it("treats an explicit no as No", async () => {
    await expect(answer("n\r")).resolves.toBe(false);
  });

  it("turns Ctrl+C into InterruptedError", async () => {
    await expect(answer("\u0003")).rejects.toBeInstanceOf(InterruptedError);
  });
});
