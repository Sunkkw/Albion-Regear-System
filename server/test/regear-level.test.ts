import assert from 'node:assert/strict';
import test from 'node:test';
import { capItemLevel, DEFAULT_RULE_SETS, itemLevel, parseRuleSet, ruleSetForTags, slotLimit as limitOf, slotRequirement as needOf, withTierEnchant } from '../src/lib/regearLevel';

const SETS = DEFAULT_RULE_SETS;
const R = Object.fromEntries(SETS.map(set => [set.key, set]));
import { groupedByDefault } from '../src/services/prices';

test('表外职责上限：没有标签平 9，7.3 平 10，8.3 平 11', () => {
  assert.equal(ruleSetForTags(SETS, []).flat, 9);
  assert.equal(ruleSetForTags(SETS, ['7.3']).flat, 10);
  assert.equal(ruleSetForTags(SETS, ['8.3']).flat, 11);
  assert.equal(ruleSetForTags(SETS, ['7.3', '8.3']).flat, 11);
  assert.equal(ruleSetForTags(SETS, ['别的标签']).flat, 9);
});

test('等效阶与降到上限', () => {
  assert.equal(itemLevel('T8_MAIN_SWORD@3'), 11);
  assert.equal(itemLevel('T6_HEAD_CLOTH_SET1'), 6);
  assert.equal(capItemLevel('T8_MAIN_SWORD@3', 9), 'T8_MAIN_SWORD@1');
  assert.equal(capItemLevel('T7_ARMOR_PLATE_SET2@3', 9), 'T7_ARMOR_PLATE_SET2@2');
  assert.equal(capItemLevel('T7_ARMOR_PLATE_SET2@3', 10), 'T7_ARMOR_PLATE_SET2@3');
  assert.equal(capItemLevel('T6_SHOES_LEATHER_SET3@2', 9), 'T6_SHOES_LEATHER_SET3@2');
  assert.equal(withTierEnchant('T8_2H_CLAYMORE@3', 7, 0), 'T7_2H_CLAYMORE');
});

test('同阶共价默认只对装备 / 武器 / 副手 / 披风开（不含采集工具和采集套装）', () => {
  assert.equal(groupedByDefault('MAIN_SWORD'), true);
  assert.equal(groupedByDefault('2H_CLAYMORE'), true);
  assert.equal(groupedByDefault('CAPEITEM_FW_MARTLOCK'), true);
  assert.equal(groupedByDefault('MEAL_STEW'), false);
  assert.equal(groupedByDefault('POTION_HEAL'), false);
  assert.equal(groupedByDefault('MOUNT_HORSE'), false);
  assert.equal(groupedByDefault('2H_TOOL_PICK_AVALON'), false);
  assert.equal(groupedByDefault('HEAD_GATHERER_FIBER'), false);
  assert.equal(groupedByDefault('2H_DUALSICKLE_UNDEAD'), true);
});

