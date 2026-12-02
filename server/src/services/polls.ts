import type { Member, Poll, PollPost, PollVote } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound, str } from '../http';
import { discordApi, discordButtons, discordEdit, discordSend } from '../bot/discordRest';
import { kmdEscape, kookApi, kookCard, kookEdit, kookSend } from '../bot/kookRest';
import type { BotPlatform, ButtonClick } from '../bot/events';
import type { Lang } from '../lib/lang';
import { audit, type Actor } from './audit';
import { channelLang, clickerLang, type Texts } from './botLang';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';

/**
 * 投票：支持 2–10 个选项、单选 / 多选（可设上限）、可选匿名投票、可选自动截止时间，并支持发到 DC / KOOK 频道直接点按钮投票。
 * 兼容旧版 A / B 二选一数据（optionsJson 为空时读 optionA/optionB；choicesJson 为空时读 choice）。
 */

export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 10;
const OPTION_MAX_LEN = 100;
const TITLE_MAX_LEN = 200;
const MAX_DAYS_AHEAD = 90;
const LETTERS = 'ABCDEFGHIJ';

export const POLL_BTN_PREFIX = 'pl:v:';

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(x => String(x ?? '').trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function pollOptions(poll: Pick<Poll, 'optionsJson' | 'optionA' | 'optionB'>): string[] {
  const arr = parseStringArray(poll.optionsJson);
  if (arr.length >= POLL_MIN_OPTIONS) return arr;
  return [poll.optionA, poll.optionB].map(s => s.trim()).filter(Boolean);
}

export function voteChoices(v: Pick<PollVote, 'choicesJson' | 'choice'>, optionCount: number): number[] {
  if (v.choicesJson) {
    try {
      const parsed = JSON.parse(v.choicesJson);
      if (Array.isArray(parsed)) {
        const list = [...new Set(parsed.map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < optionCount))];
        if (list.length) return list;
      }
    } catch {
      /* ignore */
    }
  }
  if (v.choice === 'a') return optionCount > 0 ? [0] : [];
  if (v.choice === 'b') return optionCount > 1 ? [1] : [];
  const idx = Number(v.choice);
  return Number.isInteger(idx) && idx >= 0 && idx < optionCount ? [idx] : [];
}

function serializePoll(p: Poll & { votes: PollVote[]; posts?: PollPost[] }, viewerMemberId?: string) {
  const options = pollOptions(p);
  const counts = Array.from({ length: options.length }, () => 0);
  const voters: string[][] = Array.from({ length: options.length }, () => []);
  let myChoices: number[] = [];

  for (const v of p.votes) {
    const chosen = voteChoices(v, options.length);
    if (viewerMemberId && v.memberId === viewerMemberId) myChoices = chosen;
    for (const idx of chosen) {
      counts[idx] += 1;
      if (!p.anonymous) voters[idx].push(v.memberName);
    }
  }

  const results = options.map((_, i) => ({ count: counts[i], voters: voters[i] }));
  const myChoice: 'a' | 'b' | null = myChoices.length === 1 ? (myChoices[0] === 0 ? 'a' : myChoices[0] === 1 ? 'b' : null) : null;

  return {
    id: p.id,
    title: p.title,
    options,
    optionA: options[0] ?? '',
    optionB: options[1] ?? '',
    multiSelect: p.multiSelect,
    maxChoices: p.multiSelect ? p.maxChoices : 1,
    anonymous: p.anonymous,
    endsAt: p.endsAt,
    status: p.status as 'open' | 'closed',
    createdBy: p.createdBy,
    createdAt: p.createdAt,
    closedAt: p.closedAt,
    posts: (p.posts ?? []).map(post => ({ platform: post.platform, channelId: post.channelId })),
    totalVoters: p.votes.length,
    myChoices,
    myChoice,
    results,
    a: voters[0] ?? [],
    b: voters[1] ?? [],
  };
}

/* ------------------------------ DC / KOOK 卡片 ------------------------------ */

