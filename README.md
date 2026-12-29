# bb-upload

A TypeScript CLI for uploading one local document to Amazon S3. The current release loads machine-local configuration, resolves AWS credentials from an existing IAM Identity Center (SSO) profile, verifies the signed-in account and permission set with STS GetCallerIdentity, verifies the bucket owner and Region with S3 HeadBucket, and lets you choose a destination folder interactively or with `--dest`. It validates the local file, shows a complete upload summary, asks for confirmation (default No), verifies the identity, bucket and file again, and sends one conditional PutObject (`If-None-Match: *`) that S3 refuses when an object currently exists at the key. This prevents overwriting the key's current object; it does not cover a key whose current version is a delete marker (see the versioning limitation below). After a successful upload it shows an object overview (read with HeadObject), prints the encoded Object URL and copies it to the macOS clipboard. `pnpm global:install` makes it available as the `bb-upload` command in every directory, always run with the pinned Node.js version (see Install as a global command).

Its only AWS requests are GetCallerIdentity, HeadBucket, ListObjectsV2, after explicit confirmation one PutObject, and after a successful upload one read-only HeadObject (plus the SSO credential exchange and token refresh that the SDK performs). `test/unit/aws-command-allowlist.test.ts` fails if source or compiled code uses any other AWS command, uses an allowed command outside its module, or references object downloads (GetObject), multipart uploads, presigned URLs, ACLs, grants, encryption, storage class, tagging or object lock settings.

## Run locally

Development targets macOS, Node.js 26.14.0 LTS and pnpm 10.15.1. With nvm loaded, run these commands in the checkout. Each invocation selects the project's pinned Node version for that child process.

```sh
nvm exec 26.14.0 pnpm install --frozen-lockfile
nvm exec 26.14.0 pnpm dev --help
nvm exec 26.14.0 pnpm build
nvm exec 26.14.0 pnpm start --version
```

`pnpm dev` uses Node's native TypeScript support. `pnpm build` compiles ESM with plain `tsc` and marks the macOS executable `dist/cli.js` runnable. Rebuild after editing source to update `pnpm start`. The package bin name is `bb-upload`. Run directly, `dist/cli.js` uses the active Node; the global command below always uses the pinned one.

```sh
bb-upload                                          # asks for the file path
bb-upload ~/Downloads/report.pdf                   # choose the folder with arrow keys and Enter
bb-upload report.pdf --dest legal/pdf/             # use a typed destination instead
bb-upload report.pdf --dest /                      # the bucket root
bb-upload report.pdf --dest legal/pdf/ --dry-run   # read-only checks, no upload request
bb-upload report.pdf --dest legal/pdf/ --no-copy   # upload, but leave the clipboard alone
bb-upload video.mp4 --allow-large-file             # over 100 MiB, up to 200 MiB
bb-upload report.pdf --bucket example.test         # skip the bucket selector
```

| Exit status | Meaning                                                                                                                                                                                                                                                                                                                                                         |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0           | Uploaded, dry run completed, help, guide or version                                                                                                                                                                                                                                                                                                             |
| 1           | Nothing was uploaded: a file, configuration, identity, bucket or destination problem, an answer of No or the Cancel menu choice, or a definite rejection by S3 (for example, the key exists)                                                                                                                                                                    |
| 2           | Usage error, found before AWS is contacted (bucket errors after the configuration is read, the others before): an unknown `--bucket`, a missing `--bucket` without a terminal, invalid arguments, an invalid `--dest` (including a `--dest` that makes the object key too long for this file name), or no terminal. A file name that cannot be uploaded exits 1 |
| 3           | The upload outcome is unknown (no response or a server error after the request was sent). Check the key before trying again                                                                                                                                                                                                                                     |
| 130         | Ctrl+C stopped the run before an upload request was sent (in a prompt, during SSO sign-in, or while checks were running). Nothing was uploaded                                                                                                                                                                                                                  |

`bb-upload --help` lists the options and `bb-upload --guide` prints a longer usage guide. Help, guide and version never load configuration or contact AWS. Folder navigation and the upload confirmation need a terminal. Without one, `--dest` with `--dry-run` still works (plus `--bucket` with a v2 configuration); anything else exits with 2.

## Install as a global command

Run this once in the checkout, in any shell, whichever Node.js version is active. Afterwards `bb-upload` works in every directory and always runs with Node.js 26.14.0:

