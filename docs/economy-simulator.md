# County economy simulator

This is an offline Wayfarer game simulation. Market quotes, transport charges, and profit are in fictional credits. The county identities and locations come from the U.S. Census Bureau.

## Run the comparison

Use Node.js 22.13 or later. The simulator runs from a fresh checkout with the Node.js standard library and the existing game source.

```sh
npm run sim:economy
npm --silent run sim:economy -- --seed wayfarer-economy-v1 --turns 6000 --json > economy.json
npm run sim:economy -- --seed alternate --turns 6000 --no-shocks
npm run test:economy
```

The default seed runs 6,000 turns in each of four combinations across 51 county and county-equivalent ports in eight regions. The JSON format includes parameters, results, and a SHA-256 fingerprint of the compact JSON report before the fingerprint field is appended. With the same checkout, Node version and arguments, repeated commands produce byte-identical output.

## Market and trader assumptions

- **Baseline** starts with the existing county game quotes. Trades retain their stock and price changes. After a merchant leaves, the resulting market is inherited by the next merchant. Baseline has no outside supply or demand and pays the common simulator route fee.
- **Tuned** gives each region a fictional export and import specialty. Seeded county variation adjusts target stock and asking prices, using existing quotes as one input. Buyers accept only as much cargo as fits in their market. Every ten turns per port and commodity, staggered across the sample, outside production or consumption moves stock by one unit toward its current target and the ask moves toward its stock-adjusted anchor. A seeded supply disruption or demand surge starts thirty turns into every 120-turn period and lasts 24 turns. The shock raises quotes and lowers target stock for one regional commodity.
- **Both markets** use the existing campaign's starting credits and cargo capacity and the shared game's trade settlement, spread and price-impact rules. A directed route uses the shared great-circle distance calculation and costs five credits plus one per 45 km, rounded up. Each turn is one opportunity to travel. A leg buys, travels and sells within the turn, using the quoted destination price. A new merchant starts every 24 turns with 900 credits, eight cargo slots and a seeded starting port. Each market and policy sees the same starting-port sequence. Merchants trade one commodity per leg and finish with empty cargo.
- **Greedy** takes the highest positive net leg. **Diversified** draws from the four highest positive net legs, with one candidate per destination. If there is no positive leg, both policies draw from the six nearest affordable destinations and carry any cargo that offsets part of the fee. A merchant who cannot pay an available transport fee idles.

## Read the diagnostics

Net credits include transport fees on every trip, including empty repositioning. The route table ranks origin-to-destination pairs by total net credits across all their completed trips and shows their cargo breakdown in JSON. The concentration measures report the top-one and top-five route shares and the Herfindahl–Hirschman index (sum of squared shares) for completed trips and positive leg earnings. Zero denotes an empty distribution. The comparison gives tuned-minus-baseline deltas for each merchant policy.

The round-trip scan starts a fresh market and one merchant for every ordered pair and forces 12 consecutive out-and-back cycles. On each leg it picks the cargo with the best cash outcome, including a possible empty leg. It pays both fees, carries cash and market state through the full probe, and measures the cash change after the merchant returns empty. The report includes per-cycle earnings for the strongest probes, the longest consecutive winning streak, and how many probes won all 12 cycles. Tuned adds a second set of probes starting at the onset of the first shock when shocks are enabled. These probes cover immediate two-port loops under the tested trade choices. Loops with waiting, three or more ports, other starting balances, or a market previously changed by other merchants fall outside this scan.

Default run with Node.js 24.22.3 and seed `wayfarer-economy-v1`:

| Market | Trader | Trips | Profitable trips | Net credits | Top-five share of positive leg earnings |
| --- | --- | ---: | ---: | ---: | ---: |
| Baseline | Greedy | 6,000 | 185 | −62,968 | 27.8% |
| Tuned | Greedy | 6,000 | 2,323 | 6,165 | 16.3% |
| Baseline | Diversified | 6,000 | 181 | −64,276 | 23.2% |
| Tuned | Diversified | 6,000 | 2,395 | −2,482 | 13.7% |

The default scan found zero probes that earned credits in all 12 cycles. The longest baseline streak was eight cycles, and the longest tuned streak was two. The regression fixture demonstrates the failure mode: resetting market inventory and prices every leg makes a two-port fixture profitable on every cycle, while the same fixture with persistent inventory exhausts its cheap stock after three cycles.

## County source

[`ports.json`](../tools/economy/ports.json) contains only the county key, atlas display name, simulation region, and latitude and longitude. The sample was selected to include mostly regional clusters plus long-distance and outlying ports. The key and display name follow [the county atlas builder](../tools/build-port-atlas.py). The routing points are the Census internal label coordinates `INTPTLAT` and `INTPTLON` from [the same archive pinned by the atlas](../tools/tiger2026-county-source.json). These points approximate trip distance for the game. The simulator uses the checked-in sample directly and needs no geometry download or service.

To verify the sample against the source, check the archive SHA-256 against the lock and extract the five relevant fields. Match the checked-in IDs by `GEOID`. The atlas display name uses `NAME`, with ` city` appended when `LSAD` is `25`.

```sh
ogr2ogr -f CSV /vsistdout/ /vsizip/"$PWD/tl_2026_us_county.zip" \
  -select GEOID,NAME,LSAD,INTPTLAT,INTPTLON -nlt NONE
```
