import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// 用独立的测试库，跑真实的「开拍 → 出价 → 结算扣 BA币 / 补银币 → 作废退款」流程
const dbFile = path.join(__dirname, 'auctions.db');
process.env.DATABASE_URL = `file:${dbFile}`;

before(() => {
  fs.rmSync(dbFile, { force: true });
  execSync('npx prisma db push --skip-generate', { cwd: path.join(__dirname, '..'), env: { ...process.env }, stdio: 'ignore' });
});

before(async () => {
  const { updateSettings } = await import('../src/services/settings');
  await updateSettings({ auctionsEnabled: true }, 'admin-1');
});

after(async () => {
  const { default: prisma } = await import('../src/db');
  await prisma.$disconnect();
  fs.rmSync(dbFile, { force: true });
});

const minutes = (n: number) => new Date(Date.now() + n * 60_000);
// 只有管理员能开拍：下面的流程测试用它让普通成员当卖家，测卖家这边的规则
const asAdmin = <T extends object>(member: T) => ({ ...member, isAdmin: true });

test('公开加价：加价幅度、防卡点顺延、余额不够补银币、BA币转给卖家、作废退款', async () => {
  const { default: prisma } = await import('../src/db');
  const auctions = await import('../src/services/auctions');
  const balance = async (memberId: string) => (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;

  const seller = await prisma.member.create({ data: { displayName: 'Seller' } });
  const a = await prisma.member.create({ data: { displayName: 'Alice' } });
  const b = await prisma.member.create({ data: { displayName: 'Bob' } });
  const admin = await prisma.member.create({ data: { displayName: 'Boss', isAdmin: true } });
  await prisma.pointsLedger.create({ data: { memberId: a.id, delta: 300, kind: 'manual' } });
  await prisma.pointsLedger.create({ data: { memberId: b.id, delta: 1000, kind: 'manual' } });

  await assert.rejects(auctions.createAuction(asAdmin(seller), { title: 'x', mode: 'open', startPrice: 100, endTime: minutes(1), proceedsTo: 'seller', currency: 'ba' }), /至少在 5 分钟以后/);
  const auction = await auctions.createAuction(asAdmin(seller), { title: '8.3 坐骑', mode: 'open', startPrice: 100, minIncrement: 50, endTime: minutes(60), proceedsTo: 'seller', currency: 'ba' });

  // 图片：最多 6 张，详情里按顺序给地址
  await assert.rejects(auctions.createAuction(asAdmin(seller), { title: 'x', mode: 'open', startPrice: 1, endTime: minutes(60), proceedsTo: 'seller', currency: 'ba', imagePaths: Array.from({ length: 7 }, (_, i) => `auction/${i}.webp`) }), /截图最多 6 张/);
  const pictured = await auctions.createAuction(asAdmin(seller), { title: '有图', mode: 'open', startPrice: 1, endTime: minutes(60), proceedsTo: 'seller', currency: 'ba', imagePaths: ['auction/a.webp', 'auction/b.webp'] });
  assert.deepEqual((await auctions.getAuction(a, pictured.id)).auction.images, ['/api/uploads/auction/a.webp', '/api/uploads/auction/b.webp']);

  await assert.rejects(auctions.placeBid(seller, auction.id, 200), /不能给自己/);
  await assert.rejects(auctions.placeBid(a, auction.id, 99), /起拍价/);
  await auctions.placeBid(a, auction.id, 100);
  await assert.rejects(auctions.placeBid(a, auction.id, 500), /你现在就是最高价/);
  await assert.rejects(auctions.placeBid(b, auction.id, 120), /出价至少 150/);
  await auctions.placeBid(b, auction.id, 150);
  // 出价不受余额限制：Alice 只有 300 也能出 800
  await auctions.placeBid(a, auction.id, 800);

  // 最后 5 分钟出价 → 顺延到出价后 5 分钟
  await prisma.auction.update({ where: { id: auction.id }, data: { endTime: minutes(1) } });
  const at = new Date();
  await auctions.placeBid(b, auction.id, 850, () => at);
  assert.equal((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).endTime.getTime(), at.getTime() + auctions.ANTI_SNIPE_MS);
  await auctions.placeBid(a, auction.id, 900);

  // 没到点不结算
  assert.equal(await auctions.settleAuction(auction.id), null);
  assert.equal(await auctions.settleAuction(auction.id, minutes(10)), 'sold');
  assert.equal(await auctions.settleAuction(auction.id, minutes(10)), null, '结算过的不会再扣一次');
  const sold = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
  assert.equal(sold.status, 'sold');
  assert.equal(sold.winnerId, a.id);
  assert.equal(sold.price, 900);
  assert.equal(sold.paidPoints, 300, '先扣光 BA币');
  assert.equal(sold.silverDue, 600, '差的补银币');
  assert.equal(await balance(a.id), 0);
  assert.equal(await balance(seller.id), 300, 'BA币 转给卖家');
  assert.equal(await balance(b.id), 1000);
  await assert.rejects(auctions.placeBid(b, auction.id, 2000), /已经结束/);

  // 银币：收入归卖家 → 卖家能确认；别人不行
  await assert.rejects(auctions.confirmSilver(b, auction.id), /只有卖家或管理员/);
  await auctions.confirmSilver(seller, auction.id);
  await assert.rejects(auctions.confirmSilver(seller, auction.id), /已经确认过了/);
  await auctions.confirmDelivered(seller, auction.id);

  // 作废成交：只有管理员；卖家余额不够扣回就拒绝
  await assert.rejects(auctions.voidSale(seller, auction.id, '不要了'), /需要管理员权限/);
  await prisma.pointsLedger.create({ data: { memberId: seller.id, delta: -250, kind: 'redeem' } });
  await assert.rejects(auctions.voidSale(admin, auction.id, '没补银币'), /卖家余额不够扣回/);
  await prisma.pointsLedger.create({ data: { memberId: seller.id, delta: 250, kind: 'manual' } });
  await auctions.voidSale(admin, auction.id, '没补银币');
  assert.equal(await balance(a.id), 300);
  assert.equal(await balance(seller.id), 0);
  assert.equal((await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } })).status, 'cancelled');
});

