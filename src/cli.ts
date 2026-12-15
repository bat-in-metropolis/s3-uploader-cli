#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import manifest from "../package.json" with { type: "json" };
import {
  AuthError,
  authenticate,
  safeErrorLabel,
  type AuthenticatedSession,
  type CredentialProvider,
  type VerifiedIdentity,
} from "./auth.ts";
import {
  ConfigError,
  loadConfig,
  type AppConfig,
  type LoadedConfig,
} from "./config.ts";
import {
  describePrefixStatus,
  displayDestination,
  navigateToDestination,
  normalizeDestinationPrefix,
  promptForAction,
  type DestinationChoice,
  type LevelView,
  type NavigationAction,
} from "./destination.ts";
import {
  checkPrefix,
  createS3Client,
  listFolderPage,
  S3Error,
  verifyBucket,
  type S3Like,
} from "./s3.ts";

export interface CliDependencies {
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
  /** Called only after arguments parse successfully, never for help or version. */
  readonly loadConfig: () => Promise<LoadedConfig>;
  /** Called only after configuration loads. */
  readonly authenticate: (config: AppConfig) => Promise<AuthenticatedSession>;
  /** Called only after authentication succeeds, with the verified provider. */
  readonly createS3Client: (
    config: AppConfig,
    credentials: CredentialProvider,
  ) => S3Like;
  readonly isInteractive: () => boolean;
  readonly chooseFolder: (
    bucket: string,
    view: LevelView,
  ) => Promise<NavigationAction>;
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
  createS3Client: (config, credentials) => createS3Client(config, credentials),
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  chooseFolder: (bucket, view) => promptForAction(bucket, view),
};

export function formatIdentity(
  identity: VerifiedIdentity,
  config: AppConfig,
): string {
  return [
    "Verified AWS identity",
    `  Account:        ${identity.accountId} (${config.accountName})`,
    `  Permission set: ${identity.permissionSet}`,
    `  Profile:        ${config.profile}`,
    "",
  ].join("\n");
}

export function formatBucket(config: AppConfig): string {
  return [
    "Verified bucket",
    `  Bucket: s3://${config.bucket}`,
    `  Owner:  ${config.expectedBucketOwner}`,
    `  Region: ${config.region}`,
    "",
  ].join("\n");
}

export function formatDestination(
  config: AppConfig,
  choice: DestinationChoice,
): string {
  return [
    "Destination",
    `  ${displayDestination(config.bucket, choice.prefix)}`,
    `  Status: ${describePrefixStatus(choice.status)}`,
    "",
  ].join("\n");
}

/**
 * Exit status: 0 for help and version, 2 for invalid arguments or a missing
 * terminal without --dest, 1 for every other outcome while upload support is
 * unavailable. Never rejects.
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
    .option(
      "--dest <prefix>",
      'destination folder in the bucket, e.g. reports/2026/ ("/" for the bucket root); without it, choose interactively',
    )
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

  // Destination problems that need no AWS call are reported before any AWS work.
  const destOption = program.opts<{ dest?: string }>().dest;
  let destPrefix: string | undefined;
  if (destOption !== undefined) {
    const validation = normalizeDestinationPrefix(destOption);
    if (!validation.ok) {
      deps.writeErr(`bb-upload: invalid --dest: ${validation.reason}.\n`);
      return 2;
    }
    destPrefix = validation.prefix;
  } else if (!deps.isInteractive()) {
    deps.writeErr(
      'bb-upload: no terminal is available for folder navigation. Use --dest <prefix> ("/" for the bucket root).\n',
    );
    return 2;
  }

  let s3: S3Like | undefined;
  try {
    const { config } = await deps.loadConfig();
    const session = await deps.authenticate(config);
    deps.writeOut(formatIdentity(session.identity, config));

    const client = deps.createS3Client(config, session.credentials);
    s3 = client;
    await verifyBucket(client, config);
    deps.writeOut(formatBucket(config));

    const choice: DestinationChoice | undefined =
      destPrefix !== undefined
        ? {
            prefix: destPrefix,
            status: await checkPrefix(client, config, destPrefix),
          }
        : await navigateToDestination({
            listPage: (prefix, token) =>
              listFolderPage(client, config, prefix, token),
            choose: (view) => deps.chooseFolder(config.bucket, view),
          });
    if (choice === undefined) {
      deps.writeErr("Destination selection cancelled. No file was uploaded.\n");
      return 1;
    }
    deps.writeOut(formatDestination(config, choice));
    deps.writeErr(
      "Upload support is not available yet. No file was uploaded.\n",
    );
    return 1;
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof AuthError ||
      error instanceof S3Error
    ) {
      deps.writeErr(`bb-upload: ${error.message}\n`);
    } else {
      // Unexpected errors may carry AWS payloads, so only the error name is shown.
      deps.writeErr(
        `bb-upload: unexpected error (${safeErrorLabel(error)}).\n`,
      );
    }
    return 1;
  } finally {
    s3?.destroy();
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
