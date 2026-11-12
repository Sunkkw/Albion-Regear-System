import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTimeCommand, timeReply } from '../src/services/timeCalc';

test('时间计算器：解析时长', () => {
  assert.equal(parseTimeCommand('今晚打架'), null);
  assert.equal(parseTimeCommand('/timeout'), null);
  assert.deepEqual(parseTimeCommand('/time'), { minutes: 0, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time 3h20m'), { minutes: 200, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/时间 3小时20分'), { minutes: 200, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/时间 3个小时 20分钟'), { minutes: 200, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time 2:30'), { minutes: 150, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time 1.5h'), { minutes: 90, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time 45m'), { minutes: 45, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time 2'), { minutes: 120, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time 1d2h'), { minutes: 1560, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('/time -2'), { minutes: -120, offsetMinutes: 480 });
  assert.deepEqual(parseTimeCommand('！时间 -2h'), { minutes: -120, offsetMinutes: 480 });
});

test('时间计算器：时区', () => {
  assert.deepEqual(parseTimeCommand('/time 3h20m +9'), { minutes: 200, offsetMinutes: 540 });
  assert.deepEqual(parseTimeCommand('/time 3h UTC-5'), { minutes: 180, offsetMinutes: -300 });
  assert.deepEqual(parseTimeCommand('/time utc +5:30'), { minutes: 0, offsetMinutes: 330 });
  assert.deepEqual(parseTimeCommand('/time UTC+0'), { minutes: 0, offsetMinutes: 0 });
  assert.ok('error' in (parseTimeCommand('/time 2h +20') as object));
  assert.ok('error' in (parseTimeCommand('/time 明天') as object));
  assert.ok('error' in (parseTimeCommand('/time 31d') as object));
});

test('时间计算器：回复内容', () => {
  const now = new Date('2026-10-17T14:05:42Z');
  const kook = timeReply({ minutes: 200, offsetMinutes: 480 }, now, 'kook');
  assert.match(kook, /3小时20分钟后/);
  assert.match(kook, /UTC：`2026-10-17 周六 17:25`/);
  assert.match(kook, /北京时间：`2026-10-18 周日 01:25`/);
  assert.doesNotMatch(kook, /现在/);
  assert.doesNotMatch(kook, /<t:/);

  const dc = timeReply({ minutes: -90, offsetMinutes: -300 }, now, 'discord');
  assert.match(dc, /1小时30分钟前/);
  assert.match(dc, /UTC-5：`2026-10-17 周六 07:35`/);
  assert.match(dc, new RegExp(`<t:${Date.parse('2026-10-17T12:35:00Z') / 1000}:F>`));
});

test('时间计算器：按服务器语言回复，默认时区跟语言走', () => {
  const now = new Date('2026-10-17T14:05:42Z');
  const ko = parseTimeCommand('/time 3h', 'ko');
  assert.deepEqual(ko, { minutes: 180, offsetMinutes: 540 });
  const koText = timeReply(ko as { minutes: number; offsetMinutes: number }, now, 'kook', 'ko');
  assert.match(koText, /3시간 후/);
  assert.match(koText, /한국 시간: `2026-10-18 일 02:05`/);

  const en = parseTimeCommand('/time', 'en') as { minutes: number; offsetMinutes: number };
  assert.equal(en.offsetMinutes, 0);
  const enText = timeReply(en, now, 'discord', 'en');
  assert.match(enText, /\*\*Now\*\*/);
  assert.match(enText, /UTC: `2026-10-17 Sat 14:05`/);
  assert.match(enText, /Your local time: <t:/);
  assert.equal(enText.split('\n').length, 3, '英文默认就是 UTC，不重复一行');
  assert.match((parseTimeCommand('/time 明天', 'en') as { error: string }).error, /Can't read/);
});
