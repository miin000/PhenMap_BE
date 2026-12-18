# WebGIS – Tài liệu API & Web cho AI Agent

Phiên bản 1.0 | 09/12/2026 | Nguồn: Kiến trúc v1.0, 3.3 v1.1, 3.4 v1.0, đề cương NCKH 2026-2027

Tài liệu này là "hợp đồng làm việc" giữa nhóm và AI agent (Claude Code, Cursor…) khi triển khai Backend API (NestJS) và Web (Next.js + MapLibre). Agent phải đi đúng 9 bước ở Mục 2, không nhảy cóc.

## 1. Bối cảnh & nguồn chân lý

**Hệ thống:** WebGIS quản lý CSVC và tiếp nhận/xử lý báo cáo sự cố khuôn viên Phenikaa; bản đồ 2D và 2.5D (tòa A9, A10 là mục tiêu 2.5D chính).

**Thứ tự ưu tiên khi tài liệu mâu thuẫn:** (1) Kiến trúc v1.0 → (2) 3.3 / 3.4 → (3) đề cương NCKH → (4) suy luận của agent (phải ghi vào Assumptions và hỏi lại).

### 1.1. Stack chốt cho MVP

| Thành phần | Công nghệ |
| --- | --- |
| Backend | NestJS Modular Monolith (REST; gRPC chỉ khi tách service) |
| CSDL | **PostgreSQL trên Neon (managed, không chạy local)** + extension PostGIS (và pgRouting ở Phase 2), schema + DB role riêng mỗi module |
| Vector tile | **Martin** (read-only role). Đề cương ghi pg_tileserv/GeoServer – dùng Martin theo Kiến trúc v1.0 |
| Cache | Redis (cache-aside, rate limit, leaderboard) – không phải nguồn chuẩn |
| Event | RabbitMQ + Outbox/Inbox, retry, DLQ |
| File | MinIO/S3: bucket quarantine (ảnh gốc, private) + processed |
| Web | Next.js (TypeScript, Tailwind) + MapLibre GL JS (fill-extrusion cho 2.5D) |
| Mobile | Flutter (ngoài phạm vi tài liệu này, dùng chung API) |
| Triển khai | Docker Compose cho api, web, Martin, Redis, RabbitMQ, MinIO – **không có container PostgreSQL**, DB là Neon. Không Kubernetes ở MVP |

### 1.2. Module backend (MVP)

Identity, Facility/Map, Report/Assignment, Moderation, Media, Notification, Audit. **Phase 2:** Status, Routing, Gamification, Dashboard.

### 1.3. Quy tắc bất biến (agent không được vi phạm)

1. Mỗi module sở hữu schema riêng; **cấm cross-schema JOIN** và cấm import repository của module khác. Chỉ tham chiếu bằng ID, giao tiếp qua service interface hoặc event.
2. Report sở hữu vòng đời báo cáo; Moderation sở hữu trạng thái kiểm duyệt và **không ghi vào DB của Report** – phát event để Report tự cập nhật.
3. Ghi dữ liệu + ghi outbox trong **cùng transaction**. Consumer dùng Inbox (event_id) để idempotent.
4. Redis không là nguồn dữ liệu duy nhất; mọi dữ liệu quan trọng phục hồi được từ PostgreSQL.
5. Ảnh gốc không bao giờ public; chỉ ảnh đã làm mờ mới phân phối qua signed URL ngắn hạn.
6. Mọi service tự xác minh JWT và kiểm tra RBAC; Gateway không phải ranh giới bảo mật duy nhất.
7. Không bịa số liệu hiệu năng; số SLA lấy từ bảng 3.4 (Mục 3.7).
8. Tọa độ lưu SRID 4326; đo khoảng cách dùng `geography` hoặc EPSG:32648.
9. CSDL là Neon: không thêm service PostgreSQL vào Docker Compose; mọi kết nối lấy từ biến môi trường, không commit connection string (xem Mục 1.4).

