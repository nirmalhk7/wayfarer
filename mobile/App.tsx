import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Haptics from "expo-haptics";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from "react-native-safe-area-context";

import {
  COMMODITIES,
  DELIVERY,
  acceptDelivery,
  completeDelivery,
  deliveryRoute,
  UPGRADE_COST,
  buyUpgrade,
  distanceMeters,
  getRumors,
  orderLimit,
  resolveEncounter,
  trade,
  type Coordinates,
  type GameState,
  type Encounter,
  type MarketQuote,
  type PriceBand,
} from "./src/game/engine";
import {
  cargoUnits,
  formatDistance,
  rumorSummary,
} from "./src/game/presentation";
import { LOCATION_DISABLED, LOCATION_DENIED, MOTION_DENIED, usePortArrival } from "./src/location/usePortArrival";
import { stopLegacyPointTasks } from "./src/location/retiredPointTasks";
import { createCountyCampaign, recordCountyVisit } from "./src/game/countyCampaign";
import { atlas } from "./src/atlas/download";
import { resolveLiveContact, rollLiveEncounter, type LiveContactChoice } from "./src/game/liveEncounters";
import { nearbyPorts } from "./src/atlas/geometry";

import {
  LEGACY_STORAGE_KEY,
  LIVE_RESET_MARKER,
  SUBDIVISION_LIVE_STORAGE_KEY,
  COUNTY_LIVE_STORAGE_KEY,
  decodeGameState,
  restoreTrainingGame,
  encodeGameState,
  storageKeyForMode,
  type CampaignMode,
} from "./src/persistence";
import { preserveUnreadableValue, removeUnreadableArchives } from "./src/preserveUnreadableValue";
import {
  activeDockedPort,
  createLatestWriteQueue,
  resolveCoordinatorTransition,
  updateCampaign,
  type Campaigns,
} from "./src/ui/campaignState";
import {
  applyCoordinatorSample,
  createDockingCoordinator,
  selectDockingTarget,

} from "./src/ui/dockingCoordinator";
import { clearPersistedDockingCoordinator } from "./src/ui/dockingSessionStore";
import { COCKPIT as COLORS } from "./src/ui/cockpitTheme";
import { FlightScene } from "./src/ui/FlightScene";
import { LIVE_PENDING_ORDER_KEY, networkMarketAvailable, useServerMarket } from "./src/network/liveMarket";
import { PortCompass, type PortReading } from "./src/ui/PortCompass";
import { compassDirection, placeName } from "./src/game/compass";
import { createNorthCoastTraining, NORTH_COAST_ORIGIN, territoryAt, usesNorthCoastTrainingMap } from "./src/territories/northCoast";

async function clearRetiredLiveData() {
  await AsyncStorage.setItem(storageKeyForMode("live"), LIVE_RESET_MARKER);
  await stopLegacyPointTasks();
  await Promise.all([
    clearPersistedDockingCoordinator(),
    AsyncStorage.removeItem(LEGACY_STORAGE_KEY),
    AsyncStorage.removeItem(SUBDIVISION_LIVE_STORAGE_KEY),
    removeUnreadableArchives(COUNTY_LIVE_STORAGE_KEY),
    removeUnreadableArchives(LIVE_PENDING_ORDER_KEY),
  ]);
}

type Tab = "bridge" | "compass" | "market" | "ship";

function Button({
  label,
  accessibilityLabel = label,
  onPress,
  disabled = false,
  tone = "lime",
  compact = false,
  selected,
}: {
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  tone?: "lime" | "ghost" | "danger";
  compact?: boolean;
  selected?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        compact && styles.buttonCompact,
        tone === "lime" && styles.buttonLime,
        tone === "ghost" && styles.buttonGhost,
        tone === "danger" && styles.buttonDanger,
        disabled && styles.buttonDisabled,
        pressed && !disabled && styles.buttonPressed,
      ]}
    >
      <Text style={[styles.buttonLabel, disabled ? styles.buttonLabelDisabled
        : tone !== "ghost" && styles.buttonLabelDark]}>{label}</Text>
    </Pressable>
  );
}

function SectionHeader({ title }: { title: string }) {
  return <Text accessibilityRole="header" style={styles.sectionTitle}>{title}</Text>;
}

function Stat({ label, value, warning = false }: { label: string; value: string; warning?: boolean }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={[styles.statValue, warning && styles.warning]}>{value}</Text>
    </View>
  );
}

function BandPill({ band }: { band: PriceBand }) {
  return (
    <View style={[
      styles.band,
      band === "cheap" && styles.bandCheap,
      band === "expensive" && styles.bandExpensive,
    ]}>
      <Text style={styles.bandText}>{band.toUpperCase()}</Text>
    </View>
  );
}

function MarketRow({ quote, game, onOrder, disabled }: {
  quote: MarketQuote;
  game: GameState;
  onOrder: (side: "buy" | "sell", quantity: number) => void;
  disabled?: boolean;
}) {
  const commodity = COMMODITIES.find((item) => item.id === quote.commodityId)!;
  const [units, setUnits] = useState("1");
  const quantity = Number(units);
  const valid = /^\d+$/.test(units) && Number.isSafeInteger(quantity) && quantity > 0;
  const maxBuy = orderLimit(game, quote, "buy");
  const maxSell = orderLimit(game, quote, "sell");
  const canBuy = valid && quantity <= maxBuy;
  const canSell = valid && quantity <= maxSell;
  const buyLabel = canBuy ? `Buy · ${quote.ask * quantity} cr` : "Buy";
  const sellLabel = canSell ? `Sell · ${quote.bid * quantity} cr` : "Sell";
  return (
    <View style={styles.marketRow}>
      <View style={styles.commodityIdentity}>
        <View style={styles.commodityBadge}><Text style={styles.commodityBadgeText}>{commodity.symbol}</Text></View>
        <View style={styles.flexOne}>
          <Text style={styles.commodityName}>{commodity.name}</Text>
          <Text style={styles.commodityMeta}>Buy {quote.ask} cr · Sell {quote.bid} cr per unit</Text>
          <Text style={styles.commodityMeta}>Stock {quote.stock} · In hold {game.player.cargo[quote.commodityId] ?? 0} · Can buy {maxBuy}</Text>
        </View>
      </View>
      <View style={styles.tradeButtons}>
        <View>
          <Text style={styles.commodityMeta}>Units</Text>
          <TextInput
            accessibilityLabel={`${commodity.name} units`}
            keyboardType="number-pad"
            maxLength={12}
            onChangeText={setUnits}
            selectTextOnFocus
            selectionColor={COLORS.frame}
            cursorColor={COLORS.signal}
            style={styles.orderQuantity}
            value={units}
          />
        </View>
        <Button compact disabled={disabled || !canBuy} label={buyLabel}
          accessibilityLabel={`Buy ${commodity.name}${canBuy ? `, ${quote.ask * quantity} credits` : ""}`}
          onPress={() => onOrder("buy", quantity)} />
        <Button compact disabled={disabled || !canSell} label={sellLabel}
          accessibilityLabel={`Sell ${commodity.name}${canSell ? `, ${quote.bid * quantity} credits` : ""}`}
          onPress={() => onOrder("sell", quantity)} tone="ghost" />
      </View>
    </View>
  );
}

