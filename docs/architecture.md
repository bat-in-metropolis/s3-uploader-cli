# Architecture and engineering decisions

This file keeps the design context across coding-agent sessions. It records
what is implemented, which decisions the project owner has approved, and which
are still open. `AGENTS.md` (engineering and AWS safety rules) and `README.md`
(usage and behaviour) take precedence over this summary if they disagree.

## Status

| Phase | Scope                                                                    | State                                      |
| ----- | ------------------------------------------------------------------------ | ------------------------------------------ |
| 0–2   | Environment audit, architecture, TypeScript foundation                   | Done (foundation commit `e731aac`)         |
| 3     | Configuration, SSO credentials, STS identity verification                | Approved (`c0c266f`)                       |
| 4     | Read-only S3: bucket owner and Region check, folder navigation, `--dest` | Approved (`2dd4e7a`)                       |
| 5     | Local file validation, confirmation, conditional upload                  | Approved after live acceptance (`5d33135`) |
| 6     | Object overview, object URL, clipboard                                   | Approved after live acceptance (`5d33135`) |
| 7     | Final QA and release readiness                                           | Approved (`0cf7982`)                       |
| 8     | Global installation with a pinned runtime, acceptance                    | Approved after acceptance (`eefc44b`)      |

**Project status:** v1 is complete: all phases (0–8) are approved; the last was
Phase 8 on 2026-12-16. v2 (`docs/v2-plan.md`) is version 0.2.0,
released once `main` is tagged `v0.2.0`. Operator live acceptance passed on the read-only paths for all
configured buckets and one synthetic sandbox upload; see
`docs/acceptance.md` for what is deferred. Release steps:
`docs/release-plan.md`.

Each phase is approved separately by the project owner after an independent
review. Work does not start on a phase before that approval.

**Not recorded:** the original Phase 1 design document was produced in an
earlier tool and is not in this repository or its history. Requirements are
taken only from the decisions listed below, `AGENTS.md`, and `README.md`. Do
not reconstruct or assume missing Phase 1 details.

## Modules

| Module               | Responsibility                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `src/cli.ts`         | Argument parsing, run order, output, exit status, resource cleanup. `runCli` never rejects.                          |
| `src/config.ts`      | Machine-local configuration discovery (`XDG_CONFIG_HOME` or `~/.config/bb-upload/config.json`) and strict validation |
| `src/auth.ts`        | SSO credential provider, STS identity verification, SSO renewal, write authorization                                 |
| `src/s3.ts`          | S3 client, HeadBucket owner and Region check, ListObjectsV2 listing and prefix status (read-only)                    |
| `src/destination.ts` | `--dest` validation, folder navigation state, object key construction, display escaping                              |
| `src/local-file.ts`  | Path resolution, file validation, SHA-256, change detection, the open file handle                                    |
| `src/upload.ts`      | The only write: one conditional PutObject and outcome classification                                                 |
| `src/overview.ts`    | Object URL, S3 URI and ARN; read-only HeadObject overview of the uploaded object                                     |
| `src/clipboard.ts`   | Copies the Object URL with `pbcopy` (no shell, text on stdin, timeout)                                               |
| `src/terminal.ts`    | Default-No confirmation prompt and terminal escaping                                                                 |
| `src/guide.ts`       | Text of `--guide`; reuses the generated option help (v2)                                                             |
| `src/prompts.ts`     | File path prompt and bucket selector (v2)                                                                            |
| `scripts/global.sh`  | Global command: generates the pinned-Node launcher and links it (install, link, uninstall); not part of the CLI      |

External effects (AWS clients, prompts, file access, output) are injected
through `CliDependencies` and `AuthDependencies`, so tests replace them with
fakes. There are no classes beyond error types, and no framework.

## Run order

1. Parse arguments; validate `--dest`; require a file argument without a
   terminal, and a terminal unless this is a `--dest` dry run (exit 2). With no
   argument, ask for the path (v2). The answer is used literally; only if
   nothing exists there, one level of backslash escaping is removed
   (`openPromptedPath`).
2. Open and validate the local file and the typed object key (before any
   configuration or AWS work).
