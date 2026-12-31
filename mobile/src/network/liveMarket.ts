import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import { useCallback, useEffect, useRef, useState } from "react";

import { COMMODITIES } from "../game/engine";
import type { LiveContactChoice } from "../game/liveEncounters";
import { readLiveSnapshot } from "../persistence";
import { preserveUnreadableValue } from "../preserveUnreadableValue";

type Snapshot = NonNullable<ReturnType<typeof readLiveSnapshot>>;

type Command = { kind: "reset" } | ({ portId: string } & (
  | { kind: "arrive" }
  | { kind: "trade"; side: "buy" | "sell"; commodityId: string; quantity: number; unitPrice: number }
  | { kind: "upgrade"; upgrade: "cargo" | "hull" }
  | { kind: "contact"; choice: LiveContactChoice }
));
type Order = Command & { version: number; id: string };

function marketOrigin() {
  return process.env.EXPO_PUBLIC_WAYFARER_TRADE_URL?.replace(/\/+$/, "");
}

export function networkMarketAvailable() {
  const origin = marketOrigin();
  return !!origin && (/^https:\/\/[^/?#]+$/.test(origin)
    || (__DEV__ && /^http:\/\/(?:10\.0\.2\.2|127\.0\.0\.1):\d+$/.test(origin)));
}
const sessionKey = "wayfarer.mobile.server-market.session.v1";
export const LIVE_PENDING_ORDER_KEY = "wayfarer.mobile.server-market.pending.v1";

const commandId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const commodityIds = new Set<unknown>(COMMODITIES.map(({ id }) => id));
const tradeSides = new Set<unknown>(["buy", "sell"]);
const upgrades = new Set<unknown>(["cargo", "hull"]);
const contactChoices = new Set<unknown>(["evade", "stop", "surrender", "fight"]);
type PendingOrder = Order | { kind: "unreadable" };

function decodePendingOrder(raw: string): { order?: Order; id?: string; version?: number } {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const order = parsed as Record<string, unknown>;
  const { id, version, kind, portId, quantity, unitPrice, side, commodityId, upgrade, choice } = order;
  if (typeof id !== "string" || !commandId.test(id)) return {};
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) return { id };

  // Match the server's closed command shapes before permitting any replay.
  const keys = Object.keys(order).length;
  const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const validPort = typeof portId === "string" && /^county:\d{5}$/.test(portId);
  const valid = kind === "reset" ? keys === 3
    : validPort && (
      (kind === "arrive" && keys === 4)
      || (kind === "trade" && keys === 8 && tradeSides.has(side)
        && commodityIds.has(commodityId)
        && positiveInt(quantity) && quantity <= 10_000 && positiveInt(unitPrice))
      || (kind === "upgrade" && keys === 5 && upgrades.has(upgrade))
      || (kind === "contact" && keys === 5 && contactChoices.has(choice))
    );
  return valid ? { order: order as Order, id, version } : { id, version };
}

function definitivelyUnapplied(receipt: { applied?: boolean; version: number }, version: number | undefined) {
  // A miss at the same version can race the original write. More than one
  // later write could include a reset or journal eviction, hiding a real receipt.
  return receipt.applied === false && version !== undefined && receipt.version - version === 1;
}

class MarketError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function isClientError(error: unknown): error is MarketError {
  return error instanceof MarketError && error.status < 500;
}

type ReceiptQuery = { id?: string; version?: number };

async function request(token: string, order?: Order, receipt?: ReceiptQuery) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(marketOrigin() + "/v1/live", {
      method: order ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        ...(order ? { "Content-Type": "application/json" } : {}),
        ...(receipt?.id ? { "X-Wayfarer-Command": receipt.id } : {}),
      },
      body: order ? JSON.stringify(order) : undefined,
      signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok) throw new MarketError(data.error ?? "Trade service unavailable", response.status);
    const snapshot = readLiveSnapshot(data);
    if (order && snapshot?.applied === false) throw new Error("Trade service unavailable");
    // Every committed command increments the version, including a reset.
    const submitted = order?.version ?? (snapshot?.applied ? receipt?.version : undefined);
    if (!snapshot || snapshot.version <= (submitted ?? -1)) {
      throw new Error("Trade service unavailable");
    }
    return snapshot;
  } finally { clearTimeout(timeout); }
}

