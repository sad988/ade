# Một job chạy như thế nào

Mỗi job được cắt thành các **luồng nhỏ**. Mỗi luồng trả lời một câu hỏi, rồi tự đi hết đường của
nó: tranh luận, chốt contract, code, test contract, soi test. Luồng nào lỗi thì chỉ luồng đó quay lại.
Đây là cách chạy duy nhất.

```
yêu cầu → phân tích → cắt nhỏ ─┬─ L1: tranh luận → contract → AnTT → code ─┐
                               ├─ L2: …                                    ├─ gom 2–3 luồng → test contract → Critic soi test → commit
                               └─ L3: …                                    ┘
                               5 luồng đạt → unit sớm trên worktree tạm (ngoại lệ, không quyết định job xanh)
                 báo cáo kết quả ← test cuối, một lần ← mọi luồng đã đạt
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
5. **Code.** Các luồng dùng chung một worktree. Luồng giữ khoá file của mình cho tới khi Critic soi đạt và code được commit;
   luồng khác cần file đó thì chờ.
6. **Test contract.** ADE tự chạy, agent không chạy. Có 2 hoặc 3 luồng code xong thì chạy chung;
   chỉ còn 1 luồng và không ai đang code thì chạy riêng. **Luật bắt buộc:** luồng chỉ test contract, bằng AnTT
   và unit test nhanh. ADE từ chối danh sách luồng hoặc contract có lệnh IT, E2E. Luồng có test contract xanh
   chuyển sang soi test, chưa commit.
   Khi cổng deslop bật, ADE kiểm deslop các file của luồng trước khi chạy test contract (xem [quality-gates.md](quality-gates.md)). Chỉ lỗi mới của chính luồng được tính: lỗi nằm ngoài baseline, ở file luồng đã đổi và không dính code dở của luồng khác. Có lỗi thì coder của luồng sửa ngay, không qua Critic, tối đa 2 lần (`MAX_DESLOP_FIXES`); vẫn lỗi thì luồng về tranh luận. Lỗi deslop không tính là BUG.
7. **Critic soi test.** Mọi luồng có test, mọi độ khó. Critic đọc diff các file test của luồng cùng contract, rồi trả lời
   từng quy tắc và từng bug: test có đỏ nếu code làm sai điều đó không. Critic chỉ đọc, không sửa file, không chạy test.
   Chỉ chặn khi test không chứng minh được quy tắc hoặc bug; góp ý văn phong, đặt tên không chặn.
   Test yếu thì coder chỉ sửa test theo góp ý, tối đa 2 lần (`MAX_TEST_FIXES`), rồi chạy lại test contract và soi lại.
   Vẫn yếu, hoặc coder sửa ra ngoài file test, thì luồng về tranh luận, lý do ghi vào lịch sử, và không tính là BUG.
   Mỗi lần soi dùng một phiên Critic mới, tách khỏi phiên tranh luận, và ADE đưa sẵn nội dung hiện tại của các file test.
   Critic nói một file hoặc test không tồn tại mà ADE vừa đọc thấy thì bị hỏi lại một lần. Vẫn nói thế thì ADE bỏ mục đó:
   không sửa test, không trả luồng về, không trừ điểm. Mỗi lần nói sai được ghi theo model.
   Critic lỗi hoặc hết quota mọi model thì luồng hỏi bạn. Soi đạt thì luồng được commit và sang đạt.
8. **Test cuối.** Khi mọi luồng đã đạt: unit, E2E và các cổng chất lượng đang bật. IT chỉ chạy khi job chọn. Deslop chạy lại trên cả job, vì mỗi luồng đã được kiểm từ trước. ADE chạy hết mọi bước
   rồi mới chia lỗi về từng luồng; mỗi lỗi kèm một dòng log làm bằng chứng. Sửa xong thì chạy lại cả lượt.
   Test cuối vẫn chạy đủ, không được thay bằng lượt unit sớm.
   E2E dài có lượt mẫu; mọi mẫu chạy trước mọi bộ đủ. Có bước nào đỏ thì ADE vẫn chạy các mẫu nhưng chưa chạy bộ đủ.
   ADE theo dõi được từng case: case đỏ chạy lại trước rồi mới chạy đủ, bị ngắt thì chạy tiếp phần còn lại, bộ test sai thì chỉ sửa test.
   Xem [final-tests.md](final-tests.md).
9. **Kết quả.** Mọi thứ đạt thì ADE tự nhận, commit ở máy trên nhánh `{dự án}/{loại}/{tên việc}` rồi báo tên nhánh, mã commit
   và lệnh push để bạn chép. Chưa đạt, hoặc sửa trùng file với job khác, thì ADE hỏi bạn: nhận, sửa thêm hay hủy.
   ADE không tự push. Xem [continuous-mode.md](continuous-mode.md#delivery-conflicts-digest).

**Lệnh test và tên file test.** Proposer, Critic và coder thấy lệnh build và test của nhóm chứa luồng: cwd, argv chạy không qua shell, `testJoin` và cách thay `{tests}`. Nếu không có `testJoin` và đối số là đúng `{tests}` thì mỗi file test thành một đối số; còn lại các file được nối bằng `testJoin`, mặc định là dấu cách. Thêm lệnh test cuối kind unit. Lệnh chạy không có bộ chọn thì ghi chú `runs every test file`. File tên `_test.<ext>` hoặc `_tests.<ext>` đều là file test.

## Unit test sớm là ngoại lệ

Quy tắc chung là test đầy đủ một lần ở cuối. **Cứ thêm 5 luồng đạt** (`EARLY_UNIT_FLOWS`) thì ADE chạy sớm các bước unit
của test cuối trên worktree tạm, chứa đúng các commit đã đạt. Đây là ngoại lệ được người dùng duyệt.

- Chỉ chạy các bước chắc chắn là unit. IT, E2E và cổng chất lượng không chạy ở bước này; bước không xác định chắc là unit thì không chạy sớm.
- Không chặn luồng nào đang tranh luận, code hay test contract. Mỗi lúc chỉ một lượt; đang chạy mà đủ thêm luồng thì gộp vào lượt sau.
- Kết quả không làm job xanh. IT và E2E chỉ chạy ở test cuối, và test cuối vẫn chạy đủ.
- Lỗi mới được quy theo bằng chứng; nghi phạm là các luồng đạt kể từ lượt sớm trước. Luồng đó về tranh luận, luồng khác đi tiếp.
  Lỗi có từ trước job không quy cho luồng nào.
- Bỏ qua khi job dưới 5 luồng, dự án không dùng Git, hoặc checkpoint đã tắt. Mọi luồng đã đạt thì đi thẳng tới test cuối.
- Mỗi lệnh chạy trong repo chứa code của luồng, kể cả submodule: mỗi repo có cây tạm riêng ở đúng commit đã đạt, và lỗi được quy theo từng repo.
- Không tạo được worktree tạm (ví dụ thư viện phụ thuộc không cài được): ghi cảnh báo, bỏ qua lệnh liên quan kèm lý do, không trả luồng nào, job không hỏng. Submodule không thuộc trường hợp này.

## Quy lỗi có bằng chứng

Lỗi của test cuối hoặc unit sớm chỉ trả về luồng mà agent chỉ ra, và phải có bằng chứng là đúng một dòng nguyên văn trong log lỗi.
ADE đối chiếu với log đã đưa cho agent (bỏ mã màu, gộp khoảng trắng). Không khớp thì hỏi agent lại một lần.
Vẫn không khớp thì lỗi đó vào mục `open` của test cuối, và không trả luồng nào.

Nhiều luồng cùng một bằng chứng thì chỉ luồng gốc do agent chỉ ra bị trả về. Các luồng còn lại giữ đạt và được kiểm lại
ở lượt test cuối kế tiếp. Một lỗi có nhiều nguyên nhân thật thì mỗi luồng phải có bằng chứng riêng.

## Bug vừa sửa tự thành testcase

Bạn không phải nhập gì. ADE ghi lại bug của từng luồng (`BUG-1`, `BUG-2`…) từ **năm nguồn**: test contract lỗi, test cuối
lỗi, unit test sớm lỗi, bạn yêu cầu sửa kết quả, và bug mà luồng được tạo ra để sửa. Test yếu không tính là bug.

1. Contract tiếp theo phải có unit test cho từng bug, nêu mã bug trong `covers`. Thiếu thì ADE trả lại một lần, sau đó Critic
   chặn.
2. Coder viết test dựng lại đúng tình huống đã lỗi, đặt trong bộ unit test bình thường của dự án. Không được xoá, bỏ qua hay làm yếu
   test có sẵn để cho qua.
3. Test được commit cùng code của luồng. Mỗi lần luồng làm lại, contract vẫn phải giữ test đó. Các job sau chạy nó trong
   unit test ở test cuối.

Bug không viết được unit test, hoặc thật ra không phải bug, thì contract ghi lý do trong `untestedBugs` để Critic kiểm tra. Lỗi biên dịch, lượt test treo
và lỗi AnTT không tính là bug. Test phủ bug được ADE kiểm trên code cũ, xem mục dưới.

Danh sách bug kèm test nằm trong chi tiết luồng và báo cáo kết quả. Mã nguồn: `server/flows/workspace/judge.ts`.

## Test của bug phải đỏ trên code cũ

Với mỗi test có `covers` là một `BUG-…`, ADE chạy test đó trên **code cũ**, trong worktree tạm. Worktree của job không bị đụng tới.
Lệnh chạy trong repo chứa code của luồng, kể cả submodule. Test chỉ phủ quy tắc của tính năng mới không qua bước này.

Code cũ là:

- **Bug phát sinh trong job** (test contract, unit sớm hoặc test cuối lỗi): commit lúc bị trả về, cộng bản vá code lỗi vừa cất.
  ADE lưu bản này là `oldCode`.
- **Bug mà luồng được tạo ra để sửa:** commit trước khi luồng sửa.

Kết quả chạy trên code cũ (`oldRun`) là một trong ba:

- **Đỏ:** test lỗi đúng vì hành vi sai. Hợp lệ.
- **Xanh:** test không bắt được lỗi, nên là test yếu. Xử lý như test yếu ở trên: coder sửa test tối đa 2 lần, vẫn yếu thì về tranh luận.
  Không tính là BUG mới.
- **Không kết luận được:** ghi rõ lý do và không chặn luồng. Ví dụ: code cũ không biên dịch với test mới, thiếu hàm mới, lệnh treo,
  không tạo được worktree tạm, dự án không dùng Git, code và lệnh khác repo. Lỗi biên dịch không được coi là bằng chứng đỏ.
  Phần soi test của Critic vẫn quyết định.

Nếu đã có log đỏ của đúng test đó (`redLog`) thì dùng log đó, không chạy lại. Kết quả từng bug hiện trong chi tiết luồng và báo cáo kết quả.

## Kiểm reuse và phản biện chặn

Trước khi khoá contract, ADE kiểm hai việc. Kiểm `reuse` không dùng LLM.

- **`reuse` dạng `path#name`:** file phải có thật trong code và tên phải có trong file. Sai thì trả Proposer một lần, kèm đúng mục sai.
  Vẫn sai thì Critic chặn và contract không được khoá. File mà contract khác của job sẽ tạo được tính là có, để không chặn nhầm
  luồng dựa vào luồng nền. Mục không có `#name` chỉ kiểm file. Ngôn ngữ hoặc dạng tên ADE không đọc được thì chỉ ghi lưu ý, không chặn.
