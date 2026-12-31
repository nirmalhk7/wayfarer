import { distanceMeters, type Coordinates } from "../game/engine";

const FIX_WINDOW_MS = 10_000;
const ACTIVITY_WINDOW_MS = 15_000;
const WALK_WINDOW_MS = 50_000;
const VEHICLE_PAUSE_MS = 30_000;
const MAX_WALK_SPEED = 2.5;

type Fix = Coordinates & { timestamp: number; accuracy: number; speed: number | null };
type Activity = "walking" | "vehicle" | "stationary" | "unknown";
type MotionReport = { kind: Activity; time: number; elapsedDeadline: number };

function motionRemaining(report: MotionReport, now: number, elapsedNow: number) {
  return Math.min(report.time + ACTIVITY_WINDOW_MS - now, report.elapsedDeadline - elapsedNow);
}

export function createWalkingVisit() {
  let county: string | undefined;
  let anchor: Fix | undefined;
  let previous: Fix | undefined;
  let previousFixDeadline = 0;
  let vehicleUntil = 0;
  let latestActivity: MotionReport | undefined;
  let firstWalking: number | undefined;
  let marketUntil = 0;

  function clear() {
    county = undefined;
    anchor = undefined;
    previous = undefined;
    firstWalking = undefined;
    marketUntil = 0;
  }

  return {
    clear,
    activity(kind: Activity, time: number, now: number) {
      if (!Number.isFinite(time) || time > now || now - time >= ACTIVITY_WINDOW_MS
        || (latestActivity && time <= latestActivity.time)) return false;
      const prior = latestActivity;
      const elapsedNow = performance.now();
      latestActivity = { kind, time, elapsedDeadline: elapsedNow + ACTIVITY_WINDOW_MS - (now - time) };
      if (kind === "vehicle") vehicleUntil = elapsedNow + VEHICLE_PAUSE_MS;
      if (kind !== "walking") firstWalking = undefined;
      // A stop ends the walking stretch even if no GPS fix arrives during it.
      if (kind === "stationary") anchor = undefined;
      if (!prior || motionRemaining(prior, now, elapsedNow) <= 0 || kind === "vehicle" || kind === "unknown") {
        clear();
        return true;
      }
      return false;
    },
    observe(id: string | undefined, fix: Fix, now: number) {
      const { speed, accuracy, timestamp } = fix;
      const elapsedNow = performance.now();
      const previousTimestamp = previous ? previous.timestamp : -Infinity;
      const elapsed = timestamp - previousTimestamp;
      // Provider timestamps use wall time. Elapsed time keeps a clock rollback from extending a fix.
      const previousFixRemaining = Math.min(
        previousTimestamp + FIX_WINDOW_MS - now,
        previousFixDeadline - elapsedNow,
      );
      // Speed uses the interval between fixes. Walking continuity also needs timely delivery.
      const fastDisplacement = previous && elapsed > 0 && elapsed < FIX_WINDOW_MS
        && distanceMeters(previous, fix) - previous.accuracy - accuracy > MAX_WALK_SPEED * elapsed / 1000;
      if (fastDisplacement || (speed !== null && Number.isFinite(speed) && speed > MAX_WALK_SPEED)) {
        vehicleUntil = elapsedNow + VEHICLE_PAUSE_MS;
      }
      const activity = latestActivity;
      if (!id || speed === null || !Number.isFinite(speed) || speed < 0 || speed > MAX_WALK_SPEED
        || accuracy > 25 || now - timestamp >= FIX_WINDOW_MS || elapsedNow < vehicleUntil
        || !activity || motionRemaining(activity, now, elapsedNow) <= 0
        || (activity.kind !== "walking" && activity.kind !== "stationary")) {
        clear();
        return 0;
      }

      if (county !== id || !previous || previousFixRemaining <= 0) {
        clear();
        county = id;
      }

      if (activity.kind === "walking") {
        anchor ??= fix;
        if (previous && timestamp - anchor.timestamp > WALK_WINDOW_MS) {
          anchor = previous;
          firstWalking = undefined;
        }
        firstWalking ??= Math.max(anchor.timestamp, activity.time);
        const movement = distanceMeters(anchor, fix) - anchor.accuracy - accuracy;
        if (activity.time - firstWalking >= 12_000 && movement >= 12) {
          marketUntil = activity.time + 120_000;
        }
      }
      previous = fix;
      previousFixDeadline = elapsedNow + FIX_WINDOW_MS - (now - timestamp);
      return Math.min(marketUntil, timestamp + FIX_WINDOW_MS, now + motionRemaining(activity, now, elapsedNow));
    },

    suspend() {
      clear();
      latestActivity = undefined;
    },
  };
}
