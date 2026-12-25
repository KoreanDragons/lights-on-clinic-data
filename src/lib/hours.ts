/**
 * 열림 판정. 기준 시각은 언제나 인자로 받는다(함수 안에서 지금 시각을 읽지 않는다).
 *
 * 시간 칸은 여덟 개: 월~일 일곱 칸 + 공휴일 한 칸.
 * - 공휴일인 날은 공휴일 칸만 본다. 그 칸이 비어 있으면 "공휴일 시간 정보 없음"이고 닫았다고 단정하지 않는다.
 * - 닫는 시각이 여는 시각보다 이르면 다음 날까지 이어지는 것으로 본다. 전날 칸이 자정을 넘겨 지금까지 이어지는지도 본다.
 */
import { DOW_NAMES, addDays, addMinutes, daysBetween, dowOf } from './kst.ts';
import type { Moment } from './kst.ts';

/** 여는 분, 닫는 분(다음 날로 넘어가면 1440을 넘는다) */
export interface Slot {
  s: number;
  c: number;
  /** 하루에 두 번 여는 곳의 쉬는 시간 [닫는 분, 다시 여는 분]. 달빛어린이병원의 저녁 진료가 낮 진료와 떨어져 있을 때 */
  gap?: [number, number];
}

/** 월~일, 공휴일 */
export type Week = (Slot | null)[];

export const HOLIDAY_SLOT = 7;
/** 닫기까지 이 분 이하면 "곧 닫아요" */
export const CLOSING_MIN = 30;
/** 이 분 안에 열면 "곧 열어요" */
export const SOON_MIN = 60;

function minutesOf(text: string): number | null {
  if (!/^\d{4}$/.test(text)) return null;
  const h = Number(text.slice(0, 2));
  const m = Number(text.slice(2));
  if (h > 30 || m > 59) return null;
  return h * 60 + m;
}

/** "09001800,09001800,,…" → 여덟 칸. 틀린 칸은 빈 칸으로 */
export function parseWeek(text: string): Week {
  const parts = text.split(',');
  const week: Week = [];
  for (let i = 0; i < 8; i += 1) {
    const part = parts[i] ?? '';
    const s = minutesOf(part.slice(0, 4));
    const c = minutesOf(part.slice(4, 8));
    if (part.length !== 8 || s === null || c === null || s >= 1440) {
      week.push(null);
      continue;
    }
    // 여는 시각과 닫는 시각이 같으면 뜻을 알 수 없다(0시~0시만 하루 종일로 본다)
    if (s === c && s !== 0) {
      week.push(null);
      continue;
    }
    week.push({ s, c: c <= s ? c + 1440 : c });
  }
  return week;
}

/** 둘째 시간표를 얹는다. 첫 칸이 닫은 뒤에 시작하는 칸만 받고, 나머지는 첫 시간표 그대로 */
export function withSecond(week: Week, text: string): Week {
  if (!text) return week;
  const second = parseWeek(text);
  return week.map((slot, i) => {
    const more = second[i];
    if (!slot || !more || slot.c > 1440 || more.s <= slot.c) return slot;
    return { s: slot.s, c: more.c, gap: [slot.c, more.s] };
  });
}

/** 그 칸 안에서 쉬는 시간인지 */
function inGap(slot: Slot, min: number): boolean {
  return slot.gap !== undefined && min >= slot.gap[0] && min < slot.gap[1];
}

export type Holidays = ReadonlySet<number>;

/** 그날 보는 칸. 공휴일인데 공휴일 칸이 비었으면 'unknown' */
export function slotOn(week: Week, ymd: number, holidays: Holidays): Slot | null | 'unknown' {
  if (holidays.has(ymd)) return week[HOLIDAY_SLOT] ?? 'unknown';
  return week[dowOf(ymd)] ?? null;
}

export interface NextOpen {
  ymd: number;
  min: number;
}

export type OpenState =
  /** left: 닫기까지 남은 분. allDay: 24시간 넘게 이어서 연다. closeAt: 닫는 시점 */
  | { kind: 'open' | 'closing'; left: number; allDay: boolean; closeAt: Moment }
  | { kind: 'soon'; inMin: number; openMin: number }
  | { kind: 'closed'; next: NextOpen | null }
  | { kind: 'unknown'; why: 'none' | 'holiday' };

export function hasAnyHours(week: Week): boolean {
  return week.some((slot) => slot !== null);
}

/** 그 시점에 열려 있으면 닫기까지 남은 분, 아니면 null. 자정에서 바로 이어지는 칸은 이어서 센다(최대 8일) */
function leftAt(week: Week, at: Moment, holidays: Holidays): number | null {
  let left: number | null = null;
  const yesterday = slotOn(week, addDays(at.ymd, -1), holidays);
  if (yesterday && yesterday !== 'unknown' && yesterday.c > 1440 && at.min < yesterday.c - 1440) left = yesterday.c - 1440 - at.min;
  const today = slotOn(week, at.ymd, holidays);
  if (today && today !== 'unknown' && at.min >= today.s && at.min < today.c && !inGap(today, at.min)) {
    left = Math.max(left ?? 0, (today.gap && at.min < today.gap[0] ? today.gap[0] : today.c) - at.min);
  }
  if (left === null) return null;
  // 자정에 끝나고 다음 날 0시에 바로 여는 곳(24시간)은 이어 붙인다
  for (let day = 1; day <= 8; day += 1) {
    if (at.min + left !== day * 1440) break;
    const next = slotOn(week, addDays(at.ymd, day), holidays);
    if (!next || next === 'unknown' || next.s !== 0) break;
    left += next.c;
  }
  return left;
}

