/**
 * Fab.com Platform-Wide Bulk Free Listing Claimer (Browser DevTools Console Script)
 *
 * Works across the entire Fab marketplace (default) or for specific sellers/types/categories.
 * Note: This targets permanently free listings (`is_free=1`, confirmed to cost 0 via prices-infos).
 * Limited-time 100%-discounted paid listings use Fab's cart/checkout flow separately.
 *
 * While a scan runs, the "Show products in My Library" preference is switched off (if it was on)
 * so search skips owned items; it is restored afterwards, and a best-effort restore is also sent
 * if the tab is closed or reloaded mid-run. Only one stats/claim operation can run at a time per tab.
 *
 * Usage:
 *   1. Log in to https://www.fab.com (any page on www.fab.com).
 *   2. Open Browser DevTools -> Console, paste this entire file, and press Enter.
 *   3. Check remaining unclaimed free counts across the whole platform (one aggregated search):
 *        await getFabFreeStats();
 *   4. Preview a sample batch (claims nothing):
 *        await claimFreeFabListings({ dryRun: true, maxItems: 50 });
 *   5. Claim across the entire platform in batches (recommended to avoid rate limits):
 *        await claimFreeFabListings({ maxItems: 50, delayMs: 1500 });
 *   6. Filter by product type (e.g. plugins/systems/materials before 3D models) or seller:
 *        await claimFreeFabListings({ listingTypes: ["tool-and-plugin", "game-system", "vfx"], maxItems: 100 });
 *        await claimFreeFabListings({ seller: "Quixel Megascans", maxItems: 50 });
 *        // Exclude a seller by its sellerId (e.g. Quixel Megascans = "o-cbf5bbfdb340d6a839b5520cb31328"):
 *        await claimFreeFabListings({ excludeSellers: ["o-cbf5bbfdb340d6a839b5520cb31328"], maxItems: 50 });
 *   7. Stop an active run early at any time:
 *        window.fabClaimStop?.();
 */

