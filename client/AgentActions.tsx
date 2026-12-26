// What can be done to one agent of the list: answer its approvals, send it a message, stop it, archive
// it, or start a new agent on another host that goes on with its work. Each needs a press.
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { directRpc, type AgentRequest, type DirectAction } from "../shared/rpc.ts";
import type { ListedAgent } from "./format.ts";
import { MoveAgent } from "./MoveAgent.tsx";

interface Props {
  theme: PluginScreenProps["theme"];
  agent: ListedAgent;
  /** Something was typed or pressed, so the actions must not close by themselves. */
  onUsed(): void;
  /** When the rows last changed places. */
  moved: RefObject<number>;
}

/** An answer pressed this soon after what is under the pointer changed was meant for something else. */
export const SETTLED_MS = 800;
/** As the plugin takes it. */
const MAX_TEXT = 20_000;

export function AgentActions({ theme, agent, onUsed, moved }: Props) {
  const direct = useRpc(directRpc);
  const [message, setMessage] = useState("");
  // The field is uncontrolled. A new key empties it.
  const [messageKey, setMessageKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);
  /** The agent's state when archiving was first pressed. */
  const [archiving, setArchiving] = useState<{ running: boolean } | null>(null);
  const [moving, setMoving] = useState(false);
  /** Requests already answered here, until the list no longer has them. */
  const [answered, setAnswered] = useState<string[]>([]);
  // State is too late to stop a second press in the same frame.
  const pressed = useRef(false);
  const latest = useRef("");
  const shown = useRef({ requests: "", at: 0 });

  const running = agent.status === "running" || agent.status === "starting";

  async function act(action: DirectAction): Promise<boolean> {
    if (pressed.current) return false;
    pressed.current = true;
    onUsed();
    setBusy(true);
    setOutcome(null);
    let ok = false;
    try {
      const result = await direct({ serverId: agent.serverId, agentId: agent.id, action });
      ok = result.ok;
      setOutcome({ ok, text: result.message });
    } catch (error) {
      setOutcome({ ok, text: `The request failed: ${errorText(error)}\nIt may still have arrived. Look at the agent before you try again.` });
    }
    pressed.current = false;
    setBusy(false);
    return ok;
  }

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const box = { borderWidth: 1, borderColor: colors.border, borderRadius: 8 };
  const button = (label: string, testID: string, onPress: () => void, tone: "plain" | "danger" = "plain", off = false) => (
    <Pressable
      key={testID}
      accessibilityRole="button"
      disabled={busy || off || lost}
      onPress={onPress}
      style={{ ...box, paddingVertical: 6, paddingHorizontal: 12, backgroundColor: colors.surface0, opacity: busy || off || lost ? 0.5 : 1 }}
      testID={testID}
    >
      <Text style={{ ...text, color: tone === "danger" ? colors.statusDanger : colors.foreground }}>{label}</Text>
    </Pressable>
  );

  const answer = async (request: AgentRequest, allow: boolean, actionId?: string) => {
    if (Date.now() - Math.max(shown.current.at, moved.current) < SETTLED_MS) {
      return setOutcome({ ok: false, text: "The list just changed. Look again, then press." });
    }
    const action = { kind: "answer" as const, requestId: request.id, digest: request.digest, allow };
    if (await act(actionId === undefined ? action : { ...action, actionId })) setAnswered([...answered, request.digest]);
  };
  const waiting = agent.requests.filter((request) => !answered.includes(request.digest));
  const now = waiting.map((request) => request.digest).join();
  if (shown.current.requests !== now) shown.current = { requests: now, at: Date.now() };
  const lost = agent.old;

  return (
    <View style={{ gap: 10 }} testID={`hb-actions-${agent.id}`}>
      {waiting.map((request) => (
        <View key={request.id} style={{ ...box, gap: 8, padding: 10, borderColor: colors.statusWarning }} testID={`hb-request-${request.id}`}>
          <Text style={{ ...text, fontWeight: "600" }}>{`Asks to use ${request.name}`}</Text>
          <Text selectable style={{ ...text, fontFamily: "monospace" }}>
            {request.text}
          </Text>
          {request.answerable ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(request.actions.length > 0
                ? request.actions
                : [
                    { id: undefined, label: "Allow", allow: true },
                    { id: undefined, label: "Deny", allow: false },
                  ]
              ).map(({ id, label, allow }) =>
                button(
                  label,
                  `hb-answer-${request.id}-${id ?? (allow ? "allow" : "deny")}`,
                  () => void answer(request, allow, id),
                  allow ? "plain" : "danger",
                ),
              )}
            </View>
          ) : (
            <Text style={muted}>
              {request.whole ? "Open the agent to answer this." : "Not all of this can be shown here. Open the agent to read it and answer."}
            </Text>
          )}
        </View>
      ))}
      {agent.moreRequests > 0 ? <Text style={muted}>{`${agent.moreRequests} more. Open the agent to see them.`}</Text> : null}
      {agent.requests.length > 0 ? <Text style={muted}>Answer first: a message would deny what it waits for.</Text> : null}
      {lost ? <Text style={{ ...text, color: colors.statusWarning }}>The host is not reached now.</Text> : null}
      <TextInput
        key={messageKey}
        accessibilityLabel={`Message to ${agent.title}`}
        multiline
        maxLength={MAX_TEXT}
        onChangeText={(next) => {
          latest.current = next;
          if (message === "") onUsed();
          setMessage(next);
        }}
        placeholder={running ? "Message for the running turn" : "Message"}
        placeholderTextColor={colors.foregroundMuted}
        style={{ ...box, ...text, padding: 8, backgroundColor: colors.surface0 }}
        testID="hb-message"
      />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {button(
          "Send",
          "hb-send",
          async () => {
            // What was typed meanwhile stays.
            if (!(await act({ kind: "send", text: message })) || latest.current !== message) return;
            latest.current = "";
            setMessage("");
            setMessageKey((key) => key + 1);
          },
          "plain",
          message.trim() === "" || agent.requests.length > 0,
        )}
        {running ? button("Stop", "hb-stop", () => void act({ kind: "stop" })) : null}
        {agent.isLocal && agent.workspaceId ? button(moving ? "Do not move" : "Move to another host", "hb-move", () => setMoving(!moving)) : null}
        {archiving ? null : button("Archive", "hb-archive", () => setArchiving({ running }), "danger")}
      </View>
      {archiving ? (
        <View style={{ gap: 8 }}>
          <Text style={text}>
            {`Archive this agent?${archiving.running ? " It is running, and archiving stops it." : ""} Its workspace stays.`}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {button(
              "Yes, archive it",
              "hb-archive-yes",
              () => {
                setArchiving(null);
                void act({ kind: "archive", running: archiving.running });
              },
              "danger",
            )}
            {button("Keep it", "hb-archive-no", () => setArchiving(null))}
          </View>
        </View>
      ) : null}
      {moving ? <MoveAgent theme={theme} agentId={agent.id} running={running} onStarted={() => setMoving(false)} /> : null}
      {busy ? <Text style={muted}>Asking the host...</Text> : null}
      {outcome ? (
        <Text style={{ ...text, color: outcome.ok ? colors.statusSuccess : colors.statusDanger }} testID="hb-outcome">
          {outcome.text}
        </Text>
      ) : null}
    </View>
  );
}