- **Mục `blocking` của Critic:** phải có một ca gồm đầu vào, kết quả sai và kết quả đúng. Lỗi không phải hành vi (thiếu file,
  trùng code có sẵn, trái chỉ đạo hoặc contract khác) thì chỉ đúng chỗ: đường dẫn, tên hoặc mã quy tắc.
  Thiếu thì hỏi Critic lại một lần. Vẫn thiếu thì mục đó thành góp ý không chặn, và được đếm để người xem.
  Ca hành vi được Proposer chấp nhận phải có test phủ ca đó (ghi `CASE-n` trong `covers`), hoặc lý do trong `declinedCases`.
  Bước kiểm tra cách cắt luồng không áp dụng quy tắc này.

## Báo trùng model và số liệu

- **Tự động tránh nhà cung cấp của vai kia:** Proposer và Critic mỗi vai chọn tay hoặc để tự động. Khi chỉ một vai chọn tay,
  vai tự động nhận model điểm cao nhất thuộc nhà cung cấp khác với nhà cung cấp thật của model vai kia. Khi cả hai tự động,
  Proposer chọn trước, Critic tránh nhà cung cấp của Proposer như trước.
- **Chọn tay được giữ nguyên:** khi cả hai chọn tay và dùng được, ADE giữ đúng hai lựa chọn, kể cả khi trùng nhà cung cấp hoặc model.
  ADE không đổi model chọn tay.
