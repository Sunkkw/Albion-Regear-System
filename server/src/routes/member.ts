import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import type { Member } from '@prisma/client';
import prisma from '../db';
import { config } from '../config';
import { badRequest, forbidden, int, parseRange, route, str } from '../http';
import { actorOf, refreshAccess, requireMember, SESSION_COOKIE } from '../auth/session';
import { parseCookies } from '../lib/oauth';
import { bindCharacter, memberSummary, unbindCharacter } from '../services/members';
import { listMemberDeaths, setArchived } from '../services/deaths';
import { createDeathClaim, createOcbClaim, estimateDeath, serializeClaims, withdrawClaim } from '../services/claims';
import { memberLedger } from '../services/points';
import { bsTag, getSettings, ourGuilds } from '../services/settings';
import { searchCatalog } from '../services/catalog';
import { listBuilds } from '../services/builds';
import { ctaAttendance, scoreRanking } from '../services/attendance';
import { memberDashboard } from '../services/dashboard';
import { chartUnit, memberCharts } from '../services/dashboardCharts';
import { attendanceCharacterIds, ATTENDANCE_ROWS_MAX, createAttendanceClaim, createAttendanceClaims, myAttendanceClaims, playerScoreBreakdown, withdrawAttendanceClaim } from '../services/attendanceClaims';
import { battleReport } from '../services/battleReport';
import { cancelAttendanceGroup, createAttendanceGroup, joinAttendanceGroup, leaveAttendanceGroup, memberGroup, memberGroups, setTeamEvidence, submitAttendanceGroup } from '../services/attendanceGroups';
import { ocbUpload, saveUpload, upload, uploadMany } from '../lib/uploads';
import { setResourceEvidence } from '../services/resourceRewards';
import { cancelResource, checkResourceReport, createResourceReport, leaveResource, listResources, openGroupFromResource, signupResource, zoneList } from '../services/resources';
import { OCB_VIDEO_MAX_BYTES, OCB_VIDEO_MAX_SECONDS } from '../lib/ocbClaim';
import { transcodeClip } from '../lib/videoTranscode';
import { platformConfigured } from '../auth/platforms';
import { finishLinkKook, setPassword, startLinkKook } from '../services/accounts';
import { LANGS } from '../lib/lang';
import { assignMealTicket, createMealTicket, estimateMealPrices, mealAssignees, myMealTickets, withdrawMealTicket } from '../services/mealTickets';
import { getMealMenu } from '../services/mealMenu';
import { AUCTION_IMAGES_MAX, cancelAuction, confirmDelivered, confirmSilver, createAuction, getAuction, listAuctions, placeBid, voidSale, withdrawBid } from '../services/auctions';
import { listPolls, vote } from '../services/polls';
import { createFeedback, FEEDBACK_IMAGES_MAX, feedbackCategories, myFeedback } from '../services/feedback';
import { addSelfSlot, bsEvents, bsGroupByCode, ctaBus, resolveCode, getBoard, joinSlot, weaponLibrary, joinTentative, leaveEvent, memberEvents, signupCharacters, type CtaChange } from '../services/cta';

import { getRuleSets } from '../services/regearRules';
import { ruleSetForTags } from '../lib/regearLevel';
import { canUploadLoot, deleteLootProof, deleteLootUpload, disputeLoot, LOOT_DISPUTE_IMAGES_MAX, LOOT_PROOF_IMAGES_MAX, saveLootProof, markLootDone, myLoot, myLootUploads, uploadLootLog } from '../services/loot';
import { createStash, deleteStash, LOOT_STASH_IMAGES_MAX, memberStashUpdate, myStashes, stashOptions } from '../services/lootStash';
import { LOOT_MEMBER_SHOWN, LOOT_MESSAGE_IMAGES_MAX, markMemberLootRead, memberUnreadCount, postMemberLootMessage } from '../services/lootMessages';
import { ceremony, ceremonyJoin, ceremonyList, musterRoom, remindMissing } from '../services/activity';
import { listNotifications, markAllNotificationsRead, markNotificationRead, unreadNotificationCount } from '../services/notify';

const router = Router();
router.use(requireMember);

/* ------------------------------ 我 ------------------------------ */

