import { select, Separator } from "@inquirer/prompts";
import type { FolderListing, PrefixStatus } from "./s3.ts";
import {
  escapeForTerminal,
  hasUnsafeTerminalCharacters,
  InterruptedError,
  isPromptInterrupt,
} from "./terminal.ts";

// ---------------------------------------------------------------------------
// Prefix rules

/** S3 keys are at most 1024 UTF-8 bytes; leave room for at least a 1-byte file name. */
const MAX_PREFIX_BYTES = 1023;

export type PrefixValidation =
  | { readonly ok: true; readonly prefix: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Checks a typed destination (--dest) without changing its meaning. "/" alone
 * means the bucket root. A missing trailing "/" is added; nothing else is
 * rewritten (no case folding, Unicode normalization or whitespace trimming).
 * Folders chosen by navigation already exist in S3 and are used as-is.
 */
export function normalizeDestinationPrefix(input: string): PrefixValidation {
  if (input === "/") return { ok: true, prefix: "" };
  if (input === "") {
    return {
      ok: false,
      reason: 'the destination is empty (use "/" for the bucket root)',
    };
  }
  if (input.startsWith("/")) {
    return {
      ok: false,
      reason:
        'the destination must not start with "/" (S3 keys are relative to the bucket)',
    };
  }
  const prefix = input.endsWith("/") ? input : `${input}/`;
  return validatePrefix(prefix);
}

/** Rules for a typed, non-root destination prefix that ends with "/". */
export function validatePrefix(prefix: string): PrefixValidation {
  if (hasUnsafeTerminalCharacters(prefix)) {
    return {
      ok: false,
      reason: "the destination contains control or formatting characters",
    };
  }
  if (prefix.includes("\\")) {
    return {
      ok: false,
      reason: 'the destination contains "\\" (use "/" between folders)',
    };
  }
  const segments = prefix.slice(0, -1).split("/");
  for (const segment of segments) {
    if (segment === "") {
      return {
        ok: false,
        reason: 'the destination contains an empty folder name ("//")',
      };
    }
    if (segment === "." || segment === "..") {
      return {
        ok: false,
        reason: 'the destination contains a "." or ".." folder name',
      };
    }
    if (segment.trim() !== segment) {
      return {
        ok: false,
        reason:
          "a folder name in the destination starts or ends with whitespace",
      };
    }
  }
  if (Buffer.byteLength(prefix, "utf8") > MAX_PREFIX_BYTES) {
    return {
      ok: false,
      reason: "the destination is longer than S3 allows for a key",
    };
  }
  return { ok: true, prefix };
}

/** S3 object keys are at most 1,024 bytes of UTF-8. */
export const MAX_KEY_BYTES = 1024;

/** Problems with a local file name used as the last key segment, or undefined if it is usable. */
export function fileNameProblem(name: string): string | undefined {
  if (name === "" || name === "." || name === "..") {
    return "the file name is empty or a relative path segment";
  }
  if (name.includes("/") || name.includes("\\")) {
    return 'the file name contains "/" or "\\"';
  }
  if (hasUnsafeTerminalCharacters(name)) {
    return "the file name contains control or formatting characters";
  }
  if (name.trim() !== name) {
    return "the file name starts or ends with whitespace";
  }
  return undefined;
}

export type ObjectKeyValidation =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly reason: string };

/**
 * The final object key: the destination prefix, unchanged, followed by the
 * file name, unchanged. The same rules apply whether the prefix was typed
 * (--dest) or chosen by navigation; a prefix that breaks them is refused,
 * never rewritten.
 */
export function buildObjectKey(
  prefix: string,
  fileName: string,
): ObjectKeyValidation {
  if (prefix !== "") {
    const folder = validatePrefix(prefix);
    if (!folder.ok) {
      return {
        ok: false,
        reason: `this folder cannot be used as an upload destination: ${folder.reason}`,
      };
    }
  }
  const nameProblem = fileNameProblem(fileName);
  if (nameProblem !== undefined) return { ok: false, reason: nameProblem };
  const key = prefix + fileName;
  const bytes = Buffer.byteLength(key, "utf8");
  if (bytes > MAX_KEY_BYTES) {
    return {
      ok: false,
      reason: `the object key would be ${bytes} bytes of UTF-8, more than the S3 limit of ${MAX_KEY_BYTES}`,
    };
  }
  return { ok: true, key };
}

