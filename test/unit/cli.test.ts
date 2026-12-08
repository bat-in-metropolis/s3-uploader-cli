import { describe, expect, it } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import { runCli } from "../../src/cli.js";

function invoke(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = runCli(
    args,
    (text) => {
      stdout += text;
    },
    (text) => {
      stderr += text;
    },
  );
  return { code, stdout, stderr };
}

describe("foundation CLI", () => {
  it("prints help without requiring a file", () => {
    const result = invoke("--help");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: bb-upload");
    expect(result.stderr).toBe("");
  });

  it("prints the package version", () => {
    expect(invoke("--version")).toEqual({
      code: 0,
      stdout: manifest.version + "\n",
      stderr: "",
    });
  });

  it.each([[], ["--unknown"], ["first.txt", "second.txt"]])(
    "rejects invalid invocation %j",
    (...args) => {
      expect(invoke(...args).code).toBe(2);
    },
  );

  it("reports that uploads are unavailable", () => {
    const result = invoke("example document.txt");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Upload support is planned");
  });
});
