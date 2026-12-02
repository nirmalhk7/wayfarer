"""Capture the public, synthetic UX paths of the pinned installed Live APK."""
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import time
from xml.etree import ElementTree

qa = runpy.run_path(str(Path(__file__).with_name("android-upgrade.py")))
PACKAGE = qa["PACKAGE"]
adb, shell, until, screen = (qa[name] for name in ("adb", "shell", "until", "screen"))
launch, stop = qa["launch"], qa["stop"]
evidence = Path(sys.argv[2])


def offline():
    return (shell("settings", "get", "global", "airplane_mode_on") == "1"
            and re.search(r"^Active default network: (?:none|null) *$", shell("dumpsys", "connectivity"), re.M))


def labels(node):
    return tuple(dict.fromkeys(node.get(k) for k in ("text", "content-desc") if node.get(k)))


def find(expression, *, package=PACKAGE, timeout=25, gps=None):
    pattern = re.compile(expression, re.I)

    def query():
        if gps:
            assert b"OK" in adb("emu", "geo", "fix", *gps)
        try:
            _, nodes = screen()
        except (subprocess.SubprocessError, ElementTree.ParseError):
            return None
        return next(((n,) for n in nodes
                     if (n.get("package") == package or
                         (package == "permissioncontroller" and n.get("package", "").endswith(".permissioncontroller")))
                     and any(pattern.fullmatch(text) for text in labels(n))), None)

    try:
        return until(query, expression, timeout=timeout)[0]
    except RuntimeError:
        print(f"UNOBSERVED: {expression}")
        return None