```sh
pnpm global:install
bb-upload --version
```

| Task                                          | Command (in the checkout)   |
| --------------------------------------------- | --------------------------- |
| Install, or update after `git pull`           | `pnpm global:install`       |
| Rebuild after editing source                  | `pnpm global:install`       |
| Link again without rebuilding (after a build) | `sh scripts/global.sh link` |
| Uninstall                                     | `pnpm global:uninstall`     |

How it works (`scripts/global.sh`):

- It finds the Node.js version in `.nvmrc` under nvm's directory (`$NVM_DIR`, default `~/.nvm`), checks that binary's version and the pnpm version in `packageManager`, then runs `pnpm install --frozen-lockfile` and `pnpm build` with that Node first on PATH for those two commands only.
- It writes a launcher to `.local/bin/bb-upload` in the checkout. Git ignores it because it holds this machine's absolute paths to that Node binary and to `dist/cli.js`. The launcher replaces itself with Node (`exec`), so there is no wrapper process: arguments, the terminal, standard output and error, exit status and Ctrl+C reach bb-upload unchanged.
- It links `~/.local/bin/bb-upload` to the launcher. That directory must already be on PATH; set `BB_UPLOAD_BIN_DIR` to use another directory that is. It refuses to replace a `bb-upload` it did not create, and uninstalling removes only the link and launcher it created. It never changes shell configuration, PATH, nvm's default version or pnpm settings.
- If the pinned Node or `dist/cli.js` is missing, the command exits 127 and says to run `pnpm global:install` again.

When another Node version is active, pnpm prints an "Unsupported engine" warning for the outer `pnpm global:install` process. It is expected: installation, build and the command itself use the pinned Node.

`pnpm link --global` and `pnpm add --global` are not used. pnpm's global bin directory is not configured here and is set up by `pnpm setup`, which edits shell configuration. pnpm 10.15.1's default command shim runs the first `node` on PATH, so the command would follow the active Node version. Its pinned alternatives do not fit either: a per-package Node path produces a shim that runs Node as a child process (no `exec`), and `executionEnv.nodeVersion` downloads a pnpm-managed Node instead of using the installed Node.js 26.14.0. Nothing is published to a registry (`"private": true`).

### Troubleshooting

