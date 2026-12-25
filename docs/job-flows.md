# Một job chạy như thế nào

Mỗi job được cắt thành các **luồng nhỏ**. Mỗi luồng trả lời một câu hỏi, rồi tự đi hết đường của
nó: tranh luận, chốt contract, code, test contract. Luồng nào lỗi thì chỉ luồng đó quay lại.
Đây là cách chạy duy nhất.

```
yêu cầu → phân tích → cắt nhỏ → [bạn duyệt danh sách] ─┬─ L1: tranh luận → contract → AnTT → code ─┐
                                                       ├─ L2: …                                    ├─ gom 2–3 luồng test contract
                                                       └─ L3: …                                    ┘        │
                                        [bạn duyệt kết quả] ← test cuối, một lần ← mọi luồng đã đạt ←───────┘
```

## Các bước

1. **Phân tích và cắt nhỏ.** Proposer so tài liệu với code, ghi rõ phần đã đúng sẵn, rồi liệt kê
   luồng: câu hỏi, file, luồng cần có trước. Critic kiểm tra cách cắt một lần, Proposer sửa một lần.
   Proposer cũng nêu lệnh test của dự án: test contract theo nhóm luồng và test cuối.
2. **Bạn duyệt danh sách.** Đây là lần duyệt duy nhất trước khi code. Trả lời câu hỏi nghiệp vụ trong
   ô ghi chú; có thể bỏ chọn luồng chưa muốn làm.
3. **Tranh luận.** Mọi luồng tranh luận cùng lúc. Luồng dựa trên contract của luồng khác chờ
   contract đó chốt rồi mới được phản biện. Số vòng tối đa là `maxDebateRounds`; hết vòng mà chưa
   thống nhất thì luồng đó hỏi bạn.
4. **Contract.** Gồm câu trả lời, đầu vào, đầu ra, lỗi, quy tắc, danh sách file và test cho từng quy
   tắc. Khi AnTT bật, tính chất của quy tắc phải được chứng minh trước khi khoá contract.
5. **Code.** Các luồng dùng chung một worktree. Luồng khoá file của mình cho tới khi test contract
   đạt; luồng khác cần file đó thì chờ.
6. **Test contract.** ADE tự chạy, agent không chạy. Có 2 hoặc 3 luồng code xong thì chạy chung;
   chỉ còn 1 luồng và không ai đang code thì chạy riêng. Chỉ biên dịch và test của contract.
7. **Test cuối.** Khi mọi luồng đã đạt: unit, IT, E2E và các cổng chất lượng đang bật. ADE chạy hết mọi bước
   rồi mới chia lỗi về từng luồng. Sửa xong thì chạy lại cả lượt.
8. **Bạn duyệt kết quả.** ADE chỉ commit ở máy, không push.

## Khi có vấn đề

| Chuyện xảy ra | ADE làm gì |
|---|---|
| Test contract lỗi | Cất code của luồng đó thành bản vá, trả file, đưa log về tranh luận. Luồng khác đi tiếp |
| Lỗi biên dịch trong lượt test chung | Cất code của luồng gây lỗi, chạy lại các luồng còn lại |
| Không rõ luồng nào gây lỗi | Chạy lại từng luồng một |
| Luồng bị trả về lần thứ 3 | Hỏi bạn, kèm log. Luồng khác vẫn chạy |
| Contract đổi sau khi đã khoá | Chỉ test lại các luồng dùng contract đó |
| Hai contract trái nhau | Chỉ mở lại các luồng liên quan |
| Đang code mới thấy cần thêm file | File rảnh thì cấp thêm. File bận thì cất code, nhả khoá, xếp hàng lại |
| Agent hỏng hoặc hết quota mọi model | Luồng đó hỏi bạn |
| Test cuối lỗi mà không do luồng nào | Chờ bạn quyết định ở cổng kết quả; không có cổng thì job thất bại |

Trả lời câu hỏi ngay tại luồng trong màn chi tiết, hoặc trong thread của luồng trên forum. Khi mọi luồng
còn lại đều đang chờ bạn, job nhả chỗ cho job khác.

## Worktree và commit

- Có `autoCreateWorktree` thì các luồng cùng thư mục đích dùng chung một worktree do ADE tạo. Luồng đạt được
  commit ở máy, chỉ gồm file của luồng đó; file bí mật bị bỏ qua.
- Không có worktree riêng thì ADE không commit và không cất code trong thư mục của bạn. Code lỗi nằm lại và
  file vẫn bị khoá cho tới khi luồng đó sửa xong.
- Bản vá nằm trong `~/.paseo/ade-flow-cache/<run id>/` và bị xoá cùng lượt chạy.

## Khởi động lại

Luồng đã đạt được giữ. Luồng đang dở làm lại bước hiện tại, và agent còn chạy từ trước được dừng trước. Lượt chạy dở dang
từ bản ADE cũ (chưa có luồng) bắt đầu lại từ bước cắt nhỏ.

## Cài đặt liên quan

| Cài đặt | Ý nghĩa |
|---|---|
| `maxDebateRounds` | Số vòng tranh luận tối đa của mỗi luồng, tính lại khi luồng quay về |
| `scalingMode`, `maxAutoConcurrency`, `maxConcurrentTasks` | Số agent làm cùng lúc trong một job |
| `specMode: off` | Không viết đặc tả chung |
| `verificationMode: antt`, `maxProofAttempts` | Chứng minh contract, xem `docs/formal-verification.md` |

Các con số cố định nằm trong `shared/flows.ts`: gom 2 đến 3 luồng một lượt test, trả về tối đa 2 lần.

## Dữ liệu và mã nguồn

- `run.flows`: trạng thái từng luồng, contract, lượt test, test cuối. `run.tasksPlan` và `run.executions` giữ
  một mục cho mỗi luồng.
- `run.timings`: thời gian cắt luồng, chờ duyệt và thời điểm bắt đầu code.
- `server/flows/schedule.ts` quyết định luồng nào được làm gì tiếp; `runner.ts` chạy các bước; `job.ts` nối với
  Paseo, git và AnTT.
