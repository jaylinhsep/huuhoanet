/**
 * Cloudflare Worker: Vietsun TMS Proxy & Edge Cache
 * - Hides origin API (vsho.vietsunlogistics.com) on server-side
 * - Merges driver/vendor info (name, phone, cccd, gplx, vendor) from vietsun.site
 * - Backward-compatible with huuhoa.net/vsv (?chuhang=VSV -> 30 days, N & X)
 * - Supports Export mode (?mode=xuat):
 *   - Only Export containers (xuatNhapPo === 'X')
 *   - 4 days in UTC+7: yesterday (D-1), today (D), tomorrow (D+1), day after tomorrow (D+2)
 *   - Supports multi-owner filtering: LOG, PTTT, CSS, VSV, VSDAD, DPT, CANGNAMHAI (or ALL)
 * - Caches on Cloudflare Edge for 60s (bypass with ?refresh=1)
 * - Enables CORS (*)
 */

const DEFAULT_ORIGIN_API = 'https://vsho.vietsunlogistics.com/return_json.php';
const DEFAULT_DRIVERS_API = 'https://vietsun.site/api/index.php?route=drivers';
const CACHE_TTL_SECONDS = 60;
const DEFAULT_DAYS_BACK = 27;
const DEFAULT_DAYS_FORWARD = 2;
const XUAT_DAYS_BACK = 1;
const XUAT_DAYS_FORWARD = 2;
const DEFAULT_XUAT_OWNERS = ['LOG', 'PTTT', 'CSS', 'VSV', 'VSDAD', 'DPT', 'CANGNAMHAI'];

function getVnDate(offsetDays = 0) {
  const now = new Date();
  const vnMs = now.getTime() + 7 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000;
  return new Date(vnMs);
}

