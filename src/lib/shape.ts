/**
 * 공공데이터 응답(XML)을 앱 데이터 파일 모양으로 바꾸는 순수 함수들.
 * 데이터 파이프라인(data-pipeline/build.mjs)과 테스트가 함께 쓴다. 화면 코드는 이 파일을 읽지 않는다.
 *
 * 응답 항목은 2026-12-20 실제 응답으로 확인했다.
 * - 국립중앙의료원 병·의원/약국: dutyName, dutyAddr, dutyTel1, dutyDiv(기관 종류 글자), dutyEryn(응급실 1/2),
 *   dutyTime1s~8s·1c~8c(월~일·공휴일 시작·종료 "0900"), wgs84Lat·wgs84Lon, hpid, dutyMapimg(찾아가는 길)
 * - 진료과목은 목록 응답에 없다. 과목 조건(QD=D002 등)으로 따로 받아 기관 번호로 붙인다.
 */
import { notMedical, pedByName } from './places.ts';

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };

export function decodeXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos);/g, (m) => ENTITIES[m]).trim();
}

/** <item>…</item> 마다 태그 이름 → 값 */
export function parseItems(xml: string): Record<string, string>[] {
  const items: Record<string, string>[] = [];
  for (const block of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item: Record<string, string> = {};
    for (const field of block[1].matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) item[field[1]] = decodeXml(field[2]);
    items.push(item);
  }
  return items;
}

export function totalCount(xml: string): number {
  return Number(/<totalCount>(\d+)<\/totalCount>/.exec(xml)?.[1] ?? 0);
}

export function resultCode(xml: string): string {
  return /<resultCode>([^<]*)<\/resultCode>/.exec(xml)?.[1] ?? '';
}

// ---------- 주소 → 시·도, 시군구, 동 ----------

const SIDO_NAMES: [string, string][] = [
  ['서울특별시', '서울'],
  ['부산광역시', '부산'],
  ['대구광역시', '대구'],
  ['인천광역시', '인천'],
  ['광주광역시', '광주'],
  ['대전광역시', '대전'],
  ['울산광역시', '울산'],
  ['세종특별자치시', '세종'],
  ['경기도', '경기'],
  ['강원특별자치도', '강원'],
  ['강원도', '강원'],
  ['충청북도', '충북'],
  ['충청남도', '충남'],
  ['전북특별자치도', '전북'],
  ['전라북도', '전북'],
  ['전라남도', '전남'],
  ['경상북도', '경북'],
  ['경상남도', '경남'],
  ['제주특별자치도', '제주'],
];
const SIDO_MAP = new Map<string, string>(SIDO_NAMES);
for (const [, short] of SIDO_NAMES) SIDO_MAP.set(short, short);

/** 화면에 보이는 시·도 순서 */
export const SIDO_ORDER = ['서울', '경기', '인천', '부산', '대구', '광주', '대전', '울산', '세종', '강원', '충북', '충남', '전북', '전남', '경북', '경남', '제주'] as const;

export function sidoShort(token: string): string | null {
  return SIDO_MAP.get(token) ?? null;
}

/** 통합된 시·도 이름. 자료에는 옛 이름(광주광역시·전라남도)과 새 이름이 섞여 온다(2026-12-20 확인) */
const MERGED_SIDO = '전남광주통합특별시';
/** 통합 시·도 안에서 옛 광주광역시였던 구. 나머지는 전남으로 묶는다 */
const GWANGJU_GU = new Set(['동구', '서구', '남구', '북구', '광산구']);

export interface AddressParts {
  /** 시·도 짧은 이름 */
  s: string;
  /** 시군구("강남구", "수원시 팔달구", 세종은 "세종시") */
  n: string;
  /** 동·읍·면. 못 읽으면 빈 글 */
  g: string;
  /** 시·도와 시군구를 뗀 나머지 주소 */
  a: string;
}

const DONG_TOKEN = /^[가-힣]+\d*(읍|면|동|가)$/;
const DONG_IN_PAREN = /^[가-힣]+\d*(동|가)$/;

/** "역삼1동" → "역삼동". "종로1가", "성수동1가"는 그대로 */
export function plainDong(dong: string): string {
  return dong.replace(/^([가-힣]+?)\d+동$/, '$1동');
}

