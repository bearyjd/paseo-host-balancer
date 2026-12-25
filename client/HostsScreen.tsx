// The sidebar screen: every host side by side. It asks the plugin again while it is on show and
// stops when it is not. It only reads.
import { useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { fleetRpc, type FleetHost } from "../shared/rpc.ts";
import { activityLines, ago, hostTitle, loadLines, readingAge } from "./format.ts";

export const SCREEN_ID = "hosts";
/** Between an answer and the next question. */
export const POLL_MS = 10_000;
/** The same, while a host is being read. */
export const CHECKING_POLL_MS = 2000;
/** How often a screen that is not on show looks whether it is again. It asks the plugin nothing. */
export const HIDDEN_POLL_MS = 2000;
/** How often the shown ages move on between answers. */
export const TICK_MS = 5000;

export function HostsRow({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Server"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export function HostsScreen({ theme, layout }: PluginScreenProps) {
  const readFleet = useRpc(fleetRpc);
  const [seen, setSeen] = useState<{ hosts: FleetHost[]; at: number } | null>(null);
  const [trouble, setTrouble] = useState("");
  const [now, setNow] = useState(Date.now);
  const root = useRef<View>(null);
  // The loop below starts once and asks through whatever the app last gave.
  const read = useRef(readFleet);
  read.current = readFleet;

  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The next question is set only once this one is answered, so they never pile up.
    const ask = async () => {
      let delay = POLL_MS;
      try {
        const fleet = await read.current({});
        if (!open) return;
        if (fleet.ok) {
          setSeen({ hosts: fleet.hosts, at: Date.now() });
          if (fleet.hosts.some((host) => host.checking)) delay = CHECKING_POLL_MS;
          setTrouble("");
        } else setTrouble(fleet.error);
      } catch (error) {
        if (!open) return;
        setTrouble(`Cannot ask the plugin: ${errorText(error)}`);
      }
      setNow(Date.now());
      timer = setTimeout(askIfShown, delay);
    };
    // The app keeps a screen mounted after you go elsewhere and only hides it, so unmounting is not
    // enough: a hidden view measures as nothing. The SDK gives a screen no focus signal.
    const askIfShown = () => {
      const view = root.current;
      if (!view) return void ask();
      view.measureInWindow((_x, _y, width, height) => {
        if (!open) return;
        if (width > 0 && height > 0) void ask();
        else timer = setTimeout(askIfShown, HIDDEN_POLL_MS);
      });
    };
    void ask();
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => {
      open = false;
      clearTimeout(timer);
      clearInterval(tick);
    };
  }, []);

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const warning = { ...text, color: colors.statusWarning };
  const card = {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    padding: 12,
    gap: 4,
    backgroundColor: colors.surface1,
    // Side by side where there is room, one under the other on a phone.
    ...(layout.compact ? {} : { flexGrow: 1, flexBasis: 260, maxWidth: 420 }),
  };

  const since = seen ? now - seen.at : 0;
  const hostCard = (host: FleetHost, index: number) => {
    const age = readingAge(host, since);
    return (
      // Hosts that never connected have no id, and may have no label of their own.
      <View key={host.serverId ?? `unconnected-${index}`} style={card} testID={`hb-fleet-${host.serverId ?? host.name}`}>
        <Text style={{ ...text, fontWeight: "600" }}>{hostTitle(host)}</Text>
        {host.unread ? <Text style={warning}>Cannot be read: {host.unread}</Text> : null}
        {!host.load && !host.unread ? <Text style={muted}>Reading...</Text> : null}
        {age ? <Text style={age.old || host.unread ? warning : muted}>{age.text}</Text> : null}
        {loadLines(host).map((line) => (
          <Text key={line} style={text}>
            {line}
          </Text>
        ))}
        {host.serverId === null
          ? null
          : activityLines(host, since).map((line) => (
              <Text key={line} style={muted}>
                {line}
              </Text>
            ))}
        {host.unused ? <Text style={warning}>No start goes here: {host.unused}</Text> : null}
      </View>
    );
  };

  return (
    <View ref={root} collapsable={false} style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
        {seen === null && !trouble ? <Text style={muted}>Reading the hosts...</Text> : null}
        {trouble ? (
          <Text style={{ ...text, color: colors.statusDanger }} testID="hb-fleet-error">
            {trouble}
            {seen ? ` The hosts below are as answered ${ago(since)}.` : ""}
          </Text>
        ) : null}
        <View style={{ flexDirection: layout.compact ? "column" : "row", flexWrap: "wrap", gap: 12 }}>
          {seen?.hosts.map(hostCard)}
        </View>
        {seen ? (
          <Text style={muted}>
            Lower cost is better. Whether a repository can go to a host is shown in its workspace panel. Placements are
            counted since the plugin started.
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}
