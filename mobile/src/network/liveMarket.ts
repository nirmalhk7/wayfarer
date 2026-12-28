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
const commodityIds = new Set(COMMODITIES.map(({ id }) => id));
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
      || (kind === "trade" && keys === 8 && (side === "buy" || side === "sell")
        && typeof commodityId === "string" && commodityIds.has(commodityId)
        && positiveInt(quantity) && quantity <= 10_000 && positiveInt(unitPrice))
      || (kind === "upgrade" && keys === 5 && (upgrade === "cargo" || upgrade === "hull"))
      || (kind === "contact" && keys === 5 && (choice === "evade" || choice === "stop" || choice === "surrender" || choice === "fight"))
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
    if (!snapshot || (submitted !== undefined && snapshot.version <= submitted)) {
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
      let current = latest.current;
      const retryingReset = saved?.kind === "reset" && command?.kind === "reset";
      if (!current || saved || !command) {
        const fresh = await request(token, undefined, saved);
        publish(fresh);
        current = fresh;
        if (saved && fresh.applied) {
          await finishApplied(saved);
          saved = undefined;
          if (!command || retryingReset) return true;
        } else if (saved?.kind === "reset" && fresh.version > saved.version && !definitivelyUnapplied(fresh, saved.version)) {
          setPending(saved);
          setStatus("Reset result is unknown. Reconnect to check again.");
          return false;
        } else if (saved && fresh.version > saved.version) {
          await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
          saved = undefined;
        }
        setPending(saved);
      }

      if (saved && (retryingReset || !command) && (saved.kind === "reset" || saved.portId === retryAt)) {
        if (!enabled.current || (saved.kind !== "reset" && permitted && !permitted())) return false;
        return await submit(saved);
      } else if (saved) {
        setStatus("An order is pending. Reconnect and retry it from the same port.");
      } else if (command) {
        if (!enabled.current || (permitted && !permitted())) return false;
        const order: Order = { ...command, version: current.version, id: Crypto.randomUUID() };
        await AsyncStorage.setItem(LIVE_PENDING_ORDER_KEY, JSON.stringify(order));
        setPending(order);
        if (!enabled.current || (permitted && !permitted())) return false;
        return await submit(order);
      }

      return false;

      async function finishApplied(order: Order) {
        // Keep the confirmed order available for recovery until its local reset is durable.
        if (order.kind === "reset") await finishLiveReset();
        await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
        setPending(undefined);
      }

      async function submit(order: Order) {
        try {
          publish(await request(token!, order));
          await finishApplied(order);
          return true;
        } catch (error) {
          if (error instanceof MarketError && error.status < 500) {
            const fresh = await request(token!, undefined, order);
            publish(fresh);
            if (fresh.applied) {
              await finishApplied(order);
              return true;
            }
            if (order.kind === "reset" && fresh.version > order.version && !definitivelyUnapplied(fresh, order.version)) {
              setStatus("Reset result is unknown. Reconnect to check again.");
              return false;
            }
            if (fresh.version > order.version || error.status === 400 || error.status === 422) {
              await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
              setPending(undefined);
            }
          }
          throw error;
        }
      }
    } catch (error) {
      setStatus(error instanceof MarketError && error.status < 500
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