function formatYmdUtc(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getPeriodParam(d) {
  // Vietsun TMS period runs from 26th of previous month to 25th of current month
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth(); // 0-11
  if (d.getUTCDate() >= 26) {
    month += 1;
    if (month > 11) {
      month = 0;
      year += 1;
    }
  }
  return `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

function normalizePlate(plate) {
  return String(plate || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function cleanText(str) {
  return decodeHtmlEntities(str).trim();
}

function buildDriverMap(driversJson) {
  const map = new Map();
  const lists = [
    ...(Array.isArray(driversJson?.vietsun) ? driversJson.vietsun : []),
    ...(Array.isArray(driversJson?.vendors) ? driversJson.vendors : [])
  ];

  for (const d of lists) {
    const key = normalizePlate(d.plate);
    if (!key) continue;
    const existing = map.get(key) || {};
    map.set(key, {
      name: existing.name || String(d.name || '').trim(),
      phone: existing.phone || String(d.phone || '').trim(),
      cccd: existing.cccd || String(d.cccd || '').trim(),
      gplx: existing.gplx || String(d.gplx || '').trim(),
      vendor: existing.vendor || String(d.vendor || '').trim()
    });
  }
  return map;
}

function clampInt(val, min, max, fallback) {
  if (val === null || val === undefined || val === '') return fallback;
  const parsed = Number.parseInt(val, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...extra
  };
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const mode = (url.searchParams.get('mode') || '').trim().toLowerCase();
    const isXuatMode = mode === 'xuat';
    const bypassCache = url.searchParams.get('refresh') === '1';

    const rawChuhang = (url.searchParams.get('chuhang') || '').trim().toUpperCase();
    let ownerList = [];
    let allowAllOwners = false;

    if (!rawChuhang) {
      ownerList = isXuatMode ? [...DEFAULT_XUAT_OWNERS] : ['VSV'];
    } else if (rawChuhang === 'ALL') {
      allowAllOwners = true;
      ownerList = ['ALL'];
    } else {
      ownerList = Array.from(
        new Set(
          rawChuhang
            .split(',')
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean)
        )
      );
      if (ownerList.length === 0) {
        ownerList = isXuatMode ? [...DEFAULT_XUAT_OWNERS] : ['VSV'];
      }
    }

    const ownerSet = allowAllOwners ? null : new Set(ownerList);
    const ownerLabel = allowAllOwners ? 'ALL' : ownerList.join(',');

    const rawDir = (url.searchParams.get('xuatnhap') || url.searchParams.get('dir') || '').trim().toUpperCase();
    const directionFilter = rawDir === 'X' || rawDir === 'N' ? rawDir : isXuatMode ? 'X' : '';

    const daysBack = clampInt(
      url.searchParams.get('daysBack'),
      0,
      60,
      isXuatMode ? XUAT_DAYS_BACK : DEFAULT_DAYS_BACK
    );
    const daysForward = clampInt(
      url.searchParams.get('daysForward'),
      0,
      14,
      isXuatMode ? XUAT_DAYS_FORWARD : DEFAULT_DAYS_FORWARD
    );

    // Build canonical cache key covering all filter params
    const cacheUrl = new URL(url.origin + url.pathname);
    cacheUrl.searchParams.set('mode', isXuatMode ? 'xuat' : 'default');
    cacheUrl.searchParams.set('chuhang', ownerLabel);
    cacheUrl.searchParams.set('xuatnhap', directionFilter || 'ALL');
    cacheUrl.searchParams.set('daysBack', String(daysBack));
    cacheUrl.searchParams.set('daysForward', String(daysForward));
    const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
    const cache = caches.default;

    if (!bypassCache) {
      const cached = await cache.match(cacheKey);
      if (cached) {
        return cached;
      }
    }

    try {
      const originBase = (env && env.ORIGIN_API_BASE) || DEFAULT_ORIGIN_API;
      const driversUrl = (env && env.DRIVERS_API_URL) || DEFAULT_DRIVERS_API;

      const targetDates = new Set();
      const periodSet = new Set();

      for (let offset = -daysBack; offset <= daysForward; offset++) {
        const d = getVnDate(offset);
        targetDates.add(formatYmdUtc(d));
        periodSet.add(getPeriodParam(d));
      }

      const periods = Array.from(periodSet);

      const [driversRes, ...periodResults] = await Promise.all([
        fetch(driversUrl, { headers: { Accept: 'application/json' } }),
        ...periods.map((p) =>
          fetch(`${originBase}?ngay=${encodeURIComponent(p)}`, {
            headers: { Accept: 'application/json' }
          })
        )
      ]);

      if (!driversRes.ok) {
        throw new Error(`Drivers API HTTP ${driversRes.status}`);
      }
      for (const pr of periodResults) {
        if (!pr.ok) {
          throw new Error(`Origin TMS API HTTP ${pr.status}`);
        }
      }

      const [driversJson, ...periodJsons] = await Promise.all([
        driversRes.json(),
        ...periodResults.map((r) => r.json())
      ]);

      const driverMap = buildDriverMap(driversJson);
      const mergedById = new Map();

      for (const arr of periodJsons) {
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (!item) continue;

          const owner = String(item.chuHangPo || '').trim().toUpperCase();
          if (ownerSet && !ownerSet.has(owner)) continue;

          const dir = String(item.xuatNhapPo || '').trim().toUpperCase();
          if (directionFilter && dir !== directionFilter) continue;

          const ngay = String(item.ngayTraHang || '').trim();
          if (!targetDates.has(ngay)) continue;

          const id = String(item.idPo || `${ngay}_${owner}_${item.soContPo}_${item.khoNhanHangPo}`);
          if (!mergedById.has(id)) {
            mergedById.set(id, item);
          }
        }
      }

      const ownerRank = new Map(DEFAULT_XUAT_OWNERS.map((o, idx) => [o, idx]));

      const rows = Array.from(mergedById.values()).map((item) => {
        const owner = String(item.chuHangPo || '').trim().toUpperCase();
        const plate = cleanText(item.soXePo);
        const driverInfo = driverMap.get(normalizePlate(plate));
        const khachHang = cleanText(item.tenKhachPo);
        const khoRaw = cleanText(item.khoNhanHangPo);
        const khoTra = khoRaw && khoRaw !== '.' ? khoRaw : khachHang;
        const c20 = Number(item.cont20Po) || 0;
        const c40 = Number(item.cont40Po) || 0;
        const loaiCont = c40 > 0 ? "40'" : c20 > 0 ? "20'" : '';

        return {
          idPo: String(item.idPo || '').trim(),
          chuHang: owner,
          ngayTraHang: String(item.ngayTraHang || '').trim(),
          nhapXuat: String(item.xuatNhapPo || '').trim().toUpperCase(),
          tau: cleanText(item.tauPo),
          chuyenTau: cleanText(item.chuyenPo),
          khachHang,
          khoTra,
          lienHe: cleanText(item.lienHeNhanPo),
          diaChi: cleanText(item.diaChiNhanPo),
          tinhNhan: cleanText(item.tinhNhanPo),
          hangHoa: cleanText(item.tenHangHoaPo),
          trongLuong: String(item.trongLuongPo || '').trim(),
          loaiCont,
          noiLayCont: cleanText(item.noiLayContPo),
          noiHaCont: cleanText(item.noiHaContPo),
          soCont: cleanText(item.soContPo),
          soSeal: cleanText(item.soSealPo),
          cangDi: cleanText(item.cangDiPo),
          cangDen: cleanText(item.cangDenPo),
          portTime: String(item.portTimePo || '').trim(),
          donViVc: cleanText(item.donViVcPo) || (driverInfo && driverInfo.vendor ? driverInfo.vendor : ''),
          bienSoXe: plate,
          tenTaiXe: driverInfo && driverInfo.name ? driverInfo.name : 'Chưa có thông tin',
          soDienThoai: driverInfo && driverInfo.phone ? driverInfo.phone : '',
          cccd: driverInfo && driverInfo.cccd ? driverInfo.cccd : '',
          gplx: driverInfo && driverInfo.gplx ? driverInfo.gplx : ''
        };
      });

      rows.sort((a, b) => {
        if (a.ngayTraHang !== b.ngayTraHang) {
          return a.ngayTraHang.localeCompare(b.ngayTraHang);
        }
        const rankDir = (v) => (v === 'N' ? 0 : v === 'X' ? 1 : 2);
        const ra = rankDir(a.nhapXuat);
        const rb = rankDir(b.nhapXuat);
        if (ra !== rb) return ra - rb;

        const oa = ownerRank.has(a.chuHang) ? ownerRank.get(a.chuHang) : 999;
        const ob = ownerRank.has(b.chuHang) ? ownerRank.get(b.chuHang) : 999;
        if (oa !== ob) return oa - ob;
        if (a.chuHang !== b.chuHang) return a.chuHang.localeCompare(b.chuHang);

        if (a.chuyenTau !== b.chuyenTau) {
          return a.chuyenTau.localeCompare(b.chuyenTau);
        }
        return a.khoTra.localeCompare(b.khoTra, 'vi');
      });

      const payload = JSON.stringify({
        ok: true,
        mode: isXuatMode ? 'xuat' : 'default',
        chuhang: ownerLabel,
        owners: allowAllOwners ? [] : ownerList,
        xuatnhap: directionFilter || 'ALL',
        dates: Array.from(targetDates).sort(),
        count: rows.length,
        updatedAt: new Date().toISOString(),
        rows
      });

      const response = new Response(payload, {
        status: 200,
        headers: corsHeaders({
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`
        })
      });

      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, error: err.message || 'Internal Error' }),
        {
          status: 502,
          headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
        }
      );
    }
  }
};