function CargoContract({ game, dockedPortId, saving, onAccept, onDeliver }: {
  game: GameState;
  dockedPortId: string | undefined;
  saving: boolean;
  onAccept: () => void;
  onDeliver: () => void;
}) {
  const route = deliveryRoute(game);
  if (!route) return null;
  const delivery = game.delivery;
  return (
    <View style={[styles.receipt, styles.contract]}>
      <View style={styles.contractHeading}>
        <Text style={styles.receiptTitle} accessibilityRole="header">{DELIVERY.title}</Text>
        <Text style={styles.contractReward}>Reward {DELIVERY.reward} cr</Text>
      </View>
      <Text style={styles.receiptLine}>
        {route.origin.name} → {route.destination.name} · {DELIVERY.quantity} Ion Fuel
      </Text>
      {!delivery && <>
        <Text style={styles.receiptLine}>Dock at {route.origin.name} to accept.</Text>
        <Button label="Accept cargo contract" disabled={saving || Boolean(game.encounter) || dockedPortId !== route.origin.id}
          onPress={onAccept} tone="ghost" />
      </>}
      {delivery?.status === "active" && <>
        <Text style={styles.receiptLine} accessibilityLiveRegion="polite">{delivery.loaded} / {DELIVERY.quantity} Ion Fuel reserved</Text>
        <Text style={styles.receiptLine}>{delivery.loaded < DELIVERY.quantity
          ? `Buy Ion Fuel at ${route.origin.name}. Your contract fuel is reserved from sale.`
          : `Select ${route.destination.name} on the compass and dock there to deliver.`}</Text>
        <Button label="Deliver reserved cargo" disabled={saving || Boolean(game.encounter)
          || dockedPortId !== route.destination.id || delivery.loaded < DELIVERY.quantity}
          onPress={onDeliver} tone="ghost" />
      </>}
      {delivery?.status === "delivered" && <Text style={styles.receiptLine}>Delivered · {DELIVERY.reward} cr paid</Text>}
    </View>
  );
}

function LastTrade({ game, onUpgrades }: { game: GameState; onUpgrades: () => void }) {
  const receipt = game.lastTrade;
  if (!receipt) return null;
  const commodity = COMMODITIES.find((item) => item.id === receipt.commodityId);
  const port = game.ports.find(({ id }) => id === receipt.portId);
  const total = receipt.unitPrice * receipt.quantity;
  const profit = receipt.side === "sell" && receipt.costBasis !== null ? total - receipt.costBasis : null;
  return (
    <View style={styles.receipt}>
      <Text style={styles.receiptTitle} accessibilityRole="header">Last trade receipt</Text>
      <Text style={styles.receiptLine}>
        {`${receipt.side === "buy" ? "Bought" : "Sold"} ${receipt.quantity} × ${commodity?.name} at ${port ? placeName(port.name) : "port"}`}
      </Text>
      <Text style={styles.receiptLine}>
        {`${receipt.side === "buy" ? "Paid" : "Proceeds"} ${total} cr · ${receipt.unitPrice} cr per unit`}
      </Text>
      {receipt.side === "sell" && <Text style={styles.receiptLine}>{profit === null
        ? "Purchase cost unavailable for cargo from an older save."
        : `Purchase cost ${receipt.costBasis} cr · ${profit < 0 ? "Loss" : "Profit"} ${Math.abs(profit)} cr`}</Text>}
      {(profit ?? 0) > 0 && <Button label="View ship upgrades" onPress={onUpgrades} tone="ghost" />}
    </View>
  );
}

function Dialog({ children, onClose, visible = true }: {
  children: React.ReactNode;
  onClose: () => void;
  visible?: boolean;
}) {
  return (
    <Modal transparent visible={visible} onRequestClose={onClose}>
      <ScrollView contentContainerStyle={styles.modalScrim}>
        <View style={styles.encounterCard} accessibilityViewIsModal>{children}</View>
      </ScrollView>
    </Modal>
  );
}

function EncounterModal({ game, onResolve }: {
  game: GameState;
  onResolve: (choice: "run" | "pay" | "fight" | "help") => void;
}) {
  const encounter = game.encounter;
  if (!encounter) return null;
  const distress = encounter.type === "distress";
  const copy = encounter.type === "pirates"
    ? "Raiders have locked weapons. Your cargo or your hull may pay the toll."
    : encounter.type === "customs"
      ? "A customs cutter requests manifest verification and an expedited inspection fee."
      : "A damaged courier is broadcasting a weak rescue signal.";
  return (
    <Dialog onClose={() => { /* Resolve the encounter before returning to flight. */ }}>
      <Text style={styles.alertCode}>PRIORITY CONTACT · SEVERITY {encounter.severity}</Text>
      <Text style={styles.encounterTitle}>{encounter.type.toUpperCase()}</Text>
      <Text style={styles.encounterCopy}>{copy}</Text>
      <View style={styles.encounterActions}>
        {distress ? (
          <>
            <Button label="RENDER AID" onPress={() => onResolve("help")} />
            <Button label="BREAK CONTACT" onPress={() => onResolve("run")} tone="ghost" />
          </>
        ) : (
          <>
            <Button label="FIGHT" onPress={() => onResolve("fight")} tone="danger" />
            <Button label="PAY" onPress={() => onResolve("pay")} />
            <Button label="RUN" onPress={() => onResolve("run")} tone="ghost" />
          </>
        )}
      </View>
    </Dialog>
  );
}

export default function App() {
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <Wayfarer trainingHarness={false} />
    </SafeAreaProvider>
  );
}

/** The development-only entry used by automated tests of historical saves. */
export function TrainingTestApp() {
  return __DEV__ ? (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <Wayfarer trainingHarness />
    </SafeAreaProvider>
  ) : <App />;
}

function LiveContactAlert({ contact, saving, onChoice, onLater }: {
  contact: Encounter;
  saving: boolean;
  onChoice: (choice: LiveContactChoice) => void;
  onLater: () => void;
}) {
  const pirates = contact.type === "pirates";
  return (
    <Dialog onClose={onLater}>
      <Text accessibilityRole="header" style={styles.encounterTitle}>{pirates ? "Pirate contact" : "Customs patrol"}</Text>
      <Text style={styles.encounterCopy}>
        {pirates ? "Stopping pays the raiders' toll." : "Stopping accepts inspection and pays the inspection fee."}
        {" "}Surrender pays a larger settlement.
      </Text>
      <View style={styles.encounterActions}>
        <Button label="Evade" onPress={() => onChoice("evade")} disabled={saving} tone="ghost" />
        <Button label="Stop" onPress={() => onChoice("stop")} disabled={saving} />
        <Button label="Surrender" onPress={() => onChoice("surrender")} disabled={saving} tone="ghost" />
        <Button label="Fight" onPress={() => onChoice("fight")} disabled={saving} tone="danger" />
        <Button label="Later" onPress={onLater} disabled={saving} tone="ghost" />
      </View>
    </Dialog>
  );
}

