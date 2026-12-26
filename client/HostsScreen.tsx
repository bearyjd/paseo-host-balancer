// The sidebar screen: every host side by side, and under them the agents of all of them. It asks the
// plugin again while it is on show and stops when it is not. Only the New task form, the
// queue and the actions of an agent do anything.
import { useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { fleetRpc, type FleetHost } from "../shared/rpc.ts";
import { AgentList } from "./AgentList.tsx";
import { NewTask } from "./NewTask.tsx";
import { QueueList } from "./QueueList.tsx";
import { StartList } from "./StartList.tsx";
import { activityLines, ago, hostTitle, loadLines, readingAge } from "./format.ts";
import { usePolling } from "./poll.ts";

export const SCREEN_ID = "hosts";
/** Between an answer and the next question. */
export const POLL_MS = 10_000;
/** The same, while a host is being read. */
export const CHECKING_POLL_MS = 2000;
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

export function HostsScreen({ theme, layout, navigation }: PluginScreenProps) {
  const readFleet = useRpc(fleetRpc);
  const [seen, setSeen] = useState<{ hosts: FleetHost[]; at: number } | null>(null);
  const [trouble, setTrouble] = useState("");
  const [now, setNow] = useState(Date.now);
  const [adding, setAdding] = useState(false);
  const root = useRef<View>(null);

  usePolling(root, async (open) => {
    let delay = POLL_MS;
    try {
      const fleet = await readFleet({});
      if (!open()) return delay;
      if (fleet.ok) {
        setSeen({ hosts: fleet.hosts, at: Date.now() });
        if (fleet.hosts.some((host) => host.checking)) delay = CHECKING_POLL_MS;
        setTrouble("");
      } else setTrouble(fleet.error);
    } catch (error) {
      if (!open()) return delay;
      setTrouble(`Cannot ask the plugin: ${errorText(error)}`);
    }
    setNow(Date.now());
    return delay;
  });
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(tick);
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
        <Pressable
          accessibilityRole="button"
          onPress={() => setAdding(!adding)}
          style={{ alignSelf: "flex-start", borderRadius: 8, paddingVertical: 8, paddingHorizontal: 14, backgroundColor: adding ? colors.surface2 : colors.accent }}
          testID="hb-add-task"
        >
          <Text style={{ ...text, color: adding ? colors.foreground : colors.accentForeground }}>{adding ? "Close" : "New task"}</Text>
        </Pressable>
        {adding ? <NewTask theme={theme} onStarted={() => setAdding(false)} /> : null}
        <QueueList root={root} theme={theme} />
        <StartList root={root} theme={theme} navigation={navigation} />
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
        <AgentList root={root} theme={theme} navigation={navigation} />
      </ScrollView>
    </View>
  );
}
