import fs from 'node:fs';
import { Router } from 'express';
import prisma from '../db';
import { badRequest, forbidden, int, notFound, parseRange, route, str, strArray } from '../http';
import { actorOf, hasPermission, requireAdminPath } from '../auth/session';
import { sendCsv } from '../lib/csv';
import { saveUpload, upload, uploadMany } from '../lib/uploads';
import { getSettings, updateSettings, SLOT_OPTIONS, ROLE_TAGS, tagRoleConfigured, ourGuilds } from '../services/settings';
import { createRuleSet, deleteRuleSet, getRuleSets, updateRuleSet } from '../services/regearRules';
import { adminResetPassword } from '../services/accounts';
import { gameName, MEMBER_WITH_CHARACTERS, memberSummary, setPermissionGrant, setTag, unbindCharacter } from '../services/members';
import { clearLockerSet, importLockers, lockerOverview, saveLockerLayout, setLocker, suggestLocker } from '../services/lockers';
import { listGuildEvents } from '../services/guildEvents';
import { approveClaims, claimPage, editClaimItems, itemLabels, parseItems, reapplyRulesToOpenClaims, rejectClaims, repriceOpenClaims, returnClaimsToPending, serializeClaims } from '../services/claims';
import { cancelCutoff, createCutoff, getCutoff, listCutoffs, markDelivered, renameCutoff, takeCutoff, undoTake } from '../services/cutoff';
import {
  approveMealTicket,
  editMealTicketCounts,
  deliverMeal,
  listMealTickets,
  mealDeliverBoard,
  mealRecentDeliveries,
  mealSpend,
  mealSummary,
  mealStats,
  rejectMealTicket,
  requireAdmin,
  requireDeliver,
  setMealItemGiven,
  skipMealRecipient,
  undeliverMeal,
  returnMealTicket,
  createOnSiteExchange,
  mealAssignableOf,
  setMealAssignable,
  onSiteMemberSearch,
  recentOnSiteExchanges,
  voidOnSiteExchange,
  repriceOpenMealTickets,
} from '../services/mealTickets';
import { addCustomMealItem, addMealMenuItems, getMealMenu, MEAL_MENU_UPLOAD_DIR, removeMealMenuItems, reorderMealMenu, setCustomMealItemImage, setMealMenuOnly, setMealMenuPaused, updateMealMenuItem } from '../services/mealMenu';
import {
  adminFeedbackCategories,
  createFeedbackCategory,
  deleteFeedbackCategory,
  listFeedback,
  reorderFeedbackCategories,
  updateFeedback,
  updateFeedbackCategory,
} from '../services/feedback';
import { adjustPoints, balances, batchAdjustPoints, deathPointsDaily, guildMemberFilter, ledger, ledgerWhere, memberLedger, reverseEntry, type LedgerFilters } from '../services/points';
import { attendanceMatrix } from '../services/attendance';
import { adminGroups, approveAttendanceGroup, rejectAttendanceGroup, reopenAttendanceGroup, updateGroupCount } from '../services/attendanceGroups';
import {
  approveAttendanceClaims,
  approvedByKind,
  addManualScores,
  attendanceClaimWhere,
  listAttendanceClaims,
  playerScoreBreakdown,
  rejectAttendanceClaims,
  reopenAttendanceClaim,
  updateAttendanceClaim,
} from '../services/attendanceClaims';
import { approveResourceReviews, listResourceReviews, rejectResourceReviews, reopenResourceReview, updateRewardRule } from '../services/resourceRewards';
import { memberDetail, memberTable, overview } from '../services/stats';
import { setManualGuild } from '../services/sync';
import { deleteBuild, saveBuild, templateMismatches } from '../services/builds';
import { adjustSiphon, deleteSiphonAdjust, importSiphon, siphonPlayer, siphonSummary } from '../services/siphon';
import { runJobNow, jobStatus } from '../jobs/scheduler';
import { audit, listAuditLogs } from '../services/audit';
import { closePoll, createPoll, deletePoll, lastPollChannels } from '../services/polls';
import { cancelGiveaway, createGiveaway, creditMissingWinners, drawGiveaway, giveawayEntries, lastGiveawayChannels, listGiveaways, reannounceGiveaway, rerollGiveaway, revokeGiveawayWinner } from '../services/giveaways';
import { archiveTicket, listTickets, publishPanel, ticketTranscriptFile } from '../services/tickets';
import { botStatus } from '../bot/events';
import { adminDashboard } from '../services/dashboard';
import { itemSearchIds } from '../services/catalog';
import { adminCharts, chartUnit } from '../services/dashboardCharts';
import { discordChannels } from '../bot/discordRest';
import { kookChannels } from '../bot/kookRest';
import { config } from '../config';
import {
  adminAssign,
  adminEvent,
  adminRemove,
  addPin,
  addSeenToPending,
  archiveTemplate,
  awardAttendance,
  awardClaims,
  adjustAwardClaim,
  setAwardPerson,
  undoAward,
  createEvent,
  getTemplate,
  listEvents,
  listPins,
  listTemplates,
  removePin,
  parseImport,
  regenerateCode, regenerateBsLink, bsGroupLinks, regenerateBsGroupLink,
  rememberAliases,
  saveEventAsTemplate,
  saveTemplate,
  setEventStatus,
  updateEvent,
  updateEventSlots,
  updateSlot,
  markSignup,
} from '../services/cta';
import { lastCtaChannels, publishEvent, repost } from '../services/ctaBot';
import { exportWorkbook } from '../services/ctaExport';
import { lootMissingWorkbook } from '../services/lootExport';
import { battleCandidates, bindBattle, eventCheck, unbindBattle } from '../services/ctaCheck';
import { ctaPostBattleReport, publishCtaReport } from '../services/ctaReport';
import { financialRiskAlerts } from '../services/riskAlerts';
import { langOf } from '../lib/lang';
import { baseOf, listPriceBases, priceBaseDetail, refreshBase, setGroupPrice, setGrouped, setItemPrice } from '../services/prices';
import { closeLootDay, deductLoot, deleteChestPaste, deleteLootUpload, listLootDays, lootDayRows, lootPickupExportRows, lootDayView, lootSettingsView, markLootDoneByStaff, notifyLootDue, pasteChestLog, setLootAlias, setLootDeathOffset, setLootDayRules, waiveLoot } from '../services/loot';
import { LOOT_MESSAGE_IMAGES_MAX, postStaffLootMessage, staffLootThread } from '../services/lootMessages';
import { listStashes, LOOT_STASH_IMAGES_MAX, staffStashUpdate, stashReturnCheck } from '../services/lootStash';
import { applyRoleChanges, dismissRoleChanges, listRoleChanges, scanRoleChanges } from '../services/discordRoles';
import { postAuctionCard } from '../services/auctionCard';
import { postLootUploadPanel } from '../services/lootBot';
import { ctaVoiceReport } from '../services/voice';
import { musterChannelOptions, musterRoom, remindMissing, setMusterChannels } from '../services/activity';

const router = Router();
router.use(requireAdminPath);

/** 管理看板：任意一种管理权限都能进，按权限只给能看的项 */
router.get('/dashboard', route(req => adminDashboard(req.member!, { countsOnly: req.query.counts === '1' })));
router.get('/dashboard/charts', route(req => adminCharts(req.member!, chartUnit(req.query.unit))));
router.get(
  '/dashboard/risks',
  route(req => {
    if (!hasPermission(req.member!, 'regear') && !hasPermission(req.member!, 'admin')) return null;
    return financialRiskAlerts(req.query.days ? Number(req.query.days) : undefined);
  })
);
router.put(
  '/dashboard/risks/settings',
  route(async req => {
    if (!hasPermission(req.member!, 'regear') && !hasPermission(req.member!, 'admin')) throw forbidden('需要 Regear 或管理员权限');
    const next = await updateSettings({ riskAlerts: req.body ?? {} }, req.member!.id);
    await audit(actorOf(req), 'riskAlerts.settings', null, next.riskAlerts);
    return { riskAlerts: next.riskAlerts };
  })
);

