/**
 * 消息可以安全展示给 Discord 用户的错误。
 *
 * 领域层（economyService / lootboxService）只在“用户的操作本身不合法”时抛这个，
 * 其余异常（Prisma、网络、配置等）一律视为内部错误：只写日志，
 * 不把原始 message 渲染进 embed，避免泄露 schema 和查询细节。
 */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

/** 取用户可见的错误文案；非 UserFacingError 一律回退到通用文案。 */
export function toUserMessage(error: unknown, fallback: string): string {
  return error instanceof UserFacingError ? error.message : fallback;
}
