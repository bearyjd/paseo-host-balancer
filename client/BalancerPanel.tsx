// The workspace panel: the load of every host, and the "start on best host" button. Only a press
// of that button starts an agent; opening and refreshing the panel only read.
import { useHosts, useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { errorText } from "../shared/redact.ts";
import {
  overviewRpc,
  startRpc,
  startsRpc,
  startStatusRpc,
  type HostRow,
  type Overview,
  type StartResult,
} from "../shared/rpc.ts";
import {
  finishedOverview,
  hostTitle,
  isProviderModel,
  loadLines,
  newRequestId,
  unknownStart,
  unsettledSend,
} from "./format.ts";

const POLL_MS = 1000;

/**
 * Starts not seen to finish, by workspace, so that a panel opened again asks for its own. Kept on
 * globalThis: a plugin reload evaluates this bundle again, and a module's own variables are new then.
 */
const RUNNING = Symbol.for("paseo-host-balancer.running-starts");
const realm = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
const running = (realm[RUNNING] ??= new Map<string, string>());
/** Why a start's request failed, by request id, while it is not known whether it arrived. */
const FAILED = Symbol.for("paseo-host-balancer.failed-sends");
const failed = (realm[FAILED] ??= new Map<string, string>());
/** The last provider and mode used, for the next time the panel opens. */
const lastUsed = { provider: "", modeId: "" };

export function BalancerPanel({ workspaceId, theme, navigation }: PluginWorkspacePanelProps) {
  const readOverview = useRpc(overviewRpc);
  const start = useRpc(startRpc);
  const startStatus = useRpc(startStatusRpc);
  const readStarts = useRpc(startsRpc);
  const hosts = useHosts();

  const [overview, setOverview] = useState<Overview | null>(null);
  const [reading, setReading] = useState(false);
  const [readAt, setReadAt] = useState("");
  const [prompt, setPrompt] = useState("");
  const [provider, setProvider] = useState(lastUsed.provider);
  const [modeId, setModeId] = useState(lastUsed.modeId);
  /** The press being handled, and whether the plugin has had the request. */
  const [job, setJob] = useState<{ requestId: string; sent: boolean; sendError?: string | undefined } | null>(() => {
    const requestId = running.get(workspaceId);
    return requestId ? { requestId, sent: true, sendError: failed.get(requestId) } : null;
  });
  const [result, setResult] = useState<StartResult | null>(null);
  const [trouble, setTrouble] = useState("");
  // The fields are uncontrolled, so that typing is never overtaken. A new key empties the prompt.
  const [promptKey, setPromptKey] = useState(0);
  const latest = useRef(0);

  async function refresh() {
    const mine = ++latest.current;
    setReading(true);
    let next: Overview;
    try {
      const requestId = newRequestId();
      next = await finishedOverview(
        () => readOverview({ workspaceId, requestId }),
        () => mine === latest.current,
      );
    } catch (error) {
      next = { ok: false, error: errorText(error) };
    }
    if (mine !== latest.current) return;
    setOverview(next);
    setReadAt(new Date().toLocaleTimeString());
    setReading(false);
  }

  useEffect(() => {
    void refresh();
    return () => void latest.current++;
  }, [workspaceId]);

  // After the app itself was reloaded only the plugin still knows of a start.
  useEffect(() => {
    if (running.has(workspaceId)) return;
    let open = true;
    void (async () => {
      try {
        const { starts } = await readStarts({});
        const mine = starts.find((one) => one.workspaceId === workspaceId && one.result === null);
        // A press made meanwhile comes first.
        if (!open || !mine || running.has(workspaceId)) return;
        running.set(workspaceId, mine.requestId);
        setJob({ requestId: mine.requestId, sent: true });
      } catch {
        // The panel works without it.
      }
    })();
    return () => void (open = false);
  }, [workspaceId]);

  useEffect(() => {
    if (!job?.sent) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const status = await startStatus({ requestId: job.requestId });
        if (!alive) return;
        // Running or done, so the request arrived.
        if (status.state !== "unknown") failed.delete(job.requestId);
        if (status.state === "running") {
          // It arrived after all: a new job without the error takes the warning away.
          if (job.sendError !== undefined) return setJob({ requestId: job.requestId, sent: true });
          timer = setTimeout(poll, POLL_MS);
          return;
        }
        // An unknown start stays until the next press: a panel about to be replaced by a reload can
        // be the one that hears of it.
        if (status.state === "done") running.delete(workspaceId);
        setJob(null);
        setTrouble("");
        if (status.state === "unknown") {
          setResult({ ok: false, state: "unknown", message: unknownStart(job.sendError), agent: null });
          return;
        }
        setResult(status.result);
        if (status.result.ok) {
          setPrompt("");
          setPromptKey((key) => key + 1);
        }
        void refresh();
      } catch (error) {
        if (!alive) return;
        setTrouble(`Cannot ask how the start went: ${errorText(error)}`);
        // A panel opened again while the request was in flight learns here that it failed.
        const sendError = failed.get(job.requestId);
        if (job.sendError === undefined && sendError !== undefined) return setJob({ ...job, sendError });
        timer = setTimeout(poll, POLL_MS * 3);
      }
    };
    void poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [job]);

  const ready = !job && prompt.trim() !== "" && isProviderModel(provider);

  async function press() {
    if (!ready) return;
    const requestId = newRequestId();
    running.set(workspaceId, requestId);
    lastUsed.provider = provider;
    lastUsed.modeId = modeId;
    setJob({ requestId, sent: false });
    setResult(null);
    setTrouble("");
    let sendError: string | undefined;
    try {
      const mode = modeId.trim();
      await start({ requestId, workspaceId, prompt, provider: provider.trim(), ...(mode ? { modeId: mode } : {}) });
    } catch (error) {
      // It may have arrived all the same; asking for its status tells.
      sendError = errorText(error);
      failed.set(requestId, sendError);
    }
    setJob({ requestId, sent: true, ...(sendError === undefined ? {} : { sendError }) });
  }

  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const heading = { ...text, fontWeight: "600" as const };
  const card = {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    padding: 12,
    gap: 4,
    backgroundColor: colors.surface1,
  };
  const field = { ...card, ...text, backgroundColor: colors.surface0 };
  const button = (enabled: boolean) => ({
    alignSelf: "flex-start" as const,
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
    backgroundColor: enabled ? colors.accent : colors.surface2,
  });
  const buttonText = (enabled: boolean) => ({
    ...text,
    color: enabled ? colors.accentForeground : colors.foregroundMuted,
  });

  const hostCard = (row: HostRow) => (
    <View key={row.serverId ?? row.name} style={card} testID={row.isLocal ? "hb-host-local" : "hb-host-remote"}>
      <Text style={heading}>{hostTitle(row)}</Text>
      {loadLines(row).map((line) => (
        <Text key={line} style={text}>
          {line}
        </Text>
      ))}
      {row.reason ? <Text style={{ ...text, color: colors.statusWarning }}>Not used: {row.reason}</Text> : null}
    </View>
  );

  const agent = result?.agent;
  // The app can only open an agent on a host it is itself connected to.
  const canOpen = agent && navigation && (agent.isLocal || hosts.some((host) => host.serverId === agent.serverId));

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
      <Text style={heading}>Hosts</Text>
      {overview === null ? <Text style={muted}>Reading the hosts...</Text> : null}
      {overview?.ok === false ? (
        <Text style={{ ...text, color: colors.statusDanger }} testID="hb-error">
          {overview.error}
        </Text>
      ) : null}
      {overview?.ok ? (
        <>
          {overview.hosts.map(hostCard)}
          <Text style={text} testID="hb-pick">
            {overview.picked ? `A start now would use ${overview.picked}. ` : ""}
            {overview.reason}
          </Text>
        </>
      ) : null}
      <Pressable
        accessibilityRole="button"
        disabled={reading}
        onPress={() => void refresh()}
        style={button(!reading)}
        testID="hb-refresh"
      >
        <Text style={buttonText(!reading)}>{reading ? "Reading..." : "Refresh"}</Text>
      </Pressable>
      {readAt ? <Text style={muted}>Read at {readAt}</Text> : null}

      <Text style={heading}>New agent</Text>
      <TextInput
        key={promptKey}
        accessibilityLabel="Task for the new agent"
        multiline
        onChangeText={setPrompt}
        placeholder="The whole task. The agent sees only this."
        placeholderTextColor={colors.foregroundMuted}
        style={{ ...field, minHeight: 80 }}
        testID="hb-prompt"
      />
      <TextInput
        accessibilityLabel="Provider and model"
        autoCapitalize="none"
        autoCorrect={false}
        defaultValue={lastUsed.provider}
        onChangeText={setProvider}
        placeholder="provider/model"
        placeholderTextColor={colors.foregroundMuted}
        style={field}
        testID="hb-provider"
      />
      <TextInput
        accessibilityLabel="Mode"
        autoCapitalize="none"
        autoCorrect={false}
        defaultValue={lastUsed.modeId}
        onChangeText={setModeId}
        placeholder="Mode (optional)"
        placeholderTextColor={colors.foregroundMuted}
        style={field}
        testID="hb-mode"
      />
      <Text style={muted}>
        Without a mode the provider's default applies, which may ask for approval. An approval on another host waits
        there.
      </Text>
      <Pressable
        accessibilityRole="button"
        disabled={!ready}
        onPress={() => void press()}
        style={button(ready)}
        testID="hb-start"
      >
        <Text style={buttonText(ready)}>{job ? "Starting..." : "Start on best host"}</Text>
      </Pressable>
      {job?.sendError !== undefined ? (
        <Text style={{ ...text, color: colors.statusWarning }} testID="hb-send-failed">
          {unsettledSend(job.sendError)}
        </Text>
      ) : null}
      {trouble ? <Text style={{ ...text, color: colors.statusWarning }}>{trouble}</Text> : null}
      {result ? (
        <View style={card} testID="hb-result">
          <Text style={{ ...text, color: result.ok ? colors.statusSuccess : colors.statusDanger }}>
            {result.message}
          </Text>
          {agent ? (
            <Text selectable style={muted}>
              Agent {agent.agentId} in workspace {agent.workspaceId}
            </Text>
          ) : null}
          {canOpen ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => navigation.openAgent({ agentId: agent.agentId, serverId: agent.serverId })}
              style={button(true)}
              testID="hb-open-agent"
            >
              <Text style={buttonText(true)}>Open agent</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}
