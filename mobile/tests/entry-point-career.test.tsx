
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import * as FileSystem from "expo-file-system/legacy";
import { File, Paths } from "expo-file-system";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { registerRootComponent } from "expo";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import { AccessibilityInfo, Animated, AppState, Linking, Share } from "react-native";

import "../index";
import { TrainingTestApp } from "../App";
import { resolveLiveContact, type LiveContactChoice } from "../src/game/liveEncounters";
import { createCountyCampaign, createCountyPort, recordCountyVisit } from "../src/game/countyCampaign";
import { createGame, type MarketQuote, type PlayerState, type TradeReceipt } from "../src/game/engine";
import { decodeGameState, encodeGameState, LEGACY_STORAGE_KEY, LIVE_RESET_MARKER, COUNTY_LIVE_STORAGE_KEY, storageKeyForMode } from "../src/persistence";
import { createDockingCoordinator } from "../src/ui/dockingCoordinator";
import { DOCKING_SESSION_STORAGE_KEY, persistDockingCoordinator } from "../src/ui/dockingSessionStore";

jest.mock("@react-native-async-storage/async-storage", () =>
  jest.requireActual("@react-native-async-storage/async-storage/jest/async-storage-mock"),
);
jest.mock("react-native-safe-area-context", () =>
  jest.requireActual<{ default: unknown }>("react-native-safe-area-context/jest/mock").default,
);
jest.mock("../src/atlas/download", () => jest.requireActual<typeof import("./atlas-fixture")>("./atlas-fixture").atlasFixture());
jest.mock("expo-file-system/legacy", () => ({
  bundleDirectory: "asset:///",
  documentDirectory: "file:///test/",
  readAsStringAsync: jest.fn(),
}));
jest.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  randomUUID: jest.requireActual<typeof import("node:crypto")>("node:crypto").randomUUID,
  getRandomBytesAsync: async (length: number) =>
    jest.requireActual<typeof import("node:crypto")>("node:crypto").randomBytes(length),
  digestStringAsync: async (_algorithm: unknown, value: string) =>
    jest.requireActual<typeof import("./atlas-fixture")>("./atlas-fixture").sha256(value),
}));
const downloaded = jest.requireMock("../src/atlas/download") as ReturnType<typeof import("./atlas-fixture")["atlasFixture"]>;

jest.mock("expo", () => ({ ...jest.requireActual<typeof import("expo")>("expo"), registerRootComponent: jest.fn() }));
const mockMotionGrant = { status: "granted", granted: true, canAskAgain: true, expires: "never" } as const;
jest.mock("expo-location", () => ({
  requestForegroundPermissionsAsync: jest.fn(async () => ({ status: "denied" })),
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  getBackgroundPermissionsAsync: jest.fn(async () => ({ status: "granted" })),
  hasServicesEnabledAsync: jest.fn(async () => true),
  hasStartedGeofencingAsync: jest.fn(async () => false),
  hasStartedLocationUpdatesAsync: jest.fn(async () => false),
  stopGeofencingAsync: jest.fn(async () => {}),
  stopLocationUpdatesAsync: jest.fn(async () => {}),
  Accuracy: { Balanced: 3, High: 4 },
  PermissionStatus: { GRANTED: "granted", DENIED: "denied" },
  getCurrentPositionAsync: jest.fn(),
  watchPositionAsync: jest.fn(),
  MotionActivityConfidence: { Low: 0, High: 2 },
  requestMotionActivityPermissionsAsync: jest.fn(async () => mockMotionGrant),
  getMotionActivityPermissionsAsync: jest.fn(async () => mockMotionGrant),
  watchMotionActivityAsync: jest.fn(async () => ({ remove: jest.fn() })),
}));
jest.mock("expo-task-manager", () => ({
  isTaskDefined: jest.fn(() => false), defineTask: jest.fn(), isAvailableAsync: jest.fn(async () => false),
}));
jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn(),
  selectionAsync: jest.fn(),
  notificationAsync: jest.fn(),
  ImpactFeedbackStyle: { Light: "light" },
  NotificationFeedbackType: { Error: "error" },
}));

beforeEach(() => { AppState.currentState = "active"; });

afterEach(async () => {
  jest.restoreAllMocks();
  const cooldown = new File(Paths.document, "live-vehicle-cooldown.v1");
  if (cooldown.exists) cooldown.delete();
  await AsyncStorage.clear();
});

function press(name: string | RegExp) {
  return fireEvent.press(screen.getByRole("button", { name }));
}

function expectPlainPortLanguage() {
  const administrative = /\b(?:census|tiger|subdivisions?|geoids?|cousub|fips|ccd|county|counties|chart|map)\b|\b06\d{8}\b/iu;
  expect(screen.queryAllByText(administrative, { includeHiddenElements: true })).toHaveLength(0);
  expect(screen.queryAllByLabelText(administrative, { includeHiddenElements: true })).toHaveLength(0);
  expect(screen.queryByRole("tab", { name: /chart|map/i })).toBeNull();
}

function tab(name: "Bridge" | "Compass" | "Station" | "Hold") {
  return fireEvent.press(screen.getByRole("tab", { name }));
}

async function order(side: "Buy" | "Sell", commodity: string, quantity: number) {
  await press("Open trade counter");
  await fireEvent.changeText(screen.getByLabelText(`${commodity} units`), String(quantity));
  await press(new RegExp(`^${side} ${commodity},`));
}

async function campaign(mode: "live" | "training") {
  return mode === "live"
    ? decodeGameState(await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY), "county-live")
    : decodeGameState(await AsyncStorage.getItem(storageKeyForMode("training")), "training");
}

async function expectUnreadableArchive(key: string, raw: string) {
  const archiveKeys = (await AsyncStorage.getAllKeys()).filter((candidate) => candidate.startsWith(key + ".unreadable."));
  expect(archiveKeys).toHaveLength(1);
  expect(await AsyncStorage.getItem(archiveKeys[0])).toBe(raw);
  return archiveKeys[0];
}

test("the Training harness archives unreadable Training bytes before saving defaults", async () => {
  const key = storageKeyForMode("training");
  const raw = "{\n  invalid Training bytes \u2603 ";
  await AsyncStorage.setItem(key, raw);
  const writes = jest.spyOn(AsyncStorage, "setItem");
  writes.mockClear();
  const RegisteredApp = TrainingTestApp;
  await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  const archiveKey = await expectUnreadableArchive(key, raw);
  await waitFor(async () => expect(decodeGameState(await AsyncStorage.getItem(key), "training")).not.toBeNull());
  expect(writes.mock.calls.map(([name]) => name).slice(0, 2)).toEqual([archiveKey, key]);
  await tab("Hold");
  await press("Reset Training game data");
  await press("Confirm Training reset");
  await screen.findByText("TRAINING GAME DATA RESET");
  expect(await AsyncStorage.getItem(archiveKey)).toBeNull();
  expect(await AsyncStorage.getItem(key)).toBeNull();
});

test("a failed Training archive leaves the unreadable original intact until retry", async () => {
  const key = storageKeyForMode("training");
  const raw = "bad Training save";
  await AsyncStorage.setItem(key, raw);
  jest.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("Archive write unavailable"));
  const RegisteredApp = TrainingTestApp;
  await render(<RegisteredApp />);
  await screen.findByText("LOCAL SAVE UNAVAILABLE");
  expect(await AsyncStorage.getItem(key)).toBe(raw);
  await press("Retry local save");
  await screen.findByRole("switch", { name: "Training simulator" });
  await expectUnreadableArchive(key, raw);
});

test("a transient storage read error cannot replace an existing Training save", async () => {
  const old = createGame({ origin: { latitude: 39.7, longitude: -104.9 }, seed: "saved-before-read-error" });
  old.player.credits = 732;
  const key = storageKeyForMode("training");
  const encoded = encodeGameState(old);
  await AsyncStorage.setItem(key, encoded);
  jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error("Storage temporarily unavailable"));

  const RegisteredApp = TrainingTestApp;
  await render(<RegisteredApp />);
  await screen.findByText("LOCAL SAVE UNAVAILABLE");
  expect(await AsyncStorage.getItem(key)).toBe(encoded);
  await press("Retry local save");
  await screen.findByText("732 CR");
});

test.each([
  { reason: "malformed JSON", raw: "{", token: "a".repeat(64) },
  { reason: "invalid order ID", raw: JSON.stringify({ kind: "reset", id: "bad-id", version: 0 }), token: "a".repeat(64) },
  { reason: "missing session", raw: JSON.stringify({ kind: "reset", id: "123e4567-e89b-42d3-a456-426614174000", version: 7 }), token: null },
])(
  "the registered app can reconnect after $reason",
  async ({ raw, token }) => {
    const original = process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
    process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = "https://wayfarer.example.test";
    const pendingKey = "wayfarer.mobile.server-market.pending.v1";
    if (token) await AsyncStorage.setItem("wayfarer.mobile.server-market.session.v1", token);
    await AsyncStorage.setItem(pendingKey, raw);
    const snapshot = { version: 3, player: { credits: 721, cargoCapacity: 8, cargo: {}, hull: 3, maxHull: 3 },
      markets: [], pendingLiveEncounter: null, lastTrade: null };
    const request = jest.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
      const headers = options?.headers as Record<string, string>;
      if (token) expect(headers.Authorization).toBe("Bearer " + token);
      else expect(headers.Authorization).toMatch(/^Bearer [a-f0-9]{64}$/);
      expect(headers["X-Wayfarer-Command"]).toBeUndefined();
      expect(options?.method).toBe("GET");
      return { ok: true, json: async () => snapshot } as Response;
    });
    try {
      const RegisteredApp = TrainingTestApp;
      await render(<RegisteredApp />);
      await screen.findByRole("switch", { name: "Training simulator" });
      await fireEvent(screen.getByRole("switch", { name: "Training simulator" }), "valueChange", false);
      await screen.findByText("721 CR");
      expect(request).toHaveBeenCalledTimes(1);
      expect(await AsyncStorage.getItem(pendingKey)).toBeNull();
      await expectUnreadableArchive(pendingKey, raw);
    } finally {
      if (original === undefined) delete process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
      else process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = original;
    }
  },
);

