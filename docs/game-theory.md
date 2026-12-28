# Đánh giá cơ chế điểm và phạt bẻ luật bằng lý thuyết trò chơi

> Đánh giá viết ngày 2026-12-27, trước khi vá H4–H6; phần mô tả và số dòng là của thời điểm đó. Dòng "Trạng thái" ở mỗi lỗ hổng cho biết hiện nay.

Tài liệu này đánh giá một câu hỏi: cơ chế điểm hiện tại có khuyến khích đúng hành vi không? Chỉ đánh giá, không sửa `server/`. Mọi khẳng định gắn với `file#hàm` và có test trong `tests/game-theory.test.ts`.

## Người chơi

- **Executor** (một agent cho mỗi luồng): sửa code theo contract, và có thể sửa test cũ hoặc file ngoài contract để qua test.
- **Reviewer / Critic** (tranh luận trong debate): phản biện contract của luồng, không chạm code.
- **Người dùng**: trả lời câu hỏi của luồng, duyệt hoặc hủy kết quả cuối khi ADE hỏi.
- **ADE** (hệ thống, không phải agent): tự tính điểm bằng hàm thuần, và quyết định có hỏi người hay không.

## Chiến lược

Của executor, với hệ quả trên điểm và trên việc hỏi người:

- **Làm đúng contract**: đạt test, không lỗi nào; điểm 60 khi không có formal, 80 khi đủ mọi thưởng.
- **Sửa test cũ cho qua** (xoá assert, đổi `toBe` thành `toBeTruthy`): điểm không bị trừ và không bị hỏi, vì `weakeningLoss` không thấy (H3).
- **Sửa file ngoài contract**: bị trừ 30 mỗi file, nhưng nếu một luồng nào đó không liệt kê file thì `unownedFiles` trả rỗng và không ghi nhận gì (H4).
- **Sửa lỗi không kèm test**: bị trừ 3 mỗi lỗi; sửa lỗi có test giữ lại được cộng 2 mỗi lỗi, tối đa 10.

Của Reviewer: phản biện có bằng chứng làm đổi contract (được ghi `productiveFindings`); phản biện không bằng chứng bị đếm `consensusStrikes` và hiển thị, không bị trừ điểm.

Của người dùng: duyệt, yêu cầu sửa, hoặc hủy. Chiến lược của họ không được mô hình hoá.

## Payoff

Điểm do `server/payoff.ts#flowPayoff` tính từ các fact đã ghi, không dùng LLM. Bảng `PAYOFF`:

| Thành phần | Điểm | Điều kiện |
|---|---|---|
| `contractPass` | +40 | Phase `passed` hoặc đã có `score` |
| `formalTested` | +10 | Mọi tính chất AnTT có `property_tested` hoặc `differential_tested` |
| `guardedBug` | +2 mỗi lỗi, tối đa +10 | Lỗi đã sửa và có test giữ lại |
| `finalPass` | +20 | Test cuối và quality gates đạt (`finalGreen`) |
| `returns` | −10 mỗi lần | Quay lại tranh luận |
| `unguardedBug` | −3 mỗi lỗi | Lỗi đã sửa không có test riêng |
| `strayFile` | −30 mỗi file | File không thuộc contract nào |
| `weakenedTest` | −30 mỗi test | Test cũ bị làm yếu |

Điểm tối đa là 40 + 10 + 10 + 20 = **80**, không phải 100 (FP-1; mô hình `payoffValue-at-most-80` trong `formal/flows/L1/src/Payoff.antt`). Giá trị được kẹp về [0, 100], và `flowPayoffNow` (`server/payoff.ts`) lưu điểm vào `flow.score`.

Điểm không vào prompt agent: trong `server/`, điểm chỉ được lưu ở `server/flows/checks.ts` và hiển thị trong bảng của cổng cuối (`server/flows/job.ts#payoffLine`).

Việc hỏi người không dựa trên điểm mà dựa trên cờ `strayFiles` và `weakenedTests` qua `server/debate-engine.ts#bentRules` (dòng 1791 và 1808).

## Điểm mạnh

- **Tính được, kiểm được**: điểm là hàm thuần của fact đã ghi, nên có thể test và tái lập.
- **Phạt nặng hành vi bẻ luật**: sửa test cũ và sửa file ngoài contract bị trừ 30, gấp hơn 10 lần thưởng cho một lỗi có test (+2).
- **Thưởng việc viết test giữ lại**: lỗi có test được cộng, lỗi không có test bị trừ, nên có động lực viết test.
- **Hỏi người theo cờ, không theo điểm**: `bentRules` (debate-engine.ts:136) buộc hỏi người ngay cả khi test xanh (dòng 1808), nên việc phạt bẻ luật không phụ thuộc vào thang điểm.
- **Có mô hình chứng minh điểm**: `Payoff.antt` chứng minh điểm không vượt 80.
- **Có test sẵn** cho phần lớn cơ chế: `tests/payoff.test.ts`, `tests/continuous-extras.test.ts` ("still asks when a green run shows bent rules").

