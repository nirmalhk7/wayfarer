"""Drive the installed QA build through the real Live UI and a loopback backend."""
import hashlib
from http.client import HTTPResponse
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4
from xml.etree import ElementTree

PACKAGE = "com.nirmalhk7.wayfarer"
ADB = Path(os.environ["ANDROID_HOME"]) / "platform-tools" / "adb"
FIXTURE = "files/wayfarer-qa-sensors.json"
COOLDOWN = "files/live-vehicle-cooldown.v1"
URL = "http://127.0.0.1:48937"
urlopen = build_opener(ProxyHandler({})).open
A = ("county:06081", 37.5585, -122.2711)
B = ("county:06075", 37.7599, -122.4384)
C = "county:53033"


def adb(*args, data=None, timeout=35):
    return subprocess.run([ADB, *args], input=data, capture_output=True, check=True, timeout=timeout).stdout


def shell(*args, data=None):
    return adb("shell", *args, data=data).decode().strip()


def wait(check, label, seconds=75):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(.7)
    raise AssertionError("Timed out: " + label)


def screen():
    try:
        shell("uiautomator", "dump", "/sdcard/wayfarer-native.xml")
        raw = adb("exec-out", "cat", "/sdcard/wayfarer-native.xml")
        return [node for node in ElementTree.fromstring(raw).iter("node") if node.get("package") == PACKAGE]
    except (subprocess.SubprocessError, ElementTree.ParseError):
        return []


def find(pattern, *, scroll=False, enabled=False):
    def look():
        for node in screen():
            if any(re.fullmatch(pattern, node.get(key, "")) for key in ("text", "content-desc")) and (
                not enabled or node.get("enabled") == "true"
            ):
                return node
        if scroll:
            shell("input", "swipe", "384", "1010", "384", "540", "350")
        return None
    # ElementTree leaf nodes are falsy.
    return wait(lambda: (node,) if (node := look()) is not None else None, pattern)[0]