test.each([
  { receipt: true, version: 12, shouldClear: true },
  { receipt: false, version: 8, shouldClear: true },
  { receipt: false, version: 7, shouldClear: false },
  { receipt: false, version: 9, shouldClear: false },
  { receipt: undefined, version: 8, shouldClear: false },
])("malformed trade reconciles without replay: $receipt at version $version", async ({ receipt, version, shouldClear }) => {
  const original = process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
  process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = "https://wayfarer.example.test";
  const pendingKey = "wayfarer.mobile.server-market.pending.v1";
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const raw = JSON.stringify({ kind: "trade", id, version: 7, portId: "county:06081",
    side: "buy", commodityId: "ion_fuel", unitPrice: 42 });
  await AsyncStorage.setItem("wayfarer.mobile.server-market.session.v1", "a".repeat(64));
  await AsyncStorage.setItem(pendingKey, raw);
  const request = jest.spyOn(globalThis, "fetch").mockImplementation(async (_input, options) => {
    expect(options?.method).toBe("GET");
    expect((options?.headers as Record<string, string>)["X-Wayfarer-Command"]).toBe(id);
    return { ok: true, json: async () => ({ applied: receipt, version,
      player: { credits: 721, cargoCapacity: 8, cargo: {}, hull: 3, maxHull: 3 },
      markets: [], pendingLiveEncounter: null, lastTrade: null }) } as Response;
  });
  try {
    const RegisteredApp = TrainingTestApp;
    await render(<RegisteredApp />);
    await screen.findByRole("switch", { name: "Training simulator" });
    await fireEvent(screen.getByRole("switch", { name: "Training simulator" }), "valueChange", false);
    await screen.findByText("721 CR");
    await waitFor(async () => expect(await AsyncStorage.getItem(pendingKey)).toBe(shouldClear ? null : raw));
    if (shouldClear) {
      await expectUnreadableArchive(pendingKey, raw);
      expect(request).toHaveBeenCalledTimes(1);
    } else {
      await tab("Station");
      await screen.findByText("Unreadable order. Its result is unknown. Reconnect to check again.");
      await press("Reconnect to trade server");
      await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
      expect(await AsyncStorage.getItem(pendingKey)).toBe(raw);
    }
  } finally {
    if (original === undefined) delete process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
    else process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = original;
  }
});

test("the Training harness replaces old Training coordinates and keeps progress", async () => {
  const old = createGame({
    origin: { latitude: 10.123456, longitude: 20.654321 },
    seed: "legacy-training",
  });
  old.player.credits = 725;
  old.ports[1].market[0].stock = 7;
  const key = storageKeyForMode("training");
  await AsyncStorage.setItem(key, encodeGameState(old));
  const permissionCalls = jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls.length;
  const watchCalls = jest.mocked(Location.watchPositionAsync).mock.calls.length;
  const RegisteredApp = TrainingTestApp;
  await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await waitFor(async () => {
    const migrated = decodeGameState(await AsyncStorage.getItem(key), "training");
    const simulation = createGame({ origin: { latitude: 39.7392, longitude: -104.9903 }, seed: old.seed });
    expect(migrated).toEqual({
      ...old,
      origin: simulation.origin,
      ports: old.ports.map((port, index) => ({ ...port, position: simulation.ports[index].position })),
    });
  });
  expect(jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls).toHaveLength(permissionCalls);
  expect(jest.mocked(Location.watchPositionAsync).mock.calls).toHaveLength(watchCalls);
});

test("historical Training save survives interrupted migration and relaunches offline", async () => {
  const fixture = readFileSync(join(__dirname, "fixtures/legacy-training-a88f020.json"), "utf8").trimEnd();
  const key = storageKeyForMode("training");
  const old = JSON.parse(fixture).game;
  expect(old.origin).toEqual({ latitude: 10.123456, longitude: 20.654321 });
  expect(old.player.cargo.ion_fuel).toBe(2);
  await AsyncStorage.setItem(key, fixture);
  const write = jest.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("Interrupted migration"));
  const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline"));
  const permission = jest.spyOn(Location, "requestForegroundPermissionsAsync").mockClear();
  const RegisteredApp = TrainingTestApp;

  const first = await render(<RegisteredApp />);
  await screen.findByText("SAVE FAILED · TRAINING CAMPAIGN REMAINS IN MEMORY");
  expect(await AsyncStorage.getItem(key)).toBe(fixture);
  await first.unmount();

  const second = await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  let migrated: string | null = null;
  await waitFor(async () => {
    migrated = await AsyncStorage.getItem(key);
    expect(migrated).not.toBe(fixture);
    const game = decodeGameState(migrated, "training");
    expect(game?.origin).toEqual({ latitude: 39.7392, longitude: -104.9903 });
    expect(game?.player).toMatchObject(old.player);
    expect(game?.ports[0].market).toEqual(old.ports[0].market);
  });
  await second.unmount();

  write.mockClear();
  await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await tab("Hold");
  expect(screen.getByText(old.player.credits + " CR")).toBeTruthy();
  expect(screen.getByText("2/8")).toBeTruthy();
  await waitFor(() => expect(write).toHaveBeenCalledWith(key, migrated));
  expect(await AsyncStorage.getItem(key)).toBe(migrated);
  expect(network).not.toHaveBeenCalled();
  expect(permission).not.toHaveBeenCalled();
});

test("Training only acknowledges a trade after saving it and can retry a failed write", async () => {
  const RegisteredApp = TrainingTestApp;
  const mounted = await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await press("Simulate approach to Wayfarer Freeport");
  await press("PAY");
  await tab("Station");
  await press("Open trade counter");

  const before = await campaign("training");
  expect(before?.player.cargo.ion_fuel).toBeUndefined();
  const write = jest.spyOn(AsyncStorage, "setItem");
  let failWrite!: (error: Error) => void;
  write.mockClear();
  write.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { failWrite = reject; }));
  await press(/^Buy Ion Fuel,/);
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Last trade receipt")).toBeNull();
  expect(screen.getByRole("button", { name: /^Buy Ion Fuel,/ })).toBeDisabled();
  expect(await campaign("training")).toEqual(before);

  await act(async () => failWrite(new Error("Synthetic storage failure")));
  await screen.findByText("Trade could not be saved. Try again.");
  expect(screen.queryByText("Last trade receipt")).toBeNull();
  expect(await campaign("training")).toEqual(before);
  await press(/^Buy Ion Fuel,/);
  await screen.findByText("Bought 1 × Ion Fuel at Wayfarer Freeport");
  const settled = await campaign("training");
  expect(settled?.player.cargo.ion_fuel).toBe(1);
  expect(settled?.player.credits).toBe(before!.player.credits - settled!.lastTrade!.unitPrice);

  await mounted.unmount();
  await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await tab("Station");
  expect(screen.getByText("Bought 1 × Ion Fuel at Wayfarer Freeport")).toBeTruthy();
  expect(await campaign("training")).toEqual(settled);
});

