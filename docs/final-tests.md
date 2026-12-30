# Test cuối chạy như thế nào

Test cuối chạy khi mọi luồng đã đạt. Cách chạy này lấy từ một đợt test thật: 569 case phân quyền, mỗi lượt đủ mất nhiều giờ.
Hầu hết case đỏ ở lượt đầu do bộ test dựng dữ liệu sai, không do code.

```
unit → mọi lượt mẫu → bộ E2E đủ 1 → bộ E2E đủ 2 → … → kết quả
              │ case đỏ: ghi vào danh sách test lại, chạy tiếp case sau
              ▼ (song song)
   agent tìm nguyên nhân theo nhóm
   ├─ bộ test sai   → sửa ngay, test vẫn chạy
   ├─ code sai      → tranh luận và khóa contract ngay, đợi hết bộ đang chạy mới ghi code
   └─ không do luồng nào → hỏi bạn khi xong
              ▼ hết một bộ đủ mà có luồng phải sửa
   áp bản sửa → chạy lại case đỏ → chạy các case chưa có kết quả
```

## Các quy tắc

1. **Mẫu trước.** Mẫu là lệnh đủ cộng tham số chọn vài case: mỗi tiêu chí một case được phép, một case bị chặn, và mọi case có cách
   dựng dữ liệu riêng. Mẫu cho thấy sớm nhiều loại lỗi khác nhau. Case đỏ trong mẫu không chặn bộ đủ, và bộ đủ không chạy lại case mẫu
   đã chạy. Bước hỏng cả lệnh (unit test đỏ, stack không lên) thì chưa chạy bộ đủ, vì kết quả sẽ không có nghĩa.
2. **Gặp case đỏ vẫn chạy tiếp.** Agent chia lỗi làm việc song song: đủ 3 case đỏ, hoặc sau 2 phút, hoặc hết lệnh thì bắt đầu, mỗi lúc
   một agent. Case đỏ sau có cùng thông báo (chỉ khác số) với case đã chia thì chỉ thêm vào danh sách test lại.
   - Luồng chỉ giữ bộ chạy test được sửa ngay, vì bộ chạy đã nạp vào bộ nhớ. ADE không bắt đầu lệnh mới khi bộ chạy đang sửa dở.
   - Code sản phẩm chỉ được ghi khi lệnh đang chạy kết thúc: stack test theo dõi thư mục code, đổi file là nó build lại và làm đỏ oan case
     đang chạy. Việc tranh luận, chứng minh và khóa contract vẫn làm trước.
   - Hết một bộ đủ thì áp bản sửa. Bộ chỉ chạy lại case đỏ mà vẫn đỏ thì không giữ chân bộ sau.
   - Chỉ dừng khi 10 case đỏ liên tiếp (`MAX_RED_IN_A_ROW`) hoặc lệnh tự dừng: nhiều khả năng cả hệ thống đang hỏng. ADE gửi SIGTERM và
     chờ tối đa 60 giây để lệnh trả lại dữ liệu, rồi mới tắt hẳn. Case đỏ in ra sau lúc đó không tính.
3. **Case đã đạt không chạy lại.** Kết quả đạt được giữ qua mọi vòng sửa, qua nạp lại plugin và khi có chỉ đạo mới. Mẫu và bộ đủ dùng
   chung kết quả. Lượt sau chỉ chạy các case đỏ, xanh hết thì chạy tiếp các case chưa có kết quả. Đổi lại, một case có thể đã đạt trên
   bản code cũ hơn bản cuối: bản sửa sau làm hỏng nó thì chỉ unit test hoặc case khác mới phát hiện được. Cần chắc hơn thì ra chỉ đạo chạy
   lại lệnh đủ theo tên. Bước không chọn được từng case (unit test, lệnh không có `caseArgs`) vẫn chạy lại cả lệnh khi code đổi.
4. **Bị ngắt thì chạy tiếp.** Nạp lại plugin hoặc có chỉ đạo mà code không đổi thì case đã đạt được giữ, chỉ chạy phần còn lại.
   Case đỏ cũng giữ kết quả và được chia lỗi tiếp, vì chạy lại trên cùng code không cho biết gì thêm. Nếu trước lúc bị ngắt đã có luồng
   quay về sửa thì case đỏ chạy lại.
   Lệnh không liệt kê case từ đầu thì phải chạy lại cả lệnh, vì không biết còn thiếu gì.
5. **Tách lỗi bộ test khỏi lỗi code.** Khi chia lỗi, agent ghi `fault: "test"` nếu code đúng contract còn test sai. Luồng giữ test đó
   chỉ được sửa file test, bộ chạy và dữ liệu test; đổi code thì bị trả về tranh luận. Sau đó test contract chạy lại và Critic soi lại,
   nên không thể làm yếu test để lấy màu xanh. Critic chỉ xét phần vừa sửa có làm mất phép kiểm nào không, không soi lại cả luồng. Quá 3 lần (`MAX_TEST_FAULTS`) thì luồng về tranh luận. Không chắc thì coi là lỗi code.