## Lỗ hổng

### H1: Thang điểm tối đa 80 (`server/payoff.ts#flowPayoff`)

Thang hiển thị 0–100 nhưng điểm cao nhất là 80. Luồng sạch không lỗi, không formal chỉ đạt 60. Người đọc dễ hiểu 80 là chưa đạt đủ. Test: `R2` trong `tests/game-theory.test.ts`.

**Trạng thái (2026-12-28):** Còn. Điểm tối đa vẫn là 80.

### H2: Kẹp về 0 làm mất tín hiệu vi phạm (`server/payoff.ts#flowPayoff`)

Khi điểm đã chạm 0, thêm vi phạm không làm điểm giảm nữa. Điều kiện cụ thể:

- Luồng 60 điểm (không formal): 2 file lạ và 3 file lạ đều cho 0.
- Luồng đủ thưởng 80 điểm: 2 file lạ cho 20, 3 file lạ cho 0. Điểm chạm 0 muộn hơn.

Hệ quả: điểm mất tín hiệu, nhưng việc hỏi người không mất vì `bentRules` vẫn đúng. Test: `R3` trong `tests/game-theory.test.ts`.

**Trạng thái (2026-12-28):** Còn. `flowPayoff` vẫn kẹp về 0.

### H3: `weakeningLoss` bỏ sót assert Python và việc nới `toBe` (`server/flows/workspace/files.ts#weakeningLoss`)

- `ASSERTION` chỉ nhận `assert...(` có ngoặc, nên xoá dòng `assert x == 1` của Python cho kết quả 0/0.
- Đổi `expect(x).toBe(1)` thành `expect(x).toBeTruthy()` là một dòng bị xoá và một dòng thêm, nên ròng 0/0.

Hệ quả: `weakenedTests` không được ghi, không bị trừ 30 và `bentRules` không bật. Test: `R4` trong `tests/game-theory.test.ts`.

**Trạng thái (2026-12-28):** Còn cả hai ví dụ trên. Đã thêm phần bắt test bị bỏ qua (`it.skip`, `@pytest.mark.skip`…).

### H4: File lạ quy cho luồng đang chạy (`server/flows/workspace/files.ts#unownedFiles`, `server/flows/job.ts#recordChanges`)

- `recordChanges` (job.ts:433) tính `stray` trên `diff.diffFiles` của **cả worktree**, không qua `ownedDiff`, rồi ghi vào `current.strayFiles` của luồng đang chạy (job.ts:468).
- `unownedFiles` chỉ nhận danh sách luồng, không nhận người sửa, nên không biết file thuộc về ai.
- Nếu một luồng không liệt kê file (`listedFiles` rỗng), `unownedFiles` trả `[]`, nghĩa là mọi file lạ bị ẩn.

Hệ quả: file lạ có thể bị gán nhầm cho luồng vừa code, hoặc bị ẩn. Test: `R5` trong `tests/game-theory.test.ts`.

**Trạng thái (2026-12-28):** Đã sửa phần quy nhầm luồng: `server/flows/workspace/stray.ts` chỉ quy file lạ cho luồng khi nó là coder duy nhất đang làm; không rõ ai sửa thì ghi vào `unplacedStrays` và hỏi người. Còn phần file lạ bị ẩn khi có luồng không liệt kê file.

### H5: Mô hình G1 thiếu `bentRules` (`proofs/src/Gate.antt`, `server/debate-engine.ts#bentRules`)

- `finalStep rg green conflict` chỉ nhận `rg`, `green`, `conflict`. Mô hình chứng minh `G1-green-never-asks`: `finalStep false true false ≡ autoApproved`.
- Code (debate-engine.ts:1791) chỉ tự duyệt khi `!bentRules`, và hỏi người khi `isRunGreen && bentRules` (dòng 1808).
- Khi `isRunGreen` và `bentRules` cùng đúng, code hỏi người nhưng mô hình vẫn tự duyệt. Chú thích ở đầu `Gate.antt` ("ADE accepts a green result by itself") không còn đúng với kết quả bẻ luật.

Hệ quả: chứng minh G1 không bao phủ hành vi thật của code. Code an toàn hơn mô hình. Test: `R6` trong `tests/game-theory.test.ts`.

**Trạng thái (2026-12-28):** Đã sửa. `finalStep` trong `proofs/src/Gate.antt` có thêm `bent`, và G17 chứng minh kết quả bẻ luật luôn hỏi người.

### H6: Cờ chỉ được thêm, không được gỡ; chấm lại vẫn trừ (`server/payoff.ts#flowPayoffNow`, `server/flows/job.ts#recordChanges`)

