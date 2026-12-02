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

const SEGMENTS_PER_BLOCK = 32;
type Block = { start: number; end: number; west: number; east: number; south: number; north: number };
export type BoundaryIndex = ReadonlyMap<Point[], Block[]>;

/** Build once for the immutable rings of a decoded tile. Short rings are cheaper to scan. */
export function indexBoundary(polygons: Point[][][]): BoundaryIndex {
  const rings = new Map<Point[], Block[]>();
  for (const polygon of polygons) {
    for (const ring of polygon) {
      if (ring.length <= SEGMENTS_PER_BLOCK + 1) continue;
      const blocks: Block[] = [];
      for (let start = 1; start < ring.length; start += SEGMENTS_PER_BLOCK) {
        const end = Math.min(start + SEGMENTS_PER_BLOCK, ring.length);
        let [west, south] = ring[start - 1];
        let east = west;
        let north = south;
        for (let index = start; index < end; index++) {
          const [longitude, latitude] = ring[index];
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

export function nearestBoundaryPoint(from: Coordinates, polygons: Point[][][]): Coordinates;
export function nearestBoundaryPoint(from: Coordinates, polygons: Point[][][], include: (a: Point, b: Point) => boolean, index?: BoundaryIndex): Coordinates | undefined;
export function nearestBoundaryPoint(from: Coordinates, polygons: Point[][][], include?: (a: Point, b: Point) => boolean, index?: BoundaryIndex) {
  // A local latitude-adjusted plane determines the closest point on each short edge.
  // The displayed range and heading use the great circle to the winning point.
  const longitudeScale = Math.cos(from.latitude * radians);
  let nearest: Coordinates | undefined;
  let best = Infinity;

  function scan(ring: Point[], start: number, end: number) {
    for (let i = start; i < end; i++) {
      const a = ring[i - 1];
      const b = ring[i];
      if (include && !include(a, b)) continue;
      const aLongitude = a[0];
      const aLatitude = a[1];
      const bLongitude = b[0];
      const bLatitude = b[1];
      const dx = (bLongitude - aLongitude) * longitudeScale;
      const dy = bLatitude - aLatitude;
      const x = (from.longitude - aLongitude) * longitudeScale;
      const y = from.latitude - aLatitude;
      const length2 = dx * dx + dy * dy;
      const fraction = length2 ? Math.max(0, Math.min(1, (x * dx + y * dy) / length2)) : 0;
      const distance2 = (x - fraction * dx) ** 2 + (y - fraction * dy) ** 2;
      if (distance2 < best) {
        best = distance2;
        nearest = {
          latitude: aLatitude + fraction * (bLatitude - aLatitude),
          longitude: aLongitude + fraction * (bLongitude - aLongitude),
        };
      }
    }
  }

  for (const polygon of polygons) {
    for (const ring of polygon) {
      const blocks = index?.get(ring);
      if (!blocks) {
        scan(ring, 1, ring.length);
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
  if (!nearest && !include) throw new RangeError("A port boundary must have a segment");
  return nearest;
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
