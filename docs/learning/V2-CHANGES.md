# bb-upload v2: what changed and why

Read [BASIC-WORKFLOW.md](BASIC-WORKFLOW.md) first if the tool is new to you.
This guide follows the v2 changes through the source. It names files and
functions rather than line numbers, so it survives edits. All names are
fictional.

## 1. The shape of the change

```text
runCli
  buildProgram().parse ........ --help, --version stop inside commander
  --guide ..................... formatGuide, then stop
  normalizeDestinationPrefix
  terminal checks ............. no file and no terminal: exit 2
  runChecksAndUpload
    promptForFilePath ......... only when no argument          (new)
    openFile -> openLocalFile . size limits, hash, open handle (changed)
    loadConfig ................ one or many buckets            (changed)
    selectBucket .............. --bucket, v1 entry, or ask     (new)
    promptForBucket ........... only when asked                (new)
    ---- first AWS request ----
    authenticate, verifyBucket, folder choice, summary, confirm
    uploadObject .............. survives a read error          (changed)
```

The design idea to remember: everything after bucket selection still receives
**one** `AppConfig`. `auth.ts`, `s3.ts` and `overview.ts` did not have to learn
that several buckets exist.

## 2. The stream error fix (`uploadObject`, `src/upload.ts`)

**Problem.** `file.createReadStream()` is piped into the HTTP request by the
SDK. In Node, `source.pipe(destination)` forwards data, **not errors**. An
`error` event with no listener is thrown as an uncaught exception, so a disk or
network-drive failure crashed the process with exit 1, which promises that
nothing was uploaded.

**Fix.**

1. `body.on("error", ...)` listens, which stops the crash.
2. The listener calls `readFailure.abort()`, so the request ends now instead of
   waiting for the idle timeout.
3. `AbortSignal.any([abortSignal, readFailure.signal])` gives the request one
   signal that fires for either Ctrl+C or a read failure.
4. In `catch`, a failure with no HTTP status after a read error is
   **uncertain** (exit 3). If S3 had already answered, for example 412, that
   answer stands.

**Concepts.** `EventEmitter` error semantics; `AbortController` and signal
composition; the difference between "rejected" (S3 told us) and "uncertain"
(nobody told us).

**Tests.** `test/unit/upload.test.ts` (fake client), `upload-sdk.test.ts` (real
SDK transport against a loopback server), `cli.test.ts` (exit 3 and cleanup).

## 3. Large files (`src/local-file.ts`)

- `MAX_UPLOAD_BYTES` (100 MiB) and `MAX_LARGE_UPLOAD_BYTES` (200 MiB).
- `sizeProblem` checks the absolute limit **first**, so a 250 MiB file is never
  told to add a flag that would not help.
- `openLocalFile` calls it on the size from the open handle, **before** hashing.
  `runChecksAndUpload` opens the file before loading configuration, so no
  oversized file can reach AWS.
- `formatSize` shows exact bytes: rounding would print 100 MiB + 1 byte as
  "100.0 MiB, larger than 100.0 MiB".
- `sendAndReport` prints `Uploading ...` because the transfer is silent.

**Why still one PutObject?** S3 allows 5 GB per request. The body is streamed
with backpressure (the reader pauses when the socket is full), so the whole
file is never in memory. Multipart upload would add four AWS operations,
cleanup of abandoned parts and a new set of outcomes. The cost of this choice:
no resume and no progress.

**Know the limits.** The 60-second socket timeout measures silence, not total
time. The upload's headers are signed once, before the body. Neither has been
checked against real S3 at 200 MiB.

## 4. File path prompt (`src/prompts.ts`)

`promptForFilePath` returns exactly what was typed. A shell removes quoting
before your program sees `argv`; a prompt does not. The first v2 version took
every answer literally, and manual acceptance showed that a path copied in
Finder can arrive as `it\'s\ a\ file.txt`.

`openPromptedPath` (`src/local-file.ts`) is **literal first**:

1. Open the answer as entered, with all the normal validation.
2. Only if `LocalFileError.absent` is true (nothing exists there, or the name is
   too long to exist), try
   `unescapeShellPath`. A permission error or an empty file is a real answer
   about a real file and is reported as it is.
3. If the decoded path does not exist either, report what you typed.

`unescapeShellPath` accepts a backslash only before a space or ASCII
punctuation other than `/`, so `C:\new` is never rewritten. It is a string
replacement: no shell, `eval`, variable or wildcard expansion is involved.
Retrying through the same opener, instead of testing for existence first,
avoids a check-then-use gap.

`runCli` uses `program.args[0]` without a default, so **missing** (ask) and
**empty** (`""`, an error) stay different. The answer goes through the same
`openFile` as an argument, so validation exists once. `isPromptInterrupt`
turns Ctrl+C into `InterruptedError`, which `reportFailure` maps to exit 130.

## 5. Several buckets (`src/config.ts`)

- `parseConfig` still validates the flat v1 object.
- `parseConfigFile` decides the format: a `version` or `buckets` key means v2,
  so a half-converted file is rejected, never read as v1.
- `checkBucket` validates one record and collects problems, prefixed with
  `buckets[1].`. Values are never repeated in errors.
- `selectBucket` is a pure function returning `selected`, `ask` or `unknown`.
  Being pure, every rule is testable without a terminal or AWS.
- `runChecksAndUpload` turns that into a config, exit 2 or a selector, **before**
  `authenticate`.

**TypeScript worth studying.** `RequiredField = Exclude<keyof AppConfig,
"publicAccess">` keeps the field table exhaustive for required fields.
`PUBLIC_ACCESS_VALUES as const` gives both the runtime list and the type.
`readonly [AppConfig, ...AppConfig[]]` says "never empty", so `buckets[0]` needs
no check. `BucketSelection` is a discriminated union.

**Why no shared defaults?** A forgotten field would silently inherit another
bucket's profile or owner. Repetition is the safer cost.

**`publicAccess`.** `describePublicAccess` turns your declaration into the
summary line and the confirmation question. It is never verified, so no wording
claims that a bucket is private. `CONTENT_TYPES` also gained `.css`, `.js`,
`.ico`, `.woff2` and `.webm`, so that browsers treat uploaded assets correctly.

## 6. Help and guide (`src/cli.ts`, `src/guide.ts`)

`buildProgram` is the single definition of the command line. `--help` is
generated by commander from it; `formatGuide` receives that same text through
`program.helpInformation()`. Limits are interpolated from the constants.

## 7. Questions to check your understanding

1. Why does a read error give exit 3 and not exit 1?
2. What would break if `selectBucket` ran after `authenticate`?
3. Why is `--allow-large-file` not offered as a question when a file is large?
4. A v2 file has one bucket. Why is there still a selector?
5. What does `If-None-Match: *` not protect against?
