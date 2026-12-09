// Tests for fab-claim-free.js, run against an in-memory fake of the Fab API.
// No real network requests are made: globalThis.fetch is replaced by a router fake.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

const ORIGIN = "https://www.fab.com";
const VALID_TYPES = ["3d-model", "material", "tool-and-plugin", "game-system", "vfx"];

let fake;
let consoleSpies = [];
const originalFetch = globalThis.fetch;

/** Builds a JSON Response like the real API would return. */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Key that identifies a search "partition" (listing_types | categories | listing_content_type). */
function partKey(types = "", cats = "", content = "") {
  return types + "|" + cats + "|" + content;
}

function partKeyFromQuery(q) {
  return partKey(q.getAll("listing_types").join(","), q.getAll("categories").join(","), q.get("listing_content_type") || "");
}

/** Fresh fake API state; every test starts from this. */
function createFake() {
  return {
    calls: [],
    unexpected: [],
    me: { uid: "user-1", preferences: { showMyLibraryProducts: true } },
    buckets: {},
    listingTypes: { results: VALID_TYPES.map((code) => ({ code, name: code })) },
    categoryTree: { results: {} },
    pages: {}, // partKey -> array of pages (each page is an array of search results)
    offers: new Map(), // offerId -> { offerId, price, discountedPrice }
    states: new Map(), // listing uid -> { uid, acquired }
    claimResponses: new Map(), // listing uid -> { status, body }
    hook: null, // optional (call) => Response | undefined, runs before routing
    holds: [], // pending holdNext() gates: { match, gate, reached }
  };
}

/** Registers a listing in the fake catalog and returns its search-result shape. */
function listing(uid, opts = {}) {
  const {
    price = 0,
    offerId = "offer-" + uid,
    offerPrice = price,
    discountedPrice = null,
    acquired = false,
    listingType = "3d-model",
    title = "Title " + uid,
    sellerName = "Seller " + uid,
    withOffer = true,
    withState = true,
  } = opts;
  if (withOffer && offerId) fake.offers.set(offerId, { offerId, price: offerPrice, discountedPrice });
  if (withState) fake.states.set(uid, { uid, acquired });
  return { uid, title, listingType, user: { sellerName }, startingPrice: { price, offerId } };
}

/** Defines the paged search results of one partition. */
function setPages(key, ...pages) {
  fake.pages[key] = pages;
}

/** Router fake for the subset of the Fab API used by the script. */
async function fakeFetch(input, init = {}) {
  // Mimic real fetch: an already-aborted signal rejects before any request goes out.
  if (init.signal?.aborted) {
    throw init.signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  const url = new URL(String(input), ORIGIN);
  const method = (init.method || "GET").toUpperCase();
  const headers = new Headers(init.headers || {});
  let body = init.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {}
  }
  const call = {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    body,
    credentials: init.credentials,
    keepalive: init.keepalive,
    signal: init.signal,
  };
  fake.calls.push(call);

  const holdIndex = fake.holds.findIndex((h) => h.match(call));
  if (holdIndex !== -1) {
    const [hold] = fake.holds.splice(holdIndex, 1);
    hold.reached();
    await hold.gate;
  }

  const hooked = fake.hook?.(call);
  if (hooked) return hooked;

  const route = method + " " + url.pathname;
  const q = url.searchParams;

  if (route === "GET /i/users/me") return json(fake.me);

  if (route === "PATCH /i/users/me/preferences") {
    if (fake.me.preferences) fake.me.preferences.showMyLibraryProducts = body.show_my_library_products;
    return json({ showMyLibraryProducts: body.show_my_library_products });
  }

  if (route === "GET /i/listings/search") {
    if (q.get("count") === "0") {
      return json({ results: [], aggregations: { categoryPerListingType: { buckets: fake.buckets } } });
    }
    const pages = fake.pages[partKeyFromQuery(q)] || [[]];
    const cursor = q.get("cursor");
    const idx = cursor ? Number(cursor.replace("cur-", "")) : 0;
    const next = idx + 1 < pages.length ? "cur-" + (idx + 1) : null;
    return json({ results: pages[idx] || [], cursors: { next, previous: null } });
  }

  if (route === "GET /i/taxonomy/listing-types") return json(fake.listingTypes);
  if (route === "GET /i/taxonomy/categories/tree") return json(fake.categoryTree);

  if (route === "GET /i/listings/prices-infos") {
    const offers = q.getAll("offer_ids").map((id) => fake.offers.get(id)).filter(Boolean);
    return json({ offers });
  }

  if (route === "GET /i/users/me/listings-states") {
    return json(q.getAll("listing_ids").map((id) => fake.states.get(id)).filter(Boolean));
  }

  const claim = method === "POST" && url.pathname.match(/^\/i\/listings\/([^/]+)\/add-to-library$/);
  if (claim) {
    const uid = claim[1];
    const res = fake.claimResponses.get(uid) || { status: 204 };
    if (res.status === 200 || res.status === 204) {
      fake.states.set(uid, { uid, acquired: true });
    }
    return new Response(res.status === 204 ? null : res.body ?? "", { status: res.status });
  }

  fake.unexpected.push(route);
  return json({ detail: "not found" }, 404);
}

// ---- call filters ----
const searchCalls = () => fake.calls.filter((c) => c.path === "/i/listings/search");
const aggregationCalls = () => searchCalls().filter((c) => c.query.get("count") === "0");
const pageCalls = () => searchCalls().filter((c) => c.query.get("count") !== "0");
const claimCalls = () => fake.calls.filter((c) => c.method === "POST");
const claimedUids = () => claimCalls().map((c) => c.path.split("/")[3]);
const patchCalls = () => fake.calls.filter((c) => c.method === "PATCH");
const patchValues = () => patchCalls().map((c) => c.body.show_my_library_products);
const callsTo = (path) => fake.calls.filter((c) => c.path === path);

/** A promise with its resolve function exposed. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * Holds the next request matching `match` until release() is called, so a test can act while an
 * operation is in flight. `reached` resolves once the request has arrived at the fake.
 */
function holdNext(match) {
  const gate = deferred();
  const reached = deferred();
  fake.holds.push({ match, gate: gate.promise, reached: reached.resolve });
  return { release: gate.resolve, reached: reached.promise };
}

// ---- window event listeners ----
// window.addEventListener/removeEventListener are replaced by a small registry so tests can see the
// "pagehide" listener and fire it deterministically.
const originalAddEventListener = globalThis.addEventListener;
const originalRemoveEventListener = globalThis.removeEventListener;
let windowListeners;

function resetWindowListeners() {
  windowListeners = { added: [], removed: [], active: [] };
}

function stubAddEventListener(type, fn) {
  windowListeners.added.push([type, fn]);
  if (!windowListeners.active.some(([t, f]) => t === type && f === fn)) {
    windowListeners.active.push([type, fn]);
  }
}

function stubRemoveEventListener(type, fn) {
  windowListeners.removed.push([type, fn]);
  windowListeners.active = windowListeners.active.filter(([t, f]) => !(t === type && f === fn));
}

const listenersOf = (list, type) => list.filter(([t]) => t === type).map(([, fn]) => fn);
const addedPageHide = () => listenersOf(windowListeners.added, "pagehide");
const removedPageHide = () => listenersOf(windowListeners.removed, "pagehide");
const activePageHide = () => listenersOf(windowListeners.active, "pagehide");

/** Calls every registered "pagehide" listener, like a browser does when the tab is closed or reloaded. */
function firePageHide() {
  const event = new Event("pagehide");
  for (const fn of activePageHide()) fn.call(window, event);
}

/** Shorthand for claimFreeFabListings with zero delays. */
const run = (opts = {}) => window.claimFreeFabListings({ delayMs: 0, pageDelayMs: 0, ...opts });

/** One listing type, one partition (listing_types=3d-model), with the given pages. */
function singleTypeScope(...pages) {
  const count = pages.reduce((n, p) => n + p.length, 0);
  fake.buckets = { "3d-model": { docCount: count, category: { buckets: {} } } };
  setPages(partKey("3d-model"), ...pages);
}

beforeAll(async () => {
  globalThis.window = globalThis;
  globalThis.document = { cookie: "fab_csrftoken=test-token", querySelector: () => null };
  globalThis.fetch = fakeFetch;
  globalThis.addEventListener = stubAddEventListener;
  globalThis.removeEventListener = stubRemoveEventListener;
  resetWindowListeners();
  fake = createFake();
  consoleSpies = ["log", "warn", "error", "table", "info"].map((m) =>
    spyOn(console, m).mockImplementation(() => {})
  );
  await import("../fab-claim-free.js");
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  globalThis.addEventListener = originalAddEventListener;
  globalThis.removeEventListener = originalRemoveEventListener;
  for (const spy of consoleSpies) spy.mockRestore();
  delete globalThis.getFabFreeStats;
  delete globalThis.claimFreeFabListings;
  delete globalThis.__fabClaimSummary;
  delete globalThis.__fabClaimLock;
  delete globalThis.fabClaimStop;
  delete globalThis.document;
  delete globalThis.window;
});