6. **Mọi case đỏ phải có chỗ.** Agent chia lỗi nêu mã case (`cases`), không phải chép dòng log. Case chưa có luồng nào nhận thì bị hỏi
   lại một lần, vẫn thiếu thì ghi vào phần chờ bạn xem. Lỗi có case đỏ do model của vai trò Đề xuất chẩn đoán, vì phải lần từ thông báo
   tới dòng code hoặc dữ liệu gây ra nó; các lỗi test cuối khác vẫn do Reviewer.
7. **Lỗi sản phẩm chưa có luồng nào giữ thì thành luồng mới.** Khi mục tiêu của job có việc sửa lỗi sản phẩm, agent chia lỗi mở luồng mới
   cho từng lỗi, từng repo, tối đa 4 luồng một lần. Nếu chỉ ghi lại thì case đó đỏ mãi và bộ đủ không bao giờ chạy hết. Việc mục tiêu
   cấm, cần người quyết định, hoặc chỉ sửa được ở code dùng chung thì vẫn ghi vào phần chờ bạn xem.
8. **Chờ chốt.** Case có kết quả mong đợi trái với luật đã chốt thì ghi `undecided` kèm hai phía mâu thuẫn. Nó không làm đỏ và không
   chặn các case khác. ADE không tự nhận job còn case chờ chốt, mà liệt kê để bạn quyết định. Case này chỉ chạy lại
   khi bạn ra chỉ đạo hoặc trả lời.

9. **Lỗi có từ trước job thì bỏ qua.** Lệnh đỏ được chạy lại trên code ngay trước commit đầu tiên của job, rồi so từng test hoặc từng dòng
   lint bị lỗi (`server/flows/whole-job/before-job.ts`). Lỗi có ở cả hai bên không tính cho luồng nào; chỉ còn lỗi như vậy thì bước được
   coi là đạt. Lỗi mới thì trả về luồng gây ra nó, agent chia lỗi được báo bỏ qua phần cũ. Kết quả ở code cũ được giữ, mỗi lệnh chỉ chạy
   một lần cho cả job. Các lỗi đã bỏ qua vẫn hiện trong chi tiết job và báo cáo kết quả.
   - Cùng một lỗi nghĩa là cùng tên test, hoặc cùng file và cùng thông báo lint. Test đã đỏ từ trước mà nay đỏ vì lý do khác vẫn là lỗi cũ.
   - Cây code cũ gồm cả submodule, mỗi submodule có cây riêng ở commit của nó; cây đó có `node_modules` riêng bằng hard link và bản chép của `.nuxt`, `.svelte-kit`. Lệnh trong submodule dùng cây của submodule đó.
   - Không so được thì mọi lỗi đều được tính, kèm lý do trong nhật ký: lệnh E2E và lệnh chọn từng case (cần cả hệ thống), code cũ không chạy được, hoặc job làm thẳng trong thư mục của bạn.

## Dòng kết quả của từng case

Lệnh in ra mỗi case một dòng, ở stdout hoặc stderr:

```
ADE-CASE planned 90
ADE-CASE passed 90
ADE-CASE failed 157 phát hành HĐBH: HTTP 400 997, người tạo chưa có cấp
ADE-CASE undecided 19 case cho Kế toán tạo bản chào, vai trò không có quyền tạo
```

- Biến môi trường `ADE_DONE_CASES` chứa mã các case đã có kết quả, cách nhau dấu phẩy. ADE đặt biến này khi chạy cả lệnh mà đã biết trước
  kết quả của vài case (từ mẫu). Bộ chạy vẫn in `planned` cho chúng nhưng không chạy; bộ chạy bỏ qua biến này thì chúng bị chạy lại.
- `planned` in cho mọi case được chọn, trước khi chạy case đầu tiên. Mã case không có khoảng trắng.
- Có dòng `failed`, hoặc case `planned` không có kết quả, thì bước đỏ dù mã thoát là 0.
- ADE chỉ đọc các dòng này ở bước E2E và bước có `caseArgs`. Unit test của chính bộ chạy cũng có thể in ra chúng.
- Lệnh không in dòng nào thì vẫn chạy như trước, chỉ có đạt hoặc lỗi cho cả lệnh.
- ADE giữ tối đa 3000 case mỗi lệnh. Lý do bị cắt ở 300 ký tự và không được chứa dữ liệu cá nhân.

