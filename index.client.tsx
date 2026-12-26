import type {
  PluginClientContext,
  PluginSidebarItemProps,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { useRpc, useSubscription, useWorkspace } from "@getpaseo/plugin/client";
import { SidebarRow, WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { AdePanel } from "./client/AdePanel";
import { AdeScreen } from "./client/AdeScreen";
import { AdeSettingsScreen } from "./client/AdeSettingsScreen";
import { homeParams, PANEL_ID } from "./client/lib/home";
import { takeAppStart } from "./client/web";
import { adeEventsSub, type AdeRunSummary, listRunsRpc } from "./shared/contracts";

function AdeSidebarItem({ currentScreen, openScreen, host, theme }: PluginSidebarItemProps) {
  const queryClient = useQueryClient();
  const listRuns = useRpc(listRunsRpc);
  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
  });

  useSubscription(adeEventsSub, {}, (event) => {
    if (event.type === "runs_updated") {
      queryClient.setQueryData<{ runs: AdeRunSummary[] }>(["ade", "runs", host.id], {
        runs: event.runs,
      });
    }
  });

  const pendingGates = (runsQuery.data?.runs ?? []).filter((r) => r.hasPendingGate).length;

  return (
    <SidebarRow
      icon="MessagesSquare"
      active={currentScreen?.screenId === "ade-main"}
      onPress={() => openScreen({ screenId: "ade-main", params: homeParams() })}
      trailing={
        pendingGates > 0 ? (
          <View
            style={{
              minWidth: 18,
              height: 18,
              borderRadius: 9,
              paddingHorizontal: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: theme.colors.statusWarning,
            }}
          >
            <Text
              style={{
                color: theme.colors.accentForeground,
                fontSize: 11,
                fontWeight: "700",
              }}
            >
              {pendingGates}
            </Text>
          </View>
        ) : undefined
      }
    />
  );
}

function AdeWorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const listRuns = useRpc(listRunsRpc);
  const wsName = useWorkspace(workspaceId, (w) => `${w.projectDisplayName}/${w.title ?? w.name}`);
  const runsQuery = useQuery({
    queryKey: ["ade", "runs", host.id],
    queryFn: () => listRuns({}),
  });

  if (!wsName) return null;
  const active = (runsQuery.data?.runs ?? []).filter(
    (r) =>
      r.targetNames.includes(wsName) &&
      (r.status === "debating" ||
        r.status === "executing" ||
        r.status === "reading_docs" ||
        r.hasPendingGate),
  );
  if (active.length === 0) return null;

  const needsApproval = active.some((r) => r.hasPendingGate);
  return (
    <WorkspaceRowBadge
      icon="MessagesSquare"
      label={needsApproval ? "ADE cần bạn trả lời" : `ADE (${active.length})`}
      tone={needsApproval ? "warning" : "info"}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "ade-main",
    title: "ADE Tranh luận",
    Component: AdeScreen,
  });

  const stopSidebar = client.addSidebarHeaderItem({
    id: "ade-nav",
    title: "ADE Tranh luận",
    Component: AdeSidebarItem,
  });

  const stopPanel = client.addWorkspacePanel({
    id: PANEL_ID,
    title: "ADE",
    icon: "MessagesSquare",
    locations: ["workspace", "explorer"],
    Component: AdePanel,
  });

  const stopSettings = client.addSettingsScreen({
    id: "ade-settings",
    title: "Cài đặt ADE",
    icon: "SlidersHorizontal",
    Component: AdeSettingsScreen,
  });

  const stopBadge = client.addWorkspaceRowBadgeItem({
    id: "ade-badge",
    title: "Lượt chạy ADE đang hoạt động",
    icon: "MessagesSquare",
    Component: AdeWorkspaceBadge,
  });

  const stopGlobalCmd = client.addCommandCenterItem({
    id: "ade-open-dashboard",
    title: "Mở ADE Tranh luận tự động",
    icon: "MessagesSquare",
    keywords: ["ade", "debate", "autonomous", "agents", "docs", "tranh luận", "tự động"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "ade-main", params: homeParams() });
    },
  });

  const stopWsCmd = client.addCommandCenterItem({
    id: "ade-new-workspace-debate",
    title: "Bắt đầu ADE Tranh luận cho workspace",
    icon: "MessagesSquare",
    keywords: ["ade", "debate", "workspace", "tranh luận"],
    context: "workspace",
    onSelect({ workspace, openScreen }) {
      openScreen({
        screenId: "ade-main",
        params: { compose: "1", workspaceId: workspace.id },
      });
    },
  });

  // The screen is registered only after this function has returned.
  const start = setTimeout(() => {
    if (takeAppStart()) client.openScreen({ screenId: "ade-main", params: homeParams() });
  }, 0);

  return () => {
    clearTimeout(start);
    stopWsCmd();
    stopGlobalCmd();
    stopBadge();
    stopSettings();
    stopPanel();
    stopSidebar();
    stopScreen();
  };
}
