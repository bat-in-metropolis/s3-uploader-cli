# bb-upload v2 release plan (0.2.0)

The owner runs these steps. The release is complete when the smoke checks pass
and `main` is tagged `v0.2.0` (step 8). Stop at the first unexpected result.

## Facts that set the order

- The global command runs `dist/` of the **main checkout** directly. Building
  there replaces the installed version at once.
- v2 reads a v1 configuration. **v1 cannot read a v2 configuration.** So
  install first and migrate the configuration second; roll back in reverse.
- `dist/` and the configuration are not in Git. Back both up.
- No dependency changed between v1 and v2.
- `main` has no commits that `feature/v2` lacks, so the merge can fast-forward.

## 1. Keep the tested v2 configuration (in your existing terminal)

Use the terminal in which you ran the v2 dry runs. These commands print paths,
never values.

```sh
echo "XDG_CONFIG_HOME=${XDG_CONFIG_HOME:-not set}"
fc -l 1 | grep -F XDG_CONFIG_HOME | tail -5
find "$HOME/.config" "${XDG_CONFIG_HOME:-$HOME/.config}" "${TMPDIR:-/tmp}" /tmp -name 'config.json*' -path '*bb-upload*' -exec grep -l '"buckets"' {} + 2>/dev/null | sort -u
```

The last command lists the v2 files. Put the one you tested in `FOUND`, then
copy it to the backup folder. `mkdir` fails if the folder already exists, so an
earlier backup is never overwritten.

```sh
FOUND="<path of the tested v2 config.json>"
mkdir -m 700 "$HOME/bb-upload-release-backup" &&
cp "$FOUND" "$HOME/bb-upload-release-backup/config.v2.tested.json" &&
chmod 600 "$HOME/bb-upload-release-backup/config.v2.tested.json" &&
echo SAVED
```

If the list is empty, stop: write the v2 file from `config.example.json`,
dry-run it with `XDG_CONFIG_HOME="$HOME/.config/bb-upload-v2-test"`, then repeat
this step.

## 2. Check, in a new terminal

Use this one terminal for steps 2 to 8.

```sh
M="$HOME/Documents/Codes/Personal/scripts/s3-uploader-cli"
W="$HOME/Documents/Codes/Personal/scripts/s3-uploader-cli-v2"
B="$HOME/bb-upload-release-backup"
CFG="$(realpath "${XDG_CONFIG_HOME:-$HOME/.config}/bb-upload/config.json")"
cd "$W"
export PATH="$HOME/.nvm/versions/node/v$(cat .nvmrc)/bin:$PATH"
echo "$CFG"
ls -l "${XDG_CONFIG_HOME:-$HOME/.config}/bb-upload/config.json"
grep '"version"' package.json
git -C "$W" status --short
git -C "$M" status --short
git -C "$M" rev-parse --abbrev-ref HEAD
git -C "$M" log --oneline feature/v2..main
pnpm typecheck && pnpm lint && pnpm format:check && pnpm build && pnpm test && sh scripts/acceptance-offline.sh
```

Expected:

- `CFG` is the configuration your everyday `bb-upload` uses, normally
  `~/.config/bb-upload/config.json`. If it names a test folder, stop.
- `ls -l` shows no symbolic link. If it does, stop: migration would replace the
  link with a file.
- The version is `0.2.0`; the worktree is clean.
- The main checkout shows only `?? docs/v2-plan.md`, is on `main`, and the `log`
  command prints nothing.
- All checks pass, ending with `13 cases, 0 failed`.

## 3. Back up

```sh
[ -f "$B/config.v2.tested.json" ] && [ ! -e "$B/config.v1.json" ] &&
cp -Rp "$M/dist" "$B/dist-v1" &&
cp -p "$CFG" "$B/config.v1.json" &&
chmod 600 "$B/config.v1.json" &&
printf '%s\n' "$CFG" > "$B/config-path.txt" &&
cp -p "$M/package.json" "$B/package.v1.json" &&
cp -p "$M/docs/v2-plan.md" "$B/v2-plan.draft.md" &&
git -C "$M" rev-parse HEAD > "$B/main-commit.txt" &&
echo BACKUP OK
grep -Eq '"(version|buckets)"' "$B/config.v1.json" && echo "STOP: not a v1 config"
```

Expected: `BACKUP OK` and no `STOP`. The folder holds real configuration values:
keep it outside any repository.

## 4. Merge

The untracked `docs/v2-plan.md` in the main checkout is an older draft of the
tracked one and would block the merge. It is moved, not deleted.