3. Load configuration and select the bucket (`--bucket`, the v1 entry, or the
   selector; v2). Resolve the SSO profile's credentials and verify the
   account and permission set with STS GetCallerIdentity.
4. HeadBucket with `ExpectedBucketOwner`; compare the `x-amz-bucket-region`
   header with the configured Region.
5. Check the typed `--dest` or navigate folders (ListObjectsV2, `Delimiter` `/`).
6. Build the object key and print the full summary. A dry run stops here (exit 0).
7. Confirm (extra question for new or unverified destinations; default No).
8. `authorizeWrite`: resolve one credential snapshot, verify it with STS, and
   pin the write client to it. A renewed SSO session returns to step 7.
9. Write client (`maxAttempts` 1): HeadBucket again, then check that the
   local file is unchanged.
10. One PutObject. Report uploaded, rejected or uncertain.
11. Only after **uploaded**: one HeadObject with the read client for the
    object overview, then copy the Object URL to the clipboard (unless
    `--no-copy`). Failures are warnings; the exit status stays 0.
12. Release the stream, clients and file. Cleanup failures are warnings only.

## Authentication

- **Credential source:** only the configured profile, through
  `fromSSO({ profile })`. The provider is passed explicitly to every client,
  so ambient `AWS_ACCESS_KEY_ID` or `AWS_PROFILE` values are never used.
  Endpoint overrides (`AWS_ENDPOINT_URL*`) are ignored.
- **Identity check:** the STS account must equal `accountId`, and the
  assumed-role ARN is parsed strictly. Its account must also equal
  `accountId`, and its role name must be `AWSReservedSSO_<permissionSet>_`
  followed by 16 lowercase hexadecimal characters. That suffix format is
  inferred from AWS examples and was confirmed once against the real role.
  If AWS changes it, verification fails closed.
- **Renewal:** offered only for recognised session conditions (exact
  messages from the pinned SDK), only with a terminal, and only with consent.
  It runs `aws sso login --profile <profile>` with separate arguments and no
  shell. Access denials, network errors, profile problems, identity
  mismatches and unknown errors stop without offering sign-in.
- **Write authorization:** after confirmation, the verified provider is
  resolved once. The snapshot must stay valid at least 5 more minutes, is
  verified with STS, and is then used through a fixed provider for the write
  client. The upload is therefore signed with exactly the credentials STS
  accepted. A renewal at this point needs a new confirmation.
- **Never:** inspect, copy or print credential files, SSO token caches,
  credentials or session names.

## Buckets (v2)

- A v1 flat file (one bucket) or `{ "version": 2, "buckets": [...] }`. Every
  v2 entry is complete; there are no shared defaults, and duplicates are
  rejected.
- `selectBucket` returns one `AppConfig`, so identity, owner, Region and upload
  checks cannot mix settings from two buckets.
- `publicAccess` (`public`, `private`, `unknown`) is operator-declared and
  never verified. No wording says that a bucket is private or that a URL grants
  no access.

## Destinations

- Navigation lists one level at a time and never the whole bucket. It follows
  continuation tokens up to five pages per load, removes duplicate folders,
  and treats a folder marker as a visible folder. Prefixes are kept exactly as
  S3 returns them; only their display is escaped.
