// 전국 병·의원과 약국을 받아 시군구 파일로 굽는다.
//   node data-pipeline/build.mjs --out dev-data [--cache data-pipeline/.raw] [--prev <지난 data 폴더>] [--run <번호>] [--skip-hira]
//   --cache <폴더>: 받은 응답을 그 폴더에 두고, 있으면 다시 받지 않는다(만드는 동안 하루 한도를 아끼려고).
//   --prev <폴더>: 지난 build.json 과 비교해 병·의원이나 약국 수가 절반 아래로 줄면 아무것도 쓰지 않고 실패로 끝난다.
//   --run <번호>: 자동 실행(.github/workflows/weekly.yml)이 넘긴다. build.json 에 적어 같은 실행의 다음 시도가 건너뛰게 한다.
// 다 받았을 때만 파일을 쓴다. 병·의원이나 약국을 하나라도 못 받으면 아무것도 쓰지 않는다.
// 진료과목·심평원 자료·공휴일은 못 받으면 지난 파일의 값을 이어 쓴다(--prev 가 있을 때).
//
// 하루 한도(개발계정, 2026-12-19 포털 확인): 국립중앙의료원 API 1,000번, 심평원·특일 정보 10,000번.
// 한 번 굽는 데 드는 호출(2026-12-20): 병·의원 16 + 진료과목 약 25 + 약국 6 + 심평원 약 17 + 공휴일 2 + 달빛 1.
//
// 소아과 가리기(2026-12-26): 진료과목 신고만으로는 내과·정형외과가 섞여서, 이름·달빛어린이병원·소아 전문의 수로 가린다.
//   달빛어린이병원: getBabyListInfoInqire. 2026-12-26 157곳이 응급의료포털 공식 명단과 기관 번호까지 모두 같았다.
//   소아 전문의 수: ped.json(ped.mjs 가 만든다). --ped-limit <수>를 주면 오래된 것부터 그만큼 다시 받는다.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  DEPT_CODES,
  SIDO_ORDER,
  hoursOf,
  isPed,
  median,
  mergeHours,
  metersBetween,
  parseItems,
  pedAskOrder,
  regionId,
  resultCode,
  shapeHira,
  shapeHospital,
  shapePharmacy,
  totalCount,
} from '../src/lib/shape.ts';
import { hiraFinder, mergePed, readPed, refreshPed, writePed } from './ped.mjs';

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