const T = {
  open: { zh: '🟢 投票中', en: '🟢 Open', ko: '🟢 투표 중' },
  closed: { zh: '🔒 已结束', en: '🔒 Closed', ko: '🔒 종료' },
  single: { zh: '单选', en: 'Single choice', ko: '단일 선택' },
  multi: { zh: '多选（最多 {0} 项）', en: 'Multi (up to {0})', ko: '복수 선택 (최대 {0}개)' },
  anon: { zh: '匿名', en: 'Anonymous', ko: '익명' },
  ends: { zh: '截止', en: 'Ends', ko: '마감' },
  voters: { zh: '👥 **{0}** 人已投', en: '👥 **{0}** voter(s)', ko: '👥 **{0}**명 참여' },
} satisfies Record<string, Texts>;

const bar = (count: number, total: number) => {
  const n = total ? Math.round((count / total) * 8) : 0;
  return '▰'.repeat(n) + '▱'.repeat(8 - n);
};

const unix = (date: Date) => Math.floor(date.getTime() / 1000);

function discordPollCard(p: ReturnType<typeof serializePoll>, lang: Lang) {
  const open = p.status === 'open';
  const tags = [
    open ? T.open[lang] : T.closed[lang],
    p.multiSelect ? T.multi[lang].replace('{0}', String(p.maxChoices)) : T.single[lang],
    ...(p.anonymous ? [T.anon[lang]] : []),
  ];
  const totalSelections = p.results.reduce((s, r) => s + r.count, 0);
  const denom = p.multiSelect ? p.totalVoters || 1 : totalSelections || 1;
  const lines = [
    tags.join(' · '),
    ...(open && p.endsAt ? [`⏰ ${T.ends[lang]} <t:${unix(p.endsAt)}:R>`] : []),
    '',
    ...p.options.map((opt, i) => {
      const c = p.results[i]?.count ?? 0;
      const pct = (p.multiSelect ? p.totalVoters : totalSelections) ? Math.round((c / denom) * 100) : 0;
      return `**${LETTERS[i]}.** ${opt}\n\`${bar(c, denom)}\` **${c}** (${pct}%)`;
    }),
    '',
    T.voters[lang].replace('{0}', String(p.totalVoters)),
  ];
  const buttons = p.options.map((opt, i) => ({
    customId: `${POLL_BTN_PREFIX}${p.id}:${i}`,
    label: `${LETTERS[i]}. ${opt}`.slice(0, 80),
    style: (i === 0 ? 1 : 2) as 1 | 2,
    disabled: !open,
  }));
  return {
    embeds: [{ title: `🗳️ ${p.title}`.slice(0, 256), description: lines.join('\n'), color: open ? 0xe0a33a : 0x64748b }],
    components: discordButtons(buttons),
  };
}

function kookPollCard(p: ReturnType<typeof serializePoll>, lang: Lang) {
  const open = p.status === 'open';
  const tags = [
    open ? T.open[lang] : T.closed[lang],
    p.multiSelect ? T.multi[lang].replace('{0}', String(p.maxChoices)) : T.single[lang],
    ...(p.anonymous ? [T.anon[lang]] : []),
  ];
  const totalSelections = p.results.reduce((s, r) => s + r.count, 0);
  const denom = p.multiSelect ? p.totalVoters || 1 : totalSelections || 1;
  const optionLines = p.options.map((opt, i) => {
    const c = p.results[i]?.count ?? 0;
    const pct = (p.multiSelect ? p.totalVoters : totalSelections) ? Math.round((c / denom) * 100) : 0;
    return `**${LETTERS[i]}.** ${kmdEscape(opt)}\n\`${bar(c, denom)}\` **${c}** (${pct}%)`;
  });
  const modules: unknown[] = [
    { type: 'header', text: { type: 'plain-text', content: `🗳️ ${p.title}`.slice(0, 100) } },
    { type: 'section', text: { type: 'kmarkdown', content: `${tags.join(' · ')}\n${T.voters[lang].replace('{0}', String(p.totalVoters))}` } },
    ...(open && p.endsAt ? [{ type: 'countdown', mode: 'day', endTime: p.endsAt.getTime() }] : []),
    { type: 'section', text: { type: 'kmarkdown', content: optionLines.join('\n') } },
  ];
  if (open) {
    for (let i = 0; i < p.options.length; i += 4) {
      modules.push({
        type: 'action-group',
        elements: p.options.slice(i, i + 4).map((opt, offset) => {
          const idx = i + offset;
          return {
            type: 'button',
            theme: idx === 0 ? 'primary' : 'secondary',
            value: `${POLL_BTN_PREFIX}${p.id}:${idx}`,
            click: 'return-val',
            text: { type: 'plain-text', content: `${LETTERS[idx]}. ${opt}`.slice(0, 36) },
          };
        }),
      });
    }
  }
  return kookCard(modules, open ? 'warning' : 'secondary');
}

