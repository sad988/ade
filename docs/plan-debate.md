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

## Đo thời gian

Các mốc nằm ở `run.timings`, đều tuỳ chọn nên run cũ vẫn đọc được. Mốc `...At` là
chuỗi ISO, thời lượng `...Ms` là mili giây.

| Trường | Ý nghĩa |
|---|---|
| `debateStartedAt`, `debateFinishedAt`, `debateMs` | Pha phản biện |
| `proposerMs`, `criticMs`, `synthesizerMs` | Tổng thời gian các lượt của từng vai |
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
