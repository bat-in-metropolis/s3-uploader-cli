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
  selectBucket,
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
import { formatGuide } from "./guide.ts";
import {
  formatSize,
  LocalFileError,
  openLocalFile,
  resolveLocalPath,
  type LocalFile,
  type OpenLocalFileOptions,
  openPromptedPath,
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
import {
  confirmDefaultNo,
  escapeForTerminal,
  InterruptedError,
} from "./terminal.ts";
import { copyToClipboard, type ClipboardResult } from "./clipboard.ts";
import {
  FILE_PATH_TIP,
  promptForBucket,
  promptForFilePath,
} from "./prompts.ts";
import {
  compareChecksum,
  fetchObjectOverview,
  objectArn,
  objectUrl,
  s3Uri,
  type HeadLike,
  type StoredObject,
} from "./overview.ts";
import { uploadObject, type PutLike, type UploadOutcome } from "./upload.ts";

export interface CliDependencies {
  readonly writeOut: (text: string) => void;
  readonly writeErr: (text: string) => void;
  /** Asks for the file path. Called only when no argument was given. */
  readonly promptFilePath: () => Promise<string>;
  /** Resolves and validates the local file. Called before configuration or AWS. */
  readonly openFile: (
    path: string,
    options: OpenLocalFileOptions,
  ) => Promise<LocalFile>;
  /** Called only after arguments and the local file are valid, never for help or version. */
  readonly loadConfig: () => Promise<LoadedConfig>;
  /** Chooses a configured bucket; undefined means Cancel. */
  readonly chooseBucket: (
    buckets: readonly AppConfig[],
  ) => Promise<AppConfig | undefined>;
  /** Called after a bucket is selected. */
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
  ) => S3Like & PutLike & HeadLike;
  readonly isInteractive: () => boolean;
  readonly chooseFolder: (
    bucket: string,
    view: LevelView,
  ) => Promise<NavigationAction>;
  /** A yes/no question that defaults to No. */
  readonly confirm: (message: string) => Promise<boolean>;
  /** Copies text to the clipboard. Called only after a confirmed upload. Never rejects. */
  readonly copyToClipboard: (text: string) => Promise<ClipboardResult>;
  /**
   * Handles Ctrl+C (SIGINT) while the upload and its follow-up run, instead
   * of letting it end the process. Returns a function that removes the handler.
   */
  readonly onInterrupt: (handler: () => void) => () => void;
}

const defaultDependencies: CliDependencies = {
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
  promptFilePath: () => promptForFilePath(),
  openFile: (path, options) =>
    openLocalFile(resolveLocalPath(path, process.cwd(), homedir()), options),
  loadConfig: () => loadConfig(),
  chooseBucket: (buckets) => promptForBucket(buckets),
  authenticate: (config) => authenticate(config),
  authorizeWrite: (config, credentials) => authorizeWrite(config, credentials),
  createS3Client: (config, credentials, options) =>
    createS3Client(config, credentials, options),
  isInteractive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  chooseFolder: (bucket, view) => promptForAction(bucket, view),
  confirm: (message) => confirmDefaultNo(message),
  copyToClipboard: (text) => copyToClipboard(text),
  onInterrupt: (handler) => handleInterrupts(handler),
};

/**
 * Registers a SIGINT handler on the process. While one is registered, Ctrl+C
 * no longer ends the process. Returns a function that removes it.
 */
export function handleInterrupts(
  handler: () => void,
  target: Pick<NodeJS.Process, "on" | "off"> = process,
): () => void {
  target.on("SIGINT", handler);
  return () => {
    target.off("SIGINT", handler);
  };
}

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

/**
 * The operator's declaration, never checked: bb-upload has no permission to
 * read access settings, so no wording says that a bucket is private.
 */
