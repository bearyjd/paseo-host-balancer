// What the dashboard does to one agent on any connected host: a message, a stop, an answer to an
// approval, an archive. Each is one press by the user, sent once and never repeated.
// Tests: tests/direct.test.ts
import { createHash } from "node:crypto";
import { errorText } from "../shared/redact.ts";
import type { AgentRequest, DirectAction, DirectResult, Handoff } from "../shared/rpc.ts";
import type { Deps, PaseoApi } from "../shared/types.ts";
import { shown } from "./fleet.ts";
import { bounded } from "./place.ts";

type DirectDeps = Pick<Deps, "clock" | "paseo"> & { log?: (line: string) => void };

const CONNECT_MS = 8000;
const READ_MS = 5000;
/** The three together stay under the 30 s the daemon gives a plugin request. */
const ACT_MS = 12_000;
/** A request longer than this is not shown whole, so it can only be answered on its own host. */
export const MAX_REQUEST = 20_000;
export const MAX_REQUESTS = 10;
const CONFIRM_MS = 300;
/** Kinds that a plain yes or no answers. A question needs its answers. */
const ANSWERABLE = ["tool", "plan"];

const string = (value: unknown) => (typeof value === "string" ? value : "");
const filled = (value: unknown): value is object =>
  typeof value === "object" && value !== null && Object.values(value).some((one) => one !== null && one !== undefined && one !== "");
