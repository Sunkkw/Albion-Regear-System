import type { Member } from '@prisma/client';
import { isLang } from '../lib/lang';
import prisma from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { fetchPlayer, searchPlayers } from '../lib/albionApi';
import { getSettings, ourGuilds } from './settings';
import { audit, isSelf, type Actor } from './audit';
import { walletSerial } from '../lib/serial';

export const REGION = 'east' as const;

/**
 * 把 from 合并进 into（同一个人的 DC 账号和 KOOK 账号）。
 * 所有挂在成员上的东西都转过去（角色、补装、积分、饭票、反馈、出勤 / 组队、CTA 报名、抽奖、Ticket、拍卖、查 loot、投票、领取的任务、标签、操作人），
 * 账号密码 into 没有就用 from 的，from 删除。两边都报了同一场 CTA → 留 into 的。
 * 新加了挂在 Member 上的表，这里要跟着加（不然合并会撞外键，或者记录留在已删除的 id 上）。
 */
export async function mergeMembers(fromId: string, intoId: string): Promise<Member> {
  if (fromId === intoId) return prisma.member.findUniqueOrThrow({ where: { id: intoId } });

  // 钱包流水换主人：和扣款排在同一个队列里
  return walletSerial(() => prisma.$transaction(async tx => {
    const from = await tx.member.findUniqueOrThrow({ where: { id: fromId }, include: { tags: true } });
    const into = await tx.member.findUniqueOrThrow({ where: { id: intoId } });
    const move = { where: { memberId: fromId }, data: { memberId: intoId } };

    await tx.character.updateMany(move);
    await tx.claim.updateMany(move);
    await tx.pointsLedger.updateMany(move);
    await tx.mealTicket.updateMany(move);
    await tx.feedback.updateMany(move);
    await tx.notification.updateMany(move);
    await tx.attendanceClaim.updateMany(move);
    await tx.ticket.updateMany(move);
    await tx.ctaActivity.updateMany(move);
    await tx.ctaActivity.updateMany({ where: { actorId: fromId }, data: { actorId: intoId } });
    await tx.cutoff.updateMany({ where: { assigneeId: fromId }, data: { assigneeId: intoId } });
    await tx.mealPack.updateMany({ where: { assigneeId: fromId }, data: { assigneeId: intoId } });
    await tx.mealTicket.updateMany({ where: { assigneeId: fromId }, data: { assigneeId: intoId } });
    await tx.lootDue.updateMany(move);
    await tx.lootMessage.updateMany({ where: { authorId: fromId }, data: { authorId: intoId } });
    // 滞留在外的 loot 登记 / 更新
    await tx.lootStash.updateMany({ where: { memberId: fromId }, data: { memberId: intoId } });
    await tx.lootStash.updateMany({ where: { createdBy: fromId }, data: { createdBy: intoId } });
    await tx.lootStash.updateMany({ where: { closedBy: fromId }, data: { closedBy: intoId } });
    await tx.lootStashUpdate.updateMany({ where: { authorId: fromId }, data: { authorId: intoId } });
    await tx.auctionBid.updateMany(move);
    await tx.auction.updateMany({ where: { sellerId: fromId }, data: { sellerId: intoId } });
    await tx.auction.updateMany({ where: { winnerId: fromId }, data: { winnerId: intoId } });
    await tx.attendanceGroup.updateMany({ where: { creatorId: fromId }, data: { creatorId: intoId } });
    // 资源申报和预约报名（同一条申报两边都报了名：留 into 的）
    await tx.resourceReport.updateMany({ where: { reporterId: fromId }, data: { reporterId: intoId } });
    const intoSignups = (await tx.resourceSignup.findMany({ where: { memberId: intoId }, select: { reportId: true } })).map(s => s.reportId);
    await tx.resourceSignup.deleteMany({ where: { memberId: fromId, reportId: { in: intoSignups } } });
    await tx.resourceSignup.updateMany(move);
    await tx.auditLog.updateMany({ where: { actorId: fromId }, data: { actorId: intoId } });
    // 操作人（存的是 memberId）：换成 into，不然流水 / 记录上的操作人名字查不到
    const byFrom = { where: { createdBy: fromId }, data: { createdBy: intoId } };
    await tx.pointsLedger.updateMany(byFrom);
    await tx.cutoff.updateMany(byFrom);
    await tx.memberTag.updateMany(byFrom);
    await tx.buildTemplate.updateMany(byFrom);
    await tx.ctaTemplate.updateMany(byFrom);
    await tx.ctaEvent.updateMany(byFrom);
    await tx.ctaWeaponAlias.updateMany(byFrom);
    await tx.giveaway.updateMany(byFrom);
    await tx.poll.updateMany(byFrom);
    await tx.lootChestPaste.updateMany(byFrom);
    await tx.siphonEntry.updateMany(byFrom);
    await tx.siphonImport.updateMany(byFrom);
    await tx.attendanceSession.updateMany(byFrom);
    await tx.mealBatch.updateMany(byFrom);
    await tx.mealPack.updateMany(byFrom);

    // 带「每人一条」唯一约束的：两边都有就留 into 的（loot 截图合并进 into 那条）
    const intoGroups = new Set((await tx.attendanceGroupEntry.findMany({ where: { memberId: intoId }, select: { groupId: true } })).map(e => e.groupId));
    for (const entry of await tx.attendanceGroupEntry.findMany({ where: { memberId: fromId } })) {
      if (intoGroups.has(entry.groupId)) await tx.attendanceGroupEntry.delete({ where: { id: entry.id } });
      else await tx.attendanceGroupEntry.update({ where: { id: entry.id }, data: { memberId: intoId } });
    }
    const intoVotes = new Set((await tx.pollVote.findMany({ where: { memberId: intoId }, select: { pollId: true } })).map(v => v.pollId));
    for (const vote of await tx.pollVote.findMany({ where: { memberId: fromId } })) {
      if (intoVotes.has(vote.pollId)) await tx.pollVote.delete({ where: { id: vote.id } });
      else await tx.pollVote.update({ where: { id: vote.id }, data: { memberId: intoId } });
    }
    const intoProofs = new Map((await tx.lootProof.findMany({ where: { memberId: intoId } })).map(p => [p.date, p]));
    for (const proof of await tx.lootProof.findMany({ where: { memberId: fromId } })) {
      const kept = intoProofs.get(proof.date);
      if (!kept) {
        await tx.lootProof.update({ where: { id: proof.id }, data: { memberId: intoId } });
        continue;
      }
      const images = (raw: string) => { try { const list = JSON.parse(raw); return Array.isArray(list) ? list as string[] : []; } catch { return []; } };
      await tx.lootProof.update({
        where: { id: kept.id },
        data: { images: JSON.stringify([...new Set([...images(kept.images), ...images(proof.images)])]), note: kept.note ?? proof.note },
      });
      await tx.lootProof.delete({ where: { id: proof.id } });
    }

    const intoEvents = new Set((await tx.ctaSignup.findMany({ where: { memberId: intoId }, select: { eventId: true } })).map(s => s.eventId));
    for (const signup of await tx.ctaSignup.findMany({ where: { memberId: fromId } })) {
      if (intoEvents.has(signup.eventId)) await tx.ctaSignup.delete({ where: { id: signup.id } });
      else await tx.ctaSignup.update({ where: { id: signup.id }, data: { memberId: intoId } });
    }

    // 抽奖：去重身份 member:<from> 改成 member:<into>；同一个抽奖两边都参与了就保留原身份（抽中过的记录还连着它）
    const intoGiveaways = new Set((await tx.giveawayEntry.findMany({ where: { identity: `member:${intoId}` }, select: { giveawayId: true } })).map(e => e.giveawayId));
    for (const entry of await tx.giveawayEntry.findMany({ where: { OR: [{ memberId: fromId }, { identity: `member:${fromId}` }] } })) {
      const identity = entry.identity === `member:${fromId}` && !intoGiveaways.has(entry.giveawayId) ? `member:${intoId}` : entry.identity;
      await tx.giveawayEntry.update({ where: { id: entry.id }, data: { memberId: intoId, identity } });
    }

    for (const tag of from.tags) {
      await tx.memberTag.upsert({
        where: { memberId_tag: { memberId: intoId, tag: tag.tag } },
        update: {},
        create: { memberId: intoId, tag: tag.tag, createdBy: tag.createdBy },
      });
    }
    await tx.session.deleteMany({ where: { memberId: fromId } });
    await tx.member.delete({ where: { id: fromId } });

    return tx.member.update({
      where: { id: intoId },
      data: {
        discordId: into.discordId ?? from.discordId,
        discordName: into.discordName ?? from.discordName,
        kookId: into.kookId ?? from.kookId,
        kookName: into.kookName ?? from.kookName,
        lockerLabel: into.lockerLabel ?? from.lockerLabel,
        isAdmin: into.isAdmin || from.isAdmin,
        canRegear: into.canRegear || from.canRegear,
        canAttendance: into.canAttendance || from.canAttendance,
        canMealDispatch: into.canMealDispatch || from.canMealDispatch,
        canMealPack: into.canMealPack || from.canMealPack,
        grantRegear: into.grantRegear || from.grantRegear,
        grantAttendance: into.grantAttendance || from.grantAttendance,
        mealHouse: into.mealHouse ?? from.mealHouse,
        isMember: into.isMember || from.isMember,
        language: into.language ?? from.language,
        // 账号密码成对带过来（from 已经删了，用户名不会撞唯一约束）
        ...(into.username ? {} : { username: from.username, passwordHash: from.passwordHash }),
      },
    });
  }));
}