export async function refreshPollCards(pollId: string) {
  const poll = await prisma.poll.findUnique({ where: { id: pollId }, include: { votes: true, posts: true } });
  if (!poll || !poll.posts.length) return;
  const view = serializePoll(poll);
  for (const post of poll.posts) {
    try {
      const lang = await channelLang(post.platform as BotPlatform);
      if (post.platform === 'discord') await discordEdit(post.channelId, post.messageId, discordPollCard(view, lang));
      else await kookEdit(post.messageId, kookPollCard(view, lang));
    } catch (error) {
      console.warn(`[poll] 更新 ${post.platform} 卡片失败:`, (error as Error).message);
    }
  }
}

const pendingRefresh = new Map<string, NodeJS.Timeout>();
function refreshPollSoon(pollId: string) {
  if (pendingRefresh.has(pollId)) return;
  const timer = setTimeout(() => {
    pendingRefresh.delete(pollId);
    void refreshPollCards(pollId).catch(error => console.warn('[poll] 刷新卡片失败:', (error as Error).message));
  }, 8_000);
  timer.unref?.();
  pendingRefresh.set(pollId, timer);
}

function cancelPendingRefresh(pollId: string) {
  const timer = pendingRefresh.get(pollId);
  if (timer) clearTimeout(timer);
  pendingRefresh.delete(pollId);
}

/* ------------------------------ 自动截止 ------------------------------ */

/**
 * 到截止时间的投票改成已结束。频道卡片放到后台刷新，不让成员打开页面 / 点按钮时等 DC、KOOK 接口
 * （Discord 按钮交互要 3 秒内回复）。
 */
export async function closeDuePolls(now = new Date()) {
  const due = await prisma.poll.findMany({ where: { status: 'open', endsAt: { lte: now } }, select: { id: true } });
  let closed = 0;
  for (const p of due) {
    const { count } = await prisma.poll.updateMany({ where: { id: p.id, status: 'open' }, data: { status: 'closed', closedAt: now } });
    if (count) {
      closed += 1;
      cancelPendingRefresh(p.id);
      void refreshPollCards(p.id).catch(error => console.warn('[poll] 刷新卡片失败:', (error as Error).message));
    }
  }
  return { closed };
}

/* ------------------------------ 成员查询 & 投票 ------------------------------ */

export async function listPolls(memberId: string) {
  await closeDuePolls();
  const polls = await prisma.poll.findMany({
    include: { votes: { orderBy: { votedAt: 'asc' } }, posts: true },
    orderBy: [{ status: 'desc' }, { createdAt: 'desc' }],
    take: 50,
  });
  return { polls: polls.map(p => serializePoll(p, memberId)) };
}

function normalizeChoicesInput(input: unknown, optionCount: number, multiSelect: boolean, maxChoices: number): number[] {
  let rawList: unknown[];
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as { choice?: unknown; choices?: unknown };
    if (Array.isArray(obj.choices)) rawList = obj.choices;
    else if (obj.choice !== undefined) rawList = [obj.choice];
    else rawList = [];
  } else {
    rawList = Array.isArray(input) ? input : [input];
  }

  const parsed: number[] = [];
  for (const item of rawList) {
    if (item === 'a') parsed.push(0);
    else if (item === 'b') parsed.push(1);
    else {
      const n = Number(item);
      if (!Number.isInteger(n) || n < 0 || n >= optionCount) throw badRequest('投票选项不对');
      parsed.push(n);
    }
  }
  const unique = [...new Set(parsed)].filter(n => n >= 0 && n < optionCount);
  if (!unique.length) throw badRequest('请至少选一个选项');
  if (!multiSelect && unique.length > 1) throw badRequest('这个投票只能单选');
  if (multiSelect && unique.length > maxChoices) throw badRequest(`最多只能选 ${maxChoices} 项`);
  return unique;
}

