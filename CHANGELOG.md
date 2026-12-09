# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-09

Initial release.

### Added

- `fab-claim-free.js`: a single, dependency-free browser script that is pasted into the
  DevTools console on www.fab.com and adds permanently free listings (`is_free=1`, price 0)
  to your library, across the whole marketplace or a filtered scope. Limited-time 100%
  discounts on paid listings are not targeted.
- `getFabFreeStats(options)`: one aggregation request that prints (`console.table`) and
  returns the number of free listings per listing type (`total`, `byType`, `buckets`)
  for the given scope, plus `ownedHidden`, which tells whether owned listings were
  excluded from the counts.
- `claimFreeFabListings(options)`: scans search pages and claims verified items one at a
  time through Fab's add-to-library endpoint, logging progress every `logEvery` claims.
- Options: `seller`, `excludeSellers` (seller ids), `listingTypes`,
  `listingContentType`, `categories`, `sortBy` (default `-firstPublishedAt`),
  `startCursor`, `delayMs` (default 1500), `pageDelayMs` (default 150), `maxItems`
  (default unlimited), `maxConsecutiveFailures` (default 5; `0` or `Infinity`
  disables it), `dryRun`, `hideOwnedViaPreference` (default `true`) and `logEvery`
  (default 10).
- Verification before every claim: the search result must have a price of 0 and an
  offer, `/i/listings/prices-infos` must confirm the offer currently costs 0
  (`discountedPrice` 0, or `price` 0 without a discount), and
  `/i/users/me/listings-states` must report the listing as not acquired. Items are
  de-duplicated across the run.
- Automatic partitioning of large scopes: one partition per listing type, smallest
  first; types with more than 5,000 results are split further by category (most specific
  categories first) to stay below the search cursor depth limit, and bundles are scanned
  through `listing_content_type=bundle`. Explicit `categories`, `listingContentType` or
  `startCursor` scan the given scope as one partition. Listing types missing from
  `/i/taxonomy/listing-types` are skipped with a console warning.
- Owned items are filtered out on Fab's side by switching off the
  "Show products in My Library" preference (`show_my_library_products`) during the scan;
  the original value is restored in a `finally` block, also after errors and stops, and a
  best-effort `keepalive` restore is sent on `pagehide` if the tab is closed or reloaded
  mid-run. The count log lines say whether owned items were included, and the summary
  reports `ownedHidden` and `preferenceRestored`.
- One operation at a time per tab: `getFabFreeStats` and `claimFreeFabListings` refuse
  to start while either is running (`window.__fabClaimLock`), so they never toggle the
  preference against each other.
- Dry run: `dryRun: true` with a finite `maxItems` returns the items that would be
  claimed (`uid`, `title`, `seller`, `listingType`, `offerId`) without claiming;
  without `maxItems` it prints the per-type counts only.
- Safety stop: an HTTP 429 or 403 response (or a `cf_challenge` page on a claim) ends the
  run at once with `stoppedReason: "blocked_http_<status>"`.
- Failure stop: `maxConsecutiveFailures` other failed claims in a row end the run with
  `stoppedReason: "too_many_failures"`, so systematic failures do not send a claim for
  every free listing in scope.
- `window.fabClaimStop()` aborts a running `claimFreeFabListings` call, including pending
  requests and waits (`stoppedReason: "aborted_by_user"`).
- Live run summary in `window.__fabClaimSummary` (scope, estimated remaining, partitions,
  pages scanned, verified, claimed, failures with HTTP status, last cursor, owned-items
  and preference-restore state, stop reason, start and finish times), also returned when
  the run ends. If the run fails with an unexpected error, the call rejects with the
  partial summary attached as `err.summary`, and a sample dry run keeps its preview items.
  `lastCursor` together with `startCursor` resumes a scan.
- The CSRF token is read from the `fab_csrftoken` cookie (or the page's
  `csrfmiddlewaretoken` field) and refreshed before each claim; requests stay
  same-origin.
- `bun:test` suite in `test/` that runs the script against a mocked Fab API, without
  network access.
- `bun run check`: browser-target bundle check of the script.
- GitHub Actions CI running `bun run check` and `bun test` on pushes and pull requests to
  `develop` and `main`.
- Documentation: `README.md` and `docs/how-it-works.md`.
- Community files: contributing guide, security policy, code of conduct, issue and pull
  request templates, CODEOWNERS, Dependabot for GitHub Actions, and label definitions
  with a label sync workflow.

[Unreleased]: https://github.com/Taiizor/fab-claim-free/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/Taiizor/fab-claim-free/releases/tag/v1.0.0