export function useServerMarket(active: boolean, finishLiveReset: () => Promise<void>) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [status, setStatus] = useState("");
  const [pending, setPending] = useState<PendingOrder>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const latest = useRef(snapshot);
  const enabled = useRef(active);
  enabled.current = active;

  function publish(value: Snapshot) {
    latest.current = value;
    setSnapshot(value);
  }

  const perform = useCallback(async (command?: Command, retryAt?: string, permitted?: () => boolean) => {
    if (!enabled.current || running.current) return false;
    running.current = true;
    setBusy(true);
    setStatus("");
    try {
      let token = await AsyncStorage.getItem(sessionKey);
      let encoded = await AsyncStorage.getItem(LIVE_PENDING_ORDER_KEY);
      if (!token || !/^[a-f0-9]{64}$/.test(token)) {
        // A queued order belongs to its original session, never a replacement.
        if (encoded !== null) {
          setPending({ kind: "unreadable" });
          await preserveUnreadableValue(LIVE_PENDING_ORDER_KEY, encoded);
          await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
          encoded = null;
        }
        setPending(undefined);
        latest.current = undefined;
        setSnapshot(undefined);
        const bytes = await Crypto.getRandomBytesAsync(32);
        token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
        await AsyncStorage.setItem(sessionKey, token);
      }
      const decoded = encoded === null ? undefined : decodePendingOrder(encoded);
      let saved = decoded?.order;
      if (encoded !== null && !saved) {
        setPending({ kind: "unreadable" });
        if (decoded?.id) {
          const fresh = await request(token, undefined, decoded);
          publish(fresh);
          if (fresh.applied !== true && !definitivelyUnapplied(fresh, decoded.version)) {
            setStatus("Unreadable order. Its result is unknown. Reconnect to check again.");
            return false;
          }
        }
        await preserveUnreadableValue(LIVE_PENDING_ORDER_KEY, encoded);
        await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
        setPending(undefined);
        if (!decoded?.id) publish(await request(token));
        // Recovery must not submit a queued or newly requested action.
        return false;
      }
      const retryingReset = saved?.kind === "reset" && command?.kind === "reset";
      let current = command && !saved ? latest.current : undefined;
      if (!current) {
        current = await request(token, undefined, saved);
        publish(current);
      }
      if (saved && await settle(saved, current)) {
        saved = undefined;
        if (current.applied && (!command || retryingReset)) return true;
      }
      setPending(saved);

      if (saved) {
        if ((retryingReset || !command) && (saved.kind === "reset" || saved.portId === retryAt)) {
          return await submit(saved, saved.kind === "reset" ? undefined : permitted);
        }
        setStatus("An order is pending. Reconnect and retry it from the same port.");
      } else if (command && canSubmit(permitted)) {
        const order: Order = { ...command, version: current.version, id: Crypto.randomUUID() };
        await AsyncStorage.setItem(LIVE_PENDING_ORDER_KEY, JSON.stringify(order));
        setPending(order);
        return await submit(order, permitted);
      }
      return false;

      function canSubmit(check = () => true) {
        return enabled.current && check();
      }

      async function settle(order: Order, fresh: Snapshot, rejected = false) {
        const advanced = fresh.version > order.version;
        if (fresh.applied && order.kind === "reset") await finishLiveReset();
        if (!fresh.applied && order.kind === "reset" && advanced && !definitivelyUnapplied(fresh, order.version)) {
          setPending(order);
          throw new MarketError("Reset result is unknown. Reconnect to check again.", 409);
        }
        const resolved = fresh.applied || advanced || rejected;
        if (resolved) {
          await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
          setPending(undefined);
        }
        return resolved;
      }

      async function submit(order: Order, check?: () => boolean) {
        if (!canSubmit(check)) return false;
        let fresh: Snapshot;
        let rejection: MarketError | undefined;
        try {
          fresh = await request(token!, order);
        } catch (error) {
          if (!isClientError(error)) throw error;
          rejection = error;
          fresh = await request(token!, undefined, order);
        }
        publish(fresh);
        const applied = rejection ? fresh.applied : true;
        await settle(order, { ...fresh, applied }, rejection?.status === 400 || rejection?.status === 422);
        if (!applied) throw rejection;
        return true;
      }
    } catch (error) {
      setStatus(isClientError(error)
        ? error.message : "Connect to the trade server to use Live markets.");
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, [finishLiveReset]);

  useEffect(() => {
    if (active) void perform();
  }, [active, perform]);

  return { snapshot, status, pending, busy, perform };
}
