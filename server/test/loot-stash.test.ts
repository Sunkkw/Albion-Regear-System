import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 滞留在外的 loot：Looter 登记（CTA + 地图 + 截图）→ 管理确认滞留在外 → 本人或管理标已带回；疑似已带回；不影响对账
const dbFile = path.join(__dirname, 'loot-stash.db');
process.env.DATABASE_URL = `file:${dbFile}`;
process.env.ITEM_NAME_BACKGROUND_FETCH = 'off';

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});
after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

const HEADER =
  'timestamp_utc;looted_by__alliance;looted_by__guild;looted_by__name;item_id;item_name;quantity;looted_from__alliance;looted_from__guild;looted_from__name;died;died_player_guild;killed_by;killed_by_guild;average_est_market_value;cluster;died_player_alliance;killed_by_alliance';
const line = (at: string, looter: string, itemId: string, name: string, qty: number, value: number) =>
  `${at};WSND;Boar Army;${looter};${itemId};${name};${qty};XX;Enemy Guild;Victim;;;;;${value};Somewhere;;`;
const chestHead = '"日期"\t"玩家"\t"物品"\t"附魔"\t"品质"\t"数量"';

test('parseSilver：20M / 1.5b / 500k / 纯数字', async () => {
  const { parseSilver } = await import('../src/services/lootStash');
  assert.equal(parseSilver('20M'), 20_000_000);
  assert.equal(parseSilver('1.5b'), 1_500_000_000);
  assert.equal(parseSilver('500k'), 500_000);
  assert.equal(parseSilver('12,000,000'), 12_000_000);
  assert.equal(parseSilver(''), null);
  assert.throws(() => parseSilver('二十M'), /估值格式/);
});

