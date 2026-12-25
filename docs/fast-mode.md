# Chế độ chạy Nhanh

Đặt `speedMode` là `fast` để một job nhỏ xong trong khoảng 15 phút. Mặc định là
`standard`, tức luồng đầy đủ. 15 phút là mục tiêu, không phải cam kết: ADE không dừng
job khi quá giờ, và thời gian chờ người duyệt không tính vào đó.

## Khi nào dùng

- **Nên dùng**: job nhỏ, ít rủi ro, chia được thành vài task sửa các file khác nhau.
- **Không nên dùng**: việc cần chứng minh AnTT, việc khó đảo ngược (đổi dữ liệu, bảo
  mật), việc chưa rõ yêu cầu hoặc cần tranh luận nhiều vòng. Job lớn thì tách thành
  nhiều job trước.

## Cách chọn

Thứ tự ưu tiên: job, template, cấu hình dự án, rồi cài đặt chung.

| Nơi đặt | Cách đặt |
|---|---|
| Cài đặt chung | "Chế độ chạy" (`defaultSpeedMode`) |
| Dự án | "Chế độ chạy" trong cấu hình dự án (`execution.speedMode`) |
| Form tạo lượt chạy | Nút "Chế độ chạy". Form lấy giá trị ban đầu từ cài đặt chung và luôn gửi lựa chọn đang hiện, nên không theo cấu hình dự án |
| Thêm nhanh vào hàng đợi | Chọn mẫu có sẵn "Fast" (người dùng duyệt kế hoạch) |
| File job (JSON, CSV, Markdown), inbox | Trường `speed: fast` (hoặc `speedMode`) |
| Tool `ade_submit_job` | Tham số `speedMode: "fast"` |
| Template riêng, RPC `ade.jobs.submit` | `configOverrides.speedMode` |

## Khác gì so với Chuẩn

| | Chuẩn | Nhanh |
|---|---|---|
| Phản biện kế hoạch | Theo `maxDebateRounds` và `planFlow` | 1 vòng, luôn `classic` |
| Số task | Không giới hạn riêng | Tối đa 6, mỗi task khoảng 6 phút, không chia phần |
| Chạy song song | Theo cấu hình | Tối đa 6 task cùng lúc; giới hạn thấp hơn trong cấu hình (cố định hoặc tự động) vẫn được giữ |
| Worktree | Có thể mỗi task một worktree | Các task của cùng một đích dùng chung một worktree |
| Review | Từng phần và từng task | Một lần cho cả job, tối đa một lượt sửa |
| Cổng chất lượng (deslop, e2e) | Theo từng task | Chạy trong lần review chung |
| Kiểm chứng AnTT | Theo cấu hình | Tắt |

Nếu `autoCreateWorktree` bật mà không tạo được worktree chung (thử 3 tên nhánh), các task
báo lỗi. ADE không cho nhiều agent sửa thẳng vào thư mục làm việc của bạn như phương án
dự phòng của chế độ Chuẩn.

Cổng duyệt, model từng vai, chế độ đặc tả và việc tự tạo worktree giữ nguyên như cấu hình.

## Mỗi task sở hữu file của mình

Trong kế hoạch, mỗi task có danh sách `files`: file, thư mục (`dir/`) hoặc mẫu glob mà
chỉ task đó được sửa, tính từ thư mục đích. Test thuộc về task sở hữu phần code được test.

- Hai task có thể chạm cùng một file thì không chạy cùng lúc.
- Task không khai `files`, hoặc khai không đọc được (ghi chú, danh sách trong một dòng, số
  dòng), không chạy cùng lúc với task nào khác trong cùng thư mục,
  thư mục cha hoặc thư mục con.
- Nếu nhiều task cần chung kiểu dữ liệu hoặc chữ ký hàm, một task nhỏ viết phần đó
  trước, các task còn lại phụ thuộc vào nó.

## Review chung

Khi không còn task nào để chạy, với mỗi worktree ADE làm lần lượt:

1. Một reviewer đọc toàn bộ thay đổi, cùng lúc với các cổng chất lượng đang bật.
2. Task nào có lỗi thì executor của task đó sửa, các task sửa song song. Lỗi không thuộc
   task nào do một executor sửa sau cùng.
3. Reviewer xác nhận lại và các cổng chất lượng chạy lại.

Màn hình chi tiết hiện dòng "Review chung" với trạng thái hiện tại. Trong lúc này các
task đã "Hoàn thành" nhưng job vẫn ở bước Thực thi.

Hai đích nằm trong nhau (repo và một thư mục con) dùng chung cây thư mục thì review lần lượt.

Nếu `maxReviewCycles` là 0 thì chỉ chạy các cổng chất lượng và không sửa tự động. Job không
bao giờ tự được duyệt vì "đạt"; nếu cổng chất lượng báo lỗi thì xử lý như mục dưới đây.

## Khi vẫn còn vấn đề

- Job không được tự động duyệt.
- Có cổng kết quả: cổng liệt kê vấn đề và chờ người quyết định, không hết giờ.
- Không có cổng kết quả (`full_auto`): job thất bại.

Khi người duyệt yêu cầu sửa ở cổng kết quả, một executor sửa trong worktree chung, rồi
toàn bộ review chạy lại. Các task đã xong không chạy lại từ đầu.

## Khởi động lại

Task đã xong được giữ, task dang dở chạy lại, review chung bắt đầu lại từ đầu. Agent của
Paseo vẫn chạy khi ADE tắt, nên ADE ngắt các lượt còn dở trước khi đi tiếp.

## Giới hạn

- Các executor dùng chung một worktree nên có thể thấy code dang dở của nhau. ADE giao
  phần sở hữu file qua kế hoạch và prompt, không khoá file trên đĩa.
- Chỉ có một lượt sửa. Lỗi còn lại sau đó cần người quyết định.
- Job quá lớn vẫn chạy, nhưng dễ vượt 15 phút. Phần tóm tắt kế hoạch sẽ gợi ý cách tách.
- Test chậm của dự án vẫn chậm: đo trên các job cũ, khoảng một nửa thời gian của executor là
  chạy và chờ test.
