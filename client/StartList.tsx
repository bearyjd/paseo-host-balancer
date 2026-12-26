// The latest starts, from the plugin's own memory, so that they are still there after the app itself
// was reloaded.
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useState, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { startsRpc, type StartEntry } from "../shared/rpc.ts";
import { ago } from "./format.ts";
import { usePolling } from "./poll.ts";

export const STARTS_POLL_MS = 3000;
/** A finished start leaves the list after this. Its agent is in the agent list. */
export const SHOWN_MS = 30 * 60_000;

interface Props extends Pick<PluginScreenProps, "theme" | "navigation"> {
  root: RefObject<View | null>;
}

export function StartList({ root, theme, navigation }: Props) {
  const readStarts = useRpc(startsRpc);
  const [starts, setStarts] = useState<StartEntry[]>([]);
  const [trouble, setTrouble] = useState("");
  /** Failed starts the user has read. */
  const [hidden, setHidden] = useState<string[]>([]);

  usePolling(root, async (open) => {
    try {
      const answer = await readStarts({});
      if (!open()) return STARTS_POLL_MS;
      setStarts(answer.starts);
      setTrouble("");
    } catch (error) {
      if (open()) setTrouble(`Cannot ask how the starts went: ${errorText(error)}`);
    }
    return STARTS_POLL_MS;
  });

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const shown = starts.filter((one) => (one.result === null || one.ageMs < SHOWN_MS) && !hidden.includes(one.requestId));
  if (shown.length === 0 && !trouble) return null;
  return (
    <View style={{ gap: 8 }} testID="hb-starts">
      <Text style={{ ...text, fontWeight: "600" }}>Starts</Text>
      {trouble ? <Text style={{ ...text, color: colors.statusWarning }}>{trouble}</Text> : null}
      {shown.map(({ requestId, title, ageMs, result }) => {
        const agent = result?.agent;
        const state = result === null ? "Starting" : result.ok ? "Started" : "Not started";
        const tone = result === null ? colors.foregroundMuted : result.ok ? colors.statusSuccess : colors.statusDanger;
        return (
          <View
            key={requestId}
            style={{ padding: 12, gap: 4, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 }}
            testID={`hb-start-${requestId}`}
          >
            <View style={{ flexDirection: "row", gap: 12 }}>
              <Text style={{ ...text, flex: 1, fontWeight: "600" }} numberOfLines={1}>
                {title}
              </Text>
              <Text style={{ ...text, color: tone }}>{state}</Text>
            </View>
            <Text style={muted}>{agent ? `${agent.host}, ${ago(ageMs)}` : ago(ageMs)}</Text>
            {result && !result.ok ? <Text style={text}>{result.message}</Text> : null}
            <View style={{ flexDirection: "row", gap: 16 }}>
              {agent && navigation ? (
                <Pressable
                  accessibilityRole="button"
                  testID={`hb-start-open-${requestId}`}
                  onPress={() => {
                    try {
                      navigation.openAgent({ agentId: agent.agentId, serverId: agent.serverId });
                    } catch (error) {
                      setTrouble(`Cannot open the agent: ${errorText(error)}`);
                    }
                  }}
                >
                  <Text style={{ ...text, color: colors.accent }}>Open agent</Text>
                </Pressable>
              ) : null}
              {result ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setHidden([...hidden, requestId])}
                  testID={`hb-start-hide-${requestId}`}
                >
                  <Text style={muted}>Hide</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}
