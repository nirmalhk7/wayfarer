import { parseArgs } from "node:util";
import { compareEconomies, DEFAULT_SEED, DEFAULT_TURNS } from "./simulation.mjs";

const usage = `Usage: npm run sim:economy -- [--seed TEXT] [--turns N] [--no-shocks] [--json]

Compare baseline and tuned Wayfarer game economies. Outputs use fictional credits.
  --seed TEXT   Deterministic scenario seed (default: ${DEFAULT_SEED})
  --turns N     Turns per market and policy, 1–100000 (default: ${DEFAULT_TURNS})
  --no-shocks   Disable temporary tuned market shocks
  --json        Print the full report as JSON (use npm --silent for machine-readable output)
  --help        Show this message
`;

function textReport(report) {
  const percent = (share) => `${(100 * share).toFixed(1)}%`;
  const portNames = new Map(report.ports.map(({ id, name }) => [id, `${name} (${id.slice(7)})`]));
  console.log(report.label);
  console.log(`Seed ${JSON.stringify(report.seed)} | ${report.ports.length} county ports | ${report.turnsPerRun} turns per run | shocks ${report.shocks ? "on" : "off"}`);
  console.log(`SHA-256 ${report.fingerprint}`);
  for (const run of report.runs) {
    const { tripVolume, winningLegCredits } = run.concentration;
    console.log(`\n${run.variant} / ${run.policy}`);
    console.log(`  ${run.completedTrips} trips (${run.loadedTrips} loaded, ${run.emptyTrips} empty, ${run.profitableTrips} profitable), ${run.idleTurns} idle turns`);
    console.log(`  ${run.netCredits} net credits after ${run.transportCredits} in fees across ${run.usedRoutes} routes (${run.profitableRoutes} net profitable)`);
    console.log(`  Top five route shares: ${percent(tripVolume.topFiveShare)} of trips, ${percent(winningLegCredits.topFiveShare)} of winning-leg credits (HHI ${winningLegCredits.hhi.toFixed(4)})`);
    for (const route of run.topProfitableRoutes.slice(0, 3)) {
      console.log(`  ${portNames.get(route.from)} → ${portNames.get(route.to)}: ${route.netCredits} net credits in ${route.trips} trips, ${route.kilometers} km`);
    }
  }
  for (const { policy, tunedMinusBaseline: delta } of report.comparison) {
    console.log(`\n${policy} tuned minus baseline: ${delta.netCredits} net credits, ${delta.profitableTrips} profitable trips, ${delta.profitableRoutes} profitable routes`);
  }
  for (const loop of report.loops) {
    console.log(`\n${loop.variant} round trips: ${loop.sustainedProbes}/${loop.orderedProbes} profitable on all ${loop.cyclesPerProbe} cycles, longest streak ${loop.longestWinningStreak}`);
    const strongest = loop.strongestProbes[0];
    if (strongest) {
      console.log(`  ${portNames.get(strongest.from)} ↔ ${portNames.get(strongest.via)} at tick ${strongest.startTick}, net per cycle: ${strongest.cycleNetCredits.join(", ")}`);
    }
  }
}

try {
  const { values } = parseArgs({
    options: {
      seed: { type: "string" },
      turns: { type: "string" },
      "no-shocks": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage.trimEnd());
  } else {
    if (values.turns !== undefined && !/^\d+$/.test(values.turns)) {
      throw new RangeError("Turns must be an integer between 1 and 100000");
    }
    const report = compareEconomies({
      seed: values.seed,
      turns: values.turns === undefined ? undefined : Number(values.turns),
      shocks: !values["no-shocks"],
    });
    if (values.json) console.log(JSON.stringify(report, null, 2));
    else textReport(report);
  }
} catch (error) {
  console.error(`Economy simulation: ${error.message}`);
  process.exitCode = 1;
}
