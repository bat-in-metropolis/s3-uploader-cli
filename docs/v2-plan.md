# bb-upload v2 plan

Status: **implemented; operator acceptance passed. Version 0.2.0, released once
`main` is tagged `v0.2.0`.** Results are in `docs/acceptance.md` and release steps in
`docs/release-plan.md`. Approved deferrals: live uploads to the two additional
website buckets (permission unverified; create no test folders there), a live
200 MiB upload, and confirmation of public access and versioning.
All bucket names, account IDs, profiles and
permission sets below are fictional.

Based on commit `ac770b6`: `src/`, `test/`, `README.md`, `AGENTS.md`,
`docs/architecture.md` and `docs/acceptance.md`.

## Summary

- Four features fit the current modules. No new dependency, no new AWS command,
  and the single conditional `PutObject` stays.
- **Fix one v1 defect first** (section 6.1): a read error during upload
  crashes the process with exit 1, which is documented as "nothing uploaded".
- **Deferred** (section 11): the additional buckets, every live AWS write and
  the release.

## 1. Relevant existing implementation

`runCli` (`src/cli.ts`) drives everything and receives its side effects through
`CliDependencies`, which is why the whole flow is testable offline.

| Step                                      | Function                                 | File                                  |
| ----------------------------------------- | ---------------------------------------- | ------------------------------------- |
| Parse arguments, check terminal           | `runCli`                                 | `src/cli.ts`                          |
| Resolve path, validate, hash, hold handle | `resolveLocalPath`, `openLocalFile`      | `src/local-file.ts`                   |
| Check name and typed key                  | `fileNameProblem`, `buildObjectKey`      | `src/destination.ts`                  |
| Load one configuration                    | `loadConfig`, `parseConfig`              | `src/config.ts`                       |
| SSO credentials, STS identity             | `authenticate`, `verifyIdentity`         | `src/auth.ts`                         |
| Bucket owner and Region                   | `createS3Client`, `verifyBucket`         | `src/s3.ts`                           |
| Folder selection                          | `navigateToDestination`, `checkPrefix`   | `src/destination.ts`, `src/s3.ts`     |
| Summary and confirmation                  | `formatSummary`, `confirmUpload`         | `src/cli.ts`                          |
| Pinned write credentials                  | `confirmAndAuthorize`, `authorizeWrite`  | `src/cli.ts`, `src/auth.ts`           |
| Recheck, then one write                   | `assertUnchanged`, `uploadObject`        | `src/local-file.ts`, `src/upload.ts`  |
| Overview and clipboard                    | `fetchObjectOverview`, `copyToClipboard` | `src/overview.ts`, `src/clipboard.ts` |

The important property for v2: everything after `loadConfig` takes one
`AppConfig` value. If bucket selection produces exactly one `AppConfig`, the
identity, owner, Region and upload checks need no change.

## 2. CLI experience

```sh
bb-upload                                            # asks for the file
bb-upload report.pdf                                 # asks for bucket and folder
bb-upload report.pdf --bucket example-public-assets
bb-upload report.pdf --bucket example-public-assets --dest legal/
bb-upload report.pdf --allow-large-file
bb-upload report.pdf --dry-run
bb-upload report.pdf --no-copy
bb-upload --guide
bb-upload --help
bb-upload --version
```

```text
Tip: Select a file in Finder and press Option + Command + C to copy its path.
? Enter file path: ~/Documents/Quarterly Report.pdf
? Select an S3 bucket:
❯ example-public-assets (declared public)
  partner-example-public-assets (access unknown)
  example.test (declared public)
  Cancel
```

`--help` keeps commander's format:

```text
Usage: bb-upload [options] [file]

Arguments:
  file                local file to upload; asked for if omitted

Options:
  -V, --version       output the version number
  --bucket <name>     configured bucket to upload to
  --dest <prefix>     destination folder ("/" for the bucket root)
  --allow-large-file  accept files over 100 MiB, up to 200 MiB
  --dry-run           run read-only checks; send no upload request
  --no-copy           do not copy the Object URL
  --guide             show the detailed usage guide
  -h, --help          display help for command

Run "bb-upload --guide" for examples, safety guarantees and exit codes.
```

### Non-interactive behaviour

"Interactive" keeps its v1 meaning: stdin and stdout are both terminals.