- **Model chọn tay không dùng được:** không có trên máy, hoặc hết quota, thì ADE báo một lần và coi vai đó là tự động.
  Model hết quota bị bỏ khỏi danh sách trước khi chọn.
- **Chỉ còn một nhà cung cấp:** khi chỉ một nhà cung cấp dùng được, hoặc các nhà khác đều hết quota, vai tự động vẫn nhận model
  tốt nhất của nhà đó, kể cả khi trùng với vai kia. Không chặn job.
- **Executor và Reviewer** không đổi cách chọn. `scoreModelForRole` và `PAYOFF` không đổi.
- **Màn cài đặt tính cùng quy tắc:** dòng báo trùng suy ra "Tự động" theo cùng quy tắc với lúc chạy, nên luôn nói đúng model job sẽ dùng.
- **Báo trùng:** khi Proposer và Critic dùng chung nhà cung cấp hoặc cùng model, màn cài đặt của dự án và báo cáo kết quả có một dòng báo.
  Hai vai đã khác nhau thì không có dòng báo. Việc chọn dự án nào dùng hai nhà cung cấp là của bạn.
- **Nút đổi Phản biện:** khi có dòng báo và còn model điểm cao nhất thuộc nhà cung cấp khác với Proposer thật, cạnh dòng báo có nút
  `Đổi Phản biện sang <id>`, ví dụ "Đổi Phản biện sang opencode/glm-5.4". Nút chỉ đổi lựa chọn trong form; bạn vẫn phải bấm lưu.
  Không có nhà cung cấp khác thì không hiện nút. Nút dùng được trên điện thoại như các nút khác, không có hộp thoại hay cài đặt mới.
