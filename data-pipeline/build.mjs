// 전국 병·의원과 약국을 받아 시군구 파일로 굽는다.
//   node data-pipeline/build.mjs --out dev-data [--cache data-pipeline/.raw] [--prev <지난 data 폴더>] [--run <번호>] [--skip-hira]
//   --cache <폴더>: 받은 응답을 그 폴더에 두고, 있으면 다시 받지 않는다(만드는 동안 하루 한도를 아끼려고).
//   --prev <폴더>: 지난 build.json 과 비교해 병·의원이나 약국 수가 절반 아래로 줄면 아무것도 쓰지 않고 실패로 끝난다.
//   --run <번호>: 자동 실행(.github/workflows/weekly.yml)이 넘긴다. build.json 에 적어 같은 실행의 다음 시도가 건너뛰게 한다.
// 다 받았을 때만 파일을 쓴다. 병·의원이나 약국을 하나라도 못 받으면 아무것도 쓰지 않는다.
// 진료과목·심평원 자료·공휴일은 못 받으면 지난 파일의 값을 이어 쓴다(--prev 가 있을 때).
//
// 하루 한도(개발계정, 2026-12-19 포털 확인): 국립중앙의료원 API 1,000번, 심평원·특일 정보 10,000번.
// 한 번 굽는 데 드는 호출(2026-12-20): 병·의원 16 + 진료과목 약 25 + 약국 6 + 심평원 약 17 + 공휴일 2.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  DEPT_CODES,
  SIDO_ORDER,
  digits,
  median,
  normName,
  parseItems,
  regionId,
  resultCode,
  sameInstitution,
  shapeHira,
  shapeHospital,
  shapePharmacy,
  totalCount,
} from '../src/lib/shape.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name) => process.argv.includes(`--${name}`);

function readEnvFile(file, key) {
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '') : undefined;
}

const OUT = path.resolve(arg('out') ?? path.join(root, 'dev-data'));
const CACHE = arg('cache') ? path.resolve(arg('cache')) : null;
const PREV = arg('prev') ? path.resolve(arg('prev')) : null;
const RUN = arg('run') ?? '';
const RAW_KEY =
  process.env.DATA_GO_KR_API_KEY ||
  readEnvFile(path.join(root, '.env'), 'DATA_GO_KR_API_KEY') ||
  readEnvFile(path.join(root, '..', '.env'), 'DATA_GO_KR_API_KEY');
if (!RAW_KEY) {
  console.error('DATA_GO_KR_API_KEY 가 없어요.');
  process.exit(1);
}
const KEY = RAW_KEY.includes('%') ? decodeURIComponent(RAW_KEY) : RAW_KEY;
const NOW_KST = new Date(Date.now() + 9 * 3600_000);
const TODAY = arg('today') ?? NOW_KST.toISOString().slice(0, 10);
const YEAR = Number(TODAY.slice(0, 4));

const BASE = 'https://apis.data.go.kr';
const ROWS = 5000;
let calls = 0;

async function pool(items, limit, work) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await work(item);
    }
  });
  await Promise.all(runners);
}

