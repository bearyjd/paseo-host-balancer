// The settings screen: automatic balancing, and the repositories in the project map. Only a press
// writes anything.
import { settingsRpc } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { addAll, addEntry, clearSuggestions, mappedPaths, mapEntries, removeEntry, setAutomatic, type Edit } from "../shared/map-edit.ts";
import { errorText, redact } from "../shared/redact.ts";
import { findReposRpc, type FoundRepos } from "../shared/rpc.ts";
import { SETTINGS_ID } from "../shared/settings.ts";
import type { BalancerSettings } from "../shared/types.ts";
import { readShown, saveEdit, type Shown } from "./save.ts";

const contracts = settingsRpc(SETTINGS_ID);

export function SetupScreen({ theme }: PluginSurfaceProps) {
  const read = useRpc(contracts.read);
  const write = useRpc(contracts.write);
  const findRepos = useRpc(findReposRpc);
  const api = { read: () => read({}), write };

  const [shown, setShown] = useState<Shown | null>(null);
  /** Null while searching. */
  const [found, setFound] = useState<FoundRepos | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  /** The one entry whose removal is waiting for a second press. */
  const [confirming, setConfirming] = useState("");
  /** The host whose missing repositories are listed. */
  const [listing, setListing] = useState("");
  // State is too late to stop a second press in the same frame.
  const working = useRef(false);

  async function alone(work: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setConfirming("");
    setMessage("");
    try {
      await work();
    } finally {
      working.current = false;
      setBusy(false);
    }
  }

  const load = () =>
    alone(async () => {
      try {
        setShown(await readShown(api));
      } catch (error) {
        setShown(null);
        setMessage(`The settings could not be read: ${errorText(error)}`);
      }
    });

  const change = (edit: (values: BalancerSettings) => Edit) =>
    alone(async () => {
      if (!shown) return;
      const saved = await saveEdit(api, shown, edit);
      setShown(saved.shown);
      setMessage(saved.message);
    });

  async function search() {
    setFound(null);
    try {
      setFound(await findRepos({}));
    } catch (error) {
      setFound({ ok: false, error: errorText(error) });
    }
  }

  const refresh = () => {
    void load();
    void search();
  };
  useEffect(refresh, []);

  const text = { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: theme.colors.foregroundMuted };
  const warning = { ...text, color: theme.colors.statusWarning };
  const values = shown?.status === "ready" ? shown.values : null;
  const entries = values ? mapEntries(values.projects) : [];
  const suggestions = found?.ok ? found.suggestions : [];
  const clear = values ? clearSuggestions(values.projects, suggestions) : [];

  return (
    // Paseo scrolls and pads the page this is on.
    <View style={{ gap: 16 }}>
      {message ? (
        <Text style={warning} testID="hb-setup-message">
          {message}
        </Text>
      ) : null}
      {shown?.status === "invalid" ? (
        <Text style={warning} testID="hb-setup-invalid">
          The settings are invalid, so this screen changes nothing. Correct the settings file: {errorText(shown.error)}
        </Text>
      ) : null}

      {values ? (
        <>
          <SettingsSection title="Automatic balancing">
            <SettingsCard>
              <SettingsSwitch
                label="Balance automatically"
                hint="Agents in the repositories below choose a host by themselves before they start another agent."
                value={values.automatic}
                disabled={busy}
                onValueChange={(on) => void change((current) => setAutomatic(current, on))}
                testID="hb-setup-automatic"
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="Repositories">
            <SettingsCard>
              {entries.length === 0 ? <SettingsRow label="None yet" /> : null}
              {entries.map(({ url, label, path, tools, allowScripts }) => {
                const id = JSON.stringify([url, label]);
                const sure = confirming === id;
                const scripts = allowScripts ? "allowed" : "not allowed";
                const has = tools.length > 0 ? ` Tools: ${tools.join(", ")}.` : "";
                return (
                  <SettingsAction
                    key={id}
                    // A key written by hand may hold a password.
                    label={`${redact(url)} on ${label}`}
                    hint={`${path}. paseo.json commands: ${scripts}.${has}`}
                    actionLabel={sure ? "Confirm remove" : "Remove"}
                    disabled={busy}
                    onPress={() =>
                      sure ? void change((current) => removeEntry(current, url, label)) : setConfirming(id)
                    }
                  />
                );
              })}
              {confirming ? (
                <SettingsAction label="Keep the entry" actionLabel="Cancel" onPress={() => setConfirming("")} />
              ) : null}
            </SettingsCard>
            <Text style={muted}>Removing one only takes it off this list. Nothing on a host is deleted.</Text>
          </SettingsSection>
        </>
      ) : null}

      <SettingsSection title="Found on a connected host">
        <SettingsCard>
          {found === null ? <SettingsRow label="Searching..." /> : null}
          {found?.ok === false ? <SettingsRow label="The search failed" error={found.error} /> : null}
          {found?.ok && found.suggestions.length === 0 ? (
            <SettingsRow label="No repository with a usable origin is on both this host and a connected one" />
          ) : null}
          {clear.length > 1 ? (
            <SettingsAction
              label={`Add all ${clear.length}`}
              hint="Each repository below that has no entry yet and one checkout on that host. paseo.json commands stay not allowed."
              actionLabel="Add all"
              disabled={busy}
              onPress={() => void change((current) => addAll(current, suggestions))}
              testID="hb-setup-add-all"
            />
          ) : null}
          {found?.ok
            ? found.suggestions.map((suggestion) => {
                const { url, path, serverId, labels } = suggestion;
                const key = JSON.stringify([url, serverId, path]);
                const label = `${url} on ${labels[0]}`;
                const mapped = values ? mappedPaths(values.projects, url, labels) : [];
                const taken = mapped.includes(path) ? "Already added." : `Not added: this host has ${mapped[0]} for it.`;
                return values && mapped.length === 0 ? (
                  <SettingsAction
                    key={key}
                    label={label}
                    hint={path}
                    actionLabel="Add"
                    disabled={busy}
                    onPress={() => void change((current) => addEntry(current, suggestion))}
                  />
                ) : (
                  <SettingsRow key={key} label={label} hint={values ? `${path}. ${taken}` : path} />
                );
              })
            : null}
          {found?.ok
            ? found.skipped.map(({ host, reason }, index) => (
                // Two hosts can share a name and a reason.
                <SettingsRow key={index} label={`Left out: ${host}`} hint={reason} />
              ))
            : null}
          <SettingsAction
            label="Look again"
            actionLabel="Refresh"
            disabled={busy || found === null}
            onPress={refresh}
          />
        </SettingsCard>
        <Text style={muted}>
          Adding is not a test. The checkout is checked before each start there, and a wrong entry is refused then.
        </Text>
      </SettingsSection>

      {found?.ok && found.missing.length > 0 ? (
        <SettingsSection title="Missing on a connected host">
          <SettingsCard>
            {found.missing.map(({ host, serverId, repos, more }) => {
              const open = listing === serverId;
              const rest = more > 0 ? `\nand ${more} more` : "";
              return (
                <SettingsAction
                  key={serverId}
                  label={`${repos.length + more} on this host, not on ${host}`}
                  {...(open ? { hint: `${repos.join("\n")}${rest}` } : {})}
                  actionLabel={open ? "Hide" : "Show"}
                  onPress={() => setListing(open ? "" : serverId)}
                />
              );
            })}
          </SettingsCard>
          <Text style={muted}>To use one there, clone it on that host and add it to Paseo as a project. Then look again.</Text>
        </SettingsSection>
      ) : null}
    </View>
  );
}
