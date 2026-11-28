import { createCountyCampaign, createCountyPort } from "../../mobile/src/game/countyCampaign.ts";
import { COMMODITIES, askBounds, distanceMeters, encounterDraw, orderLimit, trade } from "../../mobile/src/game/engine.ts";
import countyRows from "./ports.json" with { type: "json" };

export const countyPorts = countyRows.map(([id, name, region, latitude, longitude]) => ({
  id, name, region, position: { latitude, longitude },
}));

// Fictional specializations, assigned for the simulation independently of county data.
const regions = {
  Pacific: ["salvaged_circuits", "nutrient_gel"],
  Mountain: ["xeno_relics", "salvaged_circuits"],
  Plains: ["nutrient_gel", "ion_fuel"],
  "Great Lakes": ["salvaged_circuits", "xeno_relics"],
  Gulf: ["ion_fuel", "salvaged_circuits"],
  Southeast: ["nutrient_gel", "xeno_relics"],
  "Mid-Atlantic": ["xeno_relics", "ion_fuel"],
  "New England": ["ion_fuel", "nutrient_gel"],
};
const countyMarkets = new Map(countyPorts.map((port) => [port.id, createCountyPort(port).market]));
const campaign = createCountyCampaign();
export const FIRST_SHOCK_TICK = 30;
const SHOCK_INTERVAL = 120;
const SHOCK_DURATION = 24;
const FLOW_INTERVAL = 10;

export function draw(seed, ...parts) {
  return encounterDraw(JSON.stringify([seed, ...parts]));
}

export function routeBetween(origin, destination) {
  const kilometers = distanceMeters(origin.position, destination.position) / 1_000;
  return {
    from: origin.id,
    to: destination.id,
    kilometers,
    fee: 5 + Math.ceil(kilometers / 45),
  };
}

function shockAt(seed, tick) {
  const period = Math.floor(tick / SHOCK_INTERVAL);
  const start = period * SHOCK_INTERVAL + FIRST_SHOCK_TICK;
  if (tick < start || tick >= start + SHOCK_DURATION) return null;
  const regionNames = Object.keys(regions);
  return {
    start,
    end: start + SHOCK_DURATION,
    region: regionNames[Math.floor(draw(seed, "shock-region", period) * regionNames.length)],
    commodity: COMMODITIES[Math.floor(draw(seed, "shock-good", period) * COMMODITIES.length)].id,
    kind: draw(seed, "shock-kind", period) < .5 ? "supply disruption" : "demand surge",
  };
}

function profileFor(port, quote, seed) {
  const [exportGood, importGood] = regions[port.region];
  const good = quote.commodityId;
  const { basePrice } = COMMODITIES.find(({ id }) => id === good);
  const jitter = draw(seed, "market", port.id, good);
  const bias = good === exportGood ? .81 : good === importGood ? 1.17 : 1;
  const target = good === exportGood ? 20 : good === importGood ? 4 : 11;
  return {
    basePrice,
    target: target + Math.floor(jitter * 5) - 2,
    capacity: target + 9,
    normalAsk: Math.round((.8 * basePrice + .2 * quote.ask) * (bias + (jitter - .5) * .12)),
    phase: Math.floor(jitter * FLOW_INTERVAL),
  };
}

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function newMerchant() {
  return { ...campaign.player, cargo: {} };
}

export function createWorld({ variant, seed, ports = countyPorts, shocks = true }) {
  const tuned = variant === "tuned";
  const profiles = new Map();
  const markets = new Map(ports.map((port) => {
    const startingQuotes = port.market ?? countyMarkets.get(port.id);
    const market = startingQuotes.map((quote) => {
      if (!tuned) return { ...quote, capacity: Infinity };
      const profile = profileFor(port, quote, seed);
      profiles.set(quoteKey(port.id, quote.commodityId), profile);
      return {
        ...quote,
        capacity: profile.capacity,
        stock: profile.target,
        ask: profile.normalAsk,
        bid: Math.max(1, Math.floor(profile.normalAsk * .76)),
        referenceAsk: profile.normalAsk,
      };
    });
    return [port.id, { ...port, market }];
  }));
  let previousShock = null;

  function advance(tick) {
    if (!tuned) return null;
    const shock = shocks ? shockAt(seed, tick) : null;
    for (const port of markets.values()) {
      for (const quote of port.market) {
        const profile = profiles.get(quoteKey(port.id, quote.commodityId));
        const current = matchingShock(shock, port, quote);
        const previous = matchingShock(previousShock, port, quote);
        const flow = (tick + profile.phase) % FLOW_INTERVAL === 0;
        if (!flow && current === previous) continue;
        const target = Math.max(0, profile.target - (current === "supply disruption" ? 5 : current ? 3 : 0));
        if (flow) quote.stock += Math.sign(target - quote.stock);
        const premium = current === "supply disruption" ? .09 : current ? .14 : 0;
        const referenceAsk = profile.normalAsk + Math.round(profile.basePrice * premium);
        const normalAsk = referenceAsk + Math.round((target - quote.stock) * profile.basePrice / 160);
        const shift = quote.ask + referenceAsk - quote.referenceAsk;
        const ask = shift + (flow ? Math.sign(normalAsk - shift) : 0);
        const { min, max } = askBounds(referenceAsk);
        quote.referenceAsk = referenceAsk;
        quote.ask = clamp(ask, min, max);
        quote.bid = Math.max(1, Math.floor(quote.ask * .76));
      }
    }
    previousShock = shock;
    return shock?.start === tick ? shock : null;
  }

  return { markets, advance };
}

function quoteKey(portId, commodityId) {
  return `${portId}/${commodityId}`;
}

function matchingShock(shock, port, quote) {
  return shock?.region === port.region && shock.commodity === quote.commodityId ? shock.kind : null;
}

export function planLeg(world, route, player) {
  if (route.fee > player.credits) return null;
  const budget = { ...player, credits: player.credits - route.fee };
  const origin = world.markets.get(route.from);
  const destination = world.markets.get(route.to);
  let best = { ...route, commodityId: null, quantity: 0, margin: -route.fee };
  for (const source of origin.market) {
    const buyer = destination.market.find(({ commodityId }) => commodityId === source.commodityId);
    if (!buyer) continue;
    const quantity = Math.min(orderLimit({ player: budget }, source, "buy"), buyer.capacity - buyer.stock);
    if (quantity <= 0) continue;
    const margin = quantity * (buyer.bid - source.ask) - route.fee;
    if (margin > best.margin) best = { ...route, commodityId: source.commodityId, quantity, margin };
  }
  return best;
}

function settleOrder(world, player, portId, side, { commodityId, quantity }) {
  const port = world.markets.get(portId);
  const game = { ...campaign, player, ports: [port], dockedPortId: portId };
  const settled = trade(game, { portId, commodityId, side, quantity });
  world.markets.set(portId, settled.ports[0]);
  return settled.player;
}

export function settleLeg(world, plan, player) {
  const funded = { ...player, credits: player.credits - plan.fee };
  if (!plan.quantity) return funded;
  const loaded = settleOrder(world, funded, plan.from, "buy", plan);
  return settleOrder(world, loaded, plan.to, "sell", plan);
}
