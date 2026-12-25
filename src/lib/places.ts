/**
 * 데이터 파일(index.json, r/<동네>.json)을 읽어 화면이 쓰는 모양으로 바꾼다.
 * 형식이 틀린 파일은 null, 틀린 줄은 건너뛴다(앱이 죽지 않게).
 */
import { parseWeek, withSecond } from './hours.ts';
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
  /** 소아과: 이름이 소아과이거나, 소아 전문의가 있거나, 달빛어린이병원 */
  ped: boolean;
  /** 소아청소년과 전문의 수(심평원에 물어본 곳만, 모르면 0) */
  pedDocs: number;
  /** 달빛어린이병원 */
  moon: boolean;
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
  /** 옆 동네(10km 안)의 소아과와 밤늦게 여는 약국. 목록에만 쓰고, 상세는 그 동네 파일에서 찾는다 */
  nh: Place[];
  np: Place[];
}

/** 이름으로 아는 소아과: "○○소아청소년과의원", "○○아동병원", "○○어린이병원". 소아치과와 소아한의원은 아니다 */
export function pedByName(name: string, type: string): boolean {
  return /소아|아동|어린이/.test(name) && !notMedical(name, type);
}

/** 치과·한의 기관인지(기관 종류 글자나 이름으로) */
export function notMedical(name: string, type: string): boolean {
  return 'EGMN'.includes(type || '-') || /치과|한의원|한방|한의과/.test(name);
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
    week: withSecond(parseWeek(str(item.w)), str(item.w2)),
    e: item.e === 1,
    m: str(item.m),
    q,
    ped: k === 'h' && (item.c === 1 || item.b === 1 || pedByName(n, str(item.t))),
    pedDocs: typeof item.cs === 'number' && item.cs > 0 ? item.cs : 0,
    moon: item.b === 1,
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
  // 옆 동네 줄은 자기 동네 id(r)와 이름(rn)을 들고 있다
  const near = (list: unknown, k: PlaceKind): Place[] => {
    if (!Array.isArray(list)) return [];
    const out: Place[] = [];
    for (const item of list) {
      if (!isObj(item) || !isRegionId(item.r) || !str(item.rn)) continue;
      const place = parsePlace(item, k, item.r, str(item.rn));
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
  return { id, s, n, date: str(raw.date), y: raw.y, x: raw.x, dongs, h: places(raw.h, 'h'), p: places(raw.p, 'p'), nh: near(raw.nh, 'h'), np: near(raw.np, 'p') };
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

const CORP_HEAD = /^(\(의\)|\(재\)|\(학\)|의\)|의료법인|재단법인|사단법인|학교법인|사회복지법인|의료재단)\s*/;
const CORP_BODY = /^.*?(의료재단|재단|선교회|학원|복지회)\s*/;

/** 목록과 보내는 글에 쓰는 짧은 이름. 앞에 붙은 법인·재단 이름을 뗀다: "의료법인명지의료재단명지병원" → "명지병원" */
export function shortName(name: string): string {
  const cut = name.replace(CORP_HEAD, '');
  if (cut === name) return name;
  const rest = cut.replace(CORP_BODY, '').trim();
  const pick = /^.{2,}(병원|의원|의료원|센터)$/.test(rest) ? rest : cut.trim();
  return pick.length >= 3 ? pick : name;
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