| Situation without a terminal     | Result                                           |
| -------------------------------- | ------------------------------------------------ |
| No file argument                 | Exit 2, before the file or configuration is read |
| No `--dest`                      | Exit 2 (unchanged)                               |
| No `--dry-run`                   | Exit 2 (unchanged)                               |
| v2 configuration, no `--bucket`  | Exit 2, after configuration, before AWS          |
| v1 configuration, no `--bucket`  | Works as today                                   |
| `--help`, `--guide`, `--version` | Exit 0                                           |

So the only non-interactive run is still a dry run:
`bb-upload file --bucket name --dest prefix/ --dry-run`.

## 3. End-to-end execution flow

```text
runCli
  buildProgram().parse          help/version/guide return here
  normalizeDestinationPrefix    (--dest)
  terminal checks               missing file is rejected here
  runChecksAndUpload
    promptFilePath              NEW, only when the argument is absent
    openFile(path, {allowLargeFile})      size limit enforced here
    fileNameProblem, buildObjectKey
    loadConfig                  returns a list of buckets
    selectBucket                NEW: --bucket, or v1, or selector
    ---- first AWS request is below this line ----
    authenticate(config) -> createS3Client -> verifyBucket
    checkPrefix | navigateToDestination
    formatSummary -> (dry run ends) -> confirmAndAuthorize
    createS3Client(maxAttempts 1) -> verifyBucket -> assertUnchanged
    uploadObject -> fetchObjectOverview -> copyToClipboard
```

Authentication happens only after selection, so only the chosen bucket's
profile can ever trigger an SSO sign-in.

## 4. Configuration schema

Same path as today. Fictional example:

```json
{
  "version": 2,
  "buckets": [
    {
      "bucket": "example-public-assets",
      "profile": "example-web",
      "accountId": "111111111111",
      "accountName": "Example Web",
      "permissionSet": "ExampleUploader",
      "region": "us-west-2",
      "expectedBucketOwner": "111111111111",
      "publicAccess": "public"
    },
    {
      "bucket": "example.test",
      "profile": "example-site",
      "accountId": "222222222222",
      "accountName": "Example Site",
      "permissionSet": "ExampleSitePublisher",
      "region": "ap-south-1",
      "expectedBucketOwner": "333333333333",
      "publicAccess": "public"
    }
  ]
}
```

Rules:

- `version` is exactly `2`; `buckets` is a non-empty array; array order is
  selector order.
- Each entry has every field. There are no shared defaults, so a missing value
  can never be silently inherited from another bucket.
- Duplicate bucket names are rejected, because `--bucket` would be ambiguous.
- Unknown fields and mixed v1/v2 top-level fields are rejected.
- Errors name `buckets[1].region`, never a configured value. One bad entry
  fails the whole file.
- `publicAccess` is required and is `"public"`, `"private"` or `"unknown"`.
  You declare it; bb-upload does not verify it, because the commands that could
  are outside the allowlist. It only changes wording.

| Alternative                              | Why not                                                                               |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| Object keyed by bucket name              | Order relies on JSON object key order; duplicates are silently merged by `JSON.parse` |
| Named `identities` referenced by buckets | Less repetition, but adds indirection and reference errors for three entries          |
| Top-level defaults with overrides        | Invites a silent fallback, which you excluded                                         |
| One config file per bucket               | No single ordered list; more discovery code                                           |

## 5. Impact analysis, feature by feature

### 5.1 Interactive file path

| Change                                           | Where                                              | Why                                                                           |
| ------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| `<file>` becomes `[file]`                        | `runCli`                                           | Allow omission                                                                |
| Prompt only when `program.args[0] === undefined` | `runCli` (today `?? ""`)                           | `bb-upload ""`, for example from an unset script variable, must stay an error |
| New `promptFilePath`                             | new `src/prompts.ts`; new `CliDependencies` member | Testable, and Ctrl+C mapped to `InterruptedError` like the other prompts      |
| Missing-file terminal check                      | `runCli`                                           | Exit 2 without a terminal                                                     |

Flow: `promptFilePath` -> `openPromptedPath` -> the existing `openFile`
(`resolveLocalPath`, then `openLocalFile`). Validation is not duplicated.