export function describePublicAccess(
  config: Pick<AppConfig, "publicAccess">,
): string {
  const declared = {
    public: "Declared public: anyone may be able to read this object",
    private: "Declared not public",
    unknown: "Public access unknown: this object may be readable by others",
  }[config.publicAccess ?? "unknown"];
  return `${declared} (not verified by bb-upload)`;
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
    `  Public access:  ${describePublicAccess(config)}`,
    `  Local file:     ${escapeForTerminal(file.path)}`,
    `  Size:           ${formatSize(file.size)}`,
    `  Content type:   ${file.contentType}`,
    `  Destination:    ${displayDestination(config.bucket, choice.prefix)}`,
    `  Status:         ${describePrefixStatus(choice.status)}`,
    `  Object key:     ${escapeForTerminal(key)}`,
    `  Object:         ${displayDestination(config.bucket, key)}`,
    `  Object URL:     ${objectUrl(config, key)}`,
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
    `Upload to ${displayDestination(config.bucket, key)}? S3 refuses the upload if an object currently exists at this key. ${describePublicAccess(config)}.`,
  );
}

function clipboardNote(result: ClipboardResult): string {
  switch (result.status) {
    case "copied":
      return "Object URL copied to the clipboard.\n";
    case "unsupported":
      return "Object URL not copied: clipboard copying is supported on macOS only.\n";
    case "unavailable":
      return "Object URL not copied: pbcopy was not found.\n";
    case "failed":
      return `Object URL not copied: pbcopy failed (${escapeForTerminal(result.detail)}).\n`;
  }
}

/**
 * Printed as soon as PutObject confirms the upload, before any further
 * network request, so a stalled overview can never hide the success.
 */
export function formatUploaded(
  config: AppConfig,
  key: string,
  uploaded: { readonly eTag?: string; readonly versionId?: string },
): string {
  return [
    "Uploaded",
    "",
    "Object overview",
    `  Key:            ${escapeForTerminal(key)}`,
    `  S3 URI:         ${escapeForTerminal(s3Uri(config.bucket, key))}`,
    `  Object URL:     ${objectUrl(config, key)}`,
    `  ARN:            ${escapeForTerminal(objectArn(config, key))}`,
    `  Region:         ${config.region}`,
    ...(uploaded.eTag !== undefined
      ? [`  ETag:           ${escapeForTerminal(uploaded.eTag)}`]
      : []),
    ...(uploaded.versionId !== undefined
      ? [`  Version ID:     ${escapeForTerminal(uploaded.versionId)}`]
      : []),
    "",
    "",
  ].join("\n");
}

/** The stored object's metadata, as HeadObject reported it. */
export function formatStored(
  stored: StoredObject,
  file: Pick<LocalFile, "sha256">,
): string {
  const checksum = compareChecksum(stored, file.sha256);
  const lines = ["Stored object (HeadObject)"];
  if (stored.size !== undefined) {
    lines.push(`  Size:           ${formatSize(stored.size)}`);
  }
  if (stored.contentType !== undefined) {
    lines.push(`  Type:           ${escapeForTerminal(stored.contentType)}`);
  }
  if (stored.lastModified !== undefined) {
    lines.push(`  Last modified:  ${stored.lastModified.toISOString()}`);
  }
  if (stored.storageClass !== undefined) {
    lines.push(`  Storage class:  ${escapeForTerminal(stored.storageClass)}`);
  }
  if (stored.encryption !== undefined) {
    lines.push(`  Encryption:     ${escapeForTerminal(stored.encryption)}`);
  }
  lines.push(
    `  SHA-256:        ${
      checksum === "matches"
        ? "matches the local file"
        : checksum === "differs"
          ? "DOES NOT MATCH the local file"
          : "not reported by S3"
    }`,
    "",
    "",
  );
  return lines.join("\n");
}

const URL_NOTE =
  "bb-upload changes no access setting and has not checked who can read this object.\n";

