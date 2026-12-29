# bb-upload v2 release plan

These steps need release approval before they are run. The release is complete
once `main` is tagged `v0.2.0` and the smoke checks pass.

## Facts that set the order

- The global command runs `dist/` of the **main checkout** directly. Building
  there replaces the installed version at once.
- v2 reads a v1 configuration. **v1 cannot read a v2 configuration.** So
  install first and migrate the configuration second; roll back in reverse.
- `dist/` and the configuration are not in Git. Back both up.
- No dependency changed between v1 and v2.
- `main` has no commits that `feature/v2` lacks, so the merge can fast-forward.

## Version

Release **0.2.0** (from 0.1.0): new features and some changed behaviour, before
1.0. Set `"version"` in `package.json` on `feature/v2`, run the checks, and
commit it as the release commit (step 0, last block). Tag it `v0.2.0` after the
merge.

## 0. Set up and check

Open a **new** terminal and use it for the whole release. Stop at the first
unexpected result.

```sh
M="$HOME/Documents/Codes/Personal/scripts/s3-uploader-cli"
W="$HOME/Documents/Codes/Personal/scripts/s3-uploader-cli-v2"
B="$HOME/bb-upload-release-backup"
CFG="${XDG_CONFIG_HOME:-$HOME/.config}/bb-upload/config.json"
cd "$W"
export PATH="$HOME/.nvm/versions/node/v$(cat .nvmrc)/bin:$PATH"
pnpm typecheck && pnpm lint && pnpm format:check && pnpm build && pnpm test && sh scripts/acceptance-offline.sh
git -C "$W" status --short
git -C "$M" status --short
git -C "$M" log --oneline feature/v2..main
echo "$CFG"
ls -l "$CFG"
```

Expected: checks pass; the worktree is clean; the main checkout shows only
`?? docs/v2-plan.md`; the `log` command prints nothing. `CFG` must be the configuration your everyday
`bb-upload` uses, normally `~/.config/bb-upload/config.json`; if it names a test
folder, `XDG_CONFIG_HOME` is set, so stop. If `ls -l` shows a symbolic link,
stop: step 5 would replace the link with a file.

Then make the release commit:

```sh
sed -i '' 's/"version": "0.1.0"/"version": "0.2.0"/' package.json &&
pnpm build && pnpm test && sh scripts/acceptance-offline.sh &&
git -C "$W" commit -am "Release 0.2.0"
```

## 1. Back up

`mkdir` fails if the folder exists, so an earlier backup is never overwritten.

```sh
mkdir -m 700 "$B" &&
cp -Rp "$M/dist" "$B/dist-v1" &&
cp -p "$CFG" "$B/config.v1.json" &&
cp -p "$M/docs/v2-plan.md" "$B/v2-plan.draft.md" &&
git -C "$M" rev-parse HEAD > "$B/main-commit.txt" &&
ls -l "$B"
grep -Eq '"(version|buckets)"' "$B/config.v1.json" && echo "STOP: not a v1 config"
```

The last line must print nothing.

The backup holds real configuration values. Keep it outside any repository.

## 2. Merge

The untracked `docs/v2-plan.md` in the main checkout is an older draft of the
tracked one, and would block the merge. Move it aside; it is not deleted.

```sh
mv "$M/docs/v2-plan.md" "$B/v2-plan.draft.moved.md" &&
git -C "$M" merge --ff-only feature/v2 &&
git -C "$M" tag v0.2.0 &&
git -C "$M" log --oneline -1
```

Compare the draft if wanted: `diff "$B/v2-plan.draft.md" "$M/docs/v2-plan.md"`.
The merge does not change `dist/`, so the installed command is still v1 code
(it may already report 0.2.0, read from `package.json`). Pushing `main` and the
tag is a separate decision.

## 3. Update the global command

```sh
cd "$M" && pnpm global:install
```

This installs from the lockfile, builds `dist/` and keeps the existing link.

## 4. Smoke checks with the v1 configuration

The configuration is still v1. The dry run sends read-only requests to AWS.

```sh
cd "$HOME"
echo test > "$B/smoke.txt"
bb-upload --version
bb-upload --help
bb-upload --guide
bb-upload "$B/smoke.txt" --bucket not-configured --dest smoke/ --dry-run; echo "exit $?"
bb-upload "$B/smoke.txt" --dry-run; echo "exit $?"
```

Expected: `0.2.0`; help lists `--guide`; the unknown bucket exits 2; the dry
run browses folders, shows "Public access unknown", uploads nothing, exit 0.

## 5. Migrate the configuration

Set `V2` to the v2 file that passed your dry runs. Its format is in
`config.example.json`: complete entries, in selector order, with
`"publicAccess": "unknown"` until confirmed.

```sh
V2="<path to your tested v2 config.json>"
cp "$V2" "$CFG.new" && chmod 600 "$CFG.new" && mv "$CFG.new" "$CFG"
```

If you have no tested file, write one under
`$HOME/.config/bb-upload-v2-test/bb-upload/config.json`, dry-run it with
`XDG_CONFIG_HOME="$HOME/.config/bb-upload-v2-test"`, then use it as `V2`.

## 6. Smoke checks with the v2 configuration

Read-only. Use a folder that already exists, or `/`. Create no folders.

```sh
bb-upload "$B/smoke.txt" --dest smoke/ --dry-run; echo "exit $?"
bb-upload "$B/smoke.txt" --dry-run; echo "exit $?"
bb-upload "$B/smoke.txt" --bucket "<configured name>" --dest "<existing prefix>" --dry-run; echo "exit $?"
```

Expected:

1. First command: the bucket selector appears. Choose Cancel: exit 1.
2. Second command: selector, then folder browser: exit 0.
3. Third command: no selector: exit 0. Repeat it for each configured bucket.

Then run `bb-upload`, paste a Finder path and choose Cancel.

A real upload is not part of the smoke checks and needs its own approval.

## Rollback to v1

Do the configuration first, because v1 cannot read v2. The block works in any
terminal. It stops without changing anything if a rollback was already saved; if
it stopped partway, continue from the command that failed.

```sh
M="$HOME/Documents/Codes/Personal/scripts/s3-uploader-cli"
B="$HOME/bb-upload-release-backup"
CFG="${XDG_CONFIG_HOME:-$HOME/.config}/bb-upload/config.json"
[ ! -e "$B/config.v2.json" ] && [ ! -e "$B/dist-v2" ] &&
cp "$CFG" "$B/config.v2.json" &&
cp -p "$B/config.v1.json" "$CFG" &&
mv "$M/dist" "$B/dist-v2" &&
cp -Rp "$B/dist-v1" "$M/dist" &&
bb-upload --help
```

Expected: the help has no `--guide`. `--version` may still say 0.2.0, because it
is read from `package.json`.

The source on `main` is still v2, so **do not run `pnpm build` or
`pnpm global:install` there** until you decide what to do with it. To return the
source to v1 as well, revert the merged commits in a new commit; do not rewrite
history that has been pushed. If only the configuration is wrong, restore
`config.v1.json` alone: v2 runs with it.

## After a stable period

Delete the backup folder (it holds real values) and, if no longer needed,
remove the `feature/v2` worktree. The deferred items stay open.
