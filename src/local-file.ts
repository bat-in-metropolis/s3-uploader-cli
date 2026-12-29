import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { escapeForTerminal } from "./terminal.ts";

/** The default upload size limit: 100 MiB. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/** The absolute limit, reachable only with --allow-large-file: 200 MiB. */
export const MAX_LARGE_UPLOAD_BYTES = 200 * 1024 * 1024;

/** Exact byte count with a readable size, so limits are never rounded away. */
export function formatSize(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  const readable =
    bytes < 1024
      ? `${bytes} B`
      : mib < 1
        ? `${(bytes / 1024).toFixed(1)} KiB`
        : `${mib.toFixed(1)} MiB`;
  return `${bytes.toLocaleString("en-US")} bytes (${readable})`;
}

/** A local file problem. Messages contain the user's own path, escaped, and no file contents. */
export class LocalFileError extends Error {
  override readonly name = "LocalFileError";
  /**
   * True only when no file can be at the path as written: nothing exists there,
   * or the name is too long to exist.
   */
  readonly absent: boolean;

  constructor(message: string, options: { absent?: boolean } = {}) {
    super(message);
    this.absent = options.absent === true;
  }
}

/**
 * Turns the file argument into an absolute path: absolute paths are used as
 * given, "~" and "~/..." are expanded to the home directory (also when the
 * shell did not expand them, for example inside quotes), and other paths are
 * resolved against the current directory. "~user" forms are not supported.
 */
export function resolveLocalPath(
  input: string,
  cwd: string,
  home: string,
): string {
  if (input === "") throw new LocalFileError("The file path is empty.");
  if (input.endsWith("/")) {
    throw new LocalFileError(
      `${show(input)} ends with "/", which names a folder, not a file.`,
    );
  }
  if (input === "~") return home;
  if (input.startsWith("~/")) return join(home, input.slice(2));
  if (input.startsWith("~")) {
    throw new LocalFileError(
      `${show(input)}: "~user" paths are not supported. Use an absolute or relative path.`,
    );
  }
  return isAbsolute(input) ? resolve(input) : resolve(cwd, input);
}

