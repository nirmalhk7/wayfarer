import { File, Paths } from "expo-file-system";

const qaGranted = { granted: true, status: "granted", canAskAgain: true, expires: "never" };
const qaInput = new File(Paths.document, "wayfarer-qa-sensors.json");

function qaRead() {
  return JSON.parse(qaInput.textSync());
}
function qaPosition(input) {
  const elapsed = Math.max(0, Date.now() - input.start);
  const walk = input.activity === "walking";
  return {
    timestamp: Date.now(),
    coords: { latitude: input.lat + (walk ? Math.min(elapsed, 70000) * 0.000000014 : 0),
      longitude: input.lon, accuracy: 4, altitude: null, altitudeAccuracy: null, heading: null,
      speed: walk ? 1.55 : input.activity === "automotive" ? 22 : 0 },
  };
}
function qaWatch(deliver) {
  const id = setInterval(() => {
    let input;
    try { input = qaRead(); } catch { return; }
    deliver(input);
  }, 1000);
  return { remove() { clearInterval(id); } };
}

export async function getCurrentPositionAsync() { return qaPosition(qaRead()); }
export async function watchPositionAsync(_options, callback) { return qaWatch((input) => callback(qaPosition(input))); }
export async function getForegroundPermissionsAsync() { return qaGranted; }
export async function requestForegroundPermissionsAsync() { return qaGranted; }
export async function hasServicesEnabledAsync() { return true; }
export async function getMotionActivityPermissionsAsync() { return qaGranted; }
export async function requestMotionActivityPermissionsAsync() { return qaGranted; }
export async function watchMotionActivityAsync(callback) {
  return qaWatch((input) => {
    const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
      .map((kind) => [kind, { detected: kind === input.activity, confidence: kind === input.activity ? 2 : 0 }]));
    callback({ timestamp: Date.now(), activities });
  });
}
