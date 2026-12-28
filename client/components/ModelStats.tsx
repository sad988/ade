import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { modelStatsRpc } from "../../shared/contracts";
import { modelStatText, pairStatLines } from "../lib/flow-helpers";

/** Read only: what the finished jobs recorded per model, role and difficulty. Nothing here changes a setting. */
export function ModelStats({ host, theme }: Pick<PluginSurfaceProps, "host" | "theme">) {
  const fetchStats = useRpc(modelStatsRpc);
  const statsQuery = useQuery({
    queryKey: ["ade", "stats", "models", host.id],
    queryFn: () => fetchStats({}),
  });

  const fontSize = theme.fontSize?.sm ?? 12;
  const muted = { color: theme.colors.foregroundMuted, fontSize };

  if (statsQuery.isError) return <Text style={muted}>Chưa tải được số liệu.</Text>;
  if (!statsQuery.data) return <Text style={muted}>Đang tải…</Text>;
  if (statsQuery.data.rows.length === 0) return <Text style={muted}>Chưa có luồng nào được đo.</Text>;

  return (
    <View style={{ gap: 6 }}>
      <Text style={muted}>
        Tính từ các job còn trong danh sách. Điểm và số dòng chỉ tính trên luồng có số đó.
      </Text>
      {statsQuery.data.rows.map((row) => (
        <Text key={`${row.role}|${row.model}|${row.difficulty}`} style={{ color: theme.colors.foreground, fontSize }}>
          {modelStatText(row)}
        </Text>
      ))}
      <Text style={{ color: theme.colors.foreground, fontSize }}>Đề xuất và Phản biện: cùng hay khác nhà cung cấp</Text>
      {pairStatLines(statsQuery.data.pairs).map((line) => (
        <Text key={line} style={{ color: theme.colors.foreground, fontSize }}>
          {line}
        </Text>
      ))}
    </View>
  );
}
