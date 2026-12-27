import { type PluginWorkspacePanelProps, useTabState, useWorkspace } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { z } from "zod";
import { AdeView } from "./AdeView";

/** A tab narrower than this is laid out like a phone. */
const NARROW = 640;

const OpenJobSchema = z.string().nullable();

/** ADE as a tab of a workspace, starting with the jobs of its project. */
export function AdePanel({ workspaceId, tab, layout, ...props }: PluginWorkspacePanelProps) {
  const project = useWorkspace(workspaceId, (one) => ({ id: one.projectId, name: one.projectDisplayName }), (a, b) => a?.id === b?.id && a?.name === b?.name);
  const [width, setWidth] = useState<number | null>(null);
  const [job, setJob] = useTabState(tab, OpenJobSchema, null);
  return (
    <View style={{ flex: 1 }} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {project ? (
        <AdeView
          {...props}
          layout={{ ...layout, compact: layout.compact || (width !== null && width < NARROW) }}
          params={{ workspaceId }}
          project={project}
          openJob={job}
          onOpenJob={setJob}
        />
      ) : null}
    </View>
  );
}
