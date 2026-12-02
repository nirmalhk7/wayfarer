import { distanceMeters, type Coordinates } from "./engine";

const radians = Math.PI / 180;
const directions = ["North", "Northeast", "East", "Southeast", "South", "Southwest", "West", "Northwest"];

export function placeName(name: string): string {
  // The pilot source appends these designations. Keep the source names in saved data.
  return name.replace(/\s+(?:CCD|County)$/u, "");
}

export function trueBearing(from: Coordinates, to: Coordinates): number {
  const a = from.latitude * radians;
  const b = to.latitude * radians;
  const longitudeDelta = (to.longitude - from.longitude) * radians;
  const y = Math.sin(longitudeDelta) * Math.cos(b);
  const x = Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(longitudeDelta);
  return (Math.atan2(y, x) / radians + 360) % 360;
}

type Point = [longitude: number, latitude: number];
// Atlas rings store alternating longitude and latitude in double precision.
export type BoundaryRing = Point[] | Float64Array;
type BoundaryLimits = readonly [west: number, south: number, east: number, north: number];

const SEGMENTS_PER_BLOCK = 32;
type Block = { start: number; end: number; west: number; east: number; south: number; north: number };
export type BoundaryIndex = ReadonlyMap<BoundaryRing, Block[]>;

/** Build once for the immutable rings of a decoded tile. Short rings are cheaper to scan. */
export function indexBoundary(polygons: BoundaryRing[][]): BoundaryIndex {
  const rings = new Map<BoundaryRing, Block[]>();
  for (const polygon of polygons) {
    for (const ring of polygon) {
      const packed = ring instanceof Float64Array;
      const pointCount = packed ? ring.length / 2 : ring.length;
      if (pointCount <= SEGMENTS_PER_BLOCK + 1) continue;
      const blocks: Block[] = [];
      for (let start = 1; start < pointCount; start += SEGMENTS_PER_BLOCK) {
        const end = Math.min(start + SEGMENTS_PER_BLOCK, pointCount);
        let west = packed ? ring[2 * (start - 1)] : ring[start - 1][0];
        let south = packed ? ring[2 * (start - 1) + 1] : ring[start - 1][1];
        let east = west;
        let north = south;
        for (let index = start; index < end; index++) {
          const longitude = packed ? ring[2 * index] : ring[index][0];
          const latitude = packed ? ring[2 * index + 1] : ring[index][1];
          west = Math.min(west, longitude);
          east = Math.max(east, longitude);
          south = Math.min(south, latitude);
          north = Math.max(north, latitude);
        }
        blocks.push({ start, end, west, east, south, north });
      }
      rings.set(ring, blocks);
    }
  }
  return rings;
}

export function nearestBoundaryPoint(from: Coordinates, polygons: BoundaryRing[][]): Coordinates;
export function nearestBoundaryPoint(from: Coordinates, polygons: Point[][][], include: (a: Point, b: Point) => boolean, index?: BoundaryIndex): Coordinates | undefined;
export function nearestBoundaryPoint(from: Coordinates, polygons: BoundaryRing[][], limits: BoundaryLimits, index?: BoundaryIndex): Coordinates | undefined;
export function nearestBoundaryPoint(from: Coordinates, polygons: BoundaryRing[][], filter?: ((a: Point, b: Point) => boolean) | BoundaryLimits, index?: BoundaryIndex) {
  const include = typeof filter === "function" ? filter : undefined;
  const limits = typeof filter === "function" ? undefined : filter;
  // A local latitude-adjusted plane determines the closest point on each short edge.
  // The displayed range and heading use the great circle to the winning point.
  const longitudeScale = Math.cos(from.latitude * radians);
  let longitude = from.longitude;
  let latitude = from.latitude;
  let best = Infinity;

  function scan(ring: BoundaryRing, start: number, end: number) {
    if (start >= end) return;
    const packed = ring instanceof Float64Array;
    let bLongitude = packed ? ring[2 * start - 2] : ring[start - 1][0];
    let bLatitude = packed ? ring[2 * start - 1] : ring[start - 1][1];
    for (let i = start; i < end; i++) {
      const aLongitude = bLongitude;
      const aLatitude = bLatitude;
      bLongitude = packed ? ring[2 * i] : ring[i][0];
      bLatitude = packed ? ring[2 * i + 1] : ring[i][1];
      if (!packed && include && !include(ring[i - 1], ring[i])) continue;
      if (limits && ((aLongitude === bLongitude && (aLongitude === limits[0] || aLongitude === limits[2]))
        || (aLatitude === bLatitude && (aLatitude === limits[1] || aLatitude === limits[3])))) continue;
      const dx = (bLongitude - aLongitude) * longitudeScale;
      const dy = bLatitude - aLatitude;
      const x = (from.longitude - aLongitude) * longitudeScale;
      const y = from.latitude - aLatitude;
      const length2 = dx * dx + dy * dy;
      const fraction = length2 ? Math.max(0, Math.min(1, (x * dx + y * dy) / length2)) : 0;
      const distance2 = (x - fraction * dx) ** 2 + (y - fraction * dy) ** 2;
      if (distance2 < best) {
        best = distance2;
        latitude = aLatitude + fraction * dy;
        longitude = aLongitude + fraction * (bLongitude - aLongitude);
      }
    }
  }

  for (const polygon of polygons) {
    for (const ring of polygon) {
      const blocks = index?.get(ring);
      if (!blocks) {
        scan(ring, 1, ring instanceof Float64Array ? ring.length / 2 : ring.length);
        continue;
      }
      for (const { start, end, west, east, south, north } of blocks) {
        // Distance to the enclosing box bounds every segment in the block.
        // Leave room for rounding and visit ties in the original segment order.
        const x = Math.max(west - from.longitude, from.longitude - east, 0) * longitudeScale;
        const y = Math.max(south - from.latitude, from.latitude - north, 0);
        if (x * x + y * y <= best + 1e-9) scan(ring, start, end);
      }
    }
  }
  if (best < Infinity) return { latitude, longitude };
  if (!filter) throw new RangeError("A port boundary must have a segment");
}

export type CompassDirection = { meters: number; bearing: number | null };

export function compassDirection(from: Coordinates, to: Coordinates): CompassDirection {
  const meters = distanceMeters(from, to);
  return { meters, bearing: meters >= 1 ? trueBearing(from, to) : null };
}

export function compassDistance(meters: number): string {
  return meters < 1 ? "Less than 1 m"
    : meters < 1_000 ? Math.round(meters) + " m" : (meters / 1_000).toFixed(1) + " km";
}

export function compassRange({ meters, bearing }: CompassDirection): string {
  const distance = compassDistance(meters);
  if (bearing === null) return distance;
  const sector = directions[Math.round(bearing / 45) % directions.length];
  return distance + " · " + sector + " " + (Math.round(bearing) % 360) + "° true";
}
