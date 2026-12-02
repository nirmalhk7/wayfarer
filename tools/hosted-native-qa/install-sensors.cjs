const { readFileSync, writeFileSync } = require("node:fs");
const file = "mobile/node_modules/expo-location/build/Location.js";
let original = readFileSync(file, "utf8");
const methods = [
  "getCurrentPositionAsync", "watchPositionAsync", "getForegroundPermissionsAsync",
  "requestForegroundPermissionsAsync", "hasServicesEnabledAsync", "getMotionActivityPermissionsAsync",
  "requestMotionActivityPermissionsAsync", "watchMotionActivityAsync",
];
for (const method of methods) {
  const pattern = new RegExp("export async function " + method + "\\(");
  if (!pattern.test(original)) throw new Error("Unexpected Expo Location API for " + method);
  original = original.replace(pattern, "async function native_" + method + "(");
}
const fixture = readFileSync("tools/hosted-native-qa/sensors.js", "utf8");
writeFileSync(file, original + "\n" + fixture);