beforeEach(() => {
  for (const spy of consoleSpies) spy.mockClear();
  fake = createFake();
  document.cookie = "fab_csrftoken=test-token";
  document.querySelector = () => null;
  delete window.__fabClaimSummary;
  delete window.__fabClaimLock;
  delete window.fabClaimStop;
  resetWindowListeners();
});

afterEach(() => {
  // Every request must hit a known route of the fake API.
  expect(fake.unexpected).toEqual([]);
  // No operation may leave the stats/claim lock behind (cleared first so one failure does not cascade).
  const leakedLock = window.__fabClaimLock;
  delete window.__fabClaimLock;
  expect(leakedLock).toBeUndefined();
});

describe("loading", () => {
  test("exposes the public functions on window", () => {
    expect(typeof window.getFabFreeStats).toBe("function");
    expect(typeof window.claimFreeFabListings).toBe("function");
    // The stop handle only exists while a run is active.
    expect(window.fabClaimStop).toBeUndefined();
  });

  test("makes no requests just by loading", () => {
    expect(fake.calls).toHaveLength(0);
  });
});

describe("CSRF token", () => {
  test("getFabFreeStats throws without a token and makes no request", async () => {
    document.cookie = "";
    await expect(window.getFabFreeStats()).rejects.toThrow(/CSRF token not found/);
    expect(fake.calls).toHaveLength(0);
  });

  test("claimFreeFabListings throws without a token and makes no request", async () => {
    document.cookie = "other=1";
    await expect(run()).rejects.toThrow(/CSRF token not found/);
    expect(fake.calls).toHaveLength(0);
    expect(window.fabClaimStop).toBeUndefined();
  });

  test("reads a URL-encoded token from among other cookies", async () => {
    document.cookie = "a=1; fab_csrftoken=abc%3D%3D; b=2";
    await window.getFabFreeStats();
    expect(patchCalls()[0].headers.get("X-CsrfToken")).toBe("abc==");
  });

  test("falls back to the hidden csrfmiddlewaretoken input", async () => {
    document.cookie = "";
    document.querySelector = (sel) => (sel === 'input[name="csrfmiddlewaretoken"]' ? { value: "form-token" } : null);
    await window.getFabFreeStats();
    expect(patchCalls()[0].headers.get("X-CsrfToken")).toBe("form-token");
  });
});

describe("getFabFreeStats", () => {
  test("returns total and per-type counts from the aggregation", async () => {
    fake.buckets = {
      "3d-model": { docCount: 120, category: { buckets: {} } },
      material: { docCount: 30 },
      vfx: {},
    };
    const stats = await window.getFabFreeStats();
    expect(stats.total).toBe(150);
    expect(stats.byType).toEqual({ "3d-model": 120, material: 30, vfx: 0 });
    expect(stats.buckets).toEqual(fake.buckets);
  });

  test("handles a response without aggregations", async () => {
    fake.hook = (c) => (c.path === "/i/listings/search" ? json({ results: [] }) : undefined);
    const stats = await window.getFabFreeStats();
    expect(stats).toEqual({ total: 0, byType: {}, buckets: {}, ownedHidden: true });
  });

  test("sends an aggregation-only search (count=0, no sort_by) with the filters", async () => {
    await window.getFabFreeStats({ seller: "Quixel Megascans", excludeSellers: ["o-1", "o-2"], listingTypes: ["material"] });
    const calls = aggregationCalls();
    expect(calls).toHaveLength(1);
    const q = calls[0].query;
    expect(q.get("is_free")).toBe("1");
    expect(q.get("aggregate_on")).toBe("category_per_listing_type");
    expect(q.get("count")).toBe("0");
    expect(q.has("sort_by")).toBe(false);
    expect(q.get("seller")).toBe("Quixel Megascans");
    expect(q.getAll("excluded_sellers")).toEqual(["o-1", "o-2"]);
    expect(q.getAll("listing_types")).toEqual(["material"]);
    expect(pageCalls()).toHaveLength(0);
  });

  test("uses same-origin credentials for API requests", async () => {
    await window.getFabFreeStats();
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const c of fake.calls) expect(c.credentials).toBe("same-origin");
  });
});

describe("show_my_library_products preference", () => {
  test("is hidden before the scan and restored afterwards when it was true", async () => {
    await window.getFabFreeStats();
    expect(fake.calls.map((c) => c.method + " " + c.path)).toEqual([
      "GET /i/users/me",
      "PATCH /i/users/me/preferences",
      "GET /i/listings/search",
      "PATCH /i/users/me/preferences",
    ]);
    expect(patchValues()).toEqual([false, true]);
    const patch = patchCalls()[0];
    expect(patch.headers.get("Content-Type")).toBe("application/json");
    expect(patch.headers.get("X-CsrfToken")).toBe("test-token");
    expect(patch.headers.get("X-Requested-With")).toBe("XMLHttpRequest");
    expect(patch.body).toEqual({ show_my_library_products: false });
    expect(fake.me.preferences.showMyLibraryProducts).toBe(true);
  });

  test("is left untouched when it was already false", async () => {
    fake.me.preferences.showMyLibraryProducts = false;
    await window.getFabFreeStats();
    singleTypeScope([listing("a")]);
    await run();
    expect(patchCalls()).toHaveLength(0);
  });

  test("is left untouched when the user has no preferences object", async () => {
    fake.me = { uid: "user-1" };
    await window.getFabFreeStats();
    expect(patchCalls()).toHaveLength(0);
  });

  test("is left untouched when hideOwnedViaPreference is false", async () => {
    await window.getFabFreeStats({ hideOwnedViaPreference: false });
    singleTypeScope([listing("a")]);
    await run({ hideOwnedViaPreference: false });
    expect(patchCalls()).toHaveLength(0);
  });

  test("is hidden and restored around a claim run", async () => {
    singleTypeScope([listing("a")]);
    await run();
    expect(patchValues()).toEqual([false, true]);
    const methods = fake.calls.map((c) => c.method);
    // Hide happens before the claim POST, restore after it.
    expect(methods.indexOf("PATCH")).toBeLessThan(methods.indexOf("POST"));
    expect(methods.lastIndexOf("PATCH")).toBeGreaterThan(methods.indexOf("POST"));
  });

  test("is restored when getFabFreeStats fails", async () => {
    fake.hook = (c) => (c.path === "/i/listings/search" ? json({}, 500) : undefined);
    const err = await window.getFabFreeStats().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(500);
    expect(patchValues()).toEqual([false, true]);
  });

  test("is restored when a claim run fails with an unexpected error", async () => {
    fake.hook = (c) => (c.path === "/i/listings/search" ? json({}, 500) : undefined);
    await expect(run()).rejects.toThrow(/HTTP 500/);
    expect(patchValues()).toEqual([false, true]);
  });

  test("is restored after a 429 stop", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.claimResponses.set("a", { status: 429, body: "Too Many Requests" });
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(patchValues()).toEqual([false, true]);
  });

  test("a failed restore is logged and does not fail the run", async () => {
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === true ? json({}, 500) : undefined);
    const stats = await window.getFabFreeStats();
    expect(stats.total).toBe(0);
    expect(patchValues()).toEqual([false, true]);
    expect(console.warn).toHaveBeenCalled();
  });

  test("throws when the user is not logged in and never toggles the preference", async () => {
    fake.me = {};
    await expect(window.getFabFreeStats()).rejects.toThrow(/not logged in/);
    await expect(run()).rejects.toThrow(/not logged in/);
    expect(patchCalls()).toHaveLength(0);
    expect(searchCalls()).toHaveLength(0);
  });
});