- **Model thật đã dùng:** mỗi luồng lưu cặp nhà cung cấp/model đã trả lời cho từng vai, kể cả khi bị đổi vì hết quota.
- **Số liệu khi job kết thúc:** ADE ghi theo từng luồng: model của từng vai, độ khó, điểm, số lần trả về, số test yếu,
  số cờ bẻ luật, số dòng thay đổi của code và của test (tách riêng). Job cũ không có số liệu vẫn đọc được như thường.
- **Xem ở đâu:** màn cài đặt ADE có mục chỉ xem "Số liệu theo model", gộp theo vai, model và độ khó, luôn ghi số luồng đã đo.
  Nhóm có ít hơn `MIN_MODEL_FLOWS` luồng thì ghi thêm "chưa đủ dữ liệu".
- **Critic nói sai:** dòng của vai Phản biện có thêm tổng số lần model đó nói một file hoặc test không tồn tại trong khi nó có.
- **Cùng hay khác nhà cung cấp:** mục "Số liệu theo model" có phần "Đề xuất và Phản biện: cùng hay khác nhà cung cấp", gồm hai nhóm
  "Cùng nhà cung cấp" và "Khác nhà cung cấp", tách theo độ khó. Mỗi nhóm ghi số luồng đã đo, số lần trả về trung bình mỗi luồng,
  số test yếu trung bình mỗi luồng và điểm trung bình. Luồng thiếu model của một trong hai vai không vào nhóm nào.
  Luồng có bất kỳ cặp Proposer/Critic đã trả lời nào trùng nhà cung cấp thì vào "Cùng nhà cung cấp"; chỉ khi mọi cặp đều khác
  thì vào "Khác nhà cung cấp". Lý do: ADE không lưu ai ghép với ai, nên chỉ nhóm "khác" mới chắc chắn. Vai đổi nhà cung cấp
  giữa chừng vì hết quota thì mọi model đã ghi của vai đó đều được xét.
- **Không dùng để chấm:** độ gọn của diff không vào điểm, không dùng để tự chọn model, không sửa `scoreModelForRole`,
  không đưa vào prompt của agent. Phần "cùng hay khác nhà cung cấp" cũng chỉ để xem.

