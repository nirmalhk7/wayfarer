import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { countyPorts, createWorld, FIRST_SHOCK_TICK, newMerchant, planLeg, routeBetween, settleLeg } from "./market.mjs";
import { compareEconomies, probeRoundTrip } from "./simulation.mjs";

function quote(commodityId, ask, stock = 24) {
  return { commodityId, ask, bid: Math.floor(ask * .76), stock };
}

const loopPorts = [
  { ...countyPorts.find(({ id }) => id === "county:06075"),
    market: [quote("ion_fuel", 40), quote("nutrient_gel", 130)] },
  { ...countyPorts.find(({ id }) => id === "county:06081"),
    market: [quote("ion_fuel", 130), quote("nutrient_gel", 40)] },
];

test("round-trip probe detects the infinite refill regression and exhausts persistent stock", () => {
  const options = { variant: "baseline", seed: "regression", ports: loopPorts };
  const [a, b] = loopPorts;
  const outward = routeBetween(a, b);
  const inbound = routeBetween(b, a);
  const world = createWorld(options);
  const result = probeRoundTrip(world, outward, inbound);
  assert.equal(result.cycleNetCredits.length, 12);
  assert.equal(result.longestWinningStreak, 3);
  assert.equal(result.sustained, false);
  assert.equal(result.cycleNetCredits.at(-1), -outward.fee - inbound.fee);
  assert.equal(world.markets.get(a.id).market[0].stock, 0);
  assert.equal(world.markets.get(b.id).market[1].stock, 0);

  // A faulty per-leg reload restores prices and inventory, so the same pair prints credits indefinitely.
  const resetMarkets = createWorld(options);
  resetMarkets.advance = () => {
    for (const [portId, port] of createWorld(options).markets) resetMarkets.markets.set(portId, port);
  };
  const regression = probeRoundTrip(resetMarkets, outward, inbound);
  assert.equal(regression.longestWinningStreak, 12);
  assert.equal(regression.sustained, true);
});

test("planning reserves the transport fee and respects source stock, cargo, cash and buyer space", () => {
  const world = createWorld({ variant: "baseline", seed: "limits", ports: loopPorts });
  const route = routeBetween(...loopPorts);
  const [source] = world.markets.get(route.from).market;
  const [buyer] = world.markets.get(route.to).market;
  const player = newMerchant();

  assert.equal(planLeg(world, route, player).quantity, player.cargoCapacity);
  source.stock = 5;
  assert.equal(planLeg(world, route, player).quantity, 5);
  const budget = { ...player, credits: route.fee + source.ask * 4 - 1 };
  assert.equal(planLeg(world, route, budget).quantity, 3);
  assert.equal(planLeg(world, route, { ...player, credits: route.fee - 1 }), null);
  buyer.capacity = buyer.stock + 2;
  const plan = planLeg(world, route, budget);
  assert.equal(plan.quantity, 2);

  const settled = settleLeg(world, plan, budget);
  assert.equal(settled.credits - budget.credits, plan.margin);
  assert.deepEqual(settled.cargo, {});
  assert.equal(world.markets.get(route.from).market[0].stock, 3);
  assert.equal(world.markets.get(route.to).market[0].stock, buyer.capacity);
  assert.equal(planLeg(world, route, player).quantity, 0);
});

test("seeded shocks temporarily move tuned quotes and leave quiet and baseline markets alone", () => {
  const options = { variant: "tuned", seed: "shock-test" };
  const active = createWorld(options);
  const quiet = createWorld({ ...options, shocks: false });
  const baseline = createWorld({ ...options, variant: "baseline" });
  assert.equal(active.advance(FIRST_SHOCK_TICK - 1), null);
  const shock = active.advance(FIRST_SHOCK_TICK);
  assert.equal(shock.start, FIRST_SHOCK_TICK);
  assert.equal(quiet.advance(FIRST_SHOCK_TICK), null);
  assert.equal(baseline.advance(FIRST_SHOCK_TICK), null);
  const port = countyPorts.find(({ region }) => region === shock.region);
  const reference = (world) => world.markets.get(port.id).market
    .find(({ commodityId }) => commodityId === shock.commodity).referenceAsk;
  assert.ok(reference(active) > reference(quiet));
  for (let tick = shock.start + 1; tick <= shock.end; tick += 1) active.advance(tick);
  assert.equal(reference(active), reference(quiet));
});

test("CLI emits a deterministic, labeled comparison with portfolio and loop diagnostics", () => {
  const command = [
    "--experimental-strip-types", "tools/economy/cli.mjs", "--seed", "replay", "--turns", "120", "--json",
  ];
  const output = () => execFileSync(process.execPath, command, { encoding: "utf8" });
  const raw = output();
  assert.equal(output(), raw);
  const report = JSON.parse(raw);
  assert.match(report.label, /game simulation.*fictional credits/i);
  assert.match(report.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(report.ports.length, new Set(report.ports.map(({ id }) => id)).size);
  assert.deepEqual(report.runs.map(({ variant, policy }) => [variant, policy]), [
    ["baseline", "greedy"], ["baseline", "diversified"], ["tuned", "greedy"], ["tuned", "diversified"],
  ]);
  for (const run of report.runs) {
    assert.equal(run.completedTrips + run.idleTurns, report.turnsPerRun);
    assert.equal(run.loadedTrips + run.emptyTrips, run.completedTrips);
    assert.ok(run.transportCredits > 0);
    assert.ok(run.topProfitableRoutes.every(({ netCredits }) => netCredits > 0));
    assert.ok(run.concentration.tripVolume.hhi > 0 && run.concentration.tripVolume.hhi <= 1);
  }
  assert.equal(report.loops[0].orderedProbes, report.ports.length * (report.ports.length - 1));
  assert.equal(report.loops[1].orderedProbes, report.loops[0].orderedProbes * 2);
  assert.equal(report.loops[1].sustainedProbes, 0);
  assert.ok(report.loops[1].longestWinningStreak < report.loops[0].longestWinningStreak);
  const quiet = compareEconomies({ seed: "replay", turns: 120, shocks: false });
  assert.equal(quiet.loops[1].orderedProbes, report.loops[0].orderedProbes);
  assert.ok(quiet.runs.every(({ shockEvents }) => shockEvents.length === 0));
  assert.notEqual(quiet.fingerprint, report.fingerprint);
});