- A typed `--dest`: `/` is the root. A missing trailing `/` is added. Empty,
  `.` and `..` segments, edge whitespace, `\` and control or formatting
  characters are rejected. Nothing is normalised, trimmed or case-folded.
- Status: existing folder, new or empty folder (nothing visible), or
  unverified (listing not permitted). A failed listing never means "does not
  exist"; network and other failures stop the run.

## Local file

- **Path forms:** absolute, relative, `~` and `~/…`. `~user` and paths ending
  in `/` are rejected.
- **Checks:**
  - `lstat` rejects a final-component symbolic link, folders and non-regular
    files. Links in parent folders are allowed.
  - The file is opened with `O_NOFOLLOW | O_NONBLOCK`, and its device and
    inode must match.
  - The size must be above 0 and at most 104,857,600 bytes (100 MiB), or
    209,715,200 bytes (200 MiB) with `--allow-large-file`. Both limits are
    checked before hashing, configuration or AWS work (v2).
- **Fingerprint:** the SHA-256 is computed from the open handle. The handle
  stays open, and the upload streams from it.
- **Before the write:** the path must still name the same inode, and the
  size, mtime and ctime must be unchanged. During the upload, S3 rejects
  changed bytes through `ChecksumSHA256`.
- **Object key:** prefix plus file name, unchanged, at most 1,024 UTF-8 bytes.
  The same check (`buildObjectKey`) applies to `--dest` and navigation; a
  navigated folder that cannot produce a valid key is shown but disabled.

## Upload

- **The request:** one `PutObjectCommand` with exactly `Bucket`,
  `ExpectedBucketOwner`, `Key`, `Body`, `ContentLength`, `ContentType`,
  `ChecksumSHA256` and `IfNoneMatch: "*"`.
- **What it never sends:** an ACL, grants, encryption, storage class,
  tagging, object lock or metadata. It never uses multipart.
- **How the condition works:** `If-None-Match: *` is evaluated atomically by
  S3 against the key's current version. An existing current object gives 412,
  so nothing is replaced. If the current version is a delete marker, the write
  succeeds and becomes the new current version. In a versioning-enabled bucket
  older versions are kept. In a versioning-suspended bucket the write stores
  the `null` version and replaces any existing `null` version, so it can
  permanently replace a noncurrent `null`-version object. bb-upload cannot
  read the versioning state (GetBucketVersioning is not allowed). A
  concurrent conflicting operation can give 409.
  There is no separate existence check, and none is relied on.
- **No retries:** the write client allows one attempt, and the SDK also never
  retries a streamed body.
- **Timeouts:** both S3 clients use a 10 s connection timeout and a 60 s idle
  socket timeout (inactivity, not total time). A PutObject that times out is
  uncertain (exit 3). The pinned SDK sets neither by default.
- **Outcomes:**

  | Outcome   | Cases                                                                                             | Exit |
  | --------- | ------------------------------------------------------------------------------------------------- | ---- |
  | Uploaded  | 2xx                                                                                               | 0    |
  | Rejected  | 412, 409, BadDigest, InvalidDigest, IncompleteBody, 403, other 4xx, Region mismatch, nothing sent | 1    |
  | Uncertain | 5xx, 2xx with an unreadable response, no response after sending, local read error during the send | 3    |

- **Uncertain outcome:** the operator is told to check whether the exact key
  exists and holds this file before deciding to upload again. The object
  address, size and SHA-256 are printed for that check.

## Object overview, Object URL and clipboard

- **When:** only after a confirmed **uploaded** outcome. Never for a dry run,
  a rejected, uncertain or cancelled upload, or any failure.
- **HeadObject:** `ExpectedBucketOwner`, `ChecksumMode: ENABLED`, and the exact
  object the PUT created: `VersionId` if the PUT returned a real version ID,
  otherwise `If-Match` with the PUT's ETag. A `null` version ID is not an
  immutable historical version, so it is matched by ETag. ETag matching cannot
  tell this upload apart from a later identical-content write to the key.
  With neither a version ID nor an ETag, no HeadObject is sent (no
  unconditional fallback); a warning is printed and the exit status stays 0.
  Sent with the read client (default retries; read-only), not the pinned
  write client. If the version request is denied (403 or AccessDenied) and
  the PUT returned an ETag, exactly one `If-Match` request follows (same
  bucket, key, owner and checksum mode); its metadata is used only if it
  reports exactly the uploaded version ID, otherwise it is discarded with a
  warning. No unconditional request; no fallback for 412, 404, 5xx or network
  errors. Live: the configured role is denied version-specific HeadObject and
  allowed ordinary and `If-Match` HeadObject with checksum mode. "Uploaded"
  and the addresses are printed before HeadObject is sent. A failure
  (403, 404, 412, network, 5xx) is a warning and the addresses are still shown.
- **Shown:** key, S3 URI, Object URL, ARN, Region, size, content type, last
  modified, ETag, version ID, storage class, encryption algorithm, and whether
  the stored full-object SHA-256 matches the local file (a mismatch is a
  warning). Never the KMS key ID or user metadata.
- **Object URL:** virtual-hosted `https://<bucket>.s3.<region>.<dns-suffix>/<key>`
  with each key segment percent-encoded per RFC 3986 and `/` kept, matching
  the request path the SDK serializes (tested offline). Dotted bucket names
  use path style. China and GovCloud Regions use their partition's domain and
  ARN partition. The URL identifies the object; nothing
  is presigned and no access setting is changed.