function nextOpenAfter(week: Week, at: Moment, holidays: Holidays): NextOpen | null {
  const today = slotOn(week, at.ymd, holidays);
  if (today && today !== 'unknown' && at.min < today.s) return { ymd: at.ymd, min: today.s };
  if (today && today !== 'unknown' && today.gap && inGap(today, at.min)) return { ymd: at.ymd, min: today.gap[1] };
  for (let day = 1; day <= 8; day += 1) {
    const ymd = addDays(at.ymd, day);
    const slot = slotOn(week, ymd, holidays);
    if (slot && slot !== 'unknown') return { ymd, min: slot.s };
  }
  return null;
}

export function openState(week: Week, at: Moment, holidays: Holidays): OpenState {
  if (!hasAnyHours(week)) return { kind: 'unknown', why: 'none' };
  const left = leftAt(week, at, holidays);
  if (left !== null) {
    return { kind: left <= CLOSING_MIN ? 'closing' : 'open', left, allDay: left >= 1440, closeAt: addMinutes(at, left) };
  }
  if (slotOn(week, at.ymd, holidays) === 'unknown') return { kind: 'unknown', why: 'holiday' };
  const next = nextOpenAfter(week, at, holidays);
  if (next) {
    const inMin = daysBetween(at.ymd, next.ymd) * 1440 + next.min - at.min;
    if (inMin <= SOON_MIN) return { kind: 'soon', inMin, openMin: next.min };
  }
  return { kind: 'closed', next };
}

export function isOpen(state: OpenState): state is Extract<OpenState, { kind: 'open' | 'closing' }> {
  return state.kind === 'open' || state.kind === 'closing';
}

// ---------- 글 ----------

/** 분 → "09:00". 1440은 "24:00" */
export function hm(min: number): string {
  const m = min === 1440 ? 1440 : ((min % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** 남은 분 → "42분", "1시간 20분", "3시간" */
export function durationText(minutes: number): string {
  if (minutes < 60) return `${Math.max(1, minutes)}분`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}시간` : `${h}시간 ${m}분`;
}

/** 칸 → "09:00~18:00", 자정을 넘기면 "21:00~다음 날 02:00" */
export function slotText(slot: Slot): string {
  if (slot.gap) return `${hm(slot.s)}~${hm(slot.gap[0])}, ${slotText({ s: slot.gap[1], c: slot.c })}`;
  if (slot.s === 0 && slot.c === 1440) return '24시간';
  return slot.c > 1440 ? `${hm(slot.s)}~다음 날 ${hm(slot.c - 1440)}` : `${hm(slot.s)}~${hm(slot.c)}`;
}

/** 닫는 시점 → "18:00", 날이 넘어가면 "다음 날 02:00" */
export function closeText(at: Moment, closeAt: Moment): string {
  if (closeAt.ymd === at.ymd) return hm(closeAt.min);
  if (closeAt.min === 0 && daysBetween(at.ymd, closeAt.ymd) === 1) return '24:00';
  return `다음 날 ${hm(closeAt.min)}`;
}

/** 다음 여는 때 → "오늘 14:00", "내일 09:00", "월요일 09:00" */
export function nextText(at: Moment, next: NextOpen): string {
  const gap = daysBetween(at.ymd, next.ymd);
  const day = gap === 0 ? '오늘' : gap === 1 ? '내일' : DOW_NAMES[dowOf(next.ymd)];
  return `${day} ${hm(next.min)}`;
}

export type PlaceKind = 'h' | 'p';

/** 상태 한 줄. 병원은 "진료 중", 약국은 "영업 중" */
/** 지금이 아닌 때(시각 칩)를 볼 때의 이름. "진료 중"은 지금에만 쓴다 */
export function thenLabel(state: OpenState): string {
  switch (state.kind) {
    case 'open':
    case 'closing':
      return '열어요';
    case 'soon':
      return '곧 열어요';
    case 'closed':
      return '닫아요';
    default:
      return '시간 정보 없음';
  }
}

export function stateLabel(state: OpenState, kind: PlaceKind): string {
  switch (state.kind) {
    case 'open':
      return kind === 'h' ? '진료 중' : '영업 중';
    case 'closing':
      return '곧 닫아요';
    case 'soon':
      return '곧 열어요';
    case 'closed':
      return '닫음';
    default:
      return '시간 정보 없음';
  }
}

/** 상태를 풀어 쓴 한 줄: "42분 뒤 닫아요", "30분 뒤 열어요", "내일 09:00에 열어요" */
export function stateDetail(state: OpenState, at: Moment): string {
  switch (state.kind) {
    case 'open':
    case 'closing':
      return state.allDay ? '24시간 열어요' : `${durationText(state.left)} 뒤 닫아요`;
    case 'soon':
      return `${durationText(state.inMin)} 뒤 열어요`;
    case 'closed':
      return state.next ? `${nextText(at, state.next)}에 열어요` : '여는 날 정보가 없어요';
    default:
      return state.why === 'holiday' ? '공휴일 시간 정보가 없어요' : '진료 시간 정보가 없어요';
  }
}

/** 병·의원이 여는 중이고 기준 시각이 12:30~14:00이면 점심시간일 수 있다(자료에 점심시간이 따로 없다) */
export function maybeLunch(state: OpenState, at: Moment, kind: PlaceKind): boolean {
  return kind === 'h' && isOpen(state) && !state.allDay && at.min >= 750 && at.min < 840;
}