const q = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** 管理后台全局快速搜索（任意一种管理权限都能用；未绑定名单仅出勤管理可见） */
router.get(
  '/search',
  route(async req => {
    const query = q(req.query.q)?.slice(0, 40) ?? '';
    if (!query) return { members: [], unbound: [] };
    const members = await prisma.member.findMany({
      where: {
        OR: [
          { displayName: { contains: query } },
          { discordName: { contains: query } },
          { kookName: { contains: query } },
          { lockerLabel: { contains: query } },
          { characters: { some: { name: { contains: query } } } },
        ],
      },
      include: {
        tags: { select: { tag: true } },
        characters: { orderBy: [{ inGuild: 'desc' }, { boundAt: 'asc' }], select: { id: true, name: true, inGuild: true } },
      },
      orderBy: { displayName: 'asc' },
      take: 10,
    });
    const boundCharIds = new Set(members.flatMap(m => m.characters.map(c => c.id)));
    const unbound = hasPermission(req.member!, 'attendance')
      ? (
          await prisma.guildRoster.findMany({
            where: { name: { contains: query } },
            orderBy: [{ inGuild: 'desc' }, { name: 'asc' }],
            take: 10,
            select: { playerId: true, name: true, inGuild: true },
          })
        )
          .filter(r => !boundCharIds.has(r.playerId))
          .slice(0, 5)
      : [];
    return {
      members: members.map(m => ({
        id: m.id,
        displayName: m.displayName,
        gameName: gameName(m),
        lockerLabel: m.lockerLabel,
        tags: m.tags.map(t => t.tag),
        primaryPlayerId: m.characters[0]?.id ?? null,
        characters: m.characters,
      })),
      unbound,
    };
  })
);

/* ============================== 审核 ============================== */

router.get(
  '/claims',
  route(async req => {
    const filters = {
      status: q(req.query.status) ?? 'pending',
      source: q(req.query.source),
      role: q(req.query.role),
      mode: q(req.query.mode),
      tag: q(req.query.tag),
      q: q(req.query.q),
      items: await itemSearchIds(q(req.query.q) ?? ''),
      memberId: q(req.query.memberId),
      guild: q(req.query.guild),
      ...parseRange(req.query as Record<string, unknown>),
    };
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 24, 1), 200);
    const [{ total, ids }, counts] = await Promise.all([claimPage(filters, page, pageSize), prisma.claim.groupBy({ by: ['status'], _count: true })]);
    const rows = await prisma.claim.findMany({ where: { id: { in: ids } }, include: { member: { include: { tags: true } }, cutoff: true } });
    const byId = new Map(rows.map(c => [c.id, c]));
    const claims = ids.map(id => byId.get(id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
    const result = await serializeClaims(claims, { withDeath: true, withContext: true });
    const mismatch = await templateMismatches(result.claims.map(c => ({ id: c.id, role: c.role, items: c.items })));
    return {
      ...result,
      claims: result.claims.map(c => ({ ...c, templateMismatch: mismatch[c.id] ?? null })),
      total,
      page,
      pageSize,
      counts: Object.fromEntries(counts.map(c => [c.status, c._count])),
      guilds: ourGuilds(await getSettings()),
    };
  })
);

router.patch(
  '/claims/:id/items',
  route(async req => {
    await editClaimItems(actorOf(req), req.params.id, req.body?.edits);
    const claim = await prisma.claim.findUniqueOrThrow({ where: { id: req.params.id }, include: { member: { include: { tags: true } }, cutoff: true } });
    const result = await serializeClaims([claim], { withDeath: true, withContext: true });
    return { claim: result.claims[0], labels: result.labels };
  })
);

router.post('/claims/approve', route(async req => {
  const raw = req.body?.flatPrice;
  const flatPrice = raw === undefined || raw === null || raw === '' ? undefined : Number(raw);
  return { results: await approveClaims(actorOf(req), strArray(req.body?.ids, 'ids', 200), flatPrice) };
}));
router.post(
  '/claims/return',
  route(async req => ({ results: await returnClaimsToPending(actorOf(req), strArray(req.body?.ids, 'ids', 200), str(req.body?.reason, '退回原因', { max: 200 })) }))
);
router.post(
  '/claims/reject',
  route(async req => ({ results: await rejectClaims(actorOf(req), strArray(req.body?.ids, 'ids', 200), str(req.body?.reason, '驳回原因', { max: 300 }), { noResubmit: req.body?.noResubmit === true }) }))
);

/* ============================== Cut-off ============================== */

router.get('/cutoffs', route(req => listCutoffs(q(req.query.status))));
router.post(
  '/cutoffs',
  route(async req => {
    const cutoff = await createCutoff(actorOf(req), {
      name: q(req.body?.name),
      claimIds: Array.isArray(req.body?.claimIds) ? strArray(req.body.claimIds, 'claimIds', 500) : undefined,
    });
    return { id: cutoff.id };
  })
);
router.get('/cutoffs/:id', route(req => getCutoff(req.params.id)));
router.patch('/cutoffs/:id', route(async req => (await renameCutoff(actorOf(req), req.params.id, str(req.body?.name, '名字', { max: 60 })), { ok: true })));
router.post('/cutoffs/:id/take', route(async req => (await takeCutoff(actorOf(req), req.params.id), { ok: true })));
router.post('/cutoffs/:id/untake', route(async req => (await undoTake(actorOf(req), req.params.id, Boolean(req.member?.isAdmin)), { ok: true })));
router.post('/cutoffs/:id/cancel', route(async req => (await cancelCutoff(actorOf(req), req.params.id), { ok: true })));
router.post(
  '/cutoffs/:id/deliver',
  route(req => markDelivered(actorOf(req), req.params.id, str(req.body?.memberId, 'memberId'), req.body?.delivered !== false, Boolean(req.member?.isAdmin)))
);
router.get(
  '/cutoffs/:id/export',
  route(async (req, res) => {
    const cutoff = await getCutoff(req.params.id);
    const label = (id: string | null) => (id ? cutoff.labels[id] ?? id : '');
    if (req.query.type === 'recipients') {
      const rows = cutoff.recipients.flatMap(r => r.items.map(i => [r.lockerLabel, r.memberName, r.characters.join(' / '), label(i.itemId), i.itemId, i.quality, i.count, r.delivered ? '已发货' : '']));
      return sendCsv(res, `${cutoff.name}-recipients.csv`, ['箱子', '成员', '角色', '物品', '物品ID', '品质', '数量', '状态'], rows);
    }
    const rows = cutoff.pickList.map(p => [label(p.itemId), p.itemId, p.quality, p.slot, p.count, p.requestCount]);
    return sendCsv(res, `${cutoff.name}-picklist.csv`, ['物品', '物品ID', '品质', '部位', '数量', '申请数'], rows);
  })
);

/* ============================== 成员 / 箱子 / 标签 ============================== */

router.get(
  '/members',
  route(async req => {
    const search = q(req.query.q);
    const members = await prisma.member.findMany({
      where: search
        ? { OR: [{ displayName: { contains: search } }, { discordName: { contains: search } }, { kookName: { contains: search } }, { characters: { some: { name: { contains: search } } } }] }
        : {},
      include: { tags: true, characters: true },
      orderBy: { displayName: 'asc' },
      take: 1000,
    });
    const settings = await getSettings();
    // 角色在哪个自家公会：看公会名单（旧数据没记公会的 = 主公会）；名单里没有的角色不算
    const guilds = ourGuilds(settings);
    const roster = await prisma.guildRoster.findMany({
      where: { playerId: { in: members.flatMap(m => m.characters.map(c => c.id)) } },
      select: { playerId: true, guildId: true, inGuild: true },
    });
    const guildOf = new Map(roster.filter(r => r.inGuild).map(r => [r.playerId, r.guildId ?? guilds[0].id]));
    return {
      guilds,
      members: members.map(m => {
        const summary = memberSummary(m);
        const characters = summary.characters.map(c => ({ ...c, guildId: c.inGuild ? (guildOf.get(c.id) ?? null) : null }));
        const guildIds = [...new Set(characters.map(c => c.guildId).filter((id): id is string => Boolean(id)))];
        return { ...summary, characters, guildIds, lastLoginAt: m.lastLoginAt, createdAt: m.createdAt };
      }),
      // 绑定了 DC / KOOK 身份组的标签：由身份组自动同步，手动改会在下次同步时被覆盖
      tagRoleSync: Object.fromEntries(ROLE_TAGS.map(tag => [tag, tagRoleConfigured(settings, tag)])),
    };
  })
);

