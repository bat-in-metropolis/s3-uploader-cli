#!/usr/bin/env node
import { homedir } from "node:os";
import { Command, CommanderError } from "commander";
import manifest from "../package.json" with { type: "json" };
import {
  AuthError,
  authenticate,
  authorizeWrite,
  safeErrorLabel,
  type AuthenticatedSession,
  type CredentialProvider,
  type VerifiedIdentity,
  type WriteAuthorization,
} from "./auth.ts";
import {
  ConfigError,
  loadConfig,
  type AppConfig,
  type LoadedConfig,
} from "./config.ts";
import {
  buildObjectKey,
  describePrefixStatus,
  displayDestination,
  fileNameProblem,
  navigateToDestination,
  normalizeDestinationPrefix,
  promptForAction,
  type DestinationChoice,
  type LevelView,
  type NavigationAction,
} from "./destination.ts";
import {
  LocalFileError,
  openLocalFile,
  resolveLocalPath,
  type LocalFile,
} from "./local-file.ts";
import {
  checkPrefix,
  createS3Client,
  listFolderPage,
  S3Error,
  verifyBucket,
  type S3ClientOptions,
  type S3Like,
} from "./s3.ts";
import { confirmDefaultNo, escapeForTerminal } from "./terminal.ts";
import { uploadObject, type PutLike, type UploadOutcome } from "./upload.ts";

export interface CliDependencies {
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
  /** Resolves and validates the local file. Called before configuration or AWS. */
  readonly openFile: (path: string) => Promise<LocalFile>;
  /** Called only after arguments and the local file are valid, never for help or version. */
  readonly loadConfig: () => Promise<LoadedConfig>;
  /** Called after configuration loads. */
  readonly authenticate: (config: AppConfig) => Promise<AuthenticatedSession>;
  /**
   * Called after each upload confirmation with the verified provider. Returns
   * credentials fixed to a snapshot that STS just verified, or a renewed
   * session that must be confirmed again.
   */
  readonly authorizeWrite: (
    config: AppConfig,
    credentials: CredentialProvider,
  ) => Promise<WriteAuthorization>;
  /** Called only with verified credentials. */
  readonly createS3Client: (
    config: AppConfig,
    credentials: CredentialProvider,
    options?: S3ClientOptions,
  ) => S3Like & PutLike;
  readonly isInteractive: () => boolean;
  readonly chooseFolder: (
    bucket: string,
    view: LevelView,
  ) => Promise<NavigationAction>;
  /** A yes/no question that defaults to No. */
  readonly confirm: (message: string) => Promise<boolean>;
}