router.get(
  '/me',
  route(async req => {
    const member = await prisma.member.findUniqueOrThrow({ where: { id: req.member!.id }, include: { tags: true, characters: true } });
    const settings = await getSettings();
    return {
      member: memberSummary(member),
      // 出勤申请 / 出勤分数：只有在「统计出勤」的公会里有角色的人能用
      attendanceCharacterIds: await attendanceCharacterIds(member.id),
      /** 这个人按哪套补装规则（看标签） */
      regearRules: ruleSetForTags(await getRuleSets(), member.tags.map(t => t.tag)),
      providers: { discord: platformConfigured('discord'), kook: platformConfigured('kook'), kookBot: Boolean(config.kook.botToken) },
      settings: {
        roles: settings.roles,
        slots: settings.slots,
        itemsModeEnabled: settings.itemsModeEnabled,
        mealTicketsEnabled: settings.mealTicketsEnabled,
        auctionsEnabled: settings.auctionsEnabled,
        regearRate: settings.regearRate,
        pointsRate: settings.pointsRate,
        claimWindowHours: settings.claimWindowHours,
        guildName: ourGuilds(settings).map(g => g.name).join(' / '),
        attendanceTypes: settings.attendanceTypes,
        roleMultipliers: settings.roleMultipliers,
        roleNamesZh: settings.roleNamesZh,
        bsGroupNames: [...new Set((settings.bsGroups ?? []).map(g => g.name))],
        seasons: settings.seasons ?? [],
        ...(member.isAdmin || member.canRegear || member.canAttendance || member.canMealDispatch || member.canMealPack ? { rejectPresets: settings.rejectPresets } : {}),
      },
      loot: {
        canUpload: await canUploadLoot(member, settings),
        hasDues: (await prisma.lootDue.count({ where: { memberId: member.id, ...LOOT_MEMBER_SHOWN } })) > 0,
        unreadMessages: await memberUnreadCount(member.id),
      },
      unreadNotifications: await unreadNotificationCount(member.id),
    };
  })
);

router.patch(
  '/me',
  route(async req => {
    const displayName = str(req.body?.displayName, '显示名', { max: 32 });
    await prisma.member.update({ where: { id: req.member!.id }, data: { displayName } });
    return { ok: true };
  })
);

/** 已登录：用 KOOK Bot 验证码连接 KOOK 账号（没有 KOOK OAuth 时的替代） */
router.post('/me/kook/start', route(req => startLinkKook(req.member!, req.body ?? {})));
router.post(
  '/me/kook/verify',
  route(async req => {
    await finishLinkKook(req.member!, req.body ?? {});
    return { ok: true };
  })
);
router.put('/me/password', route(req => setPassword(req.member!, req.body ?? {}, parseCookies(req.headers.cookie)[SESSION_COOKIE])));
router.put(
  '/me/language',
  route(async req => {
    const language = String(req.body?.language ?? '');
    if (!(LANGS as readonly string[]).includes(language)) throw badRequest('语言只能是 zh、en 或 ko');
    await prisma.member.update({ where: { id: req.member!.id }, data: { language } });
    return { ok: true, language };
  })
);

router.post(
  '/characters',
  route(async req => {
    const character = await bindCharacter(req.member!, str(req.body?.name, '角色名', { max: 20 }));
    return { character };
  })
);

router.delete(
  '/characters/:id',
  route(async req => {
    await unbindCharacter(actorOf(req), req.member!.id, req.params.id);
    return { ok: true };
  })
);

/* ------------------------------ 站内通知 ------------------------------ */

router.get(
  '/notifications',
  route(async req => {
    if (req.query.countOnly === '1') return { unread: await unreadNotificationCount(req.member!.id) };
    return listNotifications(req.member!.id, Math.min(Math.max(Number(req.query.limit) || 40, 1), 100));
  })
);
router.post('/notifications/read-all', route(async req => (await markAllNotificationsRead(req.member!.id), { ok: true })));
router.post('/notifications/:id/read', route(async req => (await markNotificationRead(req.member!.id, req.params.id), { ok: true })));

/* ------------------------------ 个人看板 ------------------------------ */

router.get('/dashboard', route(req => memberDashboard(req.member!, parseRange(req.query as Record<string, unknown>))));
router.get('/dashboard/charts', route(req => memberCharts(req.member!, chartUnit(req.query.unit))));

/* ------------------------------ 我的死亡 ------------------------------ */

router.get(
  '/deaths',
  route(async req => {
    const { from, to } = parseRange(req.query as Record<string, unknown>);
    return listMemberDeaths(req.member!, {
      tab: String(req.query.tab ?? 'deaths'),
      from,
      to,
      killer: typeof req.query.killer === 'string' ? req.query.killer.trim() : undefined,
      sort: String(req.query.sort ?? 'newest'),
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 24,
    });
  })
);