| Symptom                                                                 | What to do                                                                                                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bb-upload: command not found`                                          | Open a new terminal, then run `type -a bb-upload`. `~/.local/bin` must be on PATH; if it is, run `pnpm global:install` in the checkout.                                                          |
| A different `bb-upload` runs                                            | `type -a bb-upload` lists every match in PATH order. An earlier one (for example a package installed globally into the active nvm Node) takes precedence; remove it or put `~/.local/bin` first. |
| Install stops with "already exists and is not this checkout's launcher" | Something else is at `~/.local/bin/bb-upload`. Inspect it with `ls -l ~/.local/bin/bb-upload`, remove or rename it yourself if it is not needed, then install again.                             |
| Exit 127, "Node.js was not found at …"                                  | Node.js 26.14.0 was removed from nvm. Run `nvm install 26.14.0` (the default version is not changed), then `pnpm global:install`.                                                                |
| Exit 127, "… dist/cli.js is missing"                                    | The build output was removed. Run `pnpm global:install`.                                                                                                                                         |
| The command broke after a branch switch or a build                      | It runs the checkout's `dist/` in place. Return to a working state and run `pnpm global:install`.                                                                                                |
| "Unsupported engine" warning during install                             | Expected when another Node version is active; see above.                                                                                                                                         |
| "Configuration file not found"                                          | Create `~/.config/bb-upload/config.json` from `config.example.json` with your own values (see Local configuration).                                                                              |
| The SSO session is missing or expired                                   | Answer Yes when bb-upload offers to run `aws sso login`, or run `aws sso login --profile <profile>` yourself.                                                                                    |
| Exit 2, "no terminal is available"                                      | Run it in a terminal, or use `--dest` with `--dry-run` for a non-interactive check.                                                                                                              |
| Exit 3, outcome unknown                                                 | Check whether the printed key exists and matches the printed size and SHA-256 before trying again.                                                                                               |

## Development checks

Use the pinned runtime for each command, for example `nvm exec 26.14.0 pnpm test`.

| Script                              | Purpose                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| `pnpm typecheck`                    | Check source, tests and Vitest configuration under strict TypeScript rules |
| `pnpm test` / `pnpm test:watch`     | Run the offline test suite once or in watch mode                           |
| `pnpm test:coverage`                | Collect V8 coverage                                                        |
| `pnpm lint`                         | Check ESLint rules                                                         |
| `pnpm format` / `pnpm format:check` | Apply or verify Prettier formatting                                        |

`src/cli.ts` parses arguments, opens and checks the local file (`src/local-file.ts`), then loads configuration (`src/config.ts`), authenticates (`src/auth.ts`), verifies the bucket and lists folders (`src/s3.ts`), selects the destination and builds the object key (`src/destination.ts`), uploads (`src/upload.ts`, the only module that writes), then reads the object overview and builds its addresses (`src/overview.ts`) and copies the Object URL (`src/clipboard.ts`). `src/terminal.ts` escapes untrusted text before it is printed. `runCli` is asynchronous, never rejects, and returns the exit status. Only the executable entry sets the process exit code. Source files import each other with `.ts` specifiers so `node src/cli.ts` runs directly; `tsc` rewrites them to `.js` (`rewriteRelativeImportExtensions`).

Vitest discovers tests only under `test/`, and none of them contact AWS:

- `test/unit/config.test.ts`, `auth.test.ts`, `s3.test.ts`, `destination.test.ts`, `upload.test.ts`, `terminal.test.ts` and `cli.test.ts` exercise the modules with injected fakes. `cli.test.ts` covers the confirmation, dry run, re-verification and upload outcome matrix, and that no PutObject is sent when any prerequisite fails.
- `test/unit/local-file.test.ts` checks file validation against real files in a temporary folder: paths, symbolic links, FIFOs, permissions, size limits (with sparse files), Unicode names, and changes after validation. `test/s3-fake.ts` simulates S3 listing (prefixes, delimiter, pagination) over a synthetic key list. The folder prompt is driven with real key presses through in-memory streams.
- `test/unit/auth-sdk.test.ts` runs the pinned AWS SDK against a temporary synthetic home directory and in-process HTTP responses. It pins the error classification to the SDK's real messages and checks that ambient credentials and endpoint overrides are ignored.
- `test/unit/s3-sdk.test.ts` sends HeadBucket and ListObjectsV2 through the pinned S3 client (real serializer, signer and deserializer) and answers in-process. It checks the signed credentials, endpoint and `x-amz-expected-bucket-owner` header, the Region header on success and error responses, that redirects are not followed, and that one SSO provider signs both STS and S3 requests.
- `test/unit/upload-sdk.test.ts` sends PutObject through the pinned S3 client offline. It checks the signed `if-none-match: *`, `x-amz-expected-bucket-owner` and `x-amz-checksum-sha256` headers, a fixed `content-length` with no chunked or trailer encoding, no ACL or encryption headers, the exact body bytes, the parsing of real 412, 409, 400 and 403 error responses, and that a failed upload is sent exactly once.
- `test/unit/overview.test.ts`, `overview-sdk.test.ts` and `clipboard.test.ts` cover the Object URL, S3 URI and ARN, HeadObject (through the pinned SDK offline, including a check that the Object URL equals the request path the SDK serializes for keys with spaces, Unicode, `+`, `%`, `?`, `#` and other reserved characters), and pbcopy through a fake spawn. No test runs the real pbcopy.
- `test/unit/auth-prompt.test.ts` drives the real SSO sign-in question (default No, Ctrl+C).
- `test/unit/aws-command-allowlist.test.ts` enforces the AWS command allowlist on `src/`, and on `dist/` when it has been built (run the tests after `pnpm build`, as the check order above does).
- `test/unit/global-install.test.ts` runs `scripts/global.sh` in a temporary checkout, nvm directory and bin directory (paths with spaces and a quote), with a decoy `node` first on PATH. It checks that the launcher execs the pinned Node with arguments and exit status unchanged, that installing again is safe, that an existing `bb-upload` is never replaced, and that uninstalling removes only what it created. With a build present, it also runs the real CLI through the launcher.
- `sh scripts/acceptance-offline.sh` (after `pnpm build`) checks the built CLI's exit statuses and messages offline, with a temporary `HOME` and the example configuration.
- `test/workflow/cli-entry.test.ts` runs `node src/cli.ts`, and the built `dist/cli.js` when present, as a child process with a synthetic environment.

## Local configuration

