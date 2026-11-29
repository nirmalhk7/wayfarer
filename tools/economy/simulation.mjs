import { createHash } from "node:crypto";
import { countyPorts, createWorld, draw, FIRST_SHOCK_TICK, newMerchant, planLeg, routeBetween, settleLeg } from "./market.mjs";

export const DEFAULT_SEED = "wayfarer-economy-v1";
export const DEFAULT_TURNS = 6_000;
const MERCHANT_TURNS = 24;
const LOOP_CYCLES = 12;
const REPORT_LIMIT = 8;
const POLICIES = ["greedy", "diversified"];
const VARIANTS = ["baseline", "tuned"];

function routesFor(ports) {
  return new Map(ports.map((port) => [port.id, ports
    .filter(({ id }) => id !== port.id)
    .map((destination) => routeBetween(port, destination))
    .sort((a, b) => a.kilometers - b.kilometers)]));
}

function chooseLeg(world, routes, player, policy, seed, tick) {
  const affordable = routes.map((route) => planLeg(world, route, player)).filter(Boolean);
  const profitable = affordable.filter(({ margin }) => margin > 0).sort((a, b) => b.margin - a.margin);
  if (policy === "greedy" && profitable.length) return profitable[0];
  const eligible = profitable.length ? profitable.slice(0, 4) : affordable.slice(0, 6);
  return eligible[Math.floor(draw(seed, "route", tick) * eligible.length)] ?? null;
}

function recordRoute(routes, plan, net) {
  const key = `${plan.from}/${plan.to}`;
  let totals = routes.get(key);
  if (!totals) {
    totals = { from: plan.from, to: plan.to, kilometers: Math.round(plan.kilometers), fee: plan.fee,
      trips: 0, loadedTrips: 0, units: 0, netCredits: 0, winningCredits: 0, cargoUnits: {} };
    routes.set(key, totals);
  }
  totals.trips += 1;
  totals.netCredits += net;
  totals.winningCredits += Math.max(0, net);
  if (plan.quantity) {
    totals.loadedTrips += 1;
    totals.units += plan.quantity;
    totals.cargoUnits[plan.commodityId] = (totals.cargoUnits[plan.commodityId] ?? 0) + plan.quantity;
  }
}

function concentration(values) {
  const ranked = values.filter((value) => value > 0).sort((a, b) => b - a);
  const total = ranked.reduce((sum, value) => sum + value, 0);
  if (!total) return { topOneShare: 0, topFiveShare: 0, hhi: 0 };
  const shares = ranked.map((value) => value / total);
  return {
    topOneShare: shares[0],
    topFiveShare: shares.slice(0, 5).reduce((sum, share) => sum + share, 0),
    hhi: shares.reduce((sum, share) => sum + share ** 2, 0),
  };
}

function runMarket(options, routes, policy) {
  const { seed, turns } = options;
  const world = createWorld(options);
  const portIds = [...routes.keys()];
  const usedRoutes = new Map();
  const shockEvents = [];
  let completedTrips = 0;
  let profitableTrips = 0;
  let loadedTrips = 0;
  let netCredits = 0;
  let transportCredits = 0;
  let player;
  let location;
  for (let tick = 0; tick < turns; tick += 1) {
    if (tick % MERCHANT_TURNS === 0) {
      player = newMerchant();
      location = portIds[Math.floor(draw(seed, "start", tick) * portIds.length)];
    }
    const shock = world.advance(tick);
    if (shock) shockEvents.push(shock);
    const plan = chooseLeg(world, routes.get(location), player, policy, seed, tick);
    if (!plan) continue;
    const before = player.credits;
    player = settleLeg(world, plan, player);
    const net = player.credits - before;
    location = plan.to;
    completedTrips += 1;
    profitableTrips += Number(net > 0);
    loadedTrips += Number(plan.quantity > 0);
    netCredits += net;
    transportCredits += plan.fee;
    recordRoute(usedRoutes, plan, net);
  }
  const routeTotals = [...usedRoutes.values()];
  const profitableRoutes = routeTotals.filter((route) => route.netCredits > 0)
    .sort((a, b) => b.netCredits - a.netCredits);
  return {
    variant: options.variant, policy, completedTrips, idleTurns: turns - completedTrips, profitableTrips,
    loadedTrips, emptyTrips: completedTrips - loadedTrips, netCredits, transportCredits,
    usedRoutes: usedRoutes.size,
    profitableRoutes: profitableRoutes.length,
    concentration: {
      tripVolume: concentration(routeTotals.map((route) => route.trips)),
      winningLegCredits: concentration(routeTotals.map((route) => route.winningCredits)),
    },
    topProfitableRoutes: profitableRoutes.slice(0, REPORT_LIMIT),
    shockEvents,
  };
}