describe("dry run", () => {
  test("with a finite maxItems returns preview items and never claims", async () => {
    singleTypeScope([
      listing("a", { title: "Rock", sellerName: "Studio A" }),
      listing("b"),
      listing("c"),
      listing("d"),
    ]);
    const summary = await run({ dryRun: true, maxItems: 3 });
    expect(summary.items).toEqual([
      { uid: "a", title: "Rock", seller: "Studio A", listingType: "3d-model", offerId: "offer-a" },
      { uid: "b", title: "Title b", seller: "Seller b", listingType: "3d-model", offerId: "offer-b" },
      { uid: "c", title: "Title c", seller: "Seller c", listingType: "3d-model", offerId: "offer-c" },
    ]);
    expect(summary.claimed).toBe(0);
    expect(summary.verifiedFound).toBe(3);
    expect(summary.stoppedReason).toBeNull();
    expect(claimCalls()).toHaveLength(0);
    // Verification still runs in a dry run.
    expect(callsTo("/i/listings/prices-infos")).toHaveLength(1);
    expect(callsTo("/i/users/me/listings-states")).toHaveLength(1);
  });

  test("with a finite maxItems stops paging once enough items are found", async () => {
    singleTypeScope([listing("a"), listing("b")], [listing("c"), listing("d")], [listing("e")]);
    const summary = await run({ dryRun: true, maxItems: 3 });
    expect(summary.items.map((i) => i.uid)).toEqual(["a", "b", "c"]);
    expect(summary.pagesScanned).toBe(2);
    expect(pageCalls()).toHaveLength(2);
    expect(claimCalls()).toHaveLength(0);
  });

  test("with an infinite maxItems only reports stats", async () => {
    fake.buckets = {
      "3d-model": { docCount: 7, category: { buckets: {} } },
      material: { docCount: 2 },
    };
    const summary = await run({ dryRun: true });
    expect(summary.byType).toEqual({ "3d-model": 7, material: 2 });
    expect(summary.totalEstimatedRemaining).toBe(9);
    expect(summary.items).toBeUndefined();
    expect(summary.partitionsTotal).toBe(0);
    expect(summary.pagesScanned).toBe(0);
    expect(pageCalls()).toHaveLength(0);
    expect(claimCalls()).toHaveLength(0);
    expect(callsTo("/i/taxonomy/listing-types")).toHaveLength(0);
    expect(patchValues()).toEqual([false, true]);
  });

  test("a real run does not attach preview items", async () => {
    singleTypeScope([listing("a")]);
    const summary = await run({ maxItems: 5 });
    expect(summary.items).toBeUndefined();
    expect(summary.byType).toBeUndefined();
  });
});

describe("verification", () => {
  test("claims only confirmed free, unowned listings", async () => {
    singleTypeScope([
      listing("free"),
      listing("paid", { price: 4.99 }),
      listing("no-offer-id", { offerId: null }),
      listing("acquired", { acquired: true }),
      listing("discounted-zero", { offerPrice: 0, discountedPrice: 0 }),
      listing("confirmed-paid", { offerPrice: 9.99 }),
      listing("discounted-not-zero", { offerPrice: 0, discountedPrice: 1.5 }),
      listing("missing-offer", { withOffer: false }),
      listing("missing-state", { withState: false }),
    ]);
    const summary = await run();
    expect(claimedUids()).toEqual(["free", "discounted-zero"]);
    expect(summary.claimed).toBe(2);
    expect(summary.verifiedFound).toBe(2);
    expect(summary.failed).toEqual([]);
  });

  test("only queries prices and states for search-level free candidates", async () => {
    singleTypeScope([listing("a"), listing("paid", { price: 1 }), listing("b"), listing("no-offer-id", { offerId: "" })]);
    await run({ dryRun: true, maxItems: 10 });
    const [prices] = callsTo("/i/listings/prices-infos");
    const [states] = callsTo("/i/users/me/listings-states");
    expect(prices.query.getAll("offer_ids")).toEqual(["offer-a", "offer-b"]);
    expect(states.query.getAll("listing_ids")).toEqual(["a", "b"]);
  });

  test("skips the verification requests when a page has no free candidates", async () => {
    singleTypeScope([listing("paid", { price: 2 })]);
    const summary = await run();
    expect(callsTo("/i/listings/prices-infos")).toHaveLength(0);
    expect(callsTo("/i/users/me/listings-states")).toHaveLength(0);
    expect(summary.pagesScanned).toBe(1);
    expect(summary.claimed).toBe(0);
  });
});

describe("claiming", () => {
  test("POSTs offer_id as FormData with the CSRF headers", async () => {
    singleTypeScope([listing("abc-123", { offerId: "offer-xyz" })]);
    const summary = await run();
    const [post] = claimCalls();
    expect(post.path).toBe("/i/listings/abc-123/add-to-library");
    expect(post.body).toBeInstanceOf(FormData);
    expect(post.body.get("offer_id")).toBe("offer-xyz");
    expect(post.headers.get("X-CsrfToken")).toBe("test-token");
    expect(post.headers.get("X-Requested-With")).toBe("XMLHttpRequest");
    expect(post.credentials).toBe("same-origin");
    expect(post.signal).toBeInstanceOf(AbortSignal);
    expect(summary.claimed).toBe(1);
    expect(summary.lastClaimedTitle).toBe("Title abc-123");
  });

  test("treats HTTP 200 as success too", async () => {
    singleTypeScope([listing("a")]);
    fake.claimResponses.set("a", { status: 200, body: "{}" });
    const summary = await run();
    expect(summary.claimed).toBe(1);
    expect(summary.failed).toEqual([]);
  });

  test("re-reads the CSRF cookie before each claim", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.hook = (c) => {
      if (c.method === "POST") document.cookie = "fab_csrftoken=rotated-token";
    };
    await run();
    expect(claimCalls().map((c) => c.headers.get("X-CsrfToken"))).toEqual(["test-token", "rotated-token"]);
  });

  test("stops claiming once maxItems is reached", async () => {
    singleTypeScope([listing("a"), listing("b"), listing("c"), listing("d")], [listing("e")]);
    const summary = await run({ maxItems: 2 });
    expect(claimedUids()).toEqual(["a", "b"]);
    expect(summary.claimed).toBe(2);
    expect(summary.stoppedReason).toBeNull();
    // The next page is not requested.
    expect(pageCalls()).toHaveLength(1);
  });

  test("maxItems: 0 claims nothing", async () => {
    singleTypeScope([listing("a")]);
    const summary = await run({ maxItems: 0 });
    expect(summary.claimed).toBe(0);
    expect(claimCalls()).toHaveLength(0);
  });

  test("follows cursors.next across pages", async () => {
    singleTypeScope([listing("a"), listing("b")], [listing("c")], [listing("d")]);
    const summary = await run();
    expect(pageCalls().map((c) => c.query.get("cursor"))).toEqual([null, "cur-1", "cur-2"]);
    expect(claimedUids()).toEqual(["a", "b", "c", "d"]);
    expect(summary.pagesScanned).toBe(3);
    expect(summary.lastCursor).toBe("cur-2");
    expect(summary.partitionsTotal).toBe(1);
    expect(summary.partitionsCompleted).toBe(1);
  });

  test("startCursor resumes a single custom partition without partitioning", async () => {
    setPages(partKey(), [listing("x")], [listing("a")], [listing("b")]);
    fake.buckets = { "3d-model": { docCount: 9000, category: { buckets: {} } } };
    const summary = await run({ startCursor: "cur-1" });
    expect(pageCalls().map((c) => c.query.get("cursor"))).toEqual(["cur-1", "cur-2"]);
    expect(claimedUids()).toEqual(["a", "b"]);
    expect(summary.partitionsTotal).toBe(1);
    expect(summary.currentPartition).toBe("custom");
    expect(callsTo("/i/taxonomy/listing-types")).toHaveLength(0);
    expect(callsTo("/i/taxonomy/categories/tree")).toHaveLength(0);
  });

  test("fills in the summary and publishes it on window", async () => {
    singleTypeScope([listing("a")]);
    let liveSummary;
    fake.hook = (c) => {
      if (c.method === "POST") liveSummary = { ...window.__fabClaimSummary, hasStop: typeof window.fabClaimStop };
    };
    const summary = await run({ seller: "Some Seller" });
    expect(window.__fabClaimSummary).toBe(summary);
    expect(liveSummary.active).toBe(true);
    expect(liveSummary.hasStop).toBe("function");
    expect(summary.active).toBe(false);
    expect(summary.scope).toBe("Some Seller");
    expect(summary.totalEstimatedRemaining).toBe(1);
    expect(Number.isNaN(Date.parse(summary.startedAt))).toBe(false);
    expect(Number.isNaN(Date.parse(summary.finishedAt))).toBe(false);
    expect(window.fabClaimStop).toBeUndefined();
  });

  test("scope defaults to ALL_PLATFORM", async () => {
    const summary = await run();
    expect(summary.scope).toBe("ALL_PLATFORM");
    expect(summary.partitionsTotal).toBe(0);
    expect(summary.stoppedReason).toBeNull();
  });
});

