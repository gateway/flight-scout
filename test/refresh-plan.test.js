import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { fliGoogleFlightsProvider } from "../src/providers/fli-google-flights.js";
import { aggregateCachedFlights } from "../src/cli-support.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildRoutePlans } from "../src/planner.js";
import { buildRefreshPlan } from "../src/refresh-plan.js";
import { executeRefreshPlan } from "../src/refresh-runner.js";
import { assertProviderSearch } from "../src/providers/provider-types.js";

function composedTrip() {
  return {
    name: "Provider contract fixture",
    tripType: "one-way",
    departureWindow: { start: "2026-09-23", end: "2026-09-23" },
    origin: { label: "London", airports: ["LHR"] },
    destination: { label: "Reykjavik", airports: ["KEF"] },
    optionalStops: [{ label: "Dublin", airports: ["DUB"], nights: [1] }],
    gatewayAirports: [],
    routeModes: { includeOptionalStopCombinations: true, includeGatewaySplit: false }
  };
}

test("hard direct preferences isolate provider requests and filter mixed cache rows", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-direct-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "cache"));
  const trip = { ...composedTrip(), optionalStops: [] };
  const manifest = (preferences) => buildRefreshPlan({
    root, trip, mode: "standard",
    plan: { id: "direct-fixture", preferences, routeIdeas: [{ id: "final", type: "direct-to-final", batches: [] }] }
  });
  const mixed = JSON.stringify({ ok: true, results: [
    { price: 25, stops: 1 }, { price: 35, stops: 0, legs: [{}, {}] },
    { price: 40, stops: null, legs: [] }, { price: 50, legs: [] },
    { price: 60, stops: 0, legs: [{}], layovers: [{ airport: "DUB", durationMinutes: 45 }] },
    { price: 80, stops: 0, legs: [] }, { price: 90, legs: [{}] }, { price: 100, stops: 0, legs: [{}] }
  ] });
  const inspect = async (preferences) => {
    const { calls } = await manifest(preferences);
    assert.equal(calls.length, 1);
    await writeFile(calls[0].cacheFile, mixed);
    const flights = await aggregateCachedFlights(trip, [], { root, searches: calls });
    return [calls[0].provider.directOnly, flights.map((flight) => flight.price)];
  };
  const required = await inspect({ directRequired: true });
  const zero = await inspect({ maxStops: 0 });
  const flexible = await manifest({});
  assert.deepEqual([required, zero, flexible.cacheHitCount, await inspect({})], [
    [true, [80, 90, 100]], [true, [80, 90, 100]], 0, [false, [25, 35, 40, 50, 60, 80, 90, 100]]
  ]);
});