export function probeRoundTrip(world, outbound, inbound, { startTick = 0, cycles = LOOP_CYCLES } = {}) {
  let player = newMerchant();
  const cycleNetCredits = [];
  let streak = 0;
  let longestWinningStreak = 0;
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const tick = startTick + cycle * 2;
    const creditsBefore = player.credits;
    world.advance(tick);
    const outward = planLeg(world, outbound, player);
    if (!outward) break;
    player = settleLeg(world, outward, player);
    world.advance(tick + 1);
    const homeward = planLeg(world, inbound, player);
    if (!homeward) break;
    player = settleLeg(world, homeward, player);
    const net = player.credits - creditsBefore;
    cycleNetCredits.push(net);
    streak = net > 0 ? streak + 1 : 0;
    longestWinningStreak = Math.max(streak, longestWinningStreak);
  }
  return {
    cycleNetCredits,
    longestWinningStreak,
    sustained: cycleNetCredits.length === cycles && longestWinningStreak === cycles,
  };
}

function scanLoops(options, routes) {
  const ports = new Map(countyPorts.map((port) => [port.id, port]));
  const startTicks = options.variant === "tuned" && options.shocks ? [0, FIRST_SHOCK_TICK] : [0];
  const probes = [];
  let orderedProbes = 0;
  for (const legs of routes.values()) {
    for (const out of legs) {
      const pair = [ports.get(out.from), ports.get(out.to)];
      const back = routeBetween(pair[1], pair[0]);
      for (const startTick of startTicks) {
        const world = createWorld({ ...options, ports: pair });
        const result = probeRoundTrip(world, out, back, { startTick });
        orderedProbes += 1;
        if (result.longestWinningStreak) probes.push({ from: out.from, via: out.to, startTick, ...result });
      }
    }
  }
  const total = (probe) => probe.cycleNetCredits.reduce((sum, net) => sum + net, 0);
  probes.sort((a, b) => b.longestWinningStreak - a.longestWinningStreak || total(b) - total(a));
  return {
    variant: options.variant, orderedProbes, startTicks, cyclesPerProbe: LOOP_CYCLES,
    probesWithWinningCycles: probes.length,
    sustainedProbes: probes.filter(({ sustained }) => sustained).length,
    longestWinningStreak: probes[0]?.longestWinningStreak ?? 0,
    strongestProbes: probes.slice(0, REPORT_LIMIT),
  };
}

export function compareEconomies({ seed = DEFAULT_SEED, turns = DEFAULT_TURNS, shocks = true } = {}) {
  if (typeof seed !== "string" || !seed.trim()) throw new RangeError("Seed must be nonempty");
  if (!Number.isSafeInteger(turns) || turns < 1 || turns > 100_000) {
    throw new RangeError("Turns must be an integer between 1 and 100000");
  }
  const routes = routesFor(countyPorts);
  const options = { seed, turns, shocks };
  const runs = VARIANTS.flatMap((variant) => POLICIES.map((policy) => runMarket({ ...options, variant }, routes, policy)));
  const loops = VARIANTS.map((variant) => scanLoops({ ...options, variant }, routes));
  const comparison = POLICIES.map((policy) => {
    const [baseline, tuned] = runs.filter((run) => run.policy === policy);
    return {
      policy,
      tunedMinusBaseline: {
        netCredits: tuned.netCredits - baseline.netCredits,
        profitableTrips: tuned.profitableTrips - baseline.profitableTrips,
        profitableRoutes: tuned.profitableRoutes - baseline.profitableRoutes,
        winningLegCreditHhi: tuned.concentration.winningLegCredits.hhi - baseline.concentration.winningLegCredits.hhi,
      },
    };
  });
  const report = {
    label: "Wayfarer game simulation (fictional credits)",
    modelVersion: 1,
    seed, turnsPerRun: turns, shocks, turnsPerMerchant: MERCHANT_TURNS,
    startingCredits: newMerchant().credits, cargoCapacity: newMerchant().cargoCapacity,
    ports: countyPorts.map(({ id, name, region }) => ({ id, name, region })),
    runs, comparison, loops,
  };
  return { ...report, fingerprint: createHash("sha256").update(JSON.stringify(report)).digest("hex") };
}
