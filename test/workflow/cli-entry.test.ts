/**
 * Runs the real executable entry point (node src/cli.ts) as a child process
 * with a minimal synthetic environment: a temporary HOME, no inherited AWS_*
 * variables, the temporary HOME as working directory, and a non-interactive
 * stdin. No test here reaches AWS.
 */
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import manifest from "../../package.json" with { type: "json" };
import { syntheticConfig } from "../fixtures.ts";

const ENTRY = resolve(import.meta.dirname, "../../src/cli.ts");
const BUILT = resolve(import.meta.dirname, "../../dist/cli.js");
let home: string;
let report: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bb-upload-cli-"));
  report = join(home, "report.pdf");
  writeFileSync(report, "synthetic document\n");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function run(
  args: string[],
  extraEnv: Record<string, string> = {},
  entry: string = ENTRY,
) {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    AWS_CONFIG_FILE: join(home, ".aws", "config"),
    AWS_SHARED_CREDENTIALS_FILE: join(home, ".aws", "credentials"),
    ...extraEnv,
  };
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (done) => {
      const child = execFile(
        process.execPath,
        [entry, ...args],
        { env, cwd: home, timeout: 20_000 },
        (error, stdout, stderr) => {
          const code = error
            ? typeof error.code === "number"
              ? error.code
              : -1
            : 0;
          done({ code, stdout, stderr });
        },
      );
      child.stdin?.end();
    },
  );
}

function writeAppConfig(dir: string, config: unknown) {
  mkdirSync(join(dir, "bb-upload"), { recursive: true });
  writeFileSync(join(dir, "bb-upload", "config.json"), JSON.stringify(config));
}

