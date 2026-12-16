import { PassThrough } from "node:stream";
import { Separator } from "@inquirer/prompts";
import { describe, expect, it, vi } from "vitest";
import {
  buildChoices,
  buildObjectKey,
  fileNameProblem,
  MAX_KEY_BYTES,
  describePrefixStatus,
  displayDestination,
  displayFolderName,
  navigateToDestination,
  normalizeDestinationPrefix,
  parentPrefix,
  promptForAction,
  type LevelView,
  type NavigationAction,
} from "../../src/destination.ts";
import type { FolderListing, FolderPage } from "../../src/s3.ts";
import { InterruptedError } from "../../src/terminal.ts";

describe("normalizeDestinationPrefix", () => {
  it.each([
    ["/", ""],
    ["legal", "legal/"],
    ["legal/", "legal/"],
    ["legal/pdf", "legal/pdf/"],
    ["Legal/PDF/", "Legal/PDF/"],
    ["Q1 Reports/2026", "Q1 Reports/2026/"],
    ["R\u00e9sum\u00e9s/", "R\u00e9sum\u00e9s/"],
    ["\u6587\u66f8", "\u6587\u66f8/"],
    ["a.b/..c/...", "a.b/..c/.../"],
  ])("accepts %j as %j without rewriting it", (input, prefix) => {
    expect(normalizeDestinationPrefix(input)).toEqual({ ok: true, prefix });
  });

  it("does not apply Unicode normalization", () => {
    const decomposed = "Re\u0301sume\u0301/";
    expect(normalizeDestinationPrefix(decomposed)).toEqual({
      ok: true,
      prefix: decomposed,
    });
  });

  it.each([
    ["", "empty"],
    ["/legal", 'must not start with "/"'],
    ["//", 'must not start with "/"'],
    ["legal//pdf", "empty folder name"],
    ["legal/./pdf", '"." or ".."'],
    ["legal/../pdf", '"." or ".."'],
    ["..", '"." or ".."'],
    [" legal/", "whitespace"],
    ["legal /pdf", "whitespace"],
    ["legal\\pdf", '"\\"'],
    ["legal/\u001b[2J/", "control or formatting"],
    ["legal/\u202eevil/", "control or formatting"],
    ["legal/\tx/", "control or formatting"],
    ["a".repeat(1023), "longer than S3 allows"],
    ["\u6587".repeat(342), "longer than S3 allows"],
  ])("rejects %j (%s)", (input, reason) => {
    const result = normalizeDestinationPrefix(input);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(reason);
  });

  it("accepts a prefix of exactly 1023 UTF-8 bytes", () => {
    expect(normalizeDestinationPrefix("a".repeat(1022)).ok).toBe(true);
  });
});

describe("parentPrefix", () => {
  it.each([
    ["", ""],
    ["legal/", ""],
    ["legal/pdf/", "legal/"],
    ["a/b/c/", "a/b/"],
    ["a//", "a/"],
    [" x /y/", " x /"],
  ])("parent of %j is %j", (prefix, parent) => {
    expect(parentPrefix(prefix)).toBe(parent);
  });
});

describe("display helpers", () => {
  it("shows the full destination with unsafe characters escaped", () => {
    expect(displayDestination("example-bucket", "")).toBe(
      "s3://example-bucket/",
    );
    expect(displayDestination("example-bucket", "a/\u001b[31m/")).toBe(
      "s3://example-bucket/a/\\u{1b}[31m/",
    );
  });

  it.each([
    ["legal/", "legal/pdf/", "pdf/"],
    ["", "Q1 Reports/", "Q1 Reports/"],
    ["", " padded /", '" padded "/'],
    ["a/", "a//", '""/'],
    ["", "x\u202ey/", "x\\u{202e}y/"],
  ])("names child %j of %j as %j", (parent, folder, shown) => {
    expect(displayFolderName(parent, folder)).toBe(shown);
  });

  it("describes each destination status", () => {
    expect(describePrefixStatus("exists")).toBe("existing folder");
    expect(describePrefixStatus("empty")).toBe(
      "new or empty folder (nothing is visible under this prefix)",
    );
    expect(describePrefixStatus("access-denied")).toBe(
      "unverified (listing this prefix is not permitted)",
    );
  });
});

// ---------------------------------------------------------------------------

function page(partial: Partial<FolderPage>): FolderListing {
  return {
    status: "ok",
    page: { folders: [], objectCount: 0, hasMarker: false, ...partial },
  };
}

/** Pages served per prefix, keyed by continuation token ("" for the first page). */
type Pages = Record<string, Record<string, FolderListing>>;

