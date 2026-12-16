/**
 * Runs scripts/global.sh (link and uninstall) against a temporary checkout
 * whose path contains spaces and a quote, a temporary nvm directory and a
 * temporary bin directory. A decoy `node` that exits 99 is first on PATH, so
 * any use of the active Node instead of the pinned one fails the test. The
 * real checkout, ~/.local/bin and nvm are never touched.
 */
import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import manifest from "../../package.json" with { type: "json" };

const REPO = resolve(import.meta.dirname, "../..");
const PINNED = `v${readFileSync(join(REPO, ".nvmrc"), "utf8").trim()}`;
const BUILT = join(REPO, "dist", "cli.js");

// Prints its PID and each argument; answers --version like the pinned Node.
const FAKE_NODE = `#!/bin/sh
if [ "$1" = --version ]; then echo ${PINNED}; exit 0; fi
printf 'pid=%s\\n' "$$"
for a in "$@"; do printf '[%s]\\n' "$a"; done
exit 7
`;

let base: string;
let checkout: string;
let nvmDir: string;
let binDir: string;
let decoyDir: string;

function nodePath() {
  return join(nvmDir, "versions", "node", PINNED, "bin", "node");
}

function writeExecutable(path: string, text: string) {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  // Physical path, as the script resolves it (/var is a link on macOS).
  base = realpathSync(mkdtempSync(join(tmpdir(), "bb-upload-global-")));
  checkout = join(base, "check out 'q'");
  nvmDir = join(base, "nvm dir");
  binDir = join(base, "bin dir");
  decoyDir = join(base, "decoy");
  for (const dir of [join(checkout, "scripts"), binDir, decoyDir]) {
    mkdirSync(dir, { recursive: true });
  }
  mkdirSync(join(nvmDir, "versions", "node", PINNED, "bin"), {
    recursive: true,
  });
  copyFileSync(
    join(REPO, "scripts", "global.sh"),
    join(checkout, "scripts", "global.sh"),
  );
  copyFileSync(join(REPO, ".nvmrc"), join(checkout, ".nvmrc"));
  writeExecutable(join(decoyDir, "node"), "#!/bin/sh\nexit 99\n");
});

afterEach(() => {
  // fs.rm does not follow the symbolic links inside the temporary tree.
  rmSync(base, { recursive: true, force: true });
});

function withFakeBuild() {
  writeExecutable(nodePath(), FAKE_NODE);
  mkdirSync(join(checkout, "dist"));
  writeFileSync(join(checkout, "dist", "cli.js"), "// synthetic\n");
}

type Run = { code: number; stdout: string; stderr: string; pid?: number };

function run(file: string, args: string[]): Promise<Run> {
  const env = {
    HOME: base,
    PATH: `${decoyDir}:${binDir}:/usr/bin:/bin`,
    NVM_DIR: nvmDir,
    BB_UPLOAD_BIN_DIR: binDir,
  };
  return new Promise((done) => {
    const child = execFile(
      file,
      args,
      { env, cwd: base, timeout: 20_000 },
      (error, stdout, stderr) => {
        const code = error
          ? typeof error.code === "number"
            ? error.code
            : -1
          : 0;
        done({
          code,
          stdout,
          stderr,
          ...(child.pid === undefined ? {} : { pid: child.pid }),
        });
      },
    );
  });
}

const script = () => join(checkout, "scripts", "global.sh");
const launcher = () => join(checkout, ".local", "bin", "bb-upload");
const link = () => join(binDir, "bb-upload");
const global = (...args: string[]) => run("/bin/sh", [script(), ...args]);

