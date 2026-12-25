// 소아청소년과 전문의가 있는 곳을 가리는 자료(ped.json)를 받아 이어 쓴다.
//   node data-pipeline/ped.mjs --limit 9500        (dev-data 와 .raw 의 심평원 목록을 읽어 처음 한 번 채운다)
// build.mjs 도 refreshPed 를 불러 오래된 것부터 조금씩 다시 받는다(--ped-limit).
//
// 자료: 심평원 의료기관별 상세정보서비스 과목별 전문의(getDgsbjtInfo2.8). 기관 하나에 한 번씩 불러야 한다.
// 하루 한도 10,000번(개발계정). 서버가 자주 끊겨서(응답 코드 99) 받은 만큼 저장하고 다음에 이어받는다.
// ped.json 모양: { v: 1, at: { "<기관 번호>": [소아 전문의 수, 받은 날 YYYYMMDD] } }
import { existsSync, readFileSync } from 'node:fs';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { digits, normName, parseItems, pedAskOrder, pedSpecialists, resultCode, sameInstitution, shapeHira } from '../src/lib/shape.ts';

const URL_BASE = 'https://apis.data.go.kr/B551182/MadmDtlInfoService2.8/getDgsbjtInfo2.8';

/** 심평원 목록에서 같은 기관을 찾는 함수를 만든다. 후보가 둘 이상이면 잘못 붙일 수 있어 null */
export function hiraFinder(rows) {
  const grid = new Map();
  const byTel = new Map();
  const cell = (cy, cx) => `${cy}:${cx}`;
  for (const row of rows) {
    const key = cell(Math.floor(row.lat * 500), Math.floor(row.lon * 500));
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(row);
    if (row.tel.length >= 8) {
      if (!byTel.has(row.tel)) byTel.set(row.tel, []);
      byTel.get(row.tel).push(row);
    }
  }
  return (h) => {
    const me = { name: normName(h.n), tel: digits(h.l), lat: h.y, lon: h.x };
    const cy = Math.floor(h.y * 500);
    const cx = Math.floor(h.x * 500);
    const near = [];
    for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) near.push(...(grid.get(cell(cy + dy, cx + dx)) ?? []));
    near.push(...(byTel.get(me.tel) ?? []));
    const hits = [...new Set(near)].filter((row) => sameInstitution(me, row));
    return hits.length === 1 ? hits[0] : null;
  };
}

export async function readPed(file) {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    return raw && typeof raw.at === 'object' && raw.at ? raw.at : {};
  } catch {
    return {};
  }
}

/** 다 쓴 뒤에 이름을 바꾼다. 쓰다가 끊겨도 지난 파일이 남는다 */
export async function writePed(file, at) {
  const sorted = Object.fromEntries(Object.entries(at).sort(([a], [b]) => (a < b ? -1 : 1)));
  await writeFile(`${file}.tmp`, JSON.stringify({ v: 1, at: sorted }));
  await rename(`${file}.tmp`, file);
}

/** 두 자료를 합친다. 같은 기관이면 나중에 받은 값을 쓴다 */
export function mergePed(a, b) {
  const out = { ...a };
  for (const [id, value] of Object.entries(b)) if (!out[id] || out[id][1] < value[1]) out[id] = value;
  return out;
}

/**
 * targets: { id, key(요양기호), order } 목록. 받은 적 없는 곳을 먼저(order 순), 그다음 오래된 곳부터 limit 번 부른다.
 * 연달아 실패하면(서버가 끊겼거나 한도를 넘김) 멈추고 받은 만큼 돌려준다. at 을 바로 고친다.
 */
