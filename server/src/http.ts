import type { NextFunction, Request, Response, RequestHandler } from 'express';
import { UserFacingError } from './lib/errors';
import { langOf } from './lib/lang';
import { translateError } from './lib/i18nErrors';

/** 带 HTTP 状态码的业务错误，message 会原样返回给前端 */
export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const badRequest = (message: string) => new HttpError(400, message);
export const notFound = (message = '找不到') => new HttpError(404, message);
export const forbidden = (message = '没有权限') => new HttpError(403, message);

/** 让 async 路由的异常走到统一的错误处理 */
export function route(handler: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res))
      .then(result => {
        if (result !== undefined && !res.headersSent) res.json(result);
      })
      .catch(next);
  };
}

export function errorHandler(error: unknown, req: Request, res: Response, _next: NextFunction): void {
  const lang = langOf(req);
  if (error instanceof HttpError) {
    res.status(error.status).json({ error: translateError(error.message, lang) });
    return;
  }
  if (error instanceof UserFacingError) {
    res.status(400).json({ error: translateError(error.message, lang) });
    return;
  }
  // multer：文件超过上限 / 文件太多
  if (error instanceof Error && error.name === 'MulterError') {
    res.status(400).json({ error: translateError((error as Error & { code?: string }).code === 'LIMIT_FILE_SIZE' ? '上传的文件太大' : '上传的文件不对', lang) });
    return;
  }
  console.error('[api] 未处理的错误:', error);
  res.status(500).json({ error: translateError('服务器内部错误', lang) });
}

/* ------------------------------ 参数读取 ------------------------------ */

export function str(value: unknown, name: string, options: { max?: number; optional?: boolean } = {}): string {
  if (value === undefined || value === null || value === '') {
    if (options.optional) return '';
    throw badRequest(`缺少 ${name}`);
  }
  if (typeof value !== 'string') throw badRequest(`${name} 格式不对`);
  const trimmed = value.trim();
  // 只有空格也算没填
  if (!trimmed) {
    if (options.optional) return '';
    throw badRequest(`缺少 ${name}`);
  }
  if (options.max && trimmed.length > options.max) throw badRequest(`${name} 太长（最多 ${options.max} 字）`);
  return trimmed;
}

export function int(value: unknown, name: string, options: { min?: number; max?: number } = {}): number {
  // 没填不能当成 0
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) throw badRequest(`缺少 ${name}`);
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').replace(/[,\s]/g, ''));
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) throw badRequest(`${name} 必须是整数`);
  if (options.min !== undefined && parsed < options.min) throw badRequest(`${name} 不能小于 ${options.min}`);
  if (options.max !== undefined && parsed > options.max) throw badRequest(`${name} 不能大于 ${options.max}`);
  return parsed;
}

export function strArray(value: unknown, name: string, max = 500): string[] {
  if (!Array.isArray(value)) throw badRequest(`${name} 必须是数组`);
  if (value.length > max) throw badRequest(`${name} 一次最多 ${max} 个`);
  return value.map(item => {
    if (typeof item !== 'string' || !item.trim()) throw badRequest(`${name} 里有无效值`);
    return item.trim();
  });
}

/**
 * 解析 ?from=&to= 时间范围（ISO 或 7d/14d/30d/all 快捷值）。
 * range 也可以是「开始~结束」（ISO，任一边可空；赛季按钮就是这样传的），结束不含。
 */
export function parseRange(query: Record<string, unknown>): { from: Date | null; to: Date | null } {
  const range = typeof query.range === 'string' ? query.range : '';
  const match = /^(\d+)d$/.exec(range);
  if (match) return { from: new Date(Date.now() - Number(match[1]) * 86400_000), to: null };

  const parse = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw) return null;
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  if (range.includes('~')) {
    const [from, to] = range.split('~');
    const end = parse(to);
    // 各处都是 lte，结束是下个赛季的开始，往前退 1 毫秒
    return { from: parse(from), to: end ? new Date(end.getTime() - 1) : null };
  }
  return { from: parse(query.from), to: parse(query.to) };
}
