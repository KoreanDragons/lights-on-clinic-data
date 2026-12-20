import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addressParts, hoursOf, normName, parseItems, plainDong, regionId, sameInstitution, shapeHospital, shapePharmacy, telOf, totalCount } from '../src/lib/shape.ts';
import { isRegionId, openRegionFile, parseIndexFile } from '../src/lib/places.ts';

test('주소에서 시·도, 시군구, 동을 읽는다', () => {
  assert.deepEqual(addressParts('서울특별시 강남구 테헤란로 509, 2층 (삼성동)'), { s: '서울', n: '강남구', g: '삼성동', a: '테헤란로 509, 2층 (삼성동)' });
  assert.deepEqual(addressParts('경기도 수원시 팔달구 중부대로 93, (지동)')?.n, '수원시 팔달구');
  assert.equal(addressParts('경기 평택시 통복시장로21번길 19 (통복동)')?.s, '경기');
  assert.equal(addressParts('울산광역시 울주군 서생면 해맞이로 658-63')?.g, '서생면');
  assert.equal(addressParts('전북특별자치도 전주시 완산구 백제대로 277-0 (중화산동2가, (중화산동2가))')?.g, '중화산동2가');
  assert.deepEqual(addressParts('세종특별자치시 한누리대로 2130 (어진동)'), { s: '세종', n: '세종시', g: '어진동', a: '한누리대로 2130 (어진동)' });
  assert.equal(addressParts('서울특별시 강남구 역삼동 123-4')?.g, '역삼동');
  assert.equal(addressParts('서울특별시 강남구 테헤란로 1 (A동 3층)')?.g, '');
  assert.equal(addressParts('어딘가 강남구 테헤란로 1'), null);
  assert.equal(plainDong('역삼1동'), '역삼동');
  assert.equal(plainDong('종로1가'), '종로1가');
});

test('통합 시·도 이름은 광주·전남으로 나눠 읽는다', () => {
  assert.deepEqual([addressParts('전남광주통합특별시 북구 용봉로 1 (용봉동)')?.s, addressParts('전남광주통합특별시 여수시 좌수영로 1')?.s], ['광주', '전남']);
  // 옛 이름과 새 이름이 같은 동네 파일로 모인다
  assert.equal(regionId('광주', '북구'), regionId(addressParts('광주광역시 북구 용봉로 1')!.s, '북구'));
});

test('동네 id 는 같은 이름이면 언제나 같고 앱이 받아들이는 꼴이다', () => {
  assert.equal(regionId('서울', '강남구'), 'r1bdw8ce');
  assert.equal(isRegionId(regionId('경기', '수원시 팔달구')), true);
  assert.notEqual(regionId('서울', '중구'), regionId('부산', '중구'));
});

const XML = `<response><header><resultCode>00</resultCode></header><body><items><item><dutyAddr>서울특별시 강남구 봉은사로 612 (삼성동)</dutyAddr><dutyDiv>B</dutyDiv><dutyEryn>1</dutyEryn><dutyMapimg>삼성역 5번출구</dutyMapimg><dutyName>가나 &amp; 다 병원</dutyName><dutyTel1>02-2222-4888</dutyTel1><dutyTime1c>1800</dutyTime1c><dutyTime1s>0900</dutyTime1s><dutyTime8c>1300</dutyTime8c><dutyTime8s>0900</dutyTime8s><hpid>A1124291</hpid><wgs84Lat>37.5142810376461</wgs84Lat><wgs84Lon>127.062146778337</wgs84Lon></item></items><totalCount>3097</totalCount></body></response>`;

test('응답 한 줄을 동네 파일 줄로 바꾼다', () => {
  const items = parseItems(XML);
  assert.equal(totalCount(XML), 3097);
  assert.equal(items[0].dutyName, '가나 & 다 병원');
  assert.equal(hoursOf(items[0]), '09001800,,,,,,,09001300');
  const shaped = shapeHospital(items[0], 0b1)!;
  assert.deepEqual(shaped.row, { i: 'A1124291', n: '가나 & 다 병원', t: 'B', d: 1, a: '봉은사로 612 (삼성동)', g: '삼성동', l: '02-2222-4888', y: 37.51428, x: 127.06215, w: '09001800,,,,,,,09001300', e: 1, m: '삼성역 5번출구' });
  // 치과의원·한의원은 종류로 진료과를 붙인다
  assert.equal(shapeHospital({ ...items[0], dutyDiv: 'N' }, 0)!.row.d, 1 << 7);
  assert.equal(shapeHospital({ ...items[0], dutyDiv: 'G' }, 0)!.row.d, 1 << 8);
  // 구급차·조산원, 좌표 없는 곳은 뺀다
  assert.equal(shapeHospital({ ...items[0], dutyDiv: 'W' }, 0), null);
  assert.equal(shapeHospital({ ...items[0], wgs84Lat: '' }, 0), null);
  assert.equal(shapePharmacy(items[0])!.row.i, 'A1124291');
  // 기관 번호는 자르지 않는다
  const long = 'A'.repeat(28);
  assert.equal(shapeHospital({ ...items[0], hpid: long }, 0)!.row.i, long);
});

test('전화번호: 틀린 번호는 비운다', () => {
  assert.equal(telOf('02-2222-4888'), '02-2222-4888');
  assert.equal(telOf('025400001'), '025400001');
  assert.equal(telOf('000-0000'), '');
  assert.equal(telOf('02-000-0000'), '');
  assert.equal(telOf(undefined), '');
});

test('심평원 자료 맞추기: 이름·좌표·전화', () => {
  const hira = { name: normName('의료법인 가산의료재단 광동병원'), tel: '0222224888', lat: 37.5143, lon: 127.0621, doctors: 10, specialists: 8, year: 1994 };
  const me = { name: normName('(의)가산의료재단광동병원'), tel: '0222224888', lat: 37.51428, lon: 127.06215 };
  assert.equal(sameInstitution(me, hira), true);
  assert.equal(sameInstitution({ ...me, tel: '', lat: 37.52 }, hira), false);
  assert.equal(sameInstitution({ ...me, name: '다른의원', tel: '' }, hira), false);
});

test('데이터 파일 읽기: 틀린 줄은 건너뛰고, 틀린 파일은 null', () => {
  const file = openRegionFile({ v: 1, id: 'r1bdw8ce', s: '서울', n: '강남구', date: '2026-12-20', y: 37.5, x: 127.03, dongs: [{ n: '삼성동', y: 37.51, x: 127.06, c: 3 }], h: [{ i: 'A1', n: '가', t: 'C', d: 1, a: '', g: '', l: '', y: 37.5, x: 127, w: '09001800,,,,,,,', q: [3, 2, 2011] }, { i: 'A2', n: '좌표 없음' }, null], p: [] });
  assert.equal(file?.h.length, 1);
  assert.deepEqual(file?.h[0].q, [3, 2, 2011]);
  assert.equal(file?.h[0].rn, '서울 강남구');
  assert.equal(openRegionFile({ id: 'bad', h: [], p: [] }), null);
  assert.equal(parseIndexFile({ date: '2026-12-20', regions: [] }), null);
  const index = parseIndexFile({ date: '2026-12-20', holidays: [{ d: '20261225', n: '기독탄신일' }, { d: 'x' }], regions: [{ id: 'r1bdw8ce', s: '서울', n: '강남구', y: 37.5, x: 127.03, h: 3, p: 1 }] });
  assert.deepEqual(index?.holidays, [{ d: 20261225, n: '성탄절' }]);
});
