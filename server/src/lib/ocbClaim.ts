/**
 * 超载破损（OCB）手动申报的限制。
 *
 * 游戏里超载之后人没死、装备自己碎了 → 官方 killboard 没有任何记录，
 * 所以这条链路只有「成员自己选装备 + 上传录像 + 管理员核验」（逻辑在 services/claims.ts）。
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
