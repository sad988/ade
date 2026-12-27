# Một job chạy như thế nào

Mỗi job được cắt thành các **luồng nhỏ**. Mỗi luồng trả lời một câu hỏi, rồi tự đi hết đường của
nó: tranh luận, chốt contract, code, test contract. Luồng nào lỗi thì chỉ luồng đó quay lại.
Đây là cách chạy duy nhất.

```
yêu cầu → phân tích → cắt nhỏ ─────────────────────────┬─ L1: tranh luận → contract → AnTT → code ─┐
                                                       ├─ L2: …                                    ├─ gom 2–3 luồng test contract
                                                       └─ L3: …                                    ┘        │
                                           báo cáo kết quả ← test cuối, một lần ← mọi luồng đã đạt ←───────┘
```

## Các bước

1. **Phân tích và cắt nhỏ.** Proposer so tài liệu với code, ghi rõ phần đã đúng sẵn, rồi liệt kê
   luồng: câu hỏi, file, luồng cần có trước. Critic kiểm tra cách cắt một lần, Proposer sửa một lần.
   Proposer cũng nêu lệnh test của dự án, chấm độ khó từng luồng và số luồng nên chạy cùng lúc.
2. **Không có bước duyệt danh sách.** Câu nghiệp vụ chỉ bạn trả lời được thì ADE hỏi ngay tại luồng đó;
   các luồng khác vẫn chạy.
3. **Tranh luận.** Mọi luồng tranh luận cùng lúc. Luồng dựa trên contract của luồng khác chờ
   contract đó chốt rồi mới được phản biện. Hết số vòng theo độ khó mà
   chưa thống nhất thì luồng đó hỏi bạn.
4. **Contract.** Gồm câu trả lời, đầu vào, đầu ra, lỗi, quy tắc, danh sách file, code có sẵn phải dùng lại (`reuse`) và test cho từng quy
   tắc. Khi AnTT bật, tính chất của quy tắc phải được chứng minh trước khi khoá contract.
5. **Code.** Các luồng dùng chung một worktree. Luồng khoá file của mình cho tới khi test contract
   đạt; luồng khác cần file đó thì chờ.
6. **Test contract.** ADE tự chạy, agent không chạy. Có 2 hoặc 3 luồng code xong thì chạy chung;
   chỉ còn 1 luồng và không ai đang code thì chạy riêng. **Luật bắt buộc:** luồng chỉ test contract, bằng AnTT
   và unit test nhanh. ADE từ chối danh sách luồng hoặc contract có lệnh IT, E2E.
7. **Test cuối.** Khi mọi luồng đã đạt: unit, E2E và các cổng chất lượng đang bật. IT chỉ chạy khi job chọn. ADE chạy hết mọi bước
   rồi mới chia lỗi về từng luồng. Sửa xong thì chạy lại cả lượt.
8. **Kết quả.** Mọi thứ đạt thì ADE tự nhận, commit ở máy và báo tên nhánh cùng mã commit. Chưa đạt, hoặc sửa
   trùng file với job khác, thì ADE hỏi bạn: nhận, sửa thêm hay hủy. ADE không push.

## Bug vừa sửa tự thành testcase

Bạn không phải nhập gì. ADE ghi lại bug của từng luồng (`BUG-1`, `BUG-2`…) từ bốn nguồn: test contract lỗi, test cuối
lỗi, bạn yêu cầu sửa kết quả, và bug mà luồng được tạo ra để sửa.

1. Contract tiếp theo phải có unit test cho từng bug, nêu mã bug trong `covers`. Thiếu thì ADE trả lại một lần, sau đó Critic
   chặn.
2. Coder viết test dựng lại đúng tình huống đã lỗi, đặt trong bộ unit test bình thường của dự án. Không được xoá, bỏ qua hay làm yếu
   test có sẵn để cho qua.
3. Test được commit cùng code của luồng. Mỗi lần luồng làm lại, contract vẫn phải giữ test đó. Các job sau chạy nó trong
   unit test ở test cuối.

