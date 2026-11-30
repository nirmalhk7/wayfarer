import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { decodeTile, nearbyPorts, resolvePort, tileKey } from "../mobile/src/atlas/geometry.ts";
import { createCountyCampaign, createCountyPort } from "../mobile/src/game/countyCampaign.ts";
import { decodeGameState, encodeGameState } from "../mobile/src/persistence.ts";

const root = process.argv[2];
assert.ok(root, "Pass the compiled county2026-v2 atlas directory");
const points = [
  [37.5585, -122.2711], [37.7599, -122.4384], [37.708333, -122.45],
  [45.64, -122.60], [45.53, -122.67], [51.95, 179.77], [51.249, -179.225],
  [21.3069, -157.8583], [38.9072, -77.0369], [40.7128, -74.0060],
  [29.7604, -95.3698], [41.8781, -87.6298],
];
const data = points.map(([latitude, longitude]) => {
  const position = { latitude, longitude };
  const key = tileKey(position);
  const raw = gunzipSync(readFileSync(join(root, "tiles", key + ".json.gz"))).toString();
  return { position, key, raw, tile: decodeTile(raw, key) };
});
const counties = JSON.parse(readFileSync(join(root, "counties.json"), "utf8"));
const ports = counties.ports.map(({ id, name }) => createCountyPort({ id, name }));
const ids = ports.map(({ id }) => id);
const save = encodeGameState({ ...createCountyCampaign(), ports, discoveredPortIds: ids, revealedMarketIds: ids });

function report(label, warmups, count, operation) {
  for (let i = 0; i < warmups; i++) operation(i);
  const times = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    operation(i);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(label, { count, medianMs: times[Math.floor(count / 2)], p95Ms: times[Math.ceil(count * .95) - 1] });
}

function compass({ tile, position }) {
  const result = resolvePort(tile, position, 40);
  return nearbyPorts(tile, position, result.kind === "inside" ? result.port.id : undefined);
}

if (process.argv.includes("--outputs")) {
  console.log(JSON.stringify(data.map(({ tile, position }) => {
    const rows = [];
    for (let y = -5; y <= 5; y++) {
      for (let x = -5; x <= 5; x++) {
        const point = { latitude: position.latitude + y * .007, longitude: position.longitude + x * .007 };
        rows.push([resolvePort(tile, point, 40), compass({ tile, position: point })]);
      }
    }
    return rows;
  })));
} else {
  report("Live lookup + Compass, 12 fixes on decoded Census tiles", 15, 120, () => data.forEach(compass));
  report("Live first fix + Compass, decoded from verified text", 12, 120, (i) => {
    const row = data[i % data.length];
    compass({ ...row, tile: decodeTile(row.raw, row.key) });
  });
  report("Offline save restore, all 3,144 counties visited", 12, 72, () => {
    assert.equal(decodeGameState(save, "county-live")?.ports.length, 3144);
  });
}