router.put('/members/:id/locker', route(async req => ({ lockerLabel: await setLocker(actorOf(req), req.params.id, q(req.body?.lockerLabel) ?? null) })));
router.get('/lockers', route(() => lockerOverview()));
router.put('/lockers/layout', route(async req => (await saveLockerLayout(actorOf(req), req.body?.layout), lockerOverview())));
router.post('/lockers/clear', route(async req => ({ ...(await clearLockerSet(actorOf(req), str(req.body?.set, '套名', { max: 30 }))), overview: await lockerOverview() })));
router.get('/lockers/next', route(async req => ({ lockerLabel: await suggestLocker(str(req.query.memberId, 'memberId', { max: 40 })) })));
router.post('/lockers/import', route(req => importLockers(actorOf(req), str(req.body?.text, '导入内容', { max: 200_000 }))));
router.put('/members/:id/tags/:tag', route(async req => (await setTag(actorOf(req), req.params.id, req.params.tag, true), { ok: true })));
router.delete('/members/:id/tags/:tag', route(async req => (await setTag(actorOf(req), req.params.id, req.params.tag, false), { ok: true })));
// 不在 Regear 分组里 → 只有管理员能用
router.put('/member-grants/:id', route(req => {
  const permission = req.body?.permission;
  if (permission !== 'regear' && permission !== 'attendance') throw badRequest('权限类型不对');
  return setPermissionGrant(actorOf(req), req.params.id, permission, Boolean(req.body?.on));
}));
router.post('/member-password/:id/reset', route(req => adminResetPassword(actorOf(req), req.params.id)));
router.delete('/characters/:id', route(async req => (await unbindCharacter(actorOf(req), '', req.params.id, true), { ok: true })));

/* ============================== 积分 ============================== */

async function ledgerFilters(query: Record<string, unknown>): Promise<LedgerFilters> {
  const range = parseRange(query);
  const direction = query.direction === 'in' || query.direction === 'out' ? query.direction : undefined;
  return { memberId: q(query.memberId), kind: q(query.kind), direction, from: range.from, to: range.to, q: q(query.q), guild: await guildMemberFilter(q(query.guild)) };
}

/** 余额表按公会筛：guildId，或 '-' = 不在任何自家公会 */
const balancesInGuild = async (guild: string | undefined) => (await balances()).filter(b => !guild || (guild === '-' ? b.guildIds.length === 0 : b.guildIds.includes(guild)));

