# Contributing to fab-claim-free

Thanks for your interest in contributing! This document explains how to get started.

fab-claim-free is one dependency-free browser script (`fab-claim-free.js`) that is pasted
into the DevTools console on www.fab.com, plus a `bun:test` suite that runs it against a
mocked Fab API. The project is unofficial and not affiliated with Epic Games or Fab.

## Code of Conduct

By participating, you agree to abide by the [Code of Conduct](CODE_OF_CONDUCT.md).

## How to Contribute

### Reporting Bugs

- Use the [bug report template](.github/ISSUE_TEMPLATE/bug_report.yml).
- Include the command you ran (with every option), your browser and version, expected vs.
  actual behavior, the final summary object (`window.__fabClaimSummary`, including
  `stoppedReason`) and the `[FabClaim]` console output.
- **Redact** cookies, CSRF tokens (`fab_csrftoken`, `csrfmiddlewaretoken`) and any personal
  data before posting. Never attach HAR files or request headers.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

### Suggesting Features

- Use the [feature request template](.github/ISSUE_TEMPLATE/feature_request.yml).
- Describe the use case and why the existing options do not cover it.
- Ideas that bypass rate limits, verification challenges or paid content are out of scope.

### Pull Requests

1. Fork the repository and create a branch from `develop`:
   `git checkout -b feat/my-change develop`
