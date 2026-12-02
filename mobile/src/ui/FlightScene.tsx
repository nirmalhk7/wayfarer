import { useEffect, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  ImageBackground,
  StyleSheet,
  Text,
  useAnimatedValue,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from "react-native";

import { COCKPIT as COLORS } from "./cockpitTheme";

const HANGAR: ImageSourcePropType = require("../../assets/vistas/hangar.png");
const MARKET: ImageSourcePropType = require("../../assets/vistas/market.png");
const CARGO: ImageSourcePropType = require("../../assets/vistas/cargo.png");
const DESTINATIONS: Record<string, ImageSourcePropType> = {
  "WFR-00": require("../../assets/vistas/wfr.png"),
  "CND-04": require("../../assets/vistas/cnd.png"),
  "LMN-17": require("../../assets/vistas/lmn.png"),
  "VEL-09": require("../../assets/vistas/vel.png"),
  "MRW-31": require("../../assets/vistas/mrw.png"),
  "ORC-22": require("../../assets/vistas/orc.png"),
  "KPL-08": require("../../assets/vistas/kpl.png"),
};

type Vista = "flight" | "docked" | "market" | "market-locked" | "cargo";

export function FlightScene({ vista, callsign, title, status, children }: {
  vista: Vista;
  callsign?: string;
  title: string;
  status: string;
  children?: ReactNode;
}) {
  const { height, width } = useWindowDimensions();
  const fade = useAnimatedValue(1);
  // Until Android reports the preference, use a static cut.
  const [animate, setAnimate] = useState(false);
  const locked = vista === "market-locked";
  const interior = vista === "market" || locked || vista === "cargo";
  const source = vista === "flight" ? DESTINATIONS[callsign ?? ""] ?? DESTINATIONS["WFR-00"]
    : vista === "cargo" ? CARGO : interior ? MARKET : HANGAR;
  const sceneHeight = interior ? Math.min(218, Math.max(124, height * 0.23))
    : Math.min(384, Math.max(186, height * 0.39));
  const titleSize = Math.min(48, Math.max(30, width * 0.096));

  useEffect(() => {
    let active = true;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (reduced) => {
      if (active) setAnimate(!reduced);
    });
    AccessibilityInfo.isReduceMotionEnabled()
      .then((reduced) => { if (active) setAnimate(!reduced); })
      .catch(() => {});
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (!animate) {
      fade.setValue(1);
      return;
    }
    // Fade in the picture only. The current port and controls remain readable.
    fade.setValue(0.78);
    const transition = Animated.timing(fade, {
      toValue: 1,
      duration: 210,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    transition.start();
    return () => transition.stop();
  }, [animate, fade, source, vista]);

  return (
    <View testID={"vista-" + vista} style={styles.scene}>
      <View style={[styles.artWindow, { height: sceneHeight }]}
        accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: fade }]}>
          <ImageBackground resizeMode="cover" source={source} style={styles.art} />
        </Animated.View>
        {locked && <View pointerEvents="none" style={styles.lockedGlass} />}
        <View style={[styles.corner, styles.upperLeft]} />
        <View style={[styles.corner, styles.upperRight]} />
      </View>
      <View style={styles.caption}>
        <Text accessibilityRole="header" style={[styles.title, { fontSize: titleSize }]}>{title}</Text>
        <Text style={[styles.status, locked && styles.lockedStatus]} accessibilityLiveRegion="polite">{status}</Text>
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  scene: { backgroundColor: COLORS.void, paddingTop: 8, paddingHorizontal: 20 },
  artWindow: { overflow: "hidden", backgroundColor: COLORS.deep, borderWidth: 1, borderColor: COLORS.frame,
    borderTopLeftRadius: 14, borderTopRightRadius: 14 },
  art: { flex: 1, alignSelf: "stretch" },
  corner: { position: "absolute", top: 12, width: 12, height: 12, borderTopWidth: 1, borderColor: "#fff0dcb3" },
  upperLeft: { left: 12, borderLeftWidth: 1 },
  upperRight: { right: 12, borderRightWidth: 1 },
  caption: { paddingTop: 12, paddingHorizontal: 12, paddingBottom: 14, gap: 5, backgroundColor: COLORS.panel,
    borderColor: COLORS.frame, borderWidth: 1, borderTopWidth: 0, borderBottomLeftRadius: 14, borderBottomRightRadius: 14, marginBottom: 12 },
  title: { color: COLORS.text, fontFamily: "serif", fontWeight: "700", letterSpacing: -0.9 },
  status: { color: COLORS.signal, fontSize: 13, fontWeight: "700" },
  lockedStatus: { color: COLORS.accent },
  lockedGlass: { ...StyleSheet.absoluteFill, backgroundColor: "#1013216b" },
});