test("the Training harness settles a shipment, pays for capacity and restores it", async () => {
  const RegisteredApp = TrainingTestApp;
  const mounted = await render(<RegisteredApp />);
  expect((await screen.findByRole("switch", { name: "Training simulator" })).props.value).toBe(true);
  expect(Location.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  expect(await campaign("live")).toBeNull();

  await tab("Station");
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  await tab("Bridge");
  await press("Simulate approach to Wayfarer Freeport");
  await press("PAY");
  await tab("Hold");
  await press("Install reactive hull plating, 380 credits");
  await tab("Station");
  expect(screen.getAllByText(/485 CR available/).length).toBeGreaterThan(0);

  for (const commodity of ["Xeno Relics", "Xeno Relics", "Salvaged Circuits", "Ion Fuel"]) {
    await order("Buy", commodity, 1);
    await order("Sell", commodity, 1);
  }
  await tab("Hold");
  expect(screen.getByText("4 cr short")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Install expanded cargo pods, 320 credits" }).props.accessibilityState.disabled)
    .toBe(true);
  await tab("Station");

  await press("Open trade counter");
  await fireEvent.changeText(screen.getByLabelText("Ion Fuel units"), "9");
  expect(screen.getByRole("button", { name: "Buy Ion Fuel" }).props.accessibilityState.disabled).toBe(true);
  await order("Buy", "Ion Fuel", 8);
  expect(screen.getByText("Paid 296 cr · 37 cr per unit")).toBeTruthy();
  await tab("Compass");
  const target = /^Select Vela Outpost, unvisited/;
  await press(target);
  expect(screen.getByRole("tab", { name: "Bridge" }).props.accessibilityState.selected).toBe(true);
  expect(screen.getByRole("header", { name: "Vela Outpost" })).toBeTruthy();
  expect(screen.getByTestId("vista-flight")).toBeTruthy();
  await tab("Station");
  expect(screen.getByText("Wayfarer Freeport")).toBeTruthy();
  expect(screen.queryByText("Vela Outpost")).toBeNull();
  await tab("Bridge");
  await press("Simulate approach to Vela Outpost");
  expect(screen.getByTestId("vista-docked")).toBeTruthy();
  await tab("Compass");
  expect(screen.getByRole("button", { name: /^Select Vela Outpost, visited/ })).toBeTruthy();

  await tab("Station");
  await order("Sell", "Ion Fuel", 8);
  expect(screen.getByText("Sold 8 × Ion Fuel at Vela Outpost")).toBeTruthy();
  expect(screen.getByText("Proceeds 344 cr · 43 cr per unit")).toBeTruthy();
  expect(screen.getByText("Purchase cost 296 cr · Profit 48 cr")).toBeTruthy();
  await press("View ship upgrades");
  await press("Install expanded cargo pods, 320 credits");
  expect(screen.getAllByText("0/12").length).toBeGreaterThan(0);
  expect(screen.getByText("44 CR")).toBeTruthy();
  await waitFor(async () => expect((await campaign("training"))?.player.cargoCapacity).toBe(12));
  expect(await campaign("live")).toBeNull();

  await mounted.unmount();
  await render(<RegisteredApp />);
  expect((await screen.findByRole("switch", { name: "Training simulator" })).props.value).toBe(true);
  expect(screen.getByText("44 CR")).toBeTruthy();
  expect(screen.getByText("0/12")).toBeTruthy();
  await tab("Station");
  expect(screen.getByText("Purchase cost 296 cr · Profit 48 cr")).toBeTruthy();
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(Location.getCurrentPositionAsync).not.toHaveBeenCalled();
  expect(Location.watchPositionAsync).not.toHaveBeenCalled();
});

test("the Training harness reset cancels safely, isolates campaigns, and keeps Live paused across relaunch", async () => {
  const RegisteredApp = TrainingTestApp;
  const origin = { latitude: 0, longitude: .02 };
  const live = createGame({ origin, seed: "synthetic-reset-live" });
  live.player.credits = 777;
  const training = createGame({ origin: { latitude: 0, longitude: 0 }, seed: "synthetic-reset-training" });
  training.player.credits = 321;
  await AsyncStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(live));
  await AsyncStorage.setItem(storageKeyForMode("live"), encodeGameState(live));
  await AsyncStorage.setItem(storageKeyForMode("training"), encodeGameState(training));
  await persistDockingCoordinator(createDockingCoordinator({ id: live.ports[0].id, coords: origin }));
  const before = await AsyncStorage.multiGet([
    storageKeyForMode("live"), LEGACY_STORAGE_KEY, DOCKING_SESSION_STORAGE_KEY,
  ]);

  const mounted = await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  const gpsCalls = jest.mocked(Location.getCurrentPositionAsync).mock.calls.length;
  const permissionCalls = jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls.length;
  const watchCalls = jest.mocked(Location.watchPositionAsync).mock.calls.length;
  const network = jest.spyOn(globalThis, "fetch");
  const share = jest.spyOn(Share, "share");

  await tab("Hold");
  expect(screen.getByText(/Training keeps its own save/)).toBeTruthy();
  await press("Reset Training game data");
  await press("Cancel");
  expect((await campaign("training"))?.player.credits).toBe(321);
  await press("Reset Training game data");
  await press("Confirm Training reset");
  await screen.findByText("TRAINING GAME DATA RESET");
  expect(await AsyncStorage.getItem(storageKeyForMode("training"))).toBeNull();
  expect(await AsyncStorage.multiGet(before.map(([key]) => key))).toEqual(before);
  await press("Install expanded cargo pods, 320 credits");
  await waitFor(async () => expect((await campaign("training"))?.player.cargoCapacity).toBe(12));
  const trainingAfter = await AsyncStorage.getItem(storageKeyForMode("training"));
  await tab("Bridge");
  await fireEvent(screen.getByRole("switch", { name: "Training simulator" }), "valueChange", false);
  await tab("Hold");
  await press("Reset Live game data");
  await press("Cancel");
  expect(decodeGameState(await AsyncStorage.getItem(storageKeyForMode("live")), "live")?.origin).toEqual(origin);

  jest.mocked(TaskManager.isAvailableAsync).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  jest.mocked(Location.hasStartedGeofencingAsync).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  jest.mocked(Location.hasStartedLocationUpdatesAsync).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
  await press("Reset Live game data");
  await press("Confirm Live reset");
  await screen.findByText("LIVE GAME DATA RESET");
  expect(await AsyncStorage.getItem(storageKeyForMode("live"))).toBe(LIVE_RESET_MARKER);
  expect(await AsyncStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
  expect(await AsyncStorage.getItem(DOCKING_SESSION_STORAGE_KEY)).toBeNull();
  expect(await AsyncStorage.getItem(storageKeyForMode("training"))).toBe(trainingAfter);
  expect(Location.stopGeofencingAsync).toHaveBeenCalledTimes(1);
  expect(Location.stopLocationUpdatesAsync).toHaveBeenCalledTimes(1);
  await mounted.unmount();

  // Model a process interrupted just after persisting the reset marker.
  await AsyncStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(live));
  await persistDockingCoordinator(createDockingCoordinator({ id: live.ports[0].id, coords: origin }));
  await render(<RegisteredApp />);
  const trainingToggle = await screen.findByRole("switch", { name: "Training simulator" });
  expect(trainingToggle.props.value).toBe(true);
  await fireEvent(trainingToggle, "valueChange", false);
  await screen.findByRole("button", { name: "Start live navigation" });
  expect(await AsyncStorage.getItem(LEGACY_STORAGE_KEY)).toBeNull();
  expect(await AsyncStorage.getItem(DOCKING_SESSION_STORAGE_KEY)).toBeNull();
  expect(jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls).toHaveLength(permissionCalls);
  expect(jest.mocked(Location.getCurrentPositionAsync).mock.calls).toHaveLength(gpsCalls);
  expect(jest.mocked(Location.watchPositionAsync).mock.calls).toHaveLength(watchCalls);
  expect(network).not.toHaveBeenCalled();
  expect(share).not.toHaveBeenCalled();
  expect(await AsyncStorage.getItem(storageKeyForMode("training"))).toBe(trainingAfter);

  const newOrigin = { latitude: 40.7143559, longitude: -124.0990456 };
  jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({
    status: Location.PermissionStatus.GRANTED, granted: true, canAskAgain: true, expires: "never",
  });
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce({
    coords: { ...newOrigin, accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
    timestamp: Date.now(),
  });
  jest.mocked(Location.watchPositionAsync).mockResolvedValueOnce({ remove() {} });
  await press("Start live navigation");
  await screen.findByRole("header", { name: "Humboldt" });
  expect(screen.queryByRole("button", { name: "Enter station market" })).toBeNull();
  expect(await campaign("live")).toBeNull();
  expect(await AsyncStorage.getItem(storageKeyForMode("training"))).toBe(trainingAfter);
});


test("the Training harness fulfils the local contract once across failed save, retry and reload", async () => {
  const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline test"));
  jest.spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  const animated = jest.spyOn(Animated, "timing");
  const RegisteredApp = TrainingTestApp;
  const gpsReads = jest.mocked(Location.getCurrentPositionAsync).mock.calls.length;
  const mounted = await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await tab("Compass");
  expect(screen.queryByRole("header", { name: "Compass" })).toBeNull();
  expect(screen.getByTestId("port-compass")).toBeTruthy();
  expect(screen.getByText("North up · Straight-line range")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Select Cinder Exchange, unvisited, .* km · .* true/ })).toBeTruthy();
  expectPlainPortLanguage();
  expect(screen.queryByRole("button", { name: /enable public pilot/i })).toBeNull();
  await tab("Bridge");
  expect(screen.getByTestId("vista-flight")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enter station market" })).toBeNull();
  await press("Simulate approach to Wayfarer Freeport");
  await press("PAY");
  expect(screen.getByTestId("vista-docked")).toBeTruthy();
  await press("Enter station market");
  expect(screen.getByTestId("vista-market")).toBeTruthy();
  expect(screen.getByText("Cinder Reserve Run")).toBeTruthy();
  await press("Accept cargo contract");
  await screen.findByText("0 / 2 Ion Fuel reserved");
  await order("Buy", "Ion Fuel", 2);
  expect(screen.getByRole("button", { name: "Sell Ion Fuel" }).props.accessibilityState.disabled).toBe(true);
  await press("Open contract desk");
  await screen.findByText("2 / 2 Ion Fuel reserved");
  expect(screen.getByRole("button", { name: "Deliver reserved cargo" }).props.accessibilityState.disabled).toBe(true);
  await waitFor(async () => expect((await campaign("training"))?.delivery?.loaded).toBe(2));
  expect((await campaign("live"))?.delivery).toBeUndefined();

  await mounted.unmount();
  const resumed = await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await tab("Station");
  expect(screen.getByText("2 / 2 Ion Fuel reserved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Deliver reserved cargo" }).props.accessibilityState.disabled).toBe(true);
  await tab("Compass");
  await press(/^Select Cinder Exchange, unvisited, .* (m|km) · .* true/);
  expect(screen.getByTestId("vista-flight")).toBeTruthy();
  expect(screen.getByText(/CND-04 · .* · Approach/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Enter station market" })).toBeNull();
  expect(screen.getByRole("header", { name: "Cinder Exchange" })).toBeTruthy();
  await press("Simulate approach to Cinder Exchange");
  await press("PAY");
  expect(screen.getByTestId("vista-docked")).toBeTruthy();
  await press("Enter station market");
  await waitFor(async () => expect((await campaign("training"))?.dockedPortId).toBe("port-1"));
  const before = (await campaign("training"))!.player.credits;

  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error("Test storage failure"));
  await press("Deliver reserved cargo");
  await screen.findByText("Test storage failure");
  expect((await campaign("training"))?.player.credits).toBe(before);
  expect(screen.getByText("2 / 2 Ion Fuel reserved")).toBeTruthy();

  await press("Deliver reserved cargo");
  await screen.findByText("Delivered · 150 cr paid");
  expect((await campaign("training"))?.player.credits).toBe(before + 150);
  expect((await campaign("training"))?.player.cargo.ion_fuel).toBeUndefined();
  expect(screen.queryByRole("button", { name: "Deliver reserved cargo" })).toBeNull();
  await resumed.unmount();

  await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  await tab("Station");
  expect(screen.getByText("Delivered · 150 cr paid")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Deliver reserved cargo" })).toBeNull();
  expect((await campaign("training"))?.player.credits).toBe(before + 150);
  expect((await campaign("live"))?.delivery).toBeUndefined();
  expect(jest.mocked(Location.getCurrentPositionAsync).mock.calls).toHaveLength(gpsReads);

  await tab("Hold");
  expect(screen.getByTestId("vista-cargo")).toBeTruthy();
  await press("Reset Training game data");
  await press("Confirm Training reset");
  await screen.findByText("TRAINING GAME DATA RESET");
  await tab("Station");
  expect(screen.getByRole("button", { name: "Accept cargo contract" })).toBeTruthy();
  expect(screen.queryByText("Delivered · 150 cr paid")).toBeNull();
  expect(network).not.toHaveBeenCalled();
  expect(animated.mock.calls.some(([, config]) => config.duration === 270)).toBe(false);
});

test("Training starts without permission and an explicit denied Live start preserves a Training berth", async () => {
  const RegisteredApp = TrainingTestApp;
  const permissionCalls = jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls.length;
  const reads = jest.mocked(Location.getCurrentPositionAsync).mock.calls.length;
  const motionRequests = jest.mocked(Location.requestMotionActivityPermissionsAsync).mock.calls.length;
  const motionWatches = jest.mocked(Location.watchMotionActivityAsync).mock.calls.length;
  await render(<RegisteredApp />);
  await screen.findByRole("switch", { name: "Training simulator" });
  expect(screen.getByText(/WFR-00 · Humboldt · Approach/)).toBeTruthy();
  await press("Simulate approach to Wayfarer Freeport");
  await press("PAY");
  expect(screen.getByText(/WFR-00 · Humboldt · Docked/)).toBeTruthy();
  await fireEvent(screen.getByRole("switch", { name: "Training simulator" }), "valueChange", false);
  expect(jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls).toHaveLength(permissionCalls);
  await press("Start live navigation");
  await screen.findByText("Location permission denied");
  await tab("Compass");
  expect(screen.getByText("Port ranges unavailable")).toBeTruthy();
  expectPlainPortLanguage();
  await tab("Bridge");
  expect(jest.mocked(Location.requestForegroundPermissionsAsync).mock.calls).toHaveLength(permissionCalls + 1);
  expect(jest.mocked(Location.getCurrentPositionAsync).mock.calls).toHaveLength(reads);
  expect(jest.mocked(Location.requestMotionActivityPermissionsAsync).mock.calls).toHaveLength(motionRequests);
  expect(jest.mocked(Location.watchMotionActivityAsync).mock.calls).toHaveLength(motionWatches);
  await fireEvent(screen.getByRole("switch", { name: "Training simulator" }), "valueChange", true);
  expect(screen.getByTestId("vista-docked")).toBeTruthy();
  await press("Enter station market");
  expect(screen.getByText("Cinder Reserve Run")).toBeTruthy();
  expect(await campaign("live")).toBeNull();
});

test.each([false, true])("production opens Live and preserves a prior Training save (existing Live: %s)", async (hasLive) => {
  const trainingKey = storageKeyForMode("training");
  const training = createGame({ origin: { latitude: 1, longitude: 1 } });
  training.player.credits = 4178;
  training.player.cargo.ion_fuel = 2;
  const trainingRaw = encodeGameState(training);
  await AsyncStorage.setItem(trainingKey, trainingRaw);

  const live = recordCountyVisit(createCountyCampaign(), { id: "county:06081", name: "San Mateo" });
  live.player.credits = 1240;
  const liveRaw = hasLive ? encodeGameState(live) : null;
  if (liveRaw) await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, liveRaw);

  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  await render(<RegisteredApp />);
  await screen.findByRole("header", { name: "Find your port" });
  expect(screen.getByText(hasLive ? "1240 CR" : "900 CR")).toBeTruthy();
  expect(screen.getByText("0/8")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: /simulate/i })).toBeNull();
  await tab("Compass");
  expect(screen.getByText("Port ranges unavailable")).toBeTruthy();
  expect(screen.queryByText("Wayfarer Freeport")).toBeNull();
  await tab("Station");
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Buy/ })).toBeNull();
  expect(await AsyncStorage.getItem(trainingKey)).toBe(trainingRaw);
  expect(await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY)).toBe(liveRaw);
});

