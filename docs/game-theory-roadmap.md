# Lộ trình phát triển cơ chế điểm và chọn model

Tài liệu này trả lời: nên phát triển tiếp gì, theo thứ tự nào? Nguồn là `docs/game-theory.md` (H1–H6). Chỉ đề xuất, không sửa `server/`. Mọi mục gắn với `file#symbol` đã kiểm tồn tại trong `tests/game-theory-roadmap.test.ts`.

Thứ tự là bắt buộc: nếu điểm còn lách được (H2–H6 còn), mục 2 và mục 3 đều đo sai, vì dữ liệu điểm đã bị nhiễu.

## 1. Vá lỗ hổng

**Lợi ích:** Đóng đường bẻ luật để điểm và cờ `bentRules` phản ánh đúng hành vi; mọi phép đo ở mục 2 và 3 mới có ý nghĩa.

**Rủi ro:** Sửa `recordChanges` và `weakeningLoss` có thể bật cờ cho job cũ đang chạy dở, làm điểm đổi đột ngột; cần đánh dấu phiên bản điểm.

**Cách đo:** Tạo fixture từ từng lỗ (contract không liệt kê file, `toBe` đổi thành `toBeTruthy`, `assert x == 1` trong Python). Sau khi vá, mỗi fixture phải ghi cờ tương ứng; trước khi vá, cùng fixture phải cho 0/0. Đếm số cờ bị bỏ sót trên job cũ trước và sau.

**Đã xong (2026-12-28):** H5, H6 và phần quy nhầm luồng của H4. Còn lại: H2, H3, phần file lạ bị ẩn của H4 và hai lỗ mới.

**Thứ tự vá:**

- H2: kẹp 0 làm mất tín hiệu vi phạm, `server/payoff.ts#flowPayoff`
- H3: `weakeningLoss` bỏ sót assert Python và việc nới `toBe`, `server/flows/workspace/files.ts#weakeningLoss`
- H4: file lạ quy cho luồng đang chạy, `server/flows/workspace/files.ts#unownedFiles`
- H5: mô hình G1 thiếu `bentRules`, `server/debate-engine.ts#bentRules`
- H6: cờ chỉ thêm, không gỡ; chấm lại vẫn trừ, `server/payoff.ts#flowPayoffNow`
- Lỗ mới: `server/flows/job.ts#recordChanges` bỏ sót test chỉ nằm trong contract.files
- Lỗ mới: assertion độn lừa `weakeningLoss` (thêm một assert vô nghĩa để đếm 0/0)

**Code:** `server/payoff.ts#PAYOFF`, `server/flows/workspace/files.ts#weakeningLoss`, `server/flows/workspace/files.ts#unownedFiles`, `server/debate-engine.ts#bentRules`, `server/flows/job.ts#recordChanges`

## 2. Hiệu chỉnh trọng số

**Lợi ích:** Thang điểm hiển thị 0–100 nhưng điểm tối đa thực là 80 (H1). Hiệu chỉnh giúp người đọc hiểu đúng "đạt" và giúp điểm so sánh được giữa các job.

**Rủi ro:** Đổi trọng số làm lệch lịch sử điểm; mô hình `formal/` chứng minh "tối đa 80" phải cập nhật cùng lúc. Điểm chỉ để theo dõi, nên rủi ro hành vi thấp, nhưng đừng đưa điểm vào prompt agent khi chưa đo.

**Cách đo:** Trên job cũ đã kết thúc, tính điểm trước và sau hiệu chỉnh, rồi so với quyết định thật của người (duyệt, yêu cầu sửa, hủy). Chỉ số: tỉ lệ điểm ở ngưỡng khớp quyết định của người. Luồng không formal mất 10 điểm (`formalTested`), cần đo xem mất đó có đúng với quyết định của người không.

**Code:** `server/payoff.ts#PAYOFF`, `server/payoff.ts#flowPayoff`

## 3. Dùng điểm chọn model

**Lợi ích:** Thay việc chọn model dựa trên từ khoá tên (opus, sonnet, flash…) bằng dữ liệu đo được cho từng vai trò.

**Rủi ro:** `scoreModelForRole` chỉ dựa vào tên provider/model/label và cờ mặc định, không dùng kết quả chạy. Chạy bóng tốn token và mẫu nhỏ dễ nhiễu. Nếu điểm còn H2–H6 thì so sánh model bị sai lệch.

**Cách đo:** Chạy bóng (không quyết định model thật) cho từng model ứng viên trên các flow cùng `difficulty` (`normal` hoặc khó hơn, `server/flows/runner.ts#newFlow`). So sánh trong cùng difficulty: tỉ lệ đạt contract, số lần quay lại tranh luận, và chi phí mỗi flow. Chỉ làm khi mục 1 và mục 2 đã đạt.

**Code:** `server/provider-selector.ts#scoreModelForRole`, `server/flows/runner.ts#newFlow`

**Đã có:** Số liệu theo model ở màn cài đặt ADE (chỉ xem, gộp theo vai, model, độ khó; xem `docs/job-flows.md`). `scoreModelForRole` không đổi. Chưa chạy bóng.
