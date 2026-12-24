import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BalancerPanel } from "./client/BalancerPanel.tsx";

const PANEL_ID = "balancer";

export default function contribute(client: PluginClientContext) {
  const removePanel = client.addWorkspacePanel({
    id: PANEL_ID,
    title: "Host balancer",
    icon: "Scale",
    Component: BalancerPanel,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "open-balancer",
    title: "Start on best host",
    icon: "Scale",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: PANEL_ID });
    },
  });
  return () => {
    removeCommand();
    removePanel();
  };
}
