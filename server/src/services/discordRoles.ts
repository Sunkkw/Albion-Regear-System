import prisma from '../db';
import { refreshAccess } from '../auth/session';
import { discordMembership } from '../auth/platforms';
import { discordApi, discordButtons } from '../bot/discordRest';
import { badRequest } from '../http';
import { audit, type Actor } from './audit';
import { discordReady, opsSend } from './discordOps';
import { financialRiskAlerts } from './riskAlerts';
import { siteUrl } from './notify';
import { getSettings, ourGuilds, serverLanguage, type Settings } from './settings';

/**
 * DC 身份组跟着游戏公会走（设置 → DC 机器人自动化 → 身份组同步）。
 * 这里只「算」出要做的变更，存成待确认；管理在「DC 身份组同步」页勾选确认后 Bot 才真的去 DC 上改：
 *   - 名下有角色在某个自家公会 → 上那个公会对应的身份组
 *   - 不在那个公会了（转去别的自家公会）→ 撤那个公会的身份组
 *   - 名下角色全部离会 → 撤所有公会身份组 + 设置里「离会撤掉的身份组」，并往运营频道发一条带离会前兑现检查的提醒
 *   - （可选，默认关）昵称改成游戏 ID
 * 公会名单同步最近 12 小时没成功过就不算「撤」，免得名单接口出问题时把人全撤了。
 * 被管理忽略的同一项 30 天内不再提。
 */

const ROSTER_FRESH_MS = 12 * 3600_000;
const DISMISS_QUIET_MS = 30 * 86400_000;
/** 一次扫出来要撤的人太多（名单可能有问题）：只记前这么多，并在结果里提示 */
const REMOVE_SANITY_MAX = 40;

interface DcMember {
  roles: string[];
  nick: string | null;
}

/** 主服务器所有成员的身份组（要开 Server Members 特权 Intent）；拿不到就返回 null，改成一个个查 */
async function listGuildMembers(guildId: string): Promise<Map<string, DcMember> | null> {
  const out = new Map<string, DcMember>();
  let after = '0';
  try {
    for (let page = 0; page < 50; page++) {
      const list = await discordApi<Array<{ user?: { id: string }; roles: string[]; nick?: string | null }>>('GET', `/guilds/${guildId}/members?limit=1000&after=${after}`);
      for (const m of list) if (m.user) out.set(m.user.id, { roles: m.roles, nick: m.nick ?? null });
      if (list.length < 1000) break;
      after = list.at(-1)!.user!.id;
    }
    return out;
  } catch (error) {
    console.warn('[dc-roles] 拉成员列表失败，改成逐个查:', (error as Error).message);
    return null;
  }
}

type Change = { memberId: string; discordUserId: string; action: 'add' | 'remove' | 'nick'; roleId: string; value: string | null; reason: string };

