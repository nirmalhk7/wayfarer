set -euo pipefail
test "${EXPO_PUBLIC_WAYFARER_TRADE_URL:?}" = http://127.0.0.1:48937
test -c /dev/kvm
sdkmanager=$(find "$ANDROID_HOME/cmdline-tools" -name sdkmanager -print -quit)
test -x "$sdkmanager"
(set +o pipefail; yes | "$sdkmanager" --licenses) >/dev/null
"$sdkmanager" 'platform-tools' 'emulator' 'platforms;android-36' 'build-tools;36.0.0' 'ndk;27.1.12297006' 'system-images;android-34;google_apis;x86_64' > "$RUNNER_TEMP/wayfarer-sdk.log" 2>&1 || { tail -60 "$RUNNER_TEMP/wayfarer-sdk.log"; exit 1; }
npm ci --prefix mobile --no-audit --no-fund
asset="$RUNNER_TEMP/wayfarer-atlas.zip"
curl -fsSL --retry 3 https://github.com/nirmalhk7/wayfarer/releases/download/android-preview-d103d31f5382d99140a4467dedc75864b59af040/Wayfarer-county2026-v2.zip -o "$asset"
printf '%s  %s\n' e2201fb42a6bfa27482981836851b04ecb466d762f307f93fe5688df30b403dd "$asset" | sha256sum -c -
node tools/hosted-native-qa/install-sensors.cjs
cd mobile
./node_modules/.bin/expo prebuild --platform android --no-install
assets=android/app/src/main/assets/wayfarer-atlas
mkdir -p "$assets"
unzip -q "$asset" -d "$assets"
printf '%s  %s\n' 58d905163328735005a2b496474f732e89007e7d353e5fd7c9ad6a97a0127caa "$assets/index.json" | sha256sum -c -
python3 - <<'PY'
from pathlib import Path
p = Path("android/app/build.gradle")
s = p.read_text()
assert s.count("react {") == 1
p.write_text(s.replace("react {", "react {\n    debuggableVariants = []", 1) + """

// The installed QA variant bundles its JS and keeps the existing dev-only loopback allowlist.
gradle.projectsEvaluated {
    tasks.named("createBundleDebugJsAndAssets", com.facebook.react.tasks.BundleHermesCTask).configure {
        devEnabled.set(true)
        doFirst { assert devEnabled.get() }
    }
}
""")
app = Path("android/app/src/main/java/com/nirmalhk7/wayfarer/MainApplication.kt")
source = app.read_text()
marker = "      context = applicationContext,"
assert source.count(marker) == 1
app.write_text(source.replace(marker, marker + "\n      useDevSupport = false,"))
PY
QA_DEBUG_KEY="$RUNNER_TEMP/wayfarer-disposable.debug.keystore"
keytool -genkeypair -keystore "$QA_DEBUG_KEY" -storepass android -keypass android -alias androiddebugkey -dname 'CN=Disposable Android QA' -keyalg RSA -keysize 2048 -validity 2 >/dev/null 2>&1
test -f android/app/debug.keystore
cp "$QA_DEBUG_KEY" android/app/debug.keystore
cd android
./gradlew --no-daemon --console=plain :app:assembleDebug -PreactNativeArchitectures=x86_64 > "$RUNNER_TEMP/wayfarer-gradle.log" 2>&1 || { tail -120 "$RUNNER_TEMP/wayfarer-gradle.log"; exit 1; }
test -s app/build/outputs/apk/debug/app-debug.apk
