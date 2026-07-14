---
name: release-ixora-cli
description: Release a new version of the @ibm/ixora npm package (the ixora CLI). Bumps package.json + package-lock.json, commits, creates a v<version> git tag, and pushes — the tag push triggers the GitHub Actions publish workflow (.github/workflows/publish.yml) that type-checks, tests, builds, publishes to npm, and cuts the GitHub release. Use when asked to release, publish, ship, or cut a new version of the ixora CLI / @ibm/ixora, or when the user runs /release-ixora-cli [version].
---

# Release the ixora CLI

Cut and publish a new `@ibm/ixora` release. The release is **driven by a git tag**:
pushing a `v*` tag triggers `.github/workflows/publish.yml`, which type-checks,
tests, builds, publishes to npm, and cuts the GitHub release. This skill prepares
the version bump and pushes the tag — CI does the rest.

## Input

**Target version** — semver, no `v` prefix (e.g. `0.4.5`). Taken from the command
argument (`/release-ixora-cli 0.4.5`). If not provided, ask the user — do not guess
the bump level.

## Preflight — every check must pass before changing anything

Run from the repo root. Stop and report if any check fails:

1. **Right repo**: `node -p "require('./package.json').name"` → `@ibm/ixora`.
2. **Clean tree**: `git status --short` is empty. Releases are cut from a clean
   tree — commit or stash unrelated work first.
3. **On the default branch**: `git branch --show-current` → `main`.
4. **Version is new and valid**: target is valid semver and greater than the
   current `package.json` version. Confirm the tag is unused —
   `git tag -l v<version>` is empty and `git ls-remote --tags origin v<version>`
   returns nothing.
5. **Local checks pass**: `npm run lint && npm test && npm run build`. CI runs
   these too, but failing locally is faster feedback than a failed release run.

`git push origin main` (below) sends **every** unpushed commit on `main`, not just
the bump. Review `git log --oneline origin/main..main` and confirm those commits
are meant to ship.

## Release

Execute in order, substituting `<version>`:

```bash
npm version <version> --no-git-tag-version   # bumps package.json + package-lock.json
git add package.json package-lock.json
git commit -m "chore: bump version to <version>"
git tag v<version>
git push origin main                          # push the bump (and any other main commits)
git push origin v<version>                     # push the tag → triggers the publish workflow
```

The tag push is the point of no return: `npm publish` runs in CI and cannot be
undone. Push the tag only once the version is confirmed.

## Verify

1. Find the run and watch it to completion:
   ```bash
   gh run list --workflow=publish.yml --limit 1
   gh run watch <run-id> --exit-status
   ```
2. Confirm the published artifacts:
   ```bash
   npm view @ibm/ixora version    # → <version>
   gh release view v<version> --json url -q .url
   ```
3. Report the npm version and the GitHub release URL.

## If the workflow fails

Workflow steps are sequential: type check → test → build → publish → release.

- **Failed before `Publish to NPM`**: nothing was published. Fix the problem, then
  release again with the **next** patch version. Never reuse or re-push a version
  number — npm rejects re-publishing a version, and a moved tag won't re-trigger
  cleanly.
- **Published but no GitHub release**: cut it manually —
  `gh release create v<version> --generate-notes --title v<version>`.

## What the workflow does

`.github/workflows/publish.yml` triggers on `push` of `v*` tags and runs (Node 20):
reconcile version from the tag, install deps (drops the lockfile, fresh
`npm install`), `tsc --noEmit`, `npm test`, `npm run build`,
`npm publish --access public` (uses the `NPM_TOKEN` secret), then `gh release create`
with auto-generated notes. Read the workflow file directly if its behavior is unclear.