test('暗标：截止前看不到金额、可以改价、同价先出的赢、收入归公会卖家拿不到 BA币、流拍、卖家下架', async () => {
  const { default: prisma } = await import('../src/db');
  const auctions = await import('../src/services/auctions');
  const balance = async (memberId: string) => (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;

  const seller = await prisma.member.create({ data: { displayName: 'Seller2' } });
  const c = await prisma.member.create({ data: { displayName: 'Carol' } });
  const d = await prisma.member.create({ data: { displayName: 'Dave' } });
  await prisma.pointsLedger.create({ data: { memberId: c.id, delta: 5000, kind: 'manual' } });
  await prisma.pointsLedger.create({ data: { memberId: d.id, delta: 5000, kind: 'manual' } });

  const auction = await auctions.createAuction(asAdmin(seller), { title: '暗标', mode: 'sealed', startPrice: 100, endTime: minutes(30), proceedsTo: 'guild', currency: 'ba' });
  await auctions.placeBid(c, auction.id, 1000);
  await auctions.placeBid(d, auction.id, 2000);
  await auctions.placeBid(d, auction.id, 500); // 改价（往下也行）
  await auctions.placeBid(c, auction.id, 500); // 同价，后改的
  assert.equal(await prisma.auctionBid.count({ where: { auctionId: auction.id } }), 2, '一人一条');

  const seen = await auctions.getAuction(c, auction.id);
  assert.equal(seen.auction.bidCount, 2);
  assert.equal(seen.auction.currentPrice, null, '暗标截止前不公开');
  assert.deepEqual(seen.auction.bids, []);
  assert.equal(seen.auction.myBid, 500);
  // 有人出价后卖家不能自己下架
  await assert.rejects(auctions.cancelAuction(seller, auction.id, ''), /已经有人出价/);

  assert.equal(await auctions.settleAuction(auction.id, minutes(31)), 'sold');
  const sold = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
  assert.equal(sold.winnerId, d.id, '同价按出价时间早的');
  assert.equal(sold.silverDue, 0);
  assert.equal(await balance(d.id), 4500);
  assert.equal(await balance(seller.id), 0, '收入归公会：卖家拿不到 BA币');
  const after = await auctions.getAuction(c, auction.id);
  assert.equal(after.auction.bids.length, 2, '截止后公开');

  // 没人出价 = 流拍；卖家没人出价时可以自己下架
  const empty = await auctions.createAuction(asAdmin(seller), { title: '流拍', mode: 'sealed', startPrice: 1, endTime: minutes(30), proceedsTo: 'seller', currency: 'ba' });
  assert.equal(await auctions.settleAuction(empty.id, minutes(31)), 'unsold');
  const pulled = await auctions.createAuction(asAdmin(seller), { title: '下架', mode: 'open', startPrice: 1, endTime: minutes(30), proceedsTo: 'seller', currency: 'ba' });
  await auctions.cancelAuction(seller, pulled.id, '');
  assert.equal((await prisma.auction.findUniqueOrThrow({ where: { id: pulled.id } })).status, 'cancelled');
});

test('收银币：不用选就开不了拍、不动钱包、全部记成要付的银币、收入归公会只有管理员确认、作废不动钱包', async () => {
  const { default: prisma } = await import('../src/db');
  const auctions = await import('../src/services/auctions');
  const balance = async (memberId: string) => (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;

  const seller = await prisma.member.create({ data: { displayName: 'Seller3' } });
  const buyer = await prisma.member.create({ data: { displayName: 'Erin' } });
  const admin = await prisma.member.create({ data: { displayName: 'Boss3', isAdmin: true } });
  await prisma.pointsLedger.create({ data: { memberId: buyer.id, delta: 5000, kind: 'manual' } });

  await assert.rejects(auctions.createAuction(asAdmin(seller), { title: 'x', mode: 'open', startPrice: 1, endTime: minutes(30), proceedsTo: 'guild', currency: 'gold' }), /收 BA币 还是银币/);

  const auction = await auctions.createAuction(asAdmin(seller), { title: '收银币', mode: 'open', startPrice: 1000, endTime: minutes(30), proceedsTo: 'guild', currency: 'silver' });
  await auctions.placeBid(buyer, auction.id, 3000);
  assert.equal(await auctions.settleAuction(auction.id, minutes(31)), 'sold');
  const sold = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
  assert.equal(sold.paidPoints, 0);
  assert.equal(sold.silverDue, 3000);
  assert.equal(await balance(buyer.id), 5000, '钱包里有 BA币 也不扣');
  assert.equal(await prisma.pointsLedger.count({ where: { auctionId: auction.id } }), 0);

  await assert.rejects(auctions.confirmSilver(seller, auction.id), /由管理员确认银币/);
  await auctions.confirmSilver(admin, auction.id);

  await auctions.voidSale(admin, auction.id, '测试');
  assert.equal(await balance(buyer.id), 5000);
  assert.equal(await prisma.pointsLedger.count({ where: { auctionId: auction.id } }), 0);
});

test('只收 BA币：出价不能超过余额、结算时跳过余额不够的、都不够就流拍、不会有银币', async () => {
  const { default: prisma } = await import('../src/db');
  const auctions = await import('../src/services/auctions');
  const balance = async (memberId: string) => (await prisma.pointsLedger.aggregate({ where: { memberId }, _sum: { delta: true } }))._sum.delta ?? 0;

  const seller = await prisma.member.create({ data: { displayName: 'Seller4' } });
  const rich = await prisma.member.create({ data: { displayName: 'Rich' } });
  const spender = await prisma.member.create({ data: { displayName: 'Spender' } });
  await prisma.pointsLedger.create({ data: { memberId: rich.id, delta: 600, kind: 'manual' } });
  const grant = await prisma.pointsLedger.create({ data: { memberId: spender.id, delta: 1000, kind: 'manual' } });

  const auction = await auctions.createAuction(asAdmin(seller), { title: '只收BA币', mode: 'open', startPrice: 100, endTime: minutes(30), proceedsTo: 'seller', currency: 'ba', baOnly: '1' });
  await assert.rejects(auctions.placeBid(rich, auction.id, 601), /只收 BA币，出价不能超过你的余额 600/);
  await auctions.placeBid(rich, auction.id, 500);
  await auctions.placeBid(spender, auction.id, 900);
  // 出价之后把钱花了：结算时余额不够，跳过，由下一个出价的人得（按他自己的出价）
  await prisma.pointsLedger.update({ where: { id: grant.id }, data: { delta: 800 } });
  assert.equal(await auctions.settleAuction(auction.id, minutes(31)), 'sold');
  const sold = await prisma.auction.findUniqueOrThrow({ where: { id: auction.id } });
  assert.equal(sold.winnerId, rich.id);
  assert.equal(sold.price, 500);
  assert.equal(sold.paidPoints, 500);
  assert.equal(sold.silverDue, 0, '不会有银币');
  assert.equal(await balance(rich.id), 100);
  assert.equal(await balance(seller.id), 500);
  assert.equal(await balance(spender.id), 800);

  // 所有出价的人都不够 = 流拍，谁的钱都不动
  const nobody = await auctions.createAuction(asAdmin(seller), { title: '都不够', mode: 'sealed', startPrice: 50, endTime: minutes(30), proceedsTo: 'seller', currency: 'ba', baOnly: '1' });
  await auctions.placeBid(rich, nobody.id, 100);
  await prisma.pointsLedger.create({ data: { memberId: rich.id, delta: -100, kind: 'redeem' } });
  assert.equal(await auctions.settleAuction(nobody.id, minutes(31)), 'unsold');
  assert.equal(await prisma.pointsLedger.count({ where: { auctionId: nobody.id } }), 0);

  // 收银币时只收 BA币 不生效
  const silver = await auctions.createAuction(asAdmin(seller), { title: '银币', mode: 'open', startPrice: 1, endTime: minutes(30), proceedsTo: 'seller', currency: 'silver', baOnly: '1' });
  assert.equal(silver.baOnly, false);
});

test('只有管理员能开拍；关掉后成员看不到也参与不了、到点不结算，管理员还能查看和处理', async () => {
  const { default: prisma } = await import('../src/db');
  const auctions = await import('../src/services/auctions');
  const { updateSettings } = await import('../src/services/settings');
  const member = await prisma.member.create({ data: { displayName: 'Member' } });
  const bidder = await prisma.member.create({ data: { displayName: 'Bidder' } });
  const admin = await prisma.member.create({ data: { displayName: 'Boss', isAdmin: true } });
  const input = { title: '开关', mode: 'open', startPrice: 1, endTime: minutes(60), proceedsTo: 'guild', currency: 'silver' };

  await assert.rejects(auctions.createAuction(member, input), /只有管理员能开拍/);
  const auction = await auctions.createAuction(admin, input);
  await auctions.placeBid(bidder, auction.id, 5);
  await auctions.placeBid(member, auction.id, 6);

  await updateSettings({ auctionsEnabled: false }, 'admin-1');
  try {
    await assert.rejects(auctions.createAuction(admin, input), /拍卖功能已关闭/);
    await assert.rejects(auctions.createAuction(member, input), /只有管理员能开拍/);
    await assert.rejects(auctions.placeBid(bidder, auction.id, 10), /拍卖功能已关闭/);
    await assert.rejects(auctions.listAuctions(member), /拍卖功能已关闭/);
    await assert.rejects(auctions.getAuction(member, auction.id), /拍卖功能已关闭/);

    // 到点不结算，出价记录还在
    assert.equal(await auctions.settleAuction(auction.id, minutes(120)), null);
    assert.deepEqual(await auctions.settleDueAuctions(minutes(120)), { settled: 0 });
    const seen = (await auctions.getAuction(admin, auction.id, minutes(120))).auction;
    assert.equal(seen.status, 'active');
    assert.equal(seen.currentPrice, 6);
    assert.equal(seen.can.bid, false);
  } finally {
    await updateSettings({ auctionsEnabled: true }, 'admin-1');
  }
  assert.equal(await auctions.settleAuction(auction.id, minutes(120)), 'sold');
});