## Tránh code thừa

- **Contract** chỉ được nêu thay đổi nhỏ nhất đủ trả lời câu hỏi, và phải ghi trong `reuse` code, helper test đã có. Mỗi hành vi một
  test, các ca giống nhau gộp vào một test có tham số, ưu tiên thêm vào file test cũ. Critic chặn phần viết lại, phần không ai yêu cầu và test trùng.
- **Helper test dùng chung** cho nhiều luồng nằm ở một luồng nền.
- **File phụ không vào commit:** mô hình AnTT (`<formalDir>/flows/`, kể cả mô hình job trước đã commit) và file mới trong `.artifacts/`.
  Khi giao kết quả, ADE chuyển chúng sang `$PASEO_HOME/ade-job-files/<job>/` và ghi đường dẫn trong báo cáo. File `.artifacts` đã
  có trong git vẫn commit như thường. AnTT vẫn chạy và vẫn chặn như trước.
- **Code còn dở trong submodule** được commit trong chính submodule đó, trên nhánh của nó. Commit bị từ chối (ví dụ do hook) thì
  báo cáo nêu lý do, và worktree đó không được coi là đã xong.
- **Cổng deslop** (nếu bật) kiểm từng repo, trước khi mỗi luồng đạt và lại cả job ở cuối, xem [quality-gates.md](quality-gates.md).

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

- Mỗi job Git có worktree riêng; kết quả là nhánh và commit ở máy, luôn có trong dự án chính, kể cả nhánh của submodule.
- Agent tự chủ trong phạm vi job, quyền trong phạm vi được duyệt tự động.
- Lệnh phá hủy bị chặn. Ngoại lệ là dọn cache, file build và tài liệu thừa trong worktree của chính job, và
  worktree của job đã hoàn thành, đã commit hết. ADE chỉ chặn được lệnh mà agent xin quyền; agent ở chế độ tự
  chủ ít khi xin, nên quy tắc này còn nằm trong chỉ dẫn của agent.
- Tài liệu đọc vào một job: tối đa 25 file, 12.000 ký tự mỗi file, 60.000 ký tự tổng.
- Hindsight và Graphify luôn dùng. Dự án chưa có thì ADE tạo trước khi chạy (`mem register`, `graphify update`);
  không tạo được thì ghi cảnh báo và job vẫn chạy. Khi code của job đã vào dự án (sau merge), ADE tự cập nhật đồ thị,
  chỉ đọc file mới thêm, sửa, xóa.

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
| Test cuối lỗi vì bộ test sai, code đúng | Luồng giữ test đó chỉ sửa test, tối đa 3 lần (`MAX_TEST_FAULTS`), rồi chạy test contract và Critic soi lại. Không tranh luận, không tính là BUG, không trừ điểm |
| Có case đỏ | Chạy tiếp; agent chia lỗi song song. Bộ chạy test được sửa ngay, code sản phẩm đợi hết lệnh đang chạy |
| 10 case đỏ liên tiếp (`MAX_RED_IN_A_ROW`) | Dừng nhẹ để lệnh tự dọn, rồi chia lỗi. Phần chưa chạy sẽ chạy ở lượt sau |
| Case có kết quả mong đợi trái luật đã chốt | Ghi "chờ chốt", không làm đỏ. Job xanh vẫn hỏi bạn trước khi nhận |
| Test cuối bị ngắt (nạp lại plugin, chỉ đạo) mà code không đổi | Giữ case đã đạt, chạy tiếp phần còn lại |
| Test yếu | Coder chỉ sửa test theo góp ý, tối đa 2 lần, mỗi lần chạy lại test contract và soi lại. Critic được xem góp ý lần trước (`weakSeen`). Vẫn yếu, hoặc coder sửa ra ngoài file test: luồng về tranh luận, không tính là BUG. Cùng các quy tắc còn yếu đến lần trả về thứ 2 (`MAX_SAME_WEAK`): hỏi bạn. ADE so theo mã quy tắc, không theo câu chữ của Critic |
| Critic nói file hoặc test không tồn tại, nhưng có | Hỏi lại một lần rồi bỏ mục đó. Không trả luồng, không trừ điểm; ghi vào `falseClaims` theo model |
| Deslop lỗi mới của luồng | Coder của luồng sửa ngay, không qua Critic, tối đa 2 lần (`MAX_DESLOP_FIXES`); vẫn lỗi thì luồng về tranh luận. Không tính là BUG |
| Quy lỗi thiếu bằng chứng | Hỏi agent lại một lần. Vẫn thiếu thì lỗi đó vào `open`, không trả luồng nào |
| Nhiều luồng cùng bằng chứng | Chỉ luồng gốc do agent chỉ ra bị trả. Luồng còn lại giữ đạt, được kiểm lại ở test cuối kế tiếp |
| Unit sớm lỗi | Quy lỗi mới theo bằng chứng; nghi phạm là luồng đạt từ lượt sớm trước. Luồng đó về tranh luận, luồng khác đi tiếp. Test cuối vẫn chạy đủ |
| Lỗi có từ trước job | Không quy cho luồng nào; chỉ lỗi mới mới bị quy |
| Không tạo được worktree tạm | Ví dụ thư viện phụ thuộc: ghi cảnh báo, bỏ qua lệnh liên quan kèm lý do. Không trả luồng nào, job không hỏng. Submodule không thuộc trường hợp này |
| Test bug xanh trên code cũ | Test yếu: coder sửa test tối đa 2 lần, vẫn xanh thì về tranh luận. Không tính là BUG |
| Không kết luận được đỏ hay xanh | Ghi lý do ở luồng, không chặn. Critic soi test vẫn quyết định |
| Ca lỗi thiếu hoặc `reuse` sai | Hỏi Critic lại một lần rồi hạ thành góp ý (ca lỗi); `reuse` sai thì trả Proposer một lần, vẫn sai thì chặn contract |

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
- Worktree tạm của unit sớm nằm trong thư mục bản vá của lượt chạy, và bị xoá khi xong, khi hủy và sau khi khởi động lại.
  Worktree của job không bao giờ bị đụng tới.