The config path is `$XDG_CONFIG_HOME/bb-upload/config.json` when `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/bb-upload/config.json`. Two formats are accepted. [config.example.json](config.example.json) shows the multi-bucket (v2) format with fictional values: `"version": 2` and a `buckets` array, listed in selector order. Every entry is complete (nothing is shared or inherited) and names `bucket`, `profile`, `accountId`, `accountName`, `permissionSet`, `region`, `expectedBucketOwner` and `publicAccess`; a bucket may appear only once. The single-bucket (v1) format is the same seven fields as one flat object, without `publicAccess`, and needs no change.

To move from v1 to v2, back up the file, wrap your existing object as `{ "version": 2, "buckets": [ ... ] }`, add `publicAccess` to it and add further entries. A v1 build rejects a v2 file, so restore the backup before going back.

`publicAccess` is `"public"`, `"private"` or `"unknown"`. It is your declaration: bb-upload does not check it and has no permission to. It only changes the wording shown before you confirm; a v1 file counts as unknown.

Validation is strict: every field is required, unknown fields are rejected, and each value is checked against its AWS format (12-digit account IDs, permission set name rules, Region code, general purpose S3 bucket name rules, and a profile name that cannot start with `-`). Bucket names with the suffixes reserved for directory buckets and access point aliases (`--x-s3`, `--table-s3`, `-s3alias`, `--ol-s3`) are rejected. `accountName` is printed, so it may not contain control or invisible formatting characters. Error messages name the file, field and rule but never repeat configured values or file contents; unknown field names are escaped and truncated to 64 characters.

The caller account (`accountId`) and the bucket owner (`expectedBucketOwner`) are independent settings, and the owner is never derived from the caller. Every S3 request sends `ExpectedBucketOwner` (see `bucketRequestParams` in `src/config.ts`), so S3 refuses the request if another account owns the bucket. Before relying on a candidate owner, verify it yourself with a read-only request:

```sh
aws s3api head-bucket --bucket <bucket> --expected-bucket-owner <owner-account-id> --profile <profile>
```

A 403 response means the bucket does not belong to that account or the role cannot read it.

Keep actual settings outside the checkout. Account and destination settings identify the intended resources and must never contain credentials.

## AWS authentication

Credentials come only from the configured profile, through the SDK's `fromSSO` provider, passed explicitly to the STS client. Ambient credentials (`AWS_ACCESS_KEY_ID` and similar), `AWS_PROFILE`, and endpoint overrides (`AWS_ENDPOINT_URL*`) do not affect the identity or endpoint. The SDK and the AWS CLI manage their own token caches; bb-upload never reads or edits them.

After GetCallerIdentity succeeds, bb-upload parses the assumed-role ARN strictly and requires:

- the returned account and the account inside the ARN both equal `accountId`;
- the role name equals `AWSReservedSSO_<permissionSet>_<suffix>` exactly, where the suffix is 16 lowercase hexadecimal characters. AWS documents the suffix only as unique; this format comes from its published examples. A different format fails closed.

When the SSO session is missing or expired, and only then, bb-upload asks (default No) whether to run `aws sso login --profile <profile>`. It runs the AWS CLI with separate arguments and no shell, then creates a new credential provider and client and verifies once more. Without a terminal it prints the command instead of prompting. Access denial, network failures, profile problems, identity mismatches, and unrecognised errors stop without offering login. Error output shows AWS error names only, never raw messages or credentials. A successful check prints only the account, permission set and profile; the STS session name (usually your sign-in name) and the role suffix are checked but neither retained nor printed.

## Bucket and destination

`--bucket <name>` must match a configured name exactly. Without it, a v1 file means its one bucket, and a v2 file shows a selector (even with one entry) with Cancel. There is no fallback to another bucket or profile. An unknown name, or a v2 file without `--bucket` and without a terminal, exits 2: unlike other usage errors this happens after the configuration is read, but before any AWS request. Only the selected bucket's profile is used or offered a sign-in.

Read-only S3 requests use the credential provider instance that passed STS verification (`authenticate` returns it): the same SSO profile and role, whose credentials the SDK may refresh. The upload is signed with one fixed credential snapshot that STS verified after confirmation (see below). The S3 client sets the Region and profile explicitly, ignores `AWS_ENDPOINT_URL*`, and does not follow Region redirects.