/** 算出应该做的变更（不写库） */
export async function computeRoleChanges(settings: Settings, now = Date.now()) {
  const cfg = settings.discordBot;
  const guildId = settings.discord.guildId;
  const guildName = new Map(ourGuilds(settings).map(g => [g.id, g.name]));
  const roleOfGuild = new Map(cfg.guildRoles.map(r => [r.albionGuildId, r.roleId]));
  const guildRoleIds = new Set(cfg.guildRoles.map(r => r.roleId));
  const roster = await prisma.jobState.findUnique({ where: { name: 'roster' } });
  const rosterFresh = Boolean(roster?.lastOkAt && now - roster.lastOkAt.getTime() < ROSTER_FRESH_MS);

  const members = await prisma.member.findMany({
    where: { discordId: { not: null }, characters: { some: {} } },
    select: { id: true, discordId: true, characters: { select: { id: true, name: true, inGuild: true, manualGuildId: true, boundAt: true }, orderBy: { boundAt: 'asc' } } },
  });
  const rosterRows = await prisma.guildRoster.findMany({ where: { playerId: { in: members.flatMap(m => m.characters.map(c => c.id)) } }, select: { playerId: true, guildId: true, inGuild: true } });
  const guildOfChar = new Map(rosterRows.filter(r => r.inGuild).map(r => [r.playerId, r.guildId ?? settings.albionGuildId]));

  const dc = await listGuildMembers(guildId);
  const changes: Change[] = [];
  let removeAllCount = 0;
  for (const m of members) {
    const userId = m.discordId!;
    let current: DcMember | null | undefined = dc ? dc.get(userId) : undefined;
    if (current === undefined && !dc) {
      current = await discordMembership(guildId, userId)
        .then(r => (r ? { roles: r.roles, nick: r.nickname } : null))
        .catch(() => null);
      await new Promise(r => setTimeout(r, 120));
    }
    if (!current) continue; // 不在 DC 服务器里
    const have = new Set(current.roles);
    const inGuildChars = m.characters.filter(c => c.inGuild);
    const guilds = new Set(inGuildChars.map(c => c.manualGuildId ?? guildOfChar.get(c.id)).filter((g): g is string => Boolean(g)));
    if (inGuildChars.length) {
      for (const g of guilds) {
        const roleId = roleOfGuild.get(g);
        if (roleId && !have.has(roleId)) changes.push({ memberId: m.id, discordUserId: userId, action: 'add', roleId, value: null, reason: `在 ${guildName.get(g) ?? g}` });
      }
      if (rosterFresh) {
        for (const [g, roleId] of roleOfGuild) {
          if (!guilds.has(g) && have.has(roleId) && ![...guilds].some(x => roleOfGuild.get(x) === roleId)) changes.push({ memberId: m.id, discordUserId: userId, action: 'remove', roleId, value: null, reason: `不在 ${guildName.get(g) ?? g} 了` });
        }
      }
      if (cfg.nicknameSync) {
        const name = inGuildChars[0].name;
        if (current.nick !== name) changes.push({ memberId: m.id, discordUserId: userId, action: 'nick', roleId: '', value: name, reason: '昵称改成游戏 ID' });
      }
    } else if (rosterFresh) {
      const strip = [...new Set([...guildRoleIds, ...cfg.stripRoleIds])].filter(r => have.has(r));
      if (strip.length) removeAllCount++;
      for (const roleId of strip) changes.push({ memberId: m.id, discordUserId: userId, action: 'remove', roleId, value: null, reason: '名下角色全部离会' });
    }
  }
  return { changes, rosterFresh, removeAllCount, listed: Boolean(dc) };
}

/** 扫描并更新待确认列表：新的加进去，已经不需要的标 stale */
export async function scanRoleChanges(now = new Date()) {
  const settings = await getSettings();
  if (!settings.discordBot.roleSync) return { skipped: '没打开身份组同步' };
  if (!settings.discord.guildId) return { skipped: '没配 DC 主服务器' };
  if (!discordReady()) return { skipped: '机器人没开' };
  const { changes, rosterFresh, removeAllCount, listed } = await computeRoleChanges(settings, now.getTime());
  const key = (c: { memberId: string; action: string; roleId: string; value: string | null }) => `${c.memberId}|${c.action}|${c.roleId}|${c.action === 'nick' ? c.value : ''}`;
  const pending = await prisma.discordRoleChange.findMany({ where: { status: 'pending' } });
  const dismissed = await prisma.discordRoleChange.findMany({ where: { status: 'dismissed', decidedAt: { gte: new Date(now.getTime() - DISMISS_QUIET_MS) } }, select: { memberId: true, action: true, roleId: true, value: true } });
  const quiet = new Set(dismissed.map(key));
  const pendingKeys = new Map(pending.map(p => [key(p), p]));
  const wanted = new Set(changes.map(key));

  // 太多人要被全撤：多半是名单出了问题，只记一部分，交给管理判断
  let removeBudget = REMOVE_SANITY_MAX;
  const fresh: Change[] = [];
  const newlyLeft = new Set<string>();
  for (const c of changes) {
    const k = key(c);
    if (pendingKeys.has(k) || quiet.has(k)) continue;
    if (c.reason === '名下角色全部离会') {
      if (!newlyLeft.has(c.memberId)) {
        if (removeBudget <= 0) continue;
        removeBudget--;
      }
      newlyLeft.add(c.memberId);
    }
    fresh.push(c);
  }
  if (fresh.length) {
    await prisma.discordRoleChange.createMany({ data: fresh.map(c => ({ ...c, guildId: settings.discord.guildId })) });
  }
  const stale = pending.filter(p => !wanted.has(key(p))).map(p => p.id);
  if (stale.length) await prisma.discordRoleChange.updateMany({ where: { id: { in: stale } }, data: { status: 'stale', decidedAt: now } });

  if (fresh.length) await announceNewChanges(fresh, newlyLeft).catch(error => console.warn('[dc-roles] 运营频道提醒失败:', (error as Error).message));
  return { added: fresh.length, stale: stale.length, rosterFresh, listed, removeAll: removeAllCount, capped: removeAllCount > REMOVE_SANITY_MAX };
}

