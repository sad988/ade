import { type PluginScreenProps, useWorkspaceLayout, useWorkspaces } from "@getpaseo/plugin/client";
import { Loading } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { AdeView } from "./AdeView";
import { isHome, PANEL_ID } from "./lib/home";

/** How long the host may take to tell its workspaces after the app has started. */
const WAIT_MS = 4_000;

/** Requests to go to the ADE workspace that were carried out, so that "back" stays on this screen. */
const carriedOut = new Set<string>();

function OpenWorkspace({ workspaceId, onOpen, onFail }: { workspaceId: string; onOpen: () => void; onFail: () => void }) {
  const tabs = useWorkspaceLayout(workspaceId);
  useEffect(() => {
    try {
      tabs.open({ panelId: PANEL_ID });
      onOpen();
    } catch {
      onFail();
    }
    // Once: this component is there for nothing else.
  }, []);
  return null;
}

/** ADE on a page of its own. With `home` in the params it goes on to the workspace of the project "ADE", if there is one. */
export function AdeScreen(props: PluginScreenProps) {
  const { host, navigation, params, theme } = props;
  const { home } = params;
  const [, setDone] = useState(home);
  const all = useWorkspaces({ hosts: [host.id] });
  const [target] = useWorkspaces({ hosts: [host.id], where: isHome });
  const going = Boolean(home && navigation && !carriedOut.has(home));
  const known = all.length > 0;

  const finish = () => {
    if (home) carriedOut.add(home);
    setDone(`${home} done`);
  };
  useEffect(() => {
    if (!going || target) return;
    const timer = setTimeout(finish, known ? 0 : WAIT_MS);
    return () => clearTimeout(timer);
  }, [going, known, target?.id]);

  if (!going) return <AdeView {...props} />;
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Loading />
      {target ? (
        <OpenWorkspace
          workspaceId={target.id}
          onOpen={() => {
            finish();
            navigation!.openWorkspace({ workspaceId: target.id, serverId: host.id });
          }}
          onFail={finish}
        />
      ) : null}
    </View>
  );
}