describe("failures and stops", () => {
  test("a 429 on claim stops the run with blocked_http_429", async () => {
    singleTypeScope([listing("a"), listing("b"), listing("c")], [listing("d")]);
    fake.claimResponses.set("b", { status: 429, body: "slow down" });
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(claimedUids()).toEqual(["a", "b"]);
    expect(summary.claimed).toBe(1);
    expect(summary.failed).toEqual([{ uid: "b", title: "Title b", listingType: "3d-model", status: 429 }]);
    expect(pageCalls()).toHaveLength(1);
    expect(summary.partitionsCompleted).toBe(0);
  });

  test("a 403 on claim stops the run with blocked_http_403", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.claimResponses.set("a", { status: 403, body: "Forbidden" });
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_403");
    expect(claimCalls()).toHaveLength(1);
  });

  test("a Cloudflare challenge body stops the run regardless of status", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.claimResponses.set("a", { status: 503, body: "<html>cf_challenge</html>" });
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_503");
    expect(claimCalls()).toHaveLength(1);
  });

  test("a non-blocking failure is recorded and the run continues", async () => {
    singleTypeScope([listing("a"), listing("b", { listingType: "material" }), listing("c")]);
    fake.claimResponses.set("b", { status: 400, body: "bad offer" });
    const summary = await run();
    expect(claimedUids()).toEqual(["a", "b", "c"]);
    expect(summary.claimed).toBe(2);
    expect(summary.failed).toEqual([{ uid: "b", title: "Title b", listingType: "material", status: 400 }]);
    expect(summary.stoppedReason).toBeNull();
    expect(console.warn).toHaveBeenCalled();
  });

  test("window.fabClaimStop() aborts the run with aborted_by_user", async () => {
    singleTypeScope([listing("a"), listing("b"), listing("c")], [listing("d")]);
    fake.hook = (c) => {
      if (c.method === "POST") window.fabClaimStop();
    };
    const summary = await run();
    expect(summary.stoppedReason).toBe("aborted_by_user");
    expect(claimedUids()).toEqual(["a"]);
    expect(summary.claimed).toBe(1);
    expect(pageCalls()).toHaveLength(1);
    expect(window.fabClaimStop).toBeUndefined();
    // The preference restore is not tied to the aborted signal.
    expect(patchValues()).toEqual([false, true]);
  });

  test("a stop between pages prevents the next page request", async () => {
    singleTypeScope([listing("a")], [listing("b")]);
    fake.hook = (c) => {
      if (c.method === "POST") window.fabClaimStop();
    };
    const summary = await run();
    expect(summary.stoppedReason).toBe("aborted_by_user");
    expect(pageCalls()).toHaveLength(1);
  });

  test("a stop interrupts a long delay immediately", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.hook = (c) => {
      // Stop while the script is waiting in its 60 s inter-claim delay.
      if (c.method === "POST") setTimeout(() => window.fabClaimStop(), 5);
    };
    const started = Date.now();
    const summary = await window.claimFreeFabListings({ delayMs: 60000, pageDelayMs: 0 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(summary.stoppedReason).toBe("aborted_by_user");
    expect(claimedUids()).toEqual(["a"]);
  }, 3000);

  test("a 429 during search maps to blocked_http_429 without throwing", async () => {
    singleTypeScope([listing("a")]);
    fake.hook = (c) => (c.path === "/i/listings/search" && c.query.get("count") !== "0" ? json({}, 429) : undefined);
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(summary.active).toBe(false);
    expect(claimCalls()).toHaveLength(0);
    expect(patchValues()).toEqual([false, true]);
  });

  test("a 403 during the aggregation maps to blocked_http_403", async () => {
    fake.hook = (c) => (c.path === "/i/listings/search" ? json({}, 403) : undefined);
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_403");
  });

  test("a 429 during verification maps to blocked_http_429", async () => {
    singleTypeScope([listing("a")]);
    fake.hook = (c) => (c.path === "/i/listings/prices-infos" ? json({}, 429) : undefined);
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(claimCalls()).toHaveLength(0);
  });

  test("other HTTP errors are rethrown and recorded on the summary", async () => {
    singleTypeScope([listing("a")]);
    fake.hook = (c) => (c.path === "/i/listings/search" && c.query.get("count") !== "0" ? json({}, 500) : undefined);
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(500);
    expect(err.url).toStartWith("/i/listings/search?");
    expect(err.message).toStartWith("HTTP 500 for /i/listings/search?");
    expect(window.__fabClaimSummary.stoppedReason).toBe("error_500");
    expect(window.__fabClaimSummary.active).toBe(false);
    expect(window.fabClaimStop).toBeUndefined();
  });

  test("network errors are rethrown and recorded by message", async () => {
    singleTypeScope([listing("a")]);
    fake.hook = (c) => {
      if (c.method === "POST") throw new TypeError("Failed to fetch");
    };
    await expect(run()).rejects.toThrow("Failed to fetch");
    expect(window.__fabClaimSummary.stoppedReason).toBe("error_Failed to fetch");
    expect(patchValues()).toEqual([false, true]);
  });
});

describe("search parameters", () => {
  test("paged search includes the configured filters and sort", async () => {
    setPages(partKey("tool-and-plugin,vfx", "cat-a,cat-b", "bundle"), [listing("a")]);
    await run({
      seller: "Quixel Megascans",
      excludeSellers: ["o-1", "o-2"],
      listingTypes: ["tool-and-plugin", "vfx"],
      categories: ["cat-a", "cat-b"],
      listingContentType: "bundle",
      sortBy: "-createdAt",
    });
    const [page] = pageCalls();
    const q = page.query;
    expect(q.get("is_free")).toBe("1");
    expect(q.get("seller")).toBe("Quixel Megascans");
    expect(q.getAll("excluded_sellers")).toEqual(["o-1", "o-2"]);
    expect(q.getAll("listing_types")).toEqual(["tool-and-plugin", "vfx"]);
    expect(q.getAll("categories")).toEqual(["cat-a", "cat-b"]);
    expect(q.get("listing_content_type")).toBe("bundle");
    expect(q.get("sort_by")).toBe("-createdAt");
    expect(q.has("cursor")).toBe(false);
    expect(q.has("count")).toBe(false);
    expect(claimedUids()).toEqual(["a"]);

    // The aggregation request carries the same filters, minus the sort.
    const agg = aggregationCalls()[0].query;
    expect(agg.getAll("listing_types")).toEqual(["tool-and-plugin", "vfx"]);
    expect(agg.getAll("categories")).toEqual(["cat-a", "cat-b"]);
    expect(agg.get("listing_content_type")).toBe("bundle");
    expect(agg.get("seller")).toBe("Quixel Megascans");
    expect(agg.has("sort_by")).toBe(false);
  });

  test("uses -firstPublishedAt by default and omits optional filters", async () => {
    singleTypeScope([listing("a")]);
    await run();
    const q = pageCalls()[0].query;
    expect(q.get("sort_by")).toBe("-firstPublishedAt");
    expect(q.has("seller")).toBe(false);
    expect(q.has("excluded_sellers")).toBe(false);
    expect(q.has("categories")).toBe(false);
    expect(q.has("listing_content_type")).toBe(false);
  });

  test("omits sort_by when sortBy is null", async () => {
    singleTypeScope([listing("a")]);
    await run({ sortBy: null });
    expect(pageCalls()[0].query.has("sort_by")).toBe(false);
  });
});