router.get('/points', route(async () => ({ balances: await balances(), guilds: ourGuilds(await getSettings()) })));
router.get('/death-points', route(req => deathPointsDaily(parseRange(req.query as Record<string, unknown>))));
router.get(
  '/points-ledger',
  route(async req => {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 50, 1), 200);
    return ledger(await ledgerFilters(req.query as Record<string, unknown>), page, pageSize);
  })
);
router.get(
  '/points-ledger-export',
  route(async (req, res) => {
    const rows = await prisma.pointsLedger.findMany({ where: ledgerWhere(await ledgerFilters(req.query as Record<string, unknown>)), include: { member: true }, orderBy: { createdAt: 'desc' }, take: 50_000 });
    const actors = new Map((await prisma.member.findMany({ where: { id: { in: [...new Set(rows.map(r => r.createdBy).filter((id): id is string => Boolean(id)))] } } })).map(m => [m.id, m.displayName]));
    const kinds: Record<string, string> = { claim: '补装入账', manual: '手动调整', redeem: '兑现', reversal: '冲正', auction: '拍卖', loot: '查 loot 扣币', giveaway: '抽奖' };
    sendCsv(
      res,
      'points-ledger.csv',
      ['时间(UTC)', '成员', '类型', '变动', '说明', '操作人', '申请ID', '流水ID'],
      rows.map(r => [r.createdAt.toISOString().slice(0, 16).replace('T', ' '), r.member.displayName, kinds[r.kind] ?? r.kind, r.delta, r.note ?? '', r.createdBy ? actors.get(r.createdBy) ?? '' : '', r.claimId ?? '', r.id])
    );
  })
);
router.post('/points-ledger/:id/reverse', route(async req => ({ entry: await reverseEntry(actorOf(req), req.params.id, str(req.body?.note, '原因', { max: 200 })) })));
router.get('/points/:memberId', route(req => memberLedger(req.params.memberId)));
// 批量手动加减：同一个数量、同一个原因给多个人（成员 ID 或角色名）
router.post(
  '/points/batch-adjust',
  route(req =>
    batchAdjustPoints(actorOf(req), {
      memberIds: req.body?.memberIds === undefined ? undefined : strArray(req.body.memberIds, 'memberIds', 500),
      names: req.body?.names === undefined ? undefined : strArray(req.body.names, 'names', 500),
      delta: int(req.body?.delta, '数量', { min: -2_000_000_000, max: 2_000_000_000 }),
      note: str(req.body?.note, '原因', { max: 200 }),
    })
  )
);
// 兑现 / 手动加减：JSON 或 multipart（可选附一张截图 evidence 留档）
router.post(
  '/points/adjust',
  upload.single('evidence'),
  route(async req => {
    const kind = req.body?.kind === 'redeem' ? 'redeem' : 'manual';
    const input = {
      memberId: str(req.body?.memberId, 'memberId'),
      delta: int(req.body?.delta, '数量', { min: -2_000_000_000, max: 2_000_000_000 }),
      kind,
      note: str(req.body?.note, '原因', { max: 200 }),
    } as const;
    const saved = req.file ? await saveUpload(req.file, 'points') : null;
    try {
      return { entry: await adjustPoints(actorOf(req), { ...input, evidencePath: saved?.name ?? null }) };
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.get(
  '/points-export',
  route(async (req, res) => {
    const rows = (await balancesInGuild(q(req.query.guild))).map(b => [b.memberName, b.characters.join(' / '), b.lockerLabel ?? '', b.balance, b.totalCredited, b.totalManual, b.totalRedeemed, b.entries, b.lastAt ? b.lastAt.toISOString().slice(0, 16).replace('T', ' ') : '']);
    sendCsv(res, 'points.csv', ['成员', '角色', '箱子', '余额', '补装入账', '手动调整/冲正', '累计兑现', '流水条数', '最近变动(UTC)'], rows);
  })
);

/* ============================== 装备价格库 ============================== */

const priceOrNull = (value: unknown) => (value === null || value === undefined || value === '' ? null : int(value, '价格', { min: 1, max: 2_000_000_000 }));

router.get(
  '/prices',
  route(req => {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 40, 1), 200);
    return listPriceBases({ q: q(req.query.q), slot: q(req.query.slot), only: q(req.query.only) }, page, pageSize);
  })
);
router.get('/prices/:baseId', route(req => priceBaseDetail(req.params.baseId, Number(req.query.quality) || 1)));
// 改价 / 刷新行情之后，待审核 regear 申请和没发放的饭票都按新价格重估
async function repriceOpen(actor: ReturnType<typeof actorOf>, bases: Set<string>) {
  const [claims, meals] = [await repriceOpenClaims(actor, bases), await repriceOpenMealTickets(actor, bases)];
  return { repriced: claims.changed, mealRepriced: meals.changed };
}
// 改价 / 刷新行情之后，待审核申请里用到这件装备的自动按新价格重估（返回 repriced = 改了几条）
router.put(
  '/prices/item',
  route(async req => {
    const itemId = str(req.body?.itemId, 'itemId', { max: 120 });
    await setItemPrice(actorOf(req), itemId, priceOrNull(req.body?.unitPrice));
    return { ok: true, ...(await repriceOpen(actorOf(req), new Set([baseOf(itemId)]))) };
  })
);
router.put(
  '/prices/group',
  route(async req => {
    const baseId = str(req.body?.baseId, 'baseId', { max: 120 });
    await setGroupPrice(actorOf(req), baseId, int(req.body?.level, '等效阶', { min: 1, max: 20 }), priceOrNull(req.body?.unitPrice));
    return { ok: true, ...(await repriceOpen(actorOf(req), new Set([baseId]))) };
  })
);
router.post(
  '/prices/grouped',
  route(async req => {
    const baseIds = strArray(req.body?.baseIds, 'baseIds', 2000);
    const result = await setGrouped(actorOf(req), baseIds, req.body?.enabled === true);
    return { ...result, ...(await repriceOpen(actorOf(req), new Set(baseIds))) };
  })
);
router.post(
  '/prices/:baseId/refresh',
  route(async req => {
    const result = await refreshBase(req.params.baseId);
    await audit(actorOf(req), 'price.refresh', req.params.baseId);
    return { ...result, ...(await repriceOpen(actorOf(req), new Set([req.params.baseId]))) };
  })
);
// 审核页「按最新价格重估」：全部待审核申请（全量刷新行情之后用）
router.post('/claims-reprice', route(req => repriceOpenClaims(actorOf(req))));
router.post(
  '/prices-refresh-all',
  route(async req => {
    await audit(actorOf(req), 'job.run', 'prices');
    return runJobNow('prices');
  })
);

/* ============================== 补装规则 ============================== */

router.get(
  '/regear-rules',
  route(async () => {
    const settings = await getSettings();
    const ruleSets = await getRuleSets();
    // 单件例外只存了去掉阶的 ID，显示名按 T8 那件查
    const labels = await itemLabels(ruleSets.flatMap(set => set.items.map(rule => `T8_${rule.item}`)));
    return { ruleSets, roles: settings.roles, labels };
  })
);
router.put(
  '/regear-rules/:key',
  route(async req => {
    const next = await updateRuleSet(actorOf(req), req.params.key, req.body ?? {});
    // 待审核的申请也按新规则重新降级（快照是提交时存的，不然改规则对它们没效果）
    const fresh = (await getRuleSets()).find(set => set.key === next.key) ?? next;
    const reapplied = await reapplyRulesToOpenClaims(actorOf(req), fresh);
    return { ...next, reapplied };
  })
);
// 预留：以后有新标签（如 9.3）时新增 / 删除一套规则
router.post('/regear-rules', route(req => createRuleSet(actorOf(req), req.body ?? {})));
router.delete(
  '/regear-rules/:key',
  route(async req => {
    await deleteRuleSet(actorOf(req), req.params.key);
    return { ok: true };
  })
);

/* ============================== 设置 ============================== */

router.get(
  '/settings',
  route(async () => {
    const jobs = await jobStatus();
    return { settings: await getSettings(), slotOptions: SLOT_OPTIONS, jobs };
  })
);
router.put(
  '/settings',
  route(async req => {
    const settings = await updateSettings(req.body ?? {}, actorOf(req).id);
    await audit(actorOf(req), 'settings.update', Object.keys(req.body ?? {}).join(', ') || null, req.body ?? {});
    return { settings };
  })
);
router.post(
  '/jobs/:name/run',
  route(async req => {
    const result = await runJobNow(req.params.name);
    if (result === undefined) throw notFound('没有这个任务');
    await audit(actorOf(req), 'job.run', req.params.name);
    return { result };
  })
);

/* ============================== 战斗 / 出勤 / 分数 ============================== */

router.get('/attendance/player/:playerId', route(req => playerScoreBreakdown(req.params.playerId, parseRange(req.query as Record<string, unknown>))));
router.get('/attendance/matrix', route(req => attendanceMatrix(parseRange(req.query as Record<string, unknown>))));
/** 资源申报奖励（8.4 / 金风）：资源表 → 审核 */
router.get('/resource-reviews', route(req => listResourceReviews(req.query.status)));
router.post('/resource-reviews/approve', route(req => approveResourceReviews(actorOf(req), req.body?.items)));
router.post('/resource-reviews/reject', route(req => rejectResourceReviews(actorOf(req), strArray(req.body?.codes, 'codes', 300), req.body?.reason)));
router.put('/resource-reviews/rule', route(req => updateRewardRule(actorOf(req), req.body)));
router.post('/resource-reviews/:code/reopen', route(req => reopenResourceReview(actorOf(req), req.params.code)));

/** 出勤分数页：手动加分（可以一次给多人加，负数 = 扣分） */
router.post(
  '/attendance/manual-scores',
  route(req =>
    addManualScores(actorOf(req), {
      playerIds: req.body?.playerIds === undefined ? undefined : strArray(req.body.playerIds, 'playerIds', 500),
      names: req.body?.names === undefined ? undefined : strArray(req.body.names, 'names', 500),
      score: req.body?.score,
      note: req.body?.note,
      time: req.body?.time,
    })
  )
);
router.get(
  '/attendance/export',
  route(async (req, res) => {
    const matrix = await attendanceMatrix(parseRange(req.query as Record<string, unknown>));
    const header = ['角色', '成员', '出勤', '出勤率%', '申请分数', ...matrix.sessions.map(s => `${s.name}`)];
    const rows = matrix.rows.map(r => [r.name, r.member?.name ?? '', r.count, r.rate, r.score, ...matrix.sessions.map(s => (r.attended.includes(s.id) ? '✓' : ''))]);
    sendCsv(res, 'attendance.csv', header, rows);
  })
);
/* ============================== 出勤申请（批准） ============================== */

function attendanceClaimFilters(query: Record<string, unknown>) {
  const range = parseRange(query);
  return { status: q(query.status) ?? 'pending', from: range.from, to: range.to, kind: q(query.kind), q: q(query.q), captain: q(query.captain), character: q(query.character) };
}

router.get(
  '/attendance-claims',
  route(req => {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 30, 1), 200);
    return listAttendanceClaims(attendanceClaimFilters(req.query as Record<string, unknown>), page, pageSize);
  })
);
/* ---------- 组队出勤（球 / 风）审批 ---------- */
router.get(
  '/attendance-groups',
  route(req => {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 20, 1), 100);
    const status = ['open', 'pending', 'approved', 'rejected', 'all'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
    return adminGroups(status, page, pageSize);
  })
);
router.patch('/attendance-groups/:id', route(async req => (await updateGroupCount(actorOf(req), req.params.id, req.body?.count), { ok: true })));
router.post(
  '/attendance-groups/:id/approve',
  route(async req => approveAttendanceGroup(actorOf(req), req.params.id, req.body?.excludeEntryIds ? strArray(req.body.excludeEntryIds, 'excludeEntryIds', 200) : []))
);
router.post('/attendance-groups/:id/reject', route(async req => (await rejectAttendanceGroup(actorOf(req), req.params.id, str(req.body?.reason, '驳回原因', { max: 300 })), { ok: true })));
router.post('/attendance-groups/:id/reopen', route(async req => (await reopenAttendanceGroup(actorOf(req), req.params.id), { ok: true })));

router.post('/attendance-claims/approve', route(async req => approveAttendanceClaims(actorOf(req), strArray(req.body?.ids, 'ids', 500), q(req.body?.kind))));
router.post(
  '/attendance-claims/reject',
  route(async req => rejectAttendanceClaims(actorOf(req), strArray(req.body?.ids, 'ids', 500), str(req.body?.reason, '驳回原因', { max: 300 })))
);
/* ============================== 进出公会记录 ============================== */

