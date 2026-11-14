import type { Member } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound } from '../http';
import { str } from '../http';
import { audit, type Actor } from './audit';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';

/**
 * 投票：A / B 二选一。管理员发起 / 结束 / 删除；成员投票（进行中可以改票）；谁投了什么所有人可见。
 */

export async function listPolls(memberId: string) {
  const polls = await prisma.poll.findMany({ include: { votes: { orderBy: { votedAt: 'asc' } } }, orderBy: [{ status: 'desc' }, { createdAt: 'desc' }], take: 50 });
  return {
    polls: polls.map(p => ({
      id: p.id,
      title: p.title,
      optionA: p.optionA,
      optionB: p.optionB,
      status: p.status,
      createdBy: p.createdBy,
      createdAt: p.createdAt,
      closedAt: p.closedAt,
      myChoice: p.votes.find(v => v.memberId === memberId)?.choice ?? null,
      a: p.votes.filter(v => v.choice === 'a').map(v => v.memberName),
      b: p.votes.filter(v => v.choice === 'b').map(v => v.memberName),
    })),
  };
}

export async function vote(member: Member, pollId: string, choice: unknown) {
  if (choice !== 'a' && choice !== 'b') throw badRequest('请选择 A 或 B');
  const poll = await prisma.poll.findUnique({ where: { id: pollId } });
  if (!poll) throw notFound('没有这个投票');
  if (poll.status !== 'open') throw badRequest('投票已结束');
  const full = await prisma.member.findUniqueOrThrow({ where: { id: member.id }, ...MEMBER_WITH_CHARACTERS });
  const memberName = gameName(full);
  await prisma.pollVote.upsert({
    where: { pollId_memberId: { pollId, memberId: member.id } },
    create: { pollId, memberId: member.id, memberName, choice },
    update: { choice, memberName, votedAt: new Date() },
  });
}

export async function createPoll(actor: Actor, body: { title?: unknown; optionA?: unknown; optionB?: unknown }) {
  const poll = await prisma.poll.create({
    data: {
      title: str(body.title, '标题', { max: 200 }),
      optionA: str(body.optionA, '选项 A', { max: 100 }),
      optionB: str(body.optionB, '选项 B', { max: 100 }),
      createdBy: actor.name,
    },
  });
  await audit(actor, 'poll.create', poll.id, { title: poll.title });
  return { id: poll.id };
}

export async function closePoll(actor: Actor, id: string) {
  const poll = await prisma.poll.findUnique({ where: { id } });
  if (!poll) throw notFound('没有这个投票');
  await prisma.poll.update({ where: { id }, data: { status: 'closed', closedAt: new Date() } });
  await audit(actor, 'poll.close', id, { title: poll.title });
}

export async function deletePoll(actor: Actor, id: string) {
  const poll = await prisma.poll.findUnique({ where: { id } });
  if (!poll) throw notFound('没有这个投票');
  await prisma.poll.delete({ where: { id } });
  await audit(actor, 'poll.delete', id, { title: poll.title });
}