Before any listing, HeadBucket checks the bucket with `ExpectedBucketOwner`. S3 reports the bucket's Region in the `x-amz-bucket-region` response header, on success and on most errors, so bb-upload compares it with `region` without needing GetBucketLocation. A different Region, a missing Region header, a 403 (the owner does not match or the role may not access the bucket), or a 404 stops the run. The configured Region is never changed automatically.

Folder navigation lists one level at a time with ListObjectsV2, `Delimiter` `/` and the current folder as `Prefix`. S3 returns the next level's folders as `CommonPrefixes` and the objects at this level as `Contents`; nothing deeper is fetched. A level is read in pages of up to 1,000 entries, following the continuation token until new folders appear, at most five pages at a time; **Load more...** fetches the next pages. Folders reported on several pages are shown once. An object whose key equals the folder prefix (a folder marker) makes an empty folder visible. Prefixes are kept exactly as S3 returns them (spaces, case and Unicode); only their display is escaped.

Typed `--dest` values follow rules defined in Phase 4: `/` means the bucket root; otherwise the value must not be empty or start with `/`, a missing trailing `/` is added, and empty, `.` or `..` folder names, folder names with leading or trailing whitespace, `\`, control or formatting characters, and prefixes over 1,023 UTF-8 bytes are rejected. Nothing is case-folded, trimmed or Unicode-normalized. Folders chosen by navigation already exist in S3 and are used as returned.

A destination is reported as an existing folder (something is visible under it, or it is the root), a new or empty folder (nothing visible), or unverified (listing it is not permitted). A failed listing never counts as "does not exist": network and other operational failures stop the run. Uploading to a new or unverified destination needs an extra confirmation.

## File validation and upload

Without a file argument, bb-upload asks for the path (in Finder, select the file and press Option + Command + C to copy it). The answer is first used exactly as entered. Only if nothing exists at that path is it tried once more without backslash escaping, so that a Finder path pasted as `My\ File.pdf` works; a backslash before a letter, digit, `/` or accented character is never treated as escaping. If both forms name a file, the literal one wins: check the local file in the summary. Quotes are not removed and nothing is trimmed, expanded or run by a shell (only `~` and relative paths are resolved, as for arguments). Command-line arguments are not affected. An empty or invalid answer ends the run; it is not asked again. Without a terminal the argument is required (exit 2).

The file argument may be absolute, relative to the current folder, or start with `~/`. `~user` paths and paths ending in `/` are rejected. Before configuration is read or AWS is contacted, bb-upload:

1. reads the path with `lstat` and rejects a missing path, a symbolic link as the final component (links in parent folders are followed), a folder, and anything that is not a regular file;
2. opens it read-only with `O_NOFOLLOW` and `O_NONBLOCK`, and checks that the opened file is the one inspected (same device and inode);
3. rejects an empty file, anything over 100 MiB (104,857,600 bytes) unless `--allow-large-file` is given, and anything over 200 MiB (209,715,200 bytes) always;
4. computes the SHA-256 of the content from the open handle, and fails if the file changed while it was read;
5. derives the content type from the file extension (a built-in table; unknown extensions use `application/octet-stream`).

The object key is the destination prefix followed by the file name, unchanged. The file name may not be empty, `.` or `..`, contain `/`, `\`, control or formatting characters, or start or end with whitespace. The whole key must be at most 1,024 UTF-8 bytes. Both modes use the same check (`buildObjectKey`): a typed `--dest` that would produce an invalid key exits with 2, and a navigated folder that cannot produce a valid key is shown but cannot be chosen. Existing S3 prefixes are never rewritten.

The summary shows the account and permission set, bucket, owner and Region, local path, size, content type, destination and its status, the exact object key, and the full `s3://` object address. A new/empty or unverified destination asks an extra question first; both questions default to No, and A real upload without a terminal exits 2 before any question; Ctrl+C in a prompt stops the run with exit status 130. `--dry-run` runs the read-only checks (local file, configuration, identity, bucket owner and Region, destination), prints the summary, and exits 0 without asking to confirm and without sending PutObject. It does not test PutObject permission and cannot guarantee that a real upload will succeed: the role may lack `s3:PutObject`, a bucket policy may refuse the request, or the key may be taken in the meantime. bb-upload never writes anything to test permissions.