test("refresh manifests expose only provider-compatible atomic searches", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  try {
    const trip = composedTrip();
    const composed = buildRoutePlans(trip).find((route) => route.kind === "multi-city");
    assert.ok(composed, "fixture must include a composed route");
    const plan = {
      id: "provider-contract-fixture",
      routeIdeas: [{
        id: "london-dublin-reykjavik",
        label: "London via Dublin to Reykjavik",
        type: "stopover",
        focusSearchIds: [composed.id],
        originAirports: ["LHR"],
        destinationAirports: ["KEF"],
        stopover: { label: "Dublin", airports: ["DUB"] }
      }]
    };

    const manifest = await buildRefreshPlan({ plan, trip, mode: "light", root });

    assert.ok(manifest.calls.length > 0, "fixture must select runnable calls");
    for (const call of manifest.calls) {
      assert.doesNotThrow(() => assertProviderSearch(call), `${call.id} must satisfy the provider contract`);
      assert.equal(call.kind, "one-way", `${call.id} must be atomic provider work`);
      assert.equal(call.input.multi_city_json, undefined, `${call.id} must not expose composed input`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("composed route ideas execute as atomic searches through the live adapter", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  const shim = path.join(root, "fli-shim.mjs");
  await writeFile(shim, `
let input = "";
process.stdin.on("data", (chunk) => input += chunk);
process.stdin.on("end", () => {
  const payload = JSON.parse(input);
  if (payload.directOnly !== true) throw new Error("Expected nonstop adapter request");
  process.stdout.write(JSON.stringify({ ok: true, currency: payload.currency, results: [] }));
});
`);
  const provider = fliGoogleFlightsProvider;
  const search = provider.search.bind(provider);
  t.mock.method(provider, "search", (request, context) => search(request, {
    ...context, pythonPath: process.execPath, adapterArgs: [shim]
  }));
  try {
    const trip = { ...composedTrip(), rules: { requestDelayMs: 0 } };
    const composed = buildRoutePlans(trip).find((route) => route.kind === "multi-city");
    const plan = {
      id: "provider-live-fixture",
      preferences: { directRequired: true },
      routeIdeas: [{
        id: "london-dublin-reykjavik",
        label: "London via Dublin to Reykjavik",
        type: "stopover",
        focusSearchIds: [composed.id],
        originAirports: ["LHR"],
        destinationAirports: ["KEF"],
        stopover: { label: "Dublin", airports: ["DUB"] }
      }]
    };

    const refreshPlan = await buildRefreshPlan({ plan, trip, mode: "light", root, refresh: true });
    const summary = await executeRefreshPlan({ refreshPlan, trip, root, refresh: true });

    assert.equal(summary.completedProviderSearches, 2);
    assert.equal(summary.failedRuns, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("deep stopover and gateway selections stay inside the atomic provider contract", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  try {
    const trip = {
      ...composedTrip(),
      gatewayAirports: ["SEA"],
      routeModes: { includeOptionalStopCombinations: true, includeGatewaySplit: true }
    };
    const plan = {
      id: "provider-deep-fixture",
      routeIdeas: [{
        id: "all-routes",
        label: "All declared route shapes",
        type: "direct-to-final",
        originAirports: ["LHR"],
        destinationAirports: ["KEF"],
        batches: ["all-reviewed"]
      }]
    };

    const manifest = await buildRefreshPlan({ plan, trip, mode: "deep", root });

    assert.ok(manifest.calls.length > 2, "fixture must cover more than the direct route");
    for (const call of manifest.calls) {
      assert.doesNotThrow(() => assertProviderSearch(call));
      assert.equal(call.kind, "one-way");
      assert.equal(call.input.multi_city_json, undefined);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy route ideas default to trip airports instead of matching city words in labels", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  try {
    const trip = {
      name: "Legacy metadata fixture",
      tripType: "one-way",
      departureWindow: { start: "2026-10-04", end: "2026-10-04" },
      origin: { label: "Lisbon", airports: ["LIS"] },
      destination: { label: "Montreal", airports: ["YUL"] },
      alternateStarts: [],
      optionalStops: [],
      gatewayAirports: [],
      routeModes: { includeOptionalStopCombinations: false, includeGatewaySplit: false }
    };
    const plan = {
      id: "legacy-metadata-fixture",
      routeIdeas: [{
        id: "old-bangkok-route-name",
        label: "Old Bangkok route name",
        type: "direct-to-final",
        batches: []
      }]
    };

    const manifest = await buildRefreshPlan({ plan, trip, mode: "standard", root });

    assert.equal(manifest.calls.length, 1);
    assert.equal(manifest.calls[0].input.departure_id, "LIS");
    assert.equal(manifest.calls[0].input.arrival_id, "YUL");
    assert.equal(manifest.calls[0].routeIdeaId, "old-bangkok-route-name");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy saved batch names remain runnable without entering public batch discovery", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  try {
    const trip = {
      name: "Legacy batch fixture",
      tripType: "one-way",
      departureWindow: { start: "2026-10-04", end: "2026-10-04" },
      origin: { label: "Lisbon", airports: ["LIS"] },
      alternateStarts: [{ label: "Porto", airports: ["OPO"] }],
      destination: { label: "Montreal", airports: ["YUL"] },
      optionalStops: [],
      gatewayAirports: [],
      routeModes: { includeOptionalStopCombinations: false, includeGatewaySplit: false }
    };
    const plan = {
      id: "legacy-batch-fixture",
      routeIdeas: [{
        id: "old-alternate-start",
        label: "Older alternate-origin route",
        type: "direct-to-final",
        batches: ["bangkok-start"]
      }]
    };

    const manifest = await buildRefreshPlan({ plan, trip, mode: "standard", root });

    const legacyBatchCalls = manifest.calls.filter((call) => (
      call.refreshReasons.includes("route batch: bangkok-start")
    ));
    assert.ok(legacyBatchCalls.length > 0);
    assert.ok(legacyBatchCalls.every((call) => call.input.departure_id === "OPO"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy stopover ideas default to the trip stop airport instead of its display label", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  try {
    const trip = composedTrip();
    const plan = {
      id: "legacy-stopover-fixture",
      routeIdeas: [{
        id: "legacy-stopover",
        label: "Legacy overnight route",
        type: "stopover",
        stopover: { label: "Old stop name", nights: [1] },
        batches: []
      }]
    };

    const manifest = await buildRefreshPlan({ plan, trip, mode: "standard", root });

    assert.deepEqual(
      manifest.calls.map((call) => [call.input.departure_id, call.input.arrival_id]),
      [["LHR", "DUB"], ["DUB", "KEF"]]
    );
    assert.ok(manifest.calls.every((call) => call.routeIdeaId === "legacy-stopover"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy focus searches preserve an alternate origin across the full date window", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-plan-"));
  try {
    const trip = {
      name: "Legacy alternate-origin fixture",
      tripType: "one-way",
      departureWindow: { start: "2026-10-04", end: "2026-10-05" },
      origin: { label: "Lisbon", airports: ["LIS"] },
      alternateStarts: [{ label: "Porto", airports: ["OPO"] }],
      destination: { label: "Montreal", airports: ["YUL"] },
      optionalStops: [],
      gatewayAirports: [],
      routeModes: { includeOptionalStopCombinations: false, includeGatewaySplit: false }
    };
    const alternateFocus = buildRoutePlans(trip).find((route) => (
      route.startDate === "2026-10-04" && route.input.departure_id === "OPO"
    ));
    assert.ok(alternateFocus);
    const plan = {
      id: "legacy-alternate-origin-fixture",
      routeIdeas: [{
        id: "legacy-alternate-route",
        label: "Renamed alternate route",
        type: "direct-to-final",
        focusSearchIds: [alternateFocus.id],
        batches: []
      }]
    };

    const manifest = await buildRefreshPlan({ plan, trip, mode: "standard", root });

    assert.deepEqual(
      manifest.calls.map((call) => [call.input.departure_id, call.input.outbound_date]),
      [["OPO", "2026-10-04"], ["OPO", "2026-10-05"]]
    );
    assert.ok(manifest.calls.every((call) => call.routeIdeaId === "legacy-alternate-route"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