/** 运营频道：有新的待确认；有人全部离会时附上离会前兑现检查 */
async function announceNewChanges(fresh: Change[], newlyLeft: Set<string>) {
  const settings = await getSettings();
  const lang = serverLanguage(settings, 'discord');
  const L = (zh: string, en: string, ko: string) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);
  const lines = [`🪪 **${L('DC 身份组有新的待确认', 'New DC role changes to confirm', '새 DC 역할 변경 확인 대기')}**：${fresh.length}`];
  if (newlyLeft.size) {
    const members = await prisma.member.findMany({ where: { id: { in: [...newlyLeft] } }, select: { id: true, displayName: true, characters: { select: { name: true }, take: 1 } } });
    const cashout = await financialRiskAlerts().then(r => new Map(r.preLeaveCashout.map(c => [c.memberId, c]))).catch(() => new Map());
    lines.push(L('名下角色全部离会（待撤身份组）：', 'All characters left the guild (roles to remove):', '모든 캐릭터 탈퇴 (역할 제거 대기):'));
    for (const m of members.slice(0, 15)) {
      const c = cashout.get(m.id);
      lines.push(`· ${m.characters[0]?.name ?? m.displayName}${c ? ` ⚠️ ${L('离会前兑现', 'cash-out before leaving', '탈퇴 전 사용')} ${c.cashoutAmount.toLocaleString('en-US')} BA` : ''}`);
    }
  }
  await opsSend({ content: lines.join('\n').slice(0, 1990), components: discordButtons([{ url: siteUrl('/admin/discord-bot'), label: L('去确认', 'Review', '확인하기') }]) });
}

/* ------------------------------ 管理页 ------------------------------ */

export async function listRoleChanges(status: string) {
  const where = status === 'history' ? { status: { in: ['applied', 'dismissed', 'failed'] } } : { status: 'pending' };
  const rows = await prisma.discordRoleChange.findMany({ where, orderBy: { createdAt: 'desc' }, take: status === 'history' ? 200 : 1000 });
  const members = await prisma.member.findMany({
    where: { id: { in: [...new Set(rows.map(r => r.memberId))] } },
    select: { id: true, displayName: true, discordName: true, characters: { select: { name: true, inGuild: true } } },
  });
  const byId = new Map(members.map(m => [m.id, m]));
  const settings = await getSettings();
  const roleNames = await guildRoleNames(settings.discord.guildId);
  return {
    settings: { roleSync: settings.discordBot.roleSync, nicknameSync: settings.discordBot.nicknameSync },
    changes: rows.map(r => {
      const m = byId.get(r.memberId);
      return {
        id: r.id,
        memberId: r.memberId,
        memberName: m?.displayName ?? '(已删除)',
        discordName: m?.discordName ?? null,
        characters: m?.characters ?? [],
        action: r.action,
        roleId: r.roleId,
        roleName: roleNames.get(r.roleId) ?? r.roleId,
        value: r.value,
        reason: r.reason,
        status: r.status,
        error: r.error,
        createdAt: r.createdAt,
        decidedAt: r.decidedAt,
        decidedBy: r.decidedBy,
      };
    }),
  };
}