router.post(
  '/deaths/:eventId/archive',
  route(async req => {
    await setArchived(req.member!, int(req.params.eventId, '事件号'), req.body?.archived !== false);
    return { ok: true };
  })
);

router.get(
  '/deaths/:eventId/estimate',
  route(req => estimateDeath(req.member!, int(req.params.eventId, '事件号'), typeof req.query.role === 'string' ? req.query.role : undefined))
);

/* ------------------------------ 申请 ------------------------------ */

router.post(
  '/claims',
  route(async req => {
    const claim = await createDeathClaim(req.member!, {
      eventId: int(req.body?.eventId, '事件号'),
      mode: req.body?.mode,
      role: req.body?.role,
      note: req.body?.note,
    });
    return { claim: { id: claim.id, status: claim.status } };
  })
);

router.post(
  '/claims/ocb',
  ocbUpload,
  route(async req => {
    // 录像必填（成员浏览器里压成的 WebM）
    const files = (req.files ?? {}) as Record<string, Express.Multer.File[] | undefined>;
    const video = files.video?.[0];
    if (!video) throw badRequest('请上传录像');

    let items: unknown;
    try {
      items = JSON.parse(String(req.body?.items ?? '[]'));
    } catch {
      throw badRequest('装备列表格式不对');
    }

    // 浏览器压好的 WebM 直接收；其他（HEVC / GIF / 太大）服务器转成 H.264 MP4
    let clip = video;
    if (!/^video\/webm$/i.test(video.mimetype) || video.size > OCB_VIDEO_MAX_BYTES) {
      const out = `${video.path}.mp4`;
      try {
        await transcodeClip(video.path, out, OCB_VIDEO_MAX_SECONDS);
      } catch (error) {
        await fs.promises.unlink(out).catch(() => undefined);
        if ((error as { status?: number }).status) throw error; // 排队满了
        console.warn('[ocb] 录像转码失败', video.mimetype, video.size, (error as Error).message);
        throw badRequest('录像转码失败：文件可能损坏或不是视频，换个文件试试');
      }
      clip = { ...video, path: out, mimetype: 'video/mp4' };
    }

    // 校验不过就删掉刚落盘的文件，不留垃圾
    const savedVideo = await saveUpload(clip, 'ocb');
    try {
      const claim = await createOcbClaim(req.member!, {
        characterId: req.body?.characterId,
        items,
        mode: req.body?.mode,
        role: req.body?.role,
        note: req.body?.note,
        time: req.body?.time,
        videoPath: savedVideo.name,
      });
      return { claim: { id: claim.id, status: claim.status } };
    } catch (error) {
      await fs.promises.unlink(savedVideo.abs).catch(() => undefined);
      throw error;
    }
  })
);

router.get(
  '/claims',
  route(async req => {
    const claims = await prisma.claim.findMany({
      where: { memberId: req.member!.id },
      orderBy: { createdAt: 'desc' },
      include: { cutoff: true, member: true },
      take: 200,
    });
    return serializeClaims(claims, { withDeath: true });
  })
);

router.delete(
  '/claims/:id',
  route(async req => {
    await withdrawClaim(req.member!, req.params.id);
    return { ok: true };
  })
);

/* ------------------------------ 积分 / 出勤 / 配装 ------------------------------ */

router.get('/points', route(req => memberLedger(req.member!.id)));

