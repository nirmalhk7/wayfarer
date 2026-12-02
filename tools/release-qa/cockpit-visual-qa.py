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


def state(evidence, label):
    tap("Hold")
    _, credit_node = locate(r"\d+ CR")
    raw, _ = locate("1/8")
    (evidence / (label + ".xml")).write_bytes(raw)
    (evidence / (label + ".png")).write_bytes(adb("exec-out", "screencap", "-p"))
    return credit_node.get("text")


def upgrade(previous, candidate, evidence):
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
    old_credits = state(evidence, "01-older-apk-saved")
    assert 0 < int(old_credits.split()[0]) < 900

    stop()
    assert b"Success" in adb("install", "-r", candidate, timeout=120)
    launch()
    assert state(evidence, "02-in-place-upgrade-offline") == old_credits
    tap("Station")
    locate("Bought 1 × Ion Fuel at Wayfarer Freeport", scroll=True)

    stop()
    launch()
    assert state(evidence, "03-force-stop-relaunch-offline") == old_credits
    tap("Station")
    locate("Bought 1 × Ion Fuel at Wayfarer Freeport", scroll=True)
    print("Older APK → in-place upgrade → force-stop → offline cold launch preserved credits, cargo and receipt")


if __name__ == "__main__":
    target = Path(sys.argv[3])
    target.mkdir(parents=True, exist_ok=True)
    upgrade(sys.argv[1], sys.argv[2], target)
    # Use the same built-in, offline Training scenario on two fresh app states.
    for label, apk in (("before", sys.argv[1]), ("after", sys.argv[2])):
        assert b"Success" in adb("uninstall", PACKAGE, timeout=45)
        assert b"Success" in adb("install", apk, timeout=120)
        assert shell("pm", "clear", PACKAGE) == "Success"
        launch()
        raw, _ = locate("Bridge")
        (target / (label + "-bridge.xml")).write_bytes(raw)
        (target / (label + "-bridge.png")).write_bytes(adb("exec-out", "screencap", "-p"))
        tap("Simulate approach to Wayfarer Freeport", scroll=True)
        tap("PAY")
        tap("Station")
        tap("Open trade counter", scroll=True)
        raw, buy = locate(r"Buy Ion Fuel, \d+ credits", scroll=True)
        assert buy.get("enabled") == "true", "Ion Fuel buy action is not enabled"
        (target / (label + "-market.xml")).write_bytes(raw)
        (target / (label + "-market.png")).write_bytes(adb("exec-out", "screencap", "-p"))
        stop()
    print("Matched baseline/candidate offline Bridge and Market screenshots captured")
