# Gói runtime demo — Cá Tỏ BookStore

Gói này chỉ chạy storefront hư cấu ở chế độ đọc `fixture` trên loopback. Không dùng nó cho staging dữ liệu thật hoặc production. Không chạy database, migrations, seed hay các bộ kiểm thử bảo mật trong quy trình đóng gói hoặc khởi chạy demo.

## Build và lưu gói

Dùng workspace sạch, dùng riêng trên Linux đích (mốc kiểm chứng: Ubuntu 24.04 x64), Node `24.19.0`, pnpm `11.7.0`. Không đưa dotenv hoặc cấu hình có bí mật vào workspace build. Dùng đúng lockfile và cấu hình workspace đã review. Không sử dụng bản build từ máy, hệ điều hành hoặc commit khác.

```sh
pnpm install --frozen-lockfile
DATA_SOURCE=fixture pnpm build
DATA_SOURCE=fixture node scripts/package-staging-demo.mjs --output-dir /absolute/path/to/new-owned-output
```

Gói mang bản dựng Next.js thông thường, JavaScript của launcher và chính sách được biên dịch từ cùng nguồn, tài nguyên tĩnh và cây dependency production dành cho môi trường đích. pnpm, tsx và TypeScript dùng ở bước chuẩn bị, không phải ở runtime. Các thư viện native phụ thuộc vào hệ điều hành và kiến trúc đã kiểm chứng; không khẳng định gói chạy trên nền tảng khác. Gói không chứng minh hỗ trợ database hoặc khả năng tái tạo từng byte.

## Khởi chạy từ thư mục đã giải nén

Trước khi dùng gói, xác minh SHA-256 của archive bằng receipt nhận qua kênh tin cậy; đối chiếu commit, tree, build ID và đích runtime. Chỉ giải nén vào thư mục mới do mình sở hữu. Không giải nén đè lên bản đang chạy. Kiểm tra inventory, hash và đích symlink; không chạy gói có tệp bị sửa, link hỏng, link thoát gói hoặc tệp ngoài inventory.

Điểm vào được hỗ trợ là `node scripts/start-release.js staging-demo`. Trong shell POSIX sạch, từ thư mục gói:

```sh
unset DATABASE_URL TEST_DATABASE_URL BOOKSTORE_LOCAL_DB_READS NODE_OPTIONS NODE_PATH
DATA_SOURCE=fixture node scripts/start-release.js staging-demo
```

Dùng binary Node đã kiểm chứng, PATH tối thiểu và môi trường tiến trình cha do người vận hành kiểm soát. Không kế thừa preload, cấu hình riêng của Next hay bí mật từ shell khác. Việc lọc môi trường của tiến trình con không thể đảo ngược mã đã được preload trong tiến trình cha. Không tự đặt intent mặc định; `staging-real` và `production-real` luôn bị từ chối. Cổng mặc định `3001`, host duy nhất `127.0.0.1`; `--port=3002` là ví dụ cổng thay thế hợp lệ nếu còn trống. Không dùng `3000`.

## Kiểm tra và dừng

- Kiểm tra cổng lắng nghe và tiến trình thuộc lần chạy mình tạo. Kiểm tra cổng trước spawn không giữ chỗ; không dừng tiến trình khác chỉ vì trùng cổng.
- Dùng yêu cầu GET có giới hạn thời gian tới `/catalog`. Cần document HTTP 200, thương hiệu **Cá Tỏ BookStore**, sách fixture đúng và thông báo minh họa/không mở bán. Kiểm tra thêm product/series không tồn tại trả 404 và các tài nguyên CSS, JavaScript và font tải được. Liveness hoặc manifest hợp lệ không chứng minh catalog readiness.
- Cấu hình launcher sai dẫn tới exit khác 0 trước spawn, không sinh HTTP 500. Điểm vào tương thích vẫn có lỗi request-time 500; giao diện khôi phục ban đầu trên đường dẫn đã kiểm chứng cần JavaScript.
- Giữ launcher foreground. Gửi SIGINT hoặc SIGTERM cho launcher do mình sở hữu, chờ nó trả exit code, xác minh Next đã thoát và cổng được nhả. Không dùng lệnh dừng theo tên tiến trình hoặc theo cổng mà chưa xác minh quyền sở hữu.

## Ranh giới triển khai

Lệnh đóng gói và smoke không triển khai dịch vụ. `pnpm start` trong checkout vẫn bỏ qua launcher. Một quy trình triển khai được duyệt sau này phải ghim lệnh Node, intent và môi trường trên làm điểm vào duy nhất được hỗ trợ; không thể ngăn người có quyền chạy lệnh tùy ý gọi trực tiếp Next. Trước khi mở truy cập cần phê duyệt riêng cho chủ sở hữu dịch vụ, artifact, chính sách mạng/TLS, giám sát, log đã loại bí mật, và diễn tập rollback về gói bất biến đã đối chiếu digest. Kiểm thử thiết bị thật và công nghệ hỗ trợ vẫn còn thiếu.