```sh
mv "$M/docs/v2-plan.md" "$B/v2-plan.draft.moved.md" &&
git -C "$M" merge --ff-only feature/v2 &&
git -C "$M" log --oneline -1
```

The merge does not change `dist/`, so the installed command is still v1 code,
although it may already report 0.2.0 (read from `package.json`).

## 5. Install

```sh
cd "$M" && pnpm global:install
```

## 6. Smoke checks with the v1 configuration

The dry run sends read-only requests to AWS.

```sh
cd "$HOME"
echo test > "$B/smoke.txt"
bb-upload --version
bb-upload --help
bb-upload "$B/smoke.txt" --bucket not-configured --dest smoke/ --dry-run; echo "exit $?"
bb-upload "$B/smoke.txt" --dry-run; echo "exit $?"
```

Expected: `0.2.0`; the help lists `--guide`; the unknown bucket exits 2; the dry
run browses folders, shows "Public access unknown", uploads nothing, exit 0.

## 7. Migrate the configuration, then check it

The new file is written under a unique temporary name in the same folder, with
private permissions, then renamed over the old one in one step.

```sh
TMP="$(mktemp "$(dirname "$CFG")/.config.XXXXXX")" &&
cp "$B/config.v2.tested.json" "$TMP" &&
chmod 600 "$TMP" &&
mv "$TMP" "$CFG" &&
echo MIGRATED || rm -f "$TMP"
```

Then, read-only. Use folders that already exist, or `/`. Create no folders.

```sh
bb-upload "$B/smoke.txt" --dest / --dry-run; echo "exit $?"
bb-upload "$B/smoke.txt" --dry-run; echo "exit $?"
bb-upload "$B/smoke.txt" --bucket "<configured name>" --dest / --dry-run; echo "exit $?"
```

1. First command: the bucket selector appears. Choose Cancel: exit 1.
2. Second command: selector, then folder browser: exit 0.
3. Third command: no selector: exit 0. Repeat it for each configured bucket.

Then run `bb-upload`, paste a Finder path and choose Cancel. A real upload is
not part of the smoke checks and needs its own approval.

## 8. Tag

Only after steps 5 to 7 passed.

```sh
git -C "$M" status --short
git -C "$M" tag v0.2.0 &&
git -C "$M" log --oneline -1
```

`status` must print nothing. Pushing `main` and the tag is a separate decision.

## Rollback to v1

Works in any terminal, at any point after step 3. It restores the v1
configuration (first, because v1 cannot read v2), the v1 compiled code and the
v1 `package.json`.

```sh
M="$HOME/Documents/Codes/Personal/scripts/s3-uploader-cli"
B="$HOME/bb-upload-release-backup"
CFG="$(cat "$B/config-path.txt")"
[ -n "$CFG" ] && [ ! -e "$B/config.at-rollback.json" ] && [ ! -e "$B/dist-v2" ] &&
cp -p "$CFG" "$B/config.at-rollback.json" &&
TMP="$(mktemp "$(dirname "$CFG")/.config.XXXXXX")" &&
cp "$B/config.v1.json" "$TMP" &&
chmod 600 "$TMP" &&
mv "$TMP" "$CFG" &&
mv "$M/dist" "$B/dist-v2" &&
cp -Rp "$B/dist-v1" "$M/dist" &&
cp "$B/package.v1.json" "$M/package.json" &&
chmod -R a-w "$M/dist" &&
echo ROLLED BACK || echo "STOP: rollback not completed"
```

It refuses to run twice. If it stops partway, run the remaining lines one at a
time, from the one that failed.

Check:

```sh
bb-upload --version
bb-upload --help
git -C "$M" status --short
```

Expected: `0.1.0`; no `--guide` in the help; `status` shows ` M package.json`.

What this leaves behind:

- `package.json` is a **modified tracked file**: it says 0.1.0 while the source
  on `main` is still v2. Leave it uncommitted.
- `dist/` is **read-only on purpose**, so that `pnpm build` or
  `pnpm global:install` fails instead of rebuilding v2 over the restored v1.
  Do not lift this while `main` holds v2 source.
- To return the source to v1 as well, revert the release commits in a new
  commit; do not rewrite pushed history.
- To install v2 again later: `chmod -R u+w "$M/dist"`, then
  `git -C "$M" restore package.json`, then step 5.

## After a stable period

Delete the backup folder (it holds real values) and, if no longer needed,
remove the `feature/v2` worktree. The deferred items stay open.
