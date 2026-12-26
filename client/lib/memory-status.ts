import type { GraphifyMemoryStatus, HindsightBankCheck, ProjectMemoryStatus } from "../../shared/contracts";

const GRAPH_TEXT: Record<GraphifyMemoryStatus, string> = {
  ready: "đồ thị code sẵn sàng",
  missing: "chưa có đồ thị code",
  unavailable: "không tạo được đồ thị code",
};

const BANK_TEXT: Record<HindsightBankCheck, string> = {
  okWithMission: "ngân hàng sẵn sàng",
  okEmpty: "ngân hàng còn trống",
  error: "lỗi kết nối",
  unknownShape: "phản hồi không nhận diện được",
};

/** The last recorded check of the project's memory in one line; null when there was none. */
export function summarizeMemoryStatus(status: ProjectMemoryStatus | null | undefined): string | null {
  const bank = status?.hindsight?.bankCheck;
  const graph = status?.graphify?.status;
  const parts = [bank && `Hindsight ${BANK_TEXT[bank]}`, graph && GRAPH_TEXT[graph]].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : null;
}