/** 한 쪽을 받는다. 응답 코드가 정상이 아니면 다시 시도한다 */
async function getXml(name, apiPath, params) {
  const cacheFile = CACHE ? path.join(CACHE, `${name}.xml`) : null;
  if (cacheFile && existsSync(cacheFile)) return readFile(cacheFile, 'utf8');
  const q = new URLSearchParams({ serviceKey: KEY, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      calls += 1;
      const res = await fetch(`${BASE}${apiPath}?${q}`, { signal: AbortSignal.timeout(180_000) });
      if (res.status === 401 || res.status === 403) {
        lastError = new Error(`HTTP ${res.status} (활용신청이 안 됐거나 하루 한도를 넘김)`);
        break;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const xml = await res.text();
      const code = resultCode(xml);
      if (code !== '00' && code !== '0') throw new Error(`${name} 응답 코드 ${code || '없음'}`);
      if (cacheFile) {
        mkdirSync(path.dirname(cacheFile), { recursive: true });
        await writeFile(cacheFile, xml);
      }
      return xml;
    } catch (error) {
      lastError = error;
      await sleep(2000 * (attempt + 1));
    }
  }
  throw new Error(`${name}: ${String(lastError?.message ?? lastError).replaceAll(KEY, '***')}`);
}

/** 쪽을 넘기며 끝까지 받는다. 받은 줄 수가 전체 수와 다르면 실패 */
async function getAll(name, apiPath, params, rows = ROWS) {
  const first = await getXml(`${name}-1`, apiPath, { ...params, pageNo: 1, numOfRows: rows });
  const total = totalCount(first);
  const items = parseItems(first);
  const pages = [];
  for (let page = 2; page <= Math.ceil(total / rows); page += 1) pages.push(page);
  await pool(pages, 3, async (page) => {
    items.push(...parseItems(await getXml(`${name}-${page}`, apiPath, { ...params, pageNo: page, numOfRows: rows })));
  });
  if (items.length < total * 0.98) throw new Error(`${name}: ${total}줄 가운데 ${items.length}줄만 받음`);
  return items;
}

async function readPrev(file) {
  if (!PREV) return null;
  try {
    return JSON.parse(await readFile(path.join(PREV, file), 'utf8'));
  } catch {
    return null;
  }
}

const prevBuild = await readPrev('build.json');
const prevIndex = await readPrev('index.json');

// ---------- 받기 ----------

console.log(`받기 시작 (${TODAY})`);
const hospitalItems = await getAll('hospital', '/B552657/HsptlAsembySearchService/getHsptlMdcncFullDown', {});
console.log(`병·의원 ${hospitalItems.length}줄`);
const pharmacyItems = await getAll('pharmacy', '/B552657/ErmctInsttInfoInqireService/getParmacyFullDown', {});
console.log(`약국 ${pharmacyItems.length}줄`);

// 진료과목: 과목 조건으로 전국을 받아 기관 번호마다 묶음 숫자를 만든다
const deptMask = new Map();
let deptOk = true;
try {
  for (const { code, bit } of DEPT_CODES) {
    const rows = await getAll(`dept-${code}`, '/B552657/HsptlAsembySearchService/getHsptlMdcncListInfoInqire', { QD: code });
    for (const row of rows) if (row.hpid) deptMask.set(row.hpid, (deptMask.get(row.hpid) ?? 0) | (1 << bit));
    console.log(`진료과목 ${code} ${rows.length}곳`);
  }
} catch (error) {
  deptOk = false;
  console.error(`진료과목을 받지 못함: ${error.message}`);
}

// 공휴일: 올해와 내년
let holidays = [];
try {
  for (const year of [YEAR, YEAR + 1]) {
    const xml = await getXml(`holiday-${year}`, '/B090041/openapi/service/SpcdeInfoService/getRestDeInfo', { solYear: year, numOfRows: 100 });
    for (const item of parseItems(xml)) {
      if (item.isHoliday === 'Y' && /^\d{8}$/.test(item.locdate ?? '')) holidays.push({ d: item.locdate, n: item.dateName ?? '공휴일' });
    }
  }
  holidays.sort((a, b) => a.d.localeCompare(b.d));
  console.log(`공휴일 ${holidays.length}일`);
} catch (error) {
  console.error(`공휴일을 받지 못함: ${error.message}`);
  holidays = Array.isArray(prevIndex?.holidays) ? prevIndex.holidays : [];
}
if (holidays.length === 0) throw new Error('공휴일 목록이 비어 있다(지난 파일도 없음). 공휴일 없이 굽지 않는다.');

// 심평원 병원정보(의사 수·전문의 수·개설일). 못 받으면 지난 파일의 값을 이어 쓰고(--prev), 지난 값도 없으면 병원 정보 칸 없이 굽는다
let hiraRows = [];
if (!flag('skip-hira')) {
  try {
    const items = await getAll('hira', '/B551182/hospInfoServicev2/getHospBasisList', {}, ROWS);
    hiraRows = items.map(shapeHira).filter(Boolean);
    console.log(`심평원 ${hiraRows.length}줄`);
  } catch (error) {
    console.error(`심평원 자료를 받지 못함: ${error.message}`);
  }
}

// ---------- 모양 바꾸기 ----------

const regions = new Map(); // id → { id, s, n, h: [], p: [] }
function regionOf(s, n) {
  const id = regionId(s, n);
  let region = regions.get(id);
  if (!region) {
    region = { id, s, n, h: [], p: [] };
    regions.set(id, region);
  } else if (region.s !== s || region.n !== n) {
    throw new Error(`동네 id 가 겹친다: ${region.s} ${region.n} / ${s} ${n}`);
  }
  return region;
}

const skipped = { hospital: 0, pharmacy: 0 };
const unknownSido = new Map();
const seen = new Set();
for (const item of hospitalItems) {
  const shaped = shapeHospital(item, deptMask.get(item.hpid) ?? 0);
  if (!shaped || seen.has(shaped.row.i)) {
    if (!shaped) {
      skipped.hospital += 1;
      const head = (item.dutyAddr ?? '').split(' ').slice(0, 2).join(' ');
      unknownSido.set(head, (unknownSido.get(head) ?? 0) + 1);
    }
    continue;
  }
  seen.add(shaped.row.i);
  regionOf(shaped.s, shaped.n).h.push(shaped.row);
}
for (const item of pharmacyItems) {
  const shaped = shapePharmacy(item);
  if (!shaped || seen.has(shaped.row.i)) {
    if (!shaped) skipped.pharmacy += 1;
    continue;
  }
  seen.add(shaped.row.i);
  regionOf(shaped.s, shaped.n).p.push(shaped.row);
}

// 심평원 자료 맞추기: 200m 격자와 전화번호로 후보를 찾는다
const grid = new Map();
const byTel = new Map();
const cell = (lat, lon) => `${Math.floor(lat * 500)}:${Math.floor(lon * 500)}`;
for (const row of hiraRows) {
  const key = cell(row.lat, row.lon);
  if (!grid.has(key)) grid.set(key, []);
  grid.get(key).push(row);
  if (row.tel.length >= 8) {
    if (!byTel.has(row.tel)) byTel.set(row.tel, []);
    byTel.get(row.tel).push(row);
  }
}
let matched = 0;
let hospitalCount = 0;
for (const region of regions.values()) {
  for (const h of region.h) {
    hospitalCount += 1;
    if (hiraRows.length === 0) continue;
    const me = { name: normName(h.n), tel: digits(h.l), lat: h.y, lon: h.x };
    const candidates = [];
    const cy = Math.floor(h.y * 500);
    const cx = Math.floor(h.x * 500);
    for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) candidates.push(...(grid.get(`${cy + dy}:${cx + dx}`) ?? []));
    candidates.push(...(byTel.get(me.tel) ?? []));
    const hits = [...new Set(candidates)].filter((row) => sameInstitution(me, row));
    // 후보가 둘 이상이면 잘못 붙일 수 있어 붙이지 않는다
    if (hits.length === 1 && hits[0].doctors > 0) {
      h.q = [hits[0].doctors, hits[0].specialists, hits[0].year];
      matched += 1;
    }
  }
}
const matchRate = hospitalCount ? matched / hospitalCount : 0;
// 심평원 자료를 이번에 한 줄도 못 받았으면(작업 서버에서 응답 코드 99로 끊긴 적이 있다, 2026-12-20)
// 지난 파일의 병원 정보를 기관 번호로 이어 쓴다. 지난 파일에 병원 정보가 있을 때만.
const hiraCarried = hiraRows.length === 0 && prevIndex?.hira === true;
// 맞춘 비율이 60%에 못 미치면 병원 정보 칸을 싣지 않는다(PRD 세부 규칙)
const withHira = hiraCarried || matchRate >= 0.6;
if (!withHira) for (const region of regions.values()) for (const h of region.h) delete h.q;