/** 주소에서 시·도, 시군구, 동을 읽는다. 시·도나 시군구를 못 읽으면 null */
export function addressParts(address: string): AddressParts | null {
  const tokens = address.replace(/\s+/g, ' ').trim().split(' ');
  // 화면의 시·도 고르기는 광주·전남으로 나눠 둔다(한 목록에 시군구 27곳이 몰리지 않게)
  const s = tokens[0] === MERGED_SIDO ? (GWANGJU_GU.has(tokens[1] ?? '') ? '광주' : '전남') : sidoShort(tokens[0] ?? '');
  if (!s) return null;
  let n = '';
  let rest: string[] = [];
  if (s === '세종') {
    n = '세종시';
    rest = tokens.slice(1);
  } else {
    const t1 = tokens[1] ?? '';
    if (!/^[가-힣]+(시|군|구)$/.test(t1)) return null;
    const t2 = tokens[2] ?? '';
    if (t1.endsWith('시') && /^[가-힣]+구$/.test(t2)) {
      n = `${t1} ${t2}`;
      rest = tokens.slice(3);
    } else {
      n = t1;
      rest = tokens.slice(2);
    }
  }
  let g = '';
  // 읍·면은 주소 앞쪽 낱말로 온다. 동 지역의 지번 주소도 "역삼동 123-4"처럼 온다
  for (const token of rest.slice(0, 2)) {
    if (DONG_TOKEN.test(token)) {
      g = token;
      if (/(읍|면)$/.test(token)) break;
    }
  }
  if (!g || !/(읍|면)$/.test(g)) {
    // 도로명 주소는 괄호 안 첫 낱말이 법정동이다: "(삼성동, ○○빌딩)"
    for (const paren of address.matchAll(/\(([^()]*)/g)) {
      const first = paren[1].split(',')[0].trim();
      if (DONG_IN_PAREN.test(first)) {
        g = g || first;
        break;
      }
    }
  }
  return { s, n, g: plainDong(g), a: rest.join(' ') };
}

/** 동네 파일 이름으로 쓰는 id. 시·도 짧은 이름과 시군구 이름에서 만든다(같은 이름이면 언제나 같은 id) */
export function regionId(s: string, n: string): string {
  let hash = 0x811c9dc5;
  for (const ch of `${s} ${n}`) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `r${hash.toString(36).padStart(7, '0')}`;
}

// ---------- 시간·좌표 ----------

function hhmm(value: string | undefined): string | null {
  if (!value || !/^\d{4}$/.test(value)) return null;
  const h = Number(value.slice(0, 2));
  const m = Number(value.slice(2));
  if (h > 30 || m > 59) return null;
  return value;
}

/** 여덟 칸(월~일, 공휴일) 시간을 "09001800,…"로. 없는 칸은 빈 글 */
export function hoursOf(item: Record<string, string>): string {
  const slots: string[] = [];
  for (let day = 1; day <= 8; day += 1) {
    const s = hhmm(item[`dutyTime${day}s`]);
    const c = hhmm(item[`dutyTime${day}c`]);
    slots.push(s && c ? `${s}${c}` : '');
  }
  return slots.join(',');
}

export function coordOf(item: Record<string, string>): [number, number] | null {
  const lat = Number(item.wgs84Lat);
  const lon = Number(item.wgs84Lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32.5 || lat > 39 || lon < 124 || lon > 132) return null;
  return [Math.round(lat * 1e5) / 1e5, Math.round(lon * 1e5) / 1e5];
}

/** 전화번호: 숫자와 하이픈만 남긴다. 숫자가 8자리 미만이거나 0만 이어지면 빈 글 */
export function telOf(value: string | undefined): string {
  const tel = (value ?? '').replace(/[^\d-]/g, '');
  const digits = tel.replace(/-/g, '');
  if (digits.length < 8 || /^0+$/.test(digits) || /0000000$/.test(digits)) return '';
  return tel;
}

// ---------- 기관 ----------

/** 진료과 칩. bit 는 동네 파일의 d(과목 묶음 숫자)에서 쓰는 자리 */
export const DEPT_CODES: { code: string; bit: number }[] = [
  { code: 'D002', bit: 0 }, // 소아청소년과
  { code: 'D013', bit: 1 }, // 이비인후과
  { code: 'D001', bit: 2 }, // 내과
  { code: 'D022', bit: 3 }, // 가정의학과
  { code: 'D008', bit: 4 }, // 정형외과
  { code: 'D005', bit: 5 }, // 피부과
  { code: 'D012', bit: 6 }, // 안과
  { code: 'D026', bit: 7 }, // 치과
];
export const BIT_DENTAL = 7;
export const BIT_KOREAN = 8;

/** 빼는 기관 종류: 구급차, 조산원 */
const SKIP_DIV = new Set(['W', 'P']);

export interface HospitalRow {
  i: string;
  n: string;
  /** 기관 종류 글자(A 종합병원, B 병원, C 의원, D 요양병원, E 한방병원, G 한의원, M 치과병원, N 치과의원, R 보건소, I 기타) */
  t: string;
  /** 진료과 묶음 */
  d: number;
  a: string;
  g: string;
  l: string;
  y: number;
  x: number;
  w: string;
  /** 응급실 운영 */
  e?: 1;
  /** 찾아가는 길 글 */
  m?: string;
  /** 심평원 자료: [의사 수, 전문의 수, 개설 연도] */
  q?: [number, number, number];
  /** 소아과: 이름이 소아과이거나, 소아청소년과 전문의가 있거나, 달빛어린이병원 */
  c?: 1;
  /** 소아청소년과 전문의 수(심평원, 물어본 곳만) */
  cs?: number;
  /** 달빛어린이병원 */
  b?: 1;
  /** 하루에 두 번 여는 요일의 둘째 시간표(w 와 같은 꼴) */
  w2?: string;
}

export interface PharmacyRow {
  i: string;
  n: string;
  a: string;
  g: string;
  l: string;
  y: number;
  x: number;
  w: string;
}

export interface Shaped<T> {
  s: string;
  n: string;
  row: T;
}

/** 병·의원 한 줄. 주소·좌표를 못 읽거나 빼는 종류면 null */
export function shapeHospital(item: Record<string, string>, deptMask: number): Shaped<HospitalRow> | null {
  const id = item.hpid ?? '';
  const name = (item.dutyName ?? '').replace(/\s+/g, ' ').trim();
  const div = item.dutyDiv ?? '';
  if (!id || !name || SKIP_DIV.has(div)) return null;
  const parts = addressParts(item.dutyAddr ?? '');
  const coord = coordOf(item);
  if (!parts || !coord) return null;
  let d = deptMask;
  if (div === 'M' || div === 'N') d |= 1 << BIT_DENTAL;
  if (div === 'G' || div === 'E') d |= 1 << BIT_KOREAN;
  const row: HospitalRow = { i: id, n: name, t: div, d, a: parts.a, g: parts.g, l: telOf(item.dutyTel1), y: coord[0], x: coord[1], w: hoursOf(item) };
  if (item.dutyEryn === '1') row.e = 1;
  const way = (item.dutyMapimg ?? '').replace(/\s+/g, ' ').trim();
  if (way && way.length >= 4) row.m = way.slice(0, 80);
  return { s: parts.s, n: parts.n, row };
}

export function shapePharmacy(item: Record<string, string>): Shaped<PharmacyRow> | null {
  const id = item.hpid ?? '';
  const name = (item.dutyName ?? '').replace(/\s+/g, ' ').trim();
  if (!id || !name) return null;
  const parts = addressParts(item.dutyAddr ?? '');
  const coord = coordOf(item);
  if (!parts || !coord) return null;
  return { s: parts.s, n: parts.n, row: { i: id, n: name, a: parts.a, g: parts.g, l: telOf(item.dutyTel1), y: coord[0], x: coord[1], w: hoursOf(item) } };
}

// ---------- 심평원 자료 맞추기 ----------

/** 이름 비교용: 빈칸과 법인 표기를 뺀다 */
export function normName(name: string): string {
  return name
    .replace(/\((의|재|사|학|복|유|주|합)\)/g, '')
    .replace(/의료법인|재단법인|사단법인|학교법인|사회복지법인|사회복지재단/g, '')
    .replace(/[\s()·.,-]/g, '')
    .toLowerCase();
}

export function digits(value: string | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

/** 두 좌표 사이 직선거리(m) */
export function metersBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6_371_000;
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export interface HiraRow {
  /** 심평원 요양기호(암호화된 값). 과목별 전문의 수를 물을 때 쓴다 */
  key: string;
  name: string;
  tel: string;
  lat: number;
  lon: number;
  doctors: number;
  specialists: number;
  year: number;
}

export function shapeHira(item: Record<string, string>): HiraRow | null {
  const lat = Number(item.YPos);
  const lon = Number(item.XPos);
  const name = normName(item.yadmNm ?? '');
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32.5 || lat > 39) return null;
  const n = (key: string) => Number(item[key] ?? 0) || 0;
  return {
    key: item.ykiho ?? '',
    name,
    tel: digits(item.telno),
    lat,
    lon,
    doctors: n('drTotCnt'),
    specialists: n('mdeptSdrCnt') + n('detySdrCnt') + n('cmdcSdrCnt'),
    year: Number((item.estbDd ?? '').slice(0, 4)) || 0,
  };
}

/**
 * 같은 기관인지. 국립중앙의료원 번호와 심평원 기호는 서로 달라서 이름·좌표·전화로 맞춘다.
 * (이름이 같고 100m 안) 또는 (이름이 같고 전화가 같음) 또는 (전화가 같고 100m 안)
 */
export function sameInstitution(a: { name: string; tel: string; lat: number; lon: number }, b: HiraRow): boolean {
  const near = metersBetween(a.lat, a.lon, b.lat, b.lon) <= 100;
  const nameEq = a.name === b.name || (a.name.length >= 4 && b.name.length >= 4 && (a.name.endsWith(b.name) || b.name.endsWith(a.name)));
  const telEq = a.tel.length >= 8 && a.tel === b.tel;
  return (nameEq && near) || (nameEq && telEq) || (telEq && near);
}

// ---------- 소아과 가리기 ----------

/** 이름에 다른 전문과목이 들어 있는지. 의원 이름의 과목은 그 과목 전문의만 쓸 수 있다 */
const OTHER_SPECIALTY = /내과|이비인후과|정형외과|신경외과|성형외과|흉부외과|외과|피부과|안과|산부인과|비뇨|신경과|정신|정신건강|마취|통증|재활|영상의학|가정의학|치과|한의|한방/;

/**
 * 소아 전문의 수를 물어볼 차례. 작을수록 먼저, null 이면 묻지 않는다.
 * 묻지 않는 곳: 소아 진료를 신고하지 않은 곳, 이름으로 이미 아는 곳, 요양·한방·한의 기관, 전문의가 한 명도 없는 곳.
 */
export function pedAskOrder(h: { n: string; t: string; d: number; q?: readonly number[] }): number | null {
  if ((h.d & 1) === 0 || pedByName(h.n, h.t) || notMedical(h.n, h.t) || h.t === 'D') return null;
  const specialists = h.q?.[1];
  if (specialists === undefined || specialists === 0) return null;
  if (h.t === 'A' || h.t === 'B') return 0;
  const other = OTHER_SPECIALTY.test(h.n);
  if (!other) return 1;
  return specialists > 1 ? 2 : 3;
}

/** 과목별 전문의 응답에서 소아청소년과(코드 11) 전문의 수 */
export function pedSpecialists(items: readonly Record<string, string>[]): number {
  let count = 0;
  for (const item of items) if (Number(item.dgsbjtCd) === 11) count += Number(item.dgsbjtPrSdrCnt ?? 0) || 0;
  return count;
}

function slotMinutes(part: string): [number, number] | null {
  if (!/^\d{8}$/.test(part)) return null;
  const s = Number(part.slice(0, 2)) * 60 + Number(part.slice(2, 4));
  const c = Number(part.slice(4, 6)) * 60 + Number(part.slice(6));
  return [s, c <= s ? c + 1440 : c];
}

const slotCode = (s: number, c: number): string => {
  const two = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}${String(min % 60).padStart(2, '0')}`;
  return two(s) + two(c > 1440 ? c - 1440 : c);
};

/**
 * 신고한 시간(w)과 달빛 진료 시간을 요일마다 합친다.
 * 겹치거나 바로 이어지면 한 칸으로, 한쪽만 있으면 있는 쪽으로. 사이가 비면 첫 시간은 w 에, 뒤 시간은 w2 에 둔다.
 */
export function mergeHours(reported: string, moon: string): { w: string; w2: string } {
  const a = reported.split(',');
  const b = moon.split(',');
  const first: string[] = [];
  const second: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const x = slotMinutes(a[i] ?? '');
    const y = slotMinutes(b[i] ?? '');
    let gap = '';
    if (!x || !y) {
      first.push(x ? a[i] : y ? b[i] : '');
    } else {
      const [p, q] = x[0] <= y[0] ? [x, y] : [y, x];
      if (q[0] <= p[1]) {
        first.push(slotCode(p[0], Math.max(p[1], q[1])));
      } else {
        first.push(slotCode(p[0], p[1]));
        gap = slotCode(q[0], q[1]);
      }
    }
    second.push(gap);
  }
  return { w: first.join(','), w2: second.some(Boolean) ? second.join(',') : '' };
}

/**
 * 소아과로 볼지. 이름이 소아과이거나, 달빛어린이병원이거나, 소아 전문의가 있는 곳.
 * 이름·달빛이 아닌 병원이 하루 20시간 넘게 연다고 신고했으면 응급실 시간일 수 있어 뺀다("소아과도 보는 곳"에 남는다).
 */
export function isPed(h: { n: string; t: string; w: string }, moon: boolean, specialists: number): boolean {
  if (moon || pedByName(h.n, h.t)) return true;
  if (specialists <= 0 || notMedical(h.n, h.t)) return false;
  if (h.t !== 'A' && h.t !== 'B') return true;
  return !h.w.split(',').some((part) => {
    const slot = slotMinutes(part);
    return slot !== null && slot[1] - slot[0] >= 1200;
  });
}

export function median(values: number[]): number {
  const sorted = [...values].sort((p, q) => p - q);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
