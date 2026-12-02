import type { Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound } from '../http';
import { uploadUrl } from '../lib/uploads';
import { audit } from './audit';
import { inBackground, notifyMember } from './notify';
import { lootExemptSet } from './lootExempt';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';

/**
 * 查 loot 留言：管理（Regear）和要交 loot 的人，在「这个人 + 这一天」那一条上来回留言。
 * 不是即时聊天：管理发的会用机器人私信提醒成员；成员发的只在网站「查 loot」里显示未读（不私信管理）。
 */
export const LOOT_MESSAGE_IMAGES_MAX = 4;
export const LOOT_MESSAGE_TEXT_MAX = 1000;

type MessageRow = { id: string; authorName: string; staff: boolean; text: string; images: string | null; createdAt: Date };

function imagesOf(json: string | null): string[] {
  try {
    const list = json ? (JSON.parse(json) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * forMember = 成员端（网站「我的 loot」）看：管理发的不显示是谁发的（只写「管理」），免得找人记恨。
 * 管理端照常显示名字，所有管理都能看到其他管理发了什么。
 */
export function messageView(m: MessageRow, forMember = false) {
  const authorName = forMember && m.staff ? '' : m.authorName;
  return { id: m.id, authorName, staff: m.staff, text: m.text, images: imagesOf(m.images).map(uploadUrl), createdAt: m.createdAt };
}

function cleanText(text: unknown, images: string[]) {
  const clean = String(text ?? '').trim().slice(0, LOOT_MESSAGE_TEXT_MAX);
  if (!clean && images.length === 0) throw badRequest('请写留言内容或附上截图');
  if (images.length > LOOT_MESSAGE_IMAGES_MAX) throw badRequest(`截图最多 ${LOOT_MESSAGE_IMAGES_MAX} 张`);
  return clean;
}

async function nameOf(memberId: string) {
  const member = await prisma.member.findUnique({ where: { id: memberId }, ...MEMBER_WITH_CHARACTERS });
  return member ? gameName(member) : '?';
}

/** 一批记录的留言（按时间正序） */
export async function messagesByDue(dueIds: string[], forMember = false) {
  const out = new Map<string, ReturnType<typeof messageView>[]>();
  if (!dueIds.length) return out;
  const rows = await prisma.lootMessage.findMany({ where: { dueId: { in: dueIds } }, orderBy: { createdAt: 'asc' } });
  for (const row of rows) {
    const list = out.get(row.dueId) ?? [];
    list.push(messageView(row, forMember));
    out.set(row.dueId, list);
  }
  return out;
}

/* ------------------------------ 管理 ------------------------------ */

async function staffDue(dueId: string) {
  const due = await prisma.lootDue.findUnique({ where: { id: dueId }, include: { day: { select: { date: true } } } });
  if (!due || lootExemptSet().has(due.player)) throw notFound('没有这条记录');
  return due;
}

/** 管理打开留言：看全部，并标成已读 */
export async function staffLootThread(dueId: string) {
  const due = await staffDue(dueId);
  if (due.staffUnread) await prisma.lootDue.update({ where: { id: due.id }, data: { staffUnread: false } });
  const messages = (await messagesByDue([due.id])).get(due.id) ?? [];
  return {
    due: { id: due.id, date: due.day.date, player: due.displayName, memberId: due.memberId, memberName: due.memberId ? await nameOf(due.memberId) : null, memberUnread: due.memberUnread },
    messages,
  };
}

/** 管理留言：成员要绑定了角色才能收到；发完私信提醒成员 */
export async function postStaffLootMessage(staff: Member, dueId: string, text: unknown, imagePaths: string[] = []) {
  const due = await staffDue(dueId);
  if (!due.memberId) throw badRequest('这个角色还没有绑定成员，对方看不到留言');
  const clean = cleanText(text, imagePaths);
  const authorName = await nameOf(staff.id);
  const now = new Date();
  const message = await prisma.lootMessage.create({
    data: { dueId: due.id, authorId: staff.id, authorName, staff: true, text: clean, images: imagePaths.length ? JSON.stringify(imagePaths) : null, createdAt: now },
  });
  await prisma.lootDue.update({ where: { id: due.id }, data: { memberUnread: true, staffUnread: false, lastMessageAt: now } });
  await audit({ id: staff.id, name: authorName }, 'loot.message', due.id, { date: due.day.date, player: due.displayName });
  const preview = clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
  const pics = imagePaths.length;
  const memberId = due.memberId;
  inBackground(() =>
    notifyMember(memberId, {
      kind: 'loot',
      href: '/loot',
      zh: `📦 查 loot（${due.day.date}，${due.displayName}）：管理给你留言${preview ? `\n${preview}` : ''}${pics ? `\n[${pics} 张截图]` : ''}\n请到网站「我的 loot」查看和回复。`,
      en: `📦 Loot check (${due.day.date}, ${due.displayName}): an officer left you a message${preview ? `\n${preview}` : ''}${pics ? `\n[${pics} screenshot(s)]` : ''}\nView and reply under "My loot" on the site.`,
      ko: `📦 루트 확인 (${due.day.date}, ${due.displayName}): 관리자가 메시지를 남겼습니다${preview ? `\n${preview}` : ''}${pics ? `\n[스크린샷 ${pics}장]` : ''}\n사이트의 "내 루트"에서 확인하고 답장해 주세요.`,
    })
  );
  return { message: messageView(message) };
}

/** 侧边栏角标：多少条记录有成员的新留言 */
export function staffUnreadCount() {
  return prisma.lootDue.count({ where: { staffUnread: true } });
}

/* ------------------------------ 成员 ------------------------------ */

/** 成员端能看到的记录：被催交过、扣过币，或者管理给他留过言 */
export const LOOT_MEMBER_SHOWN = { OR: [{ notifyCount: { gt: 0 } }, { deductTarget: { gt: 0 } }, { lastMessageAt: { not: null } }] };

async function memberDue(member: Member, dueId: string) {
  const due = await prisma.lootDue.findFirst({ where: { id: dueId, memberId: member.id, ...LOOT_MEMBER_SHOWN } });
  if (!due || lootExemptSet().has(due.player)) throw notFound('没有这条记录');
  return due;
}

export async function postMemberLootMessage(member: Member, dueId: string, text: unknown, imagePaths: string[] = []) {
  const due = await memberDue(member, dueId);
  const clean = cleanText(text, imagePaths);
  const now = new Date();
  const message = await prisma.lootMessage.create({
    data: { dueId: due.id, authorId: member.id, authorName: await nameOf(member.id), staff: false, text: clean, images: imagePaths.length ? JSON.stringify(imagePaths) : null, createdAt: now },
  });
  await prisma.lootDue.update({ where: { id: due.id }, data: { staffUnread: true, memberUnread: false, lastMessageAt: now } });
  return { message: messageView(message, true) };
}

export async function markMemberLootRead(member: Member, dueId: string) {
  const due = await memberDue(member, dueId);
  if (due.memberUnread) await prisma.lootDue.update({ where: { id: due.id }, data: { memberUnread: false } });
  return { ok: true };
}

/** 成员端导航角标：有几条管理的新留言没看 */
export async function memberUnreadCount(memberId: string) {
  const rows = await prisma.lootDue.findMany({ where: { memberId, memberUnread: true }, select: { player: true } });
  const exempt = lootExemptSet();
  return rows.filter(r => !exempt.has(r.player)).length;
}
