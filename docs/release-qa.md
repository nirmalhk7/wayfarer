# Wayfarer release QA

Run from the repository root with Node.js 24. Use the pinned atlas directory, which contains the `county2026-v2` index, counties and tiles. The Android release QA workflow builds it from the source pinned in `tools/tiger2026-county-source.json`.

```sh
npm ci --prefix mobile
npm ci --prefix backend
export WAYFARER_ATLAS_TEST_DATA=/absolute/path/to/county2026-v2
CI=1 EXPO_OFFLINE=1 npm test
npm run qa:release
npm --prefix backend run bundle:vercel -- --check
```

- The development-only Training harness opens a historical save offline. The test interrupts the replacement write, checks that the older bytes survive, relaunches, and compares the migrated ship, market and rewritten save on a second offline relaunch.
- In production, the registered Expo app opens Live, preserves existing Live and Training bytes in separate storage, and stays locked when GPS permissions or a usable fix are unavailable.
- An interrupted harness trade stays unacknowledged while its save is pending. The test checks that a failed write exposes no receipt, then retries and verifies one durable trade after relaunch.
- `qa:release` runs the Expo registration entry point in an isolated Jest process. It sends a synthetic Live buy through Station, then kills the process after the pending command reaches disk. In one case the request never reaches the HTTP handler. In the other the handler commits before the response reaches the app. A fresh app process starts offline, a fresh backend process reopens the same temporary store, and reconnect looks up the saved command ID. The uncommitted order is resent byte for byte. The committed order is recovered from the receipt. Both cases verify credits, cargo, stock, one version increment and a byte-identical backend record after duplicate delivery.
- The process runner uses mock Android storage, motion and GPS at the Expo boundary. It uses the real Live HTTP handler with synthetic localhost-only storage. It makes no production requests.

## Historical fixture

`mobile/tests/fixtures/legacy-training-a88f020.json` was serialized by the older code at `a88f020aa4be49bdad63934d9d7c4c9d4a0b5dfc`. The coordinates, seed and one two-unit Ion Fuel purchase are synthetic. Regenerate the fixture using that exact revision in a temporary directory and its historical codec:

```sh
fixture_dir=$(mktemp -d)
git archive a88f020aa4be49bdad63934d9d7c4c9d4a0b5dfc mobile | tar -x -C "$fixture_dir"
(
  cd "$fixture_dir"
  node --input-type=module <<'JS'
import { createGame, trade } from "./mobile/src/game/engine.ts";
import { encodeGameState } from "./mobile/src/persistence.ts";
const game = createGame({
  origin: { latitude: 10.123456, longitude: 20.654321 },
  seed: "release-qa-legacy-training",
});
const portId = game.ports[0].id;
const docked = { ...game, encounter: null, dockedPortId: portId, revealedMarketIds: [portId] };
console.log(encodeGameState(trade(docked, { portId, commodityId: "ion_fuel", side: "buy", quantity: 2 })));
JS
) > mobile/tests/fixtures/legacy-training-a88f020.json
```

## Native Android

The **Android release QA** workflow downloads the existing [123ab26 Android preview](https://github.com/nirmalhk7/wayfarer/releases/tag/android-preview-123ab26cfb992d71118e46883f4b37f8f52a37ad), verifies its APK digest, and builds a signed candidate with an empty trade-server URL. On a fresh Android 14 emulator it disables connectivity, trades through the older APK, uses `adb install -r`, and opens the candidate. It checks that neither the upgrade nor a force-stop brings Training credits
or cargo into Live. It then clears the disposable emulator app and verifies
a fresh Live start, denied permission, disabled Android location, and a
San Mateo Compass fix injected through the emulator GPS feed. A stationary
synthetic fix must leave Station locked. The workflow retains screen evidence
and logs only.

To run the same check locally, verify the older APK against SHA-256 `d6ffb56466b4f9f37674568fa0f516a5f1115991e58fe2c472117fcf0bc0f571`. Start a fresh Android emulator and use its serial. Both preview APKs must use the same preview signing certificate.

```sh
CI=1 EXPO_OFFLINE=1 EXPO_PUBLIC_WAYFARER_TRADE_URL= \
  bash mobile/tools/build-preview-apk.sh /tmp/wayfarer-qa-apk "$WAYFARER_ATLAS_TEST_DATA"
ANDROID_SERIAL=emulator-5554 python3 tools/release-qa/android-upgrade.py \
  /absolute/path/to/older.apk /tmp/wayfarer-qa-apk/Wayfarer-android-preview.apk /tmp/wayfarer-qa-evidence
```