// The built file is what a global install runs. Skipped until `pnpm build`.
describe.skipIf(!existsSync(BUILT))("built entry point (dist/cli.js)", () => {
  it("is executable and prints the version and help", async () => {
    expect(statSync(BUILT).mode & 0o111).not.toBe(0);
    expect(
      readFileSync(BUILT, "utf8").startsWith("#!/usr/bin/env node\n"),
    ).toBe(true);
    const version = await run(["--version"], {}, BUILT);
    expect(version).toEqual({
      code: 0,
      stdout: `${manifest.version}\n`,
      stderr: "",
    });
    const help = await run(["--help"], {}, BUILT);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("--no-copy");
  });

  it("stops before any AWS work without configuration", async () => {
    const result = await run(
      ["report.pdf", "--dest", "a/", "--dry-run"],
      {},
      BUILT,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Configuration file not found");
  });
});

describe("bb-upload entry point", () => {
  it("prints help with no configuration and junk AWS settings", async () => {
    const result = await run(["--help"], {
      AWS_PROFILE: "does-not-exist",
      AWS_ACCESS_KEY_ID: "SYNTHETIC-AMBIENT-KEY-ID",
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: bb-upload [options] [file]");
  });

  it("prints the version with no configuration", async () => {
    const result = await run(["--version"]);
    expect(result).toEqual({
      code: 0,
      stdout: `${manifest.version}\n`,
      stderr: "",
    });
  });

  it("exits 2 for invalid arguments", async () => {
    expect((await run([])).code).toBe(2);
  });

  it("exits 2 without a terminal or --dest, before reading configuration", async () => {
    const result = await run(["report.pdf"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      'bb-upload: no terminal is available for folder navigation. Use --dest <prefix> ("/" for the bucket root).\n',
    );
  });

  it("rejects an invalid --dest before reading configuration", async () => {
    const result = await run(["report.pdf", "--dest", "a//b"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(
      'bb-upload: invalid --dest: the destination contains an empty folder name ("//").\n',
    );
  });

  it("exits 2 without a terminal to confirm an upload, before reading the file or configuration", async () => {
    const result = await run(["missing.pdf", "--dest", "reports/"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(
      "no terminal is available to confirm the upload",
    );
  });

  it("reports a missing file before reading configuration", async () => {
    const result = await run([
      "missing.pdf",
      "--dest",
      "reports/",
      "--dry-run",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      // process.cwd() reports the real path (/var is a symbolic link on macOS).
      `bb-upload: File not found: ${join(realpathSync(home), "missing.pdf")}\nNo file was uploaded.\n`,
    );
  });

  it("resolves a home-relative path and rejects a folder before reading configuration", async () => {
    mkdirSync(join(home, "docs"));
    const result = await run(["~/docs", "--dest", "reports/", "--dry-run"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `${join(home, "docs")} is a folder, not a file.`,
    );
    expect(result.stderr).not.toContain("Configuration");
  });

  it("explains a missing configuration file at the default path", async () => {
    const result = await run([report, "--dest", "reports/", "--dry-run"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `Configuration file not found: ${join(home, ".config", "bb-upload", "config.json")}`,
    );
  });

  it("reads configuration from an absolute XDG_CONFIG_HOME and rejects invalid values", async () => {
    const xdg = join(home, "xdg");
    writeAppConfig(xdg, {
      ...syntheticConfig,
      accountId: "synthetic-bad-value",
    });
    const result = await run([report, "--dest", "reports/", "--dry-run"], {
      XDG_CONFIG_HOME: xdg,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "accountId must be a 12-digit AWS account ID",
    );
    expect(result.stderr).toContain(join(xdg, "bb-upload", "config.json"));
    expect(result.stderr).not.toContain("synthetic-bad-value");
  });

  it("reports a missing SSO session without prompting when stdin is not a terminal", async () => {
    const xdg = join(home, "xdg");
    writeAppConfig(xdg, syntheticConfig);
    mkdirSync(join(home, ".aws"), { recursive: true });
    writeFileSync(
      join(home, ".aws", "config"),
      `[profile ${syntheticConfig.profile}]\nsso_start_url = https://example.invalid/start\nsso_region = us-west-2\nsso_account_id = ${syntheticConfig.accountId}\nsso_role_name = ${syntheticConfig.permissionSet}\n`,
    );
    const result = await run([report, "--dest", "reports/", "--dry-run"], {
      XDG_CONFIG_HOME: xdg,
      AWS_ACCESS_KEY_ID: "SYNTHETIC-AMBIENT-KEY-ID",
      AWS_SECRET_ACCESS_KEY: "synthetic-ambient-value",
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `bb-upload: The SSO session for profile ${syntheticConfig.profile} is missing or expired. Run: aws sso login --profile ${syntheticConfig.profile}\nNo file was uploaded.\n`,
    );
  });

  it("reports a profile that is not configured for SSO", async () => {
    const xdg = join(home, "xdg");
    writeAppConfig(xdg, syntheticConfig);
    const result = await run([report, "--dest", "reports/", "--dry-run"], {
      XDG_CONFIG_HOME: xdg,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `AWS profile ${syntheticConfig.profile} is missing or is not configured for IAM Identity Center`,
    );
  });
});

describe("usage guide", () => {
  it("prints with no file, configuration or AWS settings", async () => {
    const result = await run(["--guide"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("bb-upload guide");
    expect(result.stderr).toBe("");
  });
});

describe("multi-bucket configuration file", () => {
  const bucket = (name: string, profile: string) => ({
    ...syntheticConfig,
    bucket: name,
    profile,
    publicAccess: "unknown",
  });
  const config = {
    version: 2,
    buckets: [
      bucket("example-first-bucket", "example-first"),
      bucket("example-second-bucket", "example-second"),
    ],
  };
  const DRY = ["report.pdf", "--dest", "reports/", "--dry-run"];

  it("requires --bucket without a terminal and lists the configured names", async () => {
    writeAppConfig(join(home, ".config"), config);
    const result = await run(DRY);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Use --bucket <name>");
    expect(result.stderr).toContain(
      "example-first-bucket, example-second-bucket",
    );
  });

  it("uses only the named bucket's profile", async () => {
    writeAppConfig(join(home, ".config"), config);
    const result = await run([...DRY, "--bucket", "example-second-bucket"]);
    // The profile does not exist in the synthetic home, so this stops locally.
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("example-second");
    expect(result.stderr).not.toContain("example-first");
  });
});
