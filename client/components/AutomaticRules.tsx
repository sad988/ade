import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { DEBATE_ROUNDS, FLOW_DIFFICULTY_LABELS, type FlowDifficulty, MAX_PARALLEL, MAX_RETURNS, MAX_SAME_FAILURES, MAX_SAME_WEAK, MAX_TEST_FIXES } from "../../shared/flows";

const DIFFICULTIES: readonly FlowDifficulty[] = ["normal", "hard", "very_hard"];
const rounds = DIFFICULTIES.map((difficulty) => `${FLOW_DIFFICULTY_LABELS[difficulty].toLowerCase()} ${DEBATE_ROUNDS[difficulty]}`).join(", ");

/** What nobody sets by hand any more, and what decides it. */
const AUTOMATIC_RULES: readonly { label: string; value: string }[] = [
  { label: "Vòng tranh luận", value: `theo độ khó của luồng: ${rounds}` },
  { label: "Số lần sửa lại khi test lỗi", value: `tự làm tiếp khi lỗi thay đổi; hỏi bạn khi cùng một lỗi lặp lại ${MAX_SAME_FAILURES} lần hoặc sau ${MAX_RETURNS} lần sửa` },
  { label: "Test yếu", value: `coder chỉ sửa test, tối đa ${MAX_TEST_FIXES} lần, rồi mới tranh luận lại; hỏi bạn khi cùng các quy tắc còn yếu đến lần trả về thứ ${MAX_SAME_WEAK}` },
  { label: "Test trong luồng", value: "bắt buộc chỉ test contract: AnTT và unit test nhanh; ADE từ chối lệnh IT, E2E" },
  { label: "Bug vừa sửa", value: "tự thành testcase trong unit test của dự án và được giữ lại, bạn không phải nhập" },
  { label: "Số agent làm cùng lúc", value: `agent phân tích quyết định theo khối lượng, từ 1 đến ${MAX_PARALLEL}` },
  { label: "Duyệt", value: "tự động; chỗ nào không tự quyết được thì tạo câu hỏi cho bạn" },
  { label: "Worktree và quyền", value: "luôn dùng worktree riêng; agent tự chủ, tự duyệt quyền trong phạm vi job" },
  { label: "Lệnh phá hủy", value: "luôn chặn; chỉ cho xóa cache, tài liệu thừa và worktree của job đã xong" },
  { label: "Code thừa", value: "contract phải dùng lại code có sẵn và gộp test trùng; mô hình AnTT và file mới trong .artifacts không vào commit" },
  { label: "Giao kết quả", value: "luôn commit ở máy trên nhánh {dự án}/{loại}/{tên việc} và đưa bạn lệnh push; ADE không tự push" },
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
