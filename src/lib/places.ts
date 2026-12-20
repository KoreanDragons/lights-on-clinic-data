/**
 * 데이터 파일(index.json, r/<동네>.json)을 읽어 화면이 쓰는 모양으로 바꾼다.
 * 형식이 틀린 파일은 null, 틀린 줄은 건너뛴다(앱이 죽지 않게).
 */
import { parseWeek } from './hours.ts';
import type { PlaceKind, Week } from './hours.ts';

export function isRegionId(value: unknown): value is string {
  return typeof value === 'string' && /^r[0-9a-z]{7}$/.test(value);
}

export interface RegionEntry {
  id: string;
  /** 시·도 짧은 이름 */
  s: string;
  /** 시군구 */
  n: string;
  y: number;
  x: number;
  /** 병·의원 수, 약국 수 */
  h: number;
  p: number;
}

export interface Holiday {
  d: number;
  n: string;
}

export interface IndexFile {
  date: string;
  holidays: Holiday[];
  regions: RegionEntry[];
}

export interface Dong {
  n: string;
  y: number;
  x: number;
  c: number;
}

export interface Place {
  k: PlaceKind;
  /** 기관 번호. 길이를 자르지 않는다 */
  i: string;
  n: string;
  /** 기관 종류 글자(병·의원만) */
  t: string;
  /** 진료과 묶음(병·의원만) */
  d: number;
  /** 시·도와 시군구를 뗀 주소 */
  a: string;
  /** 동 */
  g: string;
  /** 전화 */
  l: string;
  y: number;
  x: number;
  week: Week;
  /** 응급실 운영 */
  e: boolean;
  /** 찾아가는 길 글 */
  m: string;
  /** 심평원 자료: [의사 수, 전문의 수, 개설 연도] */
  q: [number, number, number] | null;
  /** 이 기관이 든 동네 파일 id 와 "서울 강남구" */
  r: string;
  rn: string;
}

export interface RegionFile {
  id: string;
  s: string;
  n: string;
  date: string;
  y: number;
  x: number;
  dongs: Dong[];
  h: Place[];
  p: Place[];
}

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const okLat = (value: unknown): value is number => typeof value === 'number' && value > 32 && value < 39.5;
const okLon = (value: unknown): value is number => typeof value === 'number' && value > 124 && value < 132;

export function parseIndexFile(raw: unknown): IndexFile | null {
  if (!isObj(raw) || !Array.isArray(raw.regions) || typeof raw.date !== 'string') return null;
  const regions: RegionEntry[] = [];
  for (const item of raw.regions) {
    if (!isObj(item) || !isRegionId(item.id) || !okLat(item.y) || !okLon(item.x)) continue;
    const s = str(item.s);
    const n = str(item.n);
    if (!s || !n) continue;
    regions.push({ id: item.id, s, n, y: item.y, x: item.x, h: Number(item.h) || 0, p: Number(item.p) || 0 });
  }
  if (regions.length === 0) return null;
  const holidays: Holiday[] = [];
  if (Array.isArray(raw.holidays)) {
    for (const item of raw.holidays) {
      if (isObj(item) && /^\d{8}$/.test(str(item.d))) holidays.push({ d: Number(item.d), n: holidayName(str(item.n)) });
    }
  }
  return { date: raw.date, holidays, regions };
}

function parsePlace(item: unknown, k: PlaceKind, r: string, rn: string): Place | null {
  if (!isObj(item)) return null;
  const i = str(item.i);
  const n = str(item.n);
  if (!i || !n || !okLat(item.y) || !okLon(item.x)) return null;
  let q: Place['q'] = null;
  if (Array.isArray(item.q) && item.q.length === 3 && item.q.every((v) => typeof v === 'number' && v >= 0)) {
    q = [item.q[0] as number, item.q[1] as number, item.q[2] as number];
  }
  return {
    k,
    i,
    n,
    t: str(item.t),
    d: typeof item.d === 'number' ? item.d : 0,
    a: str(item.a),
    g: str(item.g),
    l: str(item.l),
    y: item.y,
    x: item.x,
    week: parseWeek(str(item.w)),
    e: item.e === 1,
    m: str(item.m),
    q,
    r,
    rn,
  };
}

export function openRegionFile(raw: unknown): RegionFile | null {
  if (!isObj(raw) || !isRegionId(raw.id) || !Array.isArray(raw.h) || !Array.isArray(raw.p)) return null;
  const s = str(raw.s);
  const n = str(raw.n);
  if (!s || !n || !okLat(raw.y) || !okLon(raw.x)) return null;
  const id = raw.id;
  const rn = `${s} ${n}`;
  const places = (list: unknown[], k: PlaceKind): Place[] => {
    const out: Place[] = [];
    for (const item of list) {
      const place = parsePlace(item, k, id, rn);
      if (place) out.push(place);
    }
    return out;
  };
  const dongs: Dong[] = [];
  if (Array.isArray(raw.dongs)) {
    for (const item of raw.dongs) {
      if (isObj(item) && str(item.n) && okLat(item.y) && okLon(item.x)) dongs.push({ n: str(item.n), y: item.y, x: item.x, c: Number(item.c) || 0 });
    }
  }
  return { id, s, n, date: str(raw.date), y: raw.y, x: raw.x, dongs, h: places(raw.h, 'h'), p: places(raw.p, 'p') };
}

/** 기관 종류 글자 → 이름 */
const DIV_NAMES: Record<string, string> = {
  A: '종합병원',
  B: '병원',
  C: '의원',
  D: '요양병원',
  E: '한방병원',
  G: '한의원',
  M: '치과병원',
  N: '치과의원',
  R: '보건소',
  I: '기타',
};

export function kindName(place: Place): string {
  return place.k === 'p' ? '약국' : (DIV_NAMES[place.t] ?? '의료기관');
}

/** 전체 주소 */
export function fullAddress(place: Place): string {
  return `${place.rn} ${place.a}`.trim();
}

/** 공공 자료의 공휴일 이름을 달력에서 흔히 부르는 이름으로 */
const HOLIDAY_NAMES: Record<string, string> = { 기독탄신일: '성탄절', '1월1일': '새해 첫날', 부처님오신날: '부처님 오신 날' };

export function holidayName(name: string): string {
  return HOLIDAY_NAMES[name] ?? (name || '공휴일');
}