/* ------------------------------ 角色绑定 ------------------------------ */

/**
 * 绑定 Albion 角色：官方 API 查角色，必须**当前在自家公会**（主公会或二会都行）。
 * 官方搜索是模糊匹配，所以要自己做一次精确匹配（不区分大小写）。
 */
export async function bindCharacter(member: Member, rawName: string) {
  const name = rawName.trim();
  if (!/^[A-Za-z0-9]{2,16}$/.test(name)) throw badRequest('角色名只能是 2-16 位字母或数字');

  const settings = await getSettings();
  const candidates = await searchPlayers(REGION, name);
  const exact = candidates.filter(player => player.Name.toLowerCase() === name.toLowerCase());
  if (exact.length === 0) throw badRequest(`亚服找不到角色「${name}」（新角色可能要等官方数据更新）`);

  // 同名（不同大小写）多个时，优先在自家公会的那个
  const guilds = ourGuilds(settings);
  const isOurs = (guildId: string | undefined) => guilds.some(g => g.id === guildId);
  const hit = exact.find(player => isOurs(player.GuildId)) ?? exact[0];
  const player = (await fetchPlayer(REGION, hit.Id)) ?? hit;
  if (!isOurs(player.GuildId)) {
    throw badRequest(`「${player.Name}」当前不在 ${guilds.map(g => g.name).join(' / ')}（在：${player.GuildName || '无公会'}）`);
  }

  const taken = await prisma.character.findUnique({ where: { id: player.Id } });
  if (taken && taken.memberId !== member.id) throw badRequest(`「${player.Name}」已经被别人绑定了，有问题找管理员`);

  const character = await prisma.character.upsert({
    where: { id: player.Id },
    update: { name: player.Name, inGuild: true, guildId: player.GuildId, leftAt: null, lastCheckedAt: new Date() },
    create: { id: player.Id, name: player.Name, memberId: member.id, guildId: player.GuildId },
  });
  await audit({ id: member.id, name: member.displayName }, 'character.bind', player.Id, { name: player.Name });
  // 绑定后马上拉一次最近的死亡，成员刷新页面就能看到
  const { syncDeaths } = await import('./sync');
  await syncDeaths({ characterIds: [player.Id] }).catch(error => console.warn('[bind] 拉取死亡失败:', (error as Error).message));
  return character;
}