/** A space or ASCII punctuation other than "/": what shell escaping puts after a backslash. */
const ESCAPABLE = /^[ -.:-@[-`{-~]$/;

/**
 * Removes one level of shell-style backslash escaping, such as "My\ File".
 * Undefined when there is nothing to remove or the text is not escaping of that
 * kind: a backslash at the end, or before a letter, digit, "/" or non-ASCII
 * character. A leading "\\~" is refused so that it cannot turn into the home
 * directory. Only characters are removed; nothing is expanded or executed.
 */
export function unescapeShellPath(input: string): string | undefined {
  if (!input.includes("\\") || input.startsWith("\\~")) return undefined;
  let valid = true;
  const decoded = input.replace(/\\(.?)/gsu, (_match, next: string) => {
    if (!ESCAPABLE.test(next)) valid = false;
    return next;
  });
  return valid ? decoded : undefined;
}

/**
 * Opens a path typed or pasted at the prompt. The text is used as it is; only
 * when nothing exists there is it tried once more without shell escaping, which
 * pasting a path from Finder can add. Any other problem with the literal path
 * is reported unchanged. `open` does all validation.
 */
export async function openPromptedPath(
  input: string,
  open: (path: string) => Promise<LocalFile>,
): Promise<LocalFile> {
  try {
    return await open(input);
  } catch (error) {
    if (!(error instanceof LocalFileError) || !error.absent) throw error;
    const unescaped = unescapeShellPath(input);
    if (unescaped === undefined) throw error;
    try {
      return await open(unescaped);
    } catch (retryError) {
      // Neither exists: report the text the user actually entered.
      if (retryError instanceof LocalFileError && retryError.absent) {
        throw error;
      }
      throw retryError;
    }
  }
}

/** An open, validated regular file. The handle stays open until close(). */
export interface LocalFile {
  /** Absolute path as checked. */
  readonly path: string;
  /** The final path component, unchanged (no Unicode normalization). */
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  /** Base64 SHA-256 of the content read during validation. */
  readonly sha256: string;
  /** A stream of exactly `size` bytes from offset 0 of the open handle. It never closes the handle. */
  createReadStream(): Readable;
  /** Throws LocalFileError if the file was modified, moved or replaced since validation. */
  assertUnchanged(): Promise<void>;
  /** Closes the handle. Safe to call more than once. */
  close(): Promise<void>;
}

export interface OpenLocalFileOptions {
  /** Overrides the default limit; for tests. */
  readonly maxBytes?: number;
  /** Raises the limit to MAX_LARGE_UPLOAD_BYTES. */
  readonly allowLargeFile?: boolean;
}

interface Snapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

function snapshot(stats: BigIntStats): Snapshot {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  };
}

function sameFile(a: Snapshot, b: Snapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameContentState(a: Snapshot, b: Snapshot): boolean {
  return (
    sameFile(a, b) &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function show(path: string): string {
  return escapeForTerminal(path);
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function describeAccessError(path: string, error: unknown): LocalFileError {
  switch (errorCode(error)) {
    case "ENOENT":
      return new LocalFileError(`File not found: ${show(path)}`, {
        absent: true,
      });
    case "ENOTDIR":
      return new LocalFileError(
        `File not found: ${show(path)} (part of the path is not a folder).`,
      );
    case "EACCES":
    case "EPERM":
      return new LocalFileError(
        `Permission denied: ${show(path)} cannot be read.`,
      );
    case "ELOOP":
      return new LocalFileError(
        `${show(path)} is a symbolic link. Pass the file it points to instead.`,
      );
    case "ENAMETOOLONG":
      return new LocalFileError(`The file path is too long: ${show(path)}`, {
        absent: true,
      });
    default:
      return new LocalFileError(
        `Could not open ${show(path)} (${errorCode(error) ?? "unknown error"}).`,
      );
  }
}

/**
 * Why a file of this size cannot be uploaded, or undefined if it can. The
 * absolute limit is checked first, so a file that the flag cannot help with is
 * never told to use it.
 */
function sizeProblem(
  size: bigint,
  options: OpenLocalFileOptions,
): string | undefined {
  const standard = options.maxBytes ?? MAX_UPLOAD_BYTES;
  if (size > BigInt(MAX_LARGE_UPLOAD_BYTES)) {
    return `is ${formatSize(Number(size))}, larger than the maximum supported size of ${formatSize(MAX_LARGE_UPLOAD_BYTES)}.`;
  }
  if (options.allowLargeFile !== true && size > BigInt(standard)) {
    return `is ${formatSize(Number(size))}, larger than the default limit of ${formatSize(standard)}. To upload a file of up to ${formatSize(MAX_LARGE_UPLOAD_BYTES)}, run again with --allow-large-file.`;
  }
  return undefined;
}

/**
 * Opens and validates a local file before any AWS work.
 *
 * The final component is checked with lstat first, so symbolic links,
 * folders, FIFOs and devices are rejected without being opened (opening a
 * FIFO for reading would block). The file is then opened with O_NOFOLLOW and
 * O_NONBLOCK and must be the same file lstat saw. Its content is hashed from
 * the open handle with positional reads, and the handle stays open: the upload
 * later streams from the same handle, so renaming another file into place
 * cannot change what is sent.
 */
export async function openLocalFile(
  path: string,
  options: OpenLocalFileOptions = {},
): Promise<LocalFile> {
  let linkStats: BigIntStats;
  try {
    linkStats = await lstat(path, { bigint: true });
  } catch (error) {
    throw describeAccessError(path, error);
  }
  if (linkStats.isSymbolicLink()) {
    throw new LocalFileError(
      `${show(path)} is a symbolic link. Pass the file it points to instead.`,
    );
  }
  if (linkStats.isDirectory()) {
    throw new LocalFileError(`${show(path)} is a folder, not a file.`);
  }
  if (!linkStats.isFile()) {
    throw new LocalFileError(`${show(path)} is not a regular file.`);
  }

  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    const problem = describeAccessError(path, error);
    // lstat found the file, so it is not absent: it was removed or renamed
    // since. openPromptedPath must not try another spelling in that case.
    throw problem.absent
      ? new LocalFileError(
          `${show(path)} changed while it was being opened. Try again.`,
        )
      : problem;
  }

  try {
    const opened = snapshot(await handle.stat({ bigint: true }));
    if (!sameFile(opened, snapshot(linkStats))) {
      throw new LocalFileError(
        `${show(path)} changed while it was being opened. Try again.`,
      );
    }
    if (opened.size === 0n) {
      throw new LocalFileError(`${show(path)} is empty (0 bytes).`);
    }
    const tooLarge = sizeProblem(opened.size, options);
    if (tooLarge !== undefined) {
      throw new LocalFileError(`${show(path)} ${tooLarge}`);
    }
    const size = Number(opened.size);
    const sha256 = await hashHandle(handle, size);
    if (sha256 === undefined) {
      throw new LocalFileError(
        `${show(path)} changed while it was being checked. Try again.`,
      );
    }
    const checked = snapshot(await handle.stat({ bigint: true }));
    if (!sameContentState(opened, checked)) {
      throw new LocalFileError(
        `${show(path)} changed while it was being checked. Try again.`,
      );
    }
    return localFile(handle, path, size, sha256, checked);
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** SHA-256 of exactly `size` bytes read from offset 0, or undefined if the file is shorter. */
async function hashHandle(
  handle: FileHandle,
  size: number,
): Promise<string | undefined> {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
  let position = 0;
  while (position < size) {
    const length = Math.min(buffer.length, size - position);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    if (bytesRead === 0) return undefined;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest("base64");
}

function localFile(
  handle: FileHandle,
  path: string,
  size: number,
  sha256: string,
  checked: Snapshot,
): LocalFile {
  let closed = false;
  const name = basename(path);
  return {
    path,
    name,
    size,
    contentType: contentTypeFor(name),
    sha256,
    createReadStream: () =>
      handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
    assertUnchanged: async () => {
      // Path identity first: unlinking or renaming over the file also changes
      // the open inode's ctime, which would otherwise read as "modified".
      let atPath: BigIntStats;
      try {
        atPath = await lstat(path, { bigint: true });
      } catch {
        throw new LocalFileError(
          `${show(path)} was moved or deleted after it was checked.`,
        );
      }
      if (atPath.isSymbolicLink() || !sameFile(checked, snapshot(atPath))) {
        throw new LocalFileError(
          `${show(path)} was replaced after it was checked.`,
        );
      }
      const now = snapshot(await handle.stat({ bigint: true }));
      if (!sameContentState(checked, now)) {
        throw new LocalFileError(
          `${show(path)} was modified after it was checked.`,
        );
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await handle.close();
    },
  };
}

// Content types by extension, like the AWS CLI's guess. Unknown extensions
// use application/octet-stream; file contents are never inspected.
const CONTENT_TYPES: Record<string, string> = {
  ".7z": "application/x-7z-compressed",
  ".css": "text/css",
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".eml": "message/rfc822",
  ".gif": "image/gif",
  ".gz": "application/gzip",
  ".heic": "image/heic",
  ".htm": "text/html",
  ".html": "text/html",
  ".ico": "image/vnd.microsoft.icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".svg": "image/svg+xml",
  ".tar": "application/x-tar",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".txt": "text/plain",
  ".wav": "audio/wav",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xml": "application/xml",
  ".zip": "application/zip",
};

export function contentTypeFor(name: string): string {
  return (
    CONTENT_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream"
  );
}
