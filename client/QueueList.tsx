// The tasks that wait for a host with room. The plugin starts them; this shows and orders them.
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useRef, useState, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { queueEditRpc, queueRpc, type Queue, type QueueEdit } from "../shared/rpc.ts";
import { ago } from "./format.ts";
import { usePolling } from "./poll.ts";

export const QUEUE_POLL_MS = 3000;

const STATES = { waiting: "Waiting", starting: "Starting", failed: "Not started", unknown: "Not known" } as const;

interface Props extends Pick<PluginScreenProps, "theme"> {
  root: RefObject<View | null>;
}

export function QueueList({ root, theme }: Props) {
  const readQueue = useRpc(queueRpc);
  const editQueue = useRpc(queueEditRpc);
  const [queue, setQueue] = useState<Extract<Queue, { ok: true }> | null>(null);
  const [trouble, setTrouble] = useState("");
  /** What the last press could not do. Stays until the next press. */
  const [refused, setRefused] = useState("");
  /** Counts the presses, so that a list asked for before one does not undo what it showed. */
  const presses = useRef(0);

  usePolling(root, async (open) => {
    const before = presses.current;
    try {
      const answer = await readQueue({});
      if (!open() || presses.current !== before) return QUEUE_POLL_MS;
      if (answer.ok) setQueue(answer);
      setTrouble(answer.ok ? "" : `Cannot read the queue: ${answer.error}`);
    } catch (error) {
      if (open()) setTrouble(`Cannot ask for the queue: ${errorText(error)}`);
    }
    return QUEUE_POLL_MS;
  });

  async function edit(change: QueueEdit) {
    const mine = ++presses.current;
    setRefused("");
    try {
      const answer = await editQueue(change);
      if (presses.current !== mine) return;
      // Counted again: a list asked for while this was on its way is older than the answer.
      presses.current += 1;
      if (answer.ok) setQueue(answer);
      else setRefused(answer.error);
    } catch (error) {
      setRefused(`The request failed: ${errorText(error)}`);
    }
  }

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const link = (label: string, testID: string, change: QueueEdit, color = colors.accent) => (
    <Pressable key={testID} accessibilityRole="button" onPress={() => void edit(change)} testID={testID}>
      <Text style={{ ...text, color }}>{label}</Text>
    </Pressable>
  );
  const items = queue?.items ?? [];
  if (items.length === 0 && !queue?.paused && !trouble && !refused) return null;
  return (
    <View style={{ gap: 8 }} testID="hb-queue">
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
        <Text style={{ ...text, fontWeight: "600" }}>{`Queue (${items.length})${queue?.paused ? ", paused" : ""}`}</Text>
        {queue ? link(queue.paused ? "Go on" : "Pause all", "hb-queue-pause", { kind: "pause", on: !queue.paused }) : null}
      </View>
      {trouble || refused ? <Text style={{ ...text, color: colors.statusWarning }}>{refused || trouble}</Text> : null}
      {items.map(({ id, title, label, model, size, ageMs, state, note }, index) => {
        const tone = state === "failed" ? colors.statusDanger : state === "unknown" ? colors.statusWarning : colors.foregroundMuted;
        return (
          <View
            key={id}
            style={{ padding: 12, gap: 4, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 }}
            testID={`hb-queued-${id}`}
          >
            <View style={{ flexDirection: "row", gap: 12 }}>
              <Text style={{ ...text, flex: 1, fontWeight: "600" }} numberOfLines={1}>
                {title}
              </Text>
              <Text style={{ ...text, color: tone }}>{STATES[state]}</Text>
            </View>
            <Text style={muted}>{[label, model, size === "normal" ? "" : size, `added ${ago(ageMs)}`].filter(Boolean).join(" \u00b7 ")}</Text>
            {state === "unknown" ? (
              <Text style={text}>
                The start was cut off, so an agent may be at work on this. Look at the agents of every host before you start it again.
              </Text>
            ) : null}
            {note ? <Text style={muted}>{note}</Text> : null}
            {state === "starting" ? null : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
                {index > 0 ? link("Up", `hb-queue-up-${id}`, { kind: "move", id, up: true }) : null}
                {index < items.length - 1 ? link("Down", `hb-queue-down-${id}`, { kind: "move", id, up: false }) : null}
                {state === "waiting" ? null : link("Queue again", `hb-queue-retry-${id}`, { kind: "retry", id })}
                {link("Remove", `hb-queue-remove-${id}`, { kind: "remove", id }, colors.statusDanger)}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}
