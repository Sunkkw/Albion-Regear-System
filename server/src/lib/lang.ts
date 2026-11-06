import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

/**
 * 界面语言（成员在「账号与角色」里切换）。前端每个请求带 `X-Lang`，
 * 这里放进请求作用域：物品名按这个语言给，错误信息在 errorHandler 里翻译成英文 / 韩文。
 */
export type Lang = 'zh' | 'en' | 'ko';
export const LANGS: readonly Lang[] = ['zh', 'en', 'ko'];

export function isLang(value: unknown): value is Lang {
  return (LANGS as readonly unknown[]).includes(value);
}

const storage = new AsyncLocalStorage<Lang>();

export function langOf(req: Request): Lang {
  const header = String(req.headers['x-lang'] ?? '').toLowerCase();
  if (isLang(header)) return header;
  return isLang(req.member?.language) ? req.member.language : 'zh';
}

export function langMiddleware(req: Request, _res: Response, next: NextFunction): void {
  storage.run(langOf(req), next);
}

/** 按指定语言跑（私信按成员的语言取物品名） */
export function withLang<T>(lang: Lang, fn: () => T): T {
  return storage.run(lang, fn);
}

/** 当前请求的语言（后台任务里没有请求 → 中文） */
export function currentLang(): Lang {
  return storage.getStore() ?? 'zh';
}