(() => {
  const DEFAULT_OPTIONS = {
    seller: null, // null = entire Fab platform; or e.g. "Quixel Megascans"
    excludeSellers: [], // array of sellerIds (o-...), e.g. ["o-cbf5bbfdb340d6a839b5520cb31328"]
    listingTypes: null, // null = all types; or e.g. ["tool-and-plugin", "material"]
    listingContentType: null, // e.g. "bundle"
    categories: null, // null = all categories; or array of category slugs (e.g. ["buildings-architecture--components"])
    sortBy: "-firstPublishedAt",
    startCursor: null,
    delayMs: 1500,
    pageDelayMs: 150,
    maxItems: Infinity,
    maxConsecutiveFailures: 5, // stop after this many failed claims in a row (0 or Infinity = never)
    dryRun: false,
    hideOwnedViaPreference: true,
    logEvery: 10,
  };

  /** Reads the current CSRF token from Fab cookies or hidden form input. */
  function getCsrfToken() {
    const match = document.cookie.match(/(?:^|;\s*)fab_csrftoken=([^;]+)/);
    if (match) {
      return decodeURIComponent(match[1]);
    }
    return document.querySelector('input[name="csrfmiddlewaretoken"]')?.value || "";
  }

  /** Sleeps for the specified duration, aborting early if signaled. */
  function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Fetches JSON from a same-origin Fab API endpoint with HTTP status metadata. */
  async function fetchJson(url, options = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      ...options,
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      err.status = res.status;
      err.url = url;
      throw err;
    }
    return res.json();
  }

  /**
   * Ensures only one stats/claim operation toggles the library preference at a time.
   * Kept on `window` so a second paste of this script sees the same lock.
   */
  function acquireLock(name) {
    if (window.__fabClaimLock) {
      const hint =
        window.__fabClaimLock === "claimFreeFabListings"
          ? "Call window.fabClaimStop?.() and wait for it to finish first."
          : "Wait for it to finish first.";
      throw new Error(`[FabClaim] ${window.__fabClaimLock} is already running. ${hint}`);
    }
    window.__fabClaimLock = name;
    return () => {
      if (window.__fabClaimLock === name) {
        delete window.__fabClaimLock;
      }
    };
  }

  /** Updates the user's `show_my_library_products` preference (snake_case required by API). */
  async function setShowMyLibraryPreference(showMyLibraryProducts, csrfToken) {
    return fetchJson("/i/users/me/preferences", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "X-CsrfToken": csrfToken,
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({ show_my_library_products: showMyLibraryProducts }),
    });
  }

  /** Builds query parameters for `/i/listings/search`. */
  function buildSearchParams(config, extra = {}) {
    const params = new URLSearchParams({ is_free: "1" });
    if (config.seller) {
      params.set("seller", config.seller);
    }
    if (config.sortBy && extra.count !== 0) {
      params.set("sort_by", config.sortBy);
    }
    for (const sellerId of config.excludeSellers || []) {
      params.append("excluded_sellers", sellerId);
    }
    for (const listingType of config.listingTypes || []) {
      params.append("listing_types", listingType);
    }
    if (config.listingContentType) {
      params.set("listing_content_type", config.listingContentType);
    }
    for (const category of config.categories || []) {
      params.append("categories", category);
    }
    for (const [key, value] of Object.entries(extra)) {
      if (value != null && value !== "") {
        params.set(key, String(value));
      }
    }
    return params;
  }

  /**
   * Runs `fn({ ownedHidden })` while temporarily hiding already-owned library products, then restores
   * the preference. Writes `ownedHidden` and `preferenceRestored` into `state`.
   */
  async function withOwnedHidden(enabled, csrfToken, signal, fn, state = {}) {
    const me = await fetchJson("/i/users/me", { signal });
    if (!me?.uid) {
      throw new Error("You are not logged in on www.fab.com.");
    }

    const originalShowOwned = me.preferences?.showMyLibraryProducts;
    let toggledPreference = false;
    state.preferenceRestored = null;

    // Best-effort restore if the tab is closed, reloaded or navigated away mid-run,
    // because the finally block below never runs in that case.
    function onPageHide() {
      try {
        fetch("/i/users/me/preferences", {
          method: "PATCH",
          credentials: "same-origin",
          keepalive: true,
          headers: {
            "Content-Type": "application/json",
            "X-CsrfToken": getCsrfToken() || csrfToken,
            "X-Requested-With": "XMLHttpRequest",
          },
          body: JSON.stringify({ show_my_library_products: true }),
        }).catch(() => {});
      } catch {
        // Ignore: the page is going away.
      }
    }

    try {
      if (enabled && originalShowOwned === true) {
        console.log("[FabClaim] Temporarily hiding owned products during scan...");
        // Marked before the request: restoring the original value is harmless even if hiding failed.
        toggledPreference = true;
        window.addEventListener("pagehide", onPageHide);
        try {
          await setShowMyLibraryPreference(false, csrfToken);
        } catch (hideErr) {
          // A 4xx means Fab answered and refused, so nothing changed and there is nothing to restore.
          // Network errors, 5xx and unreadable responses leave the outcome unknown, so the restore still runs.
          if (hideErr.status >= 400 && hideErr.status < 500) {
            toggledPreference = false;
            window.removeEventListener("pagehide", onPageHide);
          }
          throw hideErr;
        }
      }
      state.ownedHidden = toggledPreference || originalShowOwned === false;
      return await fn({ ownedHidden: state.ownedHidden });
    } finally {
      if (toggledPreference) {
        window.removeEventListener("pagehide", onPageHide);
        try {
          await setShowMyLibraryPreference(true, getCsrfToken() || csrfToken);
          state.preferenceRestored = true;
          console.log('[FabClaim] Restored "Show products in My Library" preference.');
        } catch (restoreErr) {
          state.preferenceRestored = false;
          console.warn(
            '[FabClaim] Could not restore show_my_library_products. Turn "Show products in My Library" back on in Fab\'s search filters, or see the README.',
            restoreErr
          );
        }
      }
    }
  }

  /** Fetches aggregated counts per listing type and category for the current filter configuration. */
  async function fetchCategoryAggregations(config, signal) {
    const params = buildSearchParams(config, {
      aggregate_on: "category_per_listing_type",
      count: 0,
    });
    const data = await fetchJson(`/i/listings/search?${params.toString()}`, { signal });
    const buckets = data.aggregations?.categoryPerListingType?.buckets || {};
    const byType = {};
    let total = 0;

    for (const [listingType, bucket] of Object.entries(buckets)) {
      byType[listingType] = bucket.docCount || 0;
      total += bucket.docCount || 0;
    }

    return { total, byType, buckets };
  }

  /** Builds a Map<categoryUid, categorySlug> from Fab's taxonomy tree. */
  async function fetchCategorySlugMap(signal) {
    const tree = await fetchJson("/i/taxonomy/categories/tree", { signal });
    const slugMap = new Map();
    function walk(nodes) {
      for (const node of nodes || []) {
        if (node.uid && node.slug) {
          slugMap.set(node.uid, node.slug);
        }
        if (node.children?.length) {
          walk(node.children);
        }
      }
    }
    for (const nodes of Object.values(tree.results || {})) {
      walk(nodes);
    }
    return slugMap;
  }

  /** Fetches the valid `listing_types` codes accepted by `/i/listings/search`. */
  async function fetchValidListingTypes(signal) {
    const data = await fetchJson("/i/taxonomy/listing-types", { signal });
    const list = Array.isArray(data) ? data : data.results || [];
    return new Set(list.map((entry) => entry.code).filter(Boolean));
  }

  /** Splits large scopes into <5000-item partitions ordered smallest-first so no deep cursor cap is hit. */
  async function buildPartitions(stats, config, signal) {
    if (config.startCursor || config.listingContentType || (config.categories && config.categories.length)) {
      return [
        {
          listingTypes: config.listingTypes,
          listingContentType: config.listingContentType,
          categories: config.categories,
          label: config.listingContentType || config.listingTypes?.join(",") || "custom",
        },
      ];
    }

    const entries = Object.entries(stats.buckets || {})
      .filter(([, bucket]) => (bucket.docCount || 0) > 0)
      .sort((a, b) => (a[1].docCount || 0) - (b[1].docCount || 0));

    if (!entries.length) {
      return [];
    }

    const validTypes = await fetchValidListingTypes(signal);
    const needsSplit = entries.some(([lt, bucket]) => validTypes.has(lt) && (bucket.docCount || 0) > 5000);
    const slugMap = needsSplit ? await fetchCategorySlugMap(signal) : new Map();

    const partitions = [];
    for (const [listingType, bucket] of entries) {
      if (listingType === "bundle") {
        partitions.push({
          listingTypes: null,
          listingContentType: "bundle",
          categories: null,
          label: "bundle",
        });
        continue;
      }

      if (!validTypes.has(listingType)) {
        console.warn(
          `[FabClaim] Skipping listing type "${listingType}" (${bucket.docCount || 0} items): not in /i/taxonomy/listing-types.`
        );
        continue;
      }

      const catBuckets = Object.entries(bucket.category?.buckets || {}).filter(
        ([catUid, cat]) => (cat.docCount || 0) > 0 && slugMap.has(catUid)
      );
      if ((bucket.docCount || 0) > 5000 && catBuckets.length) {
        catBuckets.sort((a, b) => {
          const slugA = slugMap.get(a[0]) || "";
          const slugB = slugMap.get(b[0]) || "";
          return slugB.split("--").length - slugA.split("--").length || (a[1].docCount || 0) - (b[1].docCount || 0);
        });
        for (const [catUid] of catBuckets) {
          const slug = slugMap.get(catUid);
          partitions.push({
            listingTypes: [listingType],
            listingContentType: null,
            categories: [slug],
            label: `${listingType}/${slug}`,
          });
        }
      } else {
        partitions.push({
          listingTypes: [listingType],
          listingContentType: null,
          categories: null,
          label: listingType,
        });
      }
    }

    return partitions;
  }

  /** Verifies price === 0 and unowned state for a page of search results. */
  async function filterUnownedFreeItems(items, signal) {
    if (!items.length) return [];

    const candidates = items.filter(
      (item) => item.startingPrice?.price === 0 && item.startingPrice?.offerId
    );
    if (!candidates.length) return [];

    const offerParams = new URLSearchParams();
    const stateParams = new URLSearchParams();
    for (const item of candidates) {
      offerParams.append("offer_ids", item.startingPrice.offerId);
      stateParams.append("listing_ids", item.uid);
    }

    const [priceInfo, listingStates] = await Promise.all([
      fetchJson(`/i/listings/prices-infos?${offerParams.toString()}`, { signal }),
      fetchJson(`/i/users/me/listings-states?${stateParams.toString()}`, { signal }),
    ]);

    const offerMap = new Map(
      (priceInfo.offers || []).map((offer) => [offer.offerId, offer])
    );
    const stateMap = new Map(
      (listingStates || []).map((state) => [state.uid, state])
    );

    return candidates.filter((item) => {
      const state = stateMap.get(item.uid);
      const offer = offerMap.get(item.startingPrice.offerId);
      const isConfirmedFree =
        offer &&
        (offer.discountedPrice === 0 ||
          (offer.discountedPrice == null && offer.price === 0));
      return Boolean(state && !state.acquired && isConfirmedFree);
    });
  }

  /** Claims a single free listing via Fab's add-to-library endpoint. */
  async function claimSingleListing(item, csrfToken, signal) {
    const formData = new FormData();
    formData.append("offer_id", item.offerId);

    const res = await fetch(`/i/listings/${item.uid}/add-to-library`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "X-CsrfToken": csrfToken,
        "X-Requested-With": "XMLHttpRequest",
      },
      body: formData,
      signal,
    });

    if (res.status === 204 || res.status === 200) {
      return { ok: true, status: res.status };
    }

    const text = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      isBlocked: res.status === 429 || res.status === 403 || text.includes("cf_challenge"),
      snippet: text.slice(0, 200),
    };
  }

  /** Prints and returns per-type counts of unowned free listings across Fab (or filtered scope). */
  async function getFabFreeStats(userOptions = {}) {
    const config = { ...DEFAULT_OPTIONS, ...userOptions };
    const csrfToken = getCsrfToken();
    if (!csrfToken) {
      throw new Error("CSRF token not found. Make sure you are logged in on www.fab.com.");
    }

    const releaseLock = acquireLock("getFabFreeStats");
    const state = {};
    let stats;
    try {
      stats = await withOwnedHidden(
        config.hideOwnedViaPreference,
        csrfToken,
        undefined,
        () => fetchCategoryAggregations(config),
        state
      );
    } finally {
      releaseLock();
    }
    stats.ownedHidden = state.ownedHidden;

    const scopeLabel = config.seller ? `seller "${config.seller}"` : "entire Fab platform";
    const countLabel = stats.ownedHidden ? "Unowned free items" : "Free items (owned items included)";
    console.log(`[FabClaim] ${countLabel} for ${scopeLabel}: ${stats.total}`);
    console.table(stats.byType);
    return stats;
  }

  /** Streams pages and claims verified free, unowned items sequentially. */
  async function claimFreeFabListings(userOptions = {}) {
    const config = { ...DEFAULT_OPTIONS, ...userOptions };
    const csrfToken = getCsrfToken();
    if (!csrfToken) {
      throw new Error("CSRF token not found. Make sure you are logged in on www.fab.com.");
    }

    const releaseLock = acquireLock("claimFreeFabListings");
    const controller = new AbortController();
    const stop = () => {
      console.warn("[FabClaim] Stop requested by user.");
      controller.abort();
    };
    window.fabClaimStop = stop;

    const summary = {
      active: true,
      startedAt: new Date().toISOString(),
      scope: config.seller || "ALL_PLATFORM",
      totalEstimatedRemaining: 0,
      partitionsTotal: 0,
      partitionsCompleted: 0,
      currentPartition: null,
      pagesScanned: 0,
      verifiedFound: 0,
      claimed: 0,
      lastClaimedTitle: null,
      failed: [],
      lastCursor: config.startCursor,
      ownedHidden: null,
      preferenceRestored: null,
      stoppedReason: null,
    };
    window.__fabClaimSummary = summary;

    const previewItems = [];

    try {
      await withOwnedHidden(config.hideOwnedViaPreference, csrfToken, controller.signal, async ({ ownedHidden }) => {
        const stats = await fetchCategoryAggregations(config, controller.signal);
        summary.totalEstimatedRemaining = stats.total;
        const countLabel = ownedHidden ? "Estimated unowned free items" : "Estimated free items (owned items included)";
        console.log(`[FabClaim] Scope: ${summary.scope} | ${countLabel}: ${stats.total}`);

        if (config.dryRun && !Number.isFinite(config.maxItems)) {
          console.table(stats.byType);
          summary.byType = stats.byType;
          return;
        }

        const partitions = await buildPartitions(stats, config, controller.signal);
        summary.partitionsTotal = partitions.length;

        const seenUids = new Set();
        let consecutiveFailures = 0;

        for (let pIdx = 0; pIdx < partitions.length; pIdx++) {
          const partition = partitions[pIdx];
          summary.currentPartition = partition.label;
          let cursor = pIdx === 0 ? config.startCursor : null;

          while (true) {
            if (controller.signal.aborted) {
              summary.stoppedReason = "aborted_by_user";
              break;
            }
            if (config.dryRun && previewItems.length >= config.maxItems) break;
            if (!config.dryRun && summary.claimed >= config.maxItems) break;

            const partitionConfig = {
              ...config,
              listingTypes: partition.listingTypes,
              listingContentType: partition.listingContentType ?? config.listingContentType,
              categories: partition.categories,
            };
            const params = buildSearchParams(partitionConfig, { cursor });
            const data = await fetchJson(`/i/listings/search?${params.toString()}`, {
              signal: controller.signal,
            });
            summary.pagesScanned += 1;
            summary.lastCursor = cursor;

            const verified = await filterUnownedFreeItems(data.results || [], controller.signal);

            for (const raw of verified) {
              if (!config.dryRun && summary.claimed >= config.maxItems) break;
              if (seenUids.has(raw.uid)) continue;
              seenUids.add(raw.uid);

              const item = {
                uid: raw.uid,
                title: raw.title,
                seller: raw.user?.sellerName || "",
                listingType: raw.listingType,
                offerId: raw.startingPrice.offerId,
              };
              summary.verifiedFound += 1;

              if (config.dryRun) {
                previewItems.push(item);
                if (previewItems.length >= config.maxItems) break;
                continue;
              }

              const result = await claimSingleListing(
                item,
                getCsrfToken() || csrfToken,
                controller.signal
              );

              if (result.ok) {
                consecutiveFailures = 0;
                summary.claimed += 1;
                summary.lastClaimedTitle = item.title;
                if (summary.claimed % config.logEvery === 0 || summary.claimed === config.maxItems) {
                  console.log(
                    `[FabClaim] Progress: ${summary.claimed} claimed (${partition.label}, page ${summary.pagesScanned}) - ${item.title}`
                  );
                }
              } else {
                summary.failed.push({
                  uid: item.uid,
                  title: item.title,
                  listingType: item.listingType,
                  status: result.status,
                });
                if (result.isBlocked) {
                  summary.stoppedReason = `blocked_http_${result.status}`;
                  console.error(
                    `[FabClaim] Stopped immediately due to HTTP ${result.status} (rate limit or challenge). Wait or complete any verification in the UI before resuming.`
                  );
                  break;
                }
                consecutiveFailures += 1;
                console.warn(`[FabClaim] Failed for ${item.uid} (${item.title}): HTTP ${result.status}`);
                if (config.maxConsecutiveFailures > 0 && consecutiveFailures >= config.maxConsecutiveFailures) {
                  summary.stoppedReason = "too_many_failures";
                  console.error(
                    `[FabClaim] Stopped after ${consecutiveFailures} failed claims in a row. Check summary.failed before resuming.`
                  );
                  break;
                }
              }

              if (summary.claimed < config.maxItems) {
                await sleep(config.delayMs, controller.signal);
              }
            }

            if (summary.stoppedReason) break;
            if (config.dryRun && previewItems.length >= config.maxItems) break;
            if (!config.dryRun && summary.claimed >= config.maxItems) break;

            cursor = data.cursors?.next || null;
            if (!cursor) break;

            if (config.pageDelayMs > 0) {
              await sleep(config.pageDelayMs, controller.signal);
            }
          }

          if (summary.stoppedReason) break;
          if (config.dryRun && previewItems.length >= config.maxItems) break;
          if (!config.dryRun && summary.claimed >= config.maxItems) break;

          summary.partitionsCompleted += 1;
        }
      }, summary);
    } catch (err) {
      if (err.name === "AbortError") {
        summary.stoppedReason = summary.stoppedReason || "aborted_by_user";
      } else if (err.status === 429 || err.status === 403) {
        summary.stoppedReason = `blocked_http_${err.status}`;
        console.error(
          `[FabClaim] Stopped immediately due to HTTP ${err.status} while fetching (${err.url}).`
        );
      } else {
        summary.stoppedReason = `error_${err.status || err.message}`;
        err.summary = summary;
        console.error(
          `[FabClaim] Run failed (${summary.stoppedReason}). Partial summary: window.__fabClaimSummary`
        );
        throw err;
      }
    } finally {
      summary.active = false;
      summary.finishedAt = new Date().toISOString();
      if (config.dryRun && Number.isFinite(config.maxItems)) {
        summary.items = previewItems;
      }
      if (window.fabClaimStop === stop) {
        delete window.fabClaimStop;
      }
      releaseLock();
    }

    console.log("[FabClaim] Summary:", summary);
    return summary;
  }

  window.getFabFreeStats = getFabFreeStats;
  window.claimFreeFabListings = claimFreeFabListings;
  console.log(
    "[FabClaim] Platform-wide mode ready! Stats: await getFabFreeStats() | Claim batch: await claimFreeFabListings({ maxItems: 50, delayMs: 1500 })"
  );
})();