test('补装规则：标签 × 位置 × 部位', async () => {
  const lib = await import('../src/lib/regearLevel');
  const slotLimit = (tier: string, ...rest: [string | null, string]) => lib.slotLimit(R[tier], ...rest);
  const slotRequirement = (tier: string, ...rest: [string | null, string]) => lib.slotRequirement(R[tier], ...rest);
  const overRule = (tier: string, ...rest: [string, { itemId: string; slot: string; awakened?: boolean }]) => lib.overRule(R[tier], ...rest);
  const underRule = (tier: string, ...rest: [string, { itemId: string; slot: string; awakened?: boolean }]) => lib.underRule(R[tier], ...rest);
  assert.equal(lib.regearTierForTags(SETS, []), '6.3');
  assert.equal(lib.regearTierForTags(SETS, ['7.3']), '7.3');
  assert.equal(lib.regearTierForTags(SETS, ['7.3', '8.3']), '8.3');

  // 6.3：DPS 主手平 9，其他位置主手平 8；头 / 鞋平 8，甲平 9
  assert.equal(slotLimit('6.3', 'DPS', 'MainHand'), 9);
  assert.equal(slotLimit('6.3', 'Healer', 'MainHand'), 8);
  assert.equal(slotLimit('6.3', 'Tank', 'Armor'), 9);
  assert.equal(slotLimit('6.3', 'Support', 'Shoes'), 8);
  // 7.3
  assert.equal(slotLimit('7.3', 'DPS', 'MainHand'), 10);
  assert.equal(slotLimit('7.3', 'Healer', 'MainHand'), 9);
  assert.equal(slotLimit('7.3', 'Tank', 'MainHand'), 8);
  assert.equal(slotLimit('7.3', 'Tank', 'Head'), 9);
  assert.equal(slotLimit('7.3', 'Support', 'Armor'), 10);
  // 8.3：DPS 主手 11、坦克 / 辅助甲 11，其他同 7.3
  assert.equal(slotLimit('8.3', 'DPS', 'MainHand'), 11);
  assert.equal(slotLimit('8.3', 'DPS', 'Armor'), 10);
  assert.equal(slotLimit('8.3', 'Tank', 'Armor'), 11);
  assert.equal(slotLimit('8.3', 'Support', 'Armor'), 11);
  assert.equal(slotLimit('8.3', 'Healer', 'MainHand'), 9);
  // 副手跟主手；披风 6.3 平 7、7.3 / 8.3 平 8（不分职责）；表外职责按整套上限；药不算
  assert.equal(slotLimit('6.3', 'Healer', 'OffHand'), 8);
  assert.equal(slotLimit('6.3', 'DPS', 'Cape'), 7);
  assert.equal(slotLimit('6.3', 'BM', 'Cape'), 7);
  assert.equal(slotLimit('7.3', 'DPS', 'Cape'), 8);
  assert.equal(slotLimit('8.3', null, 'Cape'), 8);
  assert.equal(slotRequirement('6.3', 'DPS', 'Cape'), null);
  assert.equal(slotLimit('6.3', 'BM', 'Armor'), 9);
  assert.equal(slotLimit('6.3', 'DPS', 'Potion'), null);
  assert.equal(slotRequirement('6.3', 'BM', 'Armor'), null);

  // 只有 6.3 却穿 7.3 甲 → 高于规则；觉醒主手不算高于
  assert.equal(overRule('6.3', 'DPS', { itemId: 'T7_ARMOR_PLATE_SET1@3', slot: 'Armor' }), true);
  assert.equal(overRule('6.3', 'DPS', { itemId: 'T6_ARMOR_PLATE_SET1@3', slot: 'Armor' }), false);
  assert.equal(overRule('7.3', 'Tank', { itemId: 'T6_MAIN_MACE@3', slot: 'MainHand', awakened: true }), false);
  assert.equal(overRule('7.3', 'Tank', { itemId: 'T6_MAIN_MACE@3', slot: 'MainHand' }), true);
  // 6.3 坦克没有觉醒权限：觉醒主手当普通武器，平 8 以上算高于
  assert.equal(lib.awakenedAllowed(R['6.3'], 'Tank'), false);
  assert.equal(lib.awakenedAllowed(R['7.3'], 'Tank'), true);
  assert.equal(lib.awakenedAllowed(R['7.3'], 'DPS'), false);
  assert.equal(overRule('6.3', 'Tank', { itemId: 'T6_MAIN_MACE@3', slot: 'MainHand', awakened: true }), true);
  assert.equal(overRule('6.3', 'Tank', { itemId: 'T4_MAIN_MACE@4', slot: 'MainHand', awakened: true }), false);
  // 没穿到规则等级
  assert.equal(underRule('7.3', 'DPS', { itemId: 'T6_ARMOR_PLATE_SET1@3', slot: 'Armor' }), true);
  assert.equal(underRule('7.3', 'Tank', { itemId: 'T4_MAIN_MACE@4', slot: 'MainHand', awakened: true }), false);
  assert.equal(underRule('6.3', 'DPS', { itemId: 'T6_SHOES_LEATHER_SET1@2', slot: 'Shoes' }), false);
});

