import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BalancerPanel } from "./client/BalancerPanel.tsx";
import { HostsRow, HostsScreen, SCREEN_ID } from "./client/HostsScreen.tsx";
import { SetupScreen } from "./client/SetupScreen.tsx";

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
  const removeSetup = client.addSettingsScreen({
    id: "setup",
    title: "Host balancer",
    icon: "Scale",
    Component: SetupScreen,
  });
  const removeScreen = client.addScreen({ id: SCREEN_ID, title: "Hosts", Component: HostsScreen });
  const removeRow = client.addSidebarHeaderItem({ id: SCREEN_ID, title: "Hosts", Component: HostsRow });
  return () => {
    removeRow();
    removeScreen();
    removeSetup();
    removeCommand();
    removePanel();
  };
}