const pharmacyCount = [...regions.values()].reduce((sum, r) => sum + r.p.length, 0);
console.log(`병·의원 ${hospitalCount}곳(뺀 것 ${skipped.hospital}), 약국 ${pharmacyCount}곳(뺀 것 ${skipped.pharmacy}), 동네 ${regions.size}곳`);
console.log(hiraCarried ? '심평원 자료를 못 받아 지난 파일의 병원 정보를 이어 쓴다' : `심평원 맞춘 비율 ${(matchRate * 100).toFixed(1)}% → 병원 정보 칸 ${withHira ? '싣는다' : '싣지 않는다'}`);
if (unknownSido.size) console.log('주소를 못 읽은 앞머리:', [...unknownSido.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12));

// 지난번의 절반 아래로 줄면 잘못 받은 것으로 본다
for (const [name, now, before] of [
  ['병·의원', hospitalCount, prevBuild?.hospitals],
  ['약국', pharmacyCount, prevBuild?.pharmacies],
]) {
  if (typeof before === 'number' && now < before * 0.5) throw new Error(`${name} 수가 지난번(${before})의 절반 아래(${now})로 줄었다. 쓰지 않는다.`);
}
if (hospitalCount < 30_000 || pharmacyCount < 10_000) throw new Error('받은 수가 너무 적다. 쓰지 않는다.');
if (!deptOk && !PREV) throw new Error('진료과목을 받지 못했고 이어 쓸 지난 파일도 없다.');