describe("partitioning", () => {
  /** Category tree with nested children, as returned by /i/taxonomy/categories/tree. */
  function setCategoryTree() {
    fake.categoryTree = {
      results: {
        "3d-model": [
          {
            uid: "cat-a",
            slug: "a",
            children: [{ uid: "cat-ab", slug: "a--b", children: [{ uid: "cat-abc", slug: "a--b--c" }] }],
          },
          { uid: "cat-x", slug: "x", children: [{ uid: "cat-xy", slug: "x--y" }] },
          { uid: "cat-z", slug: "z" },
        ],
      },
    };
  }

  test("orders types smallest-first, maps bundle, skips unknown types, splits large types by category", async () => {
    setCategoryTree();
    fake.buckets = {
      "3d-model": {
        docCount: 6000,
        category: {
          buckets: {
            "cat-a": { docCount: 100 },
            "cat-ab": { docCount: 3000 },
            "cat-abc": { docCount: 2000 },
            "cat-xy": { docCount: 1000 },
            "cat-z": { docCount: 0 }, // empty category: skipped
            "cat-unmapped": { docCount: 50 }, // not in the taxonomy tree: skipped
          },
        },
      },
      material: { docCount: 10, category: { buckets: { "cat-a": { docCount: 10 } } } },
      bundle: { docCount: 5 },
      "unknown-type": { docCount: 3 },
      "empty-type": { docCount: 0 },
    };
    const summary = await run();
    const partitions = pageCalls().map((c) => partKeyFromQuery(c.query));
    expect(partitions).toEqual([
      partKey("", "", "bundle"),
      partKey("material"),
      partKey("3d-model", "a--b--c"),
      partKey("3d-model", "x--y"),
      partKey("3d-model", "a--b"),
      partKey("3d-model", "a"),
    ]);
    expect(summary.partitionsTotal).toBe(6);
    expect(summary.partitionsCompleted).toBe(6);
    expect(summary.currentPartition).toBe("3d-model/a");
    expect(summary.totalEstimatedRemaining).toBe(6018);
    expect(callsTo("/i/taxonomy/listing-types")).toHaveLength(1);
    expect(callsTo("/i/taxonomy/categories/tree")).toHaveLength(1);
  });

  test("does not fetch the category tree when no type exceeds 5000", async () => {
    fake.buckets = {
      "3d-model": { docCount: 5000, category: { buckets: { "cat-a": { docCount: 5000 } } } },
      vfx: { docCount: 1 },
    };
    await run();
    expect(callsTo("/i/taxonomy/categories/tree")).toHaveLength(0);
    expect(pageCalls().map((c) => partKeyFromQuery(c.query))).toEqual([partKey("vfx"), partKey("3d-model")]);
  });

  test("keeps a large type whole when none of its categories can be mapped", async () => {
    fake.buckets = { "3d-model": { docCount: 9000, category: { buckets: { "cat-unmapped": { docCount: 9000 } } } } };
    await run();
    expect(callsTo("/i/taxonomy/categories/tree")).toHaveLength(1);
    expect(pageCalls().map((c) => partKeyFromQuery(c.query))).toEqual([partKey("3d-model")]);
  });

  test("accepts listing types returned as a plain array", async () => {
    fake.listingTypes = [{ code: "material" }, { code: "" }];
    fake.buckets = { material: { docCount: 1 }, "3d-model": { docCount: 2 } };
    await run();
    expect(pageCalls().map((c) => partKeyFromQuery(c.query))).toEqual([partKey("material")]);
  });

  test("returns no partitions when every bucket is empty", async () => {
    fake.buckets = { "3d-model": { docCount: 0 } };
    const summary = await run();
    expect(summary.partitionsTotal).toBe(0);
    expect(pageCalls()).toHaveLength(0);
    expect(callsTo("/i/taxonomy/listing-types")).toHaveLength(0);
  });

  test("categories or listingContentType in the config skip partitioning", async () => {
    fake.buckets = { "3d-model": { docCount: 9000 }, material: { docCount: 1 } };
    const summary = await run({ categories: ["a--b"] });
    expect(summary.partitionsTotal).toBe(1);
    expect(pageCalls().map((c) => partKeyFromQuery(c.query))).toEqual([partKey("", "a--b")]);

    fake.calls = [];
    const bundled = await run({ listingContentType: "bundle", listingTypes: ["vfx"] });
    expect(bundled.currentPartition).toBe("bundle");
    expect(pageCalls().map((c) => partKeyFromQuery(c.query))).toEqual([partKey("vfx", "", "bundle")]);
    expect(callsTo("/i/taxonomy/listing-types")).toHaveLength(0);
  });

  test("seenUids de-duplicates a listing that appears in two partitions", async () => {
    setCategoryTree();
    fake.buckets = {
      "3d-model": {
        docCount: 6000,
        category: { buckets: { "cat-a": { docCount: 3000 }, "cat-ab": { docCount: 3000 } } },
      },
    };
    const shared = listing("shared");
    setPages(partKey("3d-model", "a--b"), [shared, listing("only-ab")]);
    setPages(partKey("3d-model", "a"), [listing("only-a"), shared]);
    const summary = await run({ dryRun: true, maxItems: 100 });
    expect(summary.items.map((i) => i.uid)).toEqual(["shared", "only-ab", "only-a"]);
    expect(summary.verifiedFound).toBe(3);
    expect(summary.partitionsCompleted).toBe(2);
  });
});

describe("maxConsecutiveFailures", () => {
  /** Makes the claim POST of every given uid answer with a non-blocking HTTP 400. */
  function failing(...uids) {
    for (const uid of uids) fake.claimResponses.set(uid, { status: 400, body: "bad offer" });
  }
  const ids = (n, prefix = "f") => Array.from({ length: n }, (_, i) => prefix + i);
  const errorLines = () => console.error.mock.calls.map((args) => String(args[0]));

  test("stops after 5 failed claims in a row by default", async () => {
    const uids = ids(7);
    singleTypeScope(
      uids.map((uid) => listing(uid)),
      [listing("next-page")]
    );
    failing(...uids);
    const summary = await run();
    expect(summary.stoppedReason).toBe("too_many_failures");
    expect(claimedUids()).toEqual(uids.slice(0, 5));
    expect(summary.failed.map((f) => f.uid)).toEqual(uids.slice(0, 5));
    expect(summary.failed.every((f) => f.status === 400)).toBe(true);
    expect(summary.claimed).toBe(0);
    expect(summary.active).toBe(false);
    // The run ends there: no further page and the partition is not marked complete.
    expect(pageCalls()).toHaveLength(1);
    expect(summary.partitionsCompleted).toBe(0);
    expect(errorLines()).toContain(
      "[FabClaim] Stopped after 5 failed claims in a row. Check summary.failed before resuming."
    );
    expect(patchValues()).toEqual([false, true]);
  });

  test("fewer failures than the default limit do not stop the run", async () => {
    const uids = ids(4);
    singleTypeScope([...uids.map((uid) => listing(uid)), listing("ok")]);
    failing(...uids);
    const summary = await run();
    expect(summary.stoppedReason).toBeNull();
    expect(claimedUids()).toEqual([...uids, "ok"]);
    expect(summary.claimed).toBe(1);
  });

  test("honors a custom limit", async () => {
    const uids = ids(5);
    singleTypeScope(uids.map((uid) => listing(uid)));
    failing(...uids);
    const summary = await run({ maxConsecutiveFailures: 2 });
    expect(summary.stoppedReason).toBe("too_many_failures");
    expect(claimedUids()).toEqual(uids.slice(0, 2));
    expect(errorLines()).toContain(
      "[FabClaim] Stopped after 2 failed claims in a row. Check summary.failed before resuming."
    );
  });

  test("a limit of 1 stops on the first failure", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    failing("a");
    const summary = await run({ maxConsecutiveFailures: 1 });
    expect(summary.stoppedReason).toBe("too_many_failures");
    expect(claimedUids()).toEqual(["a"]);
  });

  test.each([0, Infinity])("maxConsecutiveFailures: %p never stops the run", async (limit) => {
    const uids = ids(8);
    singleTypeScope(uids.map((uid) => listing(uid)), [listing("last")]);
    failing(...uids);
    const summary = await run({ maxConsecutiveFailures: limit });
    expect(summary.stoppedReason).toBeNull();
    expect(claimedUids()).toEqual([...uids, "last"]);
    expect(summary.failed).toHaveLength(8);
    expect(summary.claimed).toBe(1);
    expect(summary.partitionsCompleted).toBe(1);
  });

  test("a successful claim resets the counter", async () => {
    singleTypeScope(["a", "b", "c", "d", "e", "f", "g"].map((uid) => listing(uid)));
    failing("a", "c", "e", "f");
    const summary = await run({ maxConsecutiveFailures: 2 });
    expect(summary.stoppedReason).toBe("too_many_failures");
    expect(claimedUids()).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(summary.claimed).toBe(2);
    expect(summary.failed.map((f) => f.uid)).toEqual(["a", "c", "e", "f"]);
  });

  test("failures in a row are counted across page boundaries", async () => {
    singleTypeScope([listing("a"), listing("b")], [listing("c"), listing("d")], [listing("e")]);
    failing("a", "b", "c");
    const summary = await run({ maxConsecutiveFailures: 3 });
    expect(summary.stoppedReason).toBe("too_many_failures");
    expect(claimedUids()).toEqual(["a", "b", "c"]);
    expect(pageCalls()).toHaveLength(2);
  });

  test("a blocking 429 still stops immediately with blocked_http_429", async () => {
    singleTypeScope([listing("a"), listing("b"), listing("c")]);
    failing("a");
    fake.claimResponses.set("b", { status: 429, body: "slow down" });
    const summary = await run({ maxConsecutiveFailures: 2 });
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(claimedUids()).toEqual(["a", "b"]);
    expect(errorLines().some((line) => line.includes("failed claims in a row"))).toBe(false);
  });

  test("a block wins over a limit of 1", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.claimResponses.set("a", { status: 429, body: "slow down" });
    const summary = await run({ maxConsecutiveFailures: 1 });
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(claimedUids()).toEqual(["a"]);
  });

  test("a dry run never claims, so the limit never applies", async () => {
    const uids = ids(3);
    singleTypeScope(uids.map((uid) => listing(uid)));
    failing(...uids);
    const summary = await run({ dryRun: true, maxItems: 10, maxConsecutiveFailures: 1 });
    expect(summary.stoppedReason).toBeNull();
    expect(summary.items.map((i) => i.uid)).toEqual(uids);
    expect(claimCalls()).toHaveLength(0);
  });
});

