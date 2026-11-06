/**
 * Albion 的三个服务器。三家各有自己的官方 API 主机和市场价数据源，绝不能互相顶替。
 * 本项目只用亚服（east = gameinfo-sgp），但保留类型以便复用旧 bot 的估价代码。
 */
export type AlbionRegion = 'west' | 'europe' | 'east';

export const ALL_REGIONS: readonly AlbionRegion[] = ['east', 'europe', 'west'];