**Amended after manual acceptance:** a path copied in Finder can arrive
backslash-escaped. The answer is used exactly as entered first; only if no file
can be at that path is one level of backslash escaping removed. Nothing else is
done: no quote removal, trimming or expansion beyond what `resolveLocalPath`
already does for `~` and relative paths. The primary workflow is Finder's
Option+Command+C. Spaces, quotes, apostrophes and Unicode characters are part
of the name and are kept.

- Surrounding quotes typed or pasted by the user are treated as part of the
  path and will report "File not found". Parsing is added only if the manual
  check in phase 2 shows it is necessary, and only with your approval.
- Ctrl+C exits 130. An empty or invalid path exits 1 with the v1 message; there
  is no re-prompt.

### 5.2 `--help` and `--guide`

| Change                                                | Where              |
| ----------------------------------------------------- | ------------------ |
| Extract `buildProgram()` from `runCli`                | `src/cli.ts`       |
| `--guide` option and a one-line `addHelpText` pointer | `buildProgram`     |
| Guide text plus `formatGuide(optionsHelp)`            | new `src/guide.ts` |

`--guide` is handled immediately after parsing, so it never loads a file,
configuration or credentials. Its options section is
`program.helpInformation()`, so options are defined once. Limits and exit codes
are interpolated from the constants in `local-file.ts`, not retyped.

Guide sections: copying a path from Finder; interactive workflow; bucket and
folder selection; explicit commands; examples; size limits; dry run; safety
guarantees; exit codes and common errors.

Alternative rejected: reading `README.md` at run time. The build emits only
compiled TypeScript into `dist/`, and the README is written for developers.

### 5.3 Large files

| Change                                                                    | Where                                                 |
| ------------------------------------------------------------------------- | ----------------------------------------------------- |
| Keep `MAX_UPLOAD_BYTES` (100 MiB); add `MAX_LARGE_UPLOAD_BYTES` (200 MiB) | `src/local-file.ts`                                   |
| `allowLargeFile` option selecting the limit                               | `OpenLocalFileOptions`, `openLocalFile`               |
| Pass the flag through                                                     | `CliDependencies.openFile`, `runCli`, `UploadRequest` |
| Exact byte counts in the message                                          | `openLocalFile`                                       |
| "Uploading…" line before the write                                        | `sendAndReport`                                       |

| Size in bytes              | No flag                  | With flag |
| -------------------------- | ------------------------ | --------- |
| up to 104,857,600          | accept                   | accept    |
| 104,857,601 to 209,715,200 | reject, suggest the flag | accept    |
| 209,715,201 and over       | reject                   | reject    |

The absolute limit is checked first, so a file over 200 MiB is never told to
use the flag. The size is checked before hashing and before configuration, so no AWS work
happens. Rejection stays exit 1. The message must show exact bytes: today's
`formatMiB` would print 100 MiB + 1 byte as "100.0 MiB, larger than the
100.0 MiB limit".

With the prompt workflow, a large file without the flag exits 1 with the hint;
you rerun with `--allow-large-file`. Asking "upload anyway?" would weaken an
explicit opt-in.

#### Is one `PutObject` still safe at 200 MiB?

**Yes, keep it.** S3 allows 5 GB per `PutObject`. Evidence comes from reading
the pinned SDK and from offline loopback tests (no AWS) on Node 26.14.0 on one
Mac. The memory figures are what those runs observed, not a guarantee for other
machines, files or networks.

| Concern                | Finding                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| Streaming and memory   | The body is piped with backpressure. Observed peak RSS: 180 MiB for a 100 MiB file, 194 MiB for 200 MiB |
| SDK checksum           | The supplied `ChecksumSHA256` stops the SDK computing another; no chunked encoding                      |
| Payload signing        | A stream is signed as `UNSIGNED-PAYLOAD`; TLS and the signed SHA-256 header protect integrity           |
| Our hash               | 1 MiB buffer; about 0.1 s for a cached 200 MiB file, longer on slow or network disks                    |
| `Expect: 100-continue` | Used for bodies of 2 MiB and more; an early 412 was reported without sending the body                   |
| Timeouts               | 10 s connect; 60 s **inactivity**, including the wait for the response; no total timeout                |
| Credentials            | Headers are signed once with the pinned snapshot; nothing is re-signed mid-transfer                     |

Limits of that evidence:

- **Very slow links:** bytes already handed to the OS send buffer count as
  idle time. Below roughly 0.6 Mbit/s the run can end as uncertain (exit 3).
  It fails safe, so keep 60 s.