/** The one definition of the command line: parsing, --help and --guide use it. */
function buildProgram(
  deps: Pick<CliDependencies, "writeOut" | "writeErr">,
): Command {
  return new Command()
    .name("bb-upload")
    .description(
      "Upload one local file to Amazon S3 after verifying your AWS identity and the bucket. The upload is conditional: S3 refuses it if an object currently exists at the key.",
    )
    .version(manifest.version)
    .argument(
      "[file]",
      "local file to upload, asked for if omitted (at most 100 MiB; see --allow-large-file)",
    )
    .option("--bucket <name>", "configured bucket to upload to")
    .option("--allow-large-file", "accept files over 100 MiB, up to 200 MiB")
    .option(
      "--dest <prefix>",
      'destination folder in the bucket, e.g. reports/2026/ ("/" for the bucket root); without it, choose interactively',
    )
    .option(
      "--dry-run",
      "run the read-only checks and show the upload summary, but send no upload request",
    )
    .option(
      "--no-copy",
      "do not copy the Object URL to the clipboard after uploading",
    )
    .option("--guide", "show the detailed usage guide")
    .addHelpText(
      "after",
      '\nRun "bb-upload --guide" for examples, safety guarantees and exit codes.',
    )
    .configureOutput({ writeOut: deps.writeOut, writeErr: deps.writeErr })
    .showHelpAfterError()
    .exitOverride();
}

/**
 * Exit status: 0 when the file was uploaded, a dry run completed, or for help,
 * guide and version; 1 when nothing was uploaded (refused, rejected, failed, or
 * declined); 2 for invalid arguments, an invalid --dest (including one that
 * makes the key too long for this file name), a missing terminal, or an
 * unknown or missing --bucket; 3 when the upload
 * outcome is uncertain; 130 when Ctrl+C stopped the run before an upload was
 * sent. Never rejects.
 */
