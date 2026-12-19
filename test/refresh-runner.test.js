import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fliGoogleFlightsProvider } from "../src/providers/fli-google-flights.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { executeRefreshPlan } from "../src/refresh-runner.js";

test("refresh runner reports completed provider searches without dead legacy counters", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "flight-refresh-runner-"));
  const shim = path.join(root, "fli-shim.mjs");
  const cacheFile = path.join(root, "cache", "fixture.json");
  await writeFile(shim, `
let input = "";
process.stdin.on("data", (chunk) => input += chunk);
process.stdin.on("end", () => {
  const payload = JSON.parse(input);
  process.stdout.write(JSON.stringify({
    ok: true,
    currency: payload.currency,
    searchTimestamp: "2026-07-15T00:00:00Z",
    results: []
  }));
});
`);
  const provider = fliGoogleFlightsProvider;
  const search = provider.search.bind(provider);
  t.mock.method(provider, "search", (request, context) => search(request, {
    ...context, pythonPath: process.execPath, adapterArgs: [shim]
  }));
  try {
    const summary = await executeRefreshPlan({
      root,
      refreshPlan: {
        requestDelayMs: 0,
        calls: [{
          id: "one-way-lhr-syd-2026-09-25",
          input: {
            departure_id: "LHR",
            arrival_id: "SYD",
            outbound_date: "2026-09-25"
          },
          cache: { fresh: false },
          cacheFile
        }]
      },
      trip: { rules: { requestDelayMs: 0 } }
    });

    assert.equal(summary.completedProviderSearches, 1);
    assert.equal(summary.failedRuns, 0);
    assert.equal(summary.cacheHits, 0);
    assert.equal(Object.hasOwn(summary, "liveRuns"), false);
    assert.equal(Object.hasOwn(summary, "fliRuns"), false);
    assert.equal(JSON.parse(await readFile(cacheFile, "utf8")).ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
