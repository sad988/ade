import { type PluginWorkspacePanelProps, useTabState, useWorkspace } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { z } from "zod";
import { AdeView } from "./AdeView";
import { isHome } from "./lib/home";

/** A tab narrower than this is laid out like a phone. */
const NARROW = 640;

const OpenJobSchema = z.string().nullable();

/** ADE as a tab of a workspace: every job in the project "ADE", those of the own project elsewhere. */
export function AdePanel({ workspaceId, tab, layout, ...props }: PluginWorkspacePanelProps) {
  const workspace = useWorkspace(workspaceId, (one) => ({ home: isHome(one), id: one.projectId, name: one.projectDisplayName }), (a, b) => a?.home === b?.home && a?.id === b?.id && a?.name === b?.name);
  const [width, setWidth] = useState<number | null>(null);
  const [job, setJob] = useTabState(tab, OpenJobSchema, null);
  return (
    <View style={{ flex: 1 }} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {workspace ? (
        <AdeView
          {...props}
          layout={{ ...layout, compact: layout.compact || (width !== null && width < NARROW) }}
          params={workspace.home ? {} : { workspaceId }}
          project={workspace.home ? undefined : workspace}
          openJob={job}
          onOpenJob={setJob}
        />
      ) : null}
    </View>
  );
}