- Dự án không dùng Git thì ADE không commit và không cất code trong thư mục của bạn. Code lỗi nằm lại và
  file vẫn bị khoá cho tới khi luồng đó sửa xong.
- Bản vá nằm trong `~/.paseo/ade-flow-cache/<run id>/` và bị xoá cùng lượt chạy.

## Khởi động lại

Tắt hoặc nạp lại plugin đúng cách không tính vào giới hạn số lần khởi động lại; chỉ lần bị ngắt đột ngột mới tính.

Luồng đã đạt được giữ. Luồng đang dở làm lại bước hiện tại, và agent còn chạy từ trước được dừng trước. Lượt chạy dở dang
từ bản ADE cũ (chưa có luồng) bắt đầu lại từ bước cắt nhỏ.

- Luồng đang được soi thì soi lại từ đầu, không code lại và không chạy lại test.
- Nếu code đã commit nhưng chưa kịp ghi là đạt, thì không commit lần hai.
- Lượt unit sớm dở dang được chạy lại.
- Test cuối dở dang chạy tiếp từ chỗ dừng khi mọi luồng vẫn đạt; có luồng phải làm lại thì chạy lại từ đầu.
- Worktree tạm còn sót lại được dọn khi khởi động.
- Lượt kiểm code cũ dở dang được chạy lại.

## ADE tự cải tiến sau mỗi job

Khi một job kết thúc, ADE làm bốn việc, không cần ai duyệt. Mục tiêu: nhanh hơn, ít làm lại hơn, ít sai hơn ở mọi dự án.

1. **Đo.** Tính bằng code từ dữ liệu của job, không nhờ agent. Bốn số, đều chia theo số luồng và càng thấp càng tốt: phút làm việc
   (không tính lúc chờ bạn, chờ test cuối hay lúc máy dừng), tỷ lệ luồng có test yếu, số lần trả về vì contract, số lần trả về từ test cuối.
2. **Đọc.** Một agent ở chế độ chỉ đọc xem số liệu, diễn biến các luồng, file ghi của job và code ADE để tìm nguyên nhân. Nó chỉ được đọc
   thư mục ADE và `~/.paseo/ade-runs`. Job chạy trơn và job sửa chính ADE thì không đọc. Đọc lỗi thì thử lại sau job kế tiếp, tối đa 3 lần.
   Agent gọi lệnh shell thì bị từ chối, và có CLI (Antigravity) kết thúc lượt ngay khi bị từ chối; ADE nhắc nó đọc tiếp trong cùng phiên, tối đa 4 lần.