test('单件例外：只在这套规则（可限定职责）下生效，优先于职责 × 部位表', () => {
  const rules = parseRuleSet(
    {
      ...R['6.3'],
      items: [
        { item: 'T8_2H_CLAYMORE@3', role: null, max: 10, min: 8 },
        { item: 'MAIN_SWORD', role: 'DPS', max: null, min: null },
        { item: 'MAIN_SWORD', role: 'Healer', max: 7, min: null },
      ],
    },
    R['6.3']
  );
  assert.equal(rules.items[0].item, '2H_CLAYMORE');
  assert.equal(limitOf(rules, 'DPS', 'MainHand', 'T8_2H_CLAYMORE@3'), 10);
  assert.equal(limitOf(rules, 'Tank', 'MainHand', 'T8_2H_CLAYMORE@3'), 10);
  assert.equal(needOf(rules, 'Tank', 'MainHand', 'T6_2H_CLAYMORE'), 8);
  assert.equal(limitOf(rules, 'DPS', 'MainHand', 'T8_MAIN_SWORD@3'), null); // 不限上限
  assert.equal(limitOf(rules, 'Healer', 'MainHand', 'T8_MAIN_SWORD@3'), 7);
  assert.equal(limitOf(rules, 'Tank', 'MainHand', 'T8_MAIN_SWORD@3'), 8); // 没有例外 → 按表
  assert.equal(limitOf(rules, 'DPS', 'MainHand', 'T8_MAIN_AXE'), 9);
  // 别的规则不受影响
  assert.equal(limitOf(R['7.3'], 'DPS', 'MainHand', 'T8_2H_CLAYMORE@3'), 10);
  assert.equal(limitOf(R['8.3'], 'DPS', 'MainHand', 'T8_2H_CLAYMORE@3'), 11);
});

test('规则校验', () => {
  assert.throws(() => parseRuleSet({ ...R['6.3'], cape: 13 }, R['6.3']), /披风上限/);
  assert.throws(() => parseRuleSet({ ...R['6.3'], roles: { DPS: { ...R['6.3'].roles.DPS, Head: { max: 8, min: 9 } } } }, R['6.3']), /下限不能高于上限/);
  assert.throws(() => parseRuleSet({ ...R['6.3'], items: [{ item: 'MAIN_SWORD', role: null, max: 9 }, { item: 'T7_MAIN_SWORD', role: null, max: 8 }] }, R['6.3']), /重复/);
  const ok = parseRuleSet({ ...R['6.3'], roles: { DPS: { ...R['6.3'].roles.DPS, Head: { max: 9, min: '' } } } }, R['6.3']);
  assert.deepEqual(ok.roles.DPS.Head, { max: 9, min: null });
});

test('副手单独一列（老数据没有 → 跟主手）；7.3 / 8.3 的下限跟 6.3', async () => {
  const lib = await import('../src/lib/regearLevel');
  const sets = structuredClone(DEFAULT_RULE_SETS);
  // 老数据：没有副手列
  delete (sets[0].roles.Healer as Partial<typeof sets[0]['roles']['Healer']>).OffHand;
  assert.equal(lib.slotLimit(sets[0], 'Healer', 'OffHand'), 8);
  lib.normalizeRuleSet(sets[0]);
  assert.deepEqual(sets[0].roles.Healer.OffHand, { max: 8, min: 8 });
  sets[0].roles.DPS.OffHand = { max: 8, min: null };
  assert.equal(lib.slotLimit(sets[0], 'DPS', 'OffHand'), 8);
  assert.equal(lib.slotLimit(sets[0], 'DPS', 'MainHand'), 9);
  assert.equal(lib.slotRequirement(sets[0], 'DPS', 'OffHand'), null);

  sets[1].roles.DPS.Head = { max: 9, min: 9 };
  sets[1].roles.BM = { ...sets[1].roles.DPS };
  lib.withSharedMins(sets);
  assert.deepEqual(sets[1].roles.DPS.Head, { max: 9, min: 8 });
  assert.equal(sets[1].roles.DPS.OffHand.min, null);
  assert.equal(sets[2].roles.Tank.Armor.max, 11);
  assert.equal(sets[2].roles.Tank.Armor.min, 9);
  assert.equal(sets[1].roles.BM.Head.min, null);
});
