/**
 * 한국 시간 기준 날짜·요일·분. 기기 시간대에 기대지 않는다(해외에서 열어도 한국 시각으로 판정한다).
 * 날짜는 20261220 같은 숫자, 요일은 0=월 … 6=일, 시각은 그날 0시부터의 분(0~1439).
 */
const KST_OFFSET_MS = 9 * 3600_000;
const DAY_MS = 86_400_000;

export interface Moment {
  ymd: number;
  dow: number;
  min: number;
}

function utcOf(ymd: number): number {
  return Date.UTC(Math.floor(ymd / 10000), (Math.floor(ymd / 100) % 100) - 1, ymd % 100);
}

function ymdOfUtc(ms: number): number {
  const d = new Date(ms);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

export function dowOf(ymd: number): number {
  return (new Date(utcOf(ymd)).getUTCDay() + 6) % 7;
}

export function addDays(ymd: number, days: number): number {
  return ymdOfUtc(utcOf(ymd) + days * DAY_MS);
}

/** 두 날짜 사이 날 수(b - a) */
export function daysBetween(a: number, b: number): number {
  return Math.round((utcOf(b) - utcOf(a)) / DAY_MS);
}

/** 지금(밀리초) → 한국 시간의 날짜·요일·분 */
export function momentOf(ms: number): Moment {
  const shifted = new Date(ms + KST_OFFSET_MS);
  const ymd = shifted.getUTCFullYear() * 10000 + (shifted.getUTCMonth() + 1) * 100 + shifted.getUTCDate();
  return { ymd, dow: (shifted.getUTCDay() + 6) % 7, min: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() };
}

/** 날짜와 분으로 시점을 만든다. 분이 1440 이상이면 다음 날로 넘긴다 */
export function momentAt(ymd: number, min: number): Moment {
  const day = addDays(ymd, Math.floor(min / 1440));
  return { ymd: day, dow: dowOf(day), min: ((min % 1440) + 1440) % 1440 };
}

/** 시점에 분을 더한다 */
export function addMinutes(at: Moment, minutes: number): Moment {
  return momentAt(at.ymd, at.min + minutes);
}

export const DOW_NAMES = ['월요일', '화요일', '수요일', '목요일', '금요일', '토요일', '일요일'] as const;
export const DOW_SHORT = ['월', '화', '수', '목', '금', '토', '일'] as const;

/** 20261225 → "12/25" */
export function mdText(ymd: number): string {
  return `${Math.floor(ymd / 100) % 100}/${ymd % 100}`;
}

/** "2026-12-20" → "2026.12.20" */
export function dateText(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso.replaceAll('-', '.') : iso;
}