- **Clipboard:** `/usr/bin/pbcopy` on macOS (absolute path), spawned without a shell or arguments, the
  URL on stdin without a trailing newline, 3-second timeout. Elsewhere, or on
  any failure, a note says the URL was not copied. `--no-copy` skips it.

## Dry run

`--dry-run` runs steps 1–6, prints the summary, sends no PutObject, skips the
upload confirmation, and exits 0 (in a terminal it can still ask for the file,
bucket, folder or sign-in). It works without a terminal when `--dest` is given. It
does not test PutObject permission and does not guarantee that an upload would
succeed. Nothing is ever written to test permissions.

## Exit status

| Status | Meaning                                                                                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | Uploaded, dry run completed, help, version                                                                                                                              |
| 1      | Nothing was uploaded: refused, rejected, failed, answered No or Cancel chosen                                                                                           |
| 2      | Usage: invalid arguments, invalid `--dest`, no terminal (before config); unknown or missing required `--bucket` (after config); all before AWS. A bad file name exits 1 |
| 3      | Upload outcome unknown                                                                                                                                                  |
| 130    | Ctrl+C before an upload request was sent (prompt, SSO sign-in, checks); nothing uploaded                                                                                |

**Ctrl+C.** Prompts and `aws sso login` turn Ctrl+C into `InterruptedError`
(exit 130). Outside prompts, before the upload, Node's default SIGINT
handling ends the process (the shell reports 130); nothing has been written.
From the PutObject send until the run ends, a SIGINT handler is installed:
the first press while the request is in flight only prints that bb-upload is
waiting; the second aborts the request, which is reported as uncertain
(exit 3) with the object address, size and SHA-256. After the outcome is
known, a press aborts the read-only overview and skips the clipboard; the
exit status stays that of the outcome.

## Safety constraints

- **AWS operations:** only GetCallerIdentity, HeadBucket, ListObjectsV2,
  PutObject after confirmation, and HeadObject after a confirmed upload. `test/unit/aws-command-allowlist.test.ts`
  enforces this list on `src/`, and on `dist/` when built.
- **Never:**
  - overwrite or replace the current object at a key (enforced by S3 with
    `If-None-Match: *`; see the versioning limitation), or delete objects;
  - change buckets, IAM, ACLs, encryption, profiles or SSO configuration;
  - create access keys.
- **Tests stay offline:** routine tests never contact AWS. The real SDK is
  exercised with in-process responses.
- **Live writes:**
  - No automated live-upload runner exists (approved in Phase 7; see
    README "Live testing"). A live write is run only by the operator, only into
    `dev-sandbox/s3-uploader/`, with a unique synthetic file, after separate
    explicit approval for that write.
  - Test objects are never deleted automatically.
- **Repository:** no real account IDs, bucket names, permission sets,
  profiles, Regions, SSO URLs or personal identifiers in tracked files or
  commit messages. Real configuration lives only outside the checkout.

## Decisions

### Approved by the project owner

