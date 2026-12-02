import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import Svg, { Circle, Line, Path, Text as CompassText } from "react-native-svg";

import { compassRange, type CompassDirection } from "../game/compass";
import { COCKPIT as COLORS } from "./cockpitTheme";

export type PortReading = {
  id: string;
  name: string;
  detail?: string;
  current?: boolean;
  direction?: CompassDirection;
};

const center = 60;
const sectors = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

function dialPoint(angle: number, radius: number) {
  const radians = angle * Math.PI / 180;
  return { x: center + radius * Math.sin(radians), y: center - radius * Math.cos(radians) };
}

const ticks = Array.from({ length: 48 }, (_, i) => ({
  start: dialPoint(i * 7.5, i % 6 === 0 ? 39 : i % 2 === 0 ? 42 : 44),
  end: dialPoint(i * 7.5, 47),
}));
const cardinal = ["N", "E", "S", "W"].map((letter, i) => ({ letter, ...dialPoint(i * 90, 54) }));

function BearingDial({ readings, selectedId }: { readings: PortReading[]; selectedId?: string }) {
  return (
    <Svg width="100%" height="100%" viewBox="0 0 120 120">
      <Circle cx={center} cy={center} r={49} fill={COLORS.deep} stroke={COLORS.line} strokeWidth={0.5} />
      <Circle cx={center} cy={center} r={33} fill="none" stroke={COLORS.line} strokeWidth={0.5} />
      <Path d="M 60 27 V 93 M 27 60 H 93" fill="none" stroke={COLORS.line} strokeWidth={0.5} />
      {ticks.map(({ start, end }, i) => (
        <Line key={i} x1={start.x} y1={start.y} x2={end.x} y2={end.y}
          stroke={i === 0 ? COLORS.accent : i % 6 === 0 ? COLORS.signal : COLORS.frame}
          strokeWidth={i % 6 === 0 ? 1.15 : 0.65} />
      ))}
      {cardinal.map(({ letter, x, y }) => (
        <CompassText key={letter} x={x} y={y + 2.5} textAnchor="middle"
          fontSize={7.5} fontWeight="700" fill={letter === "N" ? COLORS.accent : COLORS.text}>{letter}</CompassText>
      ))}
      {readings.map(({ id, direction }) => {
        if (direction?.bearing == null) return null;
        const selected = id === selectedId;
        const mark = dialPoint(direction.bearing, 33);
        return <Circle key={id} cx={mark.x} cy={mark.y} r={selected ? 3 : 2.3}
          fill={selected ? COLORS.accent : COLORS.signal} stroke={COLORS.deep} strokeWidth={0.7} />;
      })}
      <Circle cx={center} cy={center} r={2} fill={COLORS.text} />
    </Svg>
  );
}

export function PortCompass({ readings, selectedId, onSelect, emptyMessage }: {
  readings: PortReading[];
  selectedId?: string;
  onSelect?: (id: string) => void;
  emptyMessage?: string;
}) {
  const { width, fontScale } = useWindowDimensions();
  const singleColumn = width < 350 || fontScale > 1.25;
  const ports = readings.filter((row) => !row.current)
    .sort((a, b) => (a.direction?.meters ?? Infinity) - (b.direction?.meters ?? Infinity));
  const assigned = new Set<number>();
  const current = readings.find((row) => row.current);

  function portLabel(row: PortReading) {
    const range = row.direction ? compassRange(row.direction) : "Range unavailable";
    const bearing = row.direction?.bearing;
    const sector = bearing != null ? Math.round(bearing / 45) % sectors.length : undefined;
    const testID = sector != null && !assigned.has(sector) ? "port-signal-" + sectors[sector] : undefined;
    if (sector != null) assigned.add(sector);
    const selected = row.id === selectedId;
    const label = [onSelect ? "Select " + row.name : row.name, row.detail, range].filter(Boolean).join(", ");
    const content = <>
      <Text style={[styles.name, selected && styles.highlight]}>{row.name}</Text>
      <Text style={styles.range}>{range}</Text>
      {onSelect && row.detail && <Text style={styles.detail}>{row.detail}</Text>}
    </>;
    const style = [styles.reading, singleColumn && styles.fullWidth, selected && styles.selected];
    return onSelect ? (
      <Pressable key={row.id} testID={testID} accessibilityRole="button" accessibilityState={{ selected }}
        accessibilityLabel={label} onPress={() => onSelect(row.id)}
        style={({ pressed }) => [...style, pressed && styles.pressed]}>{content}</Pressable>
    ) : <View key={row.id} testID={testID} accessible accessibilityLabel={label} style={style}>{content}</View>;
  }

  return (
    <View style={styles.frame} testID="port-compass">
      <View style={styles.instrument}>
        {current && <View style={styles.current} accessible accessibilityLabel={"Current port, " + current.name}>
          <Text style={styles.currentName}>{current.name}</Text>
          <Text style={styles.detail}>Current port</Text>
        </View>}
        <View style={styles.rose} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          <BearingDial readings={ports} selectedId={selectedId} />
        </View>
        <Text style={styles.legend}>{emptyMessage ?? "North up · Straight-line range"}</Text>
      </View>
      {ports.length > 0 && <View style={styles.list}>{ports.map(portLabel)}</View>}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: { paddingTop: 12, gap: 12 },
  instrument: { borderWidth: 1, borderColor: COLORS.line, borderRadius: 14, backgroundColor: COLORS.deep, padding: 12 },
  current: { paddingHorizontal: 8, paddingTop: 2, alignItems: "center", gap: 2 },
  currentName: { color: COLORS.accent, fontSize: 25, fontFamily: "serif", fontWeight: "700", textAlign: "center" },
  rose: { width: "100%", maxWidth: 222, alignSelf: "center", aspectRatio: 1 },
  legend: { color: COLORS.muted, fontSize: 12, textAlign: "center", paddingTop: 4 },
  list: { flexDirection: "row", flexWrap: "wrap", columnGap: 12 },
  reading: { flexBasis: "46%", flexGrow: 1, minHeight: 55, minWidth: 0, borderTopWidth: 1,
    borderColor: COLORS.line, justifyContent: "center", paddingHorizontal: 8, paddingVertical: 8, gap: 3 },
  fullWidth: { flexBasis: "100%" },
  selected: { borderColor: COLORS.accent, backgroundColor: COLORS.panel },
  pressed: { backgroundColor: COLORS.panelLift },
  name: { color: COLORS.text, fontSize: 15, fontWeight: "700" },
  highlight: { color: COLORS.accent },
  range: { color: COLORS.signal, fontFamily: "monospace", fontSize: 12, fontVariant: ["tabular-nums"] },
  detail: { color: COLORS.muted, fontSize: 12 },
});
