"""Exercise a signed in-place upgrade on a fresh, disposable Android emulator."""
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from xml.etree import ElementTree

PACKAGE = "com.nirmalhk7.wayfarer"
DUMP = "/sdcard/wayfarer-release-qa.xml"


def adb(*args, timeout=30):
    return subprocess.check_output(["adb", *args], stderr=subprocess.STDOUT, timeout=timeout)


def shell(*args):
    return adb("shell", *args).decode().strip()


def until(check, description, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(1)
    raise RuntimeError("Timed out waiting for " + description)


def screen():
    shell("uiautomator", "dump", DUMP)
    raw = adb("exec-out", "cat", DUMP)
    return raw, list(ElementTree.fromstring(raw).iter("node"))


def locate(label, *, scroll=False):
    pattern = re.compile(label)

    def search():
        try:
            raw, nodes = screen()
        except (subprocess.SubprocessError, ElementTree.ParseError):
            return None
        for node in nodes:
            if node.get("package") == PACKAGE and any(
                pattern.fullmatch(node.get(attribute, "")) for attribute in ("content-desc", "text")
            ):
                return raw, node
        if scroll:
            shell("input", "swipe", "384", "980", "384", "530", "400")
        return None

    return until(search, label)


def tap(label, *, scroll=False):
    _, node = locate(label, scroll=scroll)
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    assert right > left and bottom > top, node.attrib
    shell("input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def stop():
    shell("am", "force-stop", PACKAGE)
    assert subprocess.run(
        ["adb", "shell", "pidof", PACKAGE], capture_output=True, timeout=10, check=False,
    ).returncode == 1, "Android still has a running Wayfarer process"


def launch():
    assert "Status: ok" in shell("am", "start", "-W", "-n", PACKAGE + "/.MainActivity")
    until(lambda: shell("pidof", PACKAGE), "Wayfarer process")


def capture(evidence, label):
    raw, _ = screen()
    (evidence / (label + ".xml")).write_bytes(raw)
    (evidence / (label + ".png")).write_bytes(adb("exec-out", "screencap", "-p"))


def assert_live_bridge():
    locate("Find your port")
    locate("Start live navigation")
    locate("900 CR")
    locate("0/8")
    _, nodes = screen()
    for node in nodes:
        if node.get("package") != PACKAGE:
            continue
        for attribute in ("text", "content-desc"):
            assert not re.search(r"training|simulat|freeport", node.get(attribute, ""), re.I), node.attrib


def assert_market_locked():
    locate("Market encrypted")
    _, nodes = screen()
    assert not any(re.match(r"Buy Ion Fuel", node.get("content-desc", "")) for node in nodes)


def main(previous, candidate, evidence):
    serial = os.environ.get("ANDROID_SERIAL", "")
    assert re.fullmatch(r"emulator-\d+", serial), "Set ANDROID_SERIAL to a fresh disposable emulator"
    adb("wait-for-device", timeout=200)
    until(lambda: shell("getprop", "sys.boot_completed") == "1", "Android boot", timeout=180)
    assert shell("getprop", "ro.kernel.qemu") == "1", "Only run on an emulator"
    assert "package:" not in shell("pm", "list", "packages", PACKAGE), "Use a fresh emulator without Wayfarer installed"
    shell("input", "keyevent", "KEYCODE_WAKEUP")
    shell("wm", "dismiss-keyguard")
    shell("wm", "size", "768x1366")
    shell("wm", "density", "280")
    shell("settings", "put", "global", "stay_on_while_plugged_in", "7")
    shell("cmd", "connectivity", "airplane-mode", "enable")
    shell("svc", "wifi", "disable")
    shell("svc", "data", "disable")
    until(lambda: re.search(r"^Active default network: (?:none|null) *$",
                           shell("dumpsys", "connectivity"), re.M), "offline Android")

    assert b"Success" in adb("install", previous, timeout=120)
    launch()
    tap("Simulate approach to Wayfarer Freeport", scroll=True)
    tap("PAY")
    tap("Station")
    tap("Open trade counter", scroll=True)
    tap(r"Buy Ion Fuel, \d+ credits", scroll=True)
    locate("Cargo loaded. Choose your next stop on the compass.")
    tap("Hold")
    _, old_credit = locate(r"\d+ CR")
    assert 0 < int(old_credit.get("text").split()[0]) < 900
    locate("1/8")
    capture(evidence, "01-legacy-training-save")

    stop()
    assert b"Success" in adb("install", "-r", candidate, timeout=120)
    launch()
    assert_live_bridge()
    capture(evidence, "02-live-after-upgrade")

    stop()
    launch()
    assert_live_bridge()
    # A second start after clearing this disposable app tests a genuine fresh launch.
    stop()
    assert shell("pm", "clear", PACKAGE) == "Success"
    launch()
    assert_live_bridge()
    capture(evidence, "03-live-fresh-install")

    fine = "android.permission.ACCESS_FINE_LOCATION"
    coarse = "android.permission.ACCESS_COARSE_LOCATION"
    for permission in (fine, coarse):
        shell("pm", "set-permission-flags", PACKAGE, permission, "user-set", "user-fixed")
    tap("Start live navigation")
    locate("Location permission denied")
    locate("Open Android settings")
    capture(evidence, "04-location-denied")

    for permission in (coarse, fine):
        shell("pm", "clear-permission-flags", PACKAGE, permission, "user-set", "user-fixed")
        shell("pm", "grant", PACKAGE, permission)
    shell("cmd", "location", "set-location-enabled", "false")
    tap("Retry Live navigation")
    locate("Android location is off")
    capture(evidence, "05-location-off")

    # The motion prompt otherwise covers the app when GPS starts. Permission alone must not unlock trade.
    shell("pm", "grant", PACKAGE, "android.permission.ACTIVITY_RECOGNITION")
    shell("cmd", "location", "set-location-enabled", "true")
    # The emulator's GPS hardware feed uses public synthetic coordinates, not a saved player location.
    assert b"OK" in adb("emu", "geo", "fix", "-122.2711", "37.5585")
    tap("Retry Live navigation")
    locate("Arrived in San Mateo")
    tap("Compass")
    locate(r"Current port, San Mateo|San Mateo")
    locate(r"San Francisco, .* true")
    capture(evidence, "06-live-compass-synthetic-gps")
    tap("Station")
    assert_market_locked()
    capture(evidence, "07-station-locked-without-walking")
    print("Upgrade and fresh start opened Live with fresh ship progress. Denial and location-off were visible. Synthetic GPS resolved San Mateo and kept Station locked.")


if __name__ == "__main__":
    target = Path(sys.argv[3])
    target.mkdir(parents=True, exist_ok=True)
    main(sys.argv[1], sys.argv[2], target)