// 달빛어린이병원과 그 진료 시간. 못 받으면 지난 목록(moon.json)을 이어 쓴다
let moon = {};
try {
  const rows = await getAll('moon', '/B552657/HsptlAsembySearchService/getBabyListInfoInqire', {}, 500);
  for (const row of rows) if (row.hpid) moon[row.hpid] = hoursOf(row);
  if (Object.keys(moon).length < 50) throw new Error(`${Object.keys(moon).length}곳뿐`);
  console.log(`달빛어린이병원 ${Object.keys(moon).length}곳`);
} catch (error) {
  console.error(`달빛어린이병원 목록을 받지 못함: ${error.message}`);
  moon = (await readPrev('moon.json'))?.list ?? {};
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

// 심평원 자료 맞추기: 200m 격자와 전화번호로 후보를 찾는다(ped.mjs)
const findHira = hiraFinder(hiraRows);
const hiraKey = new Map();
let matched = 0;
let hospitalCount = 0;
for (const region of regions.values()) {
  for (const h of region.h) {
    hospitalCount += 1;
    if (hiraRows.length === 0) continue;
    const hit = findHira(h);
    if (!hit) continue;
    hiraKey.set(h.i, hit.key);
    if (hit.doctors > 0) {
      h.q = [hit.doctors, hit.specialists, hit.year];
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

// 소아 전문의 수: 저장소에 든 것과 지난 자료를 합치고, 시킨 만큼 다시 받는다
const PED_SEED = path.join(root, 'data-pipeline', 'ped.json');
let ped = mergePed(await readPed(PED_SEED), PREV ? await readPed(path.join(PREV, 'ped.json')) : {});
const PED_LIMIT = Number(arg('ped-limit') ?? 0);
if (PED_LIMIT > 0 && hiraKey.size > 0) {
  const targets = [];
  for (const region of regions.values()) {
    for (const h of region.h) {
      const order = pedAskOrder(h);
      const key = hiraKey.get(h.i);
      if (order !== null && key) targets.push({ id: h.i, key, order });
    }
  }
  try {
    await refreshPed({ targets, at: ped, limit: PED_LIMIT, key: KEY, today: Number(TODAY.replaceAll('-', '')), minAgeDays: 28, concurrency: 8, deadlineMs: 8 * 60_000 });
  } catch (error) {
    console.error(`소아 전문의 수를 다시 받지 못함(있던 값을 쓴다): ${String(error?.message ?? error).replaceAll(KEY, '***')}`);
  }
}

const round5 = (value) => Math.round(value * 1e5) / 1e5;
await rm(path.join(OUT, 'r'), { recursive: true, force: true });
await mkdir(path.join(OUT, 'r'), { recursive: true });

const indexRegions = [];
let carried = 0;
let pedCount = 0;
let moonCount = 0;
const ready = [];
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
  for (const h of region.h) {
    if (moon[h.i] !== undefined) {
      h.b = 1;
      h.d |= 1;
      const merged = mergeHours(h.w, moon[h.i]);
      h.w = merged.w;
      if (merged.w2) h.w2 = merged.w2;
      moonCount += 1;
    }
    const docs = ped[h.i]?.[0] ?? 0;
    if ((h.d & 1) !== 0 && isPed(h, h.b === 1, docs)) {
      h.c = 1;
      pedCount += 1;
    }
    if (docs > 0) h.cs = docs;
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
  ready.push({ region, y, x, dongs });
  indexRegions.push({ id: region.id, s: region.s, n: region.n, y, x, h: region.h.length, p: region.p.length });
}
// 옆 동네 것을 붙인다: 어느 동 가운데에서든 10km 안에 있는 소아과와 밤늦게 여는 약국.
// 가까운 데 여는 곳이 없는 밤·휴일에 시·군·구 경계를 넘어 찾기 위한 줄이라, 낮에만 여는 먼 곳은 3km 안만 싣는다.
// 소아과가 드문 군에서 막다른 화면이 나오지 않도록, 10km 밖이라도 가장 가까운 몇 곳은 꼭 넣는다(ALWAYS).
const FAR_M = 10_000;
const NEAR_M = 3_000;
const REACH_M = 60_000;
/** 거리와 상관없이 꼭 넣는 옆 동네 수: 소아과(제 동네 것과 합쳐서), 때마다 여는 소아과(아래 WHEN), 응급실을 운영하는 병원 */
const ALWAYS = { ped: 6, when: 3, er: 3 };
/** 그 요일 칸(0 월 … 6 일, 7 공휴일)이 min 분에도 여는지 */
const opensAt = (row, day, min) =>
  [row.w, row.w2 ?? ''].some((w) => {
    const part = w.split(',')[day] ?? '';
    if (part.length !== 8) return false;
    const s = Number(part.slice(0, 2)) * 60 + Number(part.slice(2, 4));
    const c = Number(part.slice(4, 6)) * 60 + Number(part.slice(6));
    return s <= min && (c > min || c <= s);
  });
const hasDay = (row, day) => (row.w.split(',')[day] ?? '').length === 8;
/** 화면의 때 탭마다 "가장 가까운 곳"이 맞도록 하나씩 본다: 평일 밤, 토요일 오후, 일요일, 공휴일, 일요일 밤 */
const WHEN = [(r) => opensAt(r, 0, 1260), (r) => opensAt(r, 5, 960), (r) => hasDay(r, 6), (r) => hasDay(r, 7), (r) => opensAt(r, 6, 1260)];
/** 밤(20시 뒤)이나 토요일 오후·일요일·공휴일에 여는지 */
function offHours(w) {
  return w.split(',').some((part, day) => {
    if (part.length !== 8) return false;
    if (day >= 6) return true;
    const s = Number(part.slice(0, 4));
    const c = Number(part.slice(4));
    return c <= s || c > (day === 5 ? 1300 : 2000);
  });
}
function lateHours(w) {
  return w.split(',').some((part) => part.length === 8 && (Number(part.slice(4)) <= Number(part.slice(0, 4)) || Number(part.slice(4)) > 2130));
}
const slim = (row, region) => {
  const out = { i: row.i, n: row.n, d: row.d ?? 0, g: row.g, y: row.y, x: row.x, w: row.w, r: region.id, rn: `${region.s} ${region.n}` };
  for (const key of ['t', 'w2', 'c', 'b', 'e']) if (row[key]) out[key] = row[key];
  return out;
};
const pool1 = [];
const erPool = [];
for (const { region } of ready) {
  for (const h of region.h) if (h.c === 1) pool1.push({ kind: 'nh', region, row: h, off: offHours(h.w) || Boolean(h.w2) });
  for (const h of region.h) if (h.e) erPool.push({ region, row: h });
  for (const p of region.p) if (lateHours(p.w)) pool1.push({ kind: 'np', region, row: p, off: true });
}
const peds = pool1.filter((item) => item.kind === 'nh');
const pedsWhen = WHEN.map((opens) => peds.filter((item) => opens(item.row)));
let nearRows = 0;
for (const { region, y, x, dongs } of ready) {
  const points = dongs.length ? dongs : [{ y, x }];
  const box = [Math.min(...points.map((p) => p.y)) - 0.1, Math.max(...points.map((p) => p.y)) + 0.1, Math.min(...points.map((p) => p.x)) - 0.13, Math.max(...points.map((p) => p.x)) + 0.13];
  const near = { nh: [], np: [] };
  for (const item of pool1) {
    if (item.region === region || item.row.y < box[0] || item.row.y > box[1] || item.row.x < box[2] || item.row.x > box[3]) continue;
    const limit = item.off ? FAR_M : NEAR_M;
    if (points.some((p) => metersBetween(p.y, p.x, item.row.y, item.row.x) <= limit)) near[item.kind].push(slim(item.row, item.region));
  }
  const closest = (items, count) =>
    count <= 0
      ? []
      : items
          .filter((item) => item.region !== region)
          .map((item) => ({ item, m: metersBetween(y, x, item.row.y, item.row.x) }))
          .filter((o) => o.m <= REACH_M)
          .sort((a, b) => a.m - b.m)
          .slice(0, count)
          .map((o) => o.item);
  const have = new Set(near.nh.map((row) => row.i));
  const own = region.h.filter((h) => h.c === 1).length;
  for (const item of [...closest(peds, ALWAYS.ped - own - near.nh.length), ...pedsWhen.flatMap((pool) => closest(pool, ALWAYS.when)), ...closest(erPool, ALWAYS.er)]) {
    if (have.has(item.row.i)) continue;
    have.add(item.row.i);
    near.nh.push(slim(item.row, item.region));
  }
  nearRows += near.nh.length + near.np.length;
  await writeFile(
    path.join(OUT, 'r', `${region.id}.json`),
    JSON.stringify({ v: 1, id: region.id, s: region.s, n: region.n, date: TODAY, y, x, dongs, h: region.h, p: region.p, nh: near.nh, np: near.np }),
  );
}
console.log(`소아과 ${pedCount}곳(달빛 ${moonCount}), 옆 동네 줄 ${nearRows}`);
if (pedCount < 1500) console.error('소아과 수가 이상하게 적다. ped.json 과 이름 규칙을 확인하세요.');

indexRegions.sort((a, b) => SIDO_ORDER.indexOf(a.s) - SIDO_ORDER.indexOf(b.s) || a.n.localeCompare(b.n, 'ko'));

await writeFile(path.join(OUT, 'index.json'), JSON.stringify({ v: 1, date: TODAY, hira: withHira, holidays, regions: indexRegions }));
await writeFile(
  path.join(OUT, 'build.json'),
  JSON.stringify({ date: TODAY, run: RUN, hospitals: hospitalCount, pharmacies: pharmacyCount, regions: regions.size, hiraMatch: hiraCarried ? (prevBuild?.hiraMatch ?? 0) : Math.round(matchRate * 1000) / 10, hira: withHira, hiraCarried, dept: deptOk, ped: pedCount, moon: moonCount, calls }),
);
await writeFile(path.join(OUT, 'moon.json'), JSON.stringify({ v: 1, date: TODAY, list: moon }));
await writePed(path.join(OUT, 'ped.json'), ped);
if (hiraCarried) console.log(`지난 병원 정보를 이어 쓴 곳 ${carried}곳`);
console.log(`쓰기 끝: ${OUT} (API 호출 ${calls}번)`);
