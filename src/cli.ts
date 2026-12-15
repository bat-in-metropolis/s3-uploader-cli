#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import manifest from "../package.json" with { type: "json" };
import {
  AuthError,
  authenticate,
  safeErrorLabel,
  type VerifiedIdentity,
} from "./auth.ts";
import {
  ConfigError,
  loadConfig,
  type AppConfig,
  type LoadedConfig,
} from "./config.ts";

export interface CliDependencies {
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
  /** Called only after arguments parse successfully, never for help or version. */
  readonly loadConfig: () => Promise<LoadedConfig>;
  /** Called only after configuration loads. */
  readonly authenticate: (config: AppConfig) => Promise<VerifiedIdentity>;
}

const defaultDependencies: CliDependencies = {
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
  loadConfig: () => loadConfig(),
  authenticate: (config) => authenticate(config),
};

export function formatIdentity(
  identity: VerifiedIdentity,
  config: AppConfig,
): string {
  return [
    "Verified AWS identity",
    `  Account:        ${identity.accountId} (${config.accountName})`,
    `  Permission set: ${identity.permissionSet}`,
    `  Session:        ${identity.sessionName}`,
    `  Profile:        ${config.profile}`,
    "",
  ].join("\n");
}

/**
 * Exit status: 0 for help and version, 2 for invalid arguments, 1 for every
 * other outcome while upload support is unavailable. Never rejects.
 */
export async function runCli(
  args: readonly string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  const deps: CliDependencies = { ...defaultDependencies, ...overrides };
  const program = new Command()
    .name("bb-upload")
    .description(
      "Upload one local file to Amazon S3 after verifying your AWS identity.",
    )
    .version(manifest.version)
    .argument("<file>", "local file to upload")
    .configureOutput({ writeOut: deps.writeOut, writeErr: deps.writeErr })
    .showHelpAfterError()
    .exitOverride();

  try {
    program.parse(args, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 2;
    deps.writeErr(`bb-upload: unexpected error (${safeErrorLabel(error)}).\n`);
    return 1;
  }

  try {
    const { config } = await deps.loadConfig();
    const identity = await deps.authenticate(config);
    deps.writeOut(formatIdentity(identity, config));
    deps.writeErr(
      "Upload support is not available yet. No file was uploaded.\n",
    );
    return 1;
  } catch (error) {
    if (error instanceof ConfigError || error instanceof AuthError) {
      deps.writeErr(`bb-upload: ${error.message}\n`);
    } else {
      // Unexpected errors may carry AWS payloads, so only the error name is shown.
      deps.writeErr(
        `bb-upload: unexpected error (${safeErrorLabel(error)}).\n`,
      );
    }
    return 1;
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write("bb-upload: unexpected internal error.\n");
      process.exitCode = 1;
    },
  );
}