export async function unbindCharacter(actor: Actor, memberId: string, characterId: string, asAdmin = false) {
  const character = await prisma.character.findUnique({ where: { id: characterId } });
  if (!character || (!asAdmin && character.memberId !== memberId)) throw notFound('没有这个角色');
  await prisma.character.delete({ where: { id: characterId } });
  await audit(actor, 'character.unbind', characterId, { name: character.name, memberId: character.memberId });
}

/* ------------------------------ 标签（箱子见 lockers.ts） ------------------------------ */

export async function setTag(actor: Actor, memberId: string, tag: string, on: boolean) {
  const clean = tag.trim().slice(0, 20);
  if (!clean) throw badRequest('标签不能为空');
  if (on && isSelf(actor, memberId)) throw forbidden('不能给自己加标签，请找其他管理'); // 7.3 / 8.3 标签决定补装规则（补得更多）
  await prisma.member.findUniqueOrThrow({ where: { id: memberId } }).catch(() => {
    throw notFound('没有这个成员');
  });
  if (on) {
    await prisma.memberTag.upsert({
      where: { memberId_tag: { memberId, tag: clean } },
      update: {},
      create: { memberId, tag: clean, createdBy: actor.id },
    });
  } else {
    await prisma.memberTag.deleteMany({ where: { memberId, tag: clean } });
  }
  await audit(actor, on ? 'tag.add' : 'tag.remove', memberId, { tag: clean });
  // 标签决定按哪套补装规则 → 待审核的申请跟着换
  const { reapplyMemberRules } = await import('./claims');
  await reapplyMemberRules(actor, memberId);
}