export async function vote(member: Member, pollId: string, input: unknown) {
  await closeDuePolls();
  const poll = await prisma.poll.findUnique({ where: { id: pollId } });
  if (!poll) throw notFound('没有这个投票');
  if (poll.status !== 'open' || (poll.endsAt && poll.endsAt <= new Date())) throw badRequest('投票已结束');

  const options = pollOptions(poll);
  const choices = normalizeChoicesInput(input, options.length, poll.multiSelect, poll.maxChoices);
  const full = await prisma.member.findUniqueOrThrow({ where: { id: member.id }, ...MEMBER_WITH_CHARACTERS });
  const memberName = gameName(full);
  const legacyChoice = choices[0] === 0 ? 'a' : choices[0] === 1 ? 'b' : String(choices[0]);

  await withVoteLock(`${pollId}:${member.id}`, () =>
    prisma.pollVote.upsert({
      where: { pollId_memberId: { pollId, memberId: member.id } },
      create: { pollId, memberId: member.id, memberName, choice: legacyChoice, choicesJson: JSON.stringify(choices) },
      update: { choice: legacyChoice, choicesJson: JSON.stringify(choices), memberName, votedAt: new Date() },
    })
  );
  refreshPollSoon(pollId);
}

/* ------------------------------ 机器人按钮 ------------------------------ */

const REPLY = {
  notMember: {
    zh: '请先登录一次补装网站并完成账号绑定，再来这里点按钮投票。',
    en: 'Please log in to the regear site first before voting here.',
    ko: '먼저 리기어 사이트에 로그인한 뒤 여기에서 투표해 주세요.',
  },
  notFound: { zh: '没有这个投票。', en: 'Poll not found.', ko: '투표를 찾을 수 없습니다.' },
  closed: { zh: '投票已经结束了。', en: 'This poll has ended.', ko: '이 투표는 종료되었습니다.' },
  cleared: { zh: '已取消你的投票。', en: 'Your vote has been cleared.', ko: '투표가 취소되었습니다.' },
  tooMany: { zh: '最多只能选 {0} 项。', en: 'You can pick at most {0} options.', ko: '최대 {0}개까지 선택할 수 있습니다.' },
  voted: { zh: '已记录你的投票：{0}', en: 'Vote recorded: {0}', ko: '투표가 기록되었습니다: {0}' },
} satisfies Record<string, Texts>;

/** 同一个人对同一个投票的写入排队处理（多选按钮是读改写，连点会互相覆盖）；单进程部署，内存锁就够 */
const voteLocks = new Map<string, Promise<unknown>>();
function withVoteLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const prev = voteLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  voteLocks.set(key, next);
  void next
    .catch(() => undefined)
    .finally(() => {
      if (voteLocks.get(key) === next) voteLocks.delete(key);
    });
  return next;
}

type ButtonOutcome = { kind: 'cleared' } | { kind: 'tooMany' } | { kind: 'voted'; choices: number[] };