// ---------- 쓰기 ----------

const round5 = (value) => Math.round(value * 1e5) / 1e5;
await rm(path.join(OUT, 'r'), { recursive: true, force: true });
await mkdir(path.join(OUT, 'r'), { recursive: true });

const indexRegions = [];
let carried = 0;
for (const region of regions.values()) {
  // 진료과목이나 심평원 자료를 못 받은 실행이면 지난 파일의 값을 이어 쓴다
  if (!deptOk || hiraCarried) {
    const before = await readPrev(`r/${region.id}.json`);
    const old = new Map((before?.h ?? []).map((h) => [h.i, h]));
    for (const h of region.h) {
      const was = old.get(h.i);
      if (!was) continue;
      if (!deptOk) h.d |= was.d ?? 0;
      if (hiraCarried && Array.isArray(was.q)) {
        h.q = was.q;
        carried += 1;
      }
    }
  }
  const all = [...region.h, ...region.p];
  const byDong = new Map();
  for (const place of all) {
    if (!place.g) continue;
    if (!byDong.has(place.g)) byDong.set(place.g, []);
    byDong.get(place.g).push(place);
  }
  const dongs = [...byDong.entries()]
    .filter(([, list]) => list.length >= 2)
    .map(([name, list]) => ({ n: name, y: round5(median(list.map((p) => p.y))), x: round5(median(list.map((p) => p.x))), c: list.length }))
    .sort((a, b) => a.n.localeCompare(b.n, 'ko'));
  region.h.sort((a, b) => a.n.localeCompare(b.n, 'ko'));
  region.p.sort((a, b) => a.n.localeCompare(b.n, 'ko'));
  const y = round5(median(all.map((p) => p.y)));
  const x = round5(median(all.map((p) => p.x)));
  await writeFile(
    path.join(OUT, 'r', `${region.id}.json`),
    JSON.stringify({ v: 1, id: region.id, s: region.s, n: region.n, date: TODAY, y, x, dongs, h: region.h, p: region.p }),
  );
  indexRegions.push({ id: region.id, s: region.s, n: region.n, y, x, h: region.h.length, p: region.p.length });
}
indexRegions.sort((a, b) => SIDO_ORDER.indexOf(a.s) - SIDO_ORDER.indexOf(b.s) || a.n.localeCompare(b.n, 'ko'));

await writeFile(path.join(OUT, 'index.json'), JSON.stringify({ v: 1, date: TODAY, hira: withHira, holidays, regions: indexRegions }));
await writeFile(
  path.join(OUT, 'build.json'),
  JSON.stringify({ date: TODAY, run: RUN, hospitals: hospitalCount, pharmacies: pharmacyCount, regions: regions.size, hiraMatch: hiraCarried ? (prevBuild?.hiraMatch ?? 0) : Math.round(matchRate * 1000) / 10, hira: withHira, hiraCarried, dept: deptOk, calls }),
);
if (hiraCarried) console.log(`지난 병원 정보를 이어 쓴 곳 ${carried}곳`);
console.log(`쓰기 끝: ${OUT} (API 호출 ${calls}번)`);
