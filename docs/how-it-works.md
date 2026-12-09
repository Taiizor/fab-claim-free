# How it works

This page describes the internals of [`fab-claim-free.js`](../fab-claim-free.js) for contributors. Everything here is derived from the script itself. Fab's `/i/...` endpoints are internal and undocumented, so the response fields listed below are only the ones the script reads, not a complete schema.

For usage, see the [README](../README.md).

## Contents

- [Structure](#structure)
- [Request conventions](#request-conventions)
- [Endpoints](#endpoints)
- [Search parameters](#search-parameters)
- [Response fields the script relies on](#response-fields-the-script-relies-on)
- [Run lifecycle](#run-lifecycle)
- [Partitioning](#partitioning)
- [Verification](#verification)
- [Claiming and pacing](#claiming-and-pacing)
- [Stop conditions and error handling](#stop-conditions-and-error-handling)
- [The "Show products in My Library" preference](#the-show-products-in-my-library-preference)
- [Edge cases and limitations](#edge-cases-and-limitations)
- [Notes for contributors](#notes-for-contributors)

## Structure

The file is one IIFE with no imports. Pasting it into the console defines everything inside a closure and exposes only two functions on `window`:

| Function | Role |
| --- | --- |
| `getCsrfToken()` | Reads the `fab_csrftoken` cookie (URI-decoded), falling back to `input[name="csrfmiddlewaretoken"]`. Returns `""` if neither exists. |
| `sleep(ms, signal)` | Promise-based delay that rejects with an `AbortError` `DOMException` when the signal aborts. Resolves immediately for `ms <= 0`. |
| `fetchJson(url, options)` | `fetch` with `credentials: "same-origin"` that throws on non-2xx and returns `res.json()` (so a 2xx response without a JSON body also throws). |
| `setShowMyLibraryPreference(value, csrfToken)` | `PATCH /i/users/me/preferences`. |
| `buildSearchParams(config, extra)` | Builds the `/i/listings/search` query string. |
| `withOwnedHidden(enabled, csrfToken, signal, fn)` | Login check, optional preference toggle around `fn`, restore in `finally`. |
| `fetchCategoryAggregations(config, signal)` | Aggregation request; returns `{ total, byType, buckets }`. |
| `fetchCategorySlugMap(signal)` | Category UID to slug map from the taxonomy tree. |
| `fetchValidListingTypes(signal)` | Set of valid listing type codes. |
| `buildPartitions(stats, config, signal)` | Splits the scope into partitions. |
| `filterUnownedFreeItems(items, signal)` | Per-page verification. |
| `claimSingleListing(item, csrfToken, signal)` | One add-to-library request. |
| `getFabFreeStats(options)` | Public: `window.getFabFreeStats`. |
| `claimFreeFabListings(options)` | Public: `window.claimFreeFabListings`. Also manages `window.fabClaimStop` and `window.__fabClaimSummary`. |

Both public functions merge options as `{ ...DEFAULT_OPTIONS, ...userOptions }` (shallow; unknown keys are ignored).

## Request conventions

- **Same origin only.** Every URL is a relative `/i/...` path and every request uses `credentials: "same-origin"`. The script must run in a `www.fab.com` tab and never contacts another host.
- **Errors.** `fetchJson` throws `Error("HTTP <status> for <url>")` with `err.status` and `err.url` for any non-2xx response. The claim request uses plain `fetch` instead, so a failed claim is a return value, not an exception.
- **Mutating requests** (the preference `PATCH` and the claim `POST`) send `X-CsrfToken: <token>` and `X-Requested-With: XMLHttpRequest`.
- **CSRF token.** Read once at the start of each public function (which throws `CSRF token not found. Make sure you are logged in on www.fab.com.` if it is empty), then read again before every claim and before restoring the preference, falling back to the initial value.
- **Cancellation.** In `claimFreeFabListings`, the `AbortController` signal is passed to every read request, to the claim `POST`, and to every delay. It is **not** passed to the preference `PATCH` requests, so neither of them can be aborted; in particular, the restore always runs to completion. `getFabFreeStats` passes no signal at all.

## Endpoints

| Method | Path | Query / body | Purpose | Called from |
| --- | --- | --- | --- | --- |
| `GET` | `/i/users/me` | none | Login check (`uid`) and current `preferences.showMyLibraryProducts` | `withOwnedHidden` (both public functions) |
| `PATCH` | `/i/users/me/preferences` | JSON `{"show_my_library_products": false}`, later `true`; `Content-Type: application/json` | Hide owned products during the run, then restore | `setShowMyLibraryPreference` via `withOwnedHidden` (both) |
| `GET` | `/i/listings/search` | `is_free=1` + filters + `aggregate_on=category_per_listing_type&count=0` (no `sort_by`, no `cursor`) | Counts per listing type and per category | `fetchCategoryAggregations` (both) |
| `GET` | `/i/taxonomy/listing-types` | none | Valid `listing_types` codes | `fetchValidListingTypes` via `buildPartitions` |
| `GET` | `/i/taxonomy/categories/tree` | none | Category UID to slug map | `fetchCategorySlugMap` via `buildPartitions`, only when a valid type has more than 5,000 results |
| `GET` | `/i/listings/search` | `is_free=1` + filters + `sort_by` + `cursor` (when not `null`) | One page of results | `claimFreeFabListings` page loop |
| `GET` | `/i/listings/prices-infos` | `offer_ids`, repeated once per candidate | Current price of each candidate offer | `filterUnownedFreeItems` |
| `GET` | `/i/users/me/listings-states` | `listing_ids`, repeated once per candidate | Ownership state of each candidate | `filterUnownedFreeItems` |
| `POST` | `/i/listings/<uid>/add-to-library` | `multipart/form-data` with `offer_id` | Claim one listing | `claimSingleListing` |

Request budget of one `claimFreeFabListings` run:

- 1 `GET /i/users/me`, 0 or 2 preference `PATCH`es (only 1 if hiding fails, which ends the run), 1 aggregation search.
- Up to 2 taxonomy requests while partitioning (none in a counts-only dry run, when partitioning is bypassed, or when the aggregation is empty).
- Per result page: 1 search, plus 2 parallel verification requests if the page has at least one candidate.
- Per verified listing not already seen in this run: 1 claim `POST` (none in a dry run, and none once `maxItems` successful claims are reached).

## Search parameters

`buildSearchParams(config, extra)` maps options to `/i/listings/search` parameters:

| Source | Parameter | Rule |
| --- | --- | --- |
| always | `is_free=1` | Always present. |
| `seller` | `seller` | Set when truthy. |
| `sortBy` | `sort_by` | Set when truthy and `extra.count !== 0`, so it is left out of the aggregation request. |
| `excludeSellers[]` | `excluded_sellers` | Appended once per entry. |
| `listingTypes[]` | `listing_types` | Appended once per entry. |
| `listingContentType` | `listing_content_type` | Set when truthy. |
| `categories[]` | `categories` | Appended once per entry. |
| `extra` | `aggregate_on`, `count`, `cursor` | Each key is set when its value is not `null`/`undefined`/`""`. `count: 0` is kept; `cursor: null` is dropped. |

## Response fields the script relies on

| Endpoint | Fields read |
| --- | --- |
| `/i/users/me` | `uid`, `preferences.showMyLibraryProducts` |
| `/i/listings/search` (aggregation) | `aggregations.categoryPerListingType.buckets`: an object keyed by listing type, each with `docCount` and `category.buckets` (an object keyed by category UID, each with `docCount`) |
| `/i/listings/search` (page) | `results[]` with `uid`, `title`, `listingType`, `user.sellerName`, `startingPrice.price`, `startingPrice.offerId`; `cursors.next` |
| `/i/taxonomy/listing-types` | An array, or an object with a `results` array, of entries with `code` |
| `/i/taxonomy/categories/tree` | `results`: an object whose values are arrays of nodes `{ uid, slug, children }`, walked recursively |
| `/i/listings/prices-infos` | `offers[]` with `offerId`, `price`, `discountedPrice` |
| `/i/users/me/listings-states` | An array of `{ uid, acquired }` |
| `/i/listings/<uid>/add-to-library` | Status code; on failure, the body text (checked for `cf_challenge`) |

Missing fields degrade gracefully: absent buckets, results, offers, or states are treated as empty, and a missing `docCount` counts as `0`.

## Run lifecycle

### `claimFreeFabListings(options)`

```mermaid
flowchart TD
  A["Read CSRF token"] --> B["GET /i/users/me"]
  B --> C{"hideOwnedViaPreference and showMyLibraryProducts is true?"}
  C -- yes --> D["PATCH preferences: hide owned"]
  C -- no --> E
  D --> E["Aggregation search"]
  E --> F{"dryRun and maxItems is Infinity?"}
  F -- yes --> Z
  F -- no --> G["Build partitions"]
  G -- no partitions --> Z
  G --> H["Fetch next result page"]
  H --> I["Verify page: prices-infos and listings-states"]
  I --> J["Claim each verified listing (skipped in dry run)"]
  J --> K{"Stop condition, or no pages and partitions left?"}
  K -- no --> H
  K -- yes --> Z["finally: restore preference if changed"]
```

1. **Options and CSRF.** Merge options; read the CSRF token and throw if it is empty. Nothing else has happened yet, and `window.__fabClaimSummary` still holds the previous run.
2. **Stop handle.** Create an `AbortController` and define `window.fabClaimStop`, which logs `[FabClaim] Stop requested by user.` and calls `abort()`.
3. **Summary.** Create the summary object (`active: true`, `startedAt`, `scope`, counters at `0`, `failed: []`, `lastCursor: startCursor`, `stoppedReason: null`) and assign it to `window.__fabClaimSummary`. The same object is mutated throughout and returned at the end.
4. **Login check.** `withOwnedHidden` calls `GET /i/users/me` and throws `You are not logged in on www.fab.com.` if there is no `uid`.
5. **Optional preference change.** If `hideOwnedViaPreference` is `true` and `preferences.showMyLibraryProducts === true`, it logs `Temporarily hiding owned products during scan...`, sends `PATCH /i/users/me/preferences` with `false`, and remembers that it did.
6. **Aggregation.** `fetchCategoryAggregations` sends the aggregation search, records each listing type's `docCount` in `byType` and their sum in `total`, and the run stores `total` as `summary.totalEstimatedRemaining` and logs `Scope: ... | Estimated unowned free items: ...`.
7. **Counts-only dry run.** If `dryRun` is `true` and `maxItems` is not finite, log `console.table(byType)`, set `summary.byType`, and skip to step 11.
8. **Partitions.** `buildPartitions` returns an ordered list (see [Partitioning](#partitioning)); its length goes into `summary.partitionsTotal`. A `seenUids` set is created for the whole run.
9. **Page loop**, for each partition in order (`summary.currentPartition` = its label). The cursor starts at `startCursor` for the first partition and `null` for the others. For each page:
   1. If the signal is aborted, set `stoppedReason = "aborted_by_user"` and stop. If the `maxItems` target is already met (preview items in a dry run, successful claims otherwise), stop.
   2. Build the partition config: the run's options with `listingTypes` and `categories` replaced by the partition's, and `listingContentType` set to the partition's value or, if that is `null`, the run's.
   3. Fetch the page, increment `pagesScanned`, set `lastCursor` to the cursor just used.
   4. [Verify](#verification) the page's results.
   5. For each verified listing: skip it if its `uid` is in `seenUids`, otherwise add it and increment `verifiedFound`. In a dry run, push `{ uid, title, seller, listingType, offerId }` to the preview list and stop the page once it holds `maxItems` entries. Otherwise stop the page if `claimed >= maxItems`, then [claim](#claiming-and-pacing) the listing, record the result, and wait `delayMs` unless `maxItems` has just been reached. A blocked claim sets `stoppedReason` and ends the page.
   6. After the page: stop if `stoppedReason` is set or the `maxItems` target is met. Otherwise move to `cursors.next`; if there is none the partition is done, else wait `pageDelayMs` (when greater than `0`) and fetch the next page.
   7. When a partition ends without a stop condition, increment `partitionsCompleted` and continue with the next one.
10. **Errors.** Any exception thrown in steps 4 to 9 is classified as described in [Stop conditions](#stop-conditions-and-error-handling).
11. **Restore.** `withOwnedHidden`'s `finally` block runs first: if step 5 changed the preference, it sends `PATCH` with `true` and logs `Restored "Show products in My Library" preference.`, or warns `Could not restore show_my_library_products:` if that fails. This happens before the outer error handling sees the exception.
12. **Finish.** The outer `finally` sets `active = false` and `finishedAt`, and deletes `window.fabClaimStop`. If the error was rethrown, the call rejects here. Otherwise, for a sample dry run (`dryRun` with a finite `maxItems`), `summary.items` is set to the preview list; then `[FabClaim] Summary:` is logged and the summary is returned.

### `getFabFreeStats(options)`

It performs steps 1, 4, 5, and 6 (CSRF check, login check, optional preference change, aggregation request) and the restore from step 11, without an `AbortController`, a summary object, the `Scope:` log line, or error classification: errors propagate unchanged, after the restore. It then logs `Unowned free items for <scope>: <total>` (scope is `seller "<name>"` or `entire Fab platform`), prints `console.table(byType)`, and returns `{ total, byType, buckets }`.

## Partitioning

The script assumes that a single search query can only be paged to a depth of about 5,000 results. `buildPartitions` therefore turns the scope into a list of smaller queries, each described by `{ listingTypes, listingContentType, categories, label }`.

### When partitioning is bypassed

If **any** of `startCursor`, `listingContentType`, or a non-empty `categories` array is set, the function returns a single partition built from the user's own filters, without any taxonomy request:

```js
{
  listingTypes: config.listingTypes,
  listingContentType: config.listingContentType,
  categories: config.categories,
  label: config.listingContentType || config.listingTypes?.join(",") || "custom",
}
```

A `listingTypes` filter alone does **not** bypass partitioning. It is sent with the aggregation request, which is expected to return buckets only for the requested types; each resulting partition then replaces it with its own single type.

### Algorithm

1. **Order.** Take the aggregation buckets with `docCount > 0` and sort them by `docCount` ascending (smallest listing type first).
2. **Empty scope.** If none are left, return `[]` without further requests. The run scans nothing and ends with `partitionsTotal: 0`.
3. **Valid types.** Fetch `/i/taxonomy/listing-types` and collect the `code` values.
4. **Slug map, only if needed.** If at least one bucket whose key is a valid type has `docCount > 5000`, fetch `/i/taxonomy/categories/tree` and walk every node (recursively through `children`) into a `Map<categoryUid, slug>`. Otherwise the map stays empty.
5. **Build partitions**, bucket by bucket in the order from step 1:
   - **`bundle`**: one partition `{ listingTypes: null, listingContentType: "bundle", categories: null, label: "bundle" }`. This check runs before the validity check, and a bundle partition is never split.
   - **Unknown type** (not in the valid codes): skipped. Its listings are still part of the aggregation `total`.
   - **Type with more than 5,000 results** that has category buckets with `docCount > 0` whose UID is in the slug map: one partition per such category, `{ listingTypes: [type], categories: [slug], label: "<type>/<slug>" }`. They are ordered by slug depth descending (number of `--`-separated segments, so deeper, more specific categories come first), then by `docCount` ascending.
   - **Any other valid type**: one partition `{ listingTypes: [type], label: "<type>" }`.

### Why this order

- The code comment only says partitions are "ordered smallest-first so no deep cursor cap is hit". In practice, smaller listing types are scanned before larger ones, so a batch run (`maxItems`) works through the small types first.
- Within a split type, subcategories come before their parents. When owned products are hidden from search, listings claimed from a subcategory no longer appear when the broader parent category is scanned later, which keeps the parent query small.
- Where partitions still overlap (a listing in several categories, or any overlap in a dry run, where nothing becomes owned), the run-wide `seenUids` set makes sure each listing is counted, previewed, or claimed only once.

### Worked example

Illustrative numbers only. Suppose the aggregation returns these buckets, and every key except `bundle` is a valid listing type code:

| Bucket | `docCount` | Category buckets (shown by slug; the aggregation keys them by UID) |
| --- | --- | --- |
| `material` | 6200 | `a`: 4000, `a--b`: 1500, `a--b--c`: 200, `d`: 1000 |
| `vfx` | 900 | |
| `tool-and-plugin` | 300 | |
| `bundle` | 40 | |

Because `material` exceeds 5,000, the slug map is fetched. The resulting partitions, in order:

1. `bundle`
2. `tool-and-plugin`
3. `vfx`
4. `material/a--b--c` (depth 3)
5. `material/a--b` (depth 2)
6. `material/d` (depth 1, 1000)
7. `material/a` (depth 1, 4000)

## Verification

`filterUnownedFreeItems` runs on every result page, in two stages.

**Stage 1, from the search result itself.** Keep items where:

```js
item.startingPrice?.price === 0 && item.startingPrice?.offerId
```

If no item qualifies, the page yields nothing and no verification request is sent.

**Stage 2, two requests in parallel** for the remaining candidates: `GET /i/listings/prices-infos?offer_ids=...` and `GET /i/users/me/listings-states?listing_ids=...`. Offers are indexed by `offerId` and states by `uid`. A candidate is kept only if:

```js
const isConfirmedFree =
  offer &&
  (offer.discountedPrice === 0 ||
    (offer.discountedPrice == null && offer.price === 0));

return Boolean(state && !state.acquired && isConfirmedFree);
```

| Offer from `prices-infos` | State from `listings-states` | Kept? |
| --- | --- | --- |
| `discountedPrice: 0` | exists, `acquired` falsy (e.g. `false` or missing) | yes |
| `discountedPrice` `null`/missing, `price: 0` | exists, `acquired` falsy | yes |
| `discountedPrice` `null`/missing, `price` not `0` | any | no |
| `discountedPrice` not `0` and not `null` | any | no |
| missing | any | no |
| free (either row above) | `acquired` truthy (e.g. `true`) | no |
| free (either row above) | missing | no |

Rejected listings are dropped silently: they are not counted in `verifiedFound` and not added to `failed`.

## Claiming and pacing

- **Request.** `POST /i/listings/<uid>/add-to-library` with a `FormData` body containing `offer_id`, the CSRF headers, and the run's abort signal. Claims are strictly sequential.
- **Success** is HTTP `200` or `204`: `claimed` is incremented and `lastClaimedTitle` updated.
- **Failure** is any other status. The body text is read, and the result is marked as blocked if the status is `429` or `403` or the body contains `cf_challenge`. Every failure is pushed to `summary.failed` as `{ uid, title, listingType, status }`. A blocked failure sets `stoppedReason = "blocked_http_<status>"`, logs `Stopped immediately due to HTTP <status> (rate limit or challenge)...`, and ends the run; any other failure logs a warning and the run continues.
- **Delays.** `delayMs` after each claim attempt (success or non-blocking failure) unless `claimed` has reached `maxItems`; `pageDelayMs` before the next page of the same partition. There is no delay between partitions, and dry runs never wait `delayMs`. Every delay is abortable.
- **Progress log** when `claimed % logEvery === 0` or `claimed === maxItems`: `Progress: <n> claimed (<partition label>, page <pagesScanned>) - <title>`.

## Stop conditions and error handling

| Trigger | Detected in | `stoppedReason` | Call outcome |
| --- | --- | --- | --- |
| Counts-only dry run (`dryRun: true`, `maxItems` not finite) | right after the aggregation | `null` | resolves (with `byType`) |
| Last page of the last partition fetched, or no partitions at all | page loop | `null` | resolves |
| `maxItems` reached (claims, or preview items in a dry run) | page loop | `null` | resolves |
| `window.fabClaimStop()` | signal check at the top of the page loop, or an `AbortError` from a request or delay | `aborted_by_user` | resolves |
| Claim response 429, 403, or body containing `cf_challenge` | `claimSingleListing` | `blocked_http_<status>` | resolves |
| Any `fetchJson` request (a read, or the `PATCH` that hides owned products) returns 429 or 403 | `catch` | `blocked_http_<status>` | resolves; logs `Stopped immediately due to HTTP <status> while fetching (<url>).` |
| Any other error: other HTTP status on a `fetchJson` request, network error, not logged in | `catch` | `error_<status>`, or `error_<message>` when the error has no status | **rejects** (rethrown) |
| CSRF token missing | before the run starts | not set (no new summary) | rejects |
| Claim response with any other status | `claimSingleListing` | unchanged | run continues; entry added to `failed` |

In every case where the run actually started, the preference is restored (if it was changed) and `active`, `finishedAt`, and the removal of `window.fabClaimStop` are handled in `finally` blocks. On an `AbortError`, an existing `stoppedReason` is kept.

## The "Show products in My Library" preference

`withOwnedHidden(enabled, csrfToken, signal, fn)` wraps both public functions:

- It records `me.preferences?.showMyLibraryProducts` and only changes the preference when `enabled` is `true` **and** that value is exactly `true`. A preference that is already off, or missing, is left alone.
- The restore runs in `finally`, so it happens on success, on stop, on block, and on unexpected errors. It re-reads the CSRF token first, does not use the abort signal, and only logs a warning if it fails.
- Nothing can run if the page itself goes away. Closing or reloading the tab mid-run leaves the preference off; the README shows how to turn it back on.
- The preference is account-wide, so concurrent runs in different tabs interfere: a run that starts while another has already switched the preference off sees it as off and leaves it alone, and the run that switched it off restores it when it finishes, even if the other run is still scanning and still expects owned products to be hidden. The other run keeps working, because the ownership check in verification still rejects owned listings, but its pages then contain more already-owned listings.

## Edge cases and limitations

- `startCursor` is used only for the first partition, and because it also bypasses partitioning, that is the only partition. A cursor belongs to the query that produced it; `summary.lastCursor` is the cursor of the last page fetched (`null` for a partition's first page), so resuming with it re-fetches that page.
- Category partitions are not split further, even if one category alone exceeds 5,000 results. A type over 5,000 with no usable category buckets falls back to a single partition.
- When a type is split by category, categories missing from the taxonomy slug map are dropped, so listings reachable only through them are not scanned in that run. The same goes for listings of that type that fall into no category bucket at all.
- The `bundle` partition sets `listingTypes` to `null`, so a user `listingTypes` filter is not applied to it.
- Unknown listing types are skipped by partitioning but included in `totalEstimatedRemaining`, one reason the estimate can exceed what a run finds.
- When `maxItems` is reached in the middle of a page, the next verified listing on that page is still counted in `verifiedFound` before the loop stops, so `verifiedFound` can be one higher than `claimed + failed.length`.
- Aborting during a claim request cancels it on the client side only. Fab may still have processed it; it is not counted in `claimed`.
- `claimSingleListing` returns a `snippet` (the first 200 characters of a failed response body), but the run does not record it in the summary.
- Starting a second run in the same tab replaces `window.fabClaimStop` and `window.__fabClaimSummary`, and the first run's `finally` deletes `window.fabClaimStop` even if it now belongs to the second run.
- `getFabFreeStats` cannot be aborted.

## Notes for contributors

- Keep the script a single, dependency-free IIFE that can be pasted into a console as-is. Don't add requests to any host other than the page's own origin.
- Validate changes with `bun test` and `bun run check` (see [CONTRIBUTING.md](../CONTRIBUTING.md)). Tests must not contact fab.com or any live Fab API.
- If you change an endpoint, a parameter, an option, a summary field, or a log message, update this page and the [README](../README.md) in the same pull request, and add an entry to the [CHANGELOG](../CHANGELOG.md).