function harness(pages: Pages, actions: NavigationAction[]) {
  const views: LevelView[] = [];
  const queue = [...actions];
  const listPage = vi.fn(async (prefix: string, token?: string) => {
    const result = pages[prefix]?.[token ?? ""];
    if (result === undefined)
      throw new Error(`unexpected listing ${prefix} ${token}`);
    return result;
  });
  const choose = vi.fn(async (view: LevelView) => {
    views.push(view);
    const next = queue.shift();
    if (next === undefined) throw new Error("no scripted action left");
    return next;
  });
  return { deps: { listPage, choose }, views, listPage };
}

describe("navigateToDestination", () => {
  it("starts at the bucket root and returns the root when selected", async () => {
    const { deps, views } = harness({ "": { "": page({ folders: ["a/"] }) } }, [
      { type: "select" },
    ]);
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: "",
      status: "exists",
    });
    expect(views[0]).toMatchObject({
      prefix: "",
      folders: ["a/"],
      hasMore: false,
    });
  });

  it("returns undefined on cancel", async () => {
    const { deps } = harness({ "": { "": page({}) } }, [{ type: "cancel" }]);
    await expect(navigateToDestination(deps)).resolves.toBeUndefined();
  });

  it("navigates into nested folders and back to the parent", async () => {
    const { deps, views, listPage } = harness(
      {
        "": { "": page({ folders: ["legal/"] }) },
        "legal/": { "": page({ folders: ["legal/pdf/"], hasMarker: true }) },
        "legal/pdf/": { "": page({ objectCount: 2 }) },
      },
      [
        { type: "open", prefix: "legal/" },
        { type: "open", prefix: "legal/pdf/" },
        { type: "back" },
        { type: "select" },
      ],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: "legal/",
      status: "exists",
    });
    expect(views.map((v) => v.prefix)).toEqual([
      "",
      "legal/",
      "legal/pdf/",
      "legal/",
    ]);
    expect(views[2]).toMatchObject({ folders: [], objectCount: 2 });
    // Going back re-lists the parent rather than using a stale copy.
    expect(listPage.mock.calls.map((c) => c[0])).toEqual([
      "",
      "legal/",
      "legal/pdf/",
      "legal/",
    ]);
  });

  it("ignores back at the root and opening a folder that was not listed", async () => {
    const { deps, listPage } = harness(
      { "": { "": page({ folders: ["a/"] }) } },
      [
        { type: "back" },
        { type: "open", prefix: "../escape/" },
        { type: "select" },
      ],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: "",
      status: "exists",
    });
    expect(listPage).toHaveBeenCalledOnce();
  });

  it("reports an empty folder marker as an existing, empty folder", async () => {
    const { deps, views } = harness(
      {
        "": { "": page({ folders: ["empty/"] }) },
        "empty/": { "": page({ hasMarker: true }) },
      },
      [{ type: "open", prefix: "empty/" }, { type: "select" }],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: "empty/",
      status: "exists",
    });
    expect(views[1]).toMatchObject({
      folders: [],
      objectCount: 0,
      hasMarker: true,
    });
  });

  it("reports a folder with nothing visible as empty", async () => {
    const { deps } = harness(
      {
        "": { "": page({ folders: ["gone/"] }) },
        "gone/": { "": page({}) },
      },
      [{ type: "open", prefix: "gone/" }, { type: "select" }],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: "gone/",
      status: "empty",
    });
  });

  it("reports a folder that may not be listed as access-denied, and still allows choosing it", async () => {
    const { deps, views } = harness(
      {
        "": { "": page({ folders: ["private/"] }) },
        "private/": { "": { status: "access-denied" } },
      },
      [{ type: "open", prefix: "private/" }, { type: "select" }],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: "private/",
      status: "access-denied",
    });
    expect(views[1]).toMatchObject({
      denied: true,
      hasMore: false,
      folders: [],
    });
  });

  it("keeps loading pages until new folders appear, then offers more", async () => {
    // S3 merges keys and prefixes in one sorted sequence, so a page can hold only objects.
    const { deps, views, listPage } = harness(
      {
        "": {
          "": page({ objectCount: 3, nextToken: "t1" }),
          t1: page({ folders: ["b/"], nextToken: "t2" }),
          t2: page({ folders: ["c/"] }),
        },
      },
      [{ type: "more" }, { type: "select" }],
    );
    await navigateToDestination(deps);
    expect(views[0]).toMatchObject({
      folders: ["b/"],
      objectCount: 3,
      hasMore: true,
    });
    expect(views[1]).toMatchObject({ folders: ["b/", "c/"], hasMore: false });
    expect(listPage.mock.calls).toEqual([
      ["", undefined],
      ["", "t1"],
      ["", "t2"],
    ]);
  });

  it("drops duplicate folders reported on different pages", async () => {
    const { deps, views } = harness(
      {
        "": {
          "": page({ folders: ["a/", "b/"], nextToken: "t1" }),
          t1: page({ folders: ["b/", "c/"] }),
        },
      },
      [{ type: "more" }, { type: "select" }],
    );
    await navigateToDestination(deps);
    expect(views[1]?.folders).toEqual(["a/", "b/", "c/"]);
  });

  it("stops after a page budget when no folders appear, without fetching the whole level", async () => {
    const pages: Record<string, FolderListing> = {};
    for (let i = 0; i < 20; i += 1) {
      pages[i === 0 ? "" : `t${i}`] = page({
        objectCount: 1000,
        nextToken: `t${i + 1}`,
      });
    }
    const { deps, views, listPage } = harness({ "": pages }, [
      { type: "cancel" },
    ]);
    await navigateToDestination(deps);
    expect(listPage).toHaveBeenCalledTimes(5);
    expect(views[0]).toMatchObject({
      folders: [],
      objectCount: 5000,
      hasMore: true,
    });
  });

  it("preserves spaces, case and Unicode in returned prefixes", async () => {
    const name = "Legal/Q1 R\u00e9sum\u00e9s \u6587\u66f8/";
    const { deps } = harness(
      {
        "": { "": page({ folders: ["Legal/", "legal/"] }) },
        "Legal/": { "": page({ folders: [name] }) },
        [name]: { "": page({ objectCount: 1 }) },
      },
      [
        { type: "open", prefix: "Legal/" },
        { type: "open", prefix: name },
        { type: "select" },
      ],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: name,
      status: "exists",
    });
  });

  it("allows choosing an existing S3 folder whose name a typed --dest would reject", async () => {
    const odd = " padded /";
    const { deps } = harness(
      {
        "": { "": page({ folders: [odd] }) },
        [odd]: { "": page({ objectCount: 1 }) },
      },
      [{ type: "open", prefix: odd }, { type: "select" }],
    );
    await expect(navigateToDestination(deps)).resolves.toEqual({
      prefix: odd,
      status: "exists",
    });
  });

  it("propagates listing failures", async () => {
    const failure = new Error("network");
    const { deps } = harness({}, []);
    deps.listPage.mockRejectedValueOnce(failure);
    await expect(navigateToDestination(deps)).rejects.toBe(failure);
  });
});

