import { afterEach, expect, test } from "@jest/globals";
import { File, Paths } from "expo-file-system";

import { readVehicleCooldown, writeVehicleCooldown } from "../src/location/vehicleCooldown";

const now = 9_000_000;
const file = new File(Paths.document, "live-vehicle-cooldown.v1");

afterEach(() => {
  if (file.exists) file.delete();
});

test("an old save has no cooldown marker", () => {
  expect(readVehicleCooldown(now)).toBe(0);
  expect(file.exists).toBe(false);
});

test("a valid marker preserves its remaining cooldown and is removed at expiry", () => {
  writeVehicleCooldown(now + 12_000);
  expect(readVehicleCooldown(now)).toBe(now + 12_000);
  expect(readVehicleCooldown(now + 12_000)).toBe(0);
  expect(file.exists).toBe(false);
});

test.each([`${now + 600_000}\n`, String(now + 10_000), "invalid"])("bounds and normalizes a suspect marker %j", (raw) => {
  file.write(raw);
  expect(readVehicleCooldown(now)).toBe(now + 30_000);
  expect(readVehicleCooldown(now + 10_000)).toBe(now + 30_000);
  expect(readVehicleCooldown(now + 30_000)).toBe(0);
});
