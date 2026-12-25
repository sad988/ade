import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { FLOW_DIFFICULTY_LABELS, FLOW_LIMITS, MAX_PARALLEL } from "../../shared/flows";

const { normal, hard, very_hard: veryHard } = FLOW_LIMITS;
const byDifficulty = (key: "rounds" | "returns"): string =>
  `${FLOW_DIFFICULTY_LABELS.normal.toLowerCase()} ${normal[key]}, ${FLOW_DIFFICULTY_LABELS.hard.toLowerCase()} ${hard[key]}, ${FLOW_DIFFICULTY_LABELS.very_hard.toLowerCase()} ${veryHard[key]}`;

/** What nobody sets by hand any more, and what decides it. */
const AUTOMATIC_RULES: readonly { label: string; value: string }[] = [
  { label: "Vòng tranh luận", value: `theo độ khó của luồng: ${byDifficulty("rounds")}` },
  { label: "Số lần sửa lại khi test lỗi", value: `theo độ khó của luồng: ${byDifficulty("returns")}; quá số này thì hỏi bạn` },
  { label: "Test trong luồng", value: "bắt buộc chỉ test contract: AnTT và unit test nhanh; ADE từ chối lệnh IT, E2E" },
  { label: "Số agent làm cùng lúc", value: `agent phân tích quyết định theo khối lượng, từ 1 đến ${MAX_PARALLEL}` },
  { label: "Duyệt", value: "tự động; chỗ nào không tự quyết được thì tạo câu hỏi cho bạn" },
  { label: "Worktree và quyền", value: "luôn dùng worktree riêng; agent tự chủ, tự duyệt quyền trong phạm vi job" },
  { label: "Lệnh phá hủy", value: "luôn chặn; chỉ cho xóa cache, tài liệu thừa và worktree của job đã xong" },
  { label: "Giao kết quả", value: "commit trên nhánh local, tên nhánh ghi trong báo cáo kết quả, không push" },
];

export function AutomaticRules({ theme }: { theme: PluginHostProps["theme"] }) {
  const fontSize = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ gap: 6 }}>
      {AUTOMATIC_RULES.map(({ label, value }) => (
        <Text key={label} style={{ color: theme.colors.foregroundMuted, fontSize }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>{label}:</Text> {value}
        </Text>
      ))}
    </View>
  );
}
