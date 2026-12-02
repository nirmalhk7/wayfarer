"""Capture the signed production Live UI on a disposable offline Android emulator."""
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
from xml.etree.ElementTree import ParseError


qa = runpy.run_path(str(Path(__file__).with_name("android-upgrade.py")))
adb, shell, until = (qa[name] for name in ("adb", "shell", "until"))
tap, locate, launch, stop = (qa[name] for name in ("tap", "locate", "launch", "stop"))
screen = qa["screen"]
PACKAGE = qa["PACKAGE"]
GPS_WAIT = r"Waiting for a fresh location fix|Waiting for GPS|Location fix expired|Location accuracy is too low|Location unavailable"
FORBIDDEN = re.compile(r"training|simulat|freeport|\b(?:map|chart|census|tiger|geoid|fips)\b", re.I)


def snapshot(evidence, name):
    raw, nodes = screen()
    labels = [node.get(attribute, "") for node in nodes if node.get("package") == PACKAGE
              for attribute in ("text", "content-desc")]
    assert any(labels), "The production app is not visible"
    assert not any(FORBIDDEN.search(label) for label in labels), labels
    (evidence / (name + ".xml")).write_bytes(raw)
    (evidence / (name + ".png")).write_bytes(adb("exec-out", "screencap", "-p"))


def offline():
    return shell("settings", "get", "global", "airplane_mode_on") == "1" and re.search(
        r"^Active default network: (?:none|null) *$", shell("dumpsys", "connectivity"), re.M,
    )


def main(previous, candidate, evidence):
    assert re.fullmatch(r"emulator-\d+", os.environ.get("ANDROID_SERIAL", ""))
    adb("wait-for-device", timeout=200)
    until(lambda: shell("getprop", "sys.boot_completed") == "1", "Android boot", timeout=180)
    assert shell("getprop", "ro.kernel.qemu") == "1"
    assert "package:" not in shell("pm", "list", "packages", PACKAGE)
    shell("input", "keyevent", "KEYCODE_WAKEUP")
    shell("wm", "dismiss-keyguard")
    shell("wm", "size", "768x1366")
    shell("wm", "density", "280")
    shell("settings", "put", "global", "stay_on_while_plugged_in", "7")
    shell("cmd", "connectivity", "airplane-mode", "enable")
    shell("svc", "wifi", "disable")
    if shell("service", "check", "phone") == "Service phone: found":
        shell("svc", "data", "disable")
    until(offline, "offline Android")

    assert b"Success" in adb("install", previous, timeout=120)
    launch()
    locate("Bridge")  # Normal older app startup may write its historical default save.
    stop()
    assert b"Success" in adb("install", "-r", candidate, timeout=120)
    launch()
    qa["assert_live_bridge"]()
    snapshot(evidence, "01-live-bridge-after-upgrade")
    stop()
    launch()
    qa["assert_live_bridge"]()
    stop()
    assert shell("pm", "clear", PACKAGE) == "Success"
    launch()
    qa["assert_live_bridge"]()
    locate("Location not active")
    snapshot(evidence, "02-fresh-live-bridge")

    fine = "android.permission.ACCESS_FINE_LOCATION"
    coarse = "android.permission.ACCESS_COARSE_LOCATION"
    motion = "android.permission.ACTIVITY_RECOGNITION"
    for permission in (coarse, fine, motion):
        shell("pm", "set-permission-flags", PACKAGE, permission, "user-set", "user-fixed")
    tap("Start live navigation")
    locate("Location permission denied")
    locate("Open Android settings")
    snapshot(evidence, "03-location-denied")

    for permission in (coarse, fine):
        shell("pm", "clear-permission-flags", PACKAGE, permission, "user-set", "user-fixed")
        shell("pm", "grant", PACKAGE, permission)
    shell("cmd", "location", "set-location-enabled", "false")
    tap("Retry Live navigation")
    locate("Android location is off")
    snapshot(evidence, "04-location-off")
    # With the provider disabled no automatic emulator fix can race this assertion.
    tap("Compass")
    locate("Port ranges unavailable")
    snapshot(evidence, "05-compass-with-location-off")
    tap("Bridge")

    shell("cmd", "location", "set-location-enabled", "true")
    tap("Retry Live navigation")
    # A hosted emulator may immediately provide its default location. Do not
    # treat that as the controlled GPS check below or assume a waiting window.

    def inject_and_check_bridge():
        # Fixed public test coordinates delivered by the emulator, without motion input.
        assert b"OK" in adb("emu", "geo", "fix", "-122.2711", "37.5585")
        try:
            _, nodes = screen()
        except (subprocess.SubprocessError, ParseError):
            return False
        return any(node.get("package") == PACKAGE and node.get("text") == "Arrived in San Mateo"
                   for node in nodes)

    try:
        until(inject_and_check_bridge, "San Mateo from the emulator GPS feed", timeout=75)
    except (RuntimeError, subprocess.SubprocessError, AssertionError) as error:
        locate(GPS_WAIT)
        snapshot(evidence, "07-unresolved-gps-after-injection")
        tap("Compass")
        locate("Port ranges unavailable")
        snapshot(evidence, "08-unresolved-compass-after-injection")
        tap("Station")
        qa["assert_market_locked"]()
        snapshot(evidence, "09-station-locked")
        assert offline(), "Android acquired a default network during the test"
        raise RuntimeError("GPS_WAIT_ONLY: captured the production waiting state. No port fix was verified.") from error

    snapshot(evidence, "07-live-bridge-san-mateo")
    tap("Compass")
    locate(r"Current port, San Mateo|San Mateo")
    locate(r"San Francisco, .* true")
    snapshot(evidence, "08-live-compass-san-mateo")
    tap("Station")
    qa["assert_market_locked"]()
    snapshot(evidence, "09-station-locked-without-walking")
    assert offline(), "Android acquired a default network during the test"
    print("PASS: signed offline upgrade and cold launch, denied/off/no-fix UI, emulator GPS Compass, and locked market")


if __name__ == "__main__":
    target = Path(sys.argv[3])
    target.mkdir(parents=True, exist_ok=True)
    main(sys.argv[1], sys.argv[2], target)