### 1.4. Lưu ý khi dùng Neon

- **Hai connection string:** `DATABASE_URL_DIRECT` (không pooler) cho migration, `CREATE EXTENSION`, Martin và các tác vụ cần session; `DATABASE_URL_POOLED` (host có `-pooler`) cho NestJS API khi chạy nhiều kết nối. Cả hai bắt buộc `sslmode=require`.
- **Extension:** migration đầu tiên chạy `CREATE EXTENSION IF NOT EXISTS postgis;`. Agent phải kiểm tra phiên bản PostGIS và việc Neon có hỗ trợ `pgrouting` cho Phase 2 trước khi thiết kế Routing.
- **Schema và role:** tạo schema theo module (`facility`, `report`, `moderation`, …) và role riêng bằng SQL migration; role cho Martin chỉ có `USAGE` + `SELECT` trên schema `facility`. Role do migration tạo cần quản lý mật khẩu qua secret, không hardcode.
- **Cold start:** compute của Neon có thể tự tạm dừng khi rảnh; client cần retry kết nối có giới hạn và timeout hợp lý, health check không được coi lần chờ đầu là lỗi vĩnh viễn.
- **Môi trường:** dùng Neon branch cho dev/test (mỗi nhánh có connection string riêng); không chạy test phá hủy trên branch production.
- **Sao lưu:** dựa vào cơ chế point-in-time/restore của Neon theo gói đang dùng, vẫn phải kiểm tra phục hồi định kỳ; giới hạn dung lượng và compute phụ thuộc gói, agent không tự giả định.
- **Latency:** DB nằm từ xa nên tránh N+1, gộp truy vấn, đặt cache-aside cho chi tiết CSVC và cho tile/metadata; đo p95 thật trước khi tối ưu.

## 2. Quy trình 9 bước cho AI Agent

Mỗi bước có **đầu vào → việc phải làm → đầu ra (artifact) → cổng chặn (gate)**. Agent chỉ sang bước sau khi qua gate.

### Bước 1 – Understand Requirements (Phân tích yêu cầu)

- **Làm:** đọc nhiệm vụ + các Mục 1, 3, 4 của tài liệu này; liệt kê actor, use case, điều kiện nghiệp vụ, tiêu chí chấp nhận.
- **Đầu ra:** `docs/agent/01-requirements.md` gồm: User story (As a… I want… so that…), Acceptance Criteria dạng Given/When/Then, Assumptions, Open Questions.
- **Gate:** mọi mơ hồ đã được ghi vào Open Questions; nếu ảnh hưởng thiết kế lớn thì **dừng và hỏi người dùng**.
- **Cấm:** bắt đầu viết code; tự quyết giá trị SLA/ngưỡng chưa có trong tài liệu.

### Bước 2 – Explore Codebase (Khám phá cấu trúc dự án)

- **Làm:** xem cây thư mục, `package.json`, cấu hình lint/test, migrations hiện có, module liên quan, quy ước đặt tên, cách xử lý lỗi, mẫu controller/service/repository có sẵn.
- **Đầu ra:** `docs/agent/02-codebase-notes.md`: file sẽ sửa/tạo, pattern đang dùng, lệnh chạy build/lint/test, rủi ro va chạm.
- **Gate:** agent trả lời được "đặt code mới ở đâu và theo pattern nào".
- **Cấm:** tạo cấu trúc mới khi đã có pattern tương đương.

### Bước 3 – Plan Implementation (Lập kế hoạch triển khai)

- **Làm:** chia việc thành tác vụ nhỏ (≤ 1 PR/tác vụ), xác định thứ tự, phụ thuộc, migration, biến môi trường, dữ liệu seed, kế hoạch test.
- **Đầu ra:** `docs/agent/03-plan.md` – checklist đánh số, mỗi dòng gồm file chạm tới + cách kiểm chứng.
- **Gate:** kế hoạch đã được người dùng xác nhận khi nhiệm vụ lớn (> 10 file hoặc đụng schema/event).

