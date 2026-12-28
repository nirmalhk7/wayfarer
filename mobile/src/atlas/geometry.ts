import { compassDirection, indexBoundary, nearestBoundaryPoint, type BoundaryIndex, type BoundaryRing, type CompassDirection } from "../game/compass";
import type { Coordinates } from "../game/engine";
import { matchBoundaryPort } from "../territories/subdivisions";

export const ATLAS_REVISION = "county2026-v1";
export const MAX_TILE_BYTES = 12_000_000;
export const PORT_ID = /^county:\d{5}$/;
export const TILE_ID = /^-?\d{1,3}_-?\d{1,2}$/;
const SCALE = 10_000_000;
const HALO = .25;
type Bounds = [number, number, number, number];
export type AtlasPort = { id: string; name: string };
type Geometry = { port: AtlasPort; limits: Bounds; polygons: BoundaryRing[][] };
export type AtlasTile = { limits: Bounds; ports: Geometry[] };
// Weak keys let the index go with the decoded tile when Live navigation moves away.
const decodedGeometry = new WeakMap<Geometry, BoundaryIndex | false | null>();

export function wrapLongitude(longitude: number): number {
  return longitude >= -180 && longitude < 180 ? longitude
    : ((longitude + 180) % 360 + 360) % 360 - 180;
}

export function tileKey(position: Coordinates) {
  return Math.floor(wrapLongitude(position.longitude)) + "_" + Math.min(89, Math.floor(position.latitude));
}

function decodeRing(encoded: string): Float64Array {
  let index = 0;
  function readDelta() {
    let chunk = encoded.charCodeAt(index++) - 63;
    let value = 0;
    let shift = 0;
    // Use bitwise accumulation for the first six 5-bit digits.
    while (chunk >= 0 && chunk <= 63 && shift < 30) {
      value |= (chunk & 31) << shift;
      if (chunk < 32) return (value >>> 1) ^ -(value & 1);
      chunk = encoded.charCodeAt(index++) - 63;
      shift += 5;
    }
    // The final two digits can exceed the width of bitwise arithmetic.
    if (!(chunk >= 0 && chunk <= 63)) throw new RangeError("Invalid boundary encoding");
    value += (chunk & 31) * 2 ** 30;
    if (chunk >= 32) {
      chunk = encoded.charCodeAt(index++) - 63;
      if (!(chunk >= 0 && chunk < 32)) throw new RangeError("Invalid boundary encoding");
      value += chunk * 2 ** 35;
    }
    return value % 2 ? -(value + 1) / 2 : value / 2;
  }
  let x = 0;
  let y = 0;
  // Most atlas deltas use at least two characters. Reserve whole point pairs.
  let ring = new Float64Array(2 * Math.ceil(encoded.length / 4));
  let length = 0;
  while (index < encoded.length) {
    if (length === ring.length) {
      // Even single-character deltas cannot exceed the remaining input length.
      const expanded = new Float64Array(length + (encoded.length - index));
      expanded.set(ring);
      ring = expanded;
    }
    x += readDelta();
    y += readDelta();
    if (Math.abs(x) > 181 * SCALE || Math.abs(y) > 91 * SCALE) throw new RangeError("Invalid boundary point");
    ring[length++] = x / SCALE;
    ring[length++] = y / SCALE;
  }
  if (length < 8 || ring[0] !== ring[length - 2] || ring[1] !== ring[length - 1]) {
    throw new RangeError("Invalid boundary ring");
  }
  return ring.subarray(0, length);
}

function bounds(value: unknown): value is Bounds {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite)
    && value[0] <= value[2] && value[1] <= value[3];
}

export function decodeTile(raw: string, key: string): AtlasTile {
  const value = JSON.parse(raw);
  const [x, y] = key.split("_").map(Number);
  const limits: Bounds = [x - HALO, y - HALO, x + 1 + HALO, y + 1 + HALO];
  if (!value || value.revision !== ATLAS_REVISION || value.tile !== key
    || !bounds(value.limits) || !limits.every((point, i) => point === value.limits[i]) || !Array.isArray(value.ports)) {
    throw new Error("Wrong port data version");
  }
  const seen = new Set<string>();
  const ports = value.ports.map((row: unknown): Geometry => {
    if (!Array.isArray(row) || row.length !== 4) throw new Error("Invalid port record");
    const [id, name, boundsValue, polygons] = row;
    if (typeof id !== "string" || !PORT_ID.test(id) || seen.has(id)
      || typeof name !== "string" || !name.trim() || !bounds(boundsValue)
      || !Array.isArray(polygons) || !polygons.length) throw new Error("Invalid port geometry");
    seen.add(id);
    return {
      port: { id, name }, limits: boundsValue,
      polygons: polygons.map((polygon: unknown) => {
        if (!Array.isArray(polygon) || !polygon.length) throw new Error("Invalid port polygon");
        return polygon.map((ring: unknown) => {
          if (typeof ring !== "string") throw new Error("Invalid boundary ring");
          return decodeRing(ring);
        });
      }),
    };
  });
  for (const geometry of ports) decodedGeometry.set(geometry, null);
  return { limits, ports };
}

export function resolvePort(tile: AtlasTile, position: Coordinates, radius: number) {
  const { latitude } = position;
  const longitude = wrapLongitude(position.longitude);
  const point = { latitude, longitude };
  // A query is valid only in this tile's core. The .25° halo prevents a
  // rounded clipping edge from becoming a confidence boundary.
  if (tileKey(point) !== (tile.limits[0] + HALO) + "_" + (tile.limits[1] + HALO)) {
    return { kind: "outside" } as const;
  }
  const match = matchBoundaryPort(tile.ports, point, radius, radius / 30_000,
    (geometry) => geometry.limits, (geometry) => geometry.polygons);
  if (match === undefined) return { kind: "border" } as const;
  return match ? { kind: "inside", port: match.port } as const : { kind: "outside" } as const;
}

export function nearbyPorts(tile: AtlasTile, position: Coordinates, currentId?: string) {
  const from = { ...position, longitude: wrapLongitude(position.longitude) };
  const [west, south, east, north] = tile.limits;
  const longitudeMargin = Math.min(from.longitude - west, east - from.longitude);
  const latitudeMargin = Math.min(from.latitude - south, north - from.latitude);
  const longitudeScale = Math.cos((Math.abs(from.latitude) + 1.5) * Math.PI / 180);
  const verifiedRange = 110_000 * Math.min(latitudeMargin, longitudeMargin * longitudeScale);
  const readings: (AtlasPort & { current?: boolean; direction?: CompassDirection })[] = [];
  for (const geometry of tile.ports) {
    const { port, polygons } = geometry;
    const current = port.id === currentId;
    if (current) {
      readings.push({ ...port, current });
      continue;
    }
    let index = decodedGeometry.get(geometry);
    // Scan once on-demand, and build the index if the Compass reuses the tile.
    if (index === null) decodedGeometry.set(geometry, false);
    else if (index === false) {
      index = indexBoundary(polygons);
      decodedGeometry.set(geometry, index);
    }
    const closest = nearestBoundaryPoint(from, polygons, tile.limits, index || undefined);
    if (!closest) continue;
    const direction = compassDirection(from, { ...closest, longitude: wrapLongitude(closest.longitude) });
    if (direction.meters < verifiedRange) readings.push({ ...port, direction });
  }
  return readings.sort((a, b) => Number(Boolean(b.current)) - Number(Boolean(a.current))
    || (a.direction?.meters ?? Infinity) - (b.direction?.meters ?? Infinity)
    || a.id.localeCompare(b.id)).slice(0, 12);
}
