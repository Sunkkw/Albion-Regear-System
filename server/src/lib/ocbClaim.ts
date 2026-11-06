/**
 * 超载破损（OCB）手动申报 —— 从旧 bot 搬来的纯逻辑：输入校验 + 原文快照。
 *
 * 游戏里超载之后人没死、装备自己碎了 → 官方 killboard 没有任何记录，
 * 所以这条链路只有「成员自己选装备 + 上传截图 + 管理员核验」。
 * 旧版的 Discord 弹窗部分已删除；网页端由成员在物品目录里选装备，估价走同一套市场价。
 */

export const OCB_ITEMS_MAX = 20;
export const OCB_NOTE_MAX = 200;
export const OCB_EVIDENCE_MAX_BYTES = 8 * 1024 * 1024;
/** OCB 录像：浏览器里裁到 ≤30 秒、压成 WebM（约 1.5Mbps → 6MB 左右），12MB 是兜底 */
export const OCB_VIDEO_MAX_BYTES = 12 * 1024 * 1024;
/** 浏览器压不了（HEVC / GIF …）直接传原文件，服务器转码；原文件上限 */
export const OCB_VIDEO_RAW_MAX_BYTES = 150 * 1024 * 1024;
/** 录像最长几秒（和网页 CLIP_MAX_SECONDS 一致；服务器转码取最后这么长） */
export const OCB_VIDEO_MAX_SECONDS = 30;
export const MAX_INTEGER_AMOUNT = 2_000_000_000;

/* ------------------------------ 校验 ------------------------------ */

export type ClaimAmountError = 'empty' | 'invalid' | 'range';

/**
 * 解析成员填的金额。
 *
 * 口径和现有"改金额批准"弹窗完全一致（`regearInteraction.ts` 里那行）：
 * 允许 `425,962`、`425 962` 这类带分隔符的写法 —— 成员多半是从游戏里直接复制的。
 * 顺带把中文全角逗号/空格也吃掉（中文输入法下很容易打出来）。
 *
 * 上限用 `MAX_INTEGER_AMOUNT`：数据库列是 Prisma `Int`（32 位），
 * 越过它会在写入时抛底层错误，必须在入口挡住并给人话提示。
 */
export function parseClaimAmount(
  raw: string
): { ok: true; amount: number } | { ok: false; error: ClaimAmountError } {
  const cleaned = raw.replace(/[,\s，　]/g, '');
  if (!cleaned) return { ok: false, error: 'empty' };

  // 只收纯数字：小数、负数、带单位（"8.3m"）一律拒绝，
  // 猜"m 是百万"这种宽容会让成员以为机器人替他算了，结果口径对不上。
  if (!/^\d+$/.test(cleaned)) return { ok: false, error: 'invalid' };

  const amount = Number.parseInt(cleaned, 10);
  if (!Number.isSafeInteger(amount)) return { ok: false, error: 'range' };
  if (amount <= 0 || amount > MAX_INTEGER_AMOUNT) return { ok: false, error: 'range' };

  return { ok: true, amount };
}

export type ClaimTextError = 'items_empty' | 'items_too_long' | 'note_too_long';

/** 校验"碎什么"和备注这两段自由文本 */
export function validateClaimText(
  itemsText: string,
  note: string | null | undefined
): { ok: true; itemsText: string; note: string | null } | { ok: false; error: ClaimTextError } {
  const items = itemsText.trim();
  if (!items) return { ok: false, error: 'items_empty' };
  if (items.length > OCB_ITEMS_MAX) return { ok: false, error: 'items_too_long' };

  const trimmedNote = (note ?? '').trim();
  if (trimmedNote.length > OCB_NOTE_MAX) return { ok: false, error: 'note_too_long' };

  return { ok: true, itemsText: items, note: trimmedNote || null };
}

export type EvidenceError = 'too_large' | 'not_image';

const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];

/**
 * 校验截图附件。
 *
 * `contentType` 是 Discord 给的 MIME；有些客户端（尤其是手机端截图）会留空，
 * 这时退回按扩展名判断 —— 宁可放行一张判断不了的图让管理员自己看，
 * 也不要因为 MIME 缺失把正常截图挡在门外。
 */
export function checkEvidence(attachment: {
  size: number;
  contentType: string | null;
  name: string;
}): { ok: true } | { ok: false; error: EvidenceError } {
  if (attachment.size > OCB_EVIDENCE_MAX_BYTES) return { ok: false, error: 'too_large' };

  if (attachment.contentType) {
    if (!attachment.contentType.toLowerCase().startsWith('image/')) {
      return { ok: false, error: 'not_image' };
    }
    return { ok: true };
  }

  const lower = attachment.name.toLowerCase();
  if (!IMAGE_EXTENSIONS.some(extension => lower.endsWith(extension))) {
    return { ok: false, error: 'not_image' };
  }

  return { ok: true };
}

/* --------------------------- 原文快照 --------------------------- */

/**
 * 成员申报的原文快照，原样存进 `RegearRequest.claimedJson`。
 *
 * 存它的意义：这个链路**没有客观凭据**，将来出现争议（"他到底报了多少"）
 * 必须能翻出原话。审计要的是"他报了多少 / 我们估多少 / 实批多少"三者可比。
 */
export interface ClaimedSnapshot {
  itemsText: string;
  claimedPrice: number;
  note: string | null;
  evidenceName: string | null;
  submittedAt: string;
}

export function buildClaimedSnapshot(input: {
  itemsText: string;
  claimedPrice: number;
  note: string | null;
  evidenceName: string | null;
  now?: Date;
}): ClaimedSnapshot {
  return {
    itemsText: input.itemsText,
    claimedPrice: input.claimedPrice,
    note: input.note,
    evidenceName: input.evidenceName,
    submittedAt: (input.now ?? new Date()).toISOString(),
  };
}

/** 解析入库的原文快照。脏数据/老记录一律返回 null，绝不让渲染层崩。 */
export function parseClaimedSnapshot(raw: string | null | undefined): ClaimedSnapshot | null {
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<ClaimedSnapshot>;
    if (typeof parsed?.itemsText !== 'string') return null;

    return {
      itemsText: parsed.itemsText,
      claimedPrice: typeof parsed.claimedPrice === 'number' ? parsed.claimedPrice : 0,
      note: typeof parsed.note === 'string' ? parsed.note : null,
      evidenceName: typeof parsed.evidenceName === 'string' ? parsed.evidenceName : null,
      submittedAt: typeof parsed.submittedAt === 'string' ? parsed.submittedAt : '',
    };
  } catch {
    return null;
  }
}