2. Make your changes with a minimal diff.
3. Run the checks locally (see [Checks](#checks)).
4. Fill in the [pull request template](.github/PULL_REQUEST_TEMPLATE.md).
5. Link related issues (`Fixes #123`).

Pull requests target `develop`; `main` only receives releases.

Branch naming: `feat/*`, `fix/*`, `docs/*`, `test/*`, `chore/*`, `refactor/*`.

## Development Setup

Requirements:

- [Bun](https://bun.sh) (`engines.bun` in `package.json`: `>=1.1.0`; CI uses the latest
  release). Bun is the only JavaScript runtime and package manager used here (`bun run`,
  `bun test`, `bunx`); there is no Node.js / npm setup.
- A Chromium-based browser or Firefox, only if you want to try a change by hand.

There is nothing to install: the project has no dependencies, and the tests use the
built-in `bun:test` runner.

```sh
git clone https://github.com/Taiizor/fab-claim-free.git
cd fab-claim-free
git checkout develop
bun run check
bun test
```

### Trying a change by hand

Automated tests never touch the real site (see [Tests](#tests)). To try a change in a
browser, log in on www.fab.com, open DevTools > Console, paste the whole file and start
with calls that claim nothing (they still switch the "Show products in My Library"
preference off and back on):

```js
await getFabFreeStats();
await claimFreeFabListings({ dryRun: true, maxItems: 20 });
```

Keep manual runs small (`maxItems`) and keep the default delays. Stop a run at any time
with `window.fabClaimStop?.()`.

## Tests

`bun test` runs the test files in `test/`. Run one file with
`bun test test/fab-claim-free.test.js`, or filter by name with `bun test -t "dry run"`.

Rules:

- Tests run the unmodified `fab-claim-free.js` with stubbed browser globals (`window`,
  `document`, `fetch`) and answer every request from the **mocked Fab API in `test/`**.
  A test must never reach fab.com or any other network host; a request the mock does not
  know should fail the test.
- Fixtures contain made-up data only: no real cookies, CSRF tokens, account data or
  library contents.
- Every change in behavior comes with a test: new options, new endpoints, new
  `stoppedReason` values, and especially anything around the HTTP 429 / 403 stop, the
  `maxConsecutiveFailures` stop, the free and unowned verification, the preference
  restore and the one-operation-at-a-time lock.
- Keep tests fast: pass small `delayMs` / `pageDelayMs` values (or `0`) instead of waiting
  for the real defaults.

## Checks

CI (`.github/workflows/ci.yml`) runs on every push and pull request to `develop` and
`main`, on Ubuntu with the latest Bun. Both checks run locally from the repository root:

```sh
bun run check   # bun build ./fab-claim-free.js --target=browser --outdir=dist (parse / bundle check)
bun test        # bun:test suite against the mocked Fab API
```

`dist/` is only a build check output and is git-ignored; the file users paste is always
`fab-claim-free.js` itself.

## Code Rules

`fab-claim-free.js` is meant to be read before it is pasted into a logged-in browser, so
it stays small, plain and cautious:

- **Single file, no dependencies.** Plain browser JavaScript in one IIFE: no imports, no
  build step, no bundler output, no minification, no code loaded from anywhere else. The
  file must keep working when its full text is pasted into the DevTools console of a
  modern browser.
- **Same-origin only.** The script talks only to Fab's own same-origin `/i/...` endpoints
  with `credentials: "same-origin"`. No telemetry, no third-party hosts. Never log, store
  or send cookies or the CSRF token anywhere except the `X-CsrfToken` header Fab expects.
- **Keep the JSDoc comments.** Every top-level function in the IIFE has a short
  `/** ... */` comment; keep them accurate and add one to new functions. The header
  comment is the in-console usage guide: update it when usage changes.
- **Public surface.** The globals are `getFabFreeStats`, `claimFreeFabListings`,
  `fabClaimStop`, `__fabClaimSummary` and `__fabClaimLock` on `window`. Changing an
  option, a default, a summary field or a `stoppedReason` value is a user-facing change:
  update the README, `docs/how-it-works.md` and the changelog.
- **Conservative request pacing.** Claims run one at a time with `delayMs` (default
  1500 ms) between them and `pageDelayMs` (default 150 ms) between search pages. Do not
  lower the defaults and do not parallelize claims.
- **Never weaken the 429 / 403 stop.** A claim answered with HTTP 429, 403 or a
  `cf_challenge` page, and any other API request (`fetchJson`: login check, search,
  verification, taxonomy, hiding the preference) that fails with 429 or 403, must end
  the run at once with `stoppedReason: "blocked_http_<status>"`. No automatic retries
  around it. Keep the `maxConsecutiveFailures` stop (`too_many_failures`) and its
  default of 5 as well, so systematic claim failures cannot run through the whole scope.
- **Only verified free, unowned listings.** An item is claimed only when the search result
  has a price of 0 and an offer, `/i/listings/prices-infos` confirms the offer currently
  costs 0 (`discountedPrice` 0, or `price` 0 without a discount), and
  `/i/users/me/listings-states` says it is not acquired yet. Keep every part of that check.
- **Keep the cleanup in `finally`.** `withOwnedHidden` may switch off
  "Show products in My Library" (`show_my_library_products`) for the scan; restoring it
  and removing its `pagehide` listener (the best-effort `keepalive` restore for a closed
  or reloaded tab) must stay in its `finally` block so they also run on errors, blocks
  and `fabClaimStop()`. Mark the preference as toggled before the hiding request, so a
  hide with an unknown outcome (network error, 5xx) is still restored; only a 4xx
  refusal, which changed nothing, clears the mark. Likewise, releasing the `window.__fabClaimLock` lock
  must stay in the `finally` blocks of `getFabFreeStats` and `claimFreeFabListings`, or
  every later call in the tab would be refused.
- **Stoppable.** Waits and scan / claim requests take the run's `AbortSignal`, so
  `window.fabClaimStop()` ends the run promptly. The preference `PATCH` requests take no
  signal, so the restore still runs after a stop; keep it that way.
- Keep the `[FabClaim]` prefix on console output, and the existing code style (two
  spaces, double quotes, semicolons; see `.editorconfig`).

## Project Structure

```text
fab-claim-free.js     The script users paste into the DevTools console
test/                 bun:test suite and the mocked Fab API
docs/                 how-it-works.md (endpoints, partitioning, safety stops)
.github/              CI and label workflows, issue/PR templates, label definitions
package.json          "check" and "test" scripts (private, no dependencies)
```

## Commit Messages

Use clear, imperative messages in the Conventional Commits style, e.g.
`fix: stop the run on a cf_challenge response`.
Prefixes: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `ci:`, `chore:`.

## Changelog

Add every user-facing change to [CHANGELOG.md](CHANGELOG.md) under `## [Unreleased]`, in
the matching `Added` / `Changed` / `Fixed` / `Removed` / `Security` section
([Keep a Changelog](https://keepachangelog.com/en/1.1.0/)).

## Releases

Maintainers cut releases from `develop`: bump `version` in `package.json`
([Semantic Versioning](https://semver.org/)), move the `[Unreleased]` entries to a new
version heading with the date, update the compare links at the bottom of the changelog,
merge into `main` and tag `vX.Y.Z`.

## License

Contributions are licensed under the [MIT License](LICENSE).