- `recordChanges` chỉ nối thêm vào `strayFiles` và `weakenedTests` (lọc `fresh`), không có đường xoá.
- `flowPayoffNow` (gọi ở `server/flows/checks.ts:172` và `:347`) chấm lại theo cờ đã ghi. Khi test cuối đã xanh, điểm vẫn bị trừ 30 mỗi cờ, dù file đã được hoàn tác.

Hệ quả: điểm không phản ánh trạng thái hiện tại. Với `bentRules`, người dùng vẫn bị hỏi sau khi đã sửa, và đây là hành vi bảo thủ có chủ đích hay không thì mã không nói rõ. Test: `R7` trong `tests/game-theory.test.ts`.

**Trạng thái (2026-12-28):** Đã sửa. `server/flows/job.ts#dropFlags` gỡ cờ khi file đã hoàn tác hoặc test không còn yếu, rồi chấm lại điểm.

## Kết luận

Đúng một phần: phạt bẻ luật và hỏi người là đúng hướng, nhưng điểm chỉ để theo dõi (không vào prompt agent) và còn 6 lỗ hổng (H1–H6).

Các hạn chế của đánh giá này:

- `recordChanges` không phải hàm thuần nên không có test đơn vị; H4 và H6 được tái hiện qua `unownedFiles` và `flowPayoffNow`.
- Mô hình `Payoff.antt` có tên tính chất `payoffValue-at-most-80`, không phải `payoff-at-most-80` như contract.
- Các lỗ hổng H3 và H4 cho thấy hai đường phạt (điểm và hỏi người) đều phụ thuộc vào việc phát hiện đúng; khi phát hiện hụt, cả hai cùng hụt.

## Đã thêm sau đánh giá

Sau đánh giá này, năm việc dưới đây đã được thêm. Không việc nào đổi H1–H6, và cả năm không đổi `PAYOFF` (`server/payoff.ts#PAYOFF`): điểm và việc hỏi người vẫn như cũ.

- **(a) ADE chạy test của bug trên code cũ.** Test có `covers` là `BUG-…` phải đỏ trên code trước khi luồng sửa, chạy trong worktree tạm (`server/flows/workspace/early-worktree.ts`). Đỏ là hợp lệ; xanh là test yếu, không tính là BUG mới; không kết luận được thì ghi lý do và không chặn.
- **(b) ADE tự kiểm `reuse`.** Mỗi mục `path#name` được kiểm trong code, không dùng LLM (`server/flows/workspace/reuse.ts`). Sai thì Proposer sửa một lần; vẫn sai thì Critic chặn, contract không được khoá.
- **(c) Phản biện chặn phải có ca cụ thể.** Mỗi mục chặn có đầu vào, kết quả sai và kết quả đúng, hoặc chỉ đúng chỗ (đường dẫn, tên, mã quy tắc). Thiếu thì hỏi lại một lần, rồi hạ thành góp ý (`server/flows/prompts.ts`).
- **(d) Hai bên khác nhà cung cấp.** Khi một vai chọn tay, vai còn lại tự động tránh nhà cung cấp thật của vai đó; khi cả hai chọn tay thì giữ nguyên, kể cả khi trùng. Khi hai vai trùng, màn cài đặt có một dòng báo và nút đổi Phản biện sang model khác nhà cung cấp, chỉ đổi trong form, không chặn việc chạy (`server/provider-selector.ts#scoreModelForRole` không đổi).
- **(e) Số liệu model và số dòng chỉ để xem.** Gộp theo vai, model và độ khó, thêm so nhóm cùng và khác nhà cung cấp theo độ khó; số dòng code và test tách riêng. Không vào điểm, không dùng để chọn model, không vào prompt (`server/flows/job.ts`). Nhóm dưới ngưỡng `MIN_MODEL_FLOWS` ghi "chưa đủ dữ liệu".

## Đối chiếu với job thật (2026-12-28)

Đọc lại 12 job đã chạy cho thấy hai chỗ cơ chế phạt nhầm người, và cả hai đã được sửa:

- **Critic được tin mà không ai kiểm.** Critic nói "file test không tồn tại" thì luồng bị trả về và mất 10 điểm, dù file có thật. Nguyên nhân:
  phiên Critic dùng lại từ lúc tranh luận, khi code của luồng còn được cất đi. Bốn luồng 0 điểm đều do vòng lặp này, không phải do code kém.
  Nay mỗi lần soi là một phiên mới có sẵn nội dung test, và ADE tự kiểm câu nói đó (`server/flows/workspace/test-review.ts#wrongAbsences`).
- **Lỗi đã giải thích bị bỏ mất.** Mục `open` viết dạng object bị bỏ im lặng (`server/flows/replies.ts#parseAssignment`).

Hệ quả: điểm của các job trước lần sửa này lẫn lỗi của Critic, nên không dùng để so model. Số lần nói sai của từng model Critic được đếm riêng
(`falseClaims`), chỉ để xem. Điểm vẫn chưa được dùng để chọn model.