export function parentPrefix(prefix: string): string {
  if (prefix === "") return "";
  const withoutSlash = prefix.slice(0, -1);
  return withoutSlash.slice(0, withoutSlash.lastIndexOf("/") + 1);
}

// ---------------------------------------------------------------------------
// Display (escaped; raw values are never altered)

export function displayDestination(bucket: string, prefix: string): string {
  return `s3://${bucket}/${escapeForTerminal(prefix)}`;
}

/** The child folder name relative to its parent, quoted when its edges are invisible. */
export function displayFolderName(parent: string, folder: string): string {
  const name = folder.slice(parent.length, -1);
  const escaped = escapeForTerminal(name);
  const quoted = name === "" || name.trim() !== name ? `"${escaped}"` : escaped;
  return `${quoted}/`;
}

export function describePrefixStatus(status: PrefixStatus): string {
  switch (status) {
    case "exists":
      return "existing folder";
    case "empty":
      return "new or empty folder (nothing is visible under this prefix)";
    case "access-denied":
      return "unverified (listing this prefix is not permitted)";
  }
}

// ---------------------------------------------------------------------------
// Navigation

/** Stop loading a level after this many pages in one go; the user can load more. */
const MAX_PAGES_PER_LOAD = 5;

export interface LevelView {
  readonly prefix: string;
  readonly folders: readonly string[];
  readonly objectCount: number;
  readonly hasMarker: boolean;
  readonly hasMore: boolean;
  readonly denied: boolean;
  /** Why this folder cannot be chosen as the upload destination, if it cannot. */
  readonly unusableReason?: string;
}

export type NavigationAction =
  | { readonly type: "open"; readonly prefix: string }
  | { readonly type: "select" }
  | { readonly type: "back" }
  | { readonly type: "more" }
  | { readonly type: "cancel" };

export interface NavigationDependencies {
  readonly listPage: (prefix: string, token?: string) => Promise<FolderListing>;
  readonly choose: (view: LevelView) => Promise<NavigationAction>;
  /** Returns why a folder cannot be the destination (it can still be browsed). */
  readonly unusableReason?: (prefix: string) => string | undefined;
}

export interface DestinationChoice {
  readonly prefix: string;
  readonly status: PrefixStatus;
}

interface Level {
  prefix: string;
  folders: string[];
  seen: Set<string>;
  objectCount: number;
  hasMarker: boolean;
  nextToken?: string;
  denied: boolean;
  started: boolean;
}

function newLevel(prefix: string): Level {
  return {
    prefix,
    folders: [],
    seen: new Set(),
    objectCount: 0,
    hasMarker: false,
    denied: false,
    started: false,
  };
}

/** Loads pages until new folders appear, the listing ends, or the page budget is used. */
async function loadMore(
  level: Level,
  deps: NavigationDependencies,
): Promise<void> {
  const foldersBefore = level.folders.length;
  for (let page = 0; page < MAX_PAGES_PER_LOAD; page += 1) {
    if (level.started && level.nextToken === undefined) return;
    const result = await deps.listPage(level.prefix, level.nextToken);
    level.started = true;
    if (result.status === "access-denied") {
      level.denied = true;
      delete level.nextToken;
      return;
    }
    for (const folder of result.page.folders) {
      if (!level.seen.has(folder)) {
        level.seen.add(folder);
        level.folders.push(folder);
      }
    }
    level.objectCount += result.page.objectCount;
    level.hasMarker ||= result.page.hasMarker;
    if (result.page.nextToken === undefined) delete level.nextToken;
    else level.nextToken = result.page.nextToken;
    if (level.folders.length > foldersBefore) return;
  }
}

