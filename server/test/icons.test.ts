import { test } from 'node:test';
import assert from 'node:assert/strict';
import { iconVariants } from '../src/services/catalog';

test('图标预下载：装备 T4+ 附魔 0–4 × 品质 1–5；低阶装备只有本体；食物附魔 0–3；坐骑只要本体', () => {
  const sword = iconVariants({ itemId: 'T8_MAIN_SWORD', slot: 'MainHand', tier: 8 });
  assert.equal(sword.length, 25);
  assert.deepEqual(sword[0], { itemId: 'T8_MAIN_SWORD', q: 1 });
  assert.deepEqual(sword.at(-1), { itemId: 'T8_MAIN_SWORD@4', q: 5 });
  assert.equal(iconVariants({ itemId: 'T3_HEAD_CLOTH_SET1', slot: 'Head', tier: 3 }).length, 5);
  assert.deepEqual(iconVariants({ itemId: 'T8_MEAL_STEW', slot: 'Food', tier: 8 }).map(v => v.itemId), ['T8_MEAL_STEW', 'T8_MEAL_STEW@1', 'T8_MEAL_STEW@2', 'T8_MEAL_STEW@3']);
  assert.deepEqual(iconVariants({ itemId: 'T8_MOUNT_HORSE', slot: 'Mount', tier: 8 }), [{ itemId: 'T8_MOUNT_HORSE', q: 1 }]);
  assert.deepEqual(iconVariants({ itemId: 'PLAYERISLAND_X', slot: null, tier: null }), []);
});