describe("single-operation lock", () => {
  const usersMe = (c) => c.path === "/i/users/me";

  test("a second claim run is refused while one is active and leaves it untouched", async () => {
    singleTypeScope([listing("a")]);
    const hold = holdNext(usersMe);
    const first = run();
    // The lock is taken synchronously, before the first request.
    expect(window.__fabClaimLock).toBe("claimFreeFabListings");
    const firstStop = window.fabClaimStop;
    const firstSummary = window.__fabClaimSummary;
    const callsBefore = fake.calls.length;

    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(
      "[FabClaim] claimFreeFabListings is already running. Call window.fabClaimStop?.() and wait for it to finish first."
    );
    expect(fake.calls.length).toBe(callsBefore);
    expect(window.fabClaimStop).toBe(firstStop);
    expect(window.__fabClaimSummary).toBe(firstSummary);
    expect(window.__fabClaimLock).toBe("claimFreeFabListings");

    hold.release();
    const summary = await first;
    expect(summary).toBe(firstSummary);
    expect(summary.claimed).toBe(1);
    expect(claimedUids()).toEqual(["a"]);
    expect(patchValues()).toEqual([false, true]);
    expect(window.__fabClaimLock).toBeUndefined();
    expect(window.fabClaimStop).toBeUndefined();
  });

  test("getFabFreeStats is refused while a claim run is active", async () => {
    const hold = holdNext(usersMe);
    const active = run();
    const callsBefore = fake.calls.length;
    await expect(window.getFabFreeStats()).rejects.toThrow(/claimFreeFabListings is already running/);
    expect(fake.calls.length).toBe(callsBefore);
    hold.release();
    await active;
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("claimFreeFabListings and a second getFabFreeStats are refused while stats are running", async () => {
    const hold = holdNext(usersMe);
    const stats = window.getFabFreeStats();
    expect(window.__fabClaimLock).toBe("getFabFreeStats");
    const callsBefore = fake.calls.length;

    await expect(run()).rejects.toThrow(/getFabFreeStats is already running/);
    await expect(window.getFabFreeStats()).rejects.toThrow(/getFabFreeStats is already running/);
    expect(fake.calls.length).toBe(callsBefore);
    // The refused claim run installed nothing.
    expect(window.fabClaimStop).toBeUndefined();
    expect(window.__fabClaimSummary).toBeUndefined();

    hold.release();
    expect((await stats).total).toBe(0);
    expect(patchValues()).toEqual([false, true]);
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("is held for the whole operation, including the restore, and released after success", async () => {
    singleTypeScope([listing("a")]);
    const seen = [];
    fake.hook = () => {
      seen.push(window.__fabClaimLock);
    };
    await window.getFabFreeStats();
    expect([...new Set(seen)]).toEqual(["getFabFreeStats"]);
    expect(window.__fabClaimLock).toBeUndefined();

    seen.length = 0;
    await run();
    expect([...new Set(seen)]).toEqual(["claimFreeFabListings"]);
    expect(seen).toHaveLength(fake.calls.length - 4); // calls of this run only
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("is released after a thrown error", async () => {
    fake.hook = (c) => (c.path === "/i/listings/search" ? json({}, 500) : undefined);
    await expect(run()).rejects.toThrow(/HTTP 500/);
    expect(window.__fabClaimLock).toBeUndefined();
    await expect(window.getFabFreeStats()).rejects.toThrow(/HTTP 500/);
    expect(window.__fabClaimLock).toBeUndefined();

    // A new operation can start right away.
    fake.hook = null;
    singleTypeScope([listing("a")]);
    expect((await run()).claimed).toBe(1);
  });

  test("is released when the user is not logged in", async () => {
    fake.me = {};
    await expect(window.getFabFreeStats()).rejects.toThrow(/not logged in/);
    expect(window.__fabClaimLock).toBeUndefined();
    await expect(run()).rejects.toThrow(/not logged in/);
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("is released after a user abort", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.hook = (c) => {
      if (c.method === "POST") window.fabClaimStop();
    };
    const summary = await run();
    expect(summary.stoppedReason).toBe("aborted_by_user");
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("is released after a 429 stop", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.claimResponses.set("a", { status: 429, body: "slow down" });
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("is released after a too_many_failures stop", async () => {
    singleTypeScope([listing("a")]);
    fake.claimResponses.set("a", { status: 400, body: "bad offer" });
    const summary = await run({ maxConsecutiveFailures: 1 });
    expect(summary.stoppedReason).toBe("too_many_failures");
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("a call without a CSRF token neither takes nor releases the lock", async () => {
    document.cookie = "";
    await expect(run()).rejects.toThrow(/CSRF token not found/);
    await expect(window.getFabFreeStats()).rejects.toThrow(/CSRF token not found/);
    expect(window.__fabClaimLock).toBeUndefined();
    expect(window.fabClaimStop).toBeUndefined();

    document.cookie = "fab_csrftoken=test-token";
    singleTypeScope([listing("a")]);
    const hold = holdNext(usersMe);
    const active = run();
    const activeStop = window.fabClaimStop;
    document.cookie = "";
    await expect(run()).rejects.toThrow(/CSRF token not found/);
    await expect(window.getFabFreeStats()).rejects.toThrow(/CSRF token not found/);
    expect(window.__fabClaimLock).toBe("claimFreeFabListings");
    expect(window.fabClaimStop).toBe(activeStop);

    document.cookie = "fab_csrftoken=test-token";
    hold.release();
    expect((await active).claimed).toBe(1);
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("a run only deletes the fabClaimStop handle it installed", async () => {
    singleTypeScope([listing("a")]);
    const replacement = () => {};
    fake.hook = (c) => {
      if (c.method === "POST") window.fabClaimStop = replacement;
    };
    await run();
    expect(window.fabClaimStop).toBe(replacement);
  });

  test("an older run's finally leaves a newer run's fabClaimStop in place", async () => {
    singleTypeScope([listing("a")]);
    const olderHold = holdNext((c) => c.method === "POST");
    const older = run();
    const olderStop = window.fabClaimStop;
    await olderHold.reached;

    // Simulate a newer run starting while the older one is still finishing (lock bypassed on purpose).
    delete window.__fabClaimLock;
    const newerHold = holdNext(usersMe);
    const newer = run();
    const newerStop = window.fabClaimStop;
    expect(typeof newerStop).toBe("function");
    expect(newerStop).not.toBe(olderStop);

    olderHold.release();
    await older;
    expect(window.fabClaimStop).toBe(newerStop);

    newerHold.release();
    await newer;
    expect(window.fabClaimStop).toBeUndefined();
  });
});

describe("verifiedFound", () => {
  test("equals claimed when maxItems is hit mid-page", async () => {
    singleTypeScope([listing("a"), listing("b"), listing("c"), listing("d")]);
    const summary = await run({ maxItems: 2 });
    expect(summary.claimed).toBe(2);
    expect(summary.verifiedFound).toBe(2);
    expect(claimedUids()).toEqual(["a", "b"]);
  });

  test("equals claimed when maxItems is hit mid-page on a later page", async () => {
    singleTypeScope([listing("a"), listing("b")], [listing("c"), listing("d"), listing("e")]);
    const summary = await run({ maxItems: 3 });
    expect(summary.claimed).toBe(3);
    expect(summary.verifiedFound).toBe(3);
    expect(pageCalls()).toHaveLength(2);
  });

  test("counts failed attempts but not items left unprocessed", async () => {
    singleTypeScope([listing("a"), listing("b"), listing("c"), listing("d")]);
    fake.claimResponses.set("a", { status: 400, body: "bad offer" });
    const summary = await run({ maxItems: 2 });
    expect(claimedUids()).toEqual(["a", "b", "c"]);
    expect(summary.claimed).toBe(2);
    expect(summary.verifiedFound).toBe(summary.claimed + summary.failed.length);
    expect(summary.verifiedFound).toBe(3);
  });
});

describe("unclassified errors", () => {
  const failOnCursor = (cursor) => (c) =>
    c.path === "/i/listings/search" && c.query.get("cursor") === cursor ? json({}, 500) : undefined;

  test("a dry run keeps its preview items on the thrown error's summary", async () => {
    singleTypeScope([listing("a"), listing("b")], [listing("c")]);
    fake.hook = failOnCursor("cur-1");
    const err = await run({ dryRun: true, maxItems: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(500);
    expect(err.summary).toBe(window.__fabClaimSummary);
    expect(err.summary.items.map((i) => i.uid)).toEqual(["a", "b"]);
    expect(err.summary.verifiedFound).toBe(2);
    expect(err.summary.pagesScanned).toBe(1);
    expect(err.summary.stoppedReason).toBe("error_500");
    expect(err.summary.active).toBe(false);
    expect(Number.isNaN(Date.parse(err.summary.finishedAt))).toBe(false);
    expect(err.summary.preferenceRestored).toBe(true);
    expect(claimCalls()).toHaveLength(0);
    expect(patchValues()).toEqual([false, true]);
    expect(console.error).toHaveBeenCalledWith(
      "[FabClaim] Run failed (error_500). Partial summary: window.__fabClaimSummary"
    );
  });

  test("a real run attaches its partial summary without preview items", async () => {
    singleTypeScope([listing("a")], [listing("b")]);
    fake.hook = failOnCursor("cur-1");
    const err = await run().catch((e) => e);
    expect(err.status).toBe(500);
    expect(err.summary).toBe(window.__fabClaimSummary);
    expect(err.summary.claimed).toBe(1);
    expect(err.summary.lastClaimedTitle).toBe("Title a");
    expect(err.summary.items).toBeUndefined();
    expect(err.summary.stoppedReason).toBe("error_500");
  });

  test("a network error carries the summary and is recorded by message", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    fake.hook = (c) => {
      if (c.method === "POST" && c.path.includes("/b/")) throw new TypeError("Failed to fetch");
    };
    const err = await run().catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err.summary.stoppedReason).toBe("error_Failed to fetch");
    expect(err.summary.claimed).toBe(1);
    expect(console.error).toHaveBeenCalledWith(
      "[FabClaim] Run failed (error_Failed to fetch). Partial summary: window.__fabClaimSummary"
    );
  });

  test("an error before any page still returns an empty preview list in a dry run", async () => {
    fake.me = {};
    const err = await run({ dryRun: true, maxItems: 5 }).catch((e) => e);
    expect(err.message).toMatch(/not logged in/);
    expect(err.summary.items).toEqual([]);
    expect(err.summary.stoppedReason).toBe("error_You are not logged in on www.fab.com.");
  });

  test("classified stops neither throw nor log the run-failed message", async () => {
    singleTypeScope([listing("a")]);
    fake.claimResponses.set("a", { status: 429, body: "slow down" });
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    const failedLines = console.error.mock.calls.filter((args) => String(args[0]).includes("Run failed"));
    expect(failedLines).toHaveLength(0);
  });
});

describe("ownedHidden and preferenceRestored", () => {
  test("a preference that was on is toggled: ownedHidden true, preferenceRestored true", async () => {
    singleTypeScope([listing("a")]);
    let atStart;
    let live;
    fake.hook = (c) => {
      const s = window.__fabClaimSummary;
      if (c.path === "/i/users/me") atStart = { ownedHidden: s.ownedHidden, preferenceRestored: s.preferenceRestored };
      if (c.method === "POST") live = { ownedHidden: s.ownedHidden, preferenceRestored: s.preferenceRestored };
    };
    const summary = await run();
    expect(atStart).toEqual({ ownedHidden: null, preferenceRestored: null });
    expect(live).toEqual({ ownedHidden: true, preferenceRestored: null });
    expect(summary.ownedHidden).toBe(true);
    expect(summary.preferenceRestored).toBe(true);

    fake.hook = null;
    const stats = await window.getFabFreeStats();
    expect(stats.ownedHidden).toBe(true);
  });

  test("a preference that was already off: owned items are hidden, nothing to restore", async () => {
    fake.me.preferences.showMyLibraryProducts = false;
    singleTypeScope([listing("a")]);
    const summary = await run();
    expect(summary.ownedHidden).toBe(true);
    expect(summary.preferenceRestored).toBeNull();
    const stats = await window.getFabFreeStats();
    expect(stats.ownedHidden).toBe(true);
    expect(patchCalls()).toHaveLength(0);
  });

  test.each([
    ["no preferences object", { uid: "user-1" }],
    ["no showMyLibraryProducts value", { uid: "user-1", preferences: {} }],
  ])("%s: ownedHidden false, nothing to restore", async (_label, me) => {
    fake.me = me;
    singleTypeScope([listing("a")]);
    const summary = await run();
    expect(summary.ownedHidden).toBe(false);
    expect(summary.preferenceRestored).toBeNull();
    const stats = await window.getFabFreeStats();
    expect(stats.ownedHidden).toBe(false);
    expect(patchCalls()).toHaveLength(0);
  });

  test("hideOwnedViaPreference: false reports the preference as it is", async () => {
    singleTypeScope([listing("a")]);
    const shown = await run({ hideOwnedViaPreference: false });
    expect(shown.ownedHidden).toBe(false);
    expect(shown.preferenceRestored).toBeNull();
    expect((await window.getFabFreeStats({ hideOwnedViaPreference: false })).ownedHidden).toBe(false);

    fake.me.preferences.showMyLibraryProducts = false;
    const hidden = await run({ hideOwnedViaPreference: false });
    expect(hidden.ownedHidden).toBe(true);
    expect(hidden.preferenceRestored).toBeNull();
    expect((await window.getFabFreeStats({ hideOwnedViaPreference: false })).ownedHidden).toBe(true);
    expect(patchCalls()).toHaveLength(0);
  });

  test("a failed restore PATCH sets preferenceRestored to false and the run still returns", async () => {
    singleTypeScope([listing("a")]);
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === true ? json({}, 500) : undefined);
    const summary = await run();
    expect(summary.stoppedReason).toBeNull();
    expect(summary.claimed).toBe(1);
    expect(summary.ownedHidden).toBe(true);
    expect(summary.preferenceRestored).toBe(false);
    expect(patchValues()).toEqual([false, true]);
    const warnLines = console.warn.mock.calls.map((args) => String(args[0]));
    expect(warnLines.some((line) => line.startsWith("[FabClaim] Could not restore show_my_library_products."))).toBe(
      true
    );
  });

  test("a failed hide PATCH still triggers a restore attempt (claim run)", async () => {
    singleTypeScope([listing("a")]);
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === false ? json({}, 500) : undefined);
    const err = await run().catch((e) => e);
    expect(err.status).toBe(500);
    expect(patchValues()).toEqual([false, true]);
    expect(searchCalls()).toHaveLength(0);
    expect(claimCalls()).toHaveLength(0);
    expect(err.summary.stoppedReason).toBe("error_500");
    expect(err.summary.ownedHidden).toBeNull();
    expect(err.summary.preferenceRestored).toBe(true);
  });

  test("a failed hide PATCH still triggers a restore attempt (stats)", async () => {
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === false ? json({}, 500) : undefined);
    const err = await window.getFabFreeStats().catch((e) => e);
    expect(err.status).toBe(500);
    expect(patchValues()).toEqual([false, true]);
    expect(searchCalls()).toHaveLength(0);
  });

  test("a 429 on the hide PATCH stops the run without throwing and sends no restore", async () => {
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === false ? json({}, 429) : undefined);
    const summary = await run();
    expect(summary.stoppedReason).toBe("blocked_http_429");
    expect(summary.ownedHidden).toBeNull();
    // Fab refused the change, so nothing was hidden and there is nothing to restore or warn about.
    expect(summary.preferenceRestored).toBeNull();
    expect(patchValues()).toEqual([false]);
    expect(activePageHide()).toEqual([]);
    const warnLines = console.warn.mock.calls.map((args) => String(args[0]));
    expect(warnLines.some((line) => line.includes("Could not restore"))).toBe(false);
  });

  test("a 4xx on the hide PATCH in stats throws without a restore and releases everything", async () => {
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === false ? json({}, 403) : undefined);
    const err = await window.getFabFreeStats().catch((e) => e);
    expect(err.status).toBe(403);
    expect(patchValues()).toEqual([false]);
    expect(searchCalls()).toHaveLength(0);
    expect(addedPageHide()).toHaveLength(1);
    expect(activePageHide()).toEqual([]);
    expect(window.__fabClaimLock).toBeUndefined();
  });

  test("hide and restore both failing leaves preferenceRestored false", async () => {
    fake.hook = (c) => (c.method === "PATCH" ? json({}, 500) : undefined);
    const err = await run().catch((e) => e);
    expect(err.status).toBe(500);
    expect(err.summary.preferenceRestored).toBe(false);
    expect(patchValues()).toEqual([false, true]);
  });
});

describe("pagehide restore", () => {
  test("the listener is added before the hide PATCH and removed before the restore PATCH", async () => {
    const seen = [];
    fake.hook = (c) => {
      if (c.method === "PATCH") seen.push([c.body.show_my_library_products, activePageHide().length]);
    };
    await window.getFabFreeStats();
    expect(seen).toEqual([
      [false, 1],
      [true, 0],
    ]);
    expect(addedPageHide()).toHaveLength(1);
    expect(removedPageHide()).toEqual(addedPageHide());
    expect(activePageHide()).toEqual([]);

    resetWindowListeners();
    seen.length = 0;
    singleTypeScope([listing("a")]);
    await run();
    expect(seen).toEqual([
      [false, 1],
      [true, 0],
    ]);
    expect(addedPageHide()).toHaveLength(1);
    expect(removedPageHide()).toEqual(addedPageHide());
  });

  test.each([
    ["the preference is already off", () => (fake.me.preferences.showMyLibraryProducts = false), {}],
    ["the user has no preference value", () => (fake.me = { uid: "user-1" }), {}],
    ["hideOwnedViaPreference is false", () => {}, { hideOwnedViaPreference: false }],
  ])("no listener is added when %s", async (_label, setup, opts) => {
    setup();
    singleTypeScope([listing("a")]);
    await window.getFabFreeStats(opts);
    await run(opts);
    expect(windowListeners.added).toEqual([]);
    expect(windowListeners.removed).toEqual([]);
  });

  test("the listener is removed when the run throws, is aborted, or the hide PATCH fails", async () => {
    fake.hook = (c) => (c.path === "/i/listings/search" ? json({}, 500) : undefined);
    await expect(run()).rejects.toThrow(/HTTP 500/);
    expect(addedPageHide()).toHaveLength(1);
    expect(activePageHide()).toEqual([]);

    resetWindowListeners();
    singleTypeScope([listing("a"), listing("b")]);
    fake.hook = (c) => {
      if (c.method === "POST") window.fabClaimStop();
    };
    expect((await run()).stoppedReason).toBe("aborted_by_user");
    expect(addedPageHide()).toHaveLength(1);
    expect(activePageHide()).toEqual([]);

    resetWindowListeners();
    fake.hook = (c) => (c.method === "PATCH" && c.body.show_my_library_products === false ? json({}, 500) : undefined);
    await expect(window.getFabFreeStats()).rejects.toThrow(/HTTP 500/);
    expect(addedPageHide()).toHaveLength(1);
    expect(activePageHide()).toEqual([]);
  });

  test("a pagehide mid-run sends a keepalive PATCH that turns the preference back on", async () => {
    singleTypeScope([listing("a")]);
    let sentSynchronously;
    fake.hook = (c) => {
      if (c.method === "POST" && sentSynchronously === undefined) {
        const before = fake.calls.length;
        firePageHide();
        // Browsers only honor requests started synchronously inside pagehide.
        sentSynchronously = fake.calls.length - before;
      }
    };
    const summary = await run();
    expect(sentSynchronously).toBe(1);

    const keepalive = patchCalls().filter((c) => c.keepalive);
    expect(keepalive).toHaveLength(1);
    const [k] = keepalive;
    expect(k.path).toBe("/i/users/me/preferences");
    expect(k.body).toEqual({ show_my_library_products: true });
    expect(k.credentials).toBe("same-origin");
    expect(k.keepalive).toBe(true);
    // Not tied to the run's abort signal: it must outlive the page.
    expect(k.signal).toBeUndefined();
    expect(k.headers.get("Content-Type")).toBe("application/json");
    expect(k.headers.get("X-CsrfToken")).toBe("test-token");
    expect(k.headers.get("X-Requested-With")).toBe("XMLHttpRequest");

    // Order: hide, the claim, the keepalive restore, then the normal restore.
    expect(fake.calls.filter((c) => c.method !== "GET").map((c) => c.method + (c.keepalive ? "+keepalive" : ""))).toEqual([
      "PATCH",
      "POST",
      "PATCH+keepalive",
      "PATCH",
    ]);
    expect(patchValues()).toEqual([false, true, true]);
    expect(summary.claimed).toBe(1);
    expect(summary.preferenceRestored).toBe(true);
  });

  test("the keepalive PATCH uses the current CSRF cookie, falling back to the run's token", async () => {
    singleTypeScope([listing("a"), listing("b")]);
    let posts = 0;
    fake.hook = (c) => {
      if (c.method !== "POST") return;
      posts += 1;
      if (posts === 1) {
        document.cookie = "fab_csrftoken=rotated-token";
        firePageHide();
      } else if (posts === 2) {
        document.cookie = "";
        firePageHide();
        document.cookie = "fab_csrftoken=test-token";
      }
    };
    await run();
    const tokens = patchCalls()
      .filter((c) => c.keepalive)
      .map((c) => c.headers.get("X-CsrfToken"));
    expect(tokens).toEqual(["rotated-token", "test-token"]);
  });

  test("a failing keepalive request is swallowed", async () => {
    singleTypeScope([listing("a")]);
    let fired = 0;
    fake.hook = (c) => {
      if (c.keepalive) throw new TypeError("Failed to fetch"); // async rejection
      if (c.method === "POST" && fired === 0) {
        fired += 1;
        expect(() => firePageHide()).not.toThrow();
        // A synchronous throw from fetch itself is ignored too.
        const realFetch = globalThis.fetch;
        globalThis.fetch = () => {
          throw new TypeError("sync failure");
        };
        try {
          expect(() => firePageHide()).not.toThrow();
        } finally {
          globalThis.fetch = realFetch;
        }
      }
    };
    const summary = await run();
    expect(fired).toBe(1);
    expect(summary.claimed).toBe(1);
    expect(summary.stoppedReason).toBeNull();
    expect(summary.preferenceRestored).toBe(true);
  });

  test("a pagehide after the run sends nothing", async () => {
    singleTypeScope([listing("a")]);
    await run();
    const callsAfterRun = fake.calls.length;
    firePageHide();
    expect(fake.calls.length).toBe(callsAfterRun);
  });
});

describe("console count labels", () => {
  const logLines = () => console.log.mock.calls.map((args) => String(args[0]));

  const scenarios = [
    ["the preference was on (toggled)", () => {}, {}, true],
    ["the preference was already off", () => (fake.me.preferences.showMyLibraryProducts = false), {}, true],
    ["the user has no preference value", () => (fake.me = { uid: "user-1" }), {}, false],
    ["hideOwnedViaPreference is false", () => {}, { hideOwnedViaPreference: false }, false],
  ];

  test.each(scenarios)("getFabFreeStats when %s", async (_label, setup, opts, hidden) => {
    setup();
    fake.buckets = { "3d-model": { docCount: 4 }, material: { docCount: 2 } };
    await window.getFabFreeStats(opts);
    await window.getFabFreeStats({ ...opts, seller: "Some Seller" });
    const lines = logLines();
    if (hidden) {
      expect(lines).toContain("[FabClaim] Unowned free items for entire Fab platform: 6");
      expect(lines).toContain('[FabClaim] Unowned free items for seller "Some Seller": 6');
    } else {
      expect(lines).toContain("[FabClaim] Free items (owned items included) for entire Fab platform: 6");
      expect(lines).toContain('[FabClaim] Free items (owned items included) for seller "Some Seller": 6');
      expect(lines.some((line) => /unowned/i.test(line))).toBe(false);
    }
  });

  test.each(scenarios)("claimFreeFabListings when %s", async (_label, setup, opts, hidden) => {
    setup();
    fake.buckets = { "3d-model": { docCount: 4 }, material: { docCount: 2 } };
    await run({ ...opts, dryRun: true });
    const lines = logLines();
    if (hidden) {
      expect(lines).toContain("[FabClaim] Scope: ALL_PLATFORM | Estimated unowned free items: 6");
    } else {
      expect(lines).toContain("[FabClaim] Scope: ALL_PLATFORM | Estimated free items (owned items included): 6");
      expect(lines.some((line) => /unowned/i.test(line))).toBe(false);
    }
  });
});

describe("skipped listing types", () => {
  const skipWarnings = () =>
    console.warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes("Skipping listing type"));

  test("warns for each non-empty bucket type that is not a known listing type", async () => {
    fake.buckets = {
      "3d-model": { docCount: 2 },
      bundle: { docCount: 1 },
      "unknown-type": { docCount: 3 },
      "other-unknown": { docCount: 1 },
      "empty-unknown": { docCount: 0 },
    };
    await run();
    expect(skipWarnings()).toEqual([
      '[FabClaim] Skipping listing type "other-unknown" (1 items): not in /i/taxonomy/listing-types.',
      '[FabClaim] Skipping listing type "unknown-type" (3 items): not in /i/taxonomy/listing-types.',
    ]);
    expect(pageCalls().map((c) => partKeyFromQuery(c.query))).toEqual([partKey("", "", "bundle"), partKey("3d-model")]);
  });

  test("does not warn when every type is known", async () => {
    fake.buckets = { "3d-model": { docCount: 2 }, material: { docCount: 1 }, bundle: { docCount: 1 } };
    await run();
    expect(skipWarnings()).toEqual([]);
  });

  test("warns for a type missing from a plain-array listing-types response", async () => {
    fake.listingTypes = [{ code: "material" }];
    fake.buckets = { material: { docCount: 1 }, "3d-model": { docCount: 2 } };
    await run();
    expect(skipWarnings()).toEqual([
      '[FabClaim] Skipping listing type "3d-model" (2 items): not in /i/taxonomy/listing-types.',
    ]);
  });

  test("does not warn when the config skips partitioning", async () => {
    fake.buckets = { "unknown-type": { docCount: 3 } };
    await run({ categories: ["a--b"] });
    expect(skipWarnings()).toEqual([]);
  });
});
