// Goes on with the work of an agent of this host in a new agent on another one. A live conversation
// cannot be moved, so the new agent gets a task that the user reads and edits first.
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { handoffRpc, overviewRpc, startRpc, type Handoff } from "../shared/rpc.ts";
import { finishedOverview, hostOrder, newRequestId, type RankedRow } from "./format.ts";

interface Props {
  theme: PluginScreenProps["theme"];
  agentId: string;
  running: boolean;
  /** The plugin has the start. */
  onStarted(): void;
}

export function MoveAgent({ theme, agentId, running, onStarted }: Props) {
  const readHandoff = useRpc(handoffRpc);
  const readOverview = useRpc(overviewRpc);
  const start = useRpc(startRpc);
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [prompt, setPrompt] = useState("");
  const [hosts, setHosts] = useState<RankedRow[] | null>(null);
  const [trouble, setTrouble] = useState("");
  const [sending, setSending] = useState(false);
  const pressed = useRef(false);
  /** As in the New task form: the same start sent again keeps its id. */
  const unsettled = useRef({ task: "", requestId: "" });

  useEffect(() => {
    let open = true;
    void (async () => {
      try {
        const answer = await readHandoff({ agentId });
        if (!open) return;
        if (!answer.ok) return setTrouble(answer.error);
        setHandoff(answer.handoff);
        setPrompt(answer.handoff.prompt);
        const { workspaceId, provider } = answer.handoff;
        const input = { requestId: newRequestId(), workspaceId, provider };
        const overview = await finishedOverview(() => readOverview(input), () => open);
        if (!open) return;
        if (!overview.ok) return setTrouble(overview.error);
        const local = overview.hosts.find((host) => host.isLocal)?.serverId;
        setHosts(hostOrder(overview).filter((row) => row.serverId !== local));
      } catch (error) {
        if (open) setTrouble(`Cannot ask the plugin: ${errorText(error)}`);
      }
    })();
    return () => void (open = false);
  }, [agentId]);

  async function press(pin: string) {
    if (!handoff || pressed.current || prompt.trim() === "") return;
    pressed.current = true;
    setSending(true);
    setTrouble("");
    const { workspaceId, provider, modeId } = handoff;
    const task = { workspaceId, provider, prompt, pin, ...(modeId ? { modeId } : {}) };
    const asked = JSON.stringify(task);
    if (unsettled.current.task !== asked) unsettled.current = { task: asked, requestId: newRequestId() };
    try {
      await start({ requestId: unsettled.current.requestId, ...task });
      onStarted();
    } catch (error) {
      setTrouble(`The start request failed: ${errorText(error)}\nIt may still have arrived: look under Starts before pressing again.`);
    }
    pressed.current = false;
    setSending(false);
  }

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const box = { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 8, backgroundColor: colors.surface0 };
  return (
    <View style={{ gap: 8 }} testID="hb-move-form">
      <Text style={muted}>
        {`A new agent goes on there from your last pushed commit, in a new worktree. Uncommitted or unpushed work prevents it. This agent stays as it is${running ? " and goes on running: stop it if both should not work on this" : ""}.`}
      </Text>
      {!handoff && !trouble ? <Text style={muted}>Reading the conversation...</Text> : null}
      {handoff ? (
        <>
          <Text style={muted}>{`Its task, for ${handoff.provider}. Edit it first:`}</Text>
          <TextInput
            accessibilityLabel="Task for the new agent"
            defaultValue={handoff.prompt}
            multiline
            maxLength={20_000}
            onChangeText={setPrompt}
            style={{ ...box, ...text, minHeight: 140 }}
            testID="hb-move-prompt"
          />
          {hosts === null && !trouble ? <Text style={muted}>Asking the hosts...</Text> : null}
          {hosts?.length === 0 ? <Text style={text}>No other host has this repository in the project map.</Text> : null}
          {(hosts ?? []).map((row) => (
            <View key={row.serverId} style={{ gap: 4 }}>
              {row.usable ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={sending || prompt.trim() === ""}
                  onPress={() => void press(row.serverId)}
                  style={{ ...box, alignSelf: "flex-start", opacity: sending || prompt.trim() === "" ? 0.5 : 1 }}
                  testID={`hb-move-to-${row.serverId}`}
                >
                  <Text style={text}>{`Start on ${row.name}`}</Text>
                </Pressable>
              ) : (
                <Text style={text}>{row.name}</Text>
              )}
              <Text style={muted}>{row.detail}</Text>
            </View>
          ))}
        </>
      ) : null}
      {trouble ? <Text style={{ ...text, color: colors.statusDanger }}>{trouble}</Text> : null}
    </View>
  );
}