function statusOf(level: Level): PrefixStatus {
  if (level.prefix === "") return "exists";
  if (level.denied) return "access-denied";
  return level.folders.length > 0 || level.objectCount > 0 || level.hasMarker
    ? "exists"
    : "empty";
}

function viewOf(level: Level, deps: NavigationDependencies): LevelView {
  const unusableReason = deps.unusableReason?.(level.prefix);
  return {
    prefix: level.prefix,
    folders: [...level.folders],
    objectCount: level.objectCount,
    hasMarker: level.hasMarker,
    hasMore: level.nextToken !== undefined,
    denied: level.denied,
    ...(unusableReason === undefined ? {} : { unusableReason }),
  };
}

/**
 * Interactive folder navigation, one level at a time. Returns the chosen
 * prefix (raw, as S3 reported it) or undefined when the user cancels. A
 * folder for which `unusableReason` returns a reason can be browsed but not
 * chosen.
 */
export async function navigateToDestination(
  deps: NavigationDependencies,
): Promise<DestinationChoice | undefined> {
  let level = newLevel("");
  await loadMore(level, deps);
  for (;;) {
    const view = viewOf(level, deps);
    const action = await deps.choose(view);
    switch (action.type) {
      case "cancel":
        return undefined;
      case "select":
        if (view.unusableReason === undefined) {
          return { prefix: level.prefix, status: statusOf(level) };
        }
        break;
      case "back":
        if (level.prefix !== "") {
          level = newLevel(parentPrefix(level.prefix));
          await loadMore(level, deps);
        }
        break;
      case "more":
        await loadMore(level, deps);
        break;
      case "open":
        if (level.seen.has(action.prefix)) {
          level = newLevel(action.prefix);
          await loadMore(level, deps);
        }
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Terminal prompt (arrow keys and Enter)

function summary(view: LevelView): string {
  if (view.denied) return "Listing this folder is not permitted.";
  const parts: string[] = [];
  parts.push(`${view.folders.length}${view.hasMore ? "+" : ""} folder(s)`);
  parts.push(
    `${view.objectCount}${view.hasMore ? "+" : ""} file(s) at this level`,
  );
  if (
    view.prefix !== "" &&
    view.folders.length === 0 &&
    view.objectCount === 0
  ) {
    parts.push(view.hasMarker ? "empty folder" : "nothing visible");
  }
  return parts.join(", ");
}

type Choice = {
  name: string;
  value: NavigationAction;
  disabled?: string;
};

export function buildChoices(
  bucket: string,
  view: LevelView,
): (Choice | Separator)[] {
  const choices: (Choice | Separator)[] = [
    {
      name: `Use this folder: ${displayDestination(bucket, view.prefix)}`,
      value: { type: "select" },
      ...(view.unusableReason === undefined
        ? {}
        : { disabled: `(cannot upload here: ${view.unusableReason})` }),
    },
  ];
  if (view.prefix !== "") {
    choices.push({ name: ".. Parent folder", value: { type: "back" } });
  }
  choices.push({ name: "Cancel", value: { type: "cancel" } });
  if (view.folders.length > 0 || view.hasMore) choices.push(new Separator());
  for (const folder of view.folders) {
    choices.push({
      name: displayFolderName(view.prefix, folder),
      value: { type: "open", prefix: folder },
    });
  }
  if (view.hasMore) {
    choices.push({ name: "Load more...", value: { type: "more" } });
  }
  return choices;
}

/** Renders one level with @inquirer/prompts select. Ctrl+C throws InterruptedError. */
export async function promptForAction(
  bucket: string,
  view: LevelView,
  context?: Parameters<typeof select>[1],
): Promise<NavigationAction> {
  try {
    return await select<NavigationAction>(
      {
        message: `${displayDestination(bucket, view.prefix)}  (${summary(view)})`,
        choices: buildChoices(bucket, view),
        pageSize: 15,
        loop: false,
      },
      context,
    );
  } catch (error) {
    if (isPromptInterrupt(error)) throw new InterruptedError();
    throw error;
  }
}