After confirmation, `authorizeWrite` (`src/auth.ts`) resolves the verified provider once, refuses credentials that expire within 5 minutes, and verifies that exact snapshot with STS. The write client is built with a provider fixed to that snapshot, so the upload is signed with exactly the credentials STS just accepted, and the SDK cannot refresh them in between. If the SSO session expired after the first check, sign-in is offered (default No); after a renewal the summary is shown again and the upload must be confirmed again, so a renewal never proceeds on the earlier confirmation. The write client allows one attempt (`maxAttempts` 1). bb-upload then repeats the bucket owner and Region check, and checks that the file is unchanged: same path, same device and inode, not replaced by a link, and the same size, modification time and change time. The upload is one PutObject, streamed from the same open file handle, with `IfNoneMatch: "*"`, `ExpectedBucketOwner`, `ContentLength`, `ContentType` and `ChecksumSHA256`, and nothing else. S3 evaluates `If-None-Match: *` atomically when it stores the object and refuses the write with 412 if the key has a current object, so overwrite protection never relies on an earlier existence check. The condition applies only to the key's current version ([AWS: conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)). If the current version is a delete marker, the write succeeds and becomes the new current version. In a versioning-enabled bucket the older versions are kept. In a versioning-suspended bucket every write stores the `null` version and replaces any existing `null` version ([AWS: versioning-suspended buckets](https://docs.aws.amazon.com/AmazonS3/latest/userguide/AddingObjectstoVersionSuspendedBuckets.html)), so a write over a delete marker can permanently replace a noncurrent `null`-version object. bb-upload cannot see the bucket's versioning state: GetBucketVersioning is deliberately not among its allowed operations, and the operator's role was denied it in both the AWS CLI and the console, so the state of the configured bucket is unknown. This limitation is accepted for controlled testing with unique keys. S3 can also refuse the write with 409 when a conflicting operation on the same key is in progress at the same time. The SDK sends no automatic retry: the client allows one attempt, and the SDK also refuses to retry a streamed body.

Outcomes are reported as one of:

- **Uploaded** (2xx): the object overview (next section), exit 0.
- **Rejected** (exit 1): 412 (an object already exists), 409 (a concurrent conditional write), 400 BadDigest, InvalidDigest or IncompleteBody (the bytes received did not match the checked file), 403, any other 4xx, a Region mismatch, or a credential failure before sending.
- **Uncertain** (exit 3): a 5xx, a successful status whose response could not be read, or no response at all after the request may have been sent, including when the local file cannot be read while it is being sent (the request is then aborted). The object may or may not exist. bb-upload prints the object address, the file size and its SHA-256, and tells you not to retry yet: first check whether that exact key exists and, if it does, whether it holds this file. Decide whether to upload again only after that check. A repeat upload cannot replace a stored object (it would be refused with 412), but it is not a substitute for checking.

**Ctrl+C during the upload.** While the PutObject request is in flight, the first Ctrl+C does not stop it: bb-upload says it is waiting for the answer from S3 and then reports the result as usual. A second Ctrl+C aborts the request, and the run ends as an uncertain outcome (exit 3) with the object address, size and SHA-256 to check, because S3 may already have stored the object. After the outcome is known, Ctrl+C only skips the remaining read-only steps (overview, clipboard); the result and its exit status stand.

The upload stream, both S3 clients and the file handle are released on every path, including cancellation and errors. Releasing happens after the result is decided: a failure while closing the file, destroying the stream or destroying a client is reported as a separate warning and never changes the reported result or the exit status.

### Limits of local file protection

- The open handle pins the inode, so renaming or replacing the path after validation cannot change what is uploaded, and such a replacement is detected before the write. Writes into the same file are detected by size, modification time and change time before the write, and by S3 itself during the upload: changed bytes no longer match `ChecksumSHA256`, so S3 rejects them and stores nothing.
- A process that changes the file and then restores its size and timestamps between the final check and the read can only make the upload fail the checksum; it cannot make different content be stored.
- Timestamps come from the file system. A file on a network or FUSE file system with unreliable timestamps relies on the checksum alone.
- macOS has no mandatory file locks, so other processes are not prevented from writing to the file; they are only detected.

## Object overview, Object URL and clipboard

These steps run only after a confirmed **Uploaded** outcome, never for a dry run, a rejected, uncertain or cancelled upload, or any failure. They are read-only and cannot change the exit status: a failure is a warning.

