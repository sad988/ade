# Phản biện kế hoạch: bản vá, mức góp ý và đo thời gian

Vòng 1, Proposer gửi đề xuất đầy đủ (`<ade_proposal>`). Từ vòng 2, Proposer chỉ
gửi phần thay đổi (`<ade_patch>`) và ADE ghép vào đề xuất trước đó. Đề xuất đầy đủ
vẫn được chấp nhận ở mọi vòng. `maxDebateRounds` không đổi ý nghĩa.

## Định dạng bản vá

```
<ade_patch>
{
  "summary": "Tóm tắt mới (tuỳ chọn)",
  "spec": {
    "title": "Tiêu đề mới (tuỳ chọn)",
    "sections": [
      { "op": "replace", "heading": "Scope", "markdown": "Nội dung mục, không kèm dòng ##" },
      { "op": "remove", "heading": "Architecture Notes" }
    ]
  },
  "tasks": [
    { "op": "add", "task": { "id": "task-3" } },
    { "op": "replace", "id": "task-1", "task": { "id": "task-1" } },
    { "op": "remove", "id": "task-2" }
  ],
  "formalProperties": [
    { "op": "replace", "id": "FP-1", "property": { "id": "FP-1" } }
  ]
}
</ade_patch>
```

Các `task` và `property` ở trên được rút gọn; bản thật phải ghi đủ mọi trường.

- Mọi khoá ở mức ngoài cùng đều tuỳ chọn. `op` là `add`, `replace` hoặc `remove`.
- Đơn vị được định danh bằng tiêu đề mục spec (phần chữ sau `##`), `id` của task
  hoặc `id` của formal property.
- `replace` thay trọn đơn vị. Đơn vị không được nhắc tới thì giữ nguyên.

## Khi nào bản vá bị từ chối

Bản vá được ghép trọn vẹn hoặc bị từ chối trọn vẹn, không ghép một phần. Bị từ chối khi:

- JSON không đọc được hoặc có khoá lạ;
- thay hoặc xoá một `id` hay tiêu đề không tồn tại;
- thêm một đơn vị đã có;
- có hai thao tác trên cùng một đơn vị;
- `replace` bỏ sót trường mà đơn vị cũ đang có (muốn xoá thì ghi `null` hoặc `[]`);
- kế hoạch sau khi ghép không hợp lệ: không còn task, `dependsOn` trỏ sai, thiếu
  spec hoặc spec dài quá 24.000 ký tự.

**Gửi lại đúng một lần.** Khi lượt trả lời không dùng được, ADE giữ đề xuất trước và
yêu cầu Proposer gửi bản đầy đủ một lần. Nếu vẫn hỏng, ADE ghi log cảnh báo, giữ đề
xuất trước và tiếp tục vòng phản biện.

**Bản đã ghép.** `fullText` của tin nhắn giữ câu trả lời gốc, có thể chỉ là bản vá;
`mergedProposalText` giữ đề xuất đầy đủ sau khi ghép. Critic, Synthesizer, cổng duyệt,
khôi phục sau restart và chuyển model đều dùng bản đã ghép. Critic còn nhận danh sách
đơn vị đã đổi.

## Mức góp ý

| Mức | Ý nghĩa | Mở thêm vòng |
|---|---|---|
| `blocking` | Thực thi sai, thiếu yêu cầu, không an toàn hoặc không kiểm chứng được | Có |
| `minor` | Cải thiện có ích nhưng vẫn thực thi an toàn khi chưa sửa | Không |

- Có ít nhất một góp ý `blocking` thì kết quả là `CONCERNS`, kể cả khi Critic ghi `CONSENSUS`.
- `CONCERNS` mà chỉ có góp ý `minor` thì tính là `CONSENSUS`.
- `CONCERNS` không kèm góp ý nào vẫn là `CONCERNS`.
- Góp ý dạng chuỗi, thiếu mức hoặc ghi mức lạ được coi là `blocking`.

## Góp ý nhỏ đi đâu

