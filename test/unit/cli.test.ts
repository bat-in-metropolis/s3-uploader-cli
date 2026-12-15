import { describe, expect, it, vi } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import {
  AuthError,
  verifyIdentity,
  type VerifiedIdentity,
} from "../../src/auth.ts";
import { runCli, type CliDependencies } from "../../src/cli.ts";
import { ConfigError } from "../../src/config.ts";
import { syntheticConfig } from "../fixtures.ts";

const IDENTITY: VerifiedIdentity = {
  accountId: syntheticConfig.accountId,
  permissionSet: syntheticConfig.permissionSet,
};

async function invoke(
  args: string[],
  overrides: Partial<CliDependencies> = {},
) {
  let stdout = "";
  let stderr = "";
  const loadConfig = vi.fn(async () => ({
    path: "/home/example/.config/bb-upload/config.json",
    config: syntheticConfig,
  }));
  const authenticate = vi.fn(async () => IDENTITY);
  const code = await runCli(args, {
    writeOut: (text) => {
      stdout += text;
    },
    writeErr: (text) => {
      stderr += text;
    },
    loadConfig,
    authenticate,
    ...overrides,
  });
  return { code, stdout, stderr, loadConfig, authenticate };
}

describe("CLI arguments", () => {
  it("prints help without loading configuration or authenticating", async () => {
    const result = await invoke(["--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: bb-upload");
    expect(result.stderr).toBe("");
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
  });

  it("prints the package version without loading configuration or authenticating", async () => {
    const result = await invoke(["--version"]);
    expect({
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    }).toEqual({
      code: 0,
      stdout: manifest.version + "\n",
      stderr: "",
    });
    expect(result.loadConfig).not.toHaveBeenCalled();
    expect(result.authenticate).not.toHaveBeenCalled();
  });

  it.each([[], ["--unknown"], ["first.txt", "second.txt"]])(
    "rejects invalid invocation %j before any configuration or AWS work",
    async (...args) => {
      const result = await invoke(args);
      expect(result.code).toBe(2);
      expect(result.loadConfig).not.toHaveBeenCalled();
      expect(result.authenticate).not.toHaveBeenCalled();
    },
  );
});

describe("CLI workflow", () => {
  it("verifies the identity, prints it, and reports that upload is unavailable", async () => {
    const result = await invoke(["example document.txt"]);
    expect(result.code).toBe(1);
    expect(result.authenticate).toHaveBeenCalledWith(syntheticConfig);
    expect(result.stdout).toContain("Verified AWS identity");
    expect(result.stdout).toContain(
      `${syntheticConfig.accountId} (Example account)`,
    );
    expect(result.stdout).toContain(
      `Permission set: ${syntheticConfig.permissionSet}`,
    );
    expect(result.stdout).toContain(
      `Profile:        ${syntheticConfig.profile}`,
    );
    expect(result.stdout).not.toMatch(/Session|Role|arn:/i);
    expect(result.stderr).toBe(
      "Upload support is not available yet. No file was uploaded.\n",
    );
  });

  it("never prints the STS session name or role suffix from a real verification", async () => {
    const arn = `arn:aws:sts::${syntheticConfig.accountId}:assumed-role/AWSReservedSSO_${syntheticConfig.permissionSet}_0123456789abcdef/person@example.com`;
    const result = await invoke(["file.txt"], {
      authenticate: async (config) =>
        verifyIdentity({ account: config.accountId, arn }, config),
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Verified AWS identity");
    expect(result.stdout + result.stderr).not.toContain("person@example.com");
    expect(result.stdout + result.stderr).not.toContain("0123456789abcdef");
  });

  it("stops on configuration errors before authenticating", async () => {
    const result = await invoke(["file.txt"], {
      loadConfig: () =>
        Promise.reject(new ConfigError("Configuration file not found: /x")),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("bb-upload: Configuration file not found: /x\n");
    expect(result.authenticate).not.toHaveBeenCalled();
    expect(result.stdout).toBe("");
  });

  it("reports authentication errors and prints no identity", async () => {
    const result = await invoke(["file.txt"], {
      authenticate: () =>
        Promise.reject(
          new AuthError(
            "identity",
            "The signed-in AWS account does not match.",
          ),
        ),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      "bb-upload: The signed-in AWS account does not match.\n",
    );
    expect(result.stdout).toBe("");
  });

  it("shows only the name of unexpected errors", async () => {
    const result = await invoke(["file.txt"], {
      authenticate: () =>
        Promise.reject(
          Object.assign(new Error("synthetic-sensitive-payload"), {
            name: "WeirdError",
          }),
        ),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("bb-upload: unexpected error (WeirdError).\n");
  });

  it("resolves with exit status 1 when a dependency rejects with a non-Error", async () => {
    const result = await invoke(["file.txt"], {
      loadConfig: () => Promise.reject("not an error object"),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("bb-upload: unexpected error (Error).\n");
  });
});