const unreadableCountySave = '{"version":3,"game":{"player":{"credits":4820}}}';

test("production retries a failed backup of an unreadable county save", async () => {
  await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, unreadableCountySave);
  const write = jest.spyOn(AsyncStorage, "setItem");
  const persist = write.getMockImplementation()!;
  write.mockImplementation(async (key, value) => {
    if (key.startsWith(COUNTY_LIVE_STORAGE_KEY + ".unreadable.")) throw new Error("Archive write unavailable");
    await persist(key, value);
  });

  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  try {
    await render(<RegisteredApp />);
    await screen.findByText("LOCAL SAVE UNAVAILABLE");
    expect(await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY)).toBe(unreadableCountySave);
  } finally {
    write.mockImplementation(persist);
  }
  await press("Retry local save");
  await screen.findByRole("header", { name: "Find your port" });
  const archive = await expectUnreadableArchive(COUNTY_LIVE_STORAGE_KEY, unreadableCountySave);

  await tab("Hold");
  await press("Reset Live game data");
  await press("Confirm Live reset");
  await screen.findByText("LIVE GAME DATA RESET");
  expect(await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY)).toBe(LIVE_RESET_MARKER);
  expect(await AsyncStorage.getItem(archive)).toBeNull();
});

test.each(["denied", "services off", "no fix"] as const)("production keeps markets closed with GPS %s", async (problem) => {
  const grant = { status: Location.PermissionStatus.GRANTED, granted: true, canAskAgain: true, expires: "never" } as const;
  const settings = jest.spyOn(Linking, "openSettings").mockResolvedValue(undefined);
  const intent = jest.spyOn(Linking, "sendIntent").mockResolvedValue(undefined);
  if (problem === "denied") {
    jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({ ...grant, status: Location.PermissionStatus.DENIED, granted: false });
  } else {
    jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce(grant);
  }
  if (problem === "services off") jest.mocked(Location.hasServicesEnabledAsync).mockResolvedValueOnce(false);
  if (problem === "no fix") {
    jest.mocked(Location.watchPositionAsync).mockResolvedValueOnce({ remove: jest.fn() });
    jest.mocked(Location.getCurrentPositionAsync).mockRejectedValueOnce(new Error("No fix"));
  }

  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  await render(<RegisteredApp />);
  await screen.findByRole("button", { name: "Start live navigation" });
  await press("Start live navigation");
  await screen.findByText({
    denied: "Location permission denied", "services off": "Android location is off", "no fix": "Waiting for GPS",
  }[problem]);
  if (problem !== "no fix") {
    await press("Open Android settings");
    if (problem === "denied") expect(settings).toHaveBeenCalled();
    else expect(intent).toHaveBeenCalledWith("android.settings.LOCATION_SOURCE_SETTINGS");
  }
  expect(screen.getByRole("button", { name: "Retry Live navigation" })).toBeTruthy();
  await tab("Compass");
  expect(screen.getByText("Port ranges unavailable")).toBeTruthy();
  await tab("Station");
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Buy/ })).toBeNull();
  expect(await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY)).toBeNull();
});

test.each(["commits", "fails"] as const)("production Live waits for storage before acknowledging a trade that %s", async (outcome) => {
  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  const foster = { latitude: 37.5585, longitude: -122.2711 };
  const before = recordCountyVisit(createCountyCampaign(), { id: "county:06081", name: "San Mateo" });
  await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, encodeGameState(before));
  const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline test"));
  let now = 3_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  const fix = (point: typeof foster): Location.LocationObject => ({
    coords: { ...point, accuracy: 5, altitude: null, altitudeAccuracy: null, speed: 1.5, heading: null }, timestamp: now,
  });
  let position!: Location.LocationCallback;
  let motion!: Location.MotionActivityCallback;
  jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({
    ...mockMotionGrant, status: Location.PermissionStatus.GRANTED,
  });
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(fix(foster));
  jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
    position = callback;
    return { remove: jest.fn() };
  });
  jest.mocked(Location.watchMotionActivityAsync).mockImplementationOnce(async (callback) => {
    motion = callback;
    return { remove: jest.fn() };
  });
  const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
    .map((name) => [name, { detected: name === "walking", confidence: name === "walking" ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
  async function walk(point: typeof foster) {
    for (let segment = 0; segment <= 4; segment++) {
      now += 5_000;
      await act(async () => {
        motion({ activities, timestamp: now });
        position(fix({ ...point, latitude: point.latitude + segment * 0.000068 }));
      });
    }
  }

  const mounted = await render(<RegisteredApp />);
  await press("Start live navigation");
  await screen.findByText("Walk inside this port to log a visit and unlock its market");
  await walk(foster);
  await press("Enter station market");
  const buy = /^Buy Ion Fuel,/;
  const receipt = "Bought 1 × Ion Fuel at San Mateo";
  const write = jest.spyOn(AsyncStorage, "setItem");
  const persist = write.getMockImplementation()!;
  let finish!: () => void;
  write.mockClear().mockImplementationOnce(async (key, raw) => {
    await new Promise<void>((resolve, reject) => {
      finish = outcome === "commits" ? resolve : () => reject(new Error("Synthetic storage failure"));
    });
    await persist(key, raw);
  });

  if (outcome === "fails") {
    AppState.currentState = "background";
    await press(buy);
    AppState.currentState = "active";
    expect(write).not.toHaveBeenCalled();
  }
  await press(buy);
  expect(screen.queryByText(receipt)).toBeNull();
  expect(write).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: buy })).toBeDisabled();
  await press(buy);
  await tab("Hold");
  expect(screen.getByText("900 CR")).toBeTruthy();
  expect(screen.getByText("0/8")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Reset Live game data" })).toBeDisabled();
  expect(await campaign("live")).toEqual(before);

  now += 31_000;
  await walk({ latitude: 37.7599, longitude: -122.4384 });
  await tab("Station");
  expect(screen.getByText("Arrived in San Francisco")).toBeTruthy();
  expect(screen.getByRole("button", { name: buy })).toBeDisabled();
  expect(write).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  await tab("Station");
  if (outcome === "fails") {
    await screen.findByText("Trade could not be saved. Try again.");
    expect(screen.queryByText(receipt)).toBeNull();
    const afterVisit = recordCountyVisit(before, { id: "county:06075", name: "San Francisco" });
    await waitFor(async () => expect(await campaign("live")).toEqual(afterVisit));
    now += 31_000;
    await walk(foster);
    expect(screen.getByText("Arrived in San Mateo")).toBeTruthy();
    await press(buy);
  }
  await screen.findByText(receipt);
  const saved = (await campaign("live"))!;
  expect(saved.player.cargo.ion_fuel).toBe(1);
  expect(saved.player.credits).toBe(900 - saved.lastTrade!.unitPrice);
  expect(saved.discoveredPortIds).toEqual(["county:06081", "county:06075"]);
  const tradedPort = saved.ports.find(({ id }) => id === "county:06081")!;
  expect(tradedPort.market.find(({ commodityId }) => commodityId === "ion_fuel")?.stock)
    .toBe(before.ports[0].market.find(({ commodityId }) => commodityId === "ion_fuel")!.stock - 1);
  await mounted.unmount();
  await render(<RegisteredApp />);
  await tab("Station");
  await screen.findByText(receipt);
  expect(await campaign("live")).toEqual(saved);
  expect(network).not.toHaveBeenCalled();
});

