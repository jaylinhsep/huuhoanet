# huuhoanet

- `worker.js`: Cloudflare Worker proxy cho hệ thống TMS Vietsun (`vsho.vietsunlogistics.com` + `vietsun.site/api/index.php?route=drivers`), hỗ trợ:
  - Giữ nguyên luồng mặc định cho `huuhoa.net/vsv` (`?chuhang=VSV`)
  - Luồng hàng xuất `/?mode=xuat` (`xuatNhapPo = X`, 4 ngày: hôm qua `D-1`, hôm nay `D`, ngày mai `D+1`, ngày kia `D+2`, lọc các chủ hàng `LOG, PTTT, CSS, VSV, VSDAD, DPT, CANGNAMHAI`, ghép thông tin xe/tài xế/CCCD/GPLX).
- `xuat/index.html`: Trang web tĩnh triển khai tại `huuhoa.net/xuat`.