Góp ý `minor` của lượt Critic cuối được lưu ở `run.minorConcerns`; lần phản biện mới
xoá danh sách cũ nhưng đưa cho Critic xem lại, và ghi log góp ý nào không được nêu lại. Chúng hiện ở cổng duyệt, mục "Góp ý nhỏ còn lại (không chặn)", và
đi vào prompt của executor và reviewer. ADE chọn task nhận theo thứ tự:

1. `taskIds` ghi rõ, nếu có task code khớp;
2. `requirementIds` khớp với `requirementIds` của task;
3. mã task hoặc mã `REQ-*` được nhắc trong nội dung góp ý;
4. không xác định được thì gửi cho mọi task code.

Task `formal` không nhận góp ý nhỏ. Góp ý trùng nội dung chỉ hiện một lần.

## Phản biện theo chặng

Đặt `planFlow` là `staged` để phản biện từng phần của kế hoạch thay vì cả khối. Mặc
định là `classic`, tức luồng mô tả ở trên. Thứ tự ưu tiên: job, template, cấu hình
dự án (`execution.planFlow`), rồi cài đặt chung (`defaultPlanFlow`). Chế độ chạy Nhanh
(`speedMode: fast`) luôn dùng `classic`, xem `docs/fast-mode.md`.

1. **Yêu cầu** (`requirements`): spec gồm mục tiêu, phạm vi, ràng buộc, `REQ-*` và
   tiêu chí nghiệm thu. Đồng thuận thì khoá.
2. **Tính chất AnTT** (`formal`) và **chia task** (`tasks`): chạy cùng lúc trên yêu cầu
   đã khoá, mỗi phần có agent, vòng phản biện và khoá riêng.
3. **Kiểm tra chéo** (`cross_check`): kiểm bằng code, rồi một lượt Critic trên toàn bộ
   kế hoạch.
4. Cổng duyệt kế hoạch như luồng `classic`.

### Khoá và số vòng

- Mỗi lượt chỉ được sửa phần của mình. Lượt sửa sang phần khác bị coi là không hợp lệ.
- `maxDebateRounds` tính riêng cho từng phần, và tính lại từ đầu mỗi lần phần đó được mở.
- Hết vòng mà còn góp ý `blocking` thì Synthesizer chốt riêng phần đó; góp ý còn lại
  được đưa ra cổng duyệt.
- Critic nhận mọi điểm mà lượt sửa phải giải quyết, kể cả góp ý của người dùng và lý do
  mở lại. Lượt sửa không dùng được thì phần đó không được khoá, vòng sau làm lại.
- Synthesizer trả lời không hợp lệ thì ADE giữ bản nháp hợp lệ gần nhất. Yêu cầu hoặc
  task chưa có bản nháp hợp lệ nào thì run thất bại; riêng tính chất AnTT thì để trống
  và ghi rõ ở cổng duyệt.

### Mở lại yêu cầu

Yêu cầu đã khoá được mở lại khi phần sau gửi `<ade_reopen>`, khi kiểm tra chéo thấy yêu
cầu sai, hoặc khi người dùng yêu cầu sửa ở cổng:

```
<ade_reopen>{"requirementIds":["REQ-2"],"reason":"Thiếu giới hạn số lần thử"}</ade_reopen>
```

- ADE chờ phần chạy song song xong lượt hiện tại rồi tạm dừng nó, sửa và khoá lại yêu cầu.
- Chỉ task và tính chất liên kết với REQ đã đổi phải làm lại; phần khác giữ nguyên.
- Không xác định được REQ liên quan, hoặc có REQ không tồn tại, thì mở lại toàn bộ task và tính chất.
- Mỗi run được tự động mở lại yêu cầu tối đa 1 lần, và tự động sửa task hoặc tính chất
  sau kiểm tra chéo tối đa 1 lần. Quá giới hạn thì vấn đề ra cổng duyệt, ghi rõ là chưa
  giải quyết. Người dùng mở lại không giới hạn và không làm mới hai giới hạn này.