### Bước 4 – Design Solution (Thiết kế giải pháp)

- **Làm:** thiết kế contract trước code:
  - API: endpoint, request/response schema, mã lỗi, phân quyền, phân trang (xem Mục 3, 4).
  - Dữ liệu: bảng/cột, index (GiST cho geometry), migration có rollback.
  - Event: tên `aggregate.action`, envelope, producer/consumer (Mục 3.5).
  - UI: cây component, state, luồng gọi API, trạng thái loading/empty/error.
- **Đầu ra:** `docs/agent/04-design.md` + file OpenAPI (`openapi/*.yaml`) cập nhật.
- **Gate:** contract khớp quy tắc bất biến; không có chỗ nào module A đọc bảng module B.

### Bước 5 – Implement Code (Viết code)

- **Làm:** triển khai theo kế hoạch, từng tác vụ một; commit nhỏ, thông điệp theo Conventional Commits (`feat(map): …`).
- **Quy ước:** TypeScript strict; DTO validate bằng class-validator/zod; không `any` trừ khi có chú thích; không hardcode secret; log có `correlation_id`; lỗi trả theo Mục 3.6.
- **Mỗi module:** `domain/`, `application/`, `infrastructure/repository`, `interface/controller`, `events/`.
- **Gate:** build và lint sạch trước khi sang bước 6.

### Bước 6 – Run Tests (Unit + Integration/API)

- **Unit test:** domain logic (tính severity/SLA, chuyển trạng thái, geofence, Trust Score), mapper, util.
- **Integration/API test:** dùng Neon branch riêng cho test (kèm Testcontainers cho Redis, RabbitMQ; migration chạy trên branch rồi xóa/reset sau khi test); test từng endpoint: 2xx, 400, 401, 403, 404, 409; kiểm tra RBAC theo vai trò; kiểm tra outbox được ghi cùng transaction; kiểm tra consumer idempotent khi nhận trùng event.
- **Web:** component test (Vitest/RTL) cho filter, legend, floor selector; E2E (Playwright) cho luồng chính: mở bản đồ → bật lớp → chọn tòa → chuyển 2D/2.5D → chọn tầng.
- **Gate:** toàn bộ test xanh; báo cáo coverage; test lỗi phải được sửa, **không xóa/skip test để qua gate**.

### Bước 7 – Review Code (Chất lượng, bảo mật, lỗi)

Agent tự review diff theo checklist:

- **Đúng nghiệp vụ:** khớp Acceptance Criteria và bảng trạng thái (Mục 3.4).
- **Ranh giới module:** không cross-schema, không import chéo repository.
- **Bảo mật:** JWT + RBAC trên mọi route, không lộ ảnh gốc/vị trí người báo, SQL tham số hóa, giới hạn upload (MIME thực, dung lượng, checksum), rate limit, layer tile hạn chế có authorization.
- **Dữ liệu:** transaction đúng, index GiST, không N+1, geometry hợp lệ (`ST_IsValid`).
- **Độ tin cậy:** retry/timeout, idempotency, DLQ.
- **Gate:** không còn lỗi mức blocker/major; ghi nhận tồn đọng vào `05-review.md`.

### Bước 8 – Refactor & Optimize (Tối ưu, tái cấu trúc)

- **Làm:** loại bỏ trùng lặp, đặt tên lại, tách hàm; **chỉ tối ưu khi có số đo**: `EXPLAIN ANALYZE`, p95 của endpoint, kích thước tile, số truy vấn/yêu cầu, thời gian render bản đồ.
- **Gợi ý GIS:** `ST_Simplify`/`ST_AsMVT` hợp lý theo zoom, dataset_version trong URL tile, cache-aside cho chi tiết CSVC, lazy-load chế độ 2.5D.
- **Gate:** test vẫn xanh sau refactor; hành vi không đổi.