export async function handlePollButton(click: ButtonClick) {
  if (!click.value.startsWith(POLL_BTN_PREFIX)) return;
  const rest = click.value.slice(POLL_BTN_PREFIX.length);
  const parts = rest.split(':');
  const pollId = parts[0];
  const index = Number(parts[1]);
  const lang = await clickerLang(click);

  const member = await prisma.member.findFirst({
    where: click.platform === 'discord' ? { discordId: click.userId } : { kookId: click.userId },
    include: { characters: { orderBy: [{ inGuild: 'desc' }, { boundAt: 'asc' }] } },
  });
  if (!member || (!member.isMember && !member.isAdmin)) {
    return click.reply(REPLY.notMember[lang]);
  }

  await closeDuePolls();
  const poll = await prisma.poll.findUnique({ where: { id: pollId } });
  if (!poll) return click.reply(REPLY.notFound[lang]);
  if (poll.status !== 'open') return click.reply(REPLY.closed[lang]);

  const options = pollOptions(poll);
  if (!Number.isInteger(index) || index < 0 || index >= options.length) return click.reply(REPLY.notFound[lang]);

  const memberName = gameName(member);
  // 读当前选择 → 算新选择 → 写入，整段排队，避免连点两个按钮时后一次覆盖前一次
  const outcome = await withVoteLock<ButtonOutcome>(`${pollId}:${member.id}`, async () => {
    let nextChoices: number[];
    if (!poll.multiSelect) {
      nextChoices = [index];
    } else {
      const existing = await prisma.pollVote.findUnique({ where: { pollId_memberId: { pollId, memberId: member.id } } });
      const current = existing ? voteChoices(existing, options.length) : [];
      if (current.includes(index)) {
        nextChoices = current.filter(i => i !== index);
        if (nextChoices.length === 0) {
          await prisma.pollVote.deleteMany({ where: { pollId, memberId: member.id } });
          return { kind: 'cleared' };
        }
      } else {
        if (current.length >= poll.maxChoices) return { kind: 'tooMany' };
        nextChoices = [...current, index].sort((a, b) => a - b);
      }
    }
    const legacyChoice = nextChoices[0] === 0 ? 'a' : nextChoices[0] === 1 ? 'b' : String(nextChoices[0]);
    await prisma.pollVote.upsert({
      where: { pollId_memberId: { pollId, memberId: member.id } },
      create: { pollId, memberId: member.id, memberName, choice: legacyChoice, choicesJson: JSON.stringify(nextChoices) },
      update: { choice: legacyChoice, choicesJson: JSON.stringify(nextChoices), memberName, votedAt: new Date() },
    });
    return { kind: 'voted', choices: nextChoices };
  });

  if (outcome.kind === 'tooMany') return click.reply(REPLY.tooMany[lang].replace('{0}', String(poll.maxChoices)));
  refreshPollSoon(pollId);
  if (outcome.kind === 'cleared') return click.reply(REPLY.cleared[lang]);
  const labels = outcome.choices.map(i => `${LETTERS[i]}. ${options[i]}`).join(lang === 'zh' ? '、' : ', ');
  return click.reply(REPLY.voted[lang].replace('{0}', labels));
}

/* ------------------------------ 管理 ------------------------------ */

export interface CreatePollInput {
  title?: unknown;
  options?: unknown;
  optionA?: unknown;
  optionB?: unknown;
  multiSelect?: unknown;
  maxChoices?: unknown;
  anonymous?: unknown;
  endsAt?: unknown;
  discordChannelId?: unknown;
  kookChannelId?: unknown;
}