- **Expiry mid-transfer:** 200 MiB takes more than the 5-minute
  `MIN_WRITE_VALIDITY_MS` below about 5.6 Mbit/s. S3 is expected to
  authenticate when the request arrives, but that is AWS behaviour we have not
  verified. A refusal would be a definite 403 with nothing stored.
- **Not yet tested live:** that S3 checks `If-None-Match` before asking for the
  body, and answers within 60 s of the last byte. See phase 5.

Alternative: multipart upload gives per-part retry and progress. It needs four
more AWS commands, cleanup of abandoned parts (which means an abort, a delete-like
operation), a different checksum form and a new outcome model. Not justified at
200 MiB.

Concepts: Node streams and backpressure; `Content-Length` versus chunked
encoding; SigV4 signs the request at the start, not the connection; an idle
timeout differs from a deadline.

### 5.4 Multiple buckets

| Change                                                                            | Where                                            |
| --------------------------------------------------------------------------------- | ------------------------------------------------ |
| `parseConfig` accepts v1 or v2; returns `{ format, buckets }`                     | `src/config.ts`                                  |
| Today's field validation becomes `parseBucket(value, label)`                      | `src/config.ts`                                  |
| `AppConfig` gains optional `publicAccess`, kept out of the v1 field table         | `src/config.ts`                                  |
| `LoadedConfig` becomes `{ path, format, buckets }`                                | `src/config.ts`                                  |
| New pure `selectBucket(loaded, requested)` returning a config, "ask" or "unknown" | `src/config.ts`                                  |
| New `promptForBucket` (entries plus Cancel)                                       | `src/prompts.ts`; `CliDependencies.chooseBucket` |
| `--bucket`, selection step                                                        | `buildProgram`, `runChecksAndUpload`             |
| Public-access line and wording                                                    | `formatSummary`, `confirmUpload`, `URL_NOTE`     |

Wording never says or implies that a bucket is private:

| Value                 | Selector              | Summary and final question                                     |
| --------------------- | --------------------- | -------------------------------------------------------------- |
| `public`              | (declared public)     | "Declared public: anyone may be able to read this object"      |
| `private`             | (declared not public) | "Declared not public"                                          |
| `unknown`, or v1 file | (access unknown)      | "Public access unknown: this object may be readable by others" |

Every summary line adds "not verified by bb-upload". There is no extra prompt.
`URL_NOTE` changes for every configuration, because "it does not grant access"
reads as "private": "bb-upload changes no access setting and has not checked who
can read this object."

`FIELDS` is typed as covering every `AppConfig` key and is what v1 files are
checked against. Keep the seven fields in their own type and table, and validate
`publicAccess` separately, for v2 entries only. A v1 file without it must load;
a v1 file containing it is still rejected as an unknown field.

Selection rules, in order:

1. `--bucket` given: it must match a configured name exactly. Otherwise exit 2,
   listing the configured names. No case folding and no fallback. This also
   applies to a v1 file.
2. v1 file: use its one bucket, without a selector.
3. v2 file with a terminal: show the selector, even for one entry. Cancel exits
   1; Ctrl+C exits 130.
4. v2 file without a terminal: exit 2.

`auth.ts`, `s3.ts`, `upload.ts` and `overview.ts` keep their signatures.
`ExpectedBucketOwner` still comes from `bucketRequestParams` for the selected
entry.

Dotted bucket names already work: `objectUrl` uses path-style addresses, and
the SDK does the same (checked offline).

Concepts: one immutable selected record prevents mixing one bucket's profile
with another's owner. A tagged `format` field lets TypeScript and the code
distinguish legacy from explicit configuration.

## 6. Security considerations and edge cases

### 6.1 Existing defect: unhandled stream error

`uploadObject` attaches no `error` listener to the body stream, and
`pipe` does not forward source errors. A forced read error crashed the process
with a stack trace and exit 1, skipping cleanup, after the request had started.

Fix (`src/upload.ts`): listen for `error`, abort the request through an internal
`AbortController` combined with the caller's signal, and return `uncertain`.
Test with a stream that errors part-way.

### 6.2 Risks v2 introduces or enlarges