test.each([false, true])("Live reports drive-throughs, credits walking only and restores visits offline (unreadable save: %s)", async (hasUnreadableSave) => {
  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  const foster = { latitude: 37.5585, longitude: -122.2711 };
  const burlingame = { latitude: 37.5841, longitude: -122.3661 };
  const sanFrancisco = { latitude: 37.7599, longitude: -122.4384 };
  const border = { latitude: 37.708333, longitude: -122.45 };
  const grant = { status: Location.PermissionStatus.GRANTED, granted: true, canAskAgain: true, expires: "never" } as const;
  const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline test"));
  const time = jest.spyOn(Date, "now");
  let now = 2_000_000;
  time.mockImplementation(() => now);
  const fix = (point: typeof foster, timestamp = now, speed = 0): Location.LocationObject => ({
    coords: { ...point, accuracy: 5, altitude: null, altitudeAccuracy: null, speed, heading: null }, timestamp,
  });
  let listener: Location.LocationCallback | undefined;
  const remove = jest.fn();
  function allow(fixture: typeof foster) {
    jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce(grant);
    jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(fix(fixture));
    jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
      listener = callback;
      return { remove };
    });
  }
  async function move(point: typeof foster, timestamp?: number, speed?: number) {
    await act(async () => listener!(fix(point, timestamp, speed)));
  }
  async function activity(kind: Location.MotionActivityType) {
    const motion = jest.mocked(Location.watchMotionActivityAsync).mock.calls.at(-1)![0];
    const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
      .map((name) => [name, { detected: kind === name, confidence: kind === name ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
    await act(async () => motion({ activities, timestamp: now }));
  }
  async function walk(point: typeof foster) {
    await activity("walking" as Location.MotionActivityType);
    await move(point, undefined, 1.5);
    for (let segment = 1; segment <= 4; segment++) {
      now += 5_000;
      await activity("walking" as Location.MotionActivityType);
      await move({ ...point, latitude: point.latitude + segment * 0.000068 }, undefined, 1.5);
    }
  }
  const old = createGame({ origin: { latitude: 0, longitude: 0 } });
  old.player.credits = 1042;
  const archive = encodeGameState(old);
  await AsyncStorage.setItem(storageKeyForMode("live"), archive);
  if (hasUnreadableSave) await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, unreadableCountySave);
  downloaded.restart();
  downloaded.offline(false);
  const mounted = await render(<RegisteredApp />);
  await tab("Compass");
  expect(screen.getByTestId("port-compass")).toBeTruthy();
  expect(screen.getByText("Port ranges unavailable")).toBeTruthy();
  expectPlainPortLanguage();
  await tab("Bridge");
  allow(foster);
  await press("Start live navigation");
  await screen.findByRole("header", { name: "San Mateo" });
  expect(screen.getByText("Arrived in San Mateo")).toBeTruthy();
  expectPlainPortLanguage();
  await tab("Compass");
  expect(screen.getByText("Current port")).toBeTruthy();
  const beforeRange = screen.getByLabelText(/^San Francisco, .* true$/).props.accessibilityLabel;
  await tab("Bridge");
  await screen.findByText("Walk inside this port to log a visit and unlock its market");
  expect(await campaign("live")).toBeNull();

  // A short walk followed by a stop between GPS fixes cannot contribute its
  // distance to a later walking qualification.
  now += 1_000;
  await activity("walking" as Location.MotionActivityType);
  await move(foster, undefined, 2.4);
  for (let segment = 1; segment <= 2; segment++) {
    now += 5_000;
    await activity("walking" as Location.MotionActivityType);
    await move({ ...foster, latitude: foster.latitude + segment * 0.000108 }, undefined, 2.4);
  }
  const stopped = { ...foster, latitude: foster.latitude + 0.000216 };
  expect(screen.queryByRole("button", { name: "Enter station market" })).toBeNull();
  now += 1_000;
  await activity("stationary" as Location.MotionActivityType);
  now += 1_000;
  for (let segment = 0; segment <= 3; segment++) {
    await activity("walking" as Location.MotionActivityType);
    await move(stopped, undefined, 0);
    if (segment < 3) now += 5_000;
  }
  expect(screen.queryByRole("button", { name: "Enter station market" })).toBeNull();
  expect(await campaign("live")).toBeNull();

  now += 10_000;
  await walk(stopped);
  now += 5_000;
  await activity("stationary" as Location.MotionActivityType);
  await move({ ...stopped, latitude: stopped.latitude + 4 * 0.000068 });
  await press("Enter station market");
  await order("Buy", "Ion Fuel", 1);
  await waitFor(async () => expect((await campaign("live"))?.player.cargo.ion_fuel).toBe(1));
  const first = (await campaign("live"))!;
  expect(first.player.credits).toBeLessThan(1042);
  expect(first.discoveredPortIds).toEqual(["county:06081"]);
  expect(first.dockedPortId).toBeNull();
  expect(screen.getByText("Bought 1 × Ion Fuel at San Mateo")).toBeTruthy();

  await move(foster); // Duplicate timestamp.
  now += 1000;
  await move(burlingame);
  expect(screen.getByText("Arrived in San Mateo")).toBeTruthy();
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(await campaign("live")).toEqual(first);
  const saved = await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY);
  expect(saved).not.toContain(String(burlingame.latitude));
  expect(saved).not.toContain(String(burlingame.longitude));
  await tab("Compass");
  expect(screen.getByLabelText(/^San Francisco, .* true$/).props.accessibilityLabel).not.toBe(beforeRange);
  await tab("Station");

  for (const latitude of [border.latitude - .00009, border.latitude + .00009]) {
    now += 1000;
    await move({ ...border, latitude });
    expect(screen.getByText("Market encrypted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Buy Ion Fuel/ })).toBeNull();
  }
  expect(await campaign("live")).toEqual(first);
  now += 1000;
  await activity("automotive" as Location.MotionActivityType);
  await move(sanFrancisco, undefined, 22);
  await screen.findByText("Arrived in San Francisco");
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  for (const speed of [0, 1.2, 0, 3.5, 0]) {
    now += 5_000;
    await activity((speed > 0 ? "automotive" : "stationary") as Location.MotionActivityType);
    await move(sanFrancisco, undefined, speed);
    expect(await campaign("live")).toEqual(first);
  }
  await tab("Bridge");
  now += 1_000;
  allow(sanFrancisco);
  await press("Retry Live navigation");
  await screen.findByText("Arrived in San Francisco");
  await screen.findByText("Walk inside this port to log a visit and unlock its market");
  await walk(sanFrancisco);
  await tab("Station");
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(await campaign("live")).toEqual(first);

  now += 31_000;
  await walk(sanFrancisco);
  expect(screen.getByRole("button", { name: /^Buy Ion Fuel/ })).toBeTruthy();
  await waitFor(async () => expect((await campaign("live"))?.discoveredPortIds)
    .toEqual(["county:06081", "county:06075"]));
  await tab("Compass");
  expect(screen.getByText("San Francisco")).toBeTruthy();
  expect(screen.getByLabelText(/^San Mateo, .* true$/)).toBeTruthy();
  expectPlainPortLanguage();
  await tab("Station");
  for (let i = 0; i < 25; i++) {
    now += 5_000;
    await move({ ...sanFrancisco, latitude: sanFrancisco.latitude + 4 * 0.000068 });
  }
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect((await campaign("live"))?.discoveredPortIds).toEqual(["county:06081", "county:06075"]);
  const crossingTime = now;
  now += 31_000;
  await move(sanFrancisco, crossingTime + 1);
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(screen.getByText("Location fix expired")).toBeTruthy();
  expect(await AsyncStorage.getItem(storageKeyForMode("live"))).toEqual(archive);
  if (hasUnreadableSave) await expectUnreadableArchive(COUNTY_LIVE_STORAGE_KEY, unreadableCountySave);
  expect(network).not.toHaveBeenCalled();
  expect(downloaded.paths.every((path) => /^(?:(?:index|counties)\.json|tiles\/-?\d+_-?\d+\.json)$/.test(path))).toBe(true);

  await mounted.unmount();
  expect(remove).toHaveBeenCalledTimes(2);
  downloaded.restart();
  downloaded.offline(true);
  try {
    const requests = downloaded.paths.length;
    await render(<RegisteredApp />);
    await tab("Station");
    expect(screen.getByText("Market encrypted")).toBeTruthy();
    await tab("Bridge");
    allow(sanFrancisco);
    jest.mocked(Location.requestMotionActivityPermissionsAsync).mockResolvedValueOnce({
      ...mockMotionGrant, granted: false, status: Location.PermissionStatus.DENIED,
    });
    await press("Start live navigation");
    await screen.findByRole("header", { name: "San Francisco" });
    expect(downloaded.paths).toHaveLength(requests);
    await screen.findByText("Allow Physical activity to log visits and trade");
    expect(screen.queryByRole("button", { name: "Enter station market" })).toBeNull();
    expect((await campaign("live"))?.discoveredPortIds).toEqual(["county:06081", "county:06075"]);
    expect((await campaign("live"))?.player.cargo.ion_fuel).toBe(1);
    now += 1000;
    await move({ latitude: 38.9072, longitude: -77.0369 });
    await waitFor(() => expect(screen.queryByText("Arrived in San Francisco")).toBeNull());
    await tab("Station");
    expect(screen.getByText("Market encrypted")).toBeTruthy();
  } finally {
    downloaded.offline(false);
  }
});

const contacts = [
  { type: "pirates", portId: "county:06001", name: "Alameda", title: "Pirate contact",
    point: { latitude: 37.68, longitude: -121.80 }, ranks: { crime: 6, patrol: 6 } },
  { type: "customs", portId: "county:06075", name: "San Francisco", title: "Customs patrol",
    point: { latitude: 37.7599, longitude: -122.4384 }, ranks: { crime: 6, patrol: 7 } },
] as const;

test.each(contacts.flatMap((contact) => (["Evade", "Stop", "Surrender", "Fight"] as const)
  .map((choice) => ({ ...contact, choice }))))("$title: $choice is accepted once after walking", async (fixture) => {
  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  const rankReads = jest.spyOn(downloaded.atlas, "ranksFor").mockResolvedValue(fixture.ranks);
  downloaded.restart();
  downloaded.offline(false);
  let now = 2_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  const gps = (point: { latitude: number; longitude: number } = fixture.point, speed = 0): Location.LocationObject => ({
    coords: { ...point, accuracy: 5, speed, altitude: null, altitudeAccuracy: null, heading: null },
    timestamp: now,
  });
  let location: Location.LocationCallback;
  let motion: Location.MotionActivityCallback;
  const pushMotion = async (kind: string, timestamp = now) => {
    const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
      .map((key) => [key, { detected: key === kind, confidence: key === kind ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
    await act(async () => motion({ activities, timestamp }));
  };
  function allow(request = true) {
    if (request) jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({
      ...mockMotionGrant, status: Location.PermissionStatus.GRANTED,
    });
    jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
      location = callback;
      return { remove() {} };
    });
    jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(gps(fixture.point, 20));
    jest.mocked(Location.watchMotionActivityAsync).mockImplementationOnce(async (callback) => {
      motion = callback;
      return { remove() {} };
    });
  }
  async function open() {
    const mounted = await render(<RegisteredApp />);
    allow();
    await press("Start live navigation");
    await screen.findByRole("header", { name: fixture.name });
    await screen.findByText("Walk inside this port to log a visit and unlock its market");
    return mounted;
  }
  async function qualify() {
    now += 31_000;
    for (let sample = 0; sample <= 4; sample++) {
      now += 5_000;
      await pushMotion("walking");
      await act(async () => location(gps({ ...fixture.point, latitude: fixture.point.latitude + sample * .000068 }, 1.5)));
    }
  }

  let appStateListener: ((state: typeof AppState.currentState) => void) | undefined;
  if (fixture.type === "pirates" && fixture.choice === "Stop") {
    jest.spyOn(AppState, "addEventListener").mockImplementation((event, listener) => {
      if (event === "change") appStateListener = listener;
      return { remove() {} };
    });
  }
  const mounted = await open();
  await pushMotion("automotive");
  expect(screen.queryByRole("header", { name: fixture.title })).toBeNull();
  expect(await campaign("live")).toBeNull();
  await qualify();
  await screen.findByRole("header", { name: fixture.title });
  await waitFor(async () => expect((await campaign("live"))?.pendingLiveEncounter?.type).toBe(fixture.type));
  const pending = (await campaign("live"))!;
  expect(rankReads).toHaveBeenCalledTimes(1);
  await act(async () => location(gps()));
  expect(rankReads).toHaveBeenCalledTimes(1);
  await press("Later");
  expect(screen.queryByRole("header", { name: fixture.title })).toBeNull();
  await press("Open encounter alert");
  if (appStateListener) {
    await act(async () => {
      AppState.currentState = "background";
      appStateListener!("background");
    });
    expect(screen.queryByRole("header", { name: fixture.title })).toBeNull();
    expect((await campaign("live"))?.pendingLiveEncounter).toEqual(pending.pendingLiveEncounter);
    now += 1_000;
    allow(false);
    await act(async () => {
      AppState.currentState = "active";
      appStateListener!("active");
    });
    expect(screen.queryByRole("header", { name: fixture.title })).toBeNull();
    await qualify();
    await screen.findByRole("header", { name: fixture.title });
    expect(rankReads).toHaveBeenCalledTimes(1);
  }

  now += 1_000;
  await pushMotion("automotive");
  await act(async () => location(gps(fixture.point, 18)));
  expect(screen.queryByRole("button", { name: fixture.choice })).toBeNull();
  expect((await campaign("live"))?.pendingLiveEncounter).toEqual(pending.pendingLiveEncounter);
  await mounted.unmount();

  await open();
  expect(screen.queryByRole("header", { name: fixture.title })).toBeNull();
  await qualify();
  await screen.findByRole("header", { name: fixture.title });
  const setItem = jest.mocked(AsyncStorage.setItem);
  const save = setItem.getMockImplementation()!;
  let finishSave!: () => void;
  setItem.mockImplementationOnce(async (key, value) => {
    await new Promise<void>((resolve) => { finishSave = resolve; });
    return save(key, value);
  });
  const selected = screen.getByRole("button", { name: fixture.choice });
  await fireEvent.press(selected);
  expect(screen.getByRole("button", { name: fixture.choice }).props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(selected);
  await act(async () => { finishSave(); });
  const writes = setItem.mock.calls.filter(([key]) => key === COUNTY_LIVE_STORAGE_KEY);
  expect(writes.some(([, value]) => decodeGameState(value, "county-live")?.pendingLiveEncounter)).toBe(true);
  await screen.findByText("CONTACT RESOLVED · " + fixture.choice.toUpperCase());
  const expected = resolveLiveContact(pending, fixture.portId, fixture.choice.toLowerCase() as LiveContactChoice);
  await waitFor(async () => expect(await campaign("live")).toEqual(expected));
  expect(screen.queryByRole("header", { name: fixture.title })).toBeNull();
  expect(rankReads).toHaveBeenCalledTimes(1);
});


test("registered Live station trades across two walking-qualified ports and recovers a stale order", async () => {
  const portA = "county:06081";
  const portB = "county:06075";
  const portC = "county:53033";
  const token = "a".repeat(64);
  const sessionKey = "wayfarer.mobile.server-market.session.v1";
  const pendingKey = "wayfarer.mobile.server-market.pending.v1";
  type Snapshot = {
    version: number;
    player: PlayerState;
    markets: { id: string; market: MarketQuote[] }[];
    pendingLiveEncounter: { portId: string } | null;
  };
  const directory = await mkdtemp(join(tmpdir(), "wayfarer-market-lane-"));
  let backend: ReturnType<typeof fork> | undefined;
  let backendExit: Promise<unknown> | undefined;
  let origin = "";
  async function launchBackend() {
    backend = fork(join(__dirname, "../../tools/release-qa/local-trading.mjs"), [directory]);
    backendExit = once(backend, "exit");
    const [port] = await Promise.race([
      once(backend, "message"), backendExit.then(() => { throw new Error("Backend exited"); }),
    ]);
    origin = "http://127.0.0.1:" + port;
    process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = origin;
  }
  async function stopBackend() {
    if (backend) backend.kill();
    await backendExit;
    backend = undefined;
  }
  const originalOrigin = process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
  try {
    await launchBackend();
    await AsyncStorage.setItem(sessionKey, token);
    function call(options: RequestInit = {}) {
      return new Promise<{ status: number; body: Snapshot }>((resolve, reject) => {
        const req = httpRequest(origin + "/v1/live", {
          method: options.method,
          headers: { Authorization: "Bearer " + token, ...(options.headers as Record<string, string>) },
          signal: options.signal ?? undefined,
        }, (res) => {
          const chunks: string[] = [];
          res.setEncoding("utf8").on("data", (chunk) => chunks.push(chunk)).on("error", reject).on("end", () => {
            resolve({ status: res.statusCode!, body: JSON.parse(chunks.join("")) });
          });
        });
        req.on("error", reject).end(typeof options.body === "string" ? options.body : undefined);
      });
    }
    const seen: { kind: string; side?: string }[] = [];
    jest.spyOn(globalThis, "fetch").mockImplementation(async (input, options = {}) => {
      expect(input).toBe(origin + "/v1/live");
      if (typeof options.body === "string") seen.push(JSON.parse(options.body));
      const { status, body } = await call(options);
      return { ok: status < 400, status, json: async () => body } as Response;
    });
    const post = (body: object) => call({ method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: randomUUID(), ...body }) });
    const state = async () => (await call()).body;
    const fuel = (snapshot: Snapshot, id: string) => snapshot.markets.find((item) => item.id === id)!
      .market.find((quote) => quote.commodityId === "ion_fuel")!;
    const buy = /^Buy Ion Fuel,/;
    const sell = /^Sell Ion Fuel,/;
    const a = { latitude: 37.5585, longitude: -122.2711 };
    const b = { latitude: 37.7599, longitude: -122.4384 };
    let now = 8_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const fix = (point: typeof a, speed = 0) => ({ timestamp: now, coords: {
      ...point, speed, accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null,
    } });
    let gps!: Location.LocationCallback;
    const allow = (point: typeof a) => {
      jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({
        ...mockMotionGrant, status: Location.PermissionStatus.GRANTED,
      });
      jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(fix(point));
      jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
        gps = callback;
        return { remove() {} };
      });
    };
    const sample = async (point: typeof a, kind: "walking" | "automotive" | "stationary", speed: number) => {
      const motion = jest.mocked(Location.watchMotionActivityAsync).mock.calls.at(-1)![0];
      const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
        .map((name) => [name, { detected: name === kind, confidence: name === kind ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
      await act(async () => {
        motion({ activities, timestamp: now });
        gps(fix(point, speed));
      });
    };
    async function walk(point: typeof a) {
      for (let step = 0; step <= 4; step++) {
        now += 5_000;
        await sample({ ...point, latitude: point.latitude + step * .000068 }, "walking", 1.5);
      }
    }
    downloaded.restart();
    downloaded.offline(false);
    const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
    const app = await render(<RegisteredApp />);
    await tab("Station");
    expect(screen.getByText("Market encrypted")).toBeTruthy();
    await tab("Compass");
    expect(screen.getByTestId("port-compass")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /chart|map/i })).toBeNull();
    await tab("Bridge");
    allow(a);
    await press("Start live navigation");
    await screen.findByText("Arrived in San Mateo");
    await walk(a);
    await screen.findByRole("button", { name: "Enter station market" });
    await press("Enter station market");
    const start = await state();
    const ask = fuel(start, portA).ask;
    const units = () => screen.getByLabelText("Ion Fuel units");
    await fireEvent.changeText(units(), "0");
    expect(screen.getByRole("button", { name: "Buy Ion Fuel" })).toBeDisabled();
    await fireEvent.changeText(units(), "999");
    expect(screen.getByRole("button", { name: "Buy Ion Fuel" })).toBeDisabled();
    expect(seen.map(({ kind }) => kind)).toEqual(["arrive"]);
    await fireEvent.changeText(units(), "2");
    expect(await screen.findByRole("button", { name: "Buy Ion Fuel, " + (ask * 2) + " credits" })).toBeEnabled();
    await press(buy);
    await screen.findByText("Bought 2 × Ion Fuel at San Mateo");
    expect(screen.getByText("Paid " + (ask * 2) + " cr · " + ask + " cr per unit")).toBeTruthy();
    const bought = await state();
    expect(bought.player).toMatchObject({ credits: 900 - ask * 2, cargo: { ion_fuel: 2 } });
    expect(fuel(bought, portA).stock).toBe(fuel(start, portA).stock - 2);

    now += 1_000;
    await sample(b, "automotive", 22);
    await screen.findByText("Market encrypted");
    expect(await state()).toEqual(bought);
    await tab("Compass");
    expect(screen.getByText("San Francisco")).toBeTruthy();
    expect(screen.getByLabelText(/^San Mateo, .* true$/)).toBeTruthy();
    await tab("Station");
    for (let index = 0; index < 5; index++) {
      now += 5_000;
      await sample(b, "stationary", 0);
    }
    expect(await state()).toEqual(bought);
    now += 31_000;
    await walk(b);
    await waitFor(async () => expect((await state()).markets.map(({ id }) => id)).toEqual([portA, portB]));
    const arrival = await state();
    if (arrival.pendingLiveEncounter?.portId === portB) {
      await tab("Bridge");
      await press("Stop");
      await tab("Station");
    }
    await screen.findByRole("button", { name: sell });
    const beforeSale = await state();
    const bid = fuel(beforeSale, portB).bid;
    const malformed = { kind: "trade", portId: portB, version: beforeSale.version,
      side: "sell", commodityId: "ion_fuel", quantity: 1, unitPrice: bid };
    expect((await post({ ...malformed, quantity: 0 })).status).toBe(400);
    expect((await post({ ...malformed, unitPrice: bid + 1 })).status).toBe(422);
    expect(await state()).toEqual(beforeSale);

    // A separate synthetic checkout advances the revision while the UI still displays the old one.
    expect((await post({ kind: "arrive", portId: portC, version: beforeSale.version })).status).toBe(200);
    await press(sell);
    await screen.findByText(/Market changed\./);
    expect(await AsyncStorage.getItem(pendingKey)).toBeNull();
    expect((await state()).player).toEqual(beforeSale.player);
    expect(screen.queryByText("Sold 1 × Ion Fuel at San Francisco")).toBeNull();
    expect(screen.getByRole("button", { name: sell })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Reconnect to trade server" })).toBeNull();
    await press(sell);
    await screen.findByText("Sold 1 × Ion Fuel at San Francisco");
    expect(screen.getByText("Proceeds " + bid + " cr · " + bid + " cr per unit")).toBeTruthy();
    expect(screen.getByText("Purchase cost " + ask + " cr · " + (bid < ask ? "Loss" : "Profit") + " " + Math.abs(bid - ask) + " cr")).toBeTruthy();
    const sold = await state();
    expect(sold.player).toMatchObject({ credits: beforeSale.player.credits + bid, cargo: { ion_fuel: 1 } });
    expect(fuel(sold, portB).stock).toBe(fuel(beforeSale, portB).stock + 1);
    expect(fuel(sold, portA)).toEqual(fuel(bought, portA));
    expect(seen.filter(({ kind, side }) => kind === "trade" && side === "sell")).toHaveLength(2);

    await app.unmount();
    await stopBackend();
    await launchBackend();
    await render(<RegisteredApp />);
    await tab("Station");
    await screen.findByText("Market encrypted");
    await screen.findByText("Proceeds " + bid + " cr · " + bid + " cr per unit");
    expect(await state()).toEqual(sold);
    expect(seen.filter(({ kind }) => kind === "trade")).toHaveLength(3);
    expect(await AsyncStorage.getItem(pendingKey)).toBeNull();
  } finally {
    if (originalOrigin === undefined) delete process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
    else process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = originalOrigin;
    await stopBackend();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

const nationalAtlas = process.env.WAYFARER_ATLAS_TEST_DATA;
const releasePhase = process.env.WAYFARER_QA_PHASE;
if (releasePhase) test("Live order survives application process death", async () => {
  const directory = process.env.WAYFARER_QA_DIRECTORY!;
  const origin = process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL!;
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(["interrupt", "recover"]).toContain(releasePhase);
  const command = process.env.WAYFARER_QA_COMMAND ?? "trade";
  const trade = command === "trade";
  const committed = process.env.WAYFARER_QA_FAULT === "after-commit";
  const storageFile = join(directory, "client.json");
  const interruptionFile = join(directory, "interrupted.json");
  const sessionKey = "wayfarer.mobile.server-market.session.v1";
  const pendingKey = "wayfarer.mobile.server-market.pending.v1";
  const token = "a".repeat(64);
  const durableKeys = new Set([sessionKey, pendingKey]);
  const entries: Record<string, string> = releasePhase === "interrupt"
    ? { [sessionKey]: token }
    : JSON.parse(readFileSync(storageFile, "utf8"));
  await AsyncStorage.multiSet(Object.entries(entries));
  function persistEntries() {
    writeFileSync(storageFile + ".tmp", JSON.stringify(entries));
    renameSync(storageFile + ".tmp", storageFile);
  }
  jest.spyOn(AsyncStorage, "setItem").mockImplementation(async (key, value) => {
    await AsyncStorage.multiSet([[key, value]]);
    if (!durableKeys.has(key)) return;
    entries[key] = value;
    persistEntries();
  });
  jest.spyOn(AsyncStorage, "removeItem").mockImplementation(async (key) => {
    await AsyncStorage.multiRemove([key]);
    if (!durableKeys.has(key)) return;
    delete entries[key];
    persistEntries();
  });

  function localRequest(options: RequestInit = {}) {
    return new Promise<Response>((resolve, reject) => {
      const request = httpRequest(origin + "/v1/live", {
        method: options.method,
        headers: options.headers as Record<string, string>,
        signal: options.signal ?? undefined,
      }, (response) => {
        response.setEncoding("utf8");
        let body = "";
        response.on("data", (chunk) => { body += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          const status = response.statusCode!;
          resolve({ ok: status >= 200 && status < 300, status, json: async () => JSON.parse(body) } as Response);
        });
      });
      request.on("error", reject);
      request.end(typeof options.body === "string" ? options.body : undefined);
    });
  }

  const posts: string[] = [];
  const receiptIds: string[] = [];
  let online = releasePhase === "interrupt";
  let interruptOrder!: () => void;
  const interrupted = new Promise<void>((resolve) => { interruptOrder = resolve; });
  jest.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    expect(input).toBe(origin + "/v1/live");
    const headers = options?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer " + token);
    if (!online) throw new Error("Synthetic offline launch");
    if (headers["X-Wayfarer-Command"]) receiptIds.push(headers["X-Wayfarer-Command"]);
    if (!options?.body || JSON.parse(String(options.body)).kind !== command) return localRequest(options);

    const encoded = String(options.body);
    posts.push(encoded);
    expect(JSON.parse(readFileSync(storageFile, "utf8"))[pendingKey]).toBe(encoded);
    if (releasePhase === "interrupt") {
      const before = await localRequest({ headers: { Authorization: "Bearer " + token } }).then((reply) => reply.json());
      if (committed) expect((await localRequest(options)).status).toBe(200);
      writeFileSync(interruptionFile, JSON.stringify({ encoded, before }));
      interruptOrder();
      return new Promise<Response>(() => {}); // The parent kills this process before any response is delivered.
    }
    return localRequest(options);
  });

  let now = 8_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  let listener!: Location.LocationCallback;
  const sanMateo = { latitude: 37.5585, longitude: -122.2711 };
  const sanFrancisco = { latitude: 37.7599, longitude: -122.4384 };
  const wrongCountyRecovery = releasePhase === "recover" && !committed;
  const firstPort = wrongCountyRecovery ? sanFrancisco : sanMateo;
  const fix = (port: typeof sanMateo, step = 0) => ({
    timestamp: now,
    coords: {
      latitude: port.latitude + step * .000068, longitude: port.longitude, accuracy: 5, speed: 1.5,
      altitude: null, altitudeAccuracy: null, heading: null,
    },
  });
  jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({
    status: Location.PermissionStatus.GRANTED, granted: true, canAskAgain: true, expires: "never",
  });
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(fix(firstPort));
  jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
    listener = callback;
    return { remove() {} };
  });
  downloaded.offline(false);
  downloaded.restart();

  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  await render(<RegisteredApp />);

  if (releasePhase === "recover") {
    await tab("Station");
    await screen.findByText("Connect to the trade server to use Live markets.");
    expect(JSON.parse(readFileSync(storageFile, "utf8"))).toEqual(entries);
    expect(await AsyncStorage.getItem(pendingKey)).toBe(entries[pendingKey]);
    expect(posts).toEqual([]);
    await tab("Bridge");
  }

  await press("Start live navigation");
  await screen.findByText(wrongCountyRecovery ? "Arrived in San Francisco" : "Arrived in San Mateo");
  const walking = jest.mocked(Location.watchMotionActivityAsync).mock.calls.at(-1)![0];
  const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
    .map((name) => [name, { detected: name === "walking", confidence: name === "walking" ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
  async function qualify(port: typeof sanMateo) {
    for (let step = 0; step <= 4; step++) {
      now += 5_000;
      await act(async () => {
        walking({ activities, timestamp: now });
        listener(fix(port, step));
      });
    }
  }
  await qualify(firstPort);
  await tab("Station");
  if (releasePhase === "interrupt") {
    if (trade) {
      await screen.findByRole("button", { name: /^Buy Ion Fuel,/ });
      await fireEvent.changeText(screen.getByLabelText("Ion Fuel units"), "2");
      await press(/^Buy Ion Fuel,/);
    }
    await interrupted;
    process.stdout.write("WAYFARER_QA_ORDER_INTERRUPTED\n");
    await new Promise<void>(() => {});
    return;
  }

  const { encoded, before } = JSON.parse(readFileSync(interruptionFile, "utf8"));
  expect(entries[pendingKey]).toBe(encoded);
  const order = JSON.parse(encoded);
  const oldQuote = before.markets[0]?.market.find((quote: { commodityId: string }) => quote.commodityId === "ion_fuel");
  online = true;
  if (wrongCountyRecovery) {
    await press("Reconnect to trade server");
    await screen.findByText("An order is pending. Reconnect and retry it from the same port.");
    expect(await AsyncStorage.getItem(pendingKey)).toBe(encoded);
    expect(posts).toEqual([]);
    expect(receiptIds).toEqual([order.id]);
    expect(screen.getByText("Market encrypted")).toBeTruthy();
    now += 31_000;
    await qualify(sanMateo);
    await screen.findByText("Arrived in San Mateo");
    process.stdout.write(`Verified pending San Mateo ${command} stayed queued from San Francisco without a POST.\n`);
  }
  await press("Reconnect to trade server");
  if (trade) {
    await screen.findByText("Bought 2 × Ion Fuel at San Mateo");
    expect(screen.getByText("Concourse · " + (before.player.credits - 2 * oldQuote.ask) + " CR available")).toBeTruthy();
    expect(screen.getByText(new RegExp("^Stock " + (oldQuote.stock - 2) + " · In hold 2 ·"))).toBeTruthy();
  } else {
    await screen.findByText("Concourse · " + before.player.credits + " CR available");
    expect(screen.queryByText("Market encrypted")).toBeNull();
  }
  expect(receiptIds).toEqual(wrongCountyRecovery ? [order.id, order.id] : [order.id]);
  expect(posts).toEqual(committed ? [] : [encoded]);
  await waitFor(() => expect(entries[pendingKey]).toBeUndefined());

  const auth = { Authorization: "Bearer " + token };
  const receipt = await localRequest({ headers: { ...auth, "X-Wayfarer-Command": order.id } }).then((reply) => reply.json());
  expect(receipt).toMatchObject({ applied: true, version: before.version + 1 });
  if (trade) {
    expect(receipt.player).toMatchObject({ credits: before.player.credits - 2 * oldQuote.ask, cargo: { ion_fuel: 2 } });
  } else {
    expect(receipt.player).toEqual(before.player);
    expect(receipt.markets.map(({ id }: { id: string }) => id)).toEqual(["county:06081"]);
  }
  const record = join(directory, createHash("sha256").update(token).digest("hex"));
  const savedRecord = readFileSync(record, "utf8");
  const replay = await localRequest({
    method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: encoded,
  });
  expect(replay.status).toBe(200);
  const { applied: _applied, ...settled } = receipt;
  expect(await replay.json()).toEqual(settled);
  expect(readFileSync(record, "utf8")).toBe(savedRecord);
  expect(JSON.parse(readFileSync(storageFile, "utf8"))).toEqual({ [sessionKey]: token });
}, 40_000);

if (releasePhase) test("Live vehicle cooldown survives application process death", async () => {
  const directory = process.env.WAYFARER_QA_DIRECTORY!;
  const disk = join(directory, "cooldown.txt");
  const cooldown = new File(Paths.document, "live-vehicle-cooldown.v1");
  const vehicleTime = 11_000_000;
  const restarting = releasePhase === "recover";
  if (restarting && existsSync(disk)) cooldown.write(readFileSync(disk, "utf8"));
  const write = cooldown.write;
  jest.spyOn(File.prototype, "write").mockImplementation(function (this: File, data, options) {
    write.call(this, data, options);
    if (this.uri === cooldown.uri) writeFileSync(disk, this.textSync());
  });

  let now = vehicleTime + (restarting ? 5_000 : 0);
  jest.spyOn(Date, "now").mockImplementation(() => now);
  const fix = (step = 0) => ({ timestamp: now, coords: {
    latitude: 37.7599 + step * .000068, longitude: -122.4384, accuracy: 5, speed: 1.5,
    altitude: null, altitudeAccuracy: null, heading: null,
  } });
  let position!: Location.LocationCallback;
  let motion!: Location.MotionActivityCallback;
  jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({ ...mockMotionGrant, status: Location.PermissionStatus.GRANTED });
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(fix());
  jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
    position = callback;
    return { remove() {} };
  });
  jest.mocked(Location.watchMotionActivityAsync).mockImplementationOnce(async (callback) => {
    motion = callback;
    return { remove() {} };
  });
  function activity(kind: "walking" | "automotive") {
    const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
      .map((name) => [name, { detected: name === kind, confidence: name === kind ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
    motion({ activities, timestamp: now });
  }
  async function walk() {
    for (let step = 0; step < 4; step++) {
      now += 5_000;
      await act(async () => { activity("walking"); position(fix(step)); });
    }
  }
  downloaded.offline(false);
  downloaded.restart();
  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  await render(<RegisteredApp />);
  await screen.findByRole("button", { name: "Start live navigation" });
  await press("Start live navigation");
  await screen.findByText("Arrived in San Francisco");
  await screen.findByText("Walk inside this port to log a visit and unlock its market");
  if (!restarting) {
    await act(async () => activity("automotive"));
    process.stdout.write("WAYFARER_QA_ORDER_INTERRUPTED\n");
    await new Promise<void>(() => {});
    return;
  }

  await tab("Station");
  await walk();
  expect(screen.getByText("Market encrypted")).toBeTruthy();
  expect(await campaign("live")).toBeNull();
  expect(readFileSync(disk, "utf8")).toBe(`${vehicleTime + 30_000}\n`);
  // The first new fix must count immediately after the original deadline.
  now = vehicleTime + 25_001;
  await walk();
  await screen.findByRole("button", { name: /^Buy Ion Fuel/ });
  await waitFor(async () => expect((await campaign("live"))?.discoveredPortIds).toEqual(["county:06075"]));
}, 40_000);

(nationalAtlas ? test : test.skip)("registered Live Compass opens a real bundled port on first launch offline", async () => {
  const network = jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline test"));
  const fileRead = jest.mocked(FileSystem.readAsStringAsync);
  fileRead.mockImplementation(async (uri) => {
    const root = "asset:///wayfarer-atlas/";
    if (!uri.startsWith(root)) throw new Error("Not an APK asset");
    const path = uri.slice(root.length);
    return path.startsWith("tiles/")
      ? gunzipSync(readFileSync(join(nationalAtlas!, path + ".gz"))).toString()
      : readFileSync(join(nationalAtlas!, path), "utf8");
  });
  const actual = jest.requireActual<typeof import("../src/atlas/download")>("../src/atlas/download").atlas;
  const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
  const grant = { status: Location.PermissionStatus.GRANTED, granted: true, canAskAgain: true, expires: "never" } as const;
  jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce(grant);
  jest.mocked(Location.watchPositionAsync).mockResolvedValueOnce({ remove: jest.fn() });
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce({
    timestamp: Date.now(),
    coords: { latitude: 37.5585, longitude: -122.2711, accuracy: 5, altitude: null, altitudeAccuracy: null, heading: null, speed: 0 },
  });
  downloaded.use(actual);
  try {
    await render(<RegisteredApp />);
    await press("Start live navigation");
    await screen.findByText("Arrived in San Mateo");
    await tab("Compass");
    expect(screen.getByText("Current port")).toBeTruthy();
    const compass = screen.getByTestId("port-compass");
    expect(within(compass).getByText("San Mateo")).toBeTruthy();
    expect(screen.getByLabelText(/^San Francisco, .* true$/)).toBeTruthy();
    expect(within(screen.getByTestId("port-signal-NE")).getByText("Alameda")).toBeTruthy();
    expect(screen.getByText("North up · Straight-line range")).toBeTruthy();
    expect(screen.queryByText("No heading available")).toBeNull();
    expect(await actual.ranksFor("county:06081")).toEqual({ crime: expect.any(Number), patrol: expect.any(Number) });
    expect(fileRead).toHaveBeenCalledWith("asset:///wayfarer-atlas/counties.json");
    expect(network).not.toHaveBeenCalled();
  } finally {
    downloaded.restart();
    fileRead.mockReset();
  }
});


test.each(["before commit", "after commit", "then damaged locally"] as const)("the registered Live app handles a buy interrupted %s", async (interrupted) => {
  const original = process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
  process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = "https://wayfarer.example.test";
  const time = jest.spyOn(Date, "now");
  let now = 8_000_000;
  time.mockImplementation(() => now);
  const buyRequests: string[] = [];
  const receiptLookups: string[] = [];
  const appliedIds = new Set<string>();
  const base = createCountyPort({ id: "county:06081", name: "San Mateo" });
  const fuel = base.market.find((quote) => quote.commodityId === "ion_fuel")!;
  const { ask, stock } = fuel;
  const bidAfterBuy = fuel.bid + 1;
  const pendingKey = "wayfarer.mobile.server-market.pending.v1";
  const startingCredits = 701;
  const player = { credits: startingCredits, cargoCapacity: 8, cargo: {} as Record<string, number>, hull: 3, maxHull: 3 };
  const snapshot = { version: 0, player, markets: [] as { id: string; market: typeof base.market }[],
    pendingLiveEncounter: null, lastTrade: null as TradeReceipt | null };
  let listener: Location.LocationCallback | undefined;
  const fix = (step = 0) => ({
    timestamp: now,
    coords: {
      latitude: 37.5585 + step * .000068, longitude: -122.2711, accuracy: 5, speed: 1.5,
      altitude: null, altitudeAccuracy: null, heading: null,
    },
  });
  jest.mocked(Location.requestForegroundPermissionsAsync).mockResolvedValueOnce({
    status: Location.PermissionStatus.GRANTED, granted: true, canAskAgain: true, expires: "never",
  });
  jest.mocked(Location.watchPositionAsync).mockImplementationOnce(async (_options, callback) => {
    listener = callback;
    return { remove: jest.fn() };
  });
  jest.mocked(Location.getCurrentPositionAsync).mockResolvedValueOnce(fix());
  downloaded.offline(false);
  downloaded.restart();

  const request = jest.spyOn(globalThis, "fetch").mockImplementation(async (input, options) => {
    expect(input).toBe("https://wayfarer.example.test/v1/live");
    const headers = options?.headers as Record<string, string>;
    expect(headers.Authorization).toMatch(/^Bearer [a-f0-9]{64}$/);
    const encoded = options?.body ? String(options.body) : "";
    const body = encoded ? JSON.parse(encoded) : null;
    if (body?.kind === "arrive") {
      expect(Object.keys(body).sort()).toEqual(["id", "kind", "portId", "version"]);
      expect(body.portId).toBe(base.id);
      snapshot.markets = [{ id: base.id, market: base.market }];
      snapshot.version++;
    } else if (body?.kind === "trade" && body.side === "buy") {
      expect(body).toEqual({ kind: "trade", id: expect.any(String), version: 1,
        portId: base.id, quantity: 2, side: "buy", commodityId: "ion_fuel", unitPrice: ask });
      expect(await AsyncStorage.getItem(pendingKey)).toBe(encoded);
      buyRequests.push(encoded);
      if (buyRequests.length === 1 && interrupted !== "after commit") throw new Error("Order never reached the server");
      snapshot.version++;
      player.credits -= 2 * ask;
      player.cargo.ion_fuel = 2;
      fuel.stock -= 2;
      fuel.bid = bidAfterBuy;
      appliedIds.add(body.id);
      snapshot.lastTrade = { portId: base.id, quantity: 2, side: "buy", commodityId: "ion_fuel", unitPrice: ask, costBasis: 2 * ask };
      if (interrupted === "after commit") throw new Error("Order saved but response lost");
    } else if (body?.kind === "trade") {
      expect(body).toEqual({ kind: "trade", id: expect.any(String), version: 2,
        portId: base.id, quantity: 1, side: "sell", commodityId: "ion_fuel", unitPrice: bidAfterBuy });
      expect(appliedIds.has(body.id)).toBe(false);
      snapshot.version++;
      player.credits += bidAfterBuy;
      player.cargo.ion_fuel--;
      fuel.stock++;
      snapshot.lastTrade = { portId: base.id, quantity: 1, side: "sell", commodityId: "ion_fuel",
        unitPrice: bidAfterBuy, costBasis: ask };
    }
    const command = headers["X-Wayfarer-Command"];
    if (command) receiptLookups.push(command);
    const response = structuredClone(command ? { ...snapshot, applied: appliedIds.has(command) } : snapshot);
    return { ok: true, json: async () => response } as Response;
  });

  try {
    const [[RegisteredApp]] = jest.mocked(registerRootComponent).mock.calls;
    await render(<RegisteredApp />);
    await press("Start live navigation");
    await screen.findByText("Arrived in San Mateo");
    const walk = jest.mocked(Location.watchMotionActivityAsync).mock.calls.at(-1)![0];
    const activities = Object.fromEntries(["automotive", "cycling", "running", "walking", "stationary", "unknown"]
      .map((name) => [name, { detected: name === "walking", confidence: name === "walking" ? 2 : 0 }])) as Location.MotionActivityObject["activities"];
    for (let step = 0; step <= 4; step++) {
      now += 5_000;
      await act(async () => {
        walk({ activities, timestamp: now });
        listener!(fix(step));
      });
    }
    await tab("Station");
    await screen.findByRole("button", { name: `Buy Ion Fuel, ${ask} credits` });
    await fireEvent.changeText(screen.getByLabelText("Ion Fuel units"), "2");
    await press(`Buy Ion Fuel, ${2 * ask} credits`);
    await screen.findByText("Connect to the trade server to use Live markets.");
    expect(screen.getByText(new RegExp(`^Stock ${stock} · In hold 0 ·`))).toBeTruthy();
    expect(screen.getByText(`Concourse · ${startingCredits} CR available`)).toBeTruthy();
    expect(screen.queryByText("Last trade receipt")).toBeNull();
    expect(screen.getByRole("button", { name: `Buy Ion Fuel, ${2 * ask} credits` })).toBeDisabled();
    expect(await AsyncStorage.getItem(pendingKey)).toBe(buyRequests[0]);
    if (interrupted === "then damaged locally") {
      const damaged = JSON.parse(buyRequests[0]);
      delete damaged.quantity;
      const raw = JSON.stringify(damaged);
      await AsyncStorage.setItem(pendingKey, raw);
      await press("Reconnect to trade server");
      await screen.findByText("Unreadable order. Its result is unknown. Reconnect to check again.");
      expect(buyRequests).toHaveLength(1);
      expect(receiptLookups).toEqual([damaged.id]);
      expect(await AsyncStorage.getItem(pendingKey)).toBe(raw);
      // A competing write now occupies the one possible version for this command.
      snapshot.version++;
      await press("Reconnect to trade server");
      await waitFor(async () => expect(await AsyncStorage.getItem(pendingKey)).toBeNull());
      await expectUnreadableArchive(pendingKey, raw);
      expect(buyRequests).toHaveLength(1);
      expect(receiptLookups).toEqual([damaged.id, damaged.id]);
      expect(player.credits).toBe(startingCredits);
      return;
    }
    await press("Reconnect to trade server");
    await screen.findByText("Bought 2 × Ion Fuel at San Mateo");
    expect(screen.getByText(new RegExp(`^Stock ${stock - 2} · In hold 2 ·`))).toBeTruthy();
    expect(screen.getByText(`Concourse · ${startingCredits - 2 * ask} CR available`)).toBeTruthy();
    expect(buyRequests).toEqual(Array(interrupted === "before commit" ? 2 : 1).fill(buyRequests[0]));
    expect(receiptLookups).toEqual([JSON.parse(buyRequests[0]).id]);
    await waitFor(async () => expect(await AsyncStorage.getItem(pendingKey)).toBeNull());

    await fireEvent.changeText(screen.getByLabelText("Ion Fuel units"), "1");
    await press(`Sell Ion Fuel, ${bidAfterBuy} credits`);
    await screen.findByText("Sold 1 × Ion Fuel at San Mateo");
    expect(screen.getByText(new RegExp(`^Stock ${stock - 1} · In hold 1 ·`))).toBeTruthy();
    expect(screen.getByText(`Concourse · ${startingCredits - 2 * ask + bidAfterBuy} CR available`)).toBeTruthy();
    await waitFor(async () => expect(await AsyncStorage.getItem(pendingKey)).toBeNull());
    expect(await AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY)).toBeNull();
  } finally {
    if (original === undefined) delete process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL;
    else process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL = original;
  }
});