router.get(
  '/attendance',
  route(async req => {
    const range = parseRange(req.query as Record<string, unknown>);
    const characters = await prisma.character.findMany({ where: { memberId: req.member!.id }, select: { id: true } });
    const [{ events, signups }, approved] = await Promise.all([
      ctaAttendance(range, { memberId: req.member!.id }),
      // 分数明细：已批准的出勤申请（含手动加 / 扣分），按时间倒序
      prisma.attendanceClaim.findMany({
        where: { status: 'approved', characterId: { in: characters.map(c => c.id) }, ...(range.from || range.to ? { eventTime: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {}) },
        orderBy: { eventTime: 'desc' },
      }),
    ]);
    const mine = new Map(signups.map(s => [s.eventId, s.characterName]));
    return {
      total: events.length,
      attended: mine.size,
      score: Math.round(approved.reduce((sum, c) => sum + c.score, 0) * 100) / 100,
      // 只列出勤了的场次（没出勤的不列，免得和别处扣分混在一起）
      events: events
        .filter(e => mine.has(e.id))
        .map(e => ({ id: e.id, title: e.title, startTime: e.startTime, character: mine.get(e.id)! }))
        .sort((x, y) => y.startTime.getTime() - x.startTime.getTime()),
      scores: approved.map(c => ({
        id: c.id,
        eventTime: c.eventTime,
        characterName: c.characterName,
        kind: c.kind,
        role: c.role,
        multiplier: c.multiplier,
        count: c.count,
        captainName: c.captainName,
        score: c.score,
        note: c.note,
      })),
    };
  })
);

/* ------------------------------ 战报 ------------------------------ */

router.get(
  '/battle-report',
  route(req => {
    const query = req.query as Record<string, unknown>;
    const range = parseRange(query);
    return battleReport({
      week: Number(query.week) || 0,
      from: range.from,
      to: range.to,
      guild: typeof query.guild === 'string' && query.guild ? query.guild : undefined,
      bigOnly: query.bigOnly === '1' ? true : query.bigOnly === '0' ? false : undefined,
    });
  })
);

/* ------------------------------ 出勤申请 ------------------------------ */

/** 出勤分数排行（能提交出勤申请的人都能看，知道自己多少分） */
router.get(
  '/attendance-scores',
  route(async req => {
    const mine = await attendanceCharacterIds(req.member!.id);
    if (mine.length === 0) throw forbidden('你的角色所在的公会不统计出勤');
    const range = parseRange(req.query as Record<string, unknown>);
    const { ranking, guilds, myScore, myRank } = await scoreRanking(range, req.member!.id);
    const byKind = await prisma.attendanceClaim.groupBy({
      by: ['kind'],
      where: { memberId: req.member!.id, status: 'approved', ...(range.from || range.to ? { eventTime: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) } } : {}) },
      _count: true,
      _sum: { score: true },
    });
    return {
      ranking,
      guilds,
      myScore,
      myRank,
      myKinds: byKind.map(k => ({ kind: k.kind, count: k._count, score: Math.round((k._sum.score ?? 0) * 100) / 100 })).sort((a, b) => b.score - a.score),
    };
  })
);

/** 出勤分数排行里点角色：看他的分数构成（和排行一样，能提交出勤申请的人都能看） */
router.get(
  '/attendance-scores/:playerId',
  route(async req => {
    if ((await attendanceCharacterIds(req.member!.id)).length === 0) throw forbidden('你的角色所在的公会不统计出勤');
    return playerScoreBreakdown(req.params.playerId, parseRange(req.query as Record<string, unknown>));
  })
);

router.get('/attendance-claims', route(async req => ({ claims: await myAttendanceClaims(req.member!.id) })));

router.post(
  '/attendance-claims',
  upload.single('evidence'),
  route(async req => {
    // 截图选填
    const saved = req.file ? await saveUpload(req.file, 'attendance') : null;
    try {
      const claim = await createAttendanceClaim(req.member!, {
        characterId: req.body?.characterId,
        kind: req.body?.kind,
        role: req.body?.role,
        count: req.body?.count,
        captain: req.body?.captain,
        time: req.body?.time,
        note: req.body?.note,
        evidencePath: saved?.name ?? null,
      });
      return { claim: { id: claim.id, status: claim.status } };
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);

// 一次提交好几栏：rows = JSON [{kind, role, count, captain, time, note, hasEvidence}]，截图选填：evidence 按顺序只放 hasEvidence 的栏
router.post(
  '/attendance-claims/batch',
  uploadMany.array('evidence', ATTENDANCE_ROWS_MAX),
  route(async req => {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = JSON.parse(String(req.body?.rows ?? '[]'));
    } catch {
      throw badRequest('提交内容格式不对');
    }
    if (!Array.isArray(rows) || rows.length === 0) throw badRequest('至少要填一栏');
    if (rows.length > ATTENDANCE_ROWS_MAX) throw badRequest(`一次最多 ${ATTENDANCE_ROWS_MAX} 栏`);
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const withEvidence = rows.map(row => row?.hasEvidence === true);
    if (files.length !== withEvidence.filter(Boolean).length) throw badRequest('截图数量和栏数对不上，请刷新页面再试');
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'attendance'));
      let next = 0;
      const claims = await createAttendanceClaims(
        req.member!,
        req.body?.characterId,
        rows.map((row, i) => ({
          kind: row?.kind, role: row?.role, count: row?.count, captain: row?.captain, time: row?.time, note: row?.note,
          evidencePath: withEvidence[i] ? saved[next++].name : null,
        }))
      );
      return { claims: claims.map(c => ({ id: c.id, status: c.status })) };
    } catch (error) {
      await Promise.all(saved.map(f => fs.promises.unlink(f.abs).catch(() => undefined)));
      throw error;
    }
  })
);