### Bước 9 – Document & Report (Tài liệu & báo cáo)

- **Cập nhật:** OpenAPI, README module, ERD/migration notes, CHANGELOG, `.env.example`, hướng dẫn chạy.
- **Báo cáo kết quả** (`docs/agent/06-report.md`): đã làm gì, file thay đổi, cách kiểm chứng, kết quả test, giả định, việc còn lại, rủi ro, câu hỏi mở.
- **Gate:** người mới clone repo chạy được bằng lệnh trong README.

## 3. Đặc tả API

### 3.1. Quy ước chung

- Base path: `/api/v1`. JSON, UTF-8, thời gian ISO-8601 UTC, ID dạng UUID (hoặc theo ERD v3 của Quân).
- Header: `Authorization: Bearer <JWT>`, `X-Correlation-Id` (Gateway sinh nếu thiếu).
- Phân trang: `?page=1&page_size=20` hoặc cursor; phản hồi `{ data, meta:{page,page_size,total} }`.
- Hình học trả về GeoJSON (RFC 7946), tọa độ [lng, lat].
- Tạo báo cáo trả **202 Accepted** + `report_id` (xử lý ảnh/kiểm duyệt bất đồng bộ).

### 3.2. Vai trò (RBAC)

| Vai trò | Quyền chính |
| --- | --- |
| student | Xem bản đồ, gửi/theo dõi báo cáo của mình, khiếu nại trong 72h |
| handler (đơn vị xử lý) | Nhận Work Order, cập nhật tiến độ, tải ảnh đối chứng |
| moderator | Duyệt lớp 2, đổi mức Low↔Medium↔High (lý do ≥ 15 ký tự), từ chối, gộp trùng, giao việc |
| lead_moderator | Thẩm tra khiếu nại, gán/phê chuẩn CRITICAL |
| admin | Người dùng, danh mục, dữ liệu không gian và phiên bản, chính sách, Admin Override |

### 3.3. Danh sách endpoint

**Identity**

| Method | Path | Mô tả | Quyền |
| --- | --- | --- | --- |
| POST | /auth/login | Đăng nhập, trả access + refresh token | public |
| POST | /auth/refresh | Xoay refresh token | public |
| POST | /auth/logout | Thu hồi token | auth |
| GET | /me | Hồ sơ, vai trò, trust_score | auth |

**Facility/Map (làm đầu tiên – xem Mục 5)**

| Method | Path | Mô tả | Quyền |
| --- | --- | --- | --- |
| GET | /map/meta | dataset_version, danh sách layer, style, bbox khuôn viên | public |
| GET | /map/layers | Layer công khai/hạn chế theo quyền | public/auth |
| GET | /tiles/{layer}/{dataset_version}/{z}/{x}/{y}.pbf | Vector tile (qua Martin/proxy) | theo layer |
| GET | /facilities | Tìm kiếm/lọc: `type`, `building_id`, `floor`, `q`, `bbox` | public |
| GET | /facilities/{id} | Chi tiết CSVC (cache-aside) | public |
| GET | /buildings | Danh sách tòa, chiều cao, số tầng | public |
| GET | /buildings/{id}/floors | Các tầng và đối tượng theo tầng | public |
| GET | /facilities/{id}/reports | Lịch sử báo cáo công khai của đối tượng | public |
| POST/PATCH | /admin/facilities | Tạo/sửa CSVC, phát event `facility.*_updated` | admin |
| POST | /admin/datasets/publish | Xuất bản dataset_version mới | admin |

**Media**

| Method | Path | Mô tả | Quyền |
| --- | --- | --- | --- |
| POST | /media/upload-url | Xin signed URL upload vào quarantine | student |
| GET | /media/{id}/url | Signed URL ảnh đã xử lý | theo quyền |

**Report/Assignment**