def tap(pattern, *, scroll=False):
    node = find(pattern, scroll=scroll, enabled=True)
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    assert right > left and bottom > top, node.attrib
    shell("input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def fixture(port, activity):
    _, latitude, longitude = port
    payload = json.dumps({"lat": latitude, "lon": longitude, "activity": activity,
                          "start": int(time.time() * 1000)}).encode()
    shell("-T", "run-as", PACKAGE, "tee", FIXTURE + ".tmp", data=payload)
    shell("run-as", PACKAGE, "mv", FIXTURE + ".tmp", FIXTURE)


def snapshot(auth, command=None):
    if command is not None:
        body = json.dumps({"id": str(uuid4()), **command}).encode()
        return json.load(urlopen(Request(URL + "/v1/live", data=body,
                                        headers={"Authorization": auth, "Content-Type": "application/json"}), timeout=8))
    return json.load(urlopen(Request(URL + "/v1/live", headers={"Authorization": auth}), timeout=8))


def market(state, port):
    return next((item for item in state["markets"] if item["id"] == port[0]), None)


def quote(state, port):
    return next(item for item in market(state, port)["market"] if item["commodityId"] == "ion_fuel")


def launch():
    output = shell("am", "start", "-W", "-a", "android.intent.action.MAIN",
                   "-c", "android.intent.category.LAUNCHER", "-n", PACKAGE + "/.MainActivity")
    assert "Status: ok" in output, output


def qualified(auth, port):
    fixture(port, "walking")
    return wait(lambda: (state if market(state := snapshot(auth), port) else None), "qualified walking visit", 100)


def guest_offline():
    return re.search(r"^Active default network: (?:none|null) *$", shell("dumpsys", "connectivity"), re.M)


def vehicle_cooldown():
    try:
        stored = shell("run-as", PACKAGE, "cat", COOLDOWN)
        return int(stored) if stored.isascii() and stored.isdigit() else None
    except subprocess.CalledProcessError:
        return None


def offline_navigation(evidence):
    tap("Start live navigation")
    find("Arrived in San Mateo")
    tap("Compass")
    find(r"Current port, San Mateo|San Mateo")
    find(r"San Francisco, .* true")
    tap("Station")
    find("Market encrypted")
    print("PASS offline Compass resolved San Mateo and a nearby bearing; stationary Station stayed locked")
    fixture(A, "automotive")
    expiry = wait(vehicle_cooldown, "vehicle cooldown persisted in Android app storage")
    fixture(A, "stationary")
    now = int(time.time() * 1000)
    assert 0 < expiry - now <= 33_000, "vehicle cooldown was not within its expected 30-second window"
    find("Market encrypted")
    print("PASS synthetic vehicle input wrote a bounded cooldown; Station stayed locked offline")
    (evidence / "02-offline-vehicle.png").write_bytes(adb("exec-out", "screencap", "-p"))


class ProbeSocket:
    def __init__(self, data):
        self.data = data

    def makefile(self, *_args, **_kwargs):
        return BytesIO(self.data)


def guest_transport():
    assert guest_offline(), "Guest acquired external networking"
    help_result = subprocess.run([ADB, "shell", "-T", "toybox nc --help"], capture_output=True, timeout=15)
    print(f"guest nc help exit={help_result.returncode} stdout={help_result.stdout[:3000]!r} stderr={help_result.stderr[:3000]!r}")
    reverse = subprocess.run([ADB, "reverse", "tcp:48937", "tcp:48937"], capture_output=True, timeout=15)
    print(f"adb reverse exit={reverse.returncode} stdout={reverse.stdout!r} stderr={reverse.stderr!r}")
    mappings = adb("reverse", "--list").decode()
    print("adb reverse --list:", repr(mappings))
    assert reverse.returncode == 0 and re.search(r"tcp:48937\s+tcp:48937", mappings)
    host_ready = False
    try:
        with urlopen(URL + "/qa-ready", timeout=8) as response:
            host_ready = response.status == 200 and response.read() == b"ready"
    except OSError as error:
        print("host loopback readiness error:", type(error).__name__, str(error))
    print("host loopback ready:", host_ready)
    # Keep stdin open briefly so guest nc cannot stop reading upon producer EOF.
    command = "(printf 'GET /qa-ready HTTP/1.0\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n'; sleep 3) | toybox nc -w 8 127.0.0.1 48937"
    result = subprocess.run([ADB, "shell", "-T", command], capture_output=True, timeout=15)
    print(f"guest loopback exit={result.returncode} stdout={result.stdout[:3000]!r} stderr={result.stderr[:3000]!r}")
    assert host_ready, "Host loopback server was unavailable"
    with HTTPResponse(ProbeSocket(result.stdout)) as response:
        response.begin()
        assert response.version in (10, 11) and response.status == 200 and response.read() == b"ready", (
            f"Unexpected loopback response: version={response.version} status={response.status}"
        )
    assert guest_offline(), "Guest acquired external networking during loopback probe"
    print("PASS Android guest received a complete local HTTP readiness response via adb reverse")


def main(apk, token_file, evidence):
    assert os.environ.get("ANDROID_SERIAL") == "emulator-5554"
    assert os.environ.get("EXPO_PUBLIC_WAYFARER_TRADE_URL") == URL
    assert ADB.is_file() and os.access(ADB, os.X_OK)
    adb("wait-for-device", timeout=180)
    wait(lambda: shell("getprop", "sys.boot_completed") == "1", "Android boot", 180)
    assert shell("getprop", "ro.kernel.qemu") == "1"
    assert "package:" not in shell("pm", "list", "packages", PACKAGE)
    shell("input", "keyevent", "KEYCODE_WAKEUP")
    shell("wm", "dismiss-keyguard")
    shell("wm", "size", "768x1366")
    shell("wm", "density", "280")
    shell("settings", "put", "global", "stay_on_while_plugged_in", "7")
    shell("cmd", "connectivity", "airplane-mode", "enable")
    shell("svc", "wifi", "disable")
    shell("svc", "data", "disable")
    wait(guest_offline, "guest external networking disabled")
    assert not adb("reverse", "--list").strip(), "Expected an unconnected guest before offline checks"
    with apk.open("rb") as source:
        print("QA APK SHA-256", hashlib.file_digest(source, "sha256").hexdigest())
    assert b"Success" in adb("install", apk, timeout=150)
    assert shell("pm", "path", PACKAGE).startswith("package:")
    print("PASS Android installed the signed debug candidate")
    fixture(A, "stationary")
    launch()
    find("Find your port")
    find("Start live navigation")
    print("PASS installed Android entry opened Live")
    (evidence / "01-live-bridge.png").write_bytes(adb("exec-out", "screencap", "-p"))
    offline_error = None
    try:
        offline_navigation(evidence)
    except (AssertionError, subprocess.SubprocessError) as error:
        offline_error = error
        print("Offline navigation did not complete:", error)
    guest_transport()
    if offline_error is not None:
        raise offline_error
    assert not token_file.exists(), "The application contacted the server during the offline phase"
    tap("Reconnect to trade server")
    auth = wait(lambda: token_file.read_text() if token_file.exists() else None, "synthetic local session")
    start = snapshot(auth)
    assert start["player"]["credits"] == 900
    assert not start["markets"]
    wait(lambda: (expiry := vehicle_cooldown()) is None or expiry <= int(time.time() * 1000),
         "offline vehicle cooldown to expire")
    assert snapshot(auth) == start
    print("PASS local session started with baseline balance and no offline visits")
    qualified(auth, A)
    tap("Bridge")
    tap("Enter station market")
    ask = quote(snapshot(auth), A)["ask"]
    tap(r"Buy Ion Fuel, \d+ credits", scroll=True)
    bought = wait(lambda: (state if (state := snapshot(auth))["player"]["cargo"].get("ion_fuel") == 1 else None), "one purchase")
    assert bought["player"]["credits"] == 900 - ask
    print("PASS qualified walking visit and one purchase")
    fixture(B, "automotive")
    tap("Bridge")
    find("Arrived in San Francisco")
    tap("Station")
    find("Market encrypted")
    assert snapshot(auth) == bought
    (evidence / "02-vehicle-locked.png").write_bytes(adb("exec-out", "screencap", "-p"))
    print("PASS vehicle crossing changed the port and did not grant a visit")
    fixture(B, "stationary")
    time.sleep(32)
    arrived = qualified(auth, B)
    contact = arrived.get("pendingLiveEncounter")
    if contact and contact["portId"] == B[0]:
        tap("Bridge")
        tap("Stop")
        wait(lambda: snapshot(auth).get("pendingLiveEncounter") is None, "resolved synthetic encounter")
        tap("Station")
    before = snapshot(auth)
    bid = quote(before, B)["bid"]
    find(r"Sell Ion Fuel, \d+ credits", scroll=True, enabled=True)
    advanced = snapshot(auth, {"kind": "arrive", "portId": C, "version": before["version"]})
    tap(r"Sell Ion Fuel, \d+ credits", scroll=True)
    # The status is above the trade panel.
    shell("input", "swipe", "384", "390", "384", "1110", "350")
    find(r"Market changed\..*")
    assert snapshot(auth)["player"] == before["player"]
    assert snapshot(auth)["version"] == advanced["version"]
    print("PASS stale sell did not settle and refreshed the quote")
    tap(r"Sell Ion Fuel, \d+ credits", scroll=True)
    sold = wait(lambda: (state if not (state := snapshot(auth))["player"]["cargo"].get("ion_fuel") else None), "one sale")
    assert sold["player"]["credits"] == before["player"]["credits"] + bid
    assert sold["version"] == advanced["version"] + 1
    assert quote(sold, B)["stock"] == quote(before, B)["stock"] + 1
    print("PASS explicit sell retry settled exactly once")
    shell("am", "force-stop", PACKAGE)
    assert not subprocess.run([ADB, "shell", "pidof", PACKAGE], capture_output=True, check=False).stdout.strip()
    launch()
    find("Start live navigation")
    tap("Hold")
    find(str(sold["player"]["credits"]) + " CR")
    tap("Station")
    find("Market encrypted")
    assert snapshot(auth) == sold
    (evidence / "03-reopen-locked.png").write_bytes(adb("exec-out", "screencap", "-p"))
    print("PASS process death retained balance, cargo, stock and revision; market re-locked")


if __name__ == "__main__":
    apk, token_file, evidence = map(Path, sys.argv[1:])
    try:
        main(apk, token_file, evidence)
    except Exception:
        try:
            (evidence / "failure-screen.png").write_bytes(adb("exec-out", "screencap", "-p"))
        except (OSError, subprocess.SubprocessError):
            pass
        raise