3. **Bài học.** Một câu nhắc thêm vào prompt của Proposer hoặc coder ở mọi dự án, dùng ngay từ job kế tiếp. Bài học không được nêu tên dự án
   và không được nới lỏng luật nào. Critic không nhận bài học, vì Critic dễ tính hơn cũng làm số liệu đẹp lên. Mỗi số chỉ thử một
   bài học một lúc; sau 3 job và 20 luồng, số đó giảm ít nhất 10% so với 5 job trước thì giữ, không thì gỡ. Tăng quá 50% hoặc test cuối lỗi
   nhiều hơn hẳn thì gỡ sớm. Tối đa 10 bài học cùng lúc. Job đang chạy giữ nguyên các bài học nó nhận lúc bắt đầu.
4. **Sửa code ADE.** Điểm yếu mà câu nhắc không chữa được thì được ghi lại. Khi 2 job cùng cho thấy một điểm yếu, ADE tự tạo job trên repo
   của nó, mỗi lúc một job, ưu tiên thấp nhất. Kết quả là một nhánh ở máy; gộp, push và nạp lại plugin là việc của bạn. Có 3 nhánh chưa
   gộp thì ADE dừng tạo thêm.

Vài job đầu chưa nói lên nhiều: các job khác nhau về độ khó, nên một bài học có thể được giữ hoặc bị gỡ do ngẫu nhiên.

Xem ở nút **Cải tiến ADE** trên danh sách việc; gỡ một bài học cũng ở đó. Tắt bằng `autoImprove` trong cài đặt: ADE vẫn đo, nhưng không đọc,
không nhắc bài học và không tạo job. Mã dự án trong màn này lấy từ cấu hình dự án, để trống thì ADE đặt theo tên.
Dữ liệu ở `~/.paseo/ade-improve.json`; code ở `server/improve/`.

## Cài đặt liên quan

| Cài đặt | Ý nghĩa |
|---|---|
| `verificationMode: antt`, `maxProofAttempts` | Chứng minh contract, xem `docs/formal-verification.md` |
| `autoImprove` | ADE tự cải tiến sau mỗi job, mặc định bật |

Các con số cố định nằm trong `shared/flows.ts`: độ khó, số luồng chạy cùng lúc, gom 2 đến 3 luồng một lượt test,
số lần sửa test yếu (`MAX_TEST_FIXES`), số lần sửa lỗi deslop của luồng (`MAX_DESLOP_FIXES`), số lần trả về vì cùng các quy tắc có test yếu (`MAX_SAME_WEAK`), số luồng đạt để chạy unit sớm (`EARLY_UNIT_FLOWS`).

## Dữ liệu và mã nguồn

- `run.flows`: trạng thái từng luồng, contract, lượt test, test cuối. `run.tasksPlan` và `run.executions` giữ
  một mục cho mỗi luồng.
- Để đếm được: mỗi lần trả về nằm trong `sendBacks` của luồng (lý do, `counts`); số test yếu bị bắt là `weakCaught`;
  mỗi câu trả lời của Critic nói sai là không có file hoặc test nằm trong `falseClaims` (model, các mục);
  số lần sửa test là `testFixes`; mỗi lượt test cuối nằm trong `finalRounds` (luồng bị trả); mỗi lượt unit sớm nằm trong `earlyTests`
  (kết quả, luồng bị trả, ghi chú).
- `run.timings`: thời gian cắt luồng và thời điểm bắt đầu code.
- Trường mới (luồng cũ vẫn đọc được; giá trị mặc định là rỗng, nghĩa là chưa có số liệu): `bugs[].oldCode`, `bugs[].oldRun`,
  `bugs[].redLog`; `contract.declinedCases`; `cases`, `softened`, `models`, `measure`, `deslop` (`fixes`, `findings`) của luồng.
- `server/flows/schedule.ts` quyết định luồng nào được làm gì tiếp; `runner.ts` chạy các bước; `job.ts` nối với
  Paseo, git và AnTT.