| Method | Path | Mô tả | Quyền |
| --- | --- | --- | --- |
| POST | /reports | Tạo báo cáo (category, mô tả ≥ 10 ký tự, GPS, media_id, proposed_severity) → 202 | student |
| GET | /reports/mine | Báo cáo của tôi | student |
| GET | /reports | Danh sách công khai (view đã duyệt, ẩn danh tính) | public |
| GET | /reports/{id} | Chi tiết + lịch sử trạng thái | theo quyền |
| POST | /reports/{id}/supplement | Bổ sung thông tin (trong 48h) | student |
| POST | /reports/{id}/appeal | Khiếu nại (trong 72h, tối đa 1 lần, kèm ảnh) | student |
| POST | /reports/{id}/assign | Giao đơn vị xử lý, tạo Work Order | moderator |
| PATCH | /work-orders/{id} | Cập nhật tiến độ, ảnh đối chứng | handler |
| POST | /reports/{id}/close | Nghiệm thu, đóng ticket | moderator |
| GET | /work-orders/export | Xuất CSV/Excel theo đơn vị | moderator |

**Moderation**

| Method | Path | Mô tả | Quyền |
| --- | --- | --- | --- |
| GET | /moderation/queue | Hàng đợi sắp theo Priority = 0.6·Severity + 0.4·Waiting | moderator |
| POST | /moderation/{reportId}/approve | Phê duyệt (Verified) | moderator |
| POST | /moderation/{reportId}/request-info | Yêu cầu bổ sung (ghi chú bắt buộc, hạn 48h) | moderator |
| POST | /moderation/{reportId}/reject | Từ chối với mã `REJ_*` | moderator |
| POST | /moderation/{reportId}/severity | Đổi mức độ + lý do ≥ 15 ký tự | moderator; CRITICAL: lead/admin |
| POST | /moderation/{reportId}/duplicate | Gán trùng thủ công (parent_report_id) | moderator |
| POST | /moderation/appeals/{id}/review | Thẩm tra khiếu nại độc lập | lead_moderator/admin |

**Phase 2 (chưa làm ở MVP):** `/status/*`, `/routing/*`, `/leaderboard`, `/dashboard/*`.

### 3.4. Trạng thái báo cáo (theo 3.3 v1.1)

`SUBMITTED → AUTO_PUBLISHED | CHO_DUYET | TU_CHOI | TRUNG_LAP`; `CHO_DUYET → CAN_BO_SUNG | DA_TIEP_NHAN | TU_CHOI | TRUNG_LAP`; `CAN_BO_SUNG → CHO_DUYET | HET_HAN_TU_CHOI` (quá 48h); `DA_TIEP_NHAN → DA_GIAO → DANG_XU_LY → DA_XU_LY → HOAN_THANH`; `TU_CHOI → KHIEU_NAI_PENDING | DONG_TU_CHOI` (72h); `KHIEU_NAI_PENDING → DA_TIEP_NHAN | TU_CHOI_VINH_VIEN`.

Chỉ được chuyển trạng thái qua hàm domain `transition()`; transition sai trả `409 INVALID_STATE_TRANSITION`.

### 3.5. Event

Envelope: `event_id, event_type, occurred_at, correlation_id, aggregate_id, aggregate_version, schema_version, payload` (không đưa dữ liệu nhạy cảm không cần thiết).

| Event | Producer | Consumer chính |
| --- | --- | --- |
| report.created | Report | Media, Moderation (chờ media), Dashboard |
| media.processed / media.rejected | Media | Moderation, Report |
| report.screened / report.escalated | Moderation | Report, Notification, Dashboard |
| report.approved / report.rejected | Moderation | Report, Notification, Dashboard |
| report.assigned | Report | Notification, Dashboard |
| report.resolved | Report | Notification, Gamification, Status, Dashboard |
| facility.geometry_updated / metadata_updated / network_updated | Facility/Map | Cache invalidation, Routing, Dashboard |
| dataset.version_published | Facility/Map | Tile cache/client |

