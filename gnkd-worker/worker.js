/**
 * Cloudflare Worker: Vietsun TMS - Kế hoạch Giao Nhận Kiểm Đếm (GNKĐ)
 * - Độc lập hoàn toàn với Worker `huuhoanet` (/xuat)
 * - Lấy dữ liệu 4 ngày (Hôm qua D-1 -> Ngày kia D+2, UTC+7) cả Hàng Xuất (X) & Hàng Nhập (N)
 * - Gộp thông tin tài xế (SĐT, CCCD, GPLX, ĐVVC) từ vietsun.site + enrich đội xe VIETSUN từ TMS
 * - Đăng nhập TMS lấy danh sách Nhân viên GNKĐ (nhanVienGnkdPo) & Chi phí GNKĐ qua index-ajax.php (cv=5)
 * - Cache Edge 60s (bypass với ?refresh=1), hỗ trợ CORS (*)
 */

const DEFAULT_ORIGIN_API = 'https://vsho.vietsunlogistics.com/return_json.php';
const DEFAULT_DRIVERS_API = 'https://vietsun.site/api/index.php?route=drivers';
const TMS_BASE_URL = 'https://vsho.vietsunlogistics.com';
const GNKD_HTML_URL = 'https://raw.githubusercontent.com/jaylinhsep/huuhoanet/main/gnkd/index.html';
const CACHE_TTL_SECONDS = 60;
const DRIVER_DETAIL_CACHE_TTL = 86400; // 24h
const DRIVER_NEG_CACHE_TTL_MS = 30 * 60 * 1000; // 30m
const MAX_TMS_LOOKUPS_PER_REQ = 20;
const DAYS_BACK = 1; // Hôm qua (D-1)
const DAYS_FORWARD = 2; // Ngày mai (D+1), Ngày kia (D+2)
const PREFERRED_OWNERS = ['LOG', 'PTTT', 'CSS', 'VSV', 'VSDAD', 'DPT', 'CANGNAMHAI', 'VSHPG'];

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
  let year = d.getUTCFullYear();
  let month = d.getUTCMonth();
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

function cleanText(str) {
  return String(str || '')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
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

function parseOwners(rawChuhang) {
  const cleaned = String(rawChuhang || '').trim().toUpperCase();
  if (!cleaned || cleaned === 'ALL') {
    return [];
  }
  return Array.from(
    new Set(
      cleaned
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    )
  );
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    ...extra
  };
}

function parseTmsDriverHtml(html) {
  const blockMatch = html.match(/<p[^>]*id="thongTinCopyHangXuat"[^>]*>([\s\S]*?)<\/p>/i);
  const section = blockMatch ? blockMatch[1] : html;
  const txMatch = section.match(/<span>\s*TX\s*:\s*([^<]*?)<\/span>/i);
  const cccdMatch = section.match(/Số\s*(?:CMND\/CCCD|CMND|CCCD)\s*:\s*([0-9]{6,20})/i);
  const gplxMatch = section.match(/Số\s*GPLX\s*:\s*([0-9]{6,20})/i);
  const phoneMatch = section.match(/<span>\s*SĐT\s*:\s*([0-9.\s-]{7,20})\s*<\/span>/i);

  return {
    name: txMatch ? cleanText(txMatch[1]) : '',
    cccd: cccdMatch ? cccdMatch[1].trim() : '',
    gplx: gplxMatch ? gplxMatch[1].trim() : '',
    phone: phoneMatch ? phoneMatch[1].replace(/\s+/g, '').trim() : ''
  };
}