Bug không viết được unit test, hoặc thật ra không phải bug, thì contract ghi lý do trong `untestedBugs` để Critic kiểm tra. Lỗi biên dịch, lượt test treo
và lỗi AnTT không tính là bug. ADE không tự chạy lại test trên code cũ để xem nó có lỗi thật không; việc đó dựa vào Critic.

Danh sách bug kèm test nằm trong chi tiết luồng và báo cáo kết quả. Mã nguồn: `server/flows/judge.ts`.

## Tránh code thừa

- **Contract** chỉ được nêu thay đổi nhỏ nhất đủ trả lời câu hỏi, và phải ghi trong `reuse` code, helper test đã có. Mỗi hành vi một
  test, các ca giống nhau gộp vào một test có tham số, ưu tiên thêm vào file test cũ. Critic chặn phần viết lại, phần không ai yêu cầu và test trùng.
- **Helper test dùng chung** cho nhiều luồng nằm ở một luồng nền.
- **File phụ không vào commit:** mô hình AnTT (`<formalDir>/flows/`, kể cả mô hình job trước đã commit) và file mới trong `.artifacts/`.
  Khi giao kết quả, ADE chuyển chúng sang `$PASEO_HOME/ade-job-files/<job>/` và ghi đường dẫn trong báo cáo. File `.artifacts` đã
  có trong git vẫn commit như thường. AnTT vẫn chạy và vẫn chặn như trước.
- **Code còn dở trong submodule** không vào commit được thì báo cáo nêu tên, và worktree đó không được coi là đã xong.
- **Cổng deslop** (nếu bật) kiểm từng repo, xem [quality-gates.md](quality-gates.md).

Mã nguồn: `server/by-products.ts`.

## Điểm và luật từng vai

Mỗi luồng có một điểm (`server/payoff.ts`, `PAYOFF`), ADE tính từ dữ kiện đã ghi, không theo lời agent. Điểm không quyết định
đạt hay trượt, chỉ cho biết luồng đi thế nào. Mỗi vai nhận đúng luật tác động đến mình, ghi trong mục `## How this flow is scored`
ở prompt đầu (`scoreSection` trong `server/flows/prompts.ts`); các prompt sau không lặp lại.

| Vai | Luật được báo | Ghi chú |
|---|---|---|
| Proposer | Test contract đạt +40; mỗi lần quay lại tranh luận −10; mỗi lỗi có test giữ lại +2 (tối đa +10); mỗi lỗi không có test riêng −3; test cuối đạt +20; tính chất hình thức đã kiểm chứng +10 (chỉ khi formal) | Chỉ đạo của người không tính là lần quay lại |
| Critic | Mỗi lần quay lại tranh luận −10 | Không có điểm riêng. ADE ghi lại, chỉ để người xem: có đồng ý khi không nêu bằng chứng không, phản biện chặn có đổi contract không, reopen đúng hay sai |
| Coder | Test contract đạt +40; mỗi lần quay lại −10; mỗi file không thuộc contract nào −30; mỗi test có sẵn bị làm yếu −30; test cuối đạt +20; tính chất hình thức +10 (khi có tính chất) | Báo contractProblem hoặc needFiles khi cần, không giấu để giữ điểm. File lạ hoặc test bị làm yếu thì ADE hỏi người dù test xanh |

## Test IT là lựa chọn của job

Mặc định tắt. Bật khi tạo job: nút "Chạy test IT ở cuối job" trong các form, `integrationTests` của
`ade_submit_job`, cột `integrationTests` trong file job, hoặc trong mẫu. Bật thì IT chạy một lần ở test cuối.
Tắt thì ADE từ chối lệnh IT trong test cuối, và báo cáo kết quả ghi rõ IT không chạy.

`server/flows/workspace/test-kinds.ts` nhận ra IT và E2E theo lệnh và tên test. Script tự viết mà tên không lộ ra điều đó thì
dựa vào `kind` do Proposer khai và phần kiểm tra của Critic.