Quy tắc: Moderation chỉ screening sau `media.processed`; chỉ `report.resolved` cộng điểm (khóa unique `user_id+source_type+source_id`).

### 3.6. Lỗi chuẩn

```json
{ "error": { "code": "ERR_OUT_OF_CAMPUS", "message": "…", "details": {}, "correlation_id": "…" } }
```

Mã chính: `ERR_VALIDATION(400)`, `ERR_UNAUTHORIZED(401)`, `ERR_FORBIDDEN(403)`, `ERR_NOT_FOUND(404)`, `INVALID_STATE_TRANSITION(409)`, `ERR_OUT_OF_CAMPUS`, `ERR_RATE_LIMIT(429)`, `ERR_IMAGE_BLURRY`, `ERR_OFFENSIVE`, `FLAG_LOCATION_MISMATCH`.

### 3.7. Quy tắc nghiệp vụ cốt lõi

**Mức độ & SLA (3.4)**

| Mức | Màu | SLA duyệt | SLA xử lý | Lớp 2 |
| --- | --- | --- | --- | --- |
| LOW | #3B82F6 | 48 giờ | 168 giờ | Duyệt mẫu 20% / gộp tuần; có thể Auto-Publish |
| MEDIUM | #F59E0B | 24 giờ | 72 giờ | 1 moderator |
| HIGH | #EA580C | 4 giờ | 24 giờ | 1 moderator nhanh + cờ PRIORITY_HIGH |
| CRITICAL | #DC2626 | 30 phút | 4 giờ | Khẩn cấp, lead/admin phê chuẩn |

SLA đọc từ bảng `severity_level`, không hardcode.

**Lớp 1 – 6 bộ lọc tuần tự:** toàn vẹn dữ liệu → geofence (đệm 15m, bán kính ≤ 30m; bãi xe ≤ 50m) → trùng lặp (≤ 15m, cùng loại, ≤ 24h) → rate-limit (3/10 phút, 10/ngày) → ảnh & ngôn từ (Laplacian var ≥ 100) → Trust Score & Auto-Publish.

**Auto-Publish:** chỉ LOW, trust_score ≥ 3.5, ≥ 5 báo cáo verified, không cờ cảnh báo; cấm với sự cố điện, cháy nổ, thang máy, công trình nguy hiểm. Nhãn bắt buộc: "Cộng đồng báo cáo – Chưa xác minh".

**Leo thang:** mốc 50% đổi vàng, 80% push nhắc, 100% quá hạn tăng 1 bậc điều phối; ≥ 3 báo cáo trùng trong 2 giờ nâng 1 mức; ≥ 5 báo cáo gửi báo động khẩn.

**Khiếu nại:** 72 giờ tính từ lúc thông báo từ chối gửi thành công; moderator cũ chỉ viết giải trình, không được thẩm tra; Lead thẩm tra thường, Admin xử lý ca an toàn/riêng tư/liên quan Lead.

### 3.8. Điểm tài liệu cần thống nhất (agent phải ghi vào Open Questions, không tự quyết)

1. Tên trạng thái: Kiến trúc dùng `pending_media → … → resolved`, còn 3.3 dùng tên tiếng Việt. Đề xuất: giữ bộ tên 3.3 làm giá trị DB, ánh xạ sang tên Kiến trúc ở tầng event.
2. CRITICAL: đề cương yêu cầu "xác nhận cấp hai", 3.4 ghi "duyệt khẩn cấp tức thì". Đề xuất: duyệt tức thì + lead/admin xác nhận sau (post-approval) trong SLA 30 phút.
3. Điểm thưởng: đề cương cộng khi duyệt hoặc xử lý xong, Kiến trúc chỉ cộng ở `report.resolved`. Theo Kiến trúc.
4. Enum `status` trong 3.3 thiếu `HET_HAN_TU_CHOI`, `KHIEU_NAI_PENDING`, `DA_XU_LY`, `DONG_TU_CHOI`, `TU_CHOI_VINH_VIEN` – cần bổ sung.
5. Vector tile: Martin (Kiến trúc) thay cho pg_tileserv/GeoServer (đề cương).