const defaultDependencies: CliDependencies = {
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
  openFile: (path) =>
    openLocalFile(resolveLocalPath(path, process.cwd(), homedir())),
  loadConfig: () => loadConfig(),
  authenticate: (config) => authenticate(config),
  authorizeWrite: (config, credentials) => authorizeWrite(config, credentials),
  createS3Client: (config, credentials, options) =>
    createS3Client(config, credentials, options),
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  chooseFolder: (bucket, view) => promptForAction(bucket, view),
  confirm: (message) => confirmDefaultNo(message),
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

function formatSize(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  const readable =
    bytes < 1024
      ? `${bytes} B`
      : mib < 1
        ? `${(bytes / 1024).toFixed(1)} KiB`
        : `${mib.toFixed(1)} MiB`;
  return `${bytes.toLocaleString("en-US")} bytes (${readable})`;
}

export function formatSummary(
  identity: VerifiedIdentity,
  config: AppConfig,
  file: Pick<LocalFile, "path" | "size" | "contentType">,
  choice: DestinationChoice,
  key: string,
): string {
  return [
    "Upload summary",
    `  Account:        ${identity.accountId} (${config.accountName})`,
    `  Permission set: ${identity.permissionSet}`,
    `  Bucket:         s3://${config.bucket} (owner ${config.expectedBucketOwner})`,
    `  Region:         ${config.region}`,
    `  Local file:     ${escapeForTerminal(file.path)}`,
    `  Size:           ${formatSize(file.size)}`,
    `  Content type:   ${file.contentType}`,
    `  Destination:    ${displayDestination(config.bucket, choice.prefix)}`,
    `  Status:         ${describePrefixStatus(choice.status)}`,
    `  Object key:     ${escapeForTerminal(key)}`,
    `  Object:         ${displayDestination(config.bucket, key)}`,
    "",
  ].join("\n");
}

/**
 * A dry run sends no write, so it cannot show that S3 would accept one: the
 * role may lack PutObject permission, a bucket policy may refuse the request,
 * or the key may be taken by then.
 */
const DRY_RUN_RESULT =
  "Dry run: the read-only checks passed (local file, configuration, identity, bucket owner and Region, destination).\n" +
  "PutObject permission was not tested, so a real upload can still be refused. Nothing was uploaded and no upload request was sent.\n";

/** Extra acknowledgement for a destination that could not be shown to exist. */
function destinationQuestion(
  config: AppConfig,
  choice: DestinationChoice,
): string | undefined {
  const where = displayDestination(config.bucket, choice.prefix);
  switch (choice.status) {
    case "exists":
      return undefined;
    case "empty":
      return `Nothing is visible under ${where}. Uploading will create this folder. Use it anyway?`;
    case "access-denied":
      return `bb-upload could not list ${where}, so it could not check that this folder exists. Use it anyway?`;
  }
}

async function confirmUpload(
  deps: CliDependencies,
  config: AppConfig,
  choice: DestinationChoice,
  key: string,
): Promise<boolean> {
  const question = destinationQuestion(config, choice);
  if (question !== undefined && !(await deps.confirm(question))) return false;
  return deps.confirm(
    `Upload to ${displayDestination(config.bucket, key)}? Existing objects are never overwritten.`,
  );
}

/**
 * Exit status: 0 when the file was uploaded, a dry run completed, or for help
 * and version; 1 when nothing was uploaded (refused, rejected, failed or
 * cancelled); 2 for invalid arguments or a missing terminal; 3 when the upload
 * outcome is uncertain. Never rejects.
 */
export async function runCli(
  args: readonly string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  const deps: CliDependencies = { ...defaultDependencies, ...overrides };
  const program = new Command()
    .name("bb-upload")
    .description(
      "Upload one local file to Amazon S3 after verifying your AWS identity and the bucket. Existing objects are never overwritten.",
    )
    .version(manifest.version)
    .argument("<file>", "local file to upload (at most 100 MiB)")
    .option(
      "--dest <prefix>",
      'destination folder in the bucket, e.g. reports/2026/ ("/" for the bucket root); without it, choose interactively',
    )
    .option(
      "--dry-run",
      "run the read-only checks and show the upload summary, but send no upload request",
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

  // Problems that need no AWS call are reported before any AWS work.
  const options = program.opts<{ dest?: string; dryRun?: boolean }>();
  const dryRun = options.dryRun === true;
  const fileArgument = program.args[0] ?? "";
  let destPrefix: string | undefined;
  if (options.dest !== undefined) {
    const validation = normalizeDestinationPrefix(options.dest);
    if (!validation.ok) {
      deps.writeErr(`bb-upload: invalid --dest: ${validation.reason}.\n`);
      return 2;
    }
    destPrefix = validation.prefix;
  }
  const interactive = deps.isInteractive();
  if (destPrefix === undefined && !interactive) {
    deps.writeErr(
      'bb-upload: no terminal is available for folder navigation. Use --dest <prefix> ("/" for the bucket root).\n',
    );
    return 2;
  }
  if (!dryRun && !interactive) {
    deps.writeErr(
      "bb-upload: no terminal is available to confirm the upload. Run it in a terminal, or use --dry-run to check without uploading. No file was uploaded.\n",
    );
    return 2;
  }

  const resources: RunResources = {};
  let code: number;
  try {
    code = await runChecksAndUpload(
      deps,
      { fileArgument, destPrefix, dryRun },
      resources,
    );
  } catch (error) {
    code = reportFailure(deps, error, resources.outcome);
  }
  // Cleanup never changes the result already reported.
  const problems = await releaseResources(resources);
  if (problems.length > 0) {
    deps.writeErr(
      `bb-upload: warning: could not release ${problems.join(", ")}. This does not change the result above.\n`,
    );
  }
  return code;
}

/** Resources to release after the run, and the upload outcome once known. */
interface RunResources {
  file?: LocalFile;
  reader?: S3Like;
  writer?: S3Like & PutLike;
  outcome?: UploadOutcome;
}

interface UploadRequest {
  readonly fileArgument: string;
  readonly destPrefix: string | undefined;
  readonly dryRun: boolean;
}

const OUTCOME_SUMMARY: Record<UploadOutcome["status"], string> = {
  uploaded: "The upload succeeded",
  rejected: "S3 refused the upload and nothing was stored",
  uncertain:
    "The upload outcome is unknown (verify whether the object was stored before retrying)",
};

const EXIT_FOR_OUTCOME: Record<UploadOutcome["status"], number> = {
  uploaded: 0,
  rejected: 1,
  uncertain: 3,
};

function reportFailure(
  deps: CliDependencies,
  error: unknown,
  outcome: UploadOutcome | undefined,
): number {
  if (outcome !== undefined) {
    // The upload result was already decided; a later failure (such as
    // writing the report) must not turn it into "No file was uploaded".
    deps.writeErr(
      `bb-upload: ${OUTCOME_SUMMARY[outcome.status]}, but reporting the result failed (${safeErrorLabel(error)}).\n`,
    );
    return EXIT_FOR_OUTCOME[outcome.status];
  }
  if (
    error instanceof ConfigError ||
    error instanceof AuthError ||
    error instanceof S3Error ||
    error instanceof LocalFileError
  ) {
    deps.writeErr(`bb-upload: ${error.message}\nNo file was uploaded.\n`);
  } else {
    // Unexpected errors may carry AWS payloads, so only the error name is shown.
    deps.writeErr(
      `bb-upload: unexpected error (${safeErrorLabel(error)}). No file was uploaded.\n`,
    );
  }
  return 1;
}

/** Releases every resource, collecting failures instead of throwing. */
async function releaseResources(resources: RunResources): Promise<string[]> {
  const problems: string[] = [];
  if (resources.outcome?.cleanupProblem !== undefined) {
    problems.push(`the upload stream (${resources.outcome.cleanupProblem})`);
  }
  const clients: [string, { destroy(): void } | undefined][] = [
    ["the S3 read client", resources.reader],
    ["the S3 write client", resources.writer],
  ];
  for (const [what, client] of clients) {
    try {
      client?.destroy();
    } catch (error) {
      problems.push(`${what} (${safeErrorLabel(error)})`);
    }
  }
  try {
    await resources.file?.close();
  } catch (error) {
    problems.push(`the local file (${safeErrorLabel(error)})`);
  }
  return problems;
}

/**
 * Asks for confirmation, then authorizes the write. Returns the credentials
 * to sign the upload with, or undefined if the user declined. A renewed SSO
 * session shows the summary again and needs a new confirmation.
 */
async function confirmAndAuthorize(
  deps: CliDependencies,
  config: AppConfig,
  file: LocalFile,
  choice: DestinationChoice,
  key: string,
  verified: AuthenticatedSession,
): Promise<CredentialProvider | undefined> {
  let session = verified;
  for (;;) {
    if (!(await confirmUpload(deps, config, choice, key))) return undefined;
    const authorization = await deps.authorizeWrite(
      config,
      session.credentials,
    );
    if (authorization.status === "verified") return authorization.credentials;
    session = authorization.session;
    deps.writeOut(
      "The AWS session was renewed after you confirmed. Please review and confirm again.\n",
    );
    deps.writeOut(formatSummary(session.identity, config, file, choice, key));
  }
}

async function runChecksAndUpload(
  deps: CliDependencies,
  request: UploadRequest,
  resources: RunResources,
): Promise<number> {
  const { destPrefix } = request;
  const file = await deps.openFile(request.fileArgument);
  resources.file = file;
  const nameProblem = fileNameProblem(file.name);
  if (nameProblem !== undefined) {
    deps.writeErr(
      `bb-upload: ${escapeForTerminal(file.name)} cannot be uploaded: ${nameProblem}. No file was uploaded.\n`,
    );
    return 1;
  }
  if (destPrefix !== undefined) {
    const typedKey = buildObjectKey(destPrefix, file.name);
    if (!typedKey.ok) {
      deps.writeErr(`bb-upload: invalid --dest: ${typedKey.reason}.\n`);
      return 2;
    }
  }

  const { config } = await deps.loadConfig();
  const session = await deps.authenticate(config);
  deps.writeOut(formatIdentity(session.identity, config));

  const reader = deps.createS3Client(config, session.credentials);
  resources.reader = reader;
  await verifyBucket(reader, config);
  deps.writeOut(formatBucket(config));

  const choice: DestinationChoice | undefined =
    destPrefix !== undefined
      ? {
          prefix: destPrefix,
          status: await checkPrefix(reader, config, destPrefix),
        }
      : await navigateToDestination({
          listPage: (prefix, token) =>
            listFolderPage(reader, config, prefix, token),
          choose: (view) => deps.chooseFolder(config.bucket, view),
          unusableReason: (prefix) => {
            const result = buildObjectKey(prefix, file.name);
            return result.ok ? undefined : result.reason;
          },
        });
  if (choice === undefined) {
    deps.writeErr("Destination selection cancelled. No file was uploaded.\n");
    return 1;
  }
  const keyResult = buildObjectKey(choice.prefix, file.name);
  if (!keyResult.ok) {
    deps.writeErr(`bb-upload: ${keyResult.reason}. No file was uploaded.\n`);
    return 1;
  }
  const key = keyResult.key;
  deps.writeOut(formatSummary(session.identity, config, file, choice, key));

  if (request.dryRun) {
    deps.writeOut(DRY_RUN_RESULT);
    return 0;
  }

  const writeCredentials = await confirmAndAuthorize(
    deps,
    config,
    file,
    choice,
    key,
    session,
  );
  if (writeCredentials === undefined) {
    deps.writeErr("Upload cancelled. No file was uploaded.\n");
    return 1;
  }

  // The write client signs with the snapshot STS just verified, never
  // refreshes it, and makes one attempt. The bucket owner and Region are
  // checked again with it, and the local file must be unchanged.
  const writer = deps.createS3Client(config, writeCredentials, {
    maxAttempts: 1,
  });
  resources.writer = writer;
  await verifyBucket(writer, config);
  await file.assertUnchanged();

  const outcome = await uploadObject(writer, config, key, file);
  resources.outcome = outcome;
  const address = displayDestination(config.bucket, key);
  switch (outcome.status) {
    case "uploaded":
      deps.writeOut(
        [
          "Uploaded",
          `  ${address}`,
          ...(outcome.eTag
            ? [`  ETag:    ${escapeForTerminal(outcome.eTag)}`]
            : []),
          ...(outcome.versionId
            ? [`  Version: ${escapeForTerminal(outcome.versionId)}`]
            : []),
          "",
        ].join("\n"),
      );
      break;
    case "rejected":
      deps.writeErr(`bb-upload: ${outcome.message}\n`);
      break;
    case "uncertain":
      deps.writeErr(
        [
          `bb-upload: ${outcome.message}`,
          `  Object:  ${address}`,
          `  Size:    ${file.size} bytes`,
          `  SHA-256: ${file.sha256} (base64)`,
          "",
        ].join("\n"),
      );
      break;
  }
  return EXIT_FOR_OUTCOME[outcome.status];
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