| Risk                                                                                                               | Handling                                                                        |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **Public exposure.** An upload may be world-readable at once, and the tool never deletes                           | `publicAccess` wording in selector, summary and final question (5.4)            |
| **Wrong bucket** chosen from similar names                                                                         | Full name in selector, summary and confirmation question; no remembered default |
| **Versioning-suspended buckets** can permanently lose a `null` version after a delete marker                       | Accepted in v1 only for unique test keys. Verification is deferred              |
| **Website content types:** `.css`, `.js`, `.ico`, `.woff2`, `.webm` upload as `application/octet-stream`           | Added in phase 3 (approved)                                                     |
| **Active content:** `.html`, `.svg`, `.js` can run script on a site                                                | State in the guide; public warning                                              |
| **URL:** the copied address is the S3 URL, not a site or CDN URL                                                   | Document; custom base URLs are out of scope                                     |
| **Bucket policy** may require an ACL or encryption header we never send                                            | 403, nothing stored. Do not add headers without approval                        |
| **Typed-name key:** opening `REPORT.txt` as `report.txt` uses the typed spelling as the key; README says otherwise | Keep the behaviour; correct the README in phase 4                               |

Unchanged guarantees: the five allowed AWS commands, `If-None-Match: *`,
`ExpectedBucketOwner`, default-No confirmation, STS-verified pinned credentials,
exit 3 for uncertain outcomes, and a dry run that sends no write.

## 7. Backward compatibility and migration

A v1 file keeps working with no edit and no selector.

Approved behaviour changes:

| Change                                                       | v1                          | v2                                                     |
| ------------------------------------------------------------ | --------------------------- | ------------------------------------------------------ |
| `bb-upload` alone, in a terminal                             | Exit 2                      | Asks for a file                                        |
| Help usage line                                              | `<file>`                    | `[file]`                                               |
| Meaning of exit 2                                            | Before configuration or AWS | Also bucket errors **after** configuration, before AWS |
| Size limit                                                   | 100 MiB                     | 100 MiB, or 200 MiB with the flag                      |
| Local read error during upload (phase 0)                     | Crash, exit 1               | "Uncertain", exit 3                                    |
| `.css`, `.js`, `.ico`, `.woff2`, `.webm`, also with v1 files | `application/octet-stream`  | Their web content types                                |
| URL note, every configuration                                | "does not grant access"     | Says access has not been checked                       |

Internal: `LoadedConfig` changes shape, so config and CLI tests change with it.

Migration, done by you, when you want more than one bucket:

1. Back up the current file.
2. Wrap your existing object in `{ "version": 2, "buckets": [ ... ] }`.
3. Add `publicAccess`, then add the other entries with values from your AWS
   administrator. Verify each owner with the read-only `head-bucket` command in
   the README.
4. Run a `--dry-run` for each bucket.

To try v2 without touching the real file, put a copy under a temporary
`XDG_CONFIG_HOME`. A v1 build rejects a v2 file, so a downgrade fails closed;
restore the backup.

## 8. Implementation phases

Each phase ends with the checks in `docs/architecture.md` "Verification" and
needs your approval before the next, as `AGENTS.md` requires.

**Git strategy:** the global `bb-upload` runs the main checkout's `dist/` in
place. All v2 work, installs, builds and tests happen on `feature/v2` in the
worktree `~/Documents/Codes/Personal/scripts/s3-uploader-cli-v2`. The main
checkout stays on `main` and is not rebuilt, and `pnpm global:install` is not run
from the worktree. The phase 0 fix is its own commit, so it can be backported.
Nothing is pushed.

| Phase | Scope                                                            | Manual acceptance (operator; read-only unless stated)                                                                                                                             |
| ----- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Stream error fix                                                 | A normal v1 dry run still passes                                                                                                                                                  |
| 1     | Large files                                                      | With synthetic `mkfile -n` files: 100 MiB + 1 byte rejected without the flag and accepted with it in a dry run; 200 MiB + 1 byte rejected both ways                               |
| 2     | Optional file and prompt                                         | Option+Command+C paste of names with spaces, quotes, an apostrophe and accents; Ctrl+C gives 130; `bb-upload < /dev/null` gives 2                                                 |
| 3     | Multi-bucket config, selector, `--bucket`, public warnings       | With a temporary config: v1 unchanged; selector order; Cancel gives 1; unknown name gives 2; dry run on the current bucket. Other buckets only after you approve read-only access |
| 4     | `--help`, `--guide`, README, `config.example.json`, architecture | Both work with no configuration (temporary empty `XDG_CONFIG_HOME`); examples match behaviour                                                                                     |
| 5     | Live acceptance                                                  | **Writes, each approved separately:** one synthetic 200 MiB upload to the approved sandbox prefix, then a collision with the same key, expecting exit 1. Note the duration        |

