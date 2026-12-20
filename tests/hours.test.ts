import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeText, durationText, hm, maybeLunch, nextText, openState, parseWeek, slotText, stateDetail, stateLabel } from '../src/lib/hours.ts';
import { addDays, addMinutes, daysBetween, dowOf, momentAt, momentOf } from '../src/lib/kst.ts';

// 2026-12-21 은 월요일
const MON = 20261221;
const none = new Set<number>();
const at = (ymd: number, h: number, m = 0) => momentAt(ymd, h * 60 + m);
const week = (...slots: string[]) => parseWeek(Array.from({ length: 8 }, (_, i) => slots[i] ?? '').join(','));

test('한국 시간: 기기 시간대와 상관없이 날짜·요일·분을 낸다', () => {
  // 2026-12-20T15:30Z = 한국 12월 21일(월) 00:30
  assert.deepEqual(momentOf(Date.UTC(2026, 11, 20, 15, 30)), { ymd: MON, dow: 0, min: 30 });
  assert.equal(dowOf(20261226), 5);
  assert.equal(dowOf(20261227), 6);
  assert.equal(addDays(20261231, 1), 20270101);
  assert.equal(addDays(20270301, -1), 20270228);
  assert.equal(daysBetween(20261230, 20270102), 3);
  assert.deepEqual(addMinutes(at(20261231, 23, 50), 20), { ymd: 20270101, dow: dowOf(20270101), min: 10 });
});

test('완료 기준 2: 월 09:00~18:00', () => {
  const w = week('09001800');
  let s = openState(w, at(MON, 17, 20), none);
  assert.equal(s.kind, 'open');
  assert.equal(s.kind === 'open' && s.left, 40);
  s = openState(w, at(MON, 17, 40), none);
  assert.equal(s.kind, 'closing');
  assert.equal(s.kind === 'closing' && s.left, 20);
  s = openState(w, at(MON, 8, 30), none);
  assert.deepEqual(s, { kind: 'soon', inMin: 30, openMin: 540 });
  s = openState(w, at(MON, 18, 0), none);
  assert.equal(s.kind, 'closed');
  // 화~일이 비어 있으니 다음 여는 때는 다음 월요일
  assert.deepEqual(s.kind === 'closed' && s.next, { ymd: addDays(MON, 7), min: 540 });
  assert.equal(openState(w, at(MON, 7, 0), none).kind, 'closed');
  assert.equal(stateDetail(openState(w, at(MON, 7, 0), none), at(MON, 7, 0)), '오늘 09:00에 열어요');
});

test('완료 기준 3: 자정을 넘기는 곳과 24시간', () => {
  const night = week('21000200', '21000200');
  assert.equal(openState(night, at(MON, 23, 30), none).kind, 'open');
  const late = openState(night, at(MON + 1, 1, 0), none);
  assert.equal(late.kind, 'open');
  assert.equal(late.kind === 'open' && late.left, 60);
  assert.equal(openState(night, at(MON + 1, 2, 0), none).kind, 'closed');
  // 수요일 01:00: 화요일 칸이 넘어온 것
  assert.equal(openState(night, at(MON + 2, 1, 0), none).kind, 'open');
  // 목요일 01:00: 수요일 칸이 없으니 닫음
  assert.notEqual(openState(night, at(MON + 3, 1, 0), none).kind, 'open');

  const always = parseWeek(Array.from({ length: 8 }, () => '00002400').join(','));
  for (const [day, hour] of [
    [MON, 0],
    [MON, 3],
    [MON + 5, 23],
    [MON + 6, 12],
  ]) {
    const s = openState(always, at(day, hour), none);
    assert.equal(s.kind, 'open');
    assert.equal(s.kind === 'open' && s.allDay, true);
  }
  assert.equal(stateDetail(openState(always, at(MON, 3), none), at(MON, 3)), '24시간 열어요');
});

test('완료 기준 4: 공휴일은 공휴일 칸으로, 비면 시간 정보 없음', () => {
  const holiday = new Set([MON]);
  const noHolidaySlot = week('09001800', '09001800');
  assert.deepEqual(openState(noHolidaySlot, at(MON, 10), holiday), { kind: 'unknown', why: 'holiday' });
  const withSlot = parseWeek('09001800,09001800,,,,,,10001400');
  assert.equal(openState(withSlot, at(MON, 10, 30), holiday).kind, 'open');
  assert.equal(openState(withSlot, at(MON, 15), holiday).kind, 'closed');
  // 공휴일이 아니면 월요일 칸
  assert.equal(openState(withSlot, at(MON, 15), none).kind, 'open');
  // 다음 여는 때를 찾을 때 정보 없는 공휴일은 건너뛴다
  const next = openState(noHolidaySlot, at(MON - 1, 12), holiday);
  assert.deepEqual(next, { kind: 'closed', next: { ymd: MON + 1, min: 540 } });
  // 칸이 하나도 없으면 시간 정보 없음
  assert.deepEqual(openState(week(), at(MON, 10), none), { kind: 'unknown', why: 'none' });
});

test('곧 열어요: 자정을 넘겨 60분 안', () => {
  const early = week('', '00300900');
  assert.deepEqual(openState(early, at(MON, 23, 50), none), { kind: 'soon', inMin: 40, openMin: 30 });
});

test('틀린 칸은 빈 칸으로 읽는다', () => {
  assert.equal(parseWeek('0900180,abcd1800,09001800').filter(Boolean).length, 1);
  assert.equal(parseWeek('12001200')[0], null);
  assert.deepEqual(parseWeek('00000000')[0], { s: 0, c: 1440 });
  assert.equal(parseWeek('').length, 8);
});

test('글: 시각·남은 시간·다음 여는 때', () => {
  assert.equal(hm(540), '09:00');
  assert.equal(hm(1440), '24:00');
  assert.equal(durationText(42), '42분');
  assert.equal(durationText(80), '1시간 20분');
  assert.equal(durationText(180), '3시간');
  assert.equal(slotText({ s: 1260, c: 1560 }), '21:00~다음 날 02:00');
  assert.equal(slotText({ s: 0, c: 1440 }), '24시간');
  assert.equal(nextText(at(MON, 20), { ymd: MON + 1, min: 540 }), '내일 09:00');
  assert.equal(nextText(at(MON + 4, 20), { ymd: MON + 7, min: 540 }), '월요일 09:00');
  const w = week('09001800');
  const s = openState(w, at(MON, 17, 18), none);
  assert.equal(stateDetail(s, at(MON, 17, 18)), '42분 뒤 닫아요');
  assert.equal(stateLabel(s, 'h'), '진료 중');
  assert.equal(stateLabel(s, 'p'), '영업 중');
  assert.equal(s.kind === 'open' && closeText(at(MON, 17, 18), s.closeAt), '18:00');
  const midnight = openState(week('09002400'), at(MON, 20), none);
  assert.equal(midnight.kind === 'open' && closeText(at(MON, 20), midnight.closeAt), '24:00');
});

test('점심시간일 수 있어요: 병·의원이 여는 중이고 12:30~14:00', () => {
  const w = week('09001800');
  assert.equal(maybeLunch(openState(w, at(MON, 13), none), at(MON, 13), 'h'), true);
  assert.equal(maybeLunch(openState(w, at(MON, 13), none), at(MON, 13), 'p'), false);
  assert.equal(maybeLunch(openState(w, at(MON, 14), none), at(MON, 14), 'h'), false);
  assert.equal(maybeLunch(openState(w, at(MON + 1, 13), none), at(MON + 1, 13), 'h'), false);
});