- **Overview.** One HeadObject with `ExpectedBucketOwner` and `ChecksumMode: ENABLED`, sent with the read client (default retries; it is read-only). It is tied to the object the PUT created: `VersionId` when the PUT returned a real version ID, otherwise `If-Match` with the PUT's ETag. A version ID of `null` (unversioned or versioning-suspended bucket) is not an immutable historical version: it names whatever object holds the null version now, so it is matched by ETag instead. ETag matching cannot tell this upload apart from a later write of identical content to the same key. If the PUT returned neither a version ID nor an ETag, no HeadObject is sent (it could describe a different object), a warning is printed, and the upload still succeeds with exit 0. It shows the key, S3 URI, Object URL, ARN, Region, size, content type, last-modified time, ETag, version ID, storage class, encryption algorithm, and whether the SHA-256 that S3 stored matches the local file. It never shows the KMS key ID or user metadata. "Uploaded", the addresses and the PUT's ETag and version ID are printed before HeadObject is sent, so a slow or stalled overview never hides the result. If the request for a specific version is denied (HTTP 403 or AccessDenied) and the PUT returned an ETag, exactly one more HeadObject is sent with `If-Match` on that ETag, with the same bucket, key, `ExpectedBucketOwner` and `ChecksumMode`. Its metadata is shown only if it reports exactly the version ID the PUT returned; a missing or different version ID discards it with a warning. There is never an unconditional HeadObject, and other failures (412, 404, 5xx, network) get no fallback. Live testing showed that the configured role is denied HeadObject for a specific version but allowed ordinary and `If-Match` HeadObject with `ChecksumMode`, so on that bucket the overview comes from the fallback. AWS documents "the relevant read object (or version) permission", so a request naming a version may need `s3:GetObjectVersion`. Without permission, the stored-object lines are left out and a warning is printed. A HEAD error carries no error code, so a 403 can also mean the object is missing and the role lacks `s3:ListBucket`. A SHA-256 that differs from the local file is a warning.
- **Object URL.** `https://<bucket>.s3.<region>.amazonaws.com/<key>`, with every key segment percent-encoded per RFC 3986 (as the AWS SDK encodes request paths) and `/` kept. A bucket name with dots uses path style, `https://s3.<region>.amazonaws.com/<bucket>/<key>`, because a dotted name cannot be an HTTPS host name; the SDK does the same. China and GovCloud Regions use their partition's domain and ARN partition. The URL identifies the object. bb-upload never presigns URLs or changes access settings, and does not check who can read the object. The URL is also shown in the upload summary.
- **Not a website address.** The Object URL is the S3 address. It is not the address of a website or CDN in front of the bucket.
- **Active content.** `.html`, `.svg` and `.js` files are uploaded with their web content types and can run script on a site that serves them. Upload them to a website bucket only if you trust their content.
- **Clipboard.** On macOS the Object URL is copied with `/usr/bin/pbcopy` (by absolute path), run without a shell or arguments, with the URL written to its standard input (no trailing newline) and a 3-second timeout. `--no-copy` skips it. Elsewhere, or if pbcopy is missing, fails or times out, a note says the URL was not copied.

## Known limitations

