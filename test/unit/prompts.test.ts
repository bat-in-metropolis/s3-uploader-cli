/** Drives the real @inquirer/prompts prompts through in-memory streams. */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../../src/config.ts";
import { promptForBucket, promptForFilePath } from "../../src/prompts.ts";
import { InterruptedError } from "../../src/terminal.ts";
import { syntheticConfig } from "../fixtures.ts";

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

describe("promptForBucket", () => {
  const buckets: AppConfig[] = [
    { ...syntheticConfig, bucket: "example-zebra", publicAccess: "public" },
    { ...syntheticConfig, bucket: "example-apple", publicAccess: "private" },
    { ...syntheticConfig, bucket: "example.test" },
  ];
  const DOWN = "\u001b[B";

  function drive(keys: string[]) {
    const input = new PassThrough();
    const output = new PassThrough();
    let screen = "";
    output.on("data", (chunk: Buffer) => {
      screen += chunk.toString("utf8");
    });
    const result = promptForBucket(buckets, { input, output });
    keys.forEach((key, i) => setTimeout(() => input.write(key), 20 + 10 * i));
    return { result, screen: () => screen };
  }

  it("lists buckets in configuration order with their declared access", async () => {
    const { result, screen } = drive(["\r"]);
    await expect(result).resolves.toBe(buckets[0]);
    expect(screen()).toMatch(
      /example-zebra \(declared public\)[\s\S]*example-apple \(declared not public\)[\s\S]*example\.test \(access unknown\)[\s\S]*Cancel/,
    );
  });

  it("moves with the arrow keys", async () => {
    await expect(drive([DOWN, "\r"]).result).resolves.toBe(buckets[1]);
  });

  it("returns undefined for Cancel", async () => {
    await expect(
      drive([DOWN, DOWN, DOWN, "\r"]).result,
    ).resolves.toBeUndefined();
  });

  it("turns Ctrl+C into InterruptedError", async () => {
    await expect(drive(["\u0003"]).result).rejects.toBeInstanceOf(
      InterruptedError,
    );
  });
});