export async function runCli(
  args: readonly string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  const deps: CliDependencies = { ...defaultDependencies, ...overrides };
  const program = buildProgram(deps);

  try {
    program.parse(args, { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 2;
    deps.writeErr(`bb-upload: unexpected error (${safeErrorLabel(error)}).\n`);
    return 1;
  }

  // Like --help, the guide needs no file, configuration or AWS access.
  if (program.opts<{ guide?: boolean }>().guide === true) {
    deps.writeOut(formatGuide(program.helpInformation()));
    return 0;
  }

  // Problems that need no AWS call are reported before any AWS work.
  const options = program.opts<{
    dest?: string;
    dryRun?: boolean;
    copy?: boolean;
    allowLargeFile?: boolean;
    bucket?: string;
  }>();
  const dryRun = options.dryRun === true;
  // Only a missing argument is asked for; an empty one stays an error.
  const fileArgument = program.args[0];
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
  if (fileArgument === undefined && !interactive) {
    deps.writeErr(
      "bb-upload: no file was given and no terminal is available to ask for one. Pass the file as an argument. No file was uploaded.\n",
    );
    return 2;
  }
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
      {
        fileArgument,
        destPrefix,
        dryRun,
        copy: options.copy !== false,
        allowLargeFile: options.allowLargeFile === true,
        bucket: options.bucket,
      },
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
  /** Undefined when the file is to be asked for. */
  readonly fileArgument: string | undefined;
  readonly destPrefix: string | undefined;
  readonly dryRun: boolean;
  readonly copy: boolean;
  readonly allowLargeFile: boolean;
  /** The --bucket value, matched exactly against the configuration. */
  readonly bucket: string | undefined;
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
  if (error instanceof InterruptedError) {
    deps.writeErr(`bb-upload: ${error.message} No file was uploaded.\n`);
    return 130;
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
  let path = request.fileArgument;
  if (path === undefined) {
    deps.writeOut(FILE_PATH_TIP);
    path = await deps.promptFilePath();
  }
  const open = (candidate: string) =>
    deps.openFile(candidate, { allowLargeFile: request.allowLargeFile });
  // A shell has already unescaped an argument; a prompt answer it has not.
  const file =
    request.fileArgument === undefined
      ? await openPromptedPath(path, open)
      : await open(path);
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

  // Selection comes before authentication, so only the chosen bucket's profile
  // is ever used or offered a sign-in.
  const loaded = await deps.loadConfig();
  const selection = selectBucket(loaded, request.bucket);
  const configured = loaded.buckets.map((entry) => entry.bucket).join(", ");
  if (selection.status === "unknown") {
    deps.writeErr(
      `bb-upload: unknown bucket "${escapeForTerminal(request.bucket ?? "")}". Configured: ${configured}. No file was uploaded.\n`,
    );
    return 2;
  }
  if (selection.status === "ask" && !deps.isInteractive()) {
    deps.writeErr(
      `bb-upload: no terminal is available to choose a bucket. Use --bucket <name>. Configured: ${configured}. No file was uploaded.\n`,
    );
    return 2;
  }
  const config =
    selection.status === "selected"
      ? selection.config
      : await deps.chooseBucket(loaded.buckets);
  if (config === undefined) {
    deps.writeErr("Bucket selection cancelled. No file was uploaded.\n");
    return 1;
  }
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

  // From here on, Ctrl+C must not end the process silently: while the
  // request is in flight, its outcome is unknown and has to be reported.
  const upload = new AbortController();
  const followUp = new AbortController();
  let presses = 0;
  const removeHandler = deps.onInterrupt(() => {
    try {
      if (resources.outcome !== undefined) {
        if (!followUp.signal.aborted) {
          deps.writeErr(INTERRUPTED_AFTER_UPLOAD);
          followUp.abort();
        }
      } else if (++presses === 1) {
        deps.writeErr(INTERRUPTED_IN_FLIGHT);
      } else if (!upload.signal.aborted) {
        deps.writeErr(STOPPING_UPLOAD);
        upload.abort();
      }
    } catch {
      // Reporting is best effort here; the outcome is still reported below.
    }
  });
  try {
    return await sendAndReport(
      deps,
      config,
      reader,
      writer,
      file,
      key,
      request,
      resources,
      upload.signal,
      followUp.signal,
    );
  } finally {
    removeHandler();
  }
}

const INTERRUPTED_IN_FLIGHT =
  "bb-upload: the upload request is in progress. Waiting for Amazon S3's answer so the result can be reported. Press Ctrl+C again to stop waiting; the outcome will then be unknown.\n";
const STOPPING_UPLOAD =
  "bb-upload: stopping the upload request. Its outcome will be reported as unknown.\n";
const INTERRUPTED_AFTER_UPLOAD =
  "bb-upload: interrupted after the upload finished. Skipping the remaining read-only steps; the result stands.\n";

/**
 * Sends the one PutObject and reports its outcome, then (after a confirmed
 * upload) the read-only overview and the clipboard copy.
 */
async function sendAndReport(
  deps: CliDependencies,
  config: AppConfig,
  reader: S3Like & PutLike & HeadLike,
  writer: S3Like & PutLike,
  file: LocalFile,
  key: string,
  request: UploadRequest,
  resources: RunResources,
  uploadSignal: AbortSignal,
  followUpSignal: AbortSignal,
): Promise<number> {
  // The transfer itself prints nothing and can take minutes.
  deps.writeOut(`Uploading ${formatSize(file.size)}...\n`);
  const outcome = await uploadObject(writer, config, key, file, uploadSignal);
  resources.outcome = outcome;
  const address = displayDestination(config.bucket, key);
  switch (outcome.status) {
    case "uploaded": {
      // Report the success first. The follow-up is read-only, uses the read
      // client, and cannot change the result: failures are warnings and the
      // exit status stays 0.
      deps.writeOut(formatUploaded(config, key, outcome));
      const overview = await fetchObjectOverview(
        reader,
        config,
        key,
        outcome,
        followUpSignal,
      );
      if (overview.status === "read") {
        deps.writeOut(formatStored(overview.stored, file));
      }
      deps.writeOut(URL_NOTE);
      if (overview.status === "unavailable") {
        deps.writeErr(
          `bb-upload: warning: could not read the object overview: ${overview.reason}. The upload itself succeeded.\n`,
        );
      } else if (compareChecksum(overview.stored, file.sha256) === "differs") {
        deps.writeErr(
          "bb-upload: warning: the SHA-256 that S3 reports for this object does not match the local file. Check the object before relying on it.\n",
        );
      }
      if (request.copy && !followUpSignal.aborted) {
        const copied = await deps.copyToClipboard(objectUrl(config, key));
        deps.writeOut(clipboardNote(copied));
      }
      break;
    }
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
