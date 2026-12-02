import { File, Paths } from "expo-file-system";

import { VEHICLE_PAUSE_MS } from "./walkingVisit";

function cooldownFile() {
  return new File(Paths.document, "live-vehicle-cooldown.v1");
}

export function writeVehicleCooldown(until: number) {
  // Write in the vehicle callback before yielding. The newline detects a partial write.
  try { cooldownFile().write(`${until}\n`); } catch { /* The current session still enforces the pause. */ }
}

export function readVehicleCooldown(now: number) {
  const limit = now + VEHICLE_PAUSE_MS;
  try {
    const file = cooldownFile();
    if (!file.exists) return 0;
    const raw = file.textSync();
    const parsed = Number(raw);
    // A partial write or backwards clock change can only impose one full pause.
    const valid = Number.isSafeInteger(parsed) && parsed > 0 && raw === `${parsed}\n`;
    const until = valid ? Math.min(parsed, limit) : limit;
    if (until <= now) {
      try { file.delete(); } catch { /* The expired marker is safe to ignore. */ }
      return 0;
    }
    if (raw !== `${until}\n`) writeVehicleCooldown(until);
    return until;
  } catch {
    return limit;
  }
}
