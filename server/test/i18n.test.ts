import assert from 'node:assert/strict';
import test from 'node:test';
import { translateError } from '../src/lib/i18nErrors';

test('错误信息：中文原样、英文按表翻译', () => {
  assert.equal(translateError('没有这条申请', 'zh'), '没有这条申请');
  assert.equal(translateError('没有这条申请', 'en'), 'No such claim');
  assert.equal(translateError('已超过 72 小时申请时限', 'en'), 'Past the 72-hour claim window');
  // 占位符里的字段名一起翻译
  assert.equal(translateError('缺少 驳回原因', 'en'), 'Missing Rejection reason');
  assert.equal(translateError('需要出勤统计权限', 'en'), 'Requires Attendance permission');
  assert.equal(translateError('「Abc」当前不在 Boar Army（在：Foo）', 'en'), '"Abc" is not currently in Boar Army (currently in: Foo)');
  // 表里没有的原样返回
  assert.equal(translateError('完全没见过的错误', 'en'), '完全没见过的错误');
});

test('错误信息：韩文按表翻译，缺的退回英文', () => {
  assert.equal(translateError('没有这条申请', 'ko'), '없는 신청입니다');
  assert.equal(translateError('已超过 72 小时申请时限', 'ko'), '신청 기한 72시간이 지났습니다');
  assert.equal(translateError('缺少 驳回原因', 'ko'), '반려 사유 누락');
  assert.equal(translateError('需要出勤统计权限', 'ko'), '출석 통계 권한이 필요합니다');
  assert.equal(translateError('完全没见过的错误', 'ko'), '完全没见过的错误');
});

test('韩文表和英文表的键一一对应（前端界面 + 后端错误）', async () => {
  const { EN } = await import('../../web/lib/i18n-en');
  const { KO } = await import('../../web/lib/i18n-ko');
  assert.deepEqual(Object.keys(KO).sort(), Object.keys(EN).sort());
  const { ERRORS_KO } = await import('../src/lib/i18nErrors-ko');
  const zhKeys = Object.keys(ERRORS_KO);
  for (const key of zhKeys) assert.notEqual(translateError(key, 'en'), key, `英文表里没有：${key}`);
  const placeholders = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort().join();
  for (const [zh, ko] of Object.entries({ ...KO, ...ERRORS_KO })) assert.equal(placeholders(ko), placeholders(zh), `占位符对不上：${zh}`);
});

test('物品名：韩文用官方 KO-KR 名字、去掉韩文等级词，没有韩文名退回英文', async () => {
  const { formatItemLabel } = await import('../src/lib/itemNames');
  const names = { 'ZH-CN': '大师级天谴法杖', 'EN-US': "Master's Damnation Staff", 'KO-KR': '마스터의 댐네이션 스태프' };
  assert.equal(formatItemLabel('T6_2H_CURSEDSTAFF_MORGANA@2', names, 'ko'), '6.2 댐네이션 스태프');
  assert.equal(formatItemLabel('T7_X', { 'KO-KR': '그랜드 마스터의 망토' }, 'ko'), '7.0 망토');
  assert.equal(formatItemLabel('T7_X', { 'KO-KR': '그랜드마스터의 망토' }, 'ko'), '7.0 망토');
  assert.equal(formatItemLabel('T6_2H_CURSEDSTAFF_MORGANA', { 'ZH-CN': '大师级天谴法杖', 'EN-US': "Master's Damnation Staff" }, 'ko'), '6.0 Damnation Staff');
  assert.equal(formatItemLabel('T6_2H_CURSEDSTAFF_MORGANA', { 'ZH-CN': '大师级天谴法杖' }, 'ko'), '6.0 天谴法杖');
  assert.equal(formatItemLabel('T6_2H_CURSEDSTAFF_MORGANA@1', names, 'zh'), '6.1 天谴法杖');
});