async function loginTms(env) {
  const user = env && env.TMS_USER ? String(env.TMS_USER).trim() : '';
  const pass = env && env.TMS_PASS ? String(env.TMS_PASS).trim() : '';
  if (!user || !pass) return null;

  const loginBody = new URLSearchParams({
    username: user,
    password: pass,
    login: 'ĐĂNG NHẬP'
  });

  const loginRes = await fetch(`${TMS_BASE_URL}/0login.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: loginBody.toString(),
    redirect: 'manual'
  });

  const setCookie = loginRes.headers.get('set-cookie') || '';
  const sessMatch = setCookie.match(/PHPSESSID=[^;]+/i);
  if (!sessMatch) return null;
  const cookie = sessMatch[0];

  const homeRes = await fetch(`${TMS_BASE_URL}/index-home.php`, {
    headers: { Cookie: cookie }
  });
  if (!homeRes.ok) return null;
  const homeHtml = await homeRes.text();
  const usMatch = homeHtml.match(/id="userString"\s+value="([^"]+)"/i);
  if (!usMatch) return null;

  return { cookie, userString: cleanText(usMatch[1]) };
}

async function fetchTmsDriverByIdPo(session, idPo) {
  const form = new URLSearchParams({
    userString: session.userString,
    loai: '19',
    query: String(idPo),
    cv: '0',
    id: '1'
  });

  const res = await fetch(`${TMS_BASE_URL}/ajax-gvt.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Cookie: session.cookie
    },
    body: form.toString()
  });
  if (!res.ok) return null;
  const html = await res.text();
  return parseTmsDriverHtml(html);
}

async function fetchTmsCv5Html(session, startDate, endDate) {
  const form = new URLSearchParams({
    userString: session.userString,
    cv: '5',
    idxem: '0',
    kieuxem: '0',
    loaiload: '4',
    startDate,
    endDate,
    widthmh: '1920'
  });

  const res = await fetch(`${TMS_BASE_URL}/index-ajax.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Cookie: session.cookie
    },
    body: form.toString()
  });
  if (!res.ok) return '';
  return res.text();
}

function parseTmsNumAttr(html, prefix, map, fieldName) {
  const re = new RegExp(`id="${prefix}(\\d+)"[^>]*value="([^"]*)"`, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const id = m[1];
    const raw = String(m[2] || '').trim();
    const neg = raw.includes('-');
    let num = Number(raw.replace(/[^0-9]/g, '')) || 0;
    if (neg && num > 0) num = -num;
    if (!map.has(id)) map.set(id, {});
    const obj = map.get(id);
    if (num !== 0 || obj[fieldName] === undefined) {
      obj[fieldName] = num;
    }
  }
}

function parseTmsGnkdFromCv5(html, gnkdMap) {
  if (!html) return;
  const nvRe = /value="([^"]*)"[^>]*data-id="[^"]*<<\|(\d+)<<\|nhanVienGnkdPo<<\|/gi;
  let m;
  while ((m = nvRe.exec(html)) !== null) {
    const val = cleanText(m[1]);
    const id = m[2];
    if (!gnkdMap.has(id)) gnkdMap.set(id, {});
    const obj = gnkdMap.get(id);
    if (val !== '' || obj.nhanVienGnkd === undefined) {
      obj.nhanVienGnkd = val;
    }
  }
  parseTmsNumAttr(html, 'chiPhiGnkdPo', gnkdMap, 'chiPhiGnkd');
  parseTmsNumAttr(html, 'phiGnkdKtoan', gnkdMap, 'phiGnkdKtoan');
  parseTmsNumAttr(html, 'phiGnkdThu', gnkdMap, 'phiGnkdThu');
}

async function fetchGnkdMapForDates(session, sortedDates) {
  const gnkdMap = new Map();
  if (!session || !sortedDates.length) return gnkdMap;

  const windows = [];
  for (let i = 0; i < sortedDates.length; i += 2) {
    const start = sortedDates[i];
    const end = sortedDates[Math.min(i + 1, sortedDates.length - 1)];
    windows.push([start, end]);
  }

  const htmlList = await Promise.all(
    windows.map(([start, end]) => fetchTmsCv5Html(session, start, end).catch(() => ''))
  );
  for (const html of htmlList) {
    parseTmsGnkdFromCv5(html, gnkdMap);
  }
  return gnkdMap;
}

function getDriverMapCacheRequest(origin) {
  return new Request(`${origin}/__cache/tms-gnkd-drivers-map-v2`, {
    method: 'GET'
  });
}

async function readDriverMapCache(cache, origin) {
  try {
    const hit = await cache.match(getDriverMapCacheRequest(origin));
    if (!hit) return {};
    const parsed = await hit.json();
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeDriverMapCache(ctx, cache, origin, driverCacheObj) {
  const resp = new Response(JSON.stringify(driverCacheObj), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': `public, max-age=${DRIVER_DETAIL_CACHE_TTL}`
    }
  });
  ctx.waitUntil(cache.put(getDriverMapCacheRequest(origin), resp));
}