export async function refreshPed({ targets, at, limit, key, today, minAgeDays = 0, concurrency = 4, deadlineMs = Infinity, onSave = null, log = console.log }) {
  const cutoff = Number(new Date(Date.parse(`${String(today).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')}T00:00:00Z`) - minAgeDays * 86_400_000).toISOString().slice(0, 10).replaceAll('-', ''));
  const queue = targets
    .filter((t) => !at[t.id] || at[t.id][1] < cutoff)
    .sort((a, b) => (at[a.id]?.[1] ?? 0) - (at[b.id]?.[1] ?? 0) || a.order - b.order || (a.id < b.id ? -1 : 1))
    .slice(0, limit);
  let next = 0;
  let done = 0;
  let calls = 0;
  let badRun = 0;
  let stop = '';
  const startedAt = Date.now();
  const ask = async (t) => {
    const q = new URLSearchParams({ serviceKey: key, ykiho: t.key, pageNo: '1', numOfRows: '60' });
    for (let attempt = 0; attempt < 3 && !stop; attempt += 1) {
      if (calls >= limit) {
        stop = '이번에 부를 수를 다 씀';
        return;
      }
      calls += 1;
      try {
        const res = await fetch(`${URL_BASE}?${q}`, { signal: AbortSignal.timeout(20_000) });
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          stop = `HTTP ${res.status}`;
          return;
        }
        const xml = await res.text();
        const code = resultCode(xml);
        if (!res.ok || (code !== '00' && code !== '0')) {
          if (/LIMITED_NUMBER|한도|quota/i.test(xml)) {
            stop = '하루 한도를 넘김';
            return;
          }
          throw new Error(`HTTP ${res.status} 응답 코드 ${code || '없음'}`);
        }
        at[t.id] = [pedSpecialists(parseItems(xml)), Number(today)];
        badRun = 0;
        done += 1;
        if (done % 250 === 0) {
          log(`소아 전문의 ${done}/${queue.length}곳 (부른 수 ${calls})`);
          if (onSave) await onSave(at);
        }
        return;
      } catch (error) {
        badRun += 1;
        if (badRun >= 40) {
          stop = `연달아 실패: ${String(error?.message ?? error).replaceAll(key, '***')}`;
          return;
        }
        await sleep(1500 * (attempt + 1));
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (next < queue.length && !stop) {
        if (Date.now() - startedAt > deadlineMs) {
          stop = '정한 시간이 지남';
          return;
        }
        const t = queue[next];
        next += 1;
        await ask(t);
      }
    }),
  );
  if (onSave) await onSave(at);
  log(`소아 전문의 받은 곳 ${done}/${queue.length}, 부른 수 ${calls}${stop ? `, 멈춤: ${stop}` : ''}`);
  return { done, calls, stop };
}

// ---------- 명령줄로 부를 때: 처음 채우기 ----------

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const root = path.resolve(path.dirname(self), '..');
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? process.argv[i + 1] : fallback;
  };
  const envLine = [path.join(root, '.env'), path.join(root, '..', '.env')]
    .filter((f) => existsSync(f))
    .flatMap((f) => readFileSync(f, 'utf8').split(/\r?\n/))
    .find((l) => l.startsWith('DATA_GO_KR_API_KEY='));
  const rawKey = process.env.DATA_GO_KR_API_KEY || envLine?.slice('DATA_GO_KR_API_KEY='.length).trim().replace(/^["']|["']$/g, '');
  if (!rawKey) throw new Error('DATA_GO_KR_API_KEY 가 없어요.');
  const key = rawKey.includes('%') ? decodeURIComponent(rawKey) : rawKey;
  const today = Number(new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10).replaceAll('-', ''));
  const file = path.join(root, 'data-pipeline', 'ped.json');
  const rawDir = path.join(root, 'data-pipeline', '.raw');
  const rows = [];
  for (const f of await readdir(rawDir)) if (/^hira-\d+\.xml$/.test(f)) rows.push(...parseItems(await readFile(path.join(rawDir, f), 'utf8')).map(shapeHira).filter(Boolean));
  const find = hiraFinder(rows);
  const targets = [];
  let unmatched = 0;
  const dir = path.join(root, 'dev-data', 'r');
  for (const f of await readdir(dir)) {
    for (const h of JSON.parse(await readFile(path.join(dir, f), 'utf8')).h) {
      const order = pedAskOrder(h);
      if (order === null) continue;
      const hit = find(h);
      if (hit?.key) targets.push({ id: h.i, key: hit.key, order });
      else unmatched += 1;
    }
  }
  const at = await readPed(file);
  const byOrder = [0, 1, 2, 3].map((o) => targets.filter((t) => t.order === o).length);
  console.log(`물어볼 곳 ${targets.length}(차례별 ${byOrder.join('/')}), 짝 못 찾음 ${unmatched}, 이미 받음 ${Object.keys(at).length}`);
  await refreshPed({ targets, at, limit: Number(arg('limit', '100')), key, today, concurrency: Number(arg('concurrency', '4')), onSave: (v) => writePed(file, v) });
  const values = Object.values(at);
  console.log(`모두 ${values.length}곳, 소아 전문의 있음 ${values.filter((v) => v[0] > 0).length}곳`);
}
