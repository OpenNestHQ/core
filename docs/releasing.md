# Releasing

How the `@opennest/*` packages get from a feature branch to npm. Versions are
managed with [Changesets](https://changesets.dev); publishing is done by
[`release.yml`](../.github/workflows/release.yml), never from a local machine
(`pnpm run release` publishes for real).

Published: `@opennest/lang-core`, `@opennest/devices`, `@opennest/vm`,
`@opennest/vm-opentelemetry`, `@opennest/sdk`, `@opennest/mcp`,
`@opennest/plugin-homeassistant`, `@opennest/rules`. The `examples/*` packages are never
published.

## Branch flow

```
feat/xxx ──PR + changeset──▶ develop ──release PR──▶ main
                                                      │  push: release.yml
                                                      ▼
                               PR "chore(release): version packages"
                                                      │  merge: release.yml
                                                      ▼
                                   npm publish + git tags + GitHub Releases
                                                      │
develop ◀──────────────────PR main → develop──────────┘
```

- `develop` is where work lands; `main` is what is published.
- Every push to `main` runs `release.yml`: the `verify` job (checks only), then
  the `release` job. With pending changesets, it opens or updates the version
  pull request. Without any, it publishes the versions that are not on npm yet.

## Changesets and version bumps

In a pull request that changes a published package, run `pnpm changeset` and
commit the generated file in `.changeset/`. Changes limited to `examples/*`,
tests, CI or docs need none. The `Changeset status` CI step is only a reminder
and never fails the job.

Each package has its own version number, changelog and git tag (for example
`@opennest/mcp@0.1.1`). A changeset only releases the packages it lists, plus
the packages that depend on them when needed (see below).

While a package is in `0.x`:

| Bump    | Use for                                |
| ------- | -------------------------------------- |
| `minor` | a breaking change                      |
| `patch` | a fix or a backward-compatible feature |

Do not pick `major`: it moves the package to `1.0.0`.

### Dependencies between packages

Internal runtime dependencies (`dependencies` and `peerDependencies`) are
declared as `workspace:^`, enforced by `release:check:manifests`. They are
published as caret ranges, such as `"@opennest/lang-core": "^0.1.0"`, which in
`0.x` accepts `0.1.x` but not `0.2.0`. As a result:

| Change               | What gets released                                                              |
| -------------------- | ------------------------------------------------------------------------------- |
| `patch` on a package | that package only; its dependents receive it through their range                |
| `minor` on a package | that package, plus a `patch` of every package depending on it, with a new range |

Keep `minor` for breaking changes: a compatible feature released as `minor`
would force a pointless release of every dependent. A dependent that starts
using a new feature has its own changeset, and its published range then requires
the version that provides it.

So a `patch` must never break the API: users of the dependents get it without a
new release of those dependents. Dependencies run `lang-core` → `devices` →
`vm` → `sdk` → `mcp`, plus `vm` and `lang-core` → `rules` → `mcp`, the peer
dependencies `vm` → `vm-opentelemetry`, and `devices` and `lang-core` →
`plugin-homeassistant`.

`pnpm run version-packages` is normally run by CI only. Running it locally
requires a `GITHUB_TOKEN` (`read:user` and `repo:status`), used by
`@changesets/changelog-github`.

## Release procedure

Merge the release and back-merge pull requests with a **merge commit**, not a
squash, so that both branches keep a shared history.

1. [ ] Optional local check: `pnpm run release:check`.
2. [ ] Open a pull request `develop` → `main`, wait for green CI, merge it.
3. [ ] Wait for `release.yml` to open or update "chore(release): version
       packages". Review the versions and changelogs.
4. [ ] Merge it. This publishes.
5. [ ] [Check what was published](#check-what-was-published).
6. [ ] Open a pull request `main` → `develop` to bring back the versions and
       changelogs. If it conflicts, resolve on a branch created from `main`.

### Check what was published

```bash
for p in lang-core devices vm vm-opentelemetry sdk mcp plugin-homeassistant rules; do
  echo "$p $(npm view "@opennest/$p" version)"
done
```

- [ ] Every package listed in the version pull request shows its new version.
- [ ] Their npm pages show provenance.
- [ ] Git tags and GitHub Releases exist.

### When something goes wrong

**A publish failed partway.** Every publish run publishes each package whose
current version is not on npm yet, and skips the others. Published packages may
depend on a missing version (`^X`), so installing them fails until it exists:
fix this first, and until it is resolved, merge nothing else into `main`. How
to run the next publish depends on where the cause is:

- **Outside the repository** (`NPM_TOKEN`, npm settings, GitHub App
  permissions, registry or GitHub outage): fix it, then re-run the failed
  workflow run.
- **In the repository** (workflow file, manifests, code): a re-run uses the old
  commit and the old workflow file, so the fix has to reach `main`. Branch from
  `main` and open the pull request against `main` (`develop` may carry pending
  changesets).
  - **The fix does not touch a missing package's code:** add no changeset.
    Merging publishes the missing versions if `main` holds no pending changeset
    (`.changeset/` has no `.md` file besides `README.md`). Otherwise it opens or
    updates the version pull request, and merging that one publishes the
    missing versions along with the new ones.
  - **The fix touches a missing package's code:** add a `patch` changeset for
    it. Its next patch is published instead and the missing version is never
    released; published dependents pointing to `^X` accept that patch.
  - **The fix touches an already-published package:** it is not republished.
    Add a changeset for it, in the fix pull request if the missing packages
    need the fix, on `develop` otherwise.
  - Finish with the pull request `main` → `develop`.

**A release run was superseded.** The concurrency group of `release.yml` keeps a
single pending run, so a newer push to `main` can replace it. The replaced run
shows as **cancelled** in the Actions tab. If it belonged to a merged version
pull request and the newer push carries new changesets, that version is not
published: re-run the cancelled run.

Check [the published versions](#check-what-was-published) on npm before merging
any further version pull request. None of these recoveries has been exercised
yet.

## First publication

The first release uses a temporary token. The npm CLI docs state that a package
must already exist on npm to configure its trusted publisher with `npm trust`
([prerequisites](https://docs.npmjs.com/cli/v11/commands/npm-trust#prerequisites));
the npmjs.com form is expected to require the same (verify on npmjs.com).

> **Deadline:** npm has announced that granular tokens will lose
> [direct publishing in January 2027](https://docs.npmjs.com/about-access-tokens).
> Past that, this procedure needs to be revisited (verify on npmjs.com).

### Prerequisites

- [ ] Your npm account has 2FA and can create packages in the `@opennest` scope.
- [ ] The OpenNest GitHub App installation on `OpenNestHQ/core` grants
      **Contents: write** and **Pull requests: write**, and the repository
      secrets `OPENNEST_BOT_CLIENT_ID` and `OPENNEST_BOT_PRIVATE_KEY` exist.
      The release fails if the token cannot be created.
- [ ] A granular npm access token, stored as the `NPM_TOKEN` Actions secret:
      packages and scopes limited to `@opennest`, **Read and write (publish and
      stage)**, not "stage only", **Bypass 2FA** enabled, short expiry.
- [ ] `.changeset/initial-release.md` is still pending and the eight versions
      are `0.0.0`.

### Publish

1. [ ] Follow the [release procedure](#release-procedure). At step 3, the
       eight packages must be at `0.1.0` and CI must run on the version pull
       request (this shows the App token works).
2. [ ] After publication, [check](#check-what-was-published) that the eight
       packages exist on npm.
3. [ ] [Switch to Trusted Publishing](#switch-to-trusted-publishing).
4. [ ] [Protect `main`](#protecting-main).

## Switch to Trusted Publishing

Publishing then authenticates with GitHub's OIDC token instead of `NPM_TOKEN`.
This has not been exercised on this repository yet.

Already in place: pnpm 11.7.0 (`pnpm publish` handles OIDC itself, 11.1.3 or
later is needed; the npm CLI version does not matter), Node 24,
`id-token: write` on a GitHub-hosted runner, and a `repository.url` matching the
repository.

> A new trusted publisher **expires unless a publish succeeds within 2 days**.
> Prepare the workflow change first, and configure the publishers only when you
> can release right away.

1. [ ] In a pull request to `develop`, edit the `release` job of
       [`release.yml`](../.github/workflows/release.yml), add one `patch`
       changeset listing **all eight** packages (so every publisher gets
       exercised), and merge it:
   - remove `registry-url` and its comment from the "Set up Node.js" step;
   - remove `NODE_AUTH_TOKEN` and its comment from the "Version pull request or
     publish" step;
   - keep `id-token: write` and `PNPM_CONFIG_PROVENANCE`
     (`NPM_CONFIG_PROVENANCE` has no effect with pnpm 11 and may go).

   Remove **both** `registry-url` and `NODE_AUTH_TOKEN`. If both stay, a failed
   OIDC exchange only logs `Skipped OIDC: ...` and publishes with the token,
   which proves nothing. If only `registry-url` stays, `actions/setup-node`
   exports a placeholder `NODE_AUTH_TOKEN`, which pnpm uses only if OIDC fails:
   the registry error is then misleading.

2. [ ] On npmjs.com, for **each of the eight packages**, open Settings → Trusted
       publishing and add a GitHub Actions publisher:

   | Field                | Value                                        |
   | -------------------- | -------------------------------------------- |
   | Organization or user | `OpenNestHQ`                                 |
   | Repository           | `core`                                       |
   | Workflow filename    | `release.yml`                                |
   | Environment name     | leave empty                                  |
   | Allowed actions      | enable `npm publish` (default is stage only) |

   npm does not validate these values when saving, and a publisher cannot be
   edited: delete it and create it again.

3. [ ] Right away, follow the [release procedure](#release-procedure). The
       `patch` changeset releases all eight, so every publisher gets exercised.
       A package left out would keep a publisher that expires unused.
4. [ ] Check that all eight were published, with provenance.
5. [ ] Delete the `NPM_TOKEN` secret and revoke the token on npm.
6. [ ] Recommended, per package: Settings → Publishing access → "Require
       two-factor authentication and disallow tokens".

If the publish fails because of a publisher, fix it on npmjs.com (delete and
create it again) and re-run the workflow run. Falling back to the token means
restoring the two lines on `main` as a
[repository fix](#when-something-goes-wrong), and only works while npm accepts
direct publishing with it.

Reference: [npm trusted publishing](https://docs.npmjs.com/trusted-publishers).

## Protecting `main`

Apply once the first release is validated. In GitHub, Settings → Rules →
Rulesets, create a branch ruleset targeting `main`:

- [ ] Require a pull request before merging, with **0** required approvals.
- [ ] Require status checks to pass: `ci` (the job of
      [`ci.yml`](../.github/workflows/ci.yml)).
- [ ] Add the OpenNest GitHub App to the bypass list. **Verify whether this is
      needed:** `release.yml` pushes the version branch and tags, not `main`,
      and a bypass widens what the App can do.

## Accepted residual risk

The `release` job runs dependency code while `id-token: write` is available:
dependency install scripts (those allowed in
[`pnpm-workspace.yaml`](../pnpm-workspace.yaml)), the build of the eight
published packages (`examples/*` are not built there) and Changesets itself.
Until the switch to Trusted Publishing, that build and Changesets also run in the
step that holds `NODE_AUTH_TOKEN`. The checks run in the `verify` job, which has
no publishing permission and no secret.
