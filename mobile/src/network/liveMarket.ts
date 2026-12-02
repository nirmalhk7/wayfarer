import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import { useCallback, useEffect, useRef, useState } from "react";

import { COMMODITIES, type Encounter, type MarketQuote, type PlayerState, type TradeReceipt } from "../game/engine";
import type { LiveContactChoice } from "../game/liveEncounters";
import { preserveUnreadableValue } from "../preserveUnreadableValue";

type Snapshot = {
  version: number;
  player: PlayerState;
  markets: { id: string; market: MarketQuote[] }[];
  pendingLiveEncounter: Encounter | null;
  lastTrade: TradeReceipt | null;
};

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

async function request(token: string, order?: Order, id?: string): Promise<Snapshot & { applied?: boolean }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await fetch(marketOrigin() + "/v1/live", {
      method: order ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        ...(order ? { "Content-Type": "application/json" } : {}),
        ...(id ? { "X-Wayfarer-Command": id } : {}),
      },
      body: order ? JSON.stringify(order) : undefined,
      signal: controller.signal,
    });
    const data = await response.json();
    if (!response.ok) throw new MarketError(data.error ?? "Trade service unavailable", response.status);
    if (!Number.isSafeInteger(data.version) || !data.player || !Array.isArray(data.markets)) {
      throw new Error("Trade service unavailable");
    }
    return data;
  } finally { clearTimeout(timeout); }
}

export function useServerMarket(active: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [problem, setProblem] = useState<{ message: string; needsReconnect: boolean }>();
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
    setProblem(undefined);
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
          const fresh = await request(token, undefined, decoded.id);
          publish(fresh);
          if (fresh.applied !== true && !definitivelyUnapplied(fresh, decoded.version)) {
            setProblem({ message: "Unreadable order. Its result is unknown. Reconnect to check again.", needsReconnect: true });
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
      if (!current || saved || !command) {
        const fresh = await request(token, undefined, saved?.id);
        publish(fresh);
        current = fresh;
        if (saved && (fresh.applied || fresh.version > saved.version)) {
          await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
          saved = undefined;
        }
        setPending(saved);
      }

      if (saved && !command && (saved.kind === "reset" || ("portId" in saved && saved.portId === retryAt))) {
        if (!enabled.current || (permitted && !permitted())) return false;
        return await submit(saved);
      } else if (saved) {
        setProblem({ message: "An order is pending. Reconnect and retry it from the same port.", needsReconnect: true });
      } else if (command) {
        if (!enabled.current || (permitted && !permitted())) return false;
        const order: Order = { ...command, version: current.version, id: Crypto.randomUUID() };
        await AsyncStorage.setItem(LIVE_PENDING_ORDER_KEY, JSON.stringify(order));
        setPending(order);
        if (!enabled.current || (permitted && !permitted())) return false;
        return await submit(order);
      }

      return false;

      async function submit(order: Order) {
        try {
          publish(await request(token!, order));
          await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
          setPending(undefined);
          return true;
        } catch (error) {
          if (error instanceof MarketError && error.status < 500) {
            const fresh = await request(token!, undefined, order.id);
            publish(fresh);
            if (fresh.applied || fresh.version > order.version || error.status === 400 || error.status === 422) {
              await AsyncStorage.removeItem(LIVE_PENDING_ORDER_KEY);
              setPending(undefined);
            }
            if (fresh.applied) return true;
            if (order.kind === "trade" && error.status === 409 && definitivelyUnapplied(fresh, order.version)) {
              setProblem({ message: "Market changed. Quotes refreshed. Review the latest price.", needsReconnect: false });
              return false;
            }
          }
          throw error;
        }
      }
    } catch (error) {
      setProblem({
        message: error instanceof MarketError && error.status < 500
          ? error.message : "Connect to the trade server to use Live markets.",
        needsReconnect: true,
      });
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    if (active) void perform();
  }, [active, perform]);

  return { snapshot, status: problem?.message, needsReconnect: problem?.needsReconnect ?? false, pending, busy, perform };
}