## ADE tự quyết định gì

Proposer chấm độ khó và khối lượng khi cắt luồng, Critic kiểm tra lại.

| Độ khó của luồng | Số vòng tranh luận |
|---|---|
| Thường | 2 |
| Khó | 4 |
| Rất khó | 6 |

Luồng bị trả về thì tự làm tiếp khi lỗi còn thay đổi. ADE hỏi bạn khi cùng một lỗi lặp lại 3 lần liền, hoặc sau 8 lần trả về.
Lượt test bị treo và chỉ đạo của bạn không tính vào 8 lần đó.

Số agent làm cùng lúc: Proposer chọn từ 1 đến 16 theo khối lượng, không nêu thì là 6.

Cố định cho mọi job, không có ô cài đặt:

- Mỗi job Git có worktree riêng; kết quả là nhánh và commit ở máy.
- Agent tự chủ trong phạm vi job, quyền trong phạm vi được duyệt tự động.
- Lệnh phá hủy bị chặn. Ngoại lệ là dọn cache, file build và tài liệu thừa trong worktree của chính job, và
  worktree của job đã hoàn thành, đã commit hết. ADE chỉ chặn được lệnh mà agent xin quyền; agent ở chế độ tự
  chủ ít khi xin, nên quy tắc này còn nằm trong chỉ dẫn của agent.
- Tài liệu đọc vào một job: tối đa 25 file, 12.000 ký tự mỗi file, 60.000 ký tự tổng.
- Hindsight và Graphify luôn dùng. Dự án chưa có thì ADE tạo trước khi chạy (`mem register`, `graphify update`);
  không tạo được thì ghi cảnh báo và job vẫn chạy.

## Khi có vấn đề

| Chuyện xảy ra | ADE làm gì |
|---|---|
| Test contract lỗi | Cất code của luồng đó thành bản vá, trả file, đưa log về tranh luận. Luồng khác đi tiếp |
| Lỗi biên dịch trong lượt test chung | Cất code của luồng gây lỗi, chạy lại các luồng còn lại |
| Không rõ luồng nào gây lỗi | Chạy lại từng luồng một |
| Luồng đã code giữ file mà luồng khác cần, trong khi luồng nó dựa vào chưa code | Cất code của nó, làm tiếp khi luồng kia code xong |
| Hai luồng cùng giữ một file | Luồng đang tranh luận hoặc chờ code không chặn luồng kia. Cùng chờ code thì một luồng làm trước |
| Bước chuẩn bị để lại merge chưa commit | Commit merge đó ở máy, rồi mới commit hoặc cất code của luồng |
| Cùng một lỗi lặp lại 3 lần, hoặc trả về quá 8 lần | Hỏi bạn, kèm log. Luồng khác vẫn chạy |
| Lệnh kiểm tra không có đầu ra và gần như không dùng CPU | Sau 5 phút thì ghi cảnh báo, sau 15 phút thì dừng lệnh và ghi rõ là treo. Lệnh cần chờ lâu hơn đặt `stallMinutes`. Chỉ có trên Linux |
| Coder chỉ vướng mô hình AnTT, vốn chỉ đọc | Ghi lại lưu ý, code đi tiếp, test contract quyết định |
| Mọi luồng đều chờ nhau | ADE cho một luồng đi trước. Sau 5 lần vẫn kẹt thì hỏi bạn |
| Job dừng vì lỗi | Bấm "Chạy tiếp" để làm tiếp từ chỗ dừng, giữ luồng đã đạt |
| Contract đổi sau khi đã khoá | Chỉ test lại các luồng dùng contract đó |
| Hai contract trái nhau | Chỉ mở lại các luồng liên quan |
| Đang code mới thấy cần thêm file | File rảnh thì cấp thêm. File bận thì cất code, nhả khoá, xếp hàng lại |
| Agent hỏng hoặc hết quota mọi model | Luồng đó hỏi bạn |
| Test cuối lỗi mà không do luồng nào | Hỏi bạn về kết quả |