/** How a daemon marks what it left out of a long request. */
const CUT = /\.\.\.\s*\[(?:truncated|\d+ more)/i;

/** Characters that show as nothing, as a blank or in another order, written out. */
export const visible = (text: string) =>
  text.replace(
    /(?![\t\n ])[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu,
    (one) => `\\u{${one.codePointAt(0)!.toString(16)}}`,
  );

const field = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
const fields = (value: object) =>
  Object.entries(value)
    .map(([key, one]) => {
      const text = field(one) ?? "";
      return text.includes("\n") ? `${key}:\n${text}` : `${key}: ${text}`;
    })
    .join("\n");

/** What Paseo says of a tool call besides the tool's own input. */
function detailOf(detail: unknown, input: unknown): object {
  if (!filled(detail)) return {};
  const said = filled(input) ? Object.values(input).map(field) : [];
  return Object.fromEntries(Object.entries(detail).filter(([key, value]) => key !== "type" && value != null && !said.includes(field(value))));
}

/**
 * The approvals an agent waits for, as another daemon describes them. The text is everything the
 * agent asks for, unredacted, because the user decides on it. The digest ties an answer to it.
 */
export function requestsOf(pending: unknown): AgentRequest[] {
  if (!Array.isArray(pending)) return [];
  return pending.slice(0, MAX_REQUESTS).flatMap((one): AgentRequest[] => {
    if (typeof one?.id !== "string" || one.id === "" || one.id.length > 500) return [];
    try {
      return [requestOf(one)];
    } catch {
      // Nested too deeply to be written out, for one.
      return [{ id: one.id, name: "A request", text: "", whole: false, answerable: false, actions: [], digest: "" }];
    }
  });
}

function requestOf(one: any): AgentRequest {
  const { input, detail, kind } = one;
  // The tool's own input is what runs. Some providers describe the change in the detail only.
  const asks = [filled(input) ? fields(input) : "", fields(detailOf(detail, input))].filter(Boolean);
  const parts = [string(one.title), string(one.description), ...asks, filled(one.mcp) ? `MCP ${fields(one.mcp)}` : ""];
  const text = visible(parts.filter(Boolean).join("\n"));
  const given = Array.isArray(one.actions) ? one.actions : [];
  const actions = given.flatMap((action: any) =>
    typeof action?.id === "string" && typeof action.label === "string" && (action.behavior === "allow" || action.behavior === "deny")
      ? [{ id: action.id as string, label: visible(action.label).slice(0, 80), allow: action.behavior === "allow" }]
      : [],
  );
  const whole = text.length <= MAX_REQUEST && !CUT.test(text);
  return {
    id: one.id,
    name: visible(string(one.name)).slice(0, 200) || "A request",
    text: text.slice(0, MAX_REQUEST),
    whole,
    answerable: whole && ANSWERABLE.includes(kind) && asks.length > 0,
    actions,
    digest: createHash("sha256").update(JSON.stringify([one.id, one.name, kind, text, actions])).digest("hex"),
  };
}

/** Runs `work` with the API of the host, and disposes what it opened. */
async function onHost<T>(deps: DirectDeps, serverId: string, signal: AbortSignal, work: (api: PaseoApi) => Promise<T>): Promise<T> {
  const { self } = await bounded(deps.clock, deps.paseo.hosts.list(), READ_MS / 2, signal);
  if (serverId === self.serverId) return work(deps.paseo);
  const opening = deps.paseo.hosts.client(serverId);
  const dispose = (client: PaseoApi) => void client.dispose().catch(() => {});
  let api: PaseoApi;
  try {
    api = await bounded(deps.clock, opening, CONNECT_MS, signal);
  } catch (error) {
    opening.then(dispose, () => {});
    throw error;
  }
  try {
    return await work(api);
  } finally {
    dispose(api);
  }
}

const RUNNING = ["running", "initializing"];

/** Never throws. Says when it is not known whether the action arrived. */
export async function direct(
  deps: DirectDeps,
  { serverId, agentId, action }: { serverId: string; agentId: string; action: DirectAction },
  signal: AbortSignal,
): Promise<DirectResult> {
  const refused = (message: string): DirectResult => ({ ok: false, message });
  let sent = false;
  try {
    return await onHost(deps, serverId, signal, async (api) => {
      const ref = api.agents.ref(agentId);
      const found = await bounded(deps.clock, ref.refresh(), READ_MS, signal);
      const agent = found?.agent;
      if (!agent || agent.archivedAt) return refused("That agent is no longer open. Nothing was done.");
      const act = async <T>(work: () => Promise<T>) => {
        signal.throwIfAborted();
        sent = true;
        deps.log?.(`direct ${action.kind} agent=${agentId} host=${serverId}`);
        return bounded(deps.clock, work(), ACT_MS, signal);
      };
      switch (action.kind) {
        case "send":
          // The daemon denies what is pending when a message comes, and says nothing of it.
          if (agent.pendingPermissions?.length) return refused("The agent waits for an approval, which a message would deny. Answer it first.");
          // A running turn takes the message in, if its provider can do that.
          await act(() => ref.send(action.text, { activeTurnBehavior: "steer" }));
          return { ok: true, message: "Sent." };
        case "stop": {
          if (!RUNNING.includes(agent.status)) return refused("The agent is not running, so there was nothing to stop.");
          // The SDK has no cancel. Reloading ends the turn and keeps the conversation.
          await act(() => ref.reload());
          return { ok: true, message: "Stopped. The conversation is kept: send a message to go on." };
        }
        case "answer": {
          // The daemon takes an answer to a settled request without a word, so look first.
          const request = requestsOf(agent.pendingPermissions).find((one) => one.id === action.requestId);
          if (!request) return refused("The agent no longer waits for this. Nothing was answered.");
          if (request.digest !== action.digest) return refused("The request has changed. Read it again: nothing was answered.");
          if (!request.answerable) return refused("This can only be answered in the agent itself.");
          const chosen = request.actions.find((one) => one.id === action.actionId);
          if (action.actionId !== undefined && chosen?.allow !== action.allow) return refused("The agent does not offer that answer.");
          const selected = action.actionId === undefined ? {} : { selectedActionId: action.actionId };
          await act(() =>
            ref.respondToPermission({
              requestId: request.id,
              response: action.allow ? { behavior: "allow", ...selected } : { behavior: "deny", ...selected },
            }),
          );
          // The SDK only sends the answer. It arrived once the agent no longer waits for it.
          const until = deps.clock.now() + ACT_MS - READ_MS;
          for (;;) {
            const now = (await bounded(deps.clock, ref.refresh(), READ_MS, signal))?.agent;
            if (!now?.pendingPermissions?.some((one) => one.id === request.id)) break;
            if (deps.clock.now() >= until) throw new Error("the agent still waits for this approval");
            await deps.clock.sleep(CONFIRM_MS, signal);
          }
          return { ok: true, message: action.allow ? "Allowed." : "Denied." };
        }
        case "archive": {
          if (RUNNING.includes(agent.status) && !action.running) {
            return refused("The agent has started to run again. It was not archived.");
          }
          const { archivedAt } = await act(() => ref.archive());
          return archivedAt ? { ok: true, message: "Archived." } : refused("The host did not say that it archived the agent.");
        }
      }
    });
  } catch (error) {
    const why = shown(errorText(error));
    if (!sent) return refused(`Nothing was done: ${why}`);
    return refused(`The host did not confirm it: ${why}\nIt may still have happened. Look at the agent before you try again.`);
  }
}

const MAX_PART = 6000;
const clip = (text: string) => (text.length > MAX_PART ? `${text.slice(0, MAX_PART)}\n[cut]` : text);

/**
 * What a new agent elsewhere needs to go on with the work of an agent of this host: a draft of its
 * task, for the user to edit, and the settings to start it with. Changes nothing.
 */
export async function draftHandoff(
  deps: DirectDeps,
  agentId: string,
  signal: AbortSignal,
): Promise<{ ok: true; handoff: Handoff } | { ok: false; error: string }> {
  try {
    const ref = deps.paseo.agents.ref(agentId);
    const [found, page, first] = await Promise.all([
      bounded(deps.clock, ref.refresh(), READ_MS, signal),
      bounded(deps.clock, ref.timeline.refetch({ direction: "tail", limit: 200, projection: "projected" }), ACT_MS, signal),
      bounded(deps.clock, ref.timeline.refetch({ direction: "after", limit: 20, projection: "projected" }), ACT_MS, signal).catch(() => null),
    ]);
    const agent = found?.agent;
    if (!agent || agent.archivedAt) return { ok: false, error: "that agent is no longer open on this host" };
    if (!agent.workspaceId) return { ok: false, error: "that agent has no workspace" };
    if (!agent.model) return { ok: false, error: "that agent names no model" };
    type Item = { type: string; text?: string };
    const items = (from: typeof first) => (from?.entries ?? []).map((entry) => entry.item as Item);
    const says = (from: Item[], type: string) => from.filter((item) => item.type === type && item.text?.trim()).map((item) => item.text!.trim());
    const task = says(items(first), "user_message")[0] ?? says(items(page), "user_message")[0];
    const lastAsked = says(items(page), "user_message").at(-1);
    const reply = says(items(page), "assistant_message").at(-1);
    const parts = [
      "Another agent began this work on another computer. Go on from the commit you are at: everything it pushed is there, and nothing else is.",
      task ? `The task it was given:\n${clip(task)}` : "",
      lastAsked && lastAsked !== task ? `The last it was asked:\n${clip(lastAsked)}` : "",
      reply ? `The last it said:\n${clip(reply)}` : "",
    ];
    return {
      ok: true,
      handoff: {
        workspaceId: agent.workspaceId,
        provider: `${agent.provider}/${agent.model}`,
        modeId: agent.currentModeId ?? null,
        prompt: parts.filter(Boolean).join("\n\n"),
      },
    };
  } catch (error) {
    return { ok: false, error: shown(errorText(error)) };
  }
}
