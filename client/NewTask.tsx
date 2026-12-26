// The New task form on the Hosts screen: a project, a task and a model, then the hosts in the order a
// start would take them. Only a press of Start creates anything.
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import { overviewRpc, queueAddRpc, startRpc, taskOptionsRpc, type Overview, type TaskOptions } from "../shared/rpc.ts";
import { finishedOverview, hostOrder, newRequestId } from "./format.ts";
import { Picker } from "./Picker.tsx";

/** So that a few quick choices ask the hosts once. */
export const SETTLE_MS = 400;

const SIZES = [
  { id: "small", label: "Small" },
  { id: "normal", label: "Normal" },
  { id: "large", label: "Large" },
] as const;
type Size = (typeof SIZES)[number]["id"];

/** What was last used, for the next time the form opens. */
const last = { projectId: "", provider: "", model: "", modeId: "" };

interface Props {
  theme: PluginScreenProps["theme"];
  /** The plugin has the start. */
  onStarted(): void;
}

export function NewTask({ theme, onStarted }: Props) {
  const readOptions = useRpc(taskOptionsRpc);
  const readOverview = useRpc(overviewRpc);
  const start = useRpc(startRpc);
  const enqueue = useRpc(queueAddRpc);

  const [options, setOptions] = useState<TaskOptions | null>(null);
  const [trouble, setTrouble] = useState("");
  const [projectId, setProjectId] = useState(last.projectId);
  const [provider, setProvider] = useState(last.provider);
  const [model, setModel] = useState(last.model);
  const [modeId, setModeId] = useState(last.modeId);
  const [size, setSize] = useState<Size>("normal");
  const [pin, setPin] = useState("");
  const [prompt, setPrompt] = useState("");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [ranking, setRanking] = useState(false);
  const [round, setRound] = useState(0);
  const [sending, setSending] = useState(false);
  // State is too late to stop a second press in the same frame.
  const pressed = useRef(false);
  /** A request that failed may have arrived. Pressing again with the same task repeats its id, which starts nothing twice. */
  const unsettled = useRef({ task: "", requestId: "" });

  useEffect(() => {
    let open = true;
    void (async () => {
      try {
        const answer = await readOptions({});
        if (!open) return;
        if (!answer.ok) return setTrouble(answer.error);
        setOptions(answer);
        // What was used last may be gone.
        if (!answer.projects.some((one) => one.id === last.projectId)) setProjectId("");
        const known = answer.providers.find((one) => one.id === last.provider) ?? answer.providers[0];
        if (known) choose(known, last.model, last.modeId);
      } catch (error) {
        if (open) setTrouble(`Cannot ask the plugin: ${errorText(error)}`);
      }
    })();
    return () => void (open = false);
  }, []);

  function choose(next: TaskOptions["providers"][number], wantedModel = "", wantedMode = "") {
    setProvider(next.id);
    setModel((next.models.find((one) => one.id === wantedModel) ?? next.models[0])?.id ?? "");
    setModeId(next.modes.some((one) => one.id === wantedMode) ? wantedMode : (next.defaultModeId ?? ""));
  }

  // The hosts are asked again when a choice that changes their order changes.
  useEffect(() => {
    setOverview(null);
    if (!projectId || !provider || !model) return;
    let open = true;
    setRanking(true);
    const timer = setTimeout(async () => {
      let next: Overview;
      try {
        const input = { requestId: newRequestId(), projectId, provider: `${provider}/${model}`, size, ...(pin ? { pin } : {}) };
        next = await finishedOverview(() => readOverview(input), () => open);
      } catch (error) {
        next = { ok: false, error: errorText(error) };
      }
      if (!open) return;
      setOverview(next);
      setRanking(false);
    }, SETTLE_MS);
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [projectId, provider, model, size, pin, round]);

  const ready = !sending && !!projectId && !!provider && !!model && prompt.trim() !== "";

  async function press(later: boolean) {
    if (!ready || pressed.current) return;
    pressed.current = true;
    setSending(true);
    setTrouble("");
    Object.assign(last, { projectId, provider, model, modeId });
    const task = {
      projectId,
      prompt,
      provider: `${provider}/${model}`,
      size,
      ...(modeId ? { modeId } : {}),
      ...(pin ? { pin } : {}),
    };
    const asked = JSON.stringify([later, task]);
    if (unsettled.current.task !== asked) unsettled.current = { task: asked, requestId: newRequestId() };
    try {
      const { requestId } = unsettled.current;
      if (later) {
        const label = options?.projects.find((one) => one.id === projectId)?.label ?? "";
        const answer = await enqueue({ requestId, task: { ...task, label } });
        if (answer.ok) onStarted();
        else setTrouble(`Not added to the queue: ${answer.error}`);
      } else {
        await start({ requestId, ...task });
        onStarted();
      }
    } catch (error) {
      setTrouble(
        `The request failed: ${errorText(error)}\nIt may still have arrived: look for it under Queue, under Starts and in the list of agents before pressing again. A second press of the same button does not start the same task twice. After a restart of the plugin that holds for the queue only.`,
      );
    }
    pressed.current = false;
    setSending(false);
  }

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const chip = (on: boolean) => ({
    borderWidth: 1,
    borderColor: on ? colors.accent : colors.border,
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 12,
    backgroundColor: on ? colors.surface2 : colors.surface0,
  });
  const chips = <Id extends string>(items: readonly { id: Id; label: string }[], value: string, set: (id: Id) => void, id: string) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {items.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          accessibilityState={{ selected: item.id === value }}
          onPress={() => set(item.id)}
          style={chip(item.id === value)}
          testID={`${id}-${item.id || "best"}`}
        >
          <Text style={text}>{item.label}</Text>
        </Pressable>
      ))}
    </View>
  );

  const chosenProvider = options?.providers.find((one) => one.id === provider);
  const rows = overview?.ok ? hostOrder(overview) : [];
  const hosts = [{ id: "", label: "Best host" }, ...rows.map((row) => ({ id: row.serverId, label: row.name }))];
  // A host that was pinned stays on offer while the hosts are asked again.
  if (pin && !hosts.some((host) => host.id === pin)) hosts.push({ id: pin, label: "The chosen host" });

  return (
    <View
      style={{ gap: 12, padding: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 }}
      testID="hb-new-task"
    >
      {!options && !trouble ? <Text style={muted}>Reading your projects and providers...</Text> : null}
      {options ? (
        <>
          <Picker
            theme={theme}
            label="Project"
            value={projectId}
            options={options.projects}
            placeholder="Choose a project"
            onChange={(id) => {
              setProjectId(id);
              setPin("");
            }}
            testID="hb-task-project"
          />
          <View style={{ gap: 4 }}>
            <Text style={muted}>Task</Text>
            <TextInput
              accessibilityLabel="Task for the new agent"
              multiline
              maxLength={20_000}
              onChangeText={setPrompt}
              placeholder="The whole task. The agent sees only this."
              placeholderTextColor={colors.foregroundMuted}
              style={{ ...chip(false), ...text, minHeight: 80 }}
              testID="hb-task-prompt"
            />
          </View>
          <Picker
            theme={theme}
            label="Provider"
            value={provider}
            options={options.providers}
            placeholder="Choose a provider"
            onChange={(id) => choose(options.providers.find((one) => one.id === id)!)}
            testID="hb-task-provider"
          />
          <Picker
            theme={theme}
            label="Model"
            value={model}
            options={chosenProvider?.models ?? []}
            placeholder="Choose a model"
            onChange={setModel}
            testID="hb-task-model"
          />
          {chosenProvider && chosenProvider.modes.length > 0 ? (
            <Picker
              theme={theme}
              label="Mode"
              value={modeId}
              options={chosenProvider.modes}
              placeholder="The provider's default"
              onChange={setModeId}
              testID="hb-task-mode"
            />
          ) : null}
          <Text style={muted}>Size. Large is for long builds or test suites.</Text>
          {chips(SIZES, size, setSize, "hb-task-size")}
          {projectId ? (
            <>
              <Text style={muted}>Host</Text>
              {chips(hosts, pin, setPin, "hb-task-host")}
            </>
          ) : null}
          {ranking ? <Text style={muted}>Asking the hosts...</Text> : null}
          {overview?.ok === false ? <Text style={{ ...text, color: colors.statusDanger }}>{overview.error}</Text> : null}
          {rows.map((row) => (
            <View key={row.serverId} testID={`hb-task-rank-${row.serverId}`}>
              <Text style={{ ...text, fontWeight: row.picked ? "600" : "400" }}>
                {row.picked ? `${row.name}: a start now would go here` : row.name}
              </Text>
              <Text style={row.usable ? muted : { ...text, color: colors.statusWarning }}>{row.detail}</Text>
            </View>
          ))}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              disabled={!ready}
              onPress={() => void press(false)}
              style={{ ...chip(false), backgroundColor: ready ? colors.accent : colors.surface2 }}
              testID="hb-task-start"
            >
              <Text style={{ ...text, color: ready ? colors.accentForeground : colors.foregroundMuted }}>
                {sending ? "Sending..." : "Start"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!ready}
              onPress={() => void press(true)}
              style={{ ...chip(false), opacity: ready ? 1 : 0.5 }}
              testID="hb-task-queue"
            >
              <Text style={text}>Add to queue</Text>
            </Pressable>
            {overview ? (
              <Pressable accessibilityRole="button" onPress={() => setRound(round + 1)} style={chip(false)} testID="hb-task-again">
                <Text style={text}>Ask the hosts again</Text>
              </Pressable>
            ) : null}
          </View>
          <Text style={muted}>
            The agent works in a new git worktree at the project's last commit, also on this host. Uncommitted changes are
            not in it, and they keep the task off other hosts. The host is chosen again when you press Start. A queued
            task starts by itself once a host has room, at the commit the project is at then.
          </Text>
        </>
      ) : null}
      {trouble ? (
        <Text style={{ ...text, color: colors.statusDanger }} testID="hb-task-error">
          {trouble}
        </Text>
      ) : null}
    </View>
  );
}