/**
 * 管理员手动给 / 收回 Regear、出勤统计权限（KOOK 有时识别不到身份组）。
 * 给了：立刻生效，之后同步身份组也一直保留，直到管理员关掉；只对还是成员的人有效。
 * 收回：按身份组重新算一次（身份组本来就给了这个权限的人不受影响）；平台查不到时先去掉，下次同步再补回来。
 */
export async function setPermissionGrant(actor: Actor, memberId: string, permission: 'regear' | 'attendance', on: boolean) {
  if (isSelf(actor, memberId)) throw forbidden('不能改自己的权限，请找其他管理员');
  const member = await prisma.member.findUnique({ where: { id: memberId } });
  if (!member) throw notFound('没有这个成员');
  if (on && !member.isMember) throw badRequest('这个人现在不是成员（没有成员身份组），给了权限也用不了');
  const grantField = permission === 'regear' ? 'grantRegear' : 'grantAttendance';
  const canField = permission === 'regear' ? 'canRegear' : 'canAttendance';
  let can = on;
  if (!on) {
    await prisma.member.update({ where: { id: memberId }, data: { [grantField]: false } });
    const { checkAccess } = await import('../auth/session');
    const access = await checkAccess(member).catch(() => null);
    can = Boolean(access && !access.uncertain && access[canField]);
  }
  const updated = await prisma.member.update({ where: { id: memberId }, data: { [grantField]: on, [canField]: can } });
  await audit(actor, 'member.grant', memberId, { permission, on, name: gameName({ displayName: member.displayName }) });
  return { grantRegear: updated.grantRegear, grantAttendance: updated.grantAttendance, canRegear: updated.isAdmin || updated.canRegear, canAttendance: updated.isAdmin || updated.canAttendance };
}

/** 界面上显示的名字：优先游戏角色名（还在公会的角色优先），没绑角色才用显示名（DC / KOOK 昵称） */
export function gameName(member: { displayName: string; characters?: { name: string; inGuild: boolean }[] }) {
  const chars = member.characters ?? [];
  return (chars.find(c => c.inGuild) ?? chars[0])?.name ?? member.displayName;
}

/** 查成员时顺带查角色（给 gameName 用） */
export const MEMBER_WITH_CHARACTERS = { include: { characters: { select: { name: true, inGuild: true } } } };

/** 给前端用的成员概要 */
export function memberSummary(member: Member & { tags?: { tag: string }[]; characters?: { id: string; name: string; inGuild: boolean }[] }) {
  return {
    id: member.id,
    displayName: member.displayName,
    avatarUrl: member.avatarUrl,
    discordName: member.discordName,
    kookName: member.kookName,
    hasDiscord: Boolean(member.discordId),
    hasKook: Boolean(member.kookId),
    username: member.username,
    hasPassword: Boolean(member.passwordHash),
    isAdmin: member.isAdmin,
    canRegear: member.isAdmin || member.canRegear,
    canAttendance: member.isAdmin || member.canAttendance,
    canMealDispatch: member.isAdmin || member.canMealDispatch,
    canMealPack: member.isAdmin || member.canMealPack,
    grantRegear: member.grantRegear,
    grantAttendance: member.grantAttendance,
    isMember: member.isMember,
    lockerLabel: member.lockerLabel,
    language: isLang(member.language) ? member.language : null,
    tags: member.tags?.map(tag => tag.tag) ?? [],
    characters: member.characters?.map(c => ({ id: c.id, name: c.name, inGuild: c.inGuild })) ?? [],
  };
}