### Kiểm tra chéo bằng code

- Mọi `REQ-*` có ít nhất một task, và mọi `requirementIds` đều tồn tại.
- Mọi tính chất trỏ tới REQ có thật.
- `targetCwd` hợp lệ và không phải thư mục `docs_only`.
- `dependsOn` trỏ đúng task và không tạo vòng.

Lỗi là góp ý `blocking` của đúng phần gây ra, và được kiểm ngay trong các vòng của phần
đó. Lượt Critic sau cùng tìm mâu thuẫn mà code không thấy, ví dụ tính chất AnTT chưa
theo kịp yêu cầu.

### Restart, huỷ và các chế độ tắt

- **Restart**: phần đã khoá không chạy lại. Phần dang dở chạy lại vòng hiện tại từ bản
  nháp đã lưu.
- **Huỷ run, hoặc một phần bị lỗi**: ADE dừng lượt của phần còn lại và chờ nó dừng hẳn
  rồi mới kết thúc.
- **Kiểm chứng AnTT tắt**: bỏ phần `formal`, các phần khác chạy bình thường.
- **`specMode: off`**: dùng luồng `classic` và ghi log lý do, vì không có spec để khoá.

### Dữ liệu trên run

| Trường | Ý nghĩa |
|---|---|
| `planStages.pieces` | Trạng thái, số vòng, phiên bản khoá, bên chốt và góp ý còn mở của từng phần |
| `planStages.draftText` | Toàn bộ kế hoạch hiện tại, lưu sau mỗi thay đổi được nhận |
| `planStages.requestedReopens` | Đề nghị mở lại đã nhận, chờ phần chạy song song xong lượt |
| `planStages.pendingReopen` | Lần mở lại chưa làm xong |
| `planStages.autoReopens`, `crossRepairs` | Số lần tự động mở lại và tự động sửa đã dùng |
| `planStages.unresolved` | Vấn đề chưa giải quyết, đưa ra cổng duyệt |
| `debateMessages[].piece` | Phần mà tin nhắn phản biện thuộc về |

Trạng thái của phần: `pending` (chờ), `drafting` (đang soạn), `reviewing` (đang phản
biện), `revising` (đang sửa), `locked` (đã khoá), `needs_reopen` (cần mở lại).

## Đo thời gian

Các mốc nằm ở `run.timings`, đều tuỳ chọn nên run cũ vẫn đọc được. Mốc `...At` là
chuỗi ISO, thời lượng `...Ms` là mili giây.

| Trường | Ý nghĩa |
|---|---|
| `debateStartedAt`, `debateFinishedAt`, `debateMs` | Pha phản biện |
| `proposerMs`, `criticMs`, `synthesizerMs` | Tổng thời gian các lượt của từng vai |
| `pieceMs` | Thời gian từng phần khi phản biện theo chặng. `formal` và `tasks` chạy chồng nhau nên không cộng các số này; tổng thật là `debateMs` |
| `planGateRequestedAt`, `planGateResolvedAt`, `planGateWaitMs` | Chờ duyệt kế hoạch |
| `proofStartedAt`, `proofFinishedAt`, `proofWaitMs` | Từ lúc task chứng minh AnTT bắt đầu đến lúc xong |
| `firstCodeStartedAt`, `startToFirstCodeMs` | Executor code đầu tiên, tính từ `startedAt` của run (không có thì `createdAt`) |

Thời lượng cộng dồn qua các lần sửa kế hoạch; mốc `...At` là của lần gần nhất. Nếu
ADE restart giữa chừng, khoảng đang đo được tính lại từ lúc chạy tiếp, nên phần
trước restart của khoảng đó không được cộng.

Khi code bắt đầu lần đầu, ADE ghi một dòng log và bỏ qua phần không có số đo:

```
Bắt đầu code sau 15,0 phút: phản biện 6,9 (Proposer 4,0; Critic 2,8), chờ duyệt 2,2, chứng minh AnTT 5,7.
```