export async function createPoll(actor: Actor, body: CreatePollInput) {
  const title = str(body.title, '标题', { max: TITLE_MAX_LEN });
  const rawOptions = Array.isArray(body.options) ? body.options : [body.optionA, body.optionB];
  const options = rawOptions.map(o => String(o ?? '').trim()).filter(Boolean);
  if (options.length < POLL_MIN_OPTIONS) throw badRequest(`至少要填 ${POLL_MIN_OPTIONS} 个选项`);
  if (options.length > POLL_MAX_OPTIONS) throw badRequest(`最多 ${POLL_MAX_OPTIONS} 个选项`);
  for (const o of options) if (o.length > OPTION_MAX_LEN) throw badRequest(`选项最多 ${OPTION_MAX_LEN} 字`);
  if (new Set(options).size !== options.length) throw badRequest('选项不能重复');

  const multiSelect = body.multiSelect === true;
  let maxChoices = 1;
  if (multiSelect) {
    const rawMax = body.maxChoices !== undefined && body.maxChoices !== '' ? Number(body.maxChoices) : options.length;
    if (!Number.isInteger(rawMax) || rawMax < 2 || rawMax > options.length) {
      throw badRequest(`最多可选数必须在 2-${options.length} 之间`);
    }
    maxChoices = rawMax;
  }

  const anonymous = body.anonymous === true;
  let endsAt: Date | null = null;
  if (body.endsAt !== undefined && body.endsAt !== null && String(body.endsAt).trim() !== '') {
    const parsed = new Date(String(body.endsAt));
    if (Number.isNaN(parsed.getTime())) throw badRequest('截止时间格式不对');
    if (parsed.getTime() <= Date.now() + 60_000) throw badRequest('截止时间必须至少在 1 分钟以后');
    if (parsed.getTime() > Date.now() + MAX_DAYS_AHEAD * 86400_000) throw badRequest(`截止时间最多 ${MAX_DAYS_AHEAD} 天以内`);
    endsAt = parsed;
  }

  const dcId = typeof body.discordChannelId === 'string' ? body.discordChannelId.trim() : '';
  const kkId = typeof body.kookChannelId === 'string' ? body.kookChannelId.trim() : '';
  if (dcId && !/^\d{15,25}$/.test(dcId)) throw badRequest('Discord 频道 ID 格式不对');
  if (kkId && !/^\d{5,25}$/.test(kkId)) throw badRequest('KOOK 频道 ID 格式不对');

  const poll = await prisma.poll.create({
    data: {
      title,
      optionA: options[0],
      optionB: options[1],
      optionsJson: JSON.stringify(options),
      multiSelect,
      maxChoices,
      anonymous,
      endsAt,
      createdBy: actor.name,
    },
    include: { votes: true, posts: true },
  });

  const view = serializePoll(poll);
  const warnings: string[] = [];
  if (dcId) {
    try {
      const msg = await discordSend(dcId, discordPollCard(view, await channelLang('discord')));
      await prisma.pollPost.create({ data: { pollId: poll.id, platform: 'discord', channelId: dcId, messageId: msg.id } });
    } catch (error) {
      warnings.push(`Discord: ${(error as Error).message}`);
    }
  }
  if (kkId) {
    try {
      const msgId = await kookSend(kkId, 10, kookPollCard(view, await channelLang('kook')));
      await prisma.pollPost.create({ data: { pollId: poll.id, platform: 'kook', channelId: kkId, messageId: msgId } });
    } catch (error) {
      warnings.push(`KOOK: ${(error as Error).message}`);
    }
  }

  await audit(actor, 'poll.create', poll.id, { title: poll.title, options: options.length, multiSelect, anonymous });
  return { id: poll.id, warnings };
}

export async function closePoll(actor: Actor, id: string) {
  const poll = await prisma.poll.findUnique({ where: { id } });
  if (!poll) throw notFound('没有这个投票');
  await prisma.poll.update({ where: { id }, data: { status: 'closed', closedAt: new Date() } });
  cancelPendingRefresh(id);
  await refreshPollCards(id);
  await audit(actor, 'poll.close', id, { title: poll.title });
}

export async function deletePoll(actor: Actor, id: string) {
  const poll = await prisma.poll.findUnique({ where: { id } });
  if (!poll) throw notFound('没有这个投票');
  cancelPendingRefresh(id);
  const posts = await prisma.pollPost.findMany({ where: { pollId: id } });
  await prisma.poll.delete({ where: { id } });
  await audit(actor, 'poll.delete', id, { title: poll.title });
  // 频道里的卡片一起删掉，免得还能点按钮（后台删，失败只记日志）
  for (const post of posts) {
    const remove =
      post.platform === 'discord'
        ? discordApi('DELETE', `/channels/${post.channelId}/messages/${post.messageId}`)
        : kookApi('POST', '/api/v3/message/delete', { msg_id: post.messageId });
    void remove.catch(error => console.warn(`[poll] 删除 ${post.platform} 卡片失败:`, (error as Error).message));
  }
}

export async function lastPollChannels() {
  const [dc, kk] = await Promise.all([
    prisma.pollPost.findFirst({ where: { platform: 'discord' }, orderBy: { id: 'desc' }, select: { channelId: true } }),
    prisma.pollPost.findFirst({ where: { platform: 'kook' }, orderBy: { id: 'desc' }, select: { channelId: true } }),
  ]);
  return { discordChannelId: dc?.channelId ?? '', kookChannelId: kk?.channelId ?? '' };
}
