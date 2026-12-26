// The open agents of every connected host, in one list. It only reads; a press opens the agent.
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useState, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { agentsRpc, type AgentHost } from "../shared/rpc.ts";
import { agentDetail, agentState, agentTrouble, ago, groupAgents, type ListedAgent } from "./format.ts";
import { usePolling } from "./poll.ts";

/** The plugin answers from memory, so asking often costs little. */
export const AGENTS_POLL_MS = 3000;
/** Rows shown of one group until the rest are asked for. */
export const GROUP_ROWS = 15;

interface Props extends Pick<PluginScreenProps, "theme" | "navigation"> {
  /** The screen's own view, measured to tell whether it is on show. */
  root: RefObject<View | null>;
}

export function AgentList({ root, theme, navigation }: Props) {
  const readAgents = useRpc(agentsRpc);
  const [seen, setSeen] = useState<{ hosts: AgentHost[]; at: number } | null>(null);
  const [trouble, setTrouble] = useState("");
  const [now, setNow] = useState(Date.now);
  /** The groups shown in full. */
  const [full, setFull] = useState<string[]>([]);

  usePolling(root, async (open) => {
    try {
      const agents = await readAgents({});
      if (!open()) return AGENTS_POLL_MS;
      if (agents.ok) setSeen({ hosts: agents.hosts, at: Date.now() });
      setTrouble(agents.ok ? "" : agents.error);
    } catch (error) {
      if (!open()) return AGENTS_POLL_MS;
      setTrouble(`Cannot ask the plugin: ${errorText(error)}`);
    }
    setNow(Date.now());
    return AGENTS_POLL_MS;
  });

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const warning = { ...text, color: colors.statusWarning };
  const since = seen ? now - seen.at : 0;

  function openAgent(agent: ListedAgent) {
    try {
      navigation?.openAgent({ agentId: agent.id, serverId: agent.serverId });
    } catch (error) {
      setTrouble(`Cannot open the agent: ${errorText(error)}`);
    }
  }

  const row = (agent: ListedAgent) => {
    const tone = agent.needs === "error" ? colors.statusDanger : agent.needs ? colors.statusWarning : colors.foregroundMuted;
    return (
      <Pressable
        key={`${agent.serverId}/${agent.id}`}
        accessibilityRole="button"
        accessibilityLabel={`Open ${agent.title}`}
        testID={`hb-agent-${agent.id}`}
        disabled={!navigation}
        onPress={() => openAgent(agent)}
        style={{
          padding: 12,
          gap: 2,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 8,
          backgroundColor: colors.surface1,
          opacity: agent.old ? 0.6 : 1,
        }}
      >
        <View style={{ flexDirection: "row", gap: 12 }}>
          <Text style={{ ...text, flex: 1, fontWeight: "600" }} numberOfLines={1}>
            {agent.title}
          </Text>
          <Text style={{ ...text, color: tone }}>{agentState(agent)}</Text>
        </View>
        <Text style={muted} numberOfLines={2}>
          {agentDetail(agent, since)}
        </Text>
      </Pressable>
    );
  };

  const groups = groupAgents(seen?.hosts ?? []).filter((group) => group.agents.length > 0);
  const troubles = (seen?.hosts ?? []).flatMap((host) => agentTrouble(host, since) ?? []);
  return (
    <View style={{ gap: 12 }} testID="hb-agents">
      {seen === null && !trouble ? <Text style={muted}>Asking for the agents...</Text> : null}
      {trouble ? (
        <Text style={{ ...text, color: colors.statusDanger }} testID="hb-agents-error">
          {trouble}
          {seen ? ` The agents below are as answered ${ago(since)}.` : ""}
        </Text>
      ) : null}
      {troubles.map((line) => (
        <Text key={line} style={warning}>
          {line}
        </Text>
      ))}
      {seen && groups.length === 0 && troubles.length === 0 ? <Text style={muted}>No open agents on any host.</Text> : null}
      {groups.map(({ title, agents }) => {
        const shown = full.includes(title) ? agents : agents.slice(0, GROUP_ROWS);
        return (
          <View key={title} style={{ gap: 8 }}>
            <Text style={{ ...text, fontWeight: "600" }}>{`${title} (${agents.length})`}</Text>
            {shown.map(row)}
            {shown.length < agents.length ? (
              <Pressable accessibilityRole="button" onPress={() => setFull([...full, title])}>
                <Text style={muted}>{`Show ${agents.length - shown.length} more`}</Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