async function guildRoleNames(guildId: string): Promise<Map<string, string>> {
  if (!guildId || !discordReady()) return new Map();
  try {
    const roles = await discordApi<Array<{ id: string; name: string }>>('GET', `/guilds/${guildId}/roles`);
    return new Map(roles.map(r => [r.id, r.name]));
  } catch {
    return new Map();
  }
}

function idList(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0) throw badRequest('请先勾选');
  if (raw.length > 500) throw badRequest('一次最多 500 条');
  return [...new Set(raw.map(String))];
}

/** 管理确认：逐条去 DC 上改，失败的记下原因（常见：Bot 身份组排在要改的身份组下面 / 没有管理身份组权限） */
export async function applyRoleChanges(actor: Actor, rawIds: unknown) {
  if (!discordReady()) throw badRequest('机器人没开（BOT_ENABLED=0）');
  const ids = idList(rawIds);
  const rows = await prisma.discordRoleChange.findMany({ where: { id: { in: ids }, status: 'pending' } });
  let applied = 0;
  let failed = 0;
  const touched = new Set<string>();
  for (const r of rows) {
    try {
      const reason = `${actor.name}: ${r.reason}`.slice(0, 200);
      if (r.action === 'add') await discordApi('PUT', `/guilds/${r.guildId}/members/${r.discordUserId}/roles/${r.roleId}`, undefined, { reason });
      else if (r.action === 'remove') await discordApi('DELETE', `/guilds/${r.guildId}/members/${r.discordUserId}/roles/${r.roleId}`, undefined, { reason });
      else if (r.action === 'nick') await discordApi('PATCH', `/guilds/${r.guildId}/members/${r.discordUserId}`, { nick: (r.value ?? '').slice(0, 32) }, { reason });
      await prisma.discordRoleChange.update({ where: { id: r.id }, data: { status: 'applied', error: null, decidedAt: new Date(), decidedBy: actor.name } });
      applied++;
      touched.add(r.memberId);
    } catch (error) {
      await prisma.discordRoleChange.update({ where: { id: r.id }, data: { status: 'failed', error: (error as Error).message.slice(0, 300), decidedAt: new Date(), decidedBy: actor.name } });
      failed++;
    }
  }
  // 改完马上按新身份组刷新网站权限
  for (const memberId of touched) {
    const member = await prisma.member.findUnique({ where: { id: memberId } });
    if (member) await refreshAccess(member).catch(() => undefined);
  }
  await audit(actor, 'discord.roles_apply', null, { applied, failed, ids: rows.map(r => r.id) });
  return { applied, failed };
}

export async function dismissRoleChanges(actor: Actor, rawIds: unknown) {
  const ids = idList(rawIds);
  const { count } = await prisma.discordRoleChange.updateMany({ where: { id: { in: ids }, status: 'pending' }, data: { status: 'dismissed', decidedAt: new Date(), decidedBy: actor.name } });
  await audit(actor, 'discord.roles_dismiss', null, { count });
  return { dismissed: count };
}

/* ------------------------------ 实时：DC 成员变化 → 刷新网站权限 ------------------------------ */

const memberTimers = new Map<string, NodeJS.Timeout>();

/** 身份组变了 / 进服 / 退服：3 秒内合并成一次，按 DC 现在的身份组刷新这个人在网站上的权限和标签 */
export async function onDiscordMemberChanged(guildId: string, userId: string): Promise<void> {
  if (memberTimers.has(userId)) return;
  memberTimers.set(
    userId,
    setTimeout(() => {
      memberTimers.delete(userId);
      void (async () => {
        const member = await prisma.member.findUnique({ where: { discordId: userId } });
        if (!member) return;
        const settings = await getSettings();
        const known = [settings.discord.guildId, ...settings.extraServers.filter(s => s.platform === 'discord').map(s => s.guildId)];
        if (!known.includes(guildId)) return;
        await refreshAccess(member);
      })().catch(error => console.warn('[dc-roles] 实时刷新权限失败:', (error as Error).message));
    }, 3000)
  );
}
