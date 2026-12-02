import type { Member, Prisma } from '@prisma/client';
import prisma from '../db';
import { badRequest, notFound } from '../http';
import { currentLang } from '../lib/lang';
import { uploadUrl } from '../lib/uploads';
import { audit, type Actor } from './audit';
import { gameName, MEMBER_WITH_CHARACTERS } from './members';
import { inBackground, noticeFeedbackUpdated } from './notify';

/**
 * 需求反馈：成员选大分类 → 写具体问题 → 附截图（最多 3 张）。
 * 管理员在后台看反馈、改状态、写回复（成员能看到），大分类也在后台改。
 * 分类不删只关：关掉的分类成员选不到，旧反馈照常显示。
 */

export const FEEDBACK_STATUSES = ['open', 'doing', 'done', 'declined'] as const;
export const FEEDBACK_IMAGES_MAX = 3;
const CONTENT_MAX = 2000;
const REPLY_MAX = 1000;
const CATEGORY_MAX = 30;

const DEFAULT_CATEGORIES = [
  { name: '网站问题 / Bug', nameEn: 'Website bug', nameKo: '웹사이트 오류', hint: '在哪个页面、做了什么、看到了什么，最好附截图。' },
  { name: '补装', nameEn: 'Regear', nameKo: '리기어', hint: '' },
  { name: '饭票', nameEn: 'Meal tickets', nameKo: '식권', hint: '' },
  { name: '出勤 / 分数', nameEn: 'Attendance / points', nameKo: '출석 / 점수', hint: '' },
  { name: '功能建议', nameEn: 'Feature request', nameKo: '기능 제안', hint: '想要什么功能、用来做什么。' },
  { name: '其他', nameEn: 'Other', nameKo: '기타', hint: '' },
];

/** 第一次启动时放几个默认分类（之后全在后台改） */
export async function seedFeedbackCategories() {
  if (await prisma.feedbackCategory.count()) return;
  await prisma.feedbackCategory.createMany({ data: DEFAULT_CATEGORIES.map((c, i) => ({ ...c, sortOrder: i + 1 })) });
}

type CategoryRow = Prisma.FeedbackCategoryGetPayload<object>;

/** 当前语言的分类名（en / ko 没填退回中文） */
function localName(c: Pick<CategoryRow, 'name' | 'nameEn' | 'nameKo'>) {
  const lang = currentLang();
  if (lang === 'ko') return c.nameKo || c.nameEn || c.name;
  if (lang === 'en') return c.nameEn || c.name;
  return c.name;
}

const parseImages = (raw: string): string[] => {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

type FeedbackRow = Prisma.FeedbackGetPayload<{ include: { category: true; member: typeof MEMBER_WITH_CHARACTERS } }>;

function serialize(f: FeedbackRow) {
  return {
    id: f.id,
    memberId: f.memberId,
    memberName: gameName(f.member),
    categoryId: f.categoryId,
    categoryName: localName(f.category),
    content: f.content,
    images: parseImages(f.imagesJson).map(uploadUrl),
    status: f.status,
    reply: f.reply,
    handledBy: f.handledBy,
    handledAt: f.handledAt,
    createdAt: f.createdAt,
  };
}

/* ------------------------------ 成员 ------------------------------ */

export async function feedbackCategories() {
  const rows = await prisma.feedbackCategory.findMany({ where: { enabled: true }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] });
  return rows.map(c => ({ id: c.id, name: localName(c), hint: c.hint }));
}

export async function createFeedback(member: Member, input: { categoryId: unknown; content: unknown; imagePaths: string[] }) {
  const category = await prisma.feedbackCategory.findUnique({ where: { id: String(input.categoryId ?? '') } });
  if (!category || !category.enabled) throw badRequest('请选择分类');
  const content = String(input.content ?? '').trim();
  if (!content) throw badRequest('请写具体问题');
  if (content.length > CONTENT_MAX) throw badRequest(`具体问题最多 ${CONTENT_MAX} 字`);
  const feedback = await prisma.feedback.create({
    data: { memberId: member.id, categoryId: category.id, content, imagesJson: JSON.stringify(input.imagePaths) },
  });
  await audit({ id: member.id, name: member.displayName }, 'feedback.create', feedback.id, { category: category.name, images: input.imagePaths.length });
  return feedback;
}

export async function myFeedback(memberId: string) {
  const rows = await prisma.feedback.findMany({ where: { memberId }, include: { category: true, member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'desc' }, take: 100 });
  return { feedback: rows.map(serialize) };
}

/* ------------------------------ 管理 ------------------------------ */