// ---------------------------------------------------------------------------

const VIEW: LevelView = {
  prefix: "legal/",
  folders: ["legal/pdf/", "legal/Q1 Reports/"],
  objectCount: 1,
  hasMarker: true,
  hasMore: true,
  denied: false,
};

describe("buildChoices", () => {
  it("puts actions first, then folders, then load more", () => {
    const choices = buildChoices("example-bucket", VIEW);
    const labels = choices.map((c) =>
      c instanceof Separator ? "---" : c.name,
    );
    expect(labels).toEqual([
      "Use this folder: s3://example-bucket/legal/",
      ".. Parent folder",
      "Cancel",
      "---",
      "pdf/",
      "Q1 Reports/",
      "Load more...",
    ]);
  });

  it("has no parent entry or separator at an empty root", () => {
    const choices = buildChoices("example-bucket", {
      ...VIEW,
      prefix: "",
      folders: [],
      hasMore: false,
    });
    expect(
      choices.map((c) => (c instanceof Separator ? "---" : c.name)),
    ).toEqual(["Use this folder: s3://example-bucket/", "Cancel"]);
  });
});

describe("promptForAction (real select prompt)", () => {
  function drive(keys: string[], view: LevelView = VIEW) {
    const input = new PassThrough();
    const output = new PassThrough();
    let screen = "";
    output.on("data", (chunk: Buffer) => {
      screen += chunk.toString("utf8");
    });
    const result = promptForAction("example-bucket", view, { input, output });
    let delay = 20;
    for (const key of keys) {
      setTimeout(() => input.write(key), delay);
      delay += 10;
    }
    return { result, screen: () => screen };
  }

  const DOWN = "\u001b[B";
  const ENTER = "\r";

  it("selects the current folder with Enter", async () => {
    await expect(drive([ENTER]).result).resolves.toEqual({ type: "select" });
  });

  it("moves with arrow keys to open a folder, keeping the raw prefix", async () => {
    // Use this folder, Parent, Cancel, (separator skipped), pdf/, Q1 Reports/
    await expect(
      drive([DOWN, DOWN, DOWN, DOWN, ENTER]).result,
    ).resolves.toEqual({
      type: "open",
      prefix: "legal/Q1 Reports/",
    });
  });

  it("chooses the parent folder", async () => {
    await expect(drive([DOWN, ENTER]).result).resolves.toEqual({
      type: "back",
    });
  });

  it("turns Ctrl+C into InterruptedError, not a menu cancel", async () => {
    await expect(drive(["\u0003"]).result).rejects.toBeInstanceOf(
      InterruptedError,
    );
  });

  it("shows the current destination and escapes unsafe folder names", async () => {
    const run = drive([ENTER], {
      ...VIEW,
      folders: ["legal/\u001b[2Jx/"],
      hasMore: false,
    });
    await run.result;
    expect(run.screen()).toContain("s3://example-bucket/legal/");
    expect(run.screen()).toContain("\\u{1b}[2Jx/");
    expect(run.screen()).not.toContain("\u001b[2Jx");
  });
});