| Trường của bước trong `checks.final` | Ý nghĩa |
|---|---|
| `caseArgs` | Tham số chọn case, có `{cases}`. Ví dụ `["--dong", "{cases}"]` hoặc `["-g", "{cases}"]` |
| `caseJoin` | Ký tự nối các mã, mặc định là dấu phẩy |
| `retryArgs` | Dùng khi lệnh tự nhớ được case đỏ nhưng không chọn được từng case |

## Bộ chạy case

Một luồng nền viết hoặc mở rộng bộ chạy, đặt trong thư mục `e2e` hoặc `e2e-<tên>`; mọi file trong đó được coi là test. Luồng này nhận
thêm các quy tắc sau trong prompt (`caseRunnerRules` trong `server/flows/prompts.ts`):

- Chọn được từng case. Case không dựng được là đỏ, kèm lỗi thật của hệ thống, không ghi là "lý do nghiệp vụ".
- Mỗi case tự dựng dữ liệu, kiểm lại giá trị hệ thống đo được trước khi chấm, và trả lại những gì đã đổi, kể cả khi lỗi hoặc bị SIGTERM.
- Bằng chứng ở mọi tầng case nêu (API, DB, giao diện), kèm một đối chứng chỉ khác đúng một điều kiện.
- Giữ phiên đăng nhập tới khi hết hạn, dùng lại trình duyệt, chờ theo điều kiện chứ không chờ cố định.
- Case đổi cấu hình dùng chung thì chạy lần lượt.

## Chạy thử lệnh test cuối

Lệnh test cuối được viết lúc chia luồng, còn bộ chạy do một luồng khác viết sau. Hai bên lệch nhau (`--goc-ma` và `--goc`, hoặc `--goc .`
trong khi bộ chạy đòi đường dẫn tuyệt đối) thì trước đây chỉ lộ ra ở test cuối, hỏng sau vài chục mili giây và mất cả một vòng.
Ba lớp chặn (`server/flows/workspace/final-commands.ts`):

1. Luồng giữ bộ chạy nhận nguyên văn các lệnh test cuối trong prompt. Lệnh là cố định, contract hay test từ chối lệnh là sai.
2. Khi test contract của luồng đó đạt, trước lúc Critic soi test, ADE chạy từng lệnh với `ADE_DRY_RUN=1`: cả lệnh, lệnh kèm `retryArgs`, và
   lệnh chọn một case. Bộ chạy đọc tham số, in các dòng `planned` rồi thoát 0, không dựng stack và không đổi gì. Lệnh nào bị từ chối thì
   luồng quay về ngay kèm đúng thông báo lỗi. Lệnh mẫu chỉ thử khi các luồng dựa vào bộ chạy đã code xong, vì case của mẫu có thể do chúng viết.
3. Ở test cuối, lệnh hỏng trước case đầu tiên thì ADE chạy thử lại. Chạy thử cũng hỏng thì lỗi thuộc luồng giữ bộ chạy, không cần agent chia lỗi.

Script mà lệnh gọi phải tự có chữ `ADE_DRY_RUN`. Không có thì ADE không chạy thử, vì lệnh sẽ chạy thật, và trả luồng về để thêm. Công cụ có
sẵn của dự án (Playwright, Cypress, script trong `package.json`) không phải làm việc này.

## Trình duyệt cho E2E

Dự án đã có bộ E2E (Playwright, Cypress, bộ chạy riêng) thì giữ nguyên công cụ và lệnh. Job cần E2E trên trình duyệt mà dự án chưa có thì
một luồng nền viết bộ chạy dùng `agent-browser --engine lightpanda` (`browserTestRules` trong `server/flows/prompts.ts`):

- Lightpanda nhẹ và nhanh nhưng không dựng CSS. Case về bố cục, màu sắc, phần tử bị che hoặc ẩn, và ảnh làm bằng chứng chạy bằng Chrome.
- Case đỏ trên Lightpanda được dựng lại và chạy thêm một lần bằng Chrome; kết quả của Chrome là kết quả của case.
- Máy không có `lightpanda` thì bộ chạy dùng Chrome cho mọi case và ghi rõ trong log.
- Bộ chạy tắt gửi dữ liệu sử dụng của Lightpanda (`LIGHTPANDA_DISABLE_TELEMETRY=true`).

Máy chạy ADE cần có `agent-browser`, `lightpanda` và Chrome trong `PATH`.

## Xem ở đâu

Chi tiết job hiện số case đã chạy, số đỏ, số chờ chốt và thời gian còn lại, tính theo tốc độ của chính lượt đó. Case đỏ và chờ chốt hiện
kèm lý do. `ade_job_status` và báo cáo kết quả có cùng số liệu.

Mã nguồn trong `server/flows/whole-job/`: `final-tests.ts` (thứ tự chạy), `before-job.ts` (tách lỗi có từ trước), `triage.ts` (chia lỗi song song), `cases.ts` (kết quả từng case),
`server/flows/workspace/final-commands.ts` chạy thử lệnh.