export async function listFeedback(filters: { status?: string; categoryId?: string; q?: string }, page: number, pageSize: number) {
  const statuses = (filters.status ?? '').split(',').filter(s => (FEEDBACK_STATUSES as readonly string[]).includes(s));
  const where: Prisma.FeedbackWhereInput = {
    ...(statuses.length ? { status: { in: statuses } } : {}),
    ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
    ...(filters.q ? { OR: [{ content: { contains: filters.q } }, { member: { displayName: { contains: filters.q } } }] } : {}),
  };
  const [rows, total, grouped] = await Promise.all([
    prisma.feedback.findMany({ where, include: { category: true, member: MEMBER_WITH_CHARACTERS }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    prisma.feedback.count({ where }),
    prisma.feedback.groupBy({ by: ['status'], _count: true }),
  ]);
  const counts = Object.fromEntries(FEEDBACK_STATUSES.map(s => [s, grouped.find(g => g.status === s)?._count ?? 0]));
  return { feedback: rows.map(serialize), total, page, pageSize, counts };
}

export async function updateFeedback(actor: Actor, id: string, input: { status?: unknown; reply?: unknown }) {
  const feedback = await prisma.feedback.findUnique({ where: { id }, include: { category: true } });
  if (!feedback) throw notFound('没有这条反馈');
  const data: Prisma.FeedbackUpdateInput = { handledBy: actor.name, handledAt: new Date() };
  let nextStatus = feedback.status;
  let nextReply = feedback.reply;
  if (input.status !== undefined) {
    const status = String(input.status);
    if (!(FEEDBACK_STATUSES as readonly string[]).includes(status)) throw badRequest('状态不对');
    data.status = status;
    nextStatus = status;
  }
  if (input.reply !== undefined) {
    const reply = String(input.reply ?? '').trim();
    if (reply.length > REPLY_MAX) throw badRequest(`回复最多 ${REPLY_MAX} 字`);
    nextReply = reply || null;
    data.reply = nextReply;
  }
  await prisma.feedback.update({ where: { id }, data });
  await audit(actor, 'feedback.update', id, { status: data.status, reply: input.reply !== undefined ? data.reply : undefined });

  const replyAdded = Boolean(nextReply && nextReply !== feedback.reply);
  const statusFinished = nextStatus !== feedback.status && (nextStatus === 'done' || nextStatus === 'declined');
  if (replyAdded || statusFinished) {
    inBackground(() =>
      noticeFeedbackUpdated(feedback.memberId, {
        categoryZh: feedback.category.name,
        categoryEn: feedback.category.nameEn || feedback.category.name,
        categoryKo: feedback.category.nameKo || feedback.category.nameEn || feedback.category.name,
        status: nextStatus,
        reply: nextReply,
      })
    );
  }
}

export async function adminFeedbackCategories() {
  const rows = await prisma.feedbackCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], include: { _count: { select: { feedbacks: true } } } });
  return {
    categories: rows.map(c => ({ id: c.id, name: c.name, nameEn: c.nameEn, nameKo: c.nameKo, hint: c.hint, enabled: c.enabled, sortOrder: c.sortOrder, count: c._count.feedbacks })),
  };
}

function categoryFields(input: Record<string, unknown>) {
  const text = (value: unknown, label: string, max: number) => {
    const s = String(value ?? '').trim();
    if (s.length > max) throw badRequest(`${label}最多 ${max} 字`);
    return s;
  };
  const name = text(input.name, '分类名', CATEGORY_MAX);
  if (!name) throw badRequest('请填分类名');
  return {
    name,
    nameEn: text(input.nameEn, '英文名', CATEGORY_MAX * 2),
    nameKo: text(input.nameKo, '韩文名', CATEGORY_MAX),
    hint: text(input.hint, '提示', 200),
    enabled: input.enabled !== false,
  };
}

export async function createFeedbackCategory(actor: Actor, input: Record<string, unknown>) {
  if ((await prisma.feedbackCategory.count()) >= 50) throw badRequest('分类最多 50 个');
  const last = await prisma.feedbackCategory.aggregate({ _max: { sortOrder: true } });
  const category = await prisma.feedbackCategory.create({ data: { ...categoryFields(input), sortOrder: (last._max.sortOrder ?? 0) + 1 } });
  await audit(actor, 'feedback.category.create', null, { name: category.name });
  return { id: category.id };
}

export async function updateFeedbackCategory(actor: Actor, id: string, input: Record<string, unknown>) {
  if (!(await prisma.feedbackCategory.findUnique({ where: { id } }))) throw notFound('没有这个分类');
  const data = categoryFields(input);
  await prisma.feedbackCategory.update({ where: { id }, data });
  await audit(actor, 'feedback.category.update', null, data);
}

/** 没用过的分类直接删；用过的只能关掉（旧反馈还要显示分类名） */
export async function deleteFeedbackCategory(actor: Actor, id: string) {
  const category = await prisma.feedbackCategory.findUnique({ where: { id }, include: { _count: { select: { feedbacks: true } } } });
  if (!category) throw notFound('没有这个分类');
  if (category._count.feedbacks > 0) throw badRequest('这个分类下已经有反馈，不能删，可以关掉');
  await prisma.feedbackCategory.delete({ where: { id } });
  await audit(actor, 'feedback.category.delete', null, { name: category.name });
}

export async function reorderFeedbackCategories(actor: Actor, ids: string[]) {
  const rows = await prisma.feedbackCategory.findMany({ orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], select: { id: true } });
  const known = new Set(rows.map(r => r.id));
  const ordered = [...ids.filter(id => known.has(id)), ...rows.map(r => r.id).filter(id => !ids.includes(id))];
  await prisma.$transaction(ordered.map((id, i) => prisma.feedbackCategory.update({ where: { id }, data: { sortOrder: i + 1 } })));
  await audit(actor, 'feedback.category.reorder', null, { count: ordered.length });
}