| Decision                                                                              | Approved       |
| ------------------------------------------------------------------------------------- | -------------- |
| Hand-written configuration validator (no schema library)                              | Phase 3        |
| Help and version independent of configuration and AWS                                 | Phase 3        |
| Session name not retained or printed                                                  | Phase 3        |
| Bucket Region verified from HeadBucket metadata; GetBucketLocation not required       | Phase 4        |
| Phase sequence 0–8 as listed above                                                    | Phase 3 review |
| Dry run exits 0                                                                       | Phase 5 review |
| Unknown upload outcome exits 3                                                        | Phase 5 review |
| Extra confirmation for new or unverified destinations                                 | Phase 5 review |
| Reject final-component symbolic links, allow links in parent folders                  | Phase 5 review |
| 100 MiB file-size limit                                                               | Phase 5        |
| Built-in content-type table (no dependency)                                           | Phase 5 review |
| Keep the file handle open; SHA-256 checksum validation by S3                          | Phase 5 review |
| Write signed with one STS-verified credential snapshot; renewal re-confirms           | Phase 5        |
| Cleanup failures are warnings and never change the result                             | Phase 5        |
| Uncertain outcome: verify the exact object before retrying                            | Phase 5        |
| Dry-run message states PutObject permission was not tested                            | Phase 5        |
| Overview and clipboard failures are warnings; exit status stays 0                     | Phase 6 review |
| Copy the Object URL by default; keep `--no-copy`                                      | Phase 6 review |
| Path-style Object URL for dotted bucket names                                         | Phase 6 review |
| Overview by `VersionId` where available, otherwise `If-Match` ETag                    | Phase 6 review |
| One `If-Match` fallback after a denied version request; version must match            | Phase 6 live   |
| Never show KMS key IDs or user metadata                                               | Phase 6 review |
| Versioning state unknown; accepted for controlled testing with unique keys            | Phase 6 review |
| Ctrl+C before an upload request is sent exits 130; No or Cancel still exits 1         | Phase 7        |
| In-flight PutObject: first Ctrl+C waits, second aborts and reports uncertain (exit 3) | Phase 7        |
| No automated live runner; operator-run live writes with per-write approval            | Phase 7        |
| S3 clients: 10 s connection and 60 s idle socket timeouts                             | Phase 7        |
| `pbcopy` run by absolute path                                                         | Phase 7        |

HeadObject is the only AWS operation Phase 6 added, and GetObject stays
forbidden.

### Phase 8 decisions (approved)

- Global command = generated launcher in the checkout's ignored
  `.local/bin/`, holding absolute paths to the nvm Node of `.nvmrc` and to
  `dist/cli.js`, ending in `exec` (no wrapper process).
- Exposed by one symbolic link in `~/.local/bin` (already on PATH); no shell,
  PATH, nvm or pnpm configuration changes; an existing `bb-upload` that the
  script did not create is never replaced.
- Not `pnpm link --global`/`pnpm add --global`: the global bin directory needs
  `pnpm setup` (shell configuration); the default shim runs PATH's `node`; a
  per-package Node path gives a shim without `exec`; `executionEnv` downloads
  a pnpm-managed Node instead of the installed 26.14.0.
- The command runs the checkout's `dist/` in place (no copy); update and
  rebuild are both `pnpm global:install`.
- A missing pinned Node or `dist/cli.js` exits 127 with instructions.

### Unresolved

- **Unusual folder names:** S3 folder names that the typed rules reject (empty
  segments, `.` or `..`, edge whitespace, `\`, control characters) can be
  browsed but not chosen. Whether to support them is open.
- **Unicode forms:** NFC and NFD forms of the same file name produce different
  keys. No normalization is applied; whether to warn is open.
- **Silenced SDK logging:** SDK log output is silenced on both S3 clients.
- **Versioning-suspended buckets:** a write over a delete marker can replace a
  noncurrent `null`-version object. The bucket's versioning state is unknown
  (GetBucketVersioning is denied). Accepted for controlled testing with unique
  keys; to be revisited before general use.
- **Failures before sending:** a PutObject that fails before reaching S3 (DNS,
  connection refused) is reported as uncertain (exit 3).
- **Bucket policies:** a bucket policy that requires an encryption or other
  header would refuse uploads with 403. Adding any such header needs approval.
- **Resolving uncertain outcomes:** HeadObject plus the SHA-256 could check an
  exit-3 outcome automatically. Not built; a proposal for later review.
- **Clipboard contents:** the copied URL stays on the clipboard after the run;
  clipboard managers may keep a history of it.

## Verification

```sh
nvm exec 26.14.0 pnpm typecheck
nvm exec 26.14.0 pnpm lint
nvm exec 26.14.0 pnpm format:check
nvm exec 26.14.0 pnpm build
nvm exec 26.14.0 pnpm test:coverage
```

Live results are recorded, sanitized, in `docs/acceptance.md`.