test('登记 → 管理确认 → 标已带回；疑似已带回；对账不受影响', async () => {
  const { default: prisma } = await import('../src/db');
  const loot = await import('../src/services/loot');
  const s = await import('../src/services/lootStash');
  const { canViewUpload } = await import('../src/services/uploadAccess');
  const { updateSettings } = await import('../src/services/settings');
  await updateSettings({ loot: { guilds: ['Boar Army'] } }, 'admin');

  const staff = await prisma.member.create({ data: { displayName: 'Officer', canRegear: true, isMember: true } });
  const looter = await prisma.member.create({ data: { displayName: 'LooterM', isMember: true } });
  const nobody = await prisma.member.create({ data: { displayName: 'Nobody', isMember: true } });
  await prisma.memberTag.create({ data: { memberId: looter.id, tag: 'BS:Looter' } });
  await prisma.character.create({ data: { id: 'c-eve', name: 'Eve', memberId: looter.id, inGuild: true } });
  const cta = await prisma.ctaEvent.create({ data: { code: 'stash001', title: '12-07 CTA', startTime: new Date(Date.now() - 2 * 86400_000), status: 'ended', createdBy: staff.id } });
  const draft = await prisma.ctaEvent.create({ data: { code: 'stash002', title: 'draft', startTime: new Date(), status: 'draft', createdBy: staff.id } });
  const date = cta.startTime.toISOString().slice(0, 10);
  const at = (minutes: number) => new Date(cta.startTime.getTime() + minutes * 60_000);
  const chestTime = (d: Date) => `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}/${d.getUTCFullYear()} ${d.toISOString().slice(11, 19)}`;

  // 权限 / 必填
  await assert.rejects(s.stashOptions(nobody), /只有 Looter/);
  const options = await s.stashOptions(looter);
  assert.deepEqual(options.ctas.map(c => c.id), [cta.id], '草稿 CTA 不列');
  await assert.rejects(s.createStash(nobody, { ctaEventId: cta.id, zone: 'X' }, ['loot/a.png']), /只有 Looter/);
  await assert.rejects(s.createStash(looter, { ctaEventId: draft.id, zone: 'X' }, ['loot/a.png']), /哪一场 CTA/);
  await assert.rejects(s.createStash(looter, { ctaEventId: cta.id, zone: '' }, ['loot/a.png']), /请选地图/);
  await assert.rejects(s.createStash(looter, { ctaEventId: cta.id, zone: 'Avalanche Incline' }, []), /至少上传一张截图/);
  await assert.rejects(s.createStash(looter, { ctaEventId: cta.id, zone: 'Caerleon', forMemberId: nobody.id }, ['loot/a.png']), /只有管理/);

  const { id } = await s.createStash(looter, { ctaEventId: cta.id, zone: 'avalanche incline', value: '20M', note: '一半在走私' }, ['loot/stash-1.png']);
  let mine = (await s.myStashes(looter)).stashes;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].date, date);
  assert.equal(mine[0].value, 20_000_000);
  assert.equal(mine[0].status, 'pending');
  assert.equal(mine[0].zone, 'Avalanche Incline', '地图名规范成列表里的写法');
  await assert.rejects(s.createStash(looter, { ctaEventId: cta.id, zone: 'Nowhere Land' }, ['loot/a.png']), /找不到地图/);
  assert.equal(await canViewUpload(looter, 'loot/stash-1.png'), true);
  assert.equal(await canViewUpload(nobody, 'loot/stash-1.png'), false);

  // 管理整条标「滞留在外」+ 留言 → Looter 那边看不到是谁
  await s.staffStashUpdate({ id: staff.id, name: 'Officer' }, id, { status: 'stashed', text: '确认' }, ['loot/staff.png']);
  mine = (await s.myStashes(looter)).stashes;
  assert.equal(mine[0].status, 'stashed');
  assert.equal(mine[0].updates[0].authorName, '', 'Looter 看不到是哪个管理');
  assert.equal(await canViewUpload(looter, 'loot/staff.png'), true, '自己登记下管理传的截图能看');
  await assert.rejects(s.deleteStash(looter, id), /管理已经处理过/);
  await assert.rejects(s.staffStashUpdate({ id: staff.id, name: 'Officer' }, id, { status: 'closed' as never }, []), /状态/);
  await assert.rejects(s.memberStashUpdate(nobody, id, { text: 'x' }, []), /没有这条登记/);

  // 对账：Eve 捡了 2 把弓 1 件甲，当天只交了 1 把弓
  await loot.uploadLootLog(looter, {
    date,
    fileName: 'e.csv',
    text: [HEADER, line(at(10).toISOString(), 'Eve', 'T6_2H_LONGBOW@2', '大师级长弓', 2, 1_000_000), line(at(11).toISOString(), 'Eve', 'T8_ARMOR_PLATE_SET3@1', '禅师级守卫铠甲', 1, 800_000)].join('\n'),
  });
  await loot.pasteChestLog({ id: staff.id, name: 'Officer' }, date, [chestHead, `"${chestTime(at(60))}"\t"Eve"\t"大师级长弓"\t"2"\t"1"\t"1"`].join('\r\n'));
  const eve = () => loot.lootDayView(date).then(v => v.players.find(p => p.name === 'Eve')!);
  const before = await eve();
  assert.equal(before.missingCount, 2, '登记不影响对账');
  assert.deepEqual(before.stashes.map(x => x.id), [id], '对账那一行带上登记提示');

  // 还没带回：疑似已带回里 0
  let check = await s.stashReturnCheck();
  assert.equal(check.rows.length, 1);
  assert.equal(check.rows[0].dayReady, true);
  assert.equal(check.rows[0].missingCount, 2);
  assert.equal(check.rows[0].matchedCount, 0);

  // 第二天的箱子日志（贴在第二天）：Eve 存了 1 把弓 + 1 件甲 + 1 件不相干的；别人存的不算；同一段贴两次只算一次
  const next = new Date(cta.startTime.getTime() + 86400_000).toISOString().slice(0, 10);
  const later = [
    chestHead,
    `"${chestTime(at(1500))}"\t"Eve"\t"大师级长弓"\t"2"\t"1"\t"1"`,
    `"${chestTime(at(1501))}"\t"eve"\t"禅师级守卫铠甲"\t"1"\t"1"\t"1"`,
    `"${chestTime(at(1502))}"\t"Eve"\t"大师级长弓"\t"0"\t"1"\t"1"`,
    `"${chestTime(at(1503))}"\t"Someone"\t"禅师级守卫铠甲"\t"1"\t"1"\t"1"`,
  ].join('\r\n');
  await loot.pasteChestLog({ id: staff.id, name: 'Officer' }, next, later);
  await loot.pasteChestLog({ id: staff.id, name: 'Officer' }, next, later);
  check = await s.stashReturnCheck();
  assert.equal(check.rows[0].matchedCount, 2);
  assert.equal(check.rows[0].matchedValue, 1_300_000, '弓 1M 是 2 把的总价');
  assert.deepEqual(check.rows[0].items.map(i => [i.itemId, i.matched, i.deposits[0].date]).sort(), [['T6_2H_LONGBOW@2', 1, next], ['T8_ARMOR_PLATE_SET3@1', 1, next]]);
  assert.equal((await eve()).missingCount, 2, '疑似已带回也不改对账');

  // Looter 标已带回 = 了结：不在疑似已带回里，记下是谁标的；之后还能补留言
  await s.memberStashUpdate(looter, id, { text: '带回来了', returned: 'true' }, ['loot/back.png']);
  assert.equal((await s.myStashes(looter)).stashes[0].status, 'returned');
  const list = await s.listStashes({ status: 'returned' });
  assert.equal(list.stashes.length, 1);
  assert.equal(list.stashes[0].closedByName, 'Eve');
  assert.equal(list.counts.returned.value, 20_000_000);
  assert.equal((await s.stashReturnCheck()).rows.length, 0);
  await s.memberStashUpdate(looter, id, { text: '补一句' }, []);
  // 管理改回滞留在外 → 清掉了结人，又回到疑似已带回
  await s.staffStashUpdate({ id: staff.id, name: 'Officer' }, id, { status: 'stashed', text: '还差一件' }, []);
  assert.equal((await s.listStashes({ status: 'stashed' })).stashes[0].closedByName, null);
  assert.equal((await s.stashReturnCheck()).rows.length, 1);
  assert.ok(await prisma.auditLog.findFirst({ where: { action: 'loot.stash.status', target: id } }));

  // 管理替人登记；待确认的 Looter 可以删
  const other = await s.createStash(staff, { ctaEventId: cta.id, zone: 'caerleon', forMemberId: looter.id }, ['loot/x.png']);
  const row = (await s.listStashes({ status: 'open' })).stashes.find(x => x.id === other.id)!;
  assert.equal(row.memberName, 'Eve');
  assert.equal(row.createdByName, 'Officer');
  assert.equal(row.zone, 'Caerleon');
  const removed = await s.deleteStash(looter, other.id);
  assert.deepEqual(removed.removed, ['loot/x.png']);
});