function Wayfarer({ trainingHarness }: { trainingHarness: boolean }) {
  const initialCampaigns = useMemo<Campaigns>(() => {
    const live = createCountyCampaign();
    return { live, training: trainingHarness ? createNorthCoastTraining() : live };
  }, [trainingHarness]);
  const [campaigns, setCampaigns] = useState<Campaigns>(initialCampaigns);
  const [mode, setMode] = useState<CampaignMode>(trainingHarness ? "training" : "live");
  const [saveReady, setSaveReady] = useState(false);
  const networkLive = mode === "live" && networkMarketAvailable();
  const [trainingPosition, setTrainingPosition] = useState<Coordinates>(NORTH_COAST_ORIGIN);
  const [trainingTarget, setTrainingTarget] = useState("port-0");
  const [coordinator, setCoordinator] = useState(() =>
    createDockingCoordinator({ id: "port-0", coords: NORTH_COAST_ORIGIN }));
  const [tab, setTab] = useState<Tab>("bridge");
  const [stationPanel, setStationPanel] = useState<"contracts" | "trade">("contracts");
  const [booting, setBooting] = useState(true);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [liveRequested, setLiveRequested] = useState(false);
  const [liveStartAttempt, setLiveStartAttempt] = useState(0);
  const live = usePortArrival(saveReady && mode === "live" && liveRequested, liveStartAttempt);
  const [resetMode, setResetMode] = useState<CampaignMode | null>(null);
  const [resetting, setResetting] = useState(false);
  const [trainingSaving, setTrainingSaving] = useState(false);
  const trainingSavingRef = useRef(false);
  const contactSavingRef = useRef(false);
  const [contactSaving, setContactSaving] = useState(false);
  const liveMarketSavingRef = useRef(false);
  const [liveMarketSaving, setLiveMarketSaving] = useState(false);
  const queuedLiveSave = useRef<GameState | undefined>(undefined);
  const [dismissedContact, setDismissedContact] = useState<string>();
  const resetInProgress = useRef(false);
  const liveResetCleanupPending = useRef(false);
  const emptyTrainingSave = useRef<GameState | null>(null);
  const locationStatus = liveRequested || liveStartAttempt > 0 ? live.presence.status : "Location not active";
  const motionDenied = liveRequested && live.motion === MOTION_DENIED;
  const locationSettings = locationStatus === LOCATION_DISABLED || locationStatus === LOCATION_DENIED || motionDenied;
  const [notice, setNotice] = useState("WELCOME, CAPTAIN");
  const campaignsRef = useRef(campaigns);
  // Live visits and orders share the latest in-memory state between renders.
  const publishLiveCampaign = useCallback((next: GameState) => {
    if (campaignsRef.current.live === next) return;
    campaignsRef.current = { ...campaignsRef.current, live: next };
    setCampaigns((previous) => ({ ...previous, live: next }));
  }, []);
  const liveSaveQueue = useRef(createLatestWriteQueue<GameState | null>(async (snapshot) => {
    if (!snapshot) {
      await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, LIVE_RESET_MARKER);
      liveResetCleanupPending.current = true;
      publishLiveCampaign(initialCampaigns.live);
      setDismissedContact(undefined);
    }
    // Keep the reset marker in storage until legacy cleanup succeeds.
    if (liveResetCleanupPending.current) {
      await clearRetiredLiveData();
      liveResetCleanupPending.current = false;
    }
    if (snapshot) await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, encodeGameState(snapshot));
  }));
  const trainingSaveQueue = useRef(createLatestWriteQueue<GameState | null>(async (snapshot) => {
    const key = storageKeyForMode("training");
    if (snapshot) await AsyncStorage.setItem(key, encodeGameState(snapshot));
    else {
      await removeUnreadableArchives(key);
      await AsyncStorage.removeItem(key);
    }
  }));
  const finishLiveReset = useCallback(async () => {
    setLiveRequested(false);
    await liveSaveQueue.current.writeThrough(null);
    setNotice("LIVE GAME DATA RESET");
  }, []);
  const remote = useServerMarket(networkLive && saveReady, finishLiveReset);

  const livePort = live.compassPosition ? live.presence.port : null;
  const serverGame = useMemo(() => {
    const synced = remote.snapshot;
    if (!synced) return initialCampaigns.live;
    const ports = synced.markets.map(({ id, market }) => ({
      id, market, name: (livePort?.id === id ? livePort.name : campaigns.live.ports.find((port) => port.id === id)?.name)
        ?? "Visited port",
      callsign: id, position: initialCampaigns.live.origin,
    }));
    return {
      ...initialCampaigns.live, ports, player: synced.player,
      pendingLiveEncounter: synced.pendingLiveEncounter ?? undefined,
      lastTrade: synced.lastTrade ?? undefined,
      discoveredPortIds: ports.map(({ id }) => id),
    };
  }, [remote.snapshot, initialCampaigns, livePort, campaigns.live.ports]);
  const game = networkLive ? serverGame : campaigns[mode];
  const selectedPort = mode === "training"
    ? campaigns.training.ports.find(({ id }) => id === trainingTarget) ?? campaigns.training.ports[0]
    : undefined;
  const pendingContact = (networkLive ? serverGame : campaigns.live).pendingLiveEncounter;
  const safeContact = mode === "live" && live.eligible && pendingContact?.portId === livePort?.id ? pendingContact : undefined;
  const liveMarket = live.eligible && livePort && !safeContact
    ? game.ports.find((port) => port.id === livePort.id) ?? null
    : null;
  const dockedPort = mode === "live" ? liveMarket : activeDockedPort(game, coordinator);
  const berthed = mode === "live" ? Boolean(dockedPort) : Boolean(selectedPort && dockedPort?.id === selectedPort.id);
  const trainingPlace = selectedPort && usesNorthCoastTrainingMap(game)
    ? territoryAt(selectedPort.position)?.name : undefined;
  const selectedDistance = selectedPort ? distanceMeters(trainingPosition, selectedPort.position) : 0;
  const usedCargo = cargoUnits(game.player.cargo);
  const compassPosition = mode === "live" ? live.compassPosition : trainingPosition;
  const compassTile = live.compassTile;
  const currentPortId = mode === "live" ? livePort?.id : dockedPort?.id;
  const visitedIds = mode === "training" ? game.discoveredPortIds : undefined;
  const compassReadings = useMemo<PortReading[]>(() => {
    if (tab !== "compass") return [];
    if (mode === "training") {
      return game.ports.map((port) => ({
        id: port.id,
        name: port.name,
        detail: visitedIds?.includes(port.id) ? "visited" : "unvisited",
        direction: compassPosition && compassDirection(compassPosition, port.position),
      }));
    }
    return compassPosition && compassTile ? nearbyPorts(compassTile, compassPosition, currentPortId) : [];
  }, [tab, mode, game.ports, visitedIds, compassPosition, currentPortId, compassTile]);
  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      if (tab === "bridge") return false;
      setTab("bridge");
      return true;
    });
    return () => back.remove();
  }, [tab]);

  useEffect(() => {
    campaignsRef.current = { ...campaignsRef.current, training: campaigns.training };
  }, [campaigns.training]);

  useEffect(() => {
    let cancelled = false;
    async function restore() {
      try {
        const [countyRaw, subdivisionRaw, oldLiveRaw, trainingRaw, legacyRaw] = await Promise.all([
          AsyncStorage.getItem(COUNTY_LIVE_STORAGE_KEY),
          AsyncStorage.getItem(SUBDIVISION_LIVE_STORAGE_KEY),
          AsyncStorage.getItem(storageKeyForMode("live")),
          trainingHarness ? AsyncStorage.getItem(storageKeyForMode("training")) : null,
          AsyncStorage.getItem(LEGACY_STORAGE_KEY),
        ]);
        const resetPending = countyRaw === LIVE_RESET_MARKER
          || (!countyRaw && (subdivisionRaw === LIVE_RESET_MARKER || (!subdivisionRaw && oldLiveRaw === LIVE_RESET_MARKER)));
        if (resetPending) {
          await AsyncStorage.setItem(COUNTY_LIVE_STORAGE_KEY, LIVE_RESET_MARKER);
          await clearRetiredLiveData();
        } else await stopLegacyPointTasks().catch(() => {});
        if (cancelled) return;
        const savedCounty = decodeGameState(countyRaw, "county-live");
        if (!resetPending && countyRaw !== null && !savedCounty) {
          await preserveUnreadableValue(COUNTY_LIVE_STORAGE_KEY, countyRaw);
          if (cancelled) return;
        }
        const previous = resetPending ? null : decodeGameState(subdivisionRaw, "subdivision-live")
          ?? decodeGameState(oldLiveRaw ?? legacyRaw, "live");
        const nextLive = savedCounty ?? (previous ? createCountyCampaign(previous) : initialCampaigns.live);
        const savedTraining = restoreTrainingGame(trainingRaw);
        if (trainingRaw !== null && !savedTraining) {
          await preserveUnreadableValue(storageKeyForMode("training"), trainingRaw);
          if (cancelled) return;
        }
        const nextTraining = savedTraining ?? initialCampaigns.training;
        campaignsRef.current = { live: nextLive, training: nextTraining };
        setCampaigns(campaignsRef.current);
        if (trainingHarness) {
          setTrainingPosition(nextTraining.origin);
          setCoordinator(createDockingCoordinator({ id: nextTraining.ports[0].id, coords: nextTraining.origin }));
        }
        setSaveReady(true);
        setBooting(false);
      } catch {
        if (!cancelled) setRestoreFailed(true);
      }
    }
    void restore();
    return () => { cancelled = true; };
  }, [initialCampaigns, restoreAttempt, trainingHarness]);

  const walkPortId = live.eligible ? livePort?.id : undefined;
  useEffect(() => {
    if (!networkLive || !walkPortId || !remote.snapshot || remote.busy || remote.pending || remote.status
      || serverGame.discoveredPortIds.includes(walkPortId)) return;
    void remote.perform({ kind: "arrive", portId: walkPortId }, undefined, () => live.eligiblePortId() === walkPortId);
  }, [networkLive, walkPortId, remote.snapshot, remote.busy, remote.pending, remote.status, remote.perform, serverGame, live.eligiblePortId]);

  useEffect(() => {
    if (networkLive || !saveReady || !livePort || !live.eligible || live.eligiblePortId() !== livePort.id
      || resetInProgress.current || contactSavingRef.current) return;
    const current = campaignsRef.current.live;
    if (current.discoveredPortIds.includes(livePort.id)) {
      publishLiveCampaign(recordCountyVisit(current, livePort));
      return;
    }
    let cancelled = false;
    void atlas.ranksFor(livePort.id).then((ranks) => {
      if (cancelled || resetInProgress.current || contactSavingRef.current || live.eligiblePortId() !== livePort.id) return;
      const game = campaignsRef.current.live;
      const first = !game.discoveredPortIds.includes(livePort.id);
      const next = recordCountyVisit(game, livePort);
      const contact = first && !game.pendingLiveEncounter ? rollLiveEncounter(game.seed, livePort.id, ranks) : undefined;
      publishLiveCampaign(contact ? { ...next, pendingLiveEncounter: contact } : next);
    });
    return () => { cancelled = true; };
  }, [networkLive, livePort, live.eligible, saveReady, contactSaving, publishLiveCampaign]);

  const liveCampaign = campaigns.live;
  const trainingCampaign = campaigns.training;
  useEffect(() => {
    // Wait for a pending market action to commit before writing a newer visit snapshot.
    if (!saveReady || resetInProgress.current || liveMarketSavingRef.current || liveCampaign !== campaignsRef.current.live
      || liveCampaign === queuedLiveSave.current || liveCampaign.discoveredPortIds.length === 0) return;
    queuedLiveSave.current = liveCampaign;
    void liveSaveQueue.current.schedule(liveCampaign)
      .catch(() => {
        if (queuedLiveSave.current === liveCampaign) queuedLiveSave.current = undefined;
        if (!liveMarketSavingRef.current && liveCampaign === campaignsRef.current.live) {
          setNotice("SAVE FAILED · LIVE CAMPAIGN REMAINS IN MEMORY");
        }
      });
  }, [liveCampaign, saveReady, liveMarketSaving]);

  useEffect(() => {
    if (!trainingHarness || !saveReady || resetInProgress.current || trainingCampaign === emptyTrainingSave.current) return;
    void trainingSaveQueue.current.schedule(trainingCampaign)
      .catch(() => setNotice("SAVE FAILED · TRAINING CAMPAIGN REMAINS IN MEMORY"));
  }, [trainingCampaign, saveReady, trainingHarness]);

  async function resetCampaign() {
    if (!resetMode || resetInProgress.current || trainingSavingRef.current || contactSavingRef.current
      || liveMarketSavingRef.current || (networkLive && remote.busy)) return;
    const target = resetMode;
    resetInProgress.current = true;
    setResetting(true);
    try {
      if (target === "live") {
        if (networkLive) {
          const confirmed = await remote.perform({ kind: "reset" });
          if (!confirmed) {
            setNotice("RESET INCOMPLETE · RECONNECT TO THE TRADE SERVER");
            return;
          }
        } else await finishLiveReset();
      } else {
        await trainingSaveQueue.current.writeThrough(null);
        const fresh = initialCampaigns.training;
        emptyTrainingSave.current = fresh;
        setCampaigns((current) => ({ ...current, training: fresh }));
        const port = fresh.ports[0];
        setCoordinator(createDockingCoordinator({ id: port.id, coords: port.position }));
        setTrainingPosition(fresh.origin);
        setTrainingTarget(port.id);
        setNotice("TRAINING GAME DATA RESET");
      }
      setResetMode(null);
    } catch {
      setNotice("RESET INCOMPLETE · TRY AGAIN");
    } finally {
      resetInProgress.current = false;
      setResetting(false);
    }
  }

  function mutate(action: (current: GameState) => GameState, success: string) {
    if (resetInProgress.current || trainingSavingRef.current) return;
    if (mode === "live" && (!live.eligiblePortId() || safeContact || contactSavingRef.current || liveMarketSavingRef.current)) return;
    try {
      const base = campaignsRef.current[mode];
      const updated = action(base);
      if (mode === "live") publishLiveCampaign(updated);
      else setCampaigns((current) => current.training === base
        ? updateCampaign(current, "training", () => updated)
        : current);
      setNotice(success);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      setNotice(error instanceof Error ? error.message.toUpperCase() : "COMMAND REJECTED");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
  }

  async function saveDockedTrainingAction(
    action: (current: GameState) => GameState,
    message: string,
    saveError?: string,
  ) {
    if (mode !== "training" || trainingSavingRef.current || resetInProgress.current || !dockedPort) return;
    trainingSavingRef.current = true;
    setTrainingSaving(true);
    try {
      const current = campaignsRef.current[mode];
      if (activeDockedPort(current, coordinator)?.id !== dockedPort.id) return;
      const next = action(current);
      await trainingSaveQueue.current.writeThrough(next).catch((error: unknown) => {
        throw saveError ? new Error(saveError) : error;
      });
      campaignsRef.current = updateCampaign(campaignsRef.current, mode, () => next);
      setCampaigns((previous) => updateCampaign(previous, mode, () => next));
      setNotice(message);
      return true;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Contract could not be saved. Try again.");
      return false;
    } finally {
      trainingSavingRef.current = false;
      setTrainingSaving(false);
    }
  }

  function simulateQualification() {
    if (!selectedPort || trainingSavingRef.current) return;
    let next = createDockingCoordinator({ id: selectedPort.id, coords: selectedPort.position });
    const start = Date.now();
    for (let elapsed = 0; elapsed <= 600_000; elapsed += 15_000) {
      next = applyCoordinatorSample(next, {
        latitude: selectedPort.position.latitude,
        longitude: selectedPort.position.longitude,
        horizontalAccuracyMeters: 5,
        altitudeMeters: null,
        verticalAccuracyMeters: null,
        headingDegrees: null,
        speedMetersPerSecond: 0,
        recordedAtMs: start + elapsed,
        isMocked: false,
      }, start + elapsed);
    }
    const transition = resolveCoordinatorTransition(campaigns.training, next);
    setTrainingPosition(selectedPort.position);
    setCampaigns((current) => ({ ...current, training: transition.game }));
    setCoordinator(transition.coordinator);
    setNotice(`TRAINING QUALIFICATION COMPLETE · ${selectedPort.callsign}`);
    void Haptics.selectionAsync();
  }

  function plotCourse(portId: string) {
    if (trainingSavingRef.current || mode !== "training") return;
    const port = game.ports.find((candidate) => candidate.id === portId);
    if (!port) return;
    setTrainingTarget(portId);
    setCoordinator((current) => selectDockingTarget(current, { id: port.id, coords: port.position }));
    void Haptics.selectionAsync();
    setTab("bridge");
  }

  function executeTrade(quote: MarketQuote, side: "buy" | "sell", quantity: number) {
    if (!dockedPort) return;
    const order = { portId: dockedPort.id, commodityId: quote.commodityId, side, quantity };
    if (mode === "live" && (!livePort || live.eligiblePortId() !== order.portId)) return;
    if (networkLive) {
      if (safeContact || remote.pending || remote.busy) return;
      void remote.perform({
        ...order, kind: "trade", unitPrice: side === "buy" ? quote.ask : quote.bid,
      }, undefined, () => AppState.currentState === "active" && live.eligiblePortId() === order.portId);
      return;
    }
    if (mode === "training") {
      void saveDockedTrainingAction(
        (current) => trade(current, order),
        side === "sell" ? "Sale complete. Check your receipt." : "Cargo loaded. Choose your next stop on the compass.",
        "Trade could not be saved. Try again.",
      ).then((saved) => {
        if (saved === true) void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        if (saved === false) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      });
      return;
    }
    void saveOfflineLiveMarketAction(
      order.portId,
      (current) => ({ ...trade({ ...current, dockedPortId: order.portId }, order), dockedPortId: null }),
      side === "sell" ? "Sale complete. Check your receipt." : "Cargo loaded. Your hold travels with you.",
      "Trade could not be saved. Try again.",
    );
  }

  async function saveOfflineLiveMarketAction(
    portId: string,
    action: (current: GameState) => GameState,
    success: string,
    saveError: string,
  ) {
    const current = campaignsRef.current.live;
    if (AppState.currentState !== "active" || live.eligiblePortId() !== portId || resetInProgress.current
      || trainingSavingRef.current || contactSavingRef.current || liveMarketSavingRef.current
      || current.pendingLiveEncounter?.portId === portId) return;
    liveMarketSavingRef.current = true;
    setLiveMarketSaving(true);
    try {
      const next = action(current);
      await liveSaveQueue.current.writeThrough(next).catch(() => { throw new Error(saveError); });
      queuedLiveSave.current = next;
      const latest = campaignsRef.current.live;
      // Visits can update Live during the write. Keep any new ports, names and contacts.
      const market = next.ports.find(({ id }) => id === portId)!.market;
      publishLiveCampaign(latest === current ? next : {
        ...latest, player: next.player, lastTrade: next.lastTrade, delivery: next.delivery,
        ports: latest.ports.map((port) => port.id === portId ? { ...port, market } : port),
      });
      setNotice(success);
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "COMMAND REJECTED");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      liveMarketSavingRef.current = false;
      setLiveMarketSaving(false);
    }
  }

  async function chooseLiveContact(contact: Encounter, choice: LiveContactChoice) {
    if (mode !== "live" || AppState.currentState !== "active" || resetInProgress.current || contactSavingRef.current || liveMarketSavingRef.current
      || live.eligiblePortId() !== contact.portId) return;
    if (networkLive) {
      if (remote.pending || remote.busy) return;
      void remote.perform({ kind: "contact", portId: contact.portId, choice }, undefined,
        () => AppState.currentState === "active" && live.eligiblePortId() === contact.portId);
      return;
    }
    const current = campaignsRef.current.live;
    if (current.pendingLiveEncounter !== contact) return;
    const next = resolveLiveContact(current, contact.portId, choice);
    if (next === current) return;
    contactSavingRef.current = true;
    setContactSaving(true);
    try {
      await liveSaveQueue.current.writeThrough(next);
      publishLiveCampaign(next);
      setDismissedContact(undefined);
      setNotice("CONTACT RESOLVED · " + choice.toUpperCase());
    } catch {
      setNotice("CONTACT COULD NOT BE SAVED · TRY AGAIN");
    } finally {
      contactSavingRef.current = false;
      setContactSaving(false);
    }
  }

  function installUpgrade(upgrade: "cargo" | "hull") {
    if (networkLive) {
      const portId = dockedPort?.id;
      if (!portId || remote.pending || remote.busy) return;
      void remote.perform({ kind: "upgrade", portId, upgrade }, undefined,
        () => AppState.currentState === "active" && live.eligiblePortId() === portId);
      return;
    }
    const success = upgrade === "cargo" ? "CARGO PODS INSTALLED · 4 SLOTS ADDED" : "HULL PLATING INSTALLED";
    if (mode === "live") {
      if (dockedPort) void saveOfflineLiveMarketAction(dockedPort.id, (current) => buyUpgrade(current, upgrade),
        success, "Upgrade could not be saved. Try again.");
      return;
    }
    mutate((current) => buyUpgrade(current, upgrade), success);
  }

  function handleEncounter(choice: "run" | "pay" | "fight" | "help") {
    mutate((current) => resolveEncounter(current, choice), `CONTACT RESOLVED · ${choice.toUpperCase()}`);
  }

  function startNavigation() {
    setLiveRequested(true);
    setLiveStartAttempt((attempt) => attempt + 1);
  }

  async function openLocationSettings() {
    try {
      if (locationStatus === LOCATION_DISABLED) await Linking.sendIntent("android.settings.LOCATION_SOURCE_SETTINGS");
      else await Linking.openSettings();
    } catch {
      setNotice("Open Android Settings to review Location and Physical activity.");
    }
  }

  if (booting) {
    return (
      <SafeAreaView style={styles.bootScreen}>
        <StatusBar style="light" />
        <View style={styles.bootMark}><Text style={styles.bootMarkText}>W</Text></View>
        <Text style={styles.bootTitle}>WAYFARER</Text>
        <Text style={styles.bootSubtitle}>TRADE THE COAST · FIND YOUR PORT</Text>
        {restoreFailed ? (
          <>
            <Text style={styles.bootStatus} accessibilityLiveRegion="polite">LOCAL SAVE UNAVAILABLE</Text>
            <Button label="Retry local save" onPress={() => {
              setRestoreFailed(false);
              setRestoreAttempt((attempt) => attempt + 1);
            }} />
          </>
        ) : (
          <>
            <ActivityIndicator color={COLORS.accent} size="small" style={styles.bootSpinner} />
            <Text style={styles.bootStatus}>{locationStatus}</Text>
          </>
        )}
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <StatusBar style="light" />
      <View style={styles.appHeader}>
        <Text style={styles.appTitle}>WAYFARER</Text>
        <View style={styles.linkStatus}>
          <View style={[styles.linkLight, (mode === "training" || livePort) && styles.linkReady]}
            accessibilityElementsHidden importantForAccessibility="no" />
          <Text style={styles.gpsText} accessibilityLiveRegion="polite">
            {mode === "training" ? "Training" : locationStatus}
          </Text>
        </View>
      </View>
      <ScrollView
        key={tab}
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        {tab === "bridge" && (
          <>
            <FlightScene
              vista={berthed ? "docked" : "flight"}
              callsign={selectedPort?.callsign}
              title={selectedPort ? placeName(selectedPort.name) : livePort?.name ?? "Find your port"}
              status={selectedPort
                ? [selectedPort.callsign, trainingPlace ? placeName(trainingPlace) : null, berthed ? "Docked" : "Approach · " + formatDistance(selectedDistance)]
                  .filter(Boolean).join(" · ")
                : livePort
                  ? safeContact ? "Current port · Encounter pending" : berthed ? "Current port · Market open" : "Current port · Market locked"
                  : "Location guides your Compass"}
            >
              {safeContact ? (
                <Button label="Open encounter alert" onPress={() => setDismissedContact(undefined)} />
              ) : berthed ? (
                <Button label="Enter station market" onPress={() => {
                  setStationPanel("contracts");
                  setTab("market");
                }} />
              ) : selectedPort ? (
                <Button label="Simulate approach" accessibilityLabel={"Simulate approach to " + selectedPort.name}
                  onPress={simulateQualification} disabled={trainingSaving} />
              ) : (
                <Button label={liveRequested ? "Retry Live navigation" : "Start live navigation"} onPress={startNavigation} />
              )}
            </FlightScene>
            <View style={styles.pageBody}>
              <View style={styles.statusBar}>
                <Stat label="Credits" value={game.player.credits + " CR"} />
                <Stat label="Cargo" value={usedCargo + "/" + game.player.cargoCapacity} />
                <Stat label="Hull" value={game.player.hull + "/" + game.player.maxHull}
                  warning={game.player.hull < game.player.maxHull} />
              </View>
              {mode === "live" && !liveRequested && <Text style={styles.receiptLine}>
                Live uses location for the Compass and Physical activity to confirm walking visits.
              </Text>}
              {mode === "live" && liveRequested && !live.eligible && locationStatus !== LOCATION_DISABLED
                && locationStatus !== LOCATION_DENIED && <Text style={styles.receiptLine}>{live.motion}</Text>}
              {mode === "live" && locationSettings && <Button label="Open Android settings"
                onPress={() => { void openLocationSettings(); }} tone="ghost" />}
              {mode === "live" && liveRequested && <Button label="Pause Live navigation"
                onPress={() => setLiveRequested(false)} tone="ghost" />}
              {!berthed && mode === "training" && <Text style={styles.receiptLine}>
                Training advances the 10-minute docking check without using GPS.
              </Text>}
              {trainingHarness && <View style={styles.trainingRow}>
                <View style={styles.flexOne}>
                  <Text style={styles.trainingTitle}>Training simulator</Text>
                  <Text style={styles.trainingCopy}>Training starts offline. Live navigation requires a separate action.</Text>
                </View>
                <Switch accessibilityLabel="Training simulator" disabled={trainingSaving}
                  onValueChange={(enabled) => {
                    if (trainingSavingRef.current) return;
                    if (enabled) setLiveRequested(false);
                    setMode(enabled ? "training" : "live");
                    setNotice(enabled ? "TRAINING CAMPAIGN ACTIVE · LIVE PROGRESS UNCHANGED" : "LIVE CAMPAIGN ACTIVE");
                  }}
                  thumbColor={mode === "training" ? COLORS.accent : COLORS.muted}
                  trackColor={{ false: COLORS.line, true: COLORS.frame }} value={mode === "training"} />
              </View>}
              {mode === "live" && <Text style={styles.testContentNoticeText}>
                {networkLive
                  ? "Live markets require a connection. Your phone keeps precise location fixes on-device."
                  : "Live uses your location on this device to find your port."}
              </Text>}
            </View>
          </>
        )}

        {tab === "compass" && (
          <View style={styles.pageBody}>
            <PortCompass readings={compassReadings} selectedId={selectedPort?.id}
              onSelect={mode === "training" ? plotCourse : undefined}
              emptyMessage={mode === "live" && !compassReadings.length
                ? compassPosition ? "No nearby ports in range" : "Port ranges unavailable"
                : undefined} />
          </View>
        )}

        {tab === "compass" && selectedPort && (
          <View style={styles.pageBody}>
            <SectionHeader title="Market transmissions" />
            {getRumors(game, selectedPort.id).slice(0, 3).map((rumor) => (
              <View key={rumor.commodityId} style={styles.rumorRow}>
                <Text style={styles.rumorText}>{rumorSummary(rumor.commodityName, rumor.band)}</Text>
                <BandPill band={rumor.band} />
              </View>
            ))}
            {game.ports.slice(1, 4).map((port) => {
              const rumors = getRumors(game, port.id);
              const signal = rumors.find((rumor) => rumor.band !== "steady") ?? rumors[0];
              return (
                <Pressable accessibilityRole="button" key={port.id} onPress={() => plotCourse(port.id)}
                  accessibilityLabel={port.name + ", " + rumorSummary(signal.commodityName, signal.band)}
                  style={styles.newsRow}>
                  <View style={styles.flexOne}>
                    <Text style={styles.commodityName}>{port.name}</Text>
                    <Text style={styles.rumorText}>{rumorSummary(signal.commodityName, signal.band)}</Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}

        {tab === "market" && (
          <>
            {dockedPort ? <FlightScene vista="market" title={placeName(dockedPort.name)}
              status={"Concourse · " + game.player.credits + " CR available"} />
              : mode === "live" && <FlightScene vista="market-locked" title={livePort?.name ?? "Live market"}
                status="Market encrypted">
                <Text style={styles.emptyCopy}>{motionDenied ? MOTION_DENIED : "Walk inside a Live port to unlock its market."}</Text>
                {motionDenied && <Button label="Open Android settings" tone="ghost"
                  onPress={() => { void openLocationSettings(); }} />}
                <Button label="Return to bridge" onPress={() => setTab("bridge")} tone="ghost" />
              </FlightScene>}
            <View style={styles.pageBody}>
              {networkLive && <View style={styles.receipt}>
                <Text style={styles.receiptLine}>{remote.status || (remote.busy ? "Contacting the trade server…"
                  : "Live balances and prices are saved on the trade server.")}</Text>
                {(remote.status || remote.pending) && <Button label="Reconnect to trade server" tone="ghost" disabled={remote.busy}
                  onPress={() => { void remote.perform(undefined, walkPortId,
                    () => Boolean(walkPortId && live.eligiblePortId() === walkPortId)); }} />}
              </View>}
              {dockedPort ? (
                <View style={styles.counterChoices}>
                  {mode === "training" && <Button compact label="Contract desk" accessibilityLabel="Open contract desk"
                    selected={stationPanel === "contracts"}
                    tone={stationPanel === "contracts" ? "lime" : "ghost"}
                    onPress={() => setStationPanel("contracts")} />}
                  <Button compact label="Trade counter" accessibilityLabel="Open trade counter"
                    selected={mode === "live" || stationPanel === "trade"}
                    tone={mode === "live" || stationPanel === "trade" ? "lime" : "ghost"}
                    onPress={() => setStationPanel("trade")} />
                </View>
              ) : mode === "training" && (
                <View style={styles.lockedContract}>
                  <SectionHeader title="Contract log" />
                  <Text style={styles.emptyTitle}>Market encrypted</Text>
                  <Text style={styles.emptyCopy}>Complete simulated docking qualification to access prices.</Text>
                  <Button label="Return to bridge" onPress={() => setTab("bridge")} tone="ghost" />
                </View>
              )}
              {mode === "training" && (!dockedPort || stationPanel === "contracts") && (
                <CargoContract game={game} dockedPortId={dockedPort?.id} saving={trainingSaving}
                  onAccept={() => { void saveDockedTrainingAction(acceptDelivery, "Contract accepted. Buy Ion Fuel at Wayfarer Freeport."); }}
                  onDeliver={() => { void saveDockedTrainingAction(completeDelivery, "Delivery complete. Received " + DELIVERY.reward + " cr."); }} />
              )}
              {(mode === "live" || !dockedPort || stationPanel === "trade") && (
                <LastTrade game={game} onUpgrades={() => setTab("ship")} />
              )}
              {dockedPort && (mode === "live" || stationPanel === "trade") && (
                <View style={styles.marketPanel}>
                  <SectionHeader title="Trade counter" />
                  {dockedPort.market.map((quote) => (
                    <MarketRow key={mode + "-" + dockedPort.id + "-" + quote.commodityId}
                      game={game} disabled={trainingSaving || liveMarketSaving || (networkLive && (remote.busy || !!remote.pending || !!remote.status))}
                      onOrder={(side, quantity) => executeTrade(quote, side, quantity)} quote={quote} />
                  ))}
                  <Text style={styles.spreadNote}>{networkLive ? "Orders use the latest verified server quote." : "Station prices are local to this save."}</Text>
                </View>
              )}
            </View>
          </>
        )}

        {tab === "ship" && (
          <>
            <FlightScene vista="cargo" title="The Wayward" status="Cargo hold · Registry WFR-731" />
            <View style={styles.pageBody}>
              <View style={styles.statusBar}>
                <Stat label="Credits" value={game.player.credits + " CR"} />
                <Stat label="Hull integrity" value={game.player.hull + "/" + game.player.maxHull} />
                <Stat label="Hold capacity" value={usedCargo + "/" + game.player.cargoCapacity} />
              </View>
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.stowage}>
                {Array.from({ length: Math.min(12, game.player.cargoCapacity) }, (_, index) =>
                  <View key={index} style={[styles.stowageSlot, index < usedCargo && styles.stowageOccupied]} />)}
              </View>
              <SectionHeader title="Shipyard upgrades" />
              {([
                ["cargo", "Install expanded cargo pods", "+4 cargo capacity"],
                ["hull", "Install reactive hull plating", "+1 hull integrity"],
              ] as const).map(([id, label, benefit]) => {
                const cost = UPGRADE_COST[id];
                const shortfall = cost - game.player.credits;
                return (
                  <View key={id} style={styles.upgradeCard}>
                    <View style={styles.flexOne}>
                      <Text style={styles.upgradeTitle}>{label}</Text>
                      <Text style={styles.upgradeCopy}>{benefit} · {cost} cr</Text>
                      {shortfall > 0 && <Text style={styles.upgradeCopy}>{shortfall} cr short</Text>}
                    </View>
                    <Button compact disabled={shortfall > 0 || liveMarketSaving || (mode === "live" && !dockedPort)
                      || (networkLive && (remote.busy || !!remote.pending))} label="Install"
                      accessibilityLabel={`${label}, ${cost} credits`}
                      onPress={() => installUpgrade(id)} />
                  </View>
                );
              })}
              <SectionHeader title="Cargo manifest" />
              <View style={styles.panel}>
                {COMMODITIES.map((commodity) => {
                  const quantity = game.player.cargo[commodity.id] ?? 0;
                  return (
                    <View key={commodity.id} style={styles.manifestRow}>
                      <Text style={styles.manifestSymbol}>{commodity.symbol}</Text>
                      <Text style={styles.manifestName}>{commodity.name}</Text>
                      <Text style={[styles.manifestQuantity, quantity > 0 && styles.limeText]}>{quantity} U</Text>
                    </View>
                  );
                })}
              </View>

              <SectionHeader title="Local game data" />
              <View style={styles.receipt}>
                <Text style={styles.receiptLine}>
                  {networkLive ? "The trade server saves your ports and trades. Precise location fixes stay in memory."
                    : "Your save remembers visited ports and trades. Precise location fixes stay in memory."}
                  Older Live saves are kept separately. Your ship, credits and cargo carry forward.
                  {trainingHarness && "Training keeps its own save, including older scenarios."}
                </Text>
                <Text style={styles.receiptLine}>Android manages app permissions and system backups separately.</Text>
                <Button label={`Reset ${mode === "live" ? "Live" : "Training"} game data`}
                  disabled={trainingSaving || liveMarketSaving} onPress={() => setResetMode(mode)} tone="ghost" />
              </View>
            </View>
          </>
        )}
      </ScrollView>

      <View accessibilityLiveRegion="polite" style={styles.noticeBar}>
        <Text style={styles.noticeText}>{notice}</Text>
      </View>
      <View style={styles.tabBar}>
        {([
          ["bridge", "Bridge"],
          ["compass", "Compass"],
          ["market", "Station"],
          ["ship", "Hold"],
        ] as const).map(([key, label]) => (
          <Pressable accessibilityRole="tab" accessibilityState={{ selected: tab === key }}
            key={key} onPress={() => {
              setTab(key);
              void Haptics.selectionAsync();
            }}
            style={({ pressed }) => [styles.tab, tab === key && styles.tabActive, pressed && styles.tabPressed]}>
            <Text style={[styles.tabLabel, tab === key && styles.tabTextActive]}>{label}</Text>
          </Pressable>
        ))}
      </View>

      <Dialog visible={resetMode !== null} onClose={() => { if (!resetting) setResetMode(null); }}>
        <Text style={styles.receiptTitle} accessibilityRole="header">
          {resetMode === "live" ? "Reset Live game data?" : "Reset Training game data?"}
        </Text>
        <Text style={styles.receiptLine}>
          {resetMode === "live"
            ? "This permanently removes Live progress, coordinates and docking data from the app."
            : "This permanently removes Training progress and its saved coordinates from the app. Your Live save is kept."}
        </Text>
        <Button label="Cancel" disabled={resetting} tone="ghost" onPress={() => setResetMode(null)} />
        <Button label={resetMode === "live" ? "Confirm Live reset" : "Confirm Training reset"}
          disabled={resetting || liveMarketSaving} tone="danger" onPress={() => { void resetCampaign(); }} />
      </Dialog>
      <EncounterModal game={game} onResolve={handleEncounter} />
      {safeContact && dismissedContact !== safeContact.portId && <LiveContactAlert
        contact={safeContact} saving={contactSaving || liveMarketSaving || (networkLive && remote.busy)}
        onChoice={(choice) => { void chooseLiveContact(safeContact, choice); }}
        onLater={() => { if (!contactSavingRef.current) setDismissedContact(safeContact.portId); }}
      />}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  pageBody: { paddingHorizontal: 20, gap: 6 },
  counterChoices: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 13 },
  scroll: { flex: 1 },
  stowage: { flexDirection: "row", flexWrap: "wrap", gap: 5, marginBottom: 16 },
  stowageSlot: { width: 17, height: 19, borderWidth: 1, borderColor: COLORS.frame, borderRadius: 2 },
  stowageOccupied: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  contract: { backgroundColor: COLORS.contract, borderStyle: "dashed", borderColor: "#80664e" },
  contractHeading: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 6 },
  contractReward: { color: COLORS.accent, fontSize: 12, fontVariant: ["tabular-nums"] },
  flexOne: { flex: 1 },
  safeArea: { flex: 1, backgroundColor: COLORS.void },
  bootScreen: { flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: COLORS.void, padding: 28 },
  bootMark: { width: 68, height: 68, borderWidth: 1, borderColor: COLORS.accent, alignItems: "center", justifyContent: "center", transform: [{ rotate: "45deg" }] },
  bootMarkText: { color: COLORS.accent, fontWeight: "900", fontSize: 30, transform: [{ rotate: "-45deg" }] },
  bootTitle: { color: COLORS.text, fontWeight: "900", fontSize: 40, letterSpacing: -2, marginTop: 36 },
  bootSubtitle: { color: COLORS.muted, fontSize: 10, letterSpacing: 2, marginTop: 8, textAlign: "center" },
  bootSpinner: { marginTop: 54 },
  bootStatus: { color: COLORS.accent, fontSize: 10, letterSpacing: 1.5, marginTop: 16 },
  appHeader: { width: "100%", maxWidth: 680, alignSelf: "center", minHeight: 50, flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 7, paddingHorizontal: 20, paddingVertical: 9 },
  appTitle: { color: COLORS.text, fontSize: 20, letterSpacing: 2.2, fontWeight: "900" },
  linkStatus: { flexDirection: "row", alignItems: "center", flexShrink: 1, gap: 7 },
  linkLight: { width: 6, height: 6, borderRadius: 3, borderWidth: 1, borderColor: COLORS.signal },
  linkReady: { backgroundColor: COLORS.signal },
  gpsText: { color: COLORS.signal, flexShrink: 1, fontSize: 13, fontWeight: "700" },
  statusBar: { flexDirection: "row", flexWrap: "wrap", borderBottomWidth: 1, borderColor: COLORS.line, marginBottom: 12 },
  stat: { flex: 1, minWidth: 86, paddingVertical: 8, paddingRight: 9 },
  statLabel: { color: COLORS.muted, fontSize: 12 },
  statValue: { color: COLORS.text, fontSize: 18, fontVariant: ["tabular-nums"], fontWeight: "800", marginTop: 3 },
  warning: { color: COLORS.alert },
  noticeBar: { paddingHorizontal: 20, paddingVertical: 8, borderTopWidth: 1, borderColor: COLORS.line, backgroundColor: COLORS.deep },
  noticeText: { color: COLORS.signal, fontSize: 12, fontWeight: "600" },
  testContentNoticeText: { color: COLORS.text, fontSize: 12, lineHeight: 18 },
  scrollContent: { width: "100%", maxWidth: 680, alignSelf: "center", paddingBottom: 22 },
  sectionTitle: { color: COLORS.text, fontFamily: "serif", fontSize: 25, fontWeight: "700", marginTop: 8, marginBottom: 8 },
  panel: { borderWidth: 1, borderColor: COLORS.line, backgroundColor: COLORS.panel, padding: 12, marginBottom: 16 },
  limeText: { color: COLORS.accent },
  rumorRow: { minHeight: 35, flexDirection: "row", alignItems: "center", gap: 8 },
  rumorText: { flexShrink: 1, color: COLORS.muted, fontSize: 13, lineHeight: 19 },
  band: { borderWidth: 1, borderColor: COLORS.line, paddingHorizontal: 7, paddingVertical: 4 },
  bandCheap: { borderColor: COLORS.frame, backgroundColor: "#172a36" },
  bandExpensive: { borderColor: "#8a5050", backgroundColor: "#281e28" },
  bandText: { color: COLORS.text, fontSize: 11, fontWeight: "800" },
  trainingRow: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 52, marginTop: 12 },
  trainingTitle: { color: COLORS.text, fontSize: 15, fontWeight: "800" },
  trainingCopy: { color: COLORS.muted, fontSize: 12, marginTop: 2 },
  button: { minHeight: 50, borderRadius: 8, borderWidth: 1, borderColor: COLORS.accent, backgroundColor: COLORS.accent, alignItems: "center", justifyContent: "center", paddingHorizontal: 14, paddingVertical: 8, marginTop: 8 },
  buttonCompact: { minHeight: 48, paddingHorizontal: 10, marginTop: 0 },
  buttonLime: { backgroundColor: COLORS.accent },
  buttonGhost: { backgroundColor: "transparent", borderColor: COLORS.frame },
  buttonDanger: { backgroundColor: COLORS.alert, borderColor: COLORS.alert },
  buttonDisabled: { backgroundColor: "transparent", borderColor: COLORS.line },
  buttonPressed: { opacity: .82 },
  buttonLabel: { color: COLORS.text, fontSize: 14, fontWeight: "700", textAlign: "center" },
  buttonLabelDark: { color: COLORS.void },
  buttonLabelDisabled: { color: COLORS.muted },
  newsRow: { minHeight: 61, flexDirection: "row", alignItems: "center", borderTopWidth: 1, borderColor: COLORS.line, gap: 11 },
  lockedContract: { borderBottomWidth: 1, borderColor: COLORS.line, paddingVertical: 10, marginBottom: 12, gap: 4 },
  emptyTitle: { color: COLORS.accent, fontSize: 19, fontWeight: "800" },
  emptyCopy: { color: COLORS.muted, fontSize: 14, marginTop: 3 },
  marketPanel: { paddingBottom: 10 },
  marketRow: { borderTopWidth: 1, borderColor: COLORS.line, gap: 10, paddingVertical: 14 },
  commodityIdentity: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  commodityBadge: { minWidth: 38, minHeight: 34, paddingHorizontal: 5, paddingVertical: 4, borderWidth: 1, borderColor: COLORS.frame,
    borderRadius: 4, backgroundColor: COLORS.deep, alignItems: "center", justifyContent: "center" },
  commodityBadgeText: { color: COLORS.accent, fontSize: 10, fontFamily: "monospace", fontWeight: "700" },
  commodityName: { color: COLORS.text, fontSize: 14, fontWeight: "800" },
  commodityMeta: { color: COLORS.muted, fontSize: 12, marginTop: 4 },
  tradeButtons: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 8 },
  orderQuantity: { minWidth: 54, minHeight: 48, color: COLORS.text, backgroundColor: COLORS.deep, borderWidth: 1,
    borderColor: COLORS.frame, borderRadius: 6, paddingHorizontal: 8, fontFamily: "monospace" },
  receipt: { gap: 7, padding: 12, marginBottom: 12, borderWidth: 1, borderColor: COLORS.line, backgroundColor: COLORS.panel },
  receiptTitle: { color: COLORS.text, fontSize: 16, fontWeight: "800" },
  receiptLine: { color: COLORS.muted, fontSize: 13, lineHeight: 19 },
  spreadNote: { color: COLORS.muted, fontSize: 12, marginTop: 10 },
  manifestRow: { minHeight: 48, flexDirection: "row", alignItems: "center", borderTopWidth: 1, borderColor: COLORS.line, gap: 8 },
  manifestSymbol: { width: 36, color: COLORS.accent, fontSize: 9, fontWeight: "900" },
  manifestName: { flex: 1, color: COLORS.text, fontSize: 14 },
  manifestQuantity: { color: COLORS.muted, fontSize: 13, fontWeight: "800" },
  upgradeCard: { borderTopWidth: 1, borderColor: COLORS.line, paddingVertical: 12, flexDirection: "row", alignItems: "center", gap: 10 },
  upgradeTitle: { color: COLORS.text, fontSize: 13, fontWeight: "800" },
  upgradeCopy: { color: COLORS.muted, fontSize: 12, marginTop: 5 },
  tabBar: { minHeight: 54, flexDirection: "row", borderTopWidth: 1, borderColor: COLORS.line, backgroundColor: COLORS.deep, paddingHorizontal: 8 },
  tab: { flex: 1, minHeight: 48, paddingVertical: 8, paddingHorizontal: 2, alignItems: "center",
    justifyContent: "center", borderTopWidth: 2, borderTopColor: "transparent" },
  tabActive: { borderTopColor: COLORS.accent, backgroundColor: COLORS.panel },
  tabPressed: { backgroundColor: COLORS.panelLift },
  tabLabel: { color: COLORS.muted, fontSize: 13, textAlign: "center", fontWeight: "700" },
  tabTextActive: { color: COLORS.accent },
  modalScrim: { flexGrow: 1, justifyContent: "center", padding: 22, backgroundColor: "rgba(0,0,0,.78)" },
  encounterCard: { borderWidth: 2, borderColor: COLORS.alert, backgroundColor: COLORS.panel, padding: 22 },
  alertCode: { color: COLORS.alert, fontSize: 8, fontWeight: "900", letterSpacing: 1.1 },
  encounterTitle: { color: COLORS.text, fontSize: 30, fontWeight: "900", marginTop: 5 },
  encounterCopy: { color: COLORS.muted, fontSize: 12, lineHeight: 19, marginTop: 10 },
  encounterActions: { marginTop: 16 },
});