router.delete('/attendance-claims/:id', route(async req => (await withdrawAttendanceClaim(req.member!, req.params.id), { ok: true })));

/* ------------------------------ 资源申报（球 / 风 / 84） ------------------------------ */

router.get('/resources', route(req => listResources(req.member!)));
router.get('/resources/zones', route(() => zoneList()));
router.post('/resources/check', route(req => checkResourceReport({ kind: req.body?.kind, material: req.body?.material, zone: req.body?.zone, spawnTime: req.body?.spawnTime })));
router.post('/resources', route(req => createResourceReport(req.member!, { kind: req.body?.kind, material: req.body?.material, zone: req.body?.zone, spawnTime: req.body?.spawnTime, note: req.body?.note, source: 'web' })));
router.put('/resources/:code/signup', route(req => signupResource(req.member!, req.params.code, { characterId: req.body?.characterId, role: req.body?.role })));
router.delete('/resources/:code/signup', route(req => leaveResource(req.member!, req.params.code)));
router.delete('/resources/:code', route(req => cancelResource(req.member!, req.params.code)));
// 申报奖励（8.4 / 金风）：申报人传 / 换截图
router.post(
  '/resources/:code/evidence',
  upload.single('evidence'),
  route(async req => {
    const saved = await saveUpload(req.file, 'resources');
    try {
      const { removed } = await setResourceEvidence(req.member!, req.params.code, saved.name);
      if (removed) await fs.promises.unlink(path.join(config.uploadsDir, removed)).catch(() => undefined);
      return { ok: true };
    } catch (error) {
      await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);
// 打完了：传球 / 风截图转成正式组队
router.post(
  '/resources/:code/group',
  upload.single('evidence'),
  route(async req => {
    const saved = req.file ? await saveUpload(req.file, 'attendance') : null;
    try {
      return await openGroupFromResource(req.member!, req.params.code, {
        characterId: req.body?.characterId,
        role: req.body?.role,
        count: req.body?.count,
        captain: req.body?.captain,
        time: req.body?.time,
        note: req.body?.note,
        evidencePath: saved?.name ?? null,
      });
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);

/* ------------------------------ 组队出勤（球 / 风） ------------------------------ */

router.get('/attendance-groups', route(req => memberGroups(req.member!)));
router.get('/attendance-groups/:code', route(req => memberGroup(req.member!, req.params.code)));

// 发起：球 / 风截图必传
router.post(
  '/attendance-groups',
  upload.single('evidence'),
  route(async req => {
    const saved = req.file ? await saveUpload(req.file, 'attendance') : null;
    try {
      const group = await createAttendanceGroup(req.member!, {
        characterId: req.body?.characterId,
        role: req.body?.role,
        kind: req.body?.kind,
        count: req.body?.count,
        captain: req.body?.captain,
        time: req.body?.time,
        note: req.body?.note,
        evidencePath: saved?.name ?? null,
      });
      return { code: group.code };
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);

// 加入 / 修改自己的位置（截图看设置）
router.put(
  '/attendance-groups/:code/entry',
  upload.single('evidence'),
  route(async req => {
    const saved = req.file ? await saveUpload(req.file, 'attendance') : null;
    try {
      await joinAttendanceGroup(req.member!, req.params.code, { characterId: req.body?.characterId, role: req.body?.role, evidencePath: saved?.name ?? null });
      return { ok: true };
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);
// 退出；发起人带 entryId = 把这个人移出去
router.delete('/attendance-groups/:code/entry', route(async req => (await leaveAttendanceGroup(req.member!, req.params.code, typeof req.query.entryId === 'string' ? req.query.entryId : undefined), { ok: true })));
// 发起人传 / 换队伍截图（提交审批前必传）
router.put(
  '/attendance-groups/:code/team-evidence',
  upload.single('evidence'),
  route(async req => {
    const saved = req.file ? await saveUpload(req.file, 'attendance') : null;
    try {
      await setTeamEvidence(req.member!, req.params.code, saved?.name ?? null);
      return { ok: true };
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.post('/attendance-groups/:code/submit', route(async req => (await submitAttendanceGroup(req.member!, req.params.code), { ok: true })));
router.delete('/attendance-groups/:code', route(async req => (await cancelAttendanceGroup(req.member!, req.params.code), { ok: true })));

/* ------------------------------ 饭票申请 ------------------------------ */

router.get('/meal-tickets', route(req => myMealTickets(req.member!.id)));
// 可以指定的管理（能审批饭票的）
router.get('/meal-assignees', route(() => mealAssignees()));

router.get(
  '/meal-tickets/estimate',
  route(async req => estimateMealPrices(String(req.query.ids ?? '').split(',').map(id => id.trim()).filter(Boolean)))
);

router.post(
  '/meal-tickets',
  upload.single('evidence'),
  route(async req => {
    // 截图可以不传
    const saved = req.file ? await saveUpload(req.file, 'meal') : null;
    try {
      let items: unknown;
      try {
        items = JSON.parse(String(req.body?.items ?? '[]'));
      } catch {
        throw badRequest('物品格式不对');
      }
      const ticket = await createMealTicket(req.member!, { items, request: req.body?.request, evidencePath: saved?.name ?? null, assigneeId: req.body?.assigneeId });
      return { ticket: { id: ticket.id, status: ticket.status } };
    } catch (error) {
      if (saved) await fs.promises.unlink(saved.abs).catch(() => undefined);
      throw error;
    }
  })
);

router.get('/meal-menu', route(() => getMealMenu()));

/* ------------------------------ 拍卖 ------------------------------ */

router.get('/auctions', route(req => listAuctions(req.member!)));
router.get('/auctions/:id', route(req => getAuction(req.member!, req.params.id)));

router.post(
  '/auctions',
  uploadMany.array('images', AUCTION_IMAGES_MAX),
  route(async req => {
    // 图片可以不传
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'auction'));
      let items: unknown;
      try {
        items = JSON.parse(String(req.body?.items ?? '[]'));
      } catch {
        throw badRequest('物品格式不对');
      }
      const auction = await createAuction(req.member!, { ...req.body, items, imagePaths: saved.map(s => s.name) });
      return { auction: { id: auction.id } };
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);

router.post('/auctions/:id/bids', route(async req => (await placeBid(req.member!, req.params.id, req.body?.amount), getAuction(req.member!, req.params.id))));
router.delete('/auctions/:id/bids', route(async req => (await withdrawBid(req.member!, req.params.id), { ok: true })));
router.post('/auctions/:id/cancel', route(async req => (await cancelAuction(req.member!, req.params.id, req.body?.reason), { ok: true })));
router.post('/auctions/:id/silver', route(async req => (await confirmSilver(req.member!, req.params.id), { ok: true })));
router.post('/auctions/:id/delivered', route(async req => (await confirmDelivered(req.member!, req.params.id), { ok: true })));
/** 作废成交：管理员（服务里查权限） */
router.post('/auctions/:id/void', route(async req => (await voidSale(req.member!, req.params.id, req.body?.reason), { ok: true })));

/* ------------------------------ 投票 ------------------------------ */

router.get('/polls', route(req => listPolls(req.member!.id)));
router.post('/polls/:id/vote', route(async req => (await vote(req.member!, req.params.id, { choice: req.body?.choice, choices: req.body?.choices }), { ok: true })));

/* ------------------------------ 需求反馈 ------------------------------ */

router.get('/feedback', route(async req => ({ categories: await feedbackCategories(), ...(await myFeedback(req.member!.id)) })));

router.post(
  '/feedback',
  uploadMany.array('images', FEEDBACK_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'feedback'));
      const feedback = await createFeedback(req.member!, { categoryId: req.body?.categoryId, content: req.body?.content, imagePaths: saved.map(s => s.name) });
      return { id: feedback.id };
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);

router.post('/meal-tickets/:id/assign', route(async req => (await assignMealTicket(req.member!, req.params.id, req.body?.assigneeId), { ok: true })));
router.post('/meal-tickets/:id/withdraw', route(async req => (await withdrawMealTicket(req.member!, req.params.id), { ok: true })));

router.get(
  '/builds',
  route(req =>
    listBuilds({
      role: typeof req.query.role === 'string' ? req.query.role : undefined,
      q: typeof req.query.q === 'string' ? req.query.q.trim() : undefined,
      sort: typeof req.query.sort === 'string' ? req.query.sort : undefined,
    })
  )
);

/* ------------------------------ CTA 报名 ------------------------------ */

router.get('/cta', route(req => memberEvents(req.member!.id)));

/** 武器库（BS 自己加位置时选武器）；要在 /cta/:code 前面 */
router.get('/cta/weapons', route(() => weaponLibrary()));

/**
 * 这个人有没有这个 BS 的身份组。定时同步最多晚 6 小时：没有标签就现查一次（同一个人一分钟最多查一次，看表时版本一变就会重拉）。
 */
async function hasBsRole(member: Member, group: string): Promise<boolean> {
  const has = async () => (await prisma.memberTag.count({ where: { memberId: member.id, tag: bsTag(group) } })) > 0;
  if (await has()) return true;
  if (member.lastRoleSync && Date.now() - member.lastRoleSync.getTime() < 60_000) return false;
  await refreshAccess(member).catch(() => member);
  return has();
}

/** BS 固定链接：这个 BS 现在能报的场次 */
router.get(
  '/cta-bs/:code',
  route(async req => {
    const group = await bsGroupByCode(req.params.code);
    const [allowed, events] = await Promise.all([hasBsRole(req.member!, group), bsEvents(req.member!.id, group)]);
    return { group, allowed, events };
  })
);

router.get(
  '/cta/:code',
  route(async req => {
    const { event, code, bsGroup } = await resolveCode(req.params.code);
    const bsLink = bsGroup ? { group: bsGroup, code, allowed: await hasBsRole(req.member!, bsGroup) } : undefined;
    const [board, characters] = await Promise.all([getBoard(event, { viewerId: req.member!.id, bsLink }), signupCharacters(req.member!.id)]);
    return { ...board, characters };
  })
);

/**
 * 实时推送（SSE）：这一场有变化就推 `{ version, activity? }`，页面按版本号决定重拉还是只改几行。
 * 每 25 秒一行注释当心跳（防代理断开空闲连接）；浏览器断线会自己重连，重连后页面先对一次版本号。
 */
router.get(
  '/cta/:code/stream',
  route(async (req, res) => {
    const { event } = await resolveCode(req.params.code);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
    res.write('retry: 3000\n\n');
    send({ version: event.version });
    const onChange = (change: CtaChange) => {
      if (change.eventId === event.id) send({ version: change.version, activity: change.activity });
    };
    ctaBus.on('change', onChange);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      ctaBus.off('change', onChange);
    });
  })
);

router.put(
  '/cta/:code/signup',
  route(async req => {
    const { event, bsGroup } = await resolveCode(req.params.code);
    if (bsGroup && !(await hasBsRole(req.member!, bsGroup))) throw forbidden('你没有这个 BS 的身份组');
    const slotId = str(req.body?.slotId, '位置', { max: 40 });
    const characterId = req.body?.characterId ? str(req.body.characterId, '角色', { max: 40 }) : null;
    const weaponId = req.body?.weaponId ? str(req.body.weaponId, '武器', { max: 80 }) : null;
    const result = await joinSlot({ eventId: event.id, memberId: req.member!.id, slotId, characterId, weaponId, via: 'web', bsGroup });
    return { ok: true, position: result.slot.position, moved: result.moved, fromPos: result.fromPos };
  })
);

/** 自己加位置（BS 链接 / 成员自填场次）：选队、职责和武器 */
router.post(
  '/cta/:code/self-slot',
  route(async req => {
    const { event, bsGroup } = await resolveCode(req.params.code);
    if (bsGroup && !(await hasBsRole(req.member!, bsGroup))) throw forbidden('你没有这个 BS 的身份组');
    const characterId = req.body?.characterId ? str(req.body.characterId, '角色', { max: 40 }) : null;
    return addSelfSlot({ eventId: event.id, memberId: req.member!.id, bsGroup, party: req.body?.party, role: req.body?.role, weaponId: req.body?.weaponId, characterId, via: 'web' });
  })
);

/** 报「待定」：不占位置，等管理员排（原来有位置会让出来） */
router.put(
  '/cta/:code/tentative',
  route(async req => {
    const { event } = await resolveCode(req.params.code);
    const characterId = req.body?.characterId ? str(req.body.characterId, '角色', { max: 40 }) : null;
    return joinTentative({ eventId: event.id, memberId: req.member!.id, characterId, via: 'web' });
  })
);

router.delete(
  '/cta/:code/signup',
  route(async req => {
    const { event, bsGroup } = await resolveCode(req.params.code);
    return leaveEvent(event.id, req.member!.id, 'web', bsGroup);
  })
);

router.get(
  '/catalog',
  route(req => {
    const tier = Number(req.query.tier);
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 80);
    const kind = typeof req.query.kind === 'string' && /^[a-z]{1,30}$/.test(req.query.kind) ? req.query.kind : undefined;
    return searchCatalog(String(req.query.q ?? ''), typeof req.query.slot === 'string' && req.query.slot ? req.query.slot : undefined, limit, Number.isInteger(tier) && tier >= 1 && tier <= 8 ? tier : undefined, kind);
  })
);

/* ------------------------------ Discord Activity ------------------------------ */

const qs = (value: unknown, max = 40) => (typeof value === 'string' && value.length <= max && /^[A-Za-z0-9_-]+$/.test(value) ? value : undefined);
router.get('/activity/muster', route(req => musterRoom(req.member!, { code: qs(req.query.code, 12), channelId: qs(req.query.channelId, 25) })));
router.post(
  '/activity/muster/remind',
  route(req => {
    const code = qs(req.body?.code, 12);
    if (!code) throw badRequest('缺少场次');
    return remindMissing(req.member!, code);
  })
);
router.get('/activity/giveaways', route(() => ceremonyList()));
router.get('/activity/giveaways/:id', route(req => ceremony(req.member!, req.params.id)));
router.post('/activity/giveaways/:id/join', route(req => ceremonyJoin(req.member!, req.params.id)));

/* ------------------------------ 查 loot ------------------------------ */

router.get('/loot/uploads', route(async req => ({ canUpload: await canUploadLoot(req.member!), uploads: await myLootUploads(req.member!) })));
router.post('/loot/uploads', route(req => uploadLootLog(req.member!, req.body ?? {})));
router.delete('/loot/uploads/:id', route(req => deleteLootUpload(req.member!, req.params.id)));
router.get('/loot/mine', route(req => myLoot(req.member!)));
router.post('/loot/mine/:id/done', route(req => markLootDone(req.member!, req.params.id)));
router.post(
  '/loot/mine/:id/dispute',
  uploadMany.array('images', LOOT_DISPUTE_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      const result = await disputeLoot(req.member!, req.params.id, req.body?.note, { keep: req.body?.keep, imagePaths: saved.map(s => s.name) });
      for (const rel of result.removed) await fs.promises.unlink(path.join(config.uploadsDir, rel)).catch(() => undefined);
      return { ok: true };
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);

router.post(
  '/loot/mine/:id/messages',
  uploadMany.array('images', LOOT_MESSAGE_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      return await postMemberLootMessage(req.member!, req.params.id, req.body?.text, saved.map(s => s.name));
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.post('/loot/mine/:id/read', route(req => markMemberLootRead(req.member!, req.params.id)));

router.post(
  '/loot/proofs',
  uploadMany.array('images', LOOT_PROOF_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      const result = await saveLootProof(req.member!, req.body ?? {}, saved.map(s => s.name));
      for (const rel of result.removed) await fs.promises.unlink(path.join(config.uploadsDir, rel)).catch(() => undefined);
      return { ok: true };
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);
/* 滞留在外的 loot（Looter 登记） */
router.get('/loot/stashes', route(async req => ({ canStash: await canUploadLoot(req.member!), ...(await myStashes(req.member!)) })));
router.get('/loot/stashes/options', route(req => stashOptions(req.member!)));
router.post(
  '/loot/stashes',
  uploadMany.array('images', LOOT_STASH_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      return await createStash(req.member!, req.body ?? {}, saved.map(s => s.name));
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.post(
  '/loot/stashes/:id/updates',
  uploadMany.array('images', LOOT_STASH_IMAGES_MAX),
  route(async req => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const saved: Array<{ name: string; abs: string }> = [];
    try {
      for (const file of files) saved.push(await saveUpload(file, 'loot'));
      return await memberStashUpdate(req.member!, req.params.id, req.body ?? {}, saved.map(s => s.name));
    } catch (error) {
      for (const s of saved) await fs.promises.unlink(s.abs).catch(() => undefined);
      throw error;
    }
  })
);
router.delete(
  '/loot/stashes/:id',
  route(async req => {
    const result = await deleteStash(req.member!, req.params.id);
    for (const rel of result.removed) await fs.promises.unlink(path.join(config.uploadsDir, rel)).catch(() => undefined);
    return { ok: true };
  })
);

router.delete(
  '/loot/proofs/:id',
  route(async req => {
    const result = await deleteLootProof(req.member!, req.params.id);
    for (const rel of result.removed) await fs.promises.unlink(path.join(config.uploadsDir, rel)).catch(() => undefined);
    return { ok: true };
  })
);

export default router;