def tap(expression, *, package=PACKAGE, timeout=25):
    node = find(expression, package=package, timeout=timeout)
    if node is None:
        return False
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
    print(f"TAP {labels(node)} {node.get('bounds')}")
    shell("input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))
    return True


def capture(name):
    assert offline(), "Android has a default network"
    raw, nodes = screen()
    (evidence / f"{name}.xml").write_bytes(raw)
    (evidence / f"{name}.png").write_bytes(adb("exec-out", "screencap", "-p"))
    print(f"SCREEN {name}")
    for node in nodes:
        package = node.get("package", "")
        if package == PACKAGE or package.endswith(("permissioncontroller", ".settings")):
            if labels(node):
                bounds = node.get("bounds")
                state = ", selected" if node.get("selected") == "true" else ""
                print(f"  {bounds}{state}: {' | '.join(labels(node))}")


def view(tab, name):
    if tap(tab):
        capture(name)


def navigate(gps, arrival, name):
    if find(arrival, gps=gps, timeout=50) is not None:
        print(f"OBSERVED {arrival}")
    capture(name)


def main():
    assert re.fullmatch(r"emulator-\d+", os.environ["ANDROID_SERIAL"])
    adb("wait-for-device", timeout=200)
    until(lambda: shell("getprop", "sys.boot_completed") == "1", "boot", timeout=180)
    assert shell("getprop", "ro.kernel.qemu") == "1"
    assert "package:" not in shell("pm", "list", "packages", PACKAGE)
    shell("input", "keyevent", "KEYCODE_WAKEUP")
    shell("wm", "dismiss-keyguard")
    shell("settings", "put", "global", "stay_on_while_plugged_in", "7")
    shell("cmd", "connectivity", "airplane-mode", "enable")
    shell("svc", "wifi", "disable")
    shell("svc", "data", "disable")
    until(offline, "airplane mode with no default network")
    for prop in ("ro.build.fingerprint", "ro.build.version.release", "ro.build.version.sdk"):
        print(f"{prop}={shell('getprop', prop)}")
    print(shell("wm", "size"), shell("wm", "density"))
    print("Accessibility service candidates:", shell("cmd", "package", "query-services", "--brief",
          "-a", "android.accessibilityservice.AccessibilityService"))
    print("Enabled accessibility services:", shell("settings", "get", "secure", "enabled_accessibility_services"))
    assert b"Success" in adb("install", sys.argv[1], timeout=120)
    print("\n".join(line.strip() for line in shell("dumpsys", "package", PACKAGE).splitlines()
                    if "versionName=" in line or "versionCode=" in line))
    launch()
    assert find("Start live navigation") is not None, "Live launch did not expose Start live navigation"
    capture("01-fresh-bridge")
    view("Compass", "01a-fresh-compass")
    view("Station", "01b-fresh-station")
    tap("Bridge")
    if tap("Start live navigation"):
        capture("02-first-location-dialog")
        tap("Don.t allow", package="permissioncontroller", timeout=12)
        capture("03-after-denial")
        view("Compass", "03a-denied-compass")
        view("Station", "03b-denied-station")
        tap("Bridge")
    if tap("Retry Live navigation", timeout=10):
        capture("04-retry-location-dialog")
        tap("While using the app", package="permissioncontroller", timeout=10)
        capture("05-after-location-grant")
        if tap("Don.t allow", package="permissioncontroller", timeout=7):
            capture("06-after-motion-denial")
    # Continue native GPS coverage even if the system dialog path was unavailable.
    fine = "android.permission.ACCESS_FINE_LOCATION"
    coarse = "android.permission.ACCESS_COARSE_LOCATION"
    current_grant = shell("dumpsys", "package", PACKAGE)
    if not re.search(re.escape(fine) + r": granted=true", current_grant):
        print("Continuing GPS scenarios with synthetic adb foreground permission grant")
        for permission in (coarse, fine):
            shell("pm", "grant", PACKAGE, permission)
        stop()
        launch()
    shell("cmd", "location", "set-location-enabled", "false")
    tap("Retry Live navigation|Start live navigation", timeout=10)
    if find("Android location is off", timeout=8) is None:
        print("Location-off copy unavailable in the current state")
    capture("07-location-off")
    shell("cmd", "location", "set-location-enabled", "true")
    tap("Retry Live navigation|Start live navigation", timeout=10)
    # Deny a motion prompt if displayed. No walking or purchase action is injected.
    tap("Don.t allow", package="permissioncontroller", timeout=7)
    san_mateo = ("-122.2711", "37.5585")
    boundary = ("-122.45", "37.708333")
    san_francisco = ("-122.4384", "37.7599")
    navigate(san_mateo, "Arrived in San Mateo", "08-san-mateo-bridge")
    view("Compass", "09-san-mateo-compass")
    view("Station", "10-offline-station")
    view("Hold", "11-hold")
    tap("Bridge")
    navigate(boundary, r"Near a port boundary.*", "12-border-bridge")
    navigate(san_francisco, "Arrived in San Francisco", "13-san-francisco-bridge")
    view("Compass", "14-san-francisco-compass")
    shell("settings", "put", "system", "font_scale", "2.0")
    print("Configured Android font_scale:", shell("settings", "get", "system", "font_scale"))
    stop()
    launch()
    capture("15-large-bridge")
    view("Compass", "16-large-compass-no-fix")
    view("Station", "17-large-station")
    view("Hold", "18-large-hold")
    if tap("Bridge") and tap("Start live navigation|Retry Live navigation", timeout=10):
        navigate(san_francisco, "Arrived in San Francisco", "19-large-bridge-with-fix")
        view("Compass", "20-large-compass-with-fix")
    talkback = "com.google.android.marvin.talkback/.TalkBackService"
    services = shell("cmd", "package", "query-services", "--brief",
                     "-a", "android.accessibilityservice.AccessibilityService")
    if talkback in services:
        summary = shell("dumpsys", "package", "com.google.android.marvin.talkback")
        print("TalkBack", next((line.strip() for line in summary.splitlines() if "versionName=" in line), "version unavailable"))
        shell("settings", "put", "secure", "enabled_accessibility_services", talkback)
        shell("settings", "put", "secure", "accessibility_enabled", "1")
        time.sleep(3)
        print("TalkBack enabled setting:", shell("settings", "get", "secure", "enabled_accessibility_services"))
        capture("21-talkback-enabled")
    print("Final airplane mode verified:", bool(offline()))


if __name__ == "__main__":
    main()