router.get(
  '/guild-events',
  route(req => {
    const query = req.query as Record<string, unknown>;
    return listGuildEvents(
      { guilds: (q(query.guilds) ?? '').split(',').filter(Boolean), kind: q(query.kind), q: q(query.q), ...parseRange(query) },
      Math.max(Number(query.page) || 1, 1),
      Math.min(Math.max(Number(query.pageSize) || 50, 1), 200)
    );
  })
);

/* ============================== 饭票申请 ============================== */

router.get(
  '/meal-tickets',
  route(req =>
    listMealTickets(
      { status: q(req.query.status), q: q(req.query.q), guild: q(req.query.guild), mine: req.query.mine === '1' },
      Math.max(Number(req.query.page) || 1, 1),
      Math.min(Math.max(Number(req.query.pageSize) || 24, 1), 200),
      req.member!.id
    )
  )
);
// 「允许成员把饭票指定给我」：只有大管理（能审批饭票的）才有这个开关
router.get('/meal-tickets/assignable', route(async req => (requireAdmin(req.member), mealAssignableOf(req.member!.id))));
router.put('/meal-tickets/assignable', route(async req => (requireAdmin(req.member), setMealAssignable(actorOf(req), req.body?.on === true))));
// 批准 / 驳回 / 改数量：只有大管理；发放：Regear / 饭票打包权限（meal-deliver）
router.post(
  '/meal-tickets/:id/approve',
  route(async req => (requireAdmin(req.member), { ticket: await approveMealTicket(actorOf(req), req.params.id, { counts: req.body?.counts, note: req.body?.note, deliverAmount: req.body?.deliverAmount }) }))
);
router.post(
  '/meal-tickets/:id/counts',
  route(async req => (requireAdmin(req.member), { ticket: await editMealTicketCounts(actorOf(req), req.params.id, req.body?.counts) }))
);
router.post(
  '/meal-tickets/:id/reject',
  route(async req => (requireAdmin(req.member), await rejectMealTicket(actorOf(req), req.params.id, str(req.body?.reason, '驳回原因', { max: 300 })), { ok: true }))
);
router.get('/meal-tickets-pending', route(() => mealSummary('pending')));
router.get('/meal-stats', route(req => mealStats(parseRange(req.query as Record<string, unknown>))));
// 饭票支出（按天 / 按公会）：只有管理员
router.get('/meal-spend', route(req => mealSpend(parseRange(req.query as Record<string, unknown>))));