// ---------------------------------------------------------------------------
// Phase 5: the final object key

describe("buildObjectKey", () => {
  it.each([
    ["", "report.pdf", "report.pdf"],
    ["legal/pdf/", "report.pdf", "legal/pdf/report.pdf"],
    [
      "Q1 Reports/",
      "R\u00e9sum\u00e9 2026.pdf",
      "Q1 Reports/R\u00e9sum\u00e9 2026.pdf",
    ],
    ["Legal/", "Re\u0301sume\u0301.PDF", "Legal/Re\u0301sume\u0301.PDF"],
    ["\u6587\u66f8/", "\u6587\u66f8.txt", "\u6587\u66f8/\u6587\u66f8.txt"],
  ])("joins %j and %j without rewriting either", (prefix, name, key) => {
    expect(buildObjectKey(prefix, name)).toEqual({ ok: true, key });
  });

  it("accepts exactly 1,024 UTF-8 bytes and rejects 1,025", () => {
    expect(MAX_KEY_BYTES).toBe(1024);
    const prefix = `${"a".repeat(1013)}/`;
    expect(buildObjectKey(prefix, "report.pdf")).toMatchObject({ ok: true });
    expect(buildObjectKey(`a${prefix}`, "report.pdf")).toMatchObject({
      ok: false,
      reason: expect.stringContaining("1025 bytes"),
    });
  });

  it("counts multi-byte characters as UTF-8 bytes, not characters", () => {
    const prefix = `${"\u00e9".repeat(500)}/`; // 1001 bytes, 501 characters
    expect(buildObjectKey(prefix, "a".repeat(23))).toMatchObject({ ok: true });
    expect(buildObjectKey(prefix, "a".repeat(24))).toMatchObject({ ok: false });
  });

  it.each([
    ["legal//", "empty folder name"],
    ["legal/../", '"." or ".."'],
    [" padded /", "whitespace"],
    ["legal/\u001b[2J/", "control or formatting characters"],
    ["back\\slash/", '"\\"'],
  ])("refuses, without changing, an S3 folder %j", (prefix, reason) => {
    const result = buildObjectKey(prefix, "report.pdf");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(
      "this folder cannot be used as an upload destination",
    );
    expect(!result.ok && result.reason).toContain(reason);
  });
});

describe("fileNameProblem", () => {
  it.each([
    "report.pdf",
    "R\u00e9sum\u00e9.pdf",
    "a b c.txt",
    "no-extension",
    ".hidden",
  ])("accepts %j", (name) => {
    expect(fileNameProblem(name)).toBeUndefined();
  });

  it.each([
    ["", "empty"],
    [".", "relative path segment"],
    ["..", "relative path segment"],
    ["a\\b.pdf", '"/" or "\\"'],
    [" report.pdf", "whitespace"],
    ["report.pdf ", "whitespace"],
    ["re\u202eport.pdf", "control or formatting"],
    ["line\nbreak.pdf", "control or formatting"],
  ])("rejects %j", (name, reason) => {
    expect(fileNameProblem(name)).toContain(reason);
  });
});

describe("navigation with unusable destinations", () => {
  it("lets an unusable folder be browsed but not chosen", async () => {
    const { deps, views } = harness(
      {
        "": { "": page({ folders: [" padded/"] }) },
        " padded/": { "": page({ objectCount: 1 }) },
      },
      [
        { type: "open", prefix: " padded/" },
        { type: "select" },
        { type: "back" },
        { type: "select" },
      ],
    );
    const result = await navigateToDestination({
      ...deps,
      unusableReason: (prefix) => {
        const key = buildObjectKey(prefix, "report.pdf");
        return key.ok ? undefined : key.reason;
      },
    });
    expect(result).toEqual({ prefix: "", status: "exists" });
    expect(
      views.map((v) => [v.prefix, v.unusableReason !== undefined]),
    ).toEqual([
      ["", false],
      [" padded/", true],
      [" padded/", true],
      ["", false],
    ]);
  });

  it("shows the reason on a disabled choice", () => {
    const choices = buildChoices("example-bucket", {
      ...VIEW,
      unusableReason: "the reason",
    });
    const first = choices[0];
    expect(first instanceof Separator ? undefined : first?.disabled).toBe(
      "(cannot upload here: the reason)",
    );
  });
});
