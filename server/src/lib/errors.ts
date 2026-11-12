/**
 * 消息可以直接给用户看的错误（价格 / 物品等底层库用）。
 * 只在“用户的输入本身不合法”时抛这个；其余异常（Prisma、网络、配置等）当内部错误处理，
 * 不把原始 message 返回给前端，避免泄露表结构和查询细节。
 */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}