Phase 5 is **deferred**. It needs a rule change first: README "Live testing",
which `AGENTS.md` makes binding, allows only a generated one-line text file.
Until then, 200 MiB uploads are unverified against real S3.

The other buckets have no approved sandbox prefix, so no write to them is
planned.

## 9. Automated testing strategy

All tests stay offline.

| Area            | File                                   | Cases                                                                                                                                                                                   |
| --------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stream error    | `upload.test.ts`, `upload-sdk.test.ts` | Erroring stream gives `uncertain`, no crash, one attempt                                                                                                                                |
| Size limits     | `local-file.test.ts`                   | Sparse files at 104,857,599 / 600 / 601 and 209,715,199 / 200 / 201, each with and without the flag; rejection happens before hashing; the over-200 MiB message never mentions the flag |
| Size before AWS | `cli.test.ts`                          | Oversized file: `loadConfig` and `authenticate` never called                                                                                                                            |
| Prompt          | `cli.test.ts`, prompt test             | Argument skips prompt; absent asks; pasted text reaches `openFile` unchanged; empty input exits 1; `""` errors; no terminal gives 2; Ctrl+C gives 130                                   |
| Config          | `config.test.ts`                       | v1 accepted; v2 order kept; duplicates, empty list, mixed fields, missing `publicAccess`; v1 loads without it and rejects it if present; errors never contain values                    |
| Selection       | `cli.test.ts`, `config.test.ts`        | Every rule in 5.4; the chosen entry reaches `authenticate`, S3 and `PutObject` owner; unknown name makes no AWS call                                                                    |
| Public wording  | `cli.test.ts`                          | `true`, `false` and undeclared wording                                                                                                                                                  |
| Help and guide  | `cli.test.ts`, `cli-entry.test.ts`     | Exit 0 with no file or configuration; every option appears in both                                                                                                                      |
| Guarantees      | `aws-command-allowlist.test.ts`        | Unchanged and still passing; it also scans `guide.ts`, so guide text must avoid forbidden terms such as `MultipartUpload`                                                               |

The existing case in `cli.test.ts` that expects exit 2 for no arguments must
change to the no-terminal case.

## 10. Acceptance criteria summary

- All nine command forms in your request work, and compatible options combine.
- No size, argument or unknown-bucket failure makes an AWS request.
- A v1 configuration behaves as before, apart from the listed changes.
- No real organization value appears in any tracked file or commit message.
  Scan staged files before each commit.
- Per-phase manual checks in section 8 pass and are recorded, sanitized, in
  `docs/acceptance.md`.

## 11. Decisions

### Approved

- Interactive file path input; separate `--help` and `--guide`.
- 100 MiB default and 200 MiB absolute limit, with `--allow-large-file`.
- One conditional `PutObject`.
- Versioned multi-bucket configuration, v1 compatible, complete per bucket, no
  shared defaults.
- Selector in v2 when `--bucket` is omitted, even with one bucket.
- Public access warnings in the existing confirmation, no extra prompt.
- MIME types for `.css`, `.js`, `.ico`, `.woff2`, `.webm`.
- Exit 2 for invalid or missing required bucket selection.
- Keep typed-filename behaviour; correct the documentation.
- No re-prompt after an invalid path.
- Phase 0 implementation.

### Deferred

- Actual configuration and permission verification for the additional buckets.
- Versioning verification for those buckets.
- Any live AWS write, the live-testing policy amendment and the 200 MiB
  acceptance.
- Release version and merging v2 into `main`.

To check by hand in phase 2: what Option+Command+C actually puts on the
clipboard for names with spaces and quotes, and whether extra pasted lines
answer the next prompt.

### Minor choices made during implementation

- `--guide` wins over a file argument, as `--help` does.
- The `Uploading ...` line shows the exact size and no progress.
- The bucket-selection errors list the configured names.
- A configuration with a `version` or `buckets` key is always read as v2.
- A definite answer from S3 outranks a simultaneous local read error.
