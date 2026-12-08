# huuhoanet - Kế Hoạch Hàng Xuất (Cloudflare Worker & Pages)

Tách riêng hoàn toàn khỏi `track.jaywoodstore.workers.dev` (đang phục vụ `huuhoa.net/vsv`).

- `worker.js`: Cloudflare Worker **chuyên Hàng Xuất (`xuatNhapPo = X`)**:
  - Lấy dữ liệu 4 ngày theo giờ VN (UTC+7): Hôm qua (`D-1`), Hôm nay (`D`), Ngày mai (`D+1`), Ngày kia (`D+2`).
  - Lọc các chủ hàng: `LOG`, `PTTT`, `CSS`, `VSV`, `VSDAD`, `DPT`, `CANGNAMHAI`.
  - Ghép thông tin xe/tài xế (`tenTaiXe`, `soDienThoai`, `cccd`, `gplx`, `donViVc`) từ `vietsun.site/api/index.php?route=drivers`.
- `xuat/index.html`: Giao diện web Hàng Xuất cho `huuhoa.net/xuat` hoặc Cloudflare Pages (Output directory: `xuat`).