## 4. Đặc tả Web (Next.js)

### 4.1. Cấu trúc dự án đề xuất

```
web/
  src/app/
    (public)/map/page.tsx          # bản đồ chính
    (public)/reports/[id]/page.tsx
    (auth)/login/page.tsx
    (admin)/moderation/queue/page.tsx
    (admin)/facilities/page.tsx
    (admin)/dashboard/page.tsx     # Phase 2
  src/features/
    map/        # MapView, layers, style, controls, hooks
    reports/    # form 3 bước, danh sách, chi tiết
    moderation/ # hàng đợi, panel duyệt, khiếu nại
  src/lib/      # api client (từ OpenAPI), auth, env
  src/components/ui/
```

### 4.2. Màn hình

| Màn hình | Vai trò | Nội dung chính |
| --- | --- | --- |
| Bản đồ | public | 2D/2.5D, lớp, lọc, tìm kiếm, popup CSVC, chọn tầng |
| Gửi báo cáo | student | Form 3 bước (vị trí → ảnh/mô tả → xác nhận), mục tiêu < 1 phút |
| Báo cáo của tôi | student | Timeline trạng thái, bổ sung (48h), đồng hồ khiếu nại 72h |
| Hàng đợi kiểm duyệt | moderator | Sắp theo Priority, cờ cảnh báo lớp 1, panel ảnh + vị trí + hành động |
| Thẩm tra khiếu nại | lead/admin | Báo cáo gốc, giải trình moderator, quyết định |
| Quản lý CSVC | admin | CRUD đối tượng, xuất bản dataset_version |

### 4.3. Bản đồ (MapLibre)

- **Một nguồn dữ liệu cho cả hai chế độ**, chuyển 2D↔2.5D bằng một nút (đổi `pitch/bearing` + bật layer `fill-extrusion`).
- Mặc định 2D; mô hình 2.5D chỉ tải khi người dùng chọn.
- Chọn tầng: lọc layer bằng `['==', ['get','floor'], n]`; tòa A9/A10 (30 tầng) cần bộ chọn tầng cuộn được.
- Màu theo severity (bảng 3.7) và quy ước 3.4: LOW nét đứt, MEDIUM halo tĩnh, HIGH viền cam đậm, CRITICAL viền kép nhấp nháy 3s; 2.5D tô tầng/phòng theo opacity (40% / 60%).
- Nhãn báo cáo Auto-Publish: "Cộng đồng báo cáo – Chưa xác minh".
- URL tile có `dataset_version`; khi `/map/meta` trả version mới thì reload source.
- Trạng thái đối tượng (xanh/vàng/đỏ) là Phase 2 khi có module Status.

### 4.4. Quy ước code Web

TypeScript strict; client API sinh từ OpenAPI; dữ liệu server dùng TanStack Query; state bản đồ gọn trong store (Zustand) hoặc URL params; chia sẻ được vị trí/lớp qua query string; mọi màn hình có loading/empty/error; a11y cơ bản (focus, aria-label cho điều khiển bản đồ); responsive cho điện thoại; không lưu token ở localStorage nếu dùng cookie httpOnly được.

## 6. Thứ tự triển khai gợi ý sau bản đồ

1. **Bản đồ** (Mục 5) → 2. Identity (JWT, RBAC) → 3. Media + Report (outbox) → 4. Moderation lớp 1/lớp 2 → 5. Assignment + Notification + Audit → 6. Phase 2: Status, Routing, Gamification, Dashboard.

Mỗi chặng lặp lại đủ 9 bước và dùng mẫu báo cáo ở Bước 9.