- **Large uploads are not yet verified against real S3.** Files up to 200 MiB are tested offline only. The upload is still one PutObject with no resume: a failure part-way means starting again after checking the key. On very slow links (below roughly 0.6 Mbit/s) the 60-second idle timeout can end a run as uncertain (exit 3) while the last bytes are still being sent. In offline tests on one Mac, peak memory was about 180 MiB for a 100 MiB file and 194 MiB for a 200 MiB file; this is an observation, not a guarantee.
- **Bucket versioning is unknown.** `If-None-Match: *` protects only the key's current object. If the current version is a delete marker, the write succeeds; in a versioning-suspended bucket it can then replace a noncurrent `null`-version object. GetBucketVersioning is denied to the configured role, so the state is unknown. This is accepted for use with unique keys.
- **Unusual S3 folder names.** Folder names that the typed `--dest` rules reject (empty segments, `.` or `..`, leading or trailing whitespace, `\`, control or formatting characters) can be browsed but not chosen as a destination.
- **File name spelling.** The key uses the last path component exactly as you typed or pasted it, which can differ from the name on disk: on a case-insensitive volume `REPORT.pdf` opens `report.pdf` but uploads as `REPORT.pdf`, a different key that `If-None-Match` does not protect. The NFC and NFD forms of the same visible name (for example an accented letter typed differently) also produce different keys. Nothing is normalized and no warning is shown; check the object key in the summary.
- **Clipboard persistence.** The copied Object URL stays on the clipboard after bb-upload exits, and clipboard managers may keep a history of it. Use `--no-copy` to skip copying. Who can read it depends on the bucket, which bb-upload does not check.
- **Credentials at the write.** The upload is signed with the STS-verified snapshot, but S3 checks those credentials when the request arrives. If they are revoked, or expire during a very long transfer despite the 5-minute margin, S3 refuses the write.
- **Unsent uploads reported as unknown.** A PutObject that fails before reaching S3 (for example a DNS or connection-refused error) is reported as uncertain (exit 3), because the client cannot always tell whether any bytes were sent.
- **Network timeouts.** S3 requests give up after 10 seconds without a connection or 60 seconds without any network activity. During PutObject that is an uncertain outcome (exit 3); during the overview it is a warning.
- **Listing encoding.** Listing does not request `EncodingType=url`, so an object key containing characters that XML 1.0 cannot represent may make a listing fail. The run then stops with an error; nothing is guessed.
- **Role suffix format.** The Identity Center role suffix (16 lowercase hexadecimal characters) is inferred from AWS's published examples and was confirmed against a real role without revealing it. AWS documents the suffix only as unique; if the format changes, verification fails closed.
- **SDK logging** is silenced on the S3 clients; bb-upload reports every outcome itself.
- **Global command.** It runs this checkout's `dist/cli.js` in place. A rebuild changes it at once; a failed build, a branch switch, moving or deleting the checkout, or removing Node.js 26.14.0 from nvm changes or breaks it until `pnpm global:install` is run again. It relies on `~/.local/bin` staying on PATH ahead of any other `bb-upload`.
- **Ctrl+C outside prompts.** Before the upload request, Ctrl+C outside a prompt stops Node with SIGINT: the shell shows status 130, but no message is printed, and a parent process sees a signal rather than an exit code.

Design decisions, approved and unresolved, are recorded in [docs/architecture.md](docs/architecture.md).

## Acceptance record

Sanitized results of operator-run live checks are kept in [docs/acceptance.md](docs/acceptance.md).

**Version 2 (0.2.0):** the operator's read-only dry runs passed for every configured bucket, and one approved synthetic upload succeeded in the sandbox. Not verified: uploads to any other bucket, a 200 MiB upload, and the buckets' public access and versioning settings. Installation and rollback: [docs/release-plan.md](docs/release-plan.md).

## Live testing

There is no automated live test runner, and routine tests never contact AWS. Live acceptance is run by the operator, in their own terminal, with the normal CLI:

1. Before each write, the operation, the verified account and permission set (by reference to the local configuration, never printed in shared material), the bucket, the exact object key, the synthetic file and the purpose are stated, and the operator approves that write explicitly.
2. Writes go only under the approved sandbox prefix (`dev-sandbox/s3-uploader/`), to a new key whose name is generated for that run (UTC time plus random hex), with a generated one-line synthetic text file. No folder marker is created.
3. A collision test reuses only the object created by that same run, with the same file and key, and must be refused with "already exists" (exit 1) and leave the object unchanged.
4. Checks that need the result (clipboard, SHA-256, object snapshot) run in the same command block as the upload, using read-only AWS CLI calls (`head-object`).
5. Nothing is deleted. The operator keeps the remaining keys privately; results are recorded in [docs/acceptance.md](docs/acceptance.md) without identifiers.

Should an automated runner be added later, it must stay outside ordinary test discovery and enforce a separate, operator-maintained `live-policy.json` in the machine-local config directory, with `accountId`, `permissionSet`, `bucket`, `expectedBucketOwner` and a literal `prefix` ending in `/`, provisioned from independently approved values and never copied from the runtime configuration. It must fail closed when the policy is missing, invalid or inconsistent with the verified identity, bucket owner or request; build the exact key from the approved prefix and one generated synthetic name; recheck that key at the write boundary; ask for explicit approval before each write; and never delete objects.

## Repository hygiene

Use synthetic identifiers in source, fixtures and documentation. Review the entire staged diff and lockfile before committing. Supplement review with a staged credential and private-identifier scan. When available, Gitleaks can scan staged changes with redaction. Its built-in rules look for secrets and still require a separate organization-specific review. See [Gitleaks](https://github.com/gitleaks/gitleaks).
