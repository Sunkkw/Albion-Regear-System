import type { Member } from '@prisma/client';
import prisma from '../db';
import { getSettings } from './settings';

type Viewer = Pick<Member, 'id' | 'isAdmin' | 'canRegear' | 'canAttendance' | 'canMealDispatch' | 'canMealPack'>;

/**
 * 能不能看 uploads 里的这个文件（rel 是相对 uploads 目录的路径）。
 * 管理员 / Regear / 出勤统计 / 饭票都要看截图（审核用）；普通成员只能看自己的，
 * 组队出勤的队伍截图（同组队友的截图只有同组能看），以及拍卖图片（拍卖功能开着时所有成员都能看拍卖，和 auctions.ts 的 assertVisible 一致）。
 */
export async function canViewUpload(member: Viewer, rel: string): Promise<boolean> {
  if (member.isAdmin || member.canRegear || member.canAttendance || member.canMealDispatch || member.canMealPack) return true;
  const json = JSON.stringify(rel);
  const owns =
    (await prisma.claim.findFirst({ where: { OR: [{ evidencePath: rel }, { videoPath: rel }], memberId: member.id }, select: { id: true } })) ??
    (await prisma.attendanceClaim.findFirst({ where: { evidencePath: rel, memberId: member.id }, select: { id: true } })) ??
    (await prisma.resourceReport.findFirst({ where: { evidencePath: rel, reporterId: member.id }, select: { id: true } })) ??
    (await prisma.pointsLedger.findFirst({ where: { evidencePath: rel, memberId: member.id }, select: { id: true } })) ??
    (await prisma.mealTicket.findFirst({ where: { evidencePath: rel, memberId: member.id }, select: { id: true } })) ??
    // 反馈的图片存在 imagesJson（JSON 数组）里
    (await prisma.feedback.findFirst({ where: { memberId: member.id, imagesJson: { contains: json } }, select: { id: true } })) ??
    // 查 loot 申诉截图
    (await prisma.lootDue.findFirst({ where: { memberId: member.id, disputeImages: { contains: json } }, select: { id: true } })) ??
    // 查 loot 主动交的截图
    (await prisma.lootProof.findFirst({ where: { memberId: member.id, images: { contains: json } }, select: { id: true } })) ??
    // 查 loot 留言里的截图（自己那条记录上的，管理发的也能看）
    (await prisma.lootMessage.findFirst({ where: { images: { contains: json }, due: { memberId: member.id } }, select: { id: true } })) ??
    // 滞留在外的 loot：自己的登记和登记下面的更新（管理传的也能看）
    (await prisma.lootStash.findFirst({ where: { memberId: member.id, images: { contains: json } }, select: { id: true } })) ??
    (await prisma.lootStashUpdate.findFirst({ where: { images: { contains: json }, stash: { memberId: member.id } }, select: { id: true } }));
  if (owns) return true;
  // 组队出勤（球 / 风）：球 / 风截图、队伍截图所有成员都能看（找自己的队）；队友的截图同组的人能看
  if (await prisma.attendanceGroup.findFirst({ where: { OR: [{ evidencePath: rel }, { teamEvidencePath: rel }] }, select: { id: true } })) return true;
  if (await prisma.attendanceGroupEntry.findFirst({ where: { evidencePath: rel, group: { entries: { some: { memberId: member.id } } } }, select: { id: true } })) return true;
  if (!(await getSettings()).auctionsEnabled) return false;
  return Boolean(await prisma.auction.findFirst({ where: { imagesJson: { contains: json } }, select: { id: true } }));
}