describe("global launcher (scripts/global.sh link)", () => {
  it("links a launcher that execs the pinned Node with the arguments unchanged", async () => {
    withFakeBuild();
    const linked = await global("link");
    expect(linked.code).toBe(0);
    expect(readlinkSync(link())).toBe(launcher());
    expect(lstatSync(launcher()).mode & 0o777).toBe(0o755);

    const args = ["a b.pdf", "it's", '"x"', "$HOME", "*", "", "--dest", "p/"];
    const result = await run(link(), args);
    // The fake Node's exit status comes back unchanged.
    expect(result.code).toBe(7);
    const [pid, ...received] = result.stdout.trimEnd().split("\n");
    // Same PID: the launcher shell was replaced (exec), not kept as a parent.
    expect(pid).toBe(`pid=${result.pid}`);
    expect(received).toEqual(
      [join(checkout, "dist", "cli.js"), ...args].map((a) => `[${a}]`),
    );
  });

  it("can be run again over its own link", async () => {
    withFakeBuild();
    expect((await global("link")).code).toBe(0);
    const again = await global("link");
    expect(again.code).toBe(0);
    expect(readlinkSync(link())).toBe(launcher());
  });

  it("never replaces an existing bb-upload it did not create", async () => {
    withFakeBuild();
    writeExecutable(link(), "#!/bin/sh\necho other\n");
    const file = await global("link");
    expect(file.code).toBe(1);
    expect(file.stderr).toContain("already exists and is not this checkout");
    expect(readFileSync(link(), "utf8")).toBe("#!/bin/sh\necho other\n");
    expect(existsSync(launcher())).toBe(false);

    rmSync(link());
    symlinkSync("/usr/bin/true", link());
    expect((await global("link")).code).toBe(1);
    expect(readlinkSync(link())).toBe("/usr/bin/true");
  });

  it("refuses without the pinned Node and links nothing", async () => {
    mkdirSync(join(checkout, "dist"));
    writeFileSync(join(checkout, "dist", "cli.js"), "// synthetic\n");
    const result = await global("link");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Node.js ${PINNED} was not found`);
    expect(existsSync(link())).toBe(false);
  });

  it("refuses a Node binary that reports another version", async () => {
    withFakeBuild();
    writeExecutable(nodePath(), "#!/bin/sh\necho v22.0.0\n");
    const result = await global("link");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`reports v22.0.0, expected ${PINNED}`);
  });

  it("explains, with exit 127, a pinned Node removed after installation", async () => {
    withFakeBuild();
    expect((await global("link")).code).toBe(0);
    rmSync(nodePath());
    const result = await run(link(), ["--version"]);
    expect(result.code).toBe(127);
    expect(result.stderr).toContain("Node.js was not found at");
    expect(result.stderr).toContain("pnpm global:install");
  });
});

describe("global launcher (scripts/global.sh uninstall)", () => {
  it("removes its link and launcher", async () => {
    withFakeBuild();
    expect((await global("link")).code).toBe(0);
    const result = await global("uninstall");
    expect(result.code).toBe(0);
    expect(existsSync(link())).toBe(false);
    expect(existsSync(join(checkout, ".local"))).toBe(false);
    expect(existsSync(join(checkout, "dist", "cli.js"))).toBe(true);
  });

  it("leaves a bb-upload it did not create", async () => {
    writeExecutable(link(), "#!/bin/sh\necho other\n");
    const result = await global("uninstall");
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("left unchanged");
    expect(readFileSync(link(), "utf8")).toBe("#!/bin/sh\necho other\n");
  });
});

// The built CLI through the launcher, with Node 26 never on PATH.
describe.skipIf(!existsSync(BUILT) || process.version !== PINNED)(
  "global launcher with the built CLI and the real pinned Node",
  () => {
    it("ignores the active Node and keeps exit codes", async () => {
      symlinkSync(process.execPath, nodePath());
      symlinkSync(join(REPO, "dist"), join(checkout, "dist"));
      expect((await global("link")).code).toBe(0);

      const version = await run(link(), ["--version"]);
      expect(version).toMatchObject({
        code: 0,
        stdout: `${manifest.version}\n`,
        stderr: "",
      });

      const missing = await run(link(), [
        "no such file.pdf",
        "--dest",
        "a/",
        "--dry-run",
      ]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("no such file.pdf");
      expect(missing.stderr).toContain("No file was uploaded");
    });
  },
);