## Chỉ đạo khi job đang chạy

Gửi chỉ đạo cho cả job hoặc cho một luồng ở khung "Chỉ đạo" trong màn chi tiết job (RPC `ade.runs.direct`). Mọi bước sau của các luồng liên quan đều đọc chỉ đạo, và
chỉ đạo đứng trên yêu cầu ban đầu, tài liệu và contract.

Chỉ đạo được làm ngay khi nhận, không chờ bước đang chạy và không chờ agent rảnh:

- **Cho một luồng:** ADE dừng bước luồng đó đang làm, cất code dở rồi cho làm lại. Đang test chung thì lượt test dừng, các luồng
  khác được test lại. Luồng đang hỏi thì nhận chỉ đạo làm câu trả lời.
- **Cho cả job:** một agent riêng đọc chỉ đạo ngay. Luồng nào đang làm trái thì dừng và làm lại, thiếu phần nào thì thêm luồng.
- **Yêu cầu chạy hoặc báo cáo** (ví dụ "chạy lại unit core-api và báo lỗi"): ADE dừng lượt test đang chạy, chạy đúng lệnh test cuối được
  yêu cầu rồi báo kết quả và nguyên nhân ngay dưới chỉ đạo.
- **Đang chạy test cuối:** chỉ dừng khi chỉ đạo làm đổi code hoặc cần chạy lệnh. Nếu code không đổi, test cuối chạy tiếp và giữ các bước đã đạt.
- **Đang cắt luồng:** dừng và cắt lại theo chỉ đạo.
- **Đang chờ bạn quyết định về kết quả:** thành yêu cầu sửa kết quả.

Câu hỏi của ADE gồm một câu ngắn, 2 đến 3 lựa chọn và một đề xuất kèm lý do. Căn cứ nằm ở phần chi tiết. Agent hỏi sai dạng
thì phải viết lại một lần.

Trả lời câu hỏi ngay tại luồng trong màn chi tiết, hoặc trong thread của luồng trên forum. Khi mọi luồng
còn lại đều đang chờ bạn, job nhả chỗ cho job khác.

## Worktree và commit

- Trong dự án Git, các luồng cùng thư mục đích dùng chung một worktree do ADE tạo. Luồng đạt được
  commit ở máy, chỉ gồm file của luồng đó; file bí mật bị bỏ qua.
- Dự án không dùng Git thì ADE không commit và không cất code trong thư mục của bạn. Code lỗi nằm lại và
  file vẫn bị khoá cho tới khi luồng đó sửa xong.
- Bản vá nằm trong `~/.paseo/ade-flow-cache/<run id>/` và bị xoá cùng lượt chạy.

## Khởi động lại

Tắt hoặc nạp lại plugin đúng cách không tính vào giới hạn số lần khởi động lại; chỉ lần bị ngắt đột ngột mới tính.

Luồng đã đạt được giữ. Luồng đang dở làm lại bước hiện tại, và agent còn chạy từ trước được dừng trước. Lượt chạy dở dang
từ bản ADE cũ (chưa có luồng) bắt đầu lại từ bước cắt nhỏ.

## Cài đặt liên quan

| Cài đặt | Ý nghĩa |
|---|---|
| `verificationMode: antt`, `maxProofAttempts` | Chứng minh contract, xem `docs/formal-verification.md` |

Các con số cố định nằm trong `shared/flows.ts`: độ khó, số luồng chạy cùng lúc, gom 2 đến 3 luồng một lượt test.

## Dữ liệu và mã nguồn

- `run.flows`: trạng thái từng luồng, contract, lượt test, test cuối. `run.tasksPlan` và `run.executions` giữ
  một mục cho mỗi luồng.
- `run.timings`: thời gian cắt luồng và thời điểm bắt đầu code.
- `server/flows/schedule.ts` quyết định luồng nào được làm gì tiếp; `runner.ts` chạy các bước; `job.ts` nối với
  Paseo, git và AnTT.
