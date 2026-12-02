"""Drive the installed QA build through the real Live UI and a loopback backend."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.request import Request, urlopen
from uuid import uuid4
from xml.etree import ElementTree

PACKAGE = "com.nirmalhk7.wayfarer"
ADB = Path(os.environ["ANDROID_HOME"]) / "platform-tools" / "adb"
FIXTURE = "files/wayfarer-qa-sensors.json"
URL = "http://127.0.0.1:48937"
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
    wait(lambda: re.search(r"^Active default network: (?:none|null) *$", shell("dumpsys", "connectivity"), re.M),
         "guest external networking disabled")
    assert urlopen(URL + "/qa-ready", timeout=8).read() == b"ready"
    adb("reverse", "tcp:48937", "tcp:48937")
    response = shell("printf 'GET /qa-ready HTTP/1.0\\r\\nHost: localhost\\r\\n\\r\\n' | toybox nc -w 5 127.0.0.1 48937")
    assert "HTTP/1.1 200" in response and response.endswith("ready"), "Android loopback probe failed"
    print("PASS emulator boot, guest offline, and ADB loopback backend reachable")
    with apk.open("rb") as source:
        print("QA APK SHA-256", hashlib.file_digest(source, "sha256").hexdigest())
    assert b"Success" in adb("install", apk, timeout=150)
    fixture(A, "stationary")
    launch()
    find("Find your port")
    find("Start live navigation")
    print("PASS installed Android entry opened Live")
    (evidence / "01-live-bridge.png").write_bytes(adb("exec-out", "screencap", "-p"))
    auth = wait(lambda: token_file.read_text() if token_file.exists() else None, "synthetic local session")
    start = snapshot(auth)
    assert start["player"]["credits"] == 900
    tap("Start live navigation")
    find("Arrived in San Mateo")
    tap("Station")
    find("Market encrypted")
    assert snapshot(auth) == start
    print("PASS stationary fix did not qualify")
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
