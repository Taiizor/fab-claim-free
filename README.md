# fab-claim-free

[![CI](https://github.com/Taiizor/fab-claim-free/actions/workflows/ci.yml/badge.svg?branch=develop)](https://github.com/Taiizor/fab-claim-free/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Runs in: Browser console](https://img.shields.io/badge/runs%20in-browser%20console-blue)](#quick-start)
[![Tested with Bun](https://img.shields.io/badge/tested%20with-Bun-000000?logo=bun&logoColor=white)](https://bun.sh)

A single script you paste into your browser's DevTools console on [Fab](https://www.fab.com) to bulk-claim **permanently free** listings into the library of the account you are logged in with. By default it covers the whole Fab marketplace; you can narrow it down by seller, listing types, content type, or categories.

It targets the listings Fab's search returns for `is_free=1` and only claims a listing after re-checking with Fab that it currently costs `0` and that you don't already own it. **Limited-time 100%-discount promotions on paid listings are not handled**: those go through Fab's cart/checkout flow, which this script does not use.

> [!WARNING]
> **Unofficial project.** fab-claim-free is not affiliated with, endorsed by, or supported by Epic Games or Fab.
>
> - It calls the internal endpoints the www.fab.com website uses for itself. They are undocumented and can change or disappear without notice, which can break the script at any time.
> - Automated use of the site may be against Fab's terms of service. **Use it at your own risk.**
> - The script runs with **your logged-in session**: it claims listings into your library and temporarily changes one account preference. Read the code before pasting it, or anything else, into DevTools.

## Contents

- [Features](#features)
- [Quick start](#quick-start)
- [Usage](#usage)
- [API reference](#api-reference)
- [Options](#options)
- [Summary object](#summary-object)
- [Rate limits & safety tips](#rate-limits--safety-tips)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Further reading](#further-reading)
- [License](#license)

## Features

- **Aggregation-based stats.** A single aggregated search request returns the number of free listings per listing type (and per category), without paging through results.
- **Automatic partitioning.** Unless you pass `listingContentType`, `categories`, or `startCursor`, the scope is split into one query per listing type (smallest first), and any type with more than 5,000 results is split further by category. This keeps queries under the roughly 5,000-result deep-cursor limit the script works around (a single category with more than 5,000 results is not split further).
- **Double verification on every page.** Each candidate is re-checked against `/i/listings/prices-infos` (is it really free?) and `/i/users/me/listings-states` (do you already own it?) before a claim is attempted.
- **Owned products hidden during the scan.** If your "Show products in My Library" preference is on, it is switched off for the duration of the run so search only returns listings you don't own yet, then switched back on, even when the run fails or is stopped. If the tab is closed or reloaded mid-run, a best-effort request to switch it back on is sent as the page goes away.
- **Sequential, paced claiming.** One claim request at a time, with a configurable delay between claims (`delayMs`) and between result pages (`pageDelayMs`).
- **Stops immediately when blocked.** HTTP 429, HTTP 403, or a challenge response (`cf_challenge` in a claim response body) ends the run at once.
- **Stops on repeated failures.** After `maxConsecutiveFailures` (default 5) failed claims in a row, the run ends with `stoppedReason: "too_many_failures"` instead of trying every remaining listing.
- **One operation at a time.** `getFabFreeStats` and `claimFreeFabListings` refuse to start while either of them is already running in the tab, so two operations never toggle the preference against each other.
- **Stop whenever you want** with `window.fabClaimStop()`.
- **Live progress** in `window.__fabClaimSummary`, updated as the run goes.
- **Dry run** to preview counts or a sample of claimable listings without claiming anything.
- **No dependencies, no build step.** One self-contained file. All requests use relative `/i/...` paths, so they only go to the site of the tab you paste it into; there is no telemetry and no third-party request.

## Quick start

1. **Log in** at <https://www.fab.com> and stay on any `www.fab.com` page. The script must run in a Fab tab because it calls Fab's endpoints with relative URLs.
2. **Open the DevTools console** of that tab:
   - Any browser: <kbd>F12</kbd>, then the **Console** tab.
   - Chrome / Edge: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd> (Windows/Linux), <kbd>Cmd</kbd>+<kbd>Option</kbd>+<kbd>J</kbd> (macOS).
   - Firefox: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> (Windows/Linux), <kbd>Cmd</kbd>+<kbd>Option</kbd>+<kbd>K</kbd> (macOS). In Firefox, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd> opens the *Browser* Console, which is not the page console.
3. **Get the script.** Either open the raw file and copy all of it:
   <https://raw.githubusercontent.com/Taiizor/fab-claim-free/develop/fab-claim-free.js>

   or clone the repository and copy the contents of `fab-claim-free.js`:

   ```sh
   git clone https://github.com/Taiizor/fab-claim-free.git
   ```

4. **Paste the whole file into the console and press Enter.** Chrome, Edge, and Firefox may refuse the first paste and ask you to type `allow pasting` before pasting again (Chrome and Edge also want Enter after it). You should see:

   ```text
   [FabClaim] Platform-wide mode ready! Stats: await getFabFreeStats() | Claim batch: await claimFreeFabListings({ maxItems: 50, delayMs: 1500 })
   ```

5. **Run the commands:**

   ```js
   // Count remaining unclaimed free listings across the whole platform
   await getFabFreeStats();

   // Preview a sample batch (claims nothing)
   await claimFreeFabListings({ dryRun: true, maxItems: 50 });

   // Claim across the entire platform in batches (recommended to avoid rate limits)
   await claimFreeFabListings({ maxItems: 50, delayMs: 1500 });
   ```

The functions live in that tab only. Reloading the page or closing the tab removes them; paste the script again when that happens.

## Usage

### Check how many free listings are left

```js
await getFabFreeStats();                                            // entire platform
await getFabFreeStats({ seller: "Quixel Megascans" });              // one seller
await getFabFreeStats({ listingTypes: ["tool-and-plugin", "material"] });
```

Logs the total and a per-listing-type table, and returns `{ total, byType, buckets, ownedHidden }`. See [getFabFreeStats](#getfabfreestatsoptions).

### Dry run

A dry run sends no claim requests. It has two forms, depending on `maxItems`:

```js
// Counts only (maxItems left at its default of Infinity): logs the per-type table,
// stores it in summary.byType, and does not scan any result pages.
await claimFreeFabListings({ dryRun: true });

// Sample: scans and verifies result pages and collects up to 50 claimable listings.
const preview = await claimFreeFabListings({ dryRun: true, maxItems: 50 });
console.table(preview.items);
```

A dry run still reads your account data and, like a normal run, temporarily switches off "Show products in My Library" (unless you pass `hideOwnedViaPreference: false`).

### Claim in batches

```js
await claimFreeFabListings({ maxItems: 50, delayMs: 1500 });
```

`maxItems` counts **successful** claims; failed attempts don't count towards it. Without `maxItems` the run continues until everything in scope has been scanned. Failures are bounded separately: after `maxConsecutiveFailures` (default 5) failed claims in a row, the run stops with `stoppedReason: "too_many_failures"`. Pass `maxConsecutiveFailures: 0` (or `Infinity`) to disable that limit.

### Filter by listing type

```js
// e.g. plugins/systems/VFX before 3D models
await claimFreeFabListings({ listingTypes: ["tool-and-plugin", "game-system", "vfx"], maxItems: 100 });
```

### Filter by seller

```js
await claimFreeFabListings({ seller: "Quixel Megascans", maxItems: 50 });
```

The value is sent as-is as Fab's `seller` search parameter; the example uses the seller's name.

### Exclude sellers

```js
// Exclude a seller by its sellerId (e.g. Quixel Megascans = "o-cbf5bbfdb340d6a839b5520cb31328"):
await claimFreeFabListings({ excludeSellers: ["o-cbf5bbfdb340d6a839b5520cb31328"], maxItems: 50 });
```

`excludeSellers` takes seller IDs (`o-...`), not names. The script does not look IDs up for you; you may find a seller's ID in the JSON responses that Fab's own pages load (DevTools > Network) when you browse that seller's listings.

### Filter by content type or category

```js
await claimFreeFabListings({ listingContentType: "bundle", maxItems: 20 });
await claimFreeFabListings({ categories: ["buildings-architecture--components"], maxItems: 50 });
```

Setting `listingContentType` or a non-empty `categories` array runs your filters as **one** query with no automatic partitioning (see [How it works](docs/how-it-works.md#partitioning)). Keep such scopes small enough to stay under the ~5,000-result limit.

### Find valid listing type codes and category slugs

Run these in the same console. Both endpoints are the ones the script itself reads.

```js
// Listing type codes for the listingTypes option (the "code" field of each entry)
((data) => (Array.isArray(data) ? data : data.results || []).map((type) => type.code))(
  await (await fetch("/i/taxonomy/listing-types")).json()
);
```

```js
// Category slugs for the categories option (nested categories use "--", e.g. "buildings-architecture--components")
((tree) => {
  const slugs = [];
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (node.slug) slugs.push(node.slug);
      walk(node.children);
    }
  };
  Object.values(tree.results || {}).forEach(walk);
  return slugs;
})(await (await fetch("/i/taxonomy/categories/tree")).json());
```

The listing type codes used as examples in this README and in the script are `tool-and-plugin`, `game-system`, `vfx`, and `material`; `bundle` is a listing content type. Use the commands above for the full, current list.

### Stop a run

```js
window.fabClaimStop?.();
```

This aborts the request or wait in progress, restores your preference, and makes the pending call resolve with `stoppedReason: "aborted_by_user"`. `fabClaimStop` only exists while `claimFreeFabListings` is running, hence the `?.`.

The run releases its [lock](#window__fabclaimlock) only after the preference has been restored. Wait until the pending call has settled (or `window.__fabClaimSummary.active` is `false`) before you start another `getFabFreeStats` or `claimFreeFabListings` call; until then it throws `... is already running`.

If your console doesn't accept new input while an awaited call is pending, start the run without `await`:

```js
claimFreeFabListings({ maxItems: 200 }).then((summary) => console.log("Finished", summary));
```

### Inspect progress

```js
window.__fabClaimSummary;                         // live summary of the current (or last) run
console.table(window.__fabClaimSummary.failed);   // claims that failed
copy(window.__fabClaimSummary);                   // DevTools helper: copy it to the clipboard as JSON
```

### Resume later

Run the same command again. Listings you already own are hidden from the scan while the preference is off, and the ownership check filters them out in any case, so earlier claims are skipped automatically. Each run starts scanning from the beginning of its scope, unless you pass `startCursor`.

## API reference

The script defines two global functions, `window.getFabFreeStats` and `window.claimFreeFabListings`, and logs a "ready" line. Options are shallow-merged over the [defaults](#options); unknown keys are ignored.

### `getFabFreeStats(options?)`

Counts free listings in scope, grouped by listing type.

Before any request it checks the CSRF token and takes the [lock](#window__fabclaimlock), so it throws at once if `getFabFreeStats` or `claimFreeFabListings` is already running in the tab.

**Requests**, in order:

1. `GET /i/users/me`: throws `You are not logged in on www.fab.com.` if the response has no `uid`.
2. `PATCH /i/users/me/preferences` with `{"show_my_library_products": false}`: only if `hideOwnedViaPreference` is `true` and your preference is currently on.
3. `GET /i/listings/search?is_free=1&...&aggregate_on=category_per_listing_type&count=0`: one aggregation request with your filters. No result pages are fetched and no `sort_by` is sent.
4. `PATCH /i/users/me/preferences` with `{"show_my_library_products": true}`: only if step 2 was sent. It runs even if step 2 or step 3 failed (writing back the original `true` is harmless).

While the preference is switched off, closing or reloading the tab sends a best-effort restore (see [How it works](docs/how-it-works.md#the-show-products-in-my-library-preference)). The lock is released after step 4.

**Logs** `[FabClaim] Unowned free items for entire Fab platform: <total>` (or `for seller "<name>"`) when owned products were hidden during the request, or `[FabClaim] Free items (owned items included) for ...` when they were not, followed by `console.table(byType)`, plus a line when the preference is hidden and restored.

**Returns** `Promise<{ total, byType, buckets, ownedHidden }>`:

| Field | Type | Meaning |
| --- | --- | --- |
| `total` | `number` | Sum of `docCount` over all listing-type buckets. |
| `byType` | `{ [listingType]: number }` | `docCount` per listing-type bucket. |
| `buckets` | `object` | Fab's raw `aggregations.categoryPerListingType.buckets`: per listing type, a `docCount` and `category.buckets` keyed by category UID. |
| `ownedHidden` | `boolean` | `true` if owned products were hidden from search during the request (the script switched the preference off, or it was already off), so the counts exclude listings you own. `false` if they were visible (`hideOwnedViaPreference: false` with the preference on, or Fab returned no value for the preference), so the counts include them. |

**Uses** `seller`, `excludeSellers`, `listingTypes`, `listingContentType`, `categories`, `hideOwnedViaPreference`. Other options are ignored.

**Throws** if the CSRF token is missing, if another stats or claim operation is running in the tab (`[FabClaim] <name> is already running. ...`), if you are not logged in, on any HTTP error (`Error("HTTP <status> for <url>")` with `status` and `url` properties) except a failed restore of the preference, which only logs a warning, or on a network error. It cannot be stopped with `fabClaimStop`.

> [!NOTE]
> The counts exclude listings you own only when owned products are hidden from search during the request, that is, when the script switched the preference off or it was already off (`ownedHidden: true`). With `hideOwnedViaPreference: false` and the preference on, the counts include listings you already own (`ownedHidden: false`), and the log line says `owned items included`.

### `claimFreeFabListings(options?)`

Scans free listings in scope, verifies each page, and claims verified listings one at a time.

1. Reads the CSRF token (throws if missing), takes the [lock](#window__fabclaimlock) (throws if `getFabFreeStats` or `claimFreeFabListings` is already running in the tab), defines `window.fabClaimStop`, and publishes a fresh summary as `window.__fabClaimSummary`.
2. Checks login (`GET /i/users/me`) and, if needed, hides owned products (`PATCH /i/users/me/preferences`). While they are hidden, a `pagehide` handler is registered that sends a best-effort restore if the tab is closed or reloaded.
3. Fetches the aggregation (same request as `getFabFreeStats`) and stores the total in `totalEstimatedRemaining`.
4. Splits the scope into partitions (which may request `GET /i/taxonomy/listing-types` and `GET /i/taxonomy/categories/tree`), then for each partition fetches result pages (`GET /i/listings/search` with `sort_by` and `cursor`), verifies each page (`GET /i/listings/prices-infos` and `GET /i/users/me/listings-states` in parallel), and claims each verified listing with `POST /i/listings/<uid>/add-to-library`.
5. Removes the `pagehide` handler and restores the preference, marks the summary finished, removes `window.fabClaimStop`, releases the lock, logs `[FabClaim] Summary:`, and resolves with the summary.

Modes:

| `dryRun` | `maxItems` | What happens |
| --- | --- | --- |
| `false` | `Infinity` (default) | Claims every verified listing in scope. |
| `false` | `N` | Stops after `N` successful claims. |
| `true` | `Infinity` | Counts only: logs the per-type table and sets `summary.byType`. No pages are scanned. |
| `true` | `N` | Scans and verifies pages and returns up to `N` claimable listings in `summary.items`. Nothing is claimed. |

**Console output:** a `Scope: ... | Estimated unowned free items: ...` line (`Estimated free items (owned items included)` when owned products are not hidden), the per-type table in a counts-only dry run, a `Skipping listing type "<type>" (<n> items): not in /i/taxonomy/listing-types.` warning for each listing type that partitioning skips, a `Progress:` line every `logEvery` successful claims (and on the claim that reaches `maxItems`), a warning per failed claim that does not stop the run, an error when a claim is blocked or after `maxConsecutiveFailures` failed claims in a row, and the final summary.

**Resolves** with the [summary object](#summary-object) when the scope is exhausted, `maxItems` is reached, you stop the run, Fab blocks it (429/403/challenge), or `maxConsecutiveFailures` claims fail in a row.

**Rejects** if the CSRF token is missing or another stats or claim operation is running in the tab (both before anything starts; `window.__fabClaimSummary` and `window.fabClaimStop` are left as they were), or on any other error, such as a non-429/403 HTTP error on a read request, a network error, or not being logged in. In that case the console shows `[FabClaim] Run failed (<stoppedReason>). Partial summary: window.__fabClaimSummary`, the rejected error carries the partial summary as `err.summary` (the same object as `window.__fabClaimSummary`) with `stoppedReason: "error_<status-or-message>"`, the restore has already been attempted if the script had changed the preference (see `preferenceRestored`), and a sample dry run keeps the listings collected so far in `summary.items`.

**Uses** every option in the [options table](#options).

### `window.fabClaimStop()`

Defined when `claimFreeFabListings` starts and deleted when that run finishes. Logs `[FabClaim] Stop requested by user.` and aborts the run's `AbortController`: the in-flight request or delay is cancelled (a preference `PATCH` in progress is not abortable and finishes first), and the run ends with `stoppedReason: "aborted_by_user"`. Call it as `window.fabClaimStop?.()` so it is harmless when no run is active.

### `window.__fabClaimSummary`

The summary object of the current or most recent `claimFreeFabListings` run. It is the same object the call returns (or attaches to the error as `err.summary` when the call rejects), updated in place while the run progresses, and it stays available after the run until the next run starts or the page is reloaded. A call refused before the run starts (missing CSRF token, or the lock is held) does not replace it. `getFabFreeStats` does not touch it.

### `window.__fabClaimLock`

Only one stats or claim operation can run in a tab at a time. While `getFabFreeStats` or `claimFreeFabListings` runs, `window.__fabClaimLock` holds its name (`"getFabFreeStats"` or `"claimFreeFabListings"`), and a second call of either function throws before sending any request:

```text
[FabClaim] claimFreeFabListings is already running. Call window.fabClaimStop?.() and wait for it to finish first.
[FabClaim] getFabFreeStats is already running. Wait for it to finish first.
```

The lock is released in a `finally` block when the operation ends, after the preference has been restored. It lives on `window`, so pasting the script again does not get around it, while reloading the page clears it. It only covers the current tab; see [Rate limits & safety tips](#rate-limits--safety-tips) for runs in several tabs.

## Options

| Option | Type | Default | Used by | Description |
| --- | --- | --- | --- | --- |
| `seller` | `string \| null` | `null` | both | Seller sent as the `seller` search parameter, e.g. `"Quixel Megascans"`. `null` means the entire platform. Also used as `summary.scope`. |
| `excludeSellers` | `string[]` | `[]` | both | Seller IDs (`o-...`) to exclude, each sent as `excluded_sellers`. |
| `listingTypes` | `string[] \| null` | `null` | both | Listing type codes, each sent as `listing_types`. `null` means all types. |
| `listingContentType` | `string \| null` | `null` | both | Sent as `listing_content_type`, e.g. `"bundle"`. Disables automatic partitioning. |
| `categories` | `string[] \| null` | `null` | both | Category slugs, each sent as `categories`. A non-empty array disables automatic partitioning. |
| `sortBy` | `string` | `"-firstPublishedAt"` | `claimFreeFabListings` | Sent as `sort_by` on result-page requests. Never sent with the aggregation request. |
| `startCursor` | `string \| null` | `null` | `claimFreeFabListings` | Cursor for the first result page. Disables automatic partitioning. A cursor only makes sense for the same query that produced it (see `summary.lastCursor`). |
| `delayMs` | `number` | `1500` | `claimFreeFabListings` | Milliseconds to wait after each claim attempt, successful or not. Skipped after an attempt that stops the run (blocked, or `too_many_failures`), once `maxItems` is reached, and in dry runs. |
| `pageDelayMs` | `number` | `150` | `claimFreeFabListings` | Milliseconds to wait before fetching the next page of the same partition (when greater than `0`). |
| `maxItems` | `number` | `Infinity` | `claimFreeFabListings` | Maximum successful claims, or maximum preview items in a dry run. With `dryRun: true`, leaving it at `Infinity` selects counts-only mode. |
| `maxConsecutiveFailures` | `number` | `5` | `claimFreeFabListings` | Stop the run with `stoppedReason: "too_many_failures"` after this many failed claims in a row. Only failures that don't stop the run by themselves count (429, 403, and challenges stop at once); a successful claim resets the count. `0` or `Infinity` disables the limit. Has no effect in dry runs. |
| `dryRun` | `boolean` | `false` | `claimFreeFabListings` | Preview without sending any claim request. |
| `hideOwnedViaPreference` | `boolean` | `true` | both | If your "Show products in My Library" preference is on, switch it off during the run and back on afterwards. |
| `logEvery` | `number` | `10` | `claimFreeFabListings` | Log a progress line every N successful claims. |

## Summary object

Returned by `claimFreeFabListings` and exposed live as `window.__fabClaimSummary`.

| Field | Type | Description |
| --- | --- | --- |
| `active` | `boolean` | `true` while the run is in progress, `false` once it has ended. |
| `startedAt` | `string` | ISO timestamp of the start. |
| `finishedAt` | `string` | ISO timestamp of the end. Added when the run ends, whatever the outcome. |
| `scope` | `string` | The `seller` option, or `"ALL_PLATFORM"`. |
| `totalEstimatedRemaining` | `number` | Aggregation total at the start of the run. |
| `partitionsTotal` | `number` | Number of partitions planned. `0` in counts-only dry runs and when nothing is in scope. |
| `partitionsCompleted` | `number` | Partitions scanned to the end. The partition a run stopped in is not counted. |
| `currentPartition` | `string \| null` | `null` until the first partition starts. Then the label of the partition being (or last) scanned: a listing type code, `<type>/<category-slug>`, or `bundle`; for a single custom query, the `listingContentType`, the comma-joined `listingTypes`, or `custom`. |
| `pagesScanned` | `number` | Result pages fetched. |
| `verifiedFound` | `number` | Verified listings the run took up, without duplicates: previewed in a dry run, otherwise claimed or attempted. Verified listings left over once `maxItems` is reached are not counted. In a claiming run it equals `claimed` + `failed.length`, except that it is one higher when the run ended during a claim request (see [Edge cases](docs/how-it-works.md#edge-cases-and-limitations)). |
| `claimed` | `number` | Successful claims (HTTP 200 or 204). |
| `lastClaimedTitle` | `string \| null` | Title of the last successfully claimed listing. |
| `failed` | `Array<{ uid, title, listingType, status }>` | Claim attempts that returned any other HTTP status, including the one that blocked the run. |
| `lastCursor` | `string \| null` | Cursor used for the most recently fetched page (`null` for the first page of a partition). Starts as `startCursor`. |
| `ownedHidden` | `boolean \| null` | `true` if owned products are hidden from search for this run (the script switched the preference off, or it was already off), `false` if they are visible (`hideOwnedViaPreference: false` with the preference on, or Fab returned no value for the preference). `null` until the login check and any preference change have succeeded. Not updated if something else switches the preference back on mid-run. |
| `preferenceRestored` | `boolean \| null` | `null` if the script did not change the preference, and while the run is still active. `true` if switching it back on succeeded, `false` if that request failed: turn "Show products in My Library" back on yourself (see [Rate limits & safety tips](#rate-limits--safety-tips)). |
| `stoppedReason` | `string \| null` | `null` when the scope was exhausted, `maxItems` was reached, or a counts-only dry run finished. Otherwise `aborted_by_user`, `blocked_http_<status>` (429/403 on any request, or a claim response containing `cf_challenge`), `too_many_failures` (`maxConsecutiveFailures` failed claims in a row), or `error_<status-or-message>` (any other error; the call rejects, with this summary as `err.summary`). |
| `byType` | `{ [listingType]: number }` | Counts-only dry run (`dryRun: true`, `maxItems: Infinity`) only. |
| `items` | `Array<{ uid, title, seller, listingType, offerId }>` | Sample dry run (`dryRun: true` with a finite `maxItems`) only. Set when the run ends, whatever the outcome, so the listings collected before an error are kept. |

## Rate limits & safety tips

- **Start small.** Run `{ maxItems: 50 }` batches first, check the summary, then go bigger.
- **Keep the delays.** `delayMs: 1500` between claims is the default for a reason; lowering it makes rate limiting more likely.
- **On 429, 403, or a challenge, the run stops immediately.** The script never retries. Wait before resuming, and if Fab shows a verification or challenge, complete it in the normal Fab UI (reload www.fab.com) first. After a reload, paste the script again.
- **One operation at a time.** Within a tab, the [lock](#window__fabclaimlock) makes a second `getFabFreeStats` or `claimFreeFabListings` call throw while one is running. The lock does not reach other tabs, so don't run the script in two tabs at once: they share the same account preference, and only the run that switched it off switches it back on, as soon as that run finishes (or its tab is closed), even if the other one is still scanning. The other run then sees your owned listings again; the ownership check still skips them.
- **Stop with `window.fabClaimStop?.()`, not by closing the tab.** Stopping lets the script restore your preference and report the result in `preferenceRestored`. Closing or reloading the tab mid-run only triggers a best-effort restore request as the page goes away, which the browser may not deliver.
- **If "Show products in My Library" stayed off** (the tab was closed mid-run and the best-effort restore did not get through, or the console showed `Could not restore show_my_library_products`), listings you own stay hidden in Fab's search and browse pages. Turn the option back on in Fab's UI, or run this in a www.fab.com console. It mirrors the script's own request:

  ```js
  // Current value (true = owned products are shown)
  (await (await fetch("/i/users/me")).json()).preferences?.showMyLibraryProducts;
  ```

  ```js
  // Turn "Show products in My Library" back on
  (await fetch("/i/users/me/preferences", {
    method: "PATCH",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-CsrfToken":
        decodeURIComponent(document.cookie.match(/(?:^|;\s*)fab_csrftoken=([^;]+)/)?.[1] ?? "") ||
        document.querySelector('input[name="csrfmiddlewaretoken"]')?.value ||
        "",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: JSON.stringify({ show_my_library_products: true }),
  })).ok;
  ```

- **Treat summaries as personal data.** They list titles and IDs from your library activity; redact them before posting in public issues.

## Troubleshooting

**`CSRF token not found. Make sure you are logged in on www.fab.com.`**
The script reads the `fab_csrftoken` cookie, or a `csrfmiddlewaretoken` form field on the page. Make sure the console belongs to a `www.fab.com` tab (and the console's context selector is the top page), that you are logged in, then reload and paste again.

**`You are not logged in on www.fab.com.`**
`/i/users/me` returned no user. Log in again and retry.

**`[FabClaim] <name> is already running. ...`**
Another `getFabFreeStats` or `claimFreeFabListings` call is still running in this tab (see [`window.__fabClaimLock`](#window__fabclaimlock)). Wait until it settles. For a claim run you can call `window.fabClaimStop?.()` and wait until `window.__fabClaimSummary.active` is `false`; `getFabFreeStats` cannot be stopped. If a call never settles, reloading the page clears the lock; paste the script again afterwards.

**`HTTP <status> for /i/...`**
A request other than a claim failed: the login check, switching the preference off, a search, a verification, or a taxonomy request. (A failed restore of the preference only logs a warning; see "How the hidden preference works" below.) `getFabFreeStats` simply throws. In `claimFreeFabListings`, 429 or 403 stops the run, which resolves with `stoppedReason: "blocked_http_<status>"` (see [Rate limits](#rate-limits--safety-tips)). Any other status makes the call reject with `stoppedReason: "error_<status>"`; the partial summary stays in `window.__fabClaimSummary` and on the error as `err.summary`. If it keeps happening, Fab may have changed the endpoint; please [open an issue](https://github.com/Taiizor/fab-claim-free/issues).

**`getFabFreeStats is not defined` / `claimFreeFabListings is not defined`**
Paste the script first, in the same tab. A reload removes it.

**Entries in `failed`**
A claim returned a status other than 200/204. The run records it and continues, unless the response was a 429, a 403, or a challenge: that one is recorded too, but it stops the run. You can retry later or claim that listing manually from its page.

**`stoppedReason: "too_many_failures"`**
`maxConsecutiveFailures` (default 5) claims in a row failed with a status that does not stop the run by itself, and the console showed `[FabClaim] Stopped after <n> failed claims in a row. Check summary.failed before resuming.` Several failures in a row usually point to a systematic problem rather than to individual listings. Check the `status` values with `console.table(window.__fabClaimSummary.failed)`, reload www.fab.com, paste the script again, and try a small batch. If the claims keep failing, Fab may have changed the endpoint; please [open an issue](https://github.com/Taiizor/fab-claim-free/issues).

**`[FabClaim] Skipping listing type "<type>" (<n> items): not in /i/taxonomy/listing-types.`**
The aggregation returned a listing type that is not in Fab's listing-type taxonomy, so partitioning has no valid `listing_types` code to query it with. Its listings are not scanned in that run, but they are still part of the estimated total.

**Nothing found, or fewer claims than the stats suggested**
- You may already own everything in scope; check `getFabFreeStats()`.
- If the count line says `owned items included` (`ownedHidden: false`), owned products were not hidden, so the total also counts listings you already own.
- Check the spelling of `seller`, listing type codes, and category slugs. They are sent to Fab as given.
- The aggregation total is an estimate. Listings are dropped when verification fails (price not `0`, no listing state, already acquired), and partitioning skips listing types that aren't in Fab's listing-type taxonomy. See [How it works](docs/how-it-works.md).

**How the hidden preference works**
With `hideOwnedViaPreference: true` (the default), each run reads `preferences.showMyLibraryProducts` from `/i/users/me`. Only if it is `true` does the script set `show_my_library_products` to `false`, and it sets it back to `true` in a `finally` block when the run ends, whatever the outcome (also if switching it off failed with a network error, a 5xx, or an unreadable response, since `true` was the original value; if Fab refuses the change with a 4xx such as 403 or 429, nothing was changed and no restore is sent). While it is off, closing, reloading, or navigating away from the tab sends a best-effort `keepalive` request that sets it back to `true`. That request is not guaranteed to arrive, and if the browser keeps the page in its back/forward cache and later restores it, the run continues with owned products visible (the ownership check still skips them). If the preference was already off, it is left untouched. The summary reports `ownedHidden` and `preferenceRestored`. If restoring fails, `preferenceRestored` is `false` and the console shows `[FabClaim] Could not restore show_my_library_products. Turn "Show products in My Library" back on in Fab's search filters, or see the README.`; fix it in Fab's UI or with the snippet in [Rate limits & safety tips](#rate-limits--safety-tips).

## Development

Requires [Bun](https://bun.sh) 1.1 or later. There are no dependencies to install.

```sh
bun test         # run the bun:test suite in test/
bun run check    # bundle fab-claim-free.js for the browser target into dist/ (parse check)
```

CI runs both on every push and pull request to `develop` and `main`. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

```text
fab-claim-free/
├── fab-claim-free.js            # the console script (the only runtime file)
├── test/
│   └── fab-claim-free.test.js   # bun:test suite
├── docs/
│   └── how-it-works.md          # internals: endpoints, lifecycle, partitioning, verification
├── .github/                     # CI and label-sync workflows, issue/PR templates, CODEOWNERS, Dependabot
├── CHANGELOG.md
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── SECURITY.md
├── LICENSE
└── package.json                 # bun scripts: check, test
```

## Further reading

- [docs/how-it-works.md](docs/how-it-works.md): endpoints, run lifecycle, partitioning, and verification in detail
- [CHANGELOG.md](CHANGELOG.md): release history
- [SECURITY.md](SECURITY.md): how to report a vulnerability
- [CONTRIBUTING.md](CONTRIBUTING.md): development workflow and guidelines
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md): community standards
- [LICENSE](LICENSE): MIT

## License

[MIT](LICENSE) © 2026 Taiizor

Fab and Epic Games are trademarks of their respective owners. This project is not affiliated with or endorsed by them.
