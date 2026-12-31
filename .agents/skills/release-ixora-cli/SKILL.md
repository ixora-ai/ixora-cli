---
name: release-ixora-cli
description: 'Release a new version of the ixora CLI (@ibm/ixora on npm). Bumps package.json and package-lock.json, commits the bump to main, and pushes the matching v-prefixed tag; the tag push runs .github/workflows/publish.yml, which tests, builds, publishes to npm `latest` (a prerelease to `next`) and creates the GitHub release. Use when asked to release, publish, ship or cut a version of the ixora CLI or @ibm/ixora, or when the user runs /release-ixora-cli [version]. For the Ixora platform and its container images, use ixora-release in the ixora repo.'
metadata:
  internal: true
---

# Release the ixora CLI

The release is driven by a git tag. Pushing a `v*` tag runs `.github/workflows/publish.yml`: Node 22, fresh `npm install`, `tsc --noEmit`, `npm test`, `npm run build`, `npm publish --access public --tag <dist-tag>`, then `gh release create` with generated notes. `package.json` is the single version source. Read the workflow file when a step's behaviour matters.

Every release goes out on the npm `latest` dist-tag, a new major included: `latest` is always the newest release. Only a prerelease, a version with a `-` suffix (`1.1.0-rc.1`), goes out on `next`.

## Version

Take the version from the argument (`/release-ixora-cli 0.8.0`) or the request: semver, no `v` prefix. If the user gave none, propose one from the commits since the last tag and wait for their answer.

## Preflight

Run from the repo root. Stop and report on the first failure.

- [ ] `node -p "require('./package.json').name"` prints `@ibm/ixora`.
- [ ] `git status --short` is empty and `git branch --show-current` is `main`.
- [ ] The version is the next patch, new features included, unless the user named another.
- [ ] The version is valid semver, greater than or equal to `package.json`'s (equal only when the bump is already on `main`), and unused: `git tag -l v<version>` and `git ls-remote --tags origin v<version>` both print nothing.
- [ ] `npm run lint`, `npx vitest run --dir tests` and `npm run build` pass.
- [ ] `git log --oneline origin/main..main` lists only commits meant to ship: `git push origin main` sends all of them.

Then show the user the version and the commits since the last tag, and get an explicit go-ahead. The tag push publishes to npm, which cannot be undone.

## Release

```bash
npm version <version> --no-git-tag-version   # package.json + package-lock.json
git add package.json package-lock.json
git commit -m "chore: bump version to <version>"
git tag v<version>
git push origin main
git push origin v<version>                    # runs publish.yml
```

When `package.json` on `main` already holds the version (the v1 cutover merge sets 1.0.0), skip the bump: `npm version` refuses an unchanged version. Tag the merged `main` commit instead:

```bash
git fetch origin
git tag v<version> origin/main
git push origin v<version>                    # runs publish.yml
```

The bump commit goes to `main` directly, as it has for every release since 0.6.0. If the push to `main` is rejected, put the bump through a PR, and tag the merged commit once the user has approved and merged it.

## Verify

```bash
gh run list --workflow=publish.yml --branch v<version> --limit 1 --json databaseId,status
gh run watch <run-id> --exit-status
npm view @ibm/ixora version                  # <version>
gh release view v<version> --json url -q .url
```

Report the npm version and the release URL. `npm view @ibm/ixora dist-tags` must show `latest` at the new version (`next` for a prerelease). The registry can take a minute to show it: add `--prefer-online`.

## Major releases

The CLI pairs with images of its own major only (`src/lib/version-gate.ts`): it warns on a server of another major. Release the platform images of the new major first (ixora-release), then the CLI, which goes straight to `latest`. To rehearse a major before it reaches users, release a prerelease first (`2.0.0-rc.1` on `next`) and try `npx @ibm/ixora@next --cli-version`.

To publish under another dist-tag, dispatch the workflow on an existing tag: `gh workflow run publish.yml --ref v<version> -f dist-tag=<tag>`. A dispatch on a branch fails before it builds anything. npm refuses a version it already has, so a dispatch cannot republish what the tag push published; to change the dist-tag of a published version, use `npm dist-tag add` (npm asks for a one-time password).

## If the workflow fails

The steps run in order: type check, test, build, publish, release.

- Failed before `Publish to NPM`: nothing was published. Fix the cause and release the next patch version. Never re-push or move a tag, and never reuse a version number.
- Published, but no GitHub release: `gh release create v<version> --generate-notes --title v<version>`.

## Gotchas

- CI deletes `package-lock.json` before `npm install`, so the published build resolves the newest versions the `package.json` ranges allow, not the lockfile's. A dependency published after your local install (for example a new patch of the AgentOS SDK) is what ships.
- A tag that differs from `package.json` does not fail the run: the workflow rewrites `package.json` to the tag's version before publishing, and the repo keeps the old number.
- `publish.yml` also accepts `workflow_dispatch`, but only on a `v*` tag ref; on any other ref the run fails at its first step.
- `npm publish` runs `prepack`, which replaces the `plugins/use-ixora/skills/use-ixora/docs` symlink with a copy of `docs/`. The tagged commit's `docs/` is what users' coding agents read after `ixora skills install`, so stale docs ship as stale skill content. `npm pack --dry-run` lists what the package will contain.
- Bare `npm test` locally also picks up stray test copies under `.claude/worktrees/`; use `npx vitest run --dir tests`. If the `tests/chat/` color assertions fail locally but pass in CI, `FORCE_COLOR` or `COLORTERM` is set in your shell: run with `env -u FORCE_COLOR -u COLORTERM`.