function isDriverCacheEntryValid(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.cccd || entry.gplx) return true;
  if (entry.empty && entry.ts && Date.now() - entry.ts < DRIVER_NEG_CACHE_TTL_MS) {
    return true;
  }
  return false;
}

async function enrichMissingDriversFromTms(rows, env, ctx, cache, origin, refreshDrivers, existingSession = null) {
  const hasSecrets = Boolean(env && env.TMS_USER && env.TMS_PASS);
  const missingAnyPlates = new Set();
  const plateToIdPo = new Map();
  const vietsunPlates = [];
  const otherPlates = [];

  for (const r of rows) {
    if (!r.bienSoXe) continue;
    if (r.cccd && r.gplx) continue;
    const key = normalizePlate(r.bienSoXe);
    if (!key) continue;
    missingAnyPlates.add(key);
    if (r.nhapXuat !== 'X' || !r.idPo) continue; // ajax-gvt loai=19 only returns CCCD/GPLX for Export trips
    if (plateToIdPo.has(key)) continue;
    plateToIdPo.set(key, r.idPo);
    if (String(r.donViVc || '').toUpperCase().includes('VIETSUN')) {
      vietsunPlates.push(key);
    } else {
      otherPlates.push(key);
    }
  }

  if (missingAnyPlates.size === 0) return;

  const driverCacheObj = refreshDrivers ? {} : await readDriverMapCache(cache, origin);
  const cachedMap = new Map();
  for (const plateKey of missingAnyPlates) {
    const entry = driverCacheObj[plateKey];
    if (entry && (entry.cccd || entry.gplx)) {
      cachedMap.set(plateKey, entry);
    }
  }

  const orderedPlates = [...vietsunPlates, ...otherPlates];
  const uncachedPlates = [];
  for (const plateKey of orderedPlates) {
    const entry = driverCacheObj[plateKey];
    if (!isDriverCacheEntryValid(entry)) {
      uncachedPlates.push(plateKey);
    }
  }

  if (hasSecrets && uncachedPlates.length > 0) {
    try {
      const session = existingSession || (await loginTms(env));
      if (session) {
        const batch = uncachedPlates.slice(0, MAX_TMS_LOOKUPS_PER_REQ);
        let updated = false;
        await Promise.all(
          batch.map(async (plateKey) => {
            try {
              const info = await fetchTmsDriverByIdPo(session, plateToIdPo.get(plateKey));
              if (info && (info.cccd || info.gplx)) {
                cachedMap.set(plateKey, info);
                driverCacheObj[plateKey] = info;
                updated = true;
              } else if (info) {
                driverCacheObj[plateKey] = { empty: true, ts: Date.now() };
                updated = true;
              }
            } catch {}
          })
        );
        if (updated) {
          writeDriverMapCache(ctx, cache, origin, driverCacheObj);
        }
      }
    } catch {}
  }

  for (const r of rows) {
    const key = normalizePlate(r.bienSoXe);
    if (!key) continue;
    const extra = cachedMap.get(key);
    if (!extra) continue;
    if (!r.cccd && extra.cccd) r.cccd = extra.cccd;
    if (!r.gplx && extra.gplx) r.gplx = extra.gplx;
    if ((!r.tenTaiXe || r.tenTaiXe === 'Chưa có thông tin') && extra.name) {
      r.tenTaiXe = extra.name;
    }
    if (!r.soDienThoai && extra.phone) r.soDienThoai = extra.phone;
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const cache = caches.default;
    const bypassCache = url.searchParams.get('refresh') === '1';
    const refreshDrivers = url.searchParams.get('refreshDrivers') === '1';

    // Serve HTML viewer directly on Worker (/view, /gnkd-view, /html)
    if (url.pathname === '/view' || url.pathname === '/gnkd-view' || url.pathname === '/html') {
      const htmlCacheKey = new Request(`${url.origin}/__cache/gnkd-view-v1`, { method: 'GET' });
      if (!bypassCache) {
        const cachedHtml = await cache.match(htmlCacheKey);
        if (cachedHtml) return cachedHtml;
      }
      try {
        const rawRes = await fetch(`${GNKD_HTML_URL}?t=${Date.now()}`, {
          headers: { 'User-Agent': 'Cloudflare-Worker' }
        });
        if (!rawRes.ok) throw new Error(`HTTP ${rawRes.status}`);
        const html = await rawRes.text();
        const htmlResp = new Response(html, {
          status: 200,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': `public, max-age=${CACHE_TTL_SECONDS}`
          }
        });
        ctx.waitUntil(cache.put(htmlCacheKey, htmlResp.clone()));
        return htmlResp;
      } catch (err) {
        return new Response(`Không thể tải trang GNKD: ${err.message}`, {
          status: 502,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
      }
    }

    // On-demand single-trip driver lookup route
    if (url.pathname === '/tms-driver') {
      const idPo = (url.searchParams.get('idPo') || '').trim();
      const normPlate = normalizePlate(url.searchParams.get('plate') || '');
      if (!idPo) {
        return new Response(JSON.stringify({ ok: false, error: 'Missing idPo' }), {
          status: 400,
          headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
        });
      }
      const driverCacheObj = normPlate ? await readDriverMapCache(cache, url.origin) : null;
      if (
        normPlate &&
        driverCacheObj &&
        isDriverCacheEntryValid(driverCacheObj[normPlate]) &&
        !driverCacheObj[normPlate].empty
      ) {
        return new Response(JSON.stringify({ ok: true, cached: true, ...driverCacheObj[normPlate] }), {
          status: 200,
          headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
        });
      }
      if (!env || !env.TMS_USER || !env.TMS_PASS) {
        return new Response(
          JSON.stringify({ ok: false, configured: false, error: 'TMS secrets not configured' }),
          {
            status: 200,
            headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
          }
        );
      }
      try {
        const session = await loginTms(env);
        if (!session) throw new Error('TMS login failed');
        const info = await fetchTmsDriverByIdPo(session, idPo);
        if (info && normPlate && (info.cccd || info.gplx) && driverCacheObj) {
          driverCacheObj[normPlate] = info;
          writeDriverMapCache(ctx, cache, url.origin, driverCacheObj);
        }
        return new Response(JSON.stringify({ ok: true, ...(info || {}) }), {
          status: 200,
          headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
        });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), {
          status: 502,
          headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' })
        });
      }
    }

    const ownerList = parseOwners(url.searchParams.get('chuhang'));
    const ownerSet = ownerList.length ? new Set(ownerList) : null;
    const ownerLabel = ownerList.length ? ownerList.join(',') : 'ALL';

    const rawXuatNhap = String(url.searchParams.get('xuatnhap') || 'ALL').trim().toUpperCase();
    const allowedDirs =
      rawXuatNhap === 'X'
        ? new Set(['X'])
        : rawXuatNhap === 'N'
        ? new Set(['N'])
        : new Set(['X', 'N']);
    const dirLabel = allowedDirs.size === 1 ? Array.from(allowedDirs)[0] : 'ALL';

    const cacheUrl = new URL(url.origin + '/gnkd');
    cacheUrl.searchParams.set('chuhang', ownerLabel);
    cacheUrl.searchParams.set('xuatnhap', dirLabel);
    const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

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

      for (let offset = -DAYS_BACK; offset <= DAYS_FORWARD; offset++) {
        const d = getVnDate(offset);
        targetDates.add(formatYmdUtc(d));
        periodSet.add(getPeriodParam(d));
      }

      const sortedTargetDates = Array.from(targetDates).sort();
      const periods = Array.from(periodSet);

      const tmsLoginPromise =
        env && env.TMS_USER && env.TMS_PASS ? loginTms(env).catch(() => null) : Promise.resolve(null);

      const [driversRes, tmsSession, ...periodResults] = await Promise.all([
        fetch(driversUrl, { headers: { Accept: 'application/json' } }),
        tmsLoginPromise,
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

      const gnkdMapPromise = tmsSession
        ? fetchGnkdMapForDates(tmsSession, sortedTargetDates).catch(() => new Map())
        : Promise.resolve(new Map());

      const [driversJson, gnkdMap, ...periodJsons] = await Promise.all([
        driversRes.json(),
        gnkdMapPromise,
        ...periodResults.map((r) => r.json())
      ]);

      const driverMap = buildDriverMap(driversJson);
      const mergedById = new Map();

      for (const arr of periodJsons) {
        if (!Array.isArray(arr)) continue;
        for (const item of arr) {
          if (!item) continue;

          const dir = String(item.xuatNhapPo || '').trim().toUpperCase();
          if (!allowedDirs.has(dir)) continue;

          const owner = String(item.chuHangPo || '').trim().toUpperCase();
          if (ownerSet && !ownerSet.has(owner)) continue;

          const ngay = String(item.ngayTraHang || '').trim();
          if (!targetDates.has(ngay)) continue;

          const id = String(item.idPo || `${ngay}_${owner}_${item.soContPo}_${item.khoNhanHangPo}`);
          if (!mergedById.has(id)) {
            mergedById.set(id, item);
          }
        }
      }

      const ownerRank = new Map(PREFERRED_OWNERS.map((o, idx) => [o, idx]));

      const rows = Array.from(mergedById.values()).map((item) => {
        const idPo = String(item.idPo || '').trim();
        const dir = String(item.xuatNhapPo || '').trim().toUpperCase();
        const owner = String(item.chuHangPo || '').trim().toUpperCase();
        const plate = cleanText(item.soXePo);
        const driverInfo = driverMap.get(normalizePlate(plate));
        const khachHang = cleanText(item.tenKhachPo);
        const khoRaw = cleanText(item.khoNhanHangPo);
        const khoTra = khoRaw && khoRaw !== '.' ? khoRaw : khachHang;
        const c20 = Number(item.cont20Po) || 0;
        const c40 = Number(item.cont40Po) || 0;
        const loaiCont = c40 > 0 ? "40'" : c20 > 0 ? "20'" : '';

        const gInfo = gnkdMap.get(idPo) || {};
        const nv = cleanText(gInfo.nhanVienGnkd || '');
        const kiemDem =
          dir === 'N'
            ? !nv
              ? ''
              : nv.toLowerCase() === 'không'
              ? 'Không'
              : 'Có'
            : '';

        return {
          idPo,
          chuHang: owner,
          ngayTraHang: String(item.ngayTraHang || '').trim(),
          nhapXuat: dir,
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
          gplx: driverInfo && driverInfo.gplx ? driverInfo.gplx : '',
          gnkd: nv,
          nhanVienGnkd: nv,
          kiemDem,
          chiPhiGnkd: gInfo.chiPhiGnkd || 0,
          phiGnkdKtoan: gInfo.phiGnkdKtoan || 0,
          phiGnkdThu: gInfo.phiGnkdThu || 0
        };
      });

      await enrichMissingDriversFromTms(rows, env, ctx, cache, url.origin, refreshDrivers, tmsSession);

      rows.sort((a, b) => {
        if (a.ngayTraHang !== b.ngayTraHang) {
          return a.ngayTraHang.localeCompare(b.ngayTraHang);
        }
        if (a.nhapXuat !== b.nhapXuat) {
          return a.nhapXuat.localeCompare(b.nhapXuat);
        }
        const oa = ownerRank.has(a.chuHang) ? ownerRank.get(a.chuHang) : 999;
        const ob = ownerRank.has(b.chuHang) ? ownerRank.get(b.chuHang) : 999;
        if (oa !== ob) return oa - ob;
        if (a.chuHang !== b.chuHang) return a.chuHang.localeCompare(b.chuHang);
        if (a.chuyenTau !== b.chuyenTau) return a.chuyenTau.localeCompare(b.chuyenTau);
        return a.khoTra.localeCompare(b.khoTra, 'vi');
      });

      const distinctOwners = Array.from(new Set(rows.map((r) => r.chuHang).filter(Boolean))).sort((a, b) => {
        const oa = ownerRank.has(a) ? ownerRank.get(a) : 999;
        const ob = ownerRank.has(b) ? ownerRank.get(b) : 999;
        return oa !== ob ? oa - ob : a.localeCompare(b);
      });

      const gnkdSet = new Set();
      for (const r of rows) {
        if (r.gnkd) gnkdSet.add(r.gnkd);
      }

      const payload = JSON.stringify({
        ok: true,
        mode: 'gnkd',
        chuhang: ownerLabel,
        owners: distinctOwners,
        xuatnhap: dirLabel,
        dates: sortedTargetDates,
        count: rows.length,
        updatedAt: new Date().toISOString(),
        gnkdValues: Array.from(gnkdSet).sort((a, b) => a.localeCompare(b, 'vi')),
        tmsSessionOk: Boolean(tmsSession),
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