// 饭票菜单：只有管理员
router.get('/meal-menu', route(() => getMealMenu({ admin: true })));
router.post('/meal-menu', route(req => addMealMenuItems(actorOf(req), { itemIds: req.body?.itemIds, group: req.body?.group })));
router.put('/meal-menu/mode', route(async req => (await setMealMenuOnly(actorOf(req), req.body?.only !== false), { ok: true })));
router.put('/meal-menu/order', route(async req => (await reorderMealMenu(actorOf(req), strArray(req.body?.ids, 'ids', 500)), { ok: true })));
router.put('/meal-menu/:id/paused', route(async req => (await setMealMenuPaused(actorOf(req), req.params.id, req.body?.paused === true), { ok: true })));
router.post('/meal-menu/remove', route(req => removeMealMenuItems(actorOf(req), strArray(req.body?.ids, 'ids', 500))));
router.patch(
  '/meal-menu/:id',
  route(async req => {
    const actor = actorOf(req);
    const result = await updateMealMenuItem(actor, req.params.id, { group: req.body?.group, stock: req.body?.stock, maxPerRequest: req.body?.maxPerRequest, price: req.body?.price, name: req.body?.name });
    // 菜单改价：没发放的饭票跟着按新价重估
    const mealRepriced = result.priceChanged ? (await repriceOpenMealTickets(actor, new Set([baseOf(result.itemId)]))).changed : 0;
    return { ok: true, mealRepriced };
  })
);
// 自定义物品（multipart：name / group / price / stock + 图片 image，图片可以不传）
router.post(
  '/meal-menu/custom',
  upload.single('image'),
  route(async req => {
    const saved = req.file ? await saveUpload(req.file, MEAL_MENU_UPLOAD_DIR) : null;
    try {
      return await addCustomMealItem(actorOf(req), { name: req.body?.name, group: req.body?.group, price: req.body?.price, stock: req.body?.stock, imagePath: saved?.name ?? null });
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.post(
  '/meal-menu/:id/image',
  upload.single('image'),
  route(async req => {
    const saved = await saveUpload(req.file, MEAL_MENU_UPLOAD_DIR);
    try {
      await setCustomMealItemImage(actorOf(req), req.params.id, saved.name);
      return { ok: true };
    } catch (error) {
      await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);

// 待发放：Regear officer、饭票打包、饭票分发、管理员都能进（路径权限见 auth/session.ts）
/* ---------- 饭票现场兑换（Regear / 管理员） ---------- */
router.get('/meal-onsite', route(() => recentOnSiteExchanges()));
router.get('/meal-onsite/members', route(req => onSiteMemberSearch(q(req.query.q) ?? '')));
router.post('/meal-onsite', route(req => createOnSiteExchange(actorOf(req), { memberId: req.body?.memberId, items: req.body?.items, amount: req.body?.amount, note: req.body?.note })));
router.post('/meal-onsite/:id/void', route(async req => (await voidOnSiteExchange(actorOf(req), req.params.id), { ok: true })));

router.get('/meal-deliver', route(() => mealDeliverBoard()));
router.get('/meal-deliver/summary', route(() => mealSummary('approved')));
router.get('/meal-deliver/recent', route(() => mealRecentDeliveries()));
router.post(
  '/meal-deliver/given',
  route(async req => {
    requireDeliver(req.member);
    // given = 实发数量（必填：不能让漏传变成「一件没发」）
    if (req.body?.given === undefined || req.body.given === '') throw badRequest('请填写实发数量');
    const given = int(req.body.given, '数量', { min: 0, max: 9999 });
    await setMealItemGiven(actorOf(req), str(req.body?.ticketId, 'ticketId'), int(req.body?.index, 'index', { min: 0, max: 100 }), given);
    return { ok: true };
  })
);
router.post('/meal-deliver/deliver', route(async req => (requireDeliver(req.member), deliverMeal(actorOf(req), str(req.body?.memberId, 'memberId'), req.body?.ticketIds, req.body?.amount))));
// 未领取退回：已发放的饭票退钱、改成「已退回」
router.post('/meal-tickets/:id/return', route(async req => (requireDeliver(req.member), returnMealTicket(actorOf(req), req.params.id))));
router.post('/meal-deliver/undeliver', route(async req => (requireDeliver(req.member), await undeliverMeal(actorOf(req), str(req.body?.ticketId, 'ticketId'), { canVoidOnSite: Boolean(req.member?.isAdmin || req.member?.canRegear) }), { ok: true })));
router.post(
  '/meal-deliver/skip',
  route(async req => (requireDeliver(req.member), await skipMealRecipient(actorOf(req), str(req.body?.memberId, 'memberId'), req.body?.ticketIds, str(req.body?.reason, '原因', { max: 300 })), { ok: true }))
);

/* ============================== 需求反馈 ============================== */

router.get(
  '/feedback',
  route(req =>
    listFeedback(
      { status: q(req.query.status), categoryId: q(req.query.categoryId), q: q(req.query.q) },
      Math.max(Number(req.query.page) || 1, 1),
      Math.min(Math.max(Number(req.query.pageSize) || 30, 1), 200)
    )
  )
);
router.patch('/feedback/:id', route(async req => (await updateFeedback(actorOf(req), req.params.id, { status: req.body?.status, reply: req.body?.reply }), { ok: true })));
router.get('/feedback-categories', route(() => adminFeedbackCategories()));
router.post('/feedback-categories', route(req => createFeedbackCategory(actorOf(req), req.body ?? {})));
router.put('/feedback-categories/order', route(async req => (await reorderFeedbackCategories(actorOf(req), strArray(req.body?.ids, 'ids', 100)), { ok: true })));
router.patch('/feedback-categories/:id', route(async req => (await updateFeedbackCategory(actorOf(req), req.params.id, req.body ?? {}), { ok: true })));
router.delete('/feedback-categories/:id', route(async req => (await deleteFeedbackCategory(actorOf(req), req.params.id), { ok: true })));

router.post('/attendance-claims/:id/reopen', route(async req => (await reopenAttendanceClaim(actorOf(req), req.params.id), { ok: true })));
router.patch(
  '/attendance-claims/:id',
  route(async req => {
    await updateAttendanceClaim(actorOf(req), req.params.id, {
      kind: req.body?.kind === undefined ? undefined : str(req.body.kind, '类型', { max: 20 }),
      role: req.body?.role === undefined ? undefined : str(req.body.role, '位置', { max: 20 }),
      count: req.body?.count,
    });
    return { ok: true };
  })
);
router.get('/attendance-claims-by-kind', route(async req => ({ kinds: await approvedByKind(parseRange(req.query as Record<string, unknown>)) })));
router.get(
  '/attendance-claims-export',
  route(async (req, res) => {
    const claims = await prisma.attendanceClaim.findMany({
      where: attendanceClaimWhere(attendanceClaimFilters(req.query as Record<string, unknown>)),
      include: { member: true },
      orderBy: { eventTime: 'asc' },
      take: 20_000,
    });
    const status: Record<string, string> = { pending: '待批准', approved: '已批准', rejected: '已驳回' };
    sendCsv(
      res,
      'attendance-claims.csv',
      ['时间(UTC)', '角色', '成员', '类型', '数量', '位置', '倍率', '队长', '分数', '状态', '审核人', '备注', '驳回原因'],
      claims.map(c => [
        c.eventTime.toISOString().slice(0, 16).replace('T', ' '),
        c.characterName,
        c.member?.displayName ?? '',
        c.kind,
        c.count,
        c.role ?? '',
        c.multiplier,
        c.captainName ?? '',
        c.score,
        status[c.status] ?? c.status,
        c.reviewedBy ?? '',
        c.note ?? '',
        c.rejectReason ?? '',
      ])
    );
  })
);

/* ============================== 成员统计 ============================== */

router.get('/stats/overview', route(req => overview(parseRange(req.query as Record<string, unknown>))));
router.get(
  '/stats/members',
  route(req =>
    memberTable(parseRange(req.query as Record<string, unknown>), {
      scope: (['current', 'history', 'all'].includes(String(req.query.scope)) ? req.query.scope : 'current') as 'current' | 'history' | 'all',
      weapon: q(req.query.weapon),
    })
  )
);
router.get('/stats/members/:playerId', route(req => memberDetail(req.params.playerId, parseRange(req.query as Record<string, unknown>))));
// 手动标「在会」：官方接口迟迟没更新公会时用（解锁补装 / 出勤申请）。Regear 和出勤统计都能标（见 session.ts PATH_OVERRIDES）
router.post(
  '/characters/:id/manual-guild',
  route(req => setManualGuild(actorOf(req), req.params.id, req.body?.guildId ? str(req.body.guildId, 'guildId', { max: 64 }) : null))
);
router.get(
  '/stats/export',
  route(async (req, res) => {
    const table = await memberTable(parseRange(req.query as Record<string, unknown>), { scope: 'all' });
    sendCsv(
      res,
      'members.csv',
      ['角色', '成员', '在会', '常用武器', '击杀', '死亡', 'K/D', 'Fame', '参战', '出勤', '出勤率%', '出勤分', '补装次数', '已发BA币'],
      table.rows.map(r => [r.name, r.member?.name ?? '', r.inGuild ? '是' : '否', r.weaponName ?? '', r.kills, r.deaths, r.kd, r.fame, r.battles, r.attended, r.attendanceRate, r.score, r.regears, r.points])
    );
  })
);

/* ============================== 配装模板 ============================== */

router.post('/builds', route(async req => ({ build: await saveBuild(actorOf(req), null, req.body ?? {}) })));
router.put('/builds/:id', route(async req => ({ build: await saveBuild(actorOf(req), req.params.id, req.body ?? {}) })));
router.delete('/builds/:id', route(async req => (await deleteBuild(actorOf(req), req.params.id), { ok: true })));

/* ============================== 虹吸 ============================== */

router.post('/siphon/import', route(req => importSiphon(actorOf(req), str(req.body?.text, '日志内容', { max: 5_000_000 }))));
router.post('/siphon/adjust', route(async req => ({ entry: await adjustSiphon(actorOf(req), { player: req.body?.player, amount: req.body?.amount, note: req.body?.note }) })));
router.delete('/siphon/adjust/:id', route(async req => (await deleteSiphonAdjust(actorOf(req), req.params.id), { ok: true })));
router.get('/siphon', route(req => siphonSummary(parseRange(req.query as Record<string, unknown>))));
router.get('/siphon/player/:name', route(async req => ({ entries: await siphonPlayer(req.params.name, parseRange(req.query as Record<string, unknown>)) })));
router.get(
  '/siphon/export',
  route(async (req, res) => {
    const summary = await siphonSummary(parseRange(req.query as Record<string, unknown>));
    sendCsv(res, 'siphon.csv', ['玩家', '存入', '取出', '手动调整', '净值', '记录数'], summary.rows.map(r => [r.player, r.deposit, r.withdrawal, r.adjust, r.net, r.count]));
  })
);

/* ============================== 审计 ============================== */

function auditFilters(query: Record<string, unknown>) {
  const day = (v: unknown, plus = 0) => {
    const s = q(v);
    if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
    return new Date(Date.parse(`${s}T00:00:00Z`) + plus * 86_400_000);
  };
  return { action: q(query.action), actorId: q(query.actorId), q: q(query.q), from: day(query.from), to: day(query.to, 1) };
}

router.get(
  '/audit',
  route(async req => {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 50, 1), 200);
    return listAuditLogs(auditFilters(req.query as Record<string, unknown>), page, pageSize);
  })
);
router.get(
  '/audit-export',
  route(async (req, res) => {
    const { logs } = await listAuditLogs(auditFilters(req.query as Record<string, unknown>), 1, 10_000);
    const kinds: Record<string, string> = { member: '成员 {0}', claim: '{0} 的补装申请', cutoff: 'Cut-off {0}', meal: '{0} 的饭票', mealpack: '饭票打包单 {0}', attendanceClaim: '{0} 的出勤申请', session: '场次 {0}', character: '角色 {0}' };
    sendCsv(res, 'audit.csv', ['时间 (UTC)', '操作人', '操作人 ID', '动作', '对象', '对象 ID', '详情'], logs.map(l => [
      l.createdAt.toISOString().replace('T', ' ').slice(0, 19), l.actorName ?? '', l.actorId ?? '', l.action, l.targetRef ? kinds[l.targetRef.kind].replace('{0}', l.targetRef.name) : '', l.target ?? '', l.detail == null ? '' : JSON.stringify(l.detail),
    ]));
  })
);

/** 审核卡片上的物品（给 Cut-off 预览「将打包哪些申请」用） */
router.get(
  '/cutoff-ready',
  route(async () => {
    const claims = await prisma.claim.findMany({
      where: { status: 'approved', mode: 'items', cutoffId: null },
      include: { member: MEMBER_WITH_CHARACTERS },
      orderBy: { reviewedAt: 'asc' },
    });
    return {
      claims: claims.map(c => ({
        id: c.id,
        memberId: c.memberId,
        memberName: gameName(c.member),
        lockerLabel: c.member.lockerLabel,
        characterName: c.characterName,
        role: c.role,
        items: parseItems(c.itemsJson).filter(i => !i.excluded).length,
        value: c.approvedValue,
        reviewedAt: c.reviewedAt,
      })),
    };
  })
);

/* ============================== 机器人：状态 / 频道 ============================== */

router.get(
  '/bot/status',
  route(async () => {
    const settings = await getSettings();
    return {
      enabled: config.botEnabled,
      discord: { ...botStatus.discord, tokenConfigured: Boolean(config.discord.botToken), guildId: settings.discord.guildId },
      kook: { ...botStatus.kook, tokenConfigured: Boolean(config.kook.botToken), guildId: settings.kook.guildId },
    };
  })
);

// 频道列表（下拉选单用），缓存 60 秒。CTA 发卡片也要用（出勤统计权限能进），所以单独拿出来
let channelCache: { at: number; value: unknown } | null = null;
async function botChannels(refresh: boolean) {
  if (channelCache && Date.now() - channelCache.at < 60_000 && !refresh) return channelCache.value;
  const settings = await getSettings();
  const load = async <T>(guildId: string, fn: (id: string) => Promise<T[]>, label: string) => {
    if (!guildId) return { channels: [] as T[], error: `「服务器与身份组」里还没填 ${label} 服务器 ID` };
    try {
      return { channels: await fn(guildId), error: null };
    } catch (error) {
      return { channels: [] as T[], error: (error as Error).message };
    }
  };
  const [discord, kook] = await Promise.all([load(settings.discord.guildId, discordChannels, 'Discord'), load(settings.kook.guildId, kookChannels, 'KOOK')]);
  const value = { discord, kook };
  if (!discord.error && !kook.error) channelCache = { at: Date.now(), value };
  return value;
}
router.get('/bot/channels', route(req => botChannels(req.query.refresh === '1')));

/* ============================== 抽奖 ============================== */

router.get('/polls/last-channels', route(() => lastPollChannels()));
router.post('/polls', route(req => createPoll(actorOf(req), req.body ?? {})));
router.post('/polls/:id/close', route(async req => (await closePoll(actorOf(req), req.params.id), { ok: true })));
router.delete('/polls/:id', route(async req => (await deletePoll(actorOf(req), req.params.id), { ok: true })));
router.get('/giveaways', route(async req => ({ giveaways: await listGiveaways(q(req.query.status)) })));
router.get('/giveaways-last-channels', route(() => lastGiveawayChannels()));
router.post('/giveaways', route(async req => createGiveaway(actorOf(req), req.body ?? {})));
router.get('/giveaways/:id/entries', route(async req => ({ entries: await giveawayEntries(req.params.id) })));
router.post('/giveaways/:id/draw', route(async req => ({ winners: await drawGiveaway(req.params.id, actorOf(req)) })));
router.post('/giveaways/:id/reroll', route(async req => ({ winners: await rerollGiveaway(actorOf(req), req.params.id, int(req.body?.count ?? 1, '人数', { min: 1, max: 50 })) })));
router.post('/giveaways/:id/winners/:winnerId/revoke', route(async req => revokeGiveawayWinner(actorOf(req), req.params.id, req.params.winnerId, req.body ?? {})));
router.post('/giveaways/:id/credit-missing', route(async req => creditMissingWinners(actorOf(req), req.params.id)));
router.post('/giveaways/:id/reannounce', route(async req => reannounceGiveaway(actorOf(req), req.params.id)));
router.post('/giveaways/:id/cancel', route(async req => (await cancelGiveaway(actorOf(req), req.params.id), { ok: true })));

/* ============================== Ticket ============================== */

router.get('/tickets', route(async req => ({ tickets: await listTickets(q(req.query.status)) })));
/* DC 身份组同步（只有管理员）：待确认列表、立即扫描、确认执行、忽略 */
router.get('/discord-roles', route(req => listRoleChanges(q(req.query.status) ?? 'pending')));
router.post('/discord-roles/scan', route(() => scanRoleChanges()));
router.post('/discord-roles/apply', route(req => applyRoleChanges(actorOf(req), req.body?.ids)));
router.post('/discord-roles/dismiss', route(req => dismissRoleChanges(actorOf(req), req.body?.ids)));
/* 拍卖展示卡片发到 DC（只有管理员，成员不能发） */
router.post('/auctions/:id/discord', route(req => postAuctionCard(actorOf(req), req.params.id, str(req.body?.channelId, '频道', { max: 25 }))));
/* 查 loot 上传面板发到 DC */
router.post('/loot/discord-panel', route(req => postLootUploadPanel(actorOf(req), str(req.body?.channelId, '频道', { max: 25 }))));
router.post('/tickets/panel', route(async req => publishPanel(actorOf(req), str(req.body?.channelId, '频道', { max: 25 }))));
router.post(
  '/tickets/:id/archive',
  route(async req => {
    const actor = actorOf(req);
    await archiveTicket(req.params.id, { name: actor.name, actorId: actor.id });
    return { ok: true };
  })
);
router.get(
  '/tickets/:id/transcript',
  route(async (req, res) => {
    const file = await ticketTranscriptFile(req.params.id);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // 记录里是成员发的内容：不让它跑脚本
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src * data:");
    res.send(await fs.promises.readFile(file, 'utf8'));
  })
);

/* ============================== CTA 报名（出勤统计权限） ============================== */

router.get('/cta/channels', route(async req => ({ ...((await botChannels(req.query.refresh === '1')) as object), last: await lastCtaChannels() })));
router.get('/cta/templates', route(async () => ({ templates: await listTemplates() })));
router.get('/cta/templates/:id', route(req => getTemplate(req.params.id)));
router.post('/cta/templates', route(req => saveTemplate(actorOf(req), null, req.body ?? {})));
router.put('/cta/templates/:id', route(req => saveTemplate(actorOf(req), req.params.id, req.body ?? {})));
router.delete('/cta/templates/:id', route(async req => (await archiveTemplate(actorOf(req), req.params.id), { ok: true })));
router.post('/cta/import', route(req => parseImport(str(req.body?.text, '表格内容', { max: 200_000 }))));
router.post('/cta/aliases', route(req => rememberAliases(actorOf(req), req.body?.pairs)));
router.get(
  '/cta/members',
  route(async req => {
    const search = q(req.query.q);
    if (!search) return { members: [] };
    const members = await prisma.member.findMany({
      where: { isMember: true, OR: [{ displayName: { contains: search } }, { characters: { some: { name: { contains: search }, inGuild: true } } }] },
      include: { characters: { where: { inGuild: true }, select: { id: true, name: true } } },
      take: 20,
    });
    return { members: members.filter(m => m.characters.length).map(m => ({ id: m.id, displayName: m.displayName, characters: m.characters })) };
  })
);
router.get('/cta/pins', route(req => listPins(req.member!.id)));
router.post('/cta/pins', route(req => addPin(req.member!.id, req.body?.characterId)));
router.delete('/cta/pins/:characterId', route(req => removePin(req.member!.id, req.params.characterId)));

router.get('/cta/bs-group-links', route(async () => ({ links: await bsGroupLinks() })));
router.post('/cta/bs-group-links/regenerate', route(req => regenerateBsGroupLink(actorOf(req), str(req.body?.group, 'BS 分组', { max: 40 }))));
router.get('/cta/events', route(async req => ({ events: await listEvents(q(req.query.status), parseRange(req.query as Record<string, unknown>)) })));
router.post('/cta/events', route(req => createEvent(actorOf(req), req.body ?? {})));
router.get('/cta/events/:id', route(req => adminEvent(req.params.id, req.member!.id)));
router.put('/cta/events/:id', route(req => updateEvent(actorOf(req), req.params.id, req.body ?? {})));
router.post('/cta/events/:id/save-template', route(req => saveEventAsTemplate(actorOf(req), req.params.id, req.body ?? {})));
router.put('/cta/events/:id/slots/:slotId', route(req => updateSlot(actorOf(req), req.params.id, req.params.slotId, req.body ?? {})));
router.put('/cta/events/:id/slots', route(req => updateEventSlots(actorOf(req), req.params.id, req.body?.teams)));
router.post('/cta/events/:id/publish', route(req => publishEvent(actorOf(req), req.params.id, req.body ?? {})));
router.post('/cta/events/:id/repost', route(req => repost(actorOf(req), req.params.id, req.body ?? {})));
for (const transition of ['lock', 'unlock', 'end', 'cancel'] as const) {
  router.post(`/cta/events/:id/${transition}`, route(async req => (await setEventStatus(actorOf(req), req.params.id, transition), { ok: true })));
}
router.post('/cta/events/:id/regenerate-code', route(req => regenerateCode(actorOf(req), req.params.id)));
router.post('/cta/events/:id/bs-links/regenerate', route(req => regenerateBsLink(actorOf(req), req.params.id, str(req.body?.group, 'BS 分组', { max: 40 }))));
router.post('/cta/events/:id/assign', route(req => adminAssign(actorOf(req), req.params.id, req.body ?? {})));
router.post('/cta/events/:id/mark', route(req => markSignup(actorOf(req), req.params.id, req.body ?? {})));
router.post('/cta/events/:id/award', route(req => awardAttendance(actorOf(req), req.params.id, req.body ?? {})));
router.delete('/cta/events/:id/award', route(req => undoAward(actorOf(req), req.params.id)));
router.get('/cta/events/:id/award/claims', route(req => awardClaims(req.params.id)));
router.put('/cta/events/:id/award/claims/:claimId', route(req => adjustAwardClaim(actorOf(req), req.params.id, req.params.claimId, req.body ?? {})));
router.put('/cta/events/:id/award/people/:memberId', route(req => setAwardPerson(actorOf(req), req.params.id, req.params.memberId, req.body ?? {})));
// 战报核对：绑定战斗 → 对比报名和参战名单（只是发分参考）
router.get(
  '/cta/events/:id/battles/candidates',
  route(req => battleCandidates(req.params.id, { before: req.query.before ? Number(req.query.before) || 0 : undefined, after: req.query.after ? Number(req.query.after) || 0 : undefined }))
);
router.post('/cta/events/:id/battles', route(req => bindBattle(actorOf(req), req.params.id, req.body?.battleId)));
router.delete('/cta/events/:id/battles/:battleId', route(req => unbindBattle(actorOf(req), req.params.id, int(req.params.battleId, '战斗 ID', { min: 1 }))));
router.get('/cta/events/:id/check', route(req => eventCheck(req.params.id)));
router.get('/cta/events/:id/voice', route(req => ctaVoiceReport(req.params.id)));

/** 网站上的集结页（只给指挥 / 管理）：报名表 × DC + KOOK 全服语音频道里的人 */
const musterCode = (value: unknown) => (typeof value === 'string' && /^[A-Za-z0-9]{1,12}$/.test(value) ? value : undefined);
router.get('/cta/muster', route(req => musterRoom(req.member!, { code: musterCode(req.query.code) })));
/** 选监测频道：两个主服务器的语音频道（带现在人数）；保存到场次上 */
router.get('/cta/muster/channels', route(() => musterChannelOptions()));
router.put(
  '/cta/muster/channels',
  route(req => {
    const code = musterCode(req.body?.code);
    if (!code) throw badRequest('缺少场次');
    return setMusterChannels(req.member!, code, req.body?.channels);
  })
);
router.post(
  '/cta/muster/remind',
  route(req => {
    const code = musterCode(req.body?.code);
    if (!code) throw badRequest('缺少场次');
    return remindMissing(req.member!, code);
  })
);
router.get(
  '/cta/events/:id/report',
  route(req => ctaPostBattleReport(req.params.id, { minIp: req.query.minIp ? Number(req.query.minIp) : undefined }))
);
router.post('/cta/events/:id/report/publish', route(req => publishCtaReport(actorOf(req), req.params.id, req.body ?? {})));
router.post('/cta/events/:id/add-seen', route(req => addSeenToPending(actorOf(req), req.params.id, req.body ?? {})));
router.delete('/cta/events/:id/signups/:memberId', route(req => adminRemove(actorOf(req), req.params.id, req.params.memberId)));
router.get(
  '/cta/events/:id/export.xlsx',
  route(async (req, res) => {
    const { filename, buffer } = await exportWorkbook(req.params.id, langOf(req));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="cta.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  })
);

/* ------------------------------ 查 loot（Regear） ------------------------------ */

router.get('/loot/days', route(() => listLootDays()));
router.get('/loot/days/:date', route(req => lootDayView(req.params.date)));
router.get(
  '/loot/days/:date/export',
  route(async (req, res) => {
    const rows = await lootDayRows(req.params.date);
    sendCsv(res, `loot-${req.params.date}.csv`, ['角色', '成员', '状态', '物品ID', '物品', '应交', '已交', '未交', '单价', '未交估值', '豁免', '手动已交', '死亡掉落'], rows);
  })
);
router.get(
  '/loot/pickups/export',
  route(async (req, res) => {
    const { from, to, rows } = await lootPickupExportRows(req.query.from, req.query.to);
    sendCsv(res, from === to ? `lootlog-${from}.csv` : `lootlog-${from}_${to}.csv`, ['场次', '时间(UTC)', '拾取人', '拾取人公会', '拾取人联盟', '我们公会', '物品ID', '物品', '数量', '被舔的人', '被舔公会', '被舔联盟', '估值'], rows);
  })
);
router.get(
  '/loot/missing/export.xlsx',
  route(async (req, res) => {
    const { filename, buffer } = await lootMissingWorkbook(req.query.dates, langOf(req));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="loot-missing.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(buffer);
  })
);
router.post('/loot/days/:date/chest', route(req => pasteChestLog(actorOf(req), req.params.date, req.body?.text)));
router.delete('/loot/pastes/:id', route(req => deleteChestPaste(actorOf(req), req.params.id)));
router.delete('/loot/uploads/:id', route(req => deleteLootUpload(req.member!, req.params.id)));
router.put('/loot/days/:date/rules', route(req => setLootDayRules(actorOf(req), req.params.date, req.body?.rules ?? null)));
router.post('/loot/days/:date/close', route(req => closeLootDay(actorOf(req), req.params.date, req.body?.close !== false)));
router.post('/loot/days/:date/waive', route(req => waiveLoot(actorOf(req), req.params.date, req.body ?? {})));
router.post('/loot/days/:date/done', route(req => markLootDoneByStaff(actorOf(req), req.params.date, req.body ?? {})));
router.post('/loot/days/:date/death-offset', route(req => setLootDeathOffset(actorOf(req), req.params.date, req.body ?? {})));
router.post('/loot/days/:date/notify', route(req => notifyLootDue(actorOf(req), req.params.date, req.body?.players)));
router.post('/loot/days/:date/deduct', route(req => deductLoot(actorOf(req), req.params.date, req.body?.entries)));
router.get('/loot/dues/:id/messages', route(req => staffLootThread(req.params.id)));
router.post(
  '/loot/dues/:id/messages',
  uploadMany.array('images', LOOT_MESSAGE_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      return await postStaffLootMessage(req.member!, req.params.id, req.body?.text, saved.map(s => s.name));
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);
/* 滞留在外的 loot */
router.get('/loot/stashes', route(req => listStashes({ status: req.query.status, memberId: req.query.memberId })));
router.get('/loot/stash-returns', route(() => stashReturnCheck()));
router.post(
  '/loot/stashes/:id/updates',
  uploadMany.array('images', LOOT_STASH_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      return await staffStashUpdate(actorOf(req), req.params.id, req.body ?? {}, saved.map(s => s.name));
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.put('/loot/alias', route(req => setLootAlias(actorOf(req), req.body?.name, req.body?.itemId)));
router.get('/loot/settings', route(() => lootSettingsView()));
router.put(
  '/loot/settings',
  route(async req => {
    await updateSettings({ loot: req.body ?? {} }, req.member!.id);
    await audit(actorOf(req), 'loot.settings', null, req.body);
    return lootSettingsView();
  })
);

export default router;
