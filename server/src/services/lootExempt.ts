/**
 * 查 loot 的隐藏豁免名单（角色名，不区分大小写）。
 *
 * 这些人的拾取 / 存入完全不参与对账：不出现在结果里、不发催交、不扣币、不影响补装。
 * 名单只放在服务器的 .env 里（`LOOT_EXEMPT_NAMES=名字1,名字2`，不进 git），
 * 网站上不显示、也没有接口能读到。改完要重建容器（docker compose up -d）才生效。
 */
export const lootExemptSet = (): Set<string> =>
  new Set(
    (process.env.LOOT_EXEMPT_NAMES ?? '')
      .split(/[,\s]+/)
      .map(n => n.trim().toLowerCase())
      .filter(Boolean)
  );
