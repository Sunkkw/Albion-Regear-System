# Albion Regear System

Albion Online（亚服）公会 **Boar Army** 的补装 / 出勤 / BA币 管理网站，连同配套的 Discord 和 KOOK 机器人。

一个 Docker 容器跑完整套：Express API + Next.js 静态页面 + 后台同步任务 + 两个平台的机器人。

> **BA币** 是公会内部的补装 / 兑换额度（用来换饭票、参加拍卖、抵扣补装），不是游戏货币。

更新记录见 [RELEASES.md](RELEASES.md)。

---

## 目录

- [功能一览](#功能一览)
- [技术栈与目录结构](#技术栈与目录结构)
- [本地开发](#本地开发)
- [部署](#部署)
- [第一次配置](#第一次配置)
- [Discord / KOOK 应用设置](#discord--kook-应用设置)
- [环境变量](#环境变量)
- [后台任务](#后台任务)
- [多语言](#多语言)
- [核心规则速查](#核心规则速查)
- [测试](#测试)
- [需要注意的地方](#需要注意的地方)

---

## 功能一览

### 成员端

| 模块 | 说明 |
|---|---|
| 个人看板 | BA币余额、出勤分和排名、击杀 / 死亡、我的箱子、「要我处理的事」 |
| 我的死亡 / 补装申请 | 死亡记录自动同步；选「补装备」或「发BA币」+ 职责提交；申请时间线、驳回后可重提；超出等级上限的装备红框提示 |
| OCB 申报 | 超载破损申报，附截图 / 录像（浏览器压不了的格式服务器用 ffmpeg 转码） |
| 我的BA币 | 钱包流水（入账、扣款、兑现、拍卖、loot 扣款，全部可追溯） |
| 饭票 | 用 BA币 从饭票菜单（或整个物品目录）兑换物品，可撤回；管理批准后直接放进自己的箱子 |
| 出勤 | 提交出勤申请（CTA / 球 / 风 / 8.4 等类型）、球 / 风组队、出勤分数和赛季排名 |
| CTA 报名 | 网页 / DC / KOOK 卡片三处报名同一张表，实时刷新；自填场次可自选 pt 和位置；BS 专用链接 |
| 资源申报板 | 在黑区地图上报球 / 风 / 8.4 资源刷新时间（8.4 选棉花 / 木头 / 矿 / 皮，时间同时显示本地时间）；DC `/res`、KOOK 卡片也能报。报 8.4 / 金风的人附上截图，审核通过后加出勤分（默认 1 分） |
| 拍卖 | 公开加价或暗标，被超价 / 中标私信通知 |
| 查 loot | 被催交后能看到自己的未交记录，可留言申诉、上传截图；催交私信是带物品图标的卡片，直接点「已交回箱子 / 交易给谁 / 我死了 / 还在外面 / 其他说明」回复；Looter 可上传拾取日志 |
| 滞留在外的 loot | Looter 打完一场有东西留在外面（走私据点 / 别的城）搬不回来：登记哪场 CTA、哪张图、截图和估值，以后带回来了在那一条下面更新；不影响当天对账，表单有草稿不怕手滑 |
| 投票 / 抽奖 | 2–10 个选项、单选 / 多选、匿名、截止时间；抽奖在 DC / KOOK 点按钮参与 |
| 配装模板 / 战报 | 公会配装、近期战斗 |
| 需求反馈 | 分类 + 文字 + 截图，管理回复后收到通知 |
| 通知铃铛 | 机器人私信同时存一份站内消息，点了直达对应页面 |
| 账号与角色 | 绑定游戏角色、连接 Discord / KOOK、用户名密码、界面语言（中 / 英 / 韩） |

### 管理端

| 模块 | 说明 |
|---|---|
| 管理看板 | 待办、系统状态、图表、财务风控提醒（高补装低出勤、频繁 OCB、离会前大额兑现） |
| 补装审核 | 批量审核、逐件不补、调「阶.附魔」重新估价、一键降到上限、7.3 / 8.3 徽章、模板不一致提示、同价批量批准、常用驳回理由 |
| Cut-off | Pick List（按物品汇总）、Recipients、逐人发货、导出 |
| BA币 | 入账、手动加减、兑现，全部留痕；不能给自己加 |
| 饭票 | 菜单（分组、上限、暂停、自定义物品）、审批、发放、现场兑换、未领取退回并退款 |
| 成员 · 箱子 · 标签 | 箱子布局与自动分配、7.3 / 8.3 / Looter 等标签、手动「在会」 |
| 出勤 | 出勤申请审批、球 / 风组队、出勤类型与倍率、赛季、分数；「资源表 → 审核」给 8.4 / 金风申报人批出勤分（没截图、报得太晚、重复、超当天上限只提醒，给不给由管理定） |
| CTA | 阵容模板（可从 Google / 腾讯表格粘贴导入）、建场次、发布、拖拽排人、导出 Excel、战报核对、发分、战后复盘、日历 |
| 查 loot | Looter 日志去重（含日志重播）、公会箱子日志对账、催交卡片、按估值扣 BA币、多天合并导出未交表 |
| 滞留在外 | Looter 的滞留登记：一键「标滞留在外」/「标已带回」、留言和截图；「疑似已带回」页按之后贴的箱子日志比对登记人那天没交的物品；对账页那一行带滞留提示 |
| 成员统计 | 成员详情、击杀 / 死亡、出勤、补装开销 |
| 价格库 / 补装规则 | 同阶共价、手动价、市场价快照、虹吸统计 |
| 机器人 | 抽奖、Ticket、DC ⇄ KOOK 消息互通、DC 机器人自动化（见下） |
| 系统设置 | 服务器与身份组、出勤门槛、各功能开关、后台任务状态、审计日志 |

### 机器人

机器人和网站在**同一个进程**里跑（`BOT_ENABLED`，生产默认开、本地默认关）。

- **私信通知**：审核结果、饭票发放、被超价、loot 催交等，按成员选的语言发，带「打开网站」按钮直达对应页面。
- **loot 催交卡片**：DC / KOOK 私信里一张卡片（未交件数、估值、物品图标），按钮回复变成给管理的留言，不改对账；KOOK 没有弹窗，按完按钮直接打字回复。卡片发不出去时退回文字私信。
- **抽奖**：同一个抽奖同时发到 DC 和 KOOK，两边共用名单，到点自动开奖；可发 BA币奖品自动入账。
- **Ticket**（DC）：发布面板 → 成员开私密频道 → 归档时聊天记录存到后台。
- **消息互通**：DC 频道 ⇄ KOOK 频道，KOOK→DC 用 Webhook 显示发言人。
- **CTA 报名卡片**：每队一行进度，按钮选职责 → 武器 → 自动报位；发布 CTA 时可同步建 DC 原生活动。
- **斜杠命令**：`/me`（自己的余额、出勤、待处理事项、下一场 CTA）、`/res`（资源申报）、`/time`（时间计算器，`/time 3h20m`、`/time -2h`、`/time 3h +9`）。
- **DC 运营频道**：每 5 分钟原地刷新的待办看板、每日风控日报、CTA 开打后的「疑似本场战斗」候选（管理选择后才绑定）。
- **DC 身份组同步**：按游戏公会状态算出要上 / 撤的身份组，**全部要管理在网页上确认后才执行**。
- **拍卖展示卡片**、**loot 日志上传入口**、**语音在麦时长**（仅供管理参考，不计入出勤）。

---

## 技术栈与目录结构

- **后端**：Node.js 24、Express 4、Prisma 5 + SQLite、TypeScript；测试用 `node:test`
- **前端**：Next.js 15（静态导出）、React 19、Tailwind CSS 3；石墨 + 琥珀色主题，亮色 / 暗色
- **外部数据**：Albion 官方 Gameinfo API（死亡、战斗、公会名单）、AODP 市场价、ao-bin-dumps 物品目录
- **可选**：腾讯云 COS（旧截图搬迁、数据库每日备份）

```
server/
  prisma/schema.prisma   数据模型（SQLite）
  src/
    index.ts             入口：API、静态页面、定时器
    config.ts            环境变量
    lib/                 Albion API、估价、市场价快照、物品名、OCB 校验、OAuth、多语言错误信息
    services/            业务逻辑（claims / cutoff / points / cta / loot / auctions / mealTickets / attendance …）
    routes/              auth（Discord / KOOK / 账号注册 / 开发登录）、member（/api/*）、admin（/api/admin/*）
    bot/                 Discord Gateway、KOOK WebSocket、卡片与交互
    jobs/scheduler.ts    后台同步任务
  test/                  单测
web/
  app/(member)/          成员端页面
  app/(cta)/             CTA 分享链接页
  app/admin/             管理端页面
  lib/i18n-en.ts, i18n-ko.ts   英文 / 韩文翻译表（构建时由 build-i18n.mjs 拆成 public/i18n/*.json）
  lib/poll.ts            页面可见时才轮询的 hook
Dockerfile, docker-compose.yml   单容器部署
```

---

## 本地开发

需要 Node.js 24。

```bash
cd server && npm install && cp ../.env.example .env
```

把 `server/.env` 改成本地用的：

```
DATABASE_URL="file:./dev.db"
PUBLIC_URL=http://localhost:3000
DEV_LOGIN=1
```

启动后端（4000 端口）：

```bash
cd server && npx prisma db push && npm run dev
```

启动前端（3000 端口，`/api` 自动转发到 4000）：

```bash
cd web && npm install && npm run dev
```

打开 http://localhost:3000/login ，用「本地开发登录」进成员或管理员（只有 `DEV_LOGIN=1` 才有这个入口）。

只跑后端也行：`cd web && npm run build` 之后 Express 会托管 `web/out`，直接开 http://localhost:4000 。

> 本地默认 `BOT_ENABLED=0`。如果 `.env` 里填的是真实 Bot Token，**不要**在本地打开机器人，免得往正式服务器发消息。

---

## 部署

1. 复制 `.env.example` → `.env`，填好 `PUBLIC_URL`、`SESSION_SECRET`（`openssl rand -hex 32`）和 Discord / KOOK 应用信息。
2. 构建并启动：

   ```bash
   docker compose up -d --build
   ```

3. 容器只监听 `127.0.0.1:4000`，前面用 Caddy / Nginx 做 HTTPS 反代。
4. 所有数据都在 `./data`（`regear.db`、上传的截图、图标缓存），备份这个目录即可；配置了 COS 时每天还会自动备份数据库到存储桶。

容器启动时会自动 `prisma db push` 同步表结构（SQLite，单实例）。**同一个数据库只能跑一个实例**，否则后台任务和机器人会重复执行。

---

## 第一次配置

1. 在 `.env` 里填 `SUPER_ADMIN_DISCORD_IDS`（或 `SUPER_ADMIN_KOOK_IDS`）为你自己的用户 ID，用它登录。
2. 后台 → **服务器与身份组**：填 Discord / KOOK 服务器 ID、成员身份组、管理员身份组（成员身份组留空 = 在服务器里就算成员），以及 7.3 / 8.3、饭票分发、出勤统计等身份组。
3. 后台 → **系统设置**：自家公会、出勤类型与门槛、各功能开关（拍卖、出勤率等）。
4. 系统设置 → 后台同步 → **物品目录 → 立即运行**（第一次需要手动跑，韩文物品名也来自这里）。

之后其他人登录时按身份组自动判断是成员还是管理员（登录时 + 每 6 小时复查；DC 身份组变化实时刷新）。

---

## Discord / KOOK 应用设置

### Discord（Developer Portal）

- **OAuth2**：回调地址 `<PUBLIC_URL>/api/auth/discord/callback`，scope 只用 `identify`。
- **Bot**：
  - 勾上 **Message Content Intent**（消息互通、Ticket 聊天记录要用）。
  - 建议勾上 **Server Members Intent**（身份组变化实时刷新、DC 身份组同步；不勾会自动退回轮询模式）。
  - Bot 身份组需要：查看频道、发送消息、嵌入链接、附加文件、读取消息历史、管理频道、管理权限、管理 Webhook、管理身份组（身份组同步）、管理活动（CTA 原生活动）。

### Discord Activity（在语音频道里打开网站）

网站可以作为 Discord Activity 嵌在 Discord 客户端里打开（入口页 `/activity`）：**CTA 集结室**（报名表 × 语音频道里的人）、**抽奖开奖仪式**、**新人引导**。用的是上面同一个 Discord 应用：

1. Developer Portal → 应用 → **Activities → Settings**：打开 Enable Activities，按需勾选支持的平台（桌面 / iOS / Android）。
2. **Activities → URL Mappings**：Root Mapping `/` → `PUBLIC_URL` 的域名（不带 `https://`）。整个网站经 `<应用ID>.discordsays.com` 代理访问。
3. 开启 Activities 后 Discord 会自动建一个 Entry Point 命令（「Launch」）；成员在语音频道点 🚀（应用启动器）选这个应用就能打开。
4. 反代（Caddy / Nginx）**不要**加 `X-Frame-Options` 或限制 `frame-ancestors` 的 CSP，否则 iframe 打不开。

说明：

- Activity 里不用 Cookie：SDK 授权拿到 code → `POST /api/auth/activity` 换成会话 → 前端用 `Authorization: Bearer` 带上（只存在这个 iframe 的 sessionStorage 里）。权限判断和网站登录完全一样（要有成员身份组）。
- 集结室看「谁在语音里」读的是机器人的语音状态缓存，机器人没连上时只显示报名名单；只在设置里配置过的 DC 服务器生效。**语音在场只给指挥参考，不算出勤。**
- 「提醒没到的人」只有出勤统计权限（或管理员）能点，同一场 3 分钟一次，走站内消息 + DC 私信。
- 抽奖「现在开奖」用的是后台同一个开奖接口（只有管理员），中奖结果照常发到 DC / KOOK 频道。
- 带文件上传的页面（OCB、饭票、拍卖、反馈等）在 Activity 里用不了，到网站上操作。
- 不在 Discord 里时直接打开 `/activity` 是预览模式（用网站登录态），网址加 `?guild_id=…&channel_id=…` 可以模拟语音频道。

### KOOK（开发者中心）

- 机器人**连接模式选 WebSocket**。
- 只有 Bot Token 也能用：成员通过「账号注册」登录——填用户名、密码、KOOK 用户 ID，Bot 核对身份组后私信 6 位验证码。同一套验证码还用于忘记密码和给 Discord 账号连接 KOOK（同一个人的账号会合并）。
- 如果有 KOOK OAuth：填 `KOOK_CLIENT_ID/SECRET`，回调 `<PUBLIC_URL>/api/auth/kook/callback`，scope `get_user_info`，登录页会多一个「用 KOOK 登录」。

---

## 环境变量

完整说明见 [.env.example](.env.example)。

| 变量 | 必填 | 说明 |
|---|---|---|
| `PUBLIC_URL` | ✓ | 网站对外地址，OAuth 回调和私信链接都用它拼 |
| `SESSION_SECRET` | ✓ | 随机长字符串 |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` / `DISCORD_BOT_TOKEN` | ✓ | Discord 登录与机器人 |
| `KOOK_BOT_TOKEN` | ✓ | KOOK 查成员、私信验证码、机器人 |
| `KOOK_CLIENT_ID` / `KOOK_CLIENT_SECRET` | | KOOK OAuth（可选） |
| `SUPER_ADMIN_DISCORD_IDS` / `SUPER_ADMIN_KOOK_IDS` | | 不看身份组的超级管理员，逗号分隔 |
| `ALBION_GUILD_ID` | | 默认公会 ID，也可以在后台改 |
| `SYNC_ENABLED` | | `0` 关闭后台同步 |
| `BOT_ENABLED` | | 机器人开关，生产默认 `1`，本地默认 `0` |
| `DEV_LOGIN` | | `1` 开启本地免密登录，**生产绝对不要开** |
| `ICON_PREFETCH` | | `1` 每天自动预下载物品图标 |
| `COS_BUCKET` / `COS_REGION` / `COS_SECRET_ID` / `COS_SECRET_KEY` | | 腾讯云 COS，四项都填才启用 |
| `UPLOADS_LOCAL_DAYS` | | 截图本地保留天数（默认 15），更早的搬到 COS |
| `DISK_HIGH_PERCENT` / `DISK_TARGET_PERCENT` | | 磁盘用量到 85% 时提前搬迁，搬到 75% 以下 |
| `SLOW_REQUEST_MS` / `SLOW_QUERY_MS` | | 慢请求 / 慢查询日志门槛（默认 2000 / 500 毫秒） |

---

## 后台任务

都可以在「系统设置 → 后台同步」里立即运行、查看上次结果。

| 任务 | 频率 | 说明 |
|---|---|---|
| 死亡同步 | 5 分钟 | 每个已绑定、在会的角色拉最近死亡 |
| 战斗同步 | 5 分钟 | 按自家公会拉战斗，符合门槛的再拉详情，补齐 ZvZ 死亡 |
| 公会名单 | 6 小时 | 当前 / 历史成员，离会角色标记「已离会」 |
| 身份组 / 7.3·8.3 标签 | 6 小时 | 重新查所有人的 DC / KOOK 身份组 |
| 物品目录 | 7 天 | ao-bin-dumps `items.json`，中 / 英 / 韩物品名 |
| 市场价快照 | 每天 UTC 03:00 | AODP 全量快照，估价只读本地 |
| DC 运营频道 | 5 分钟 | 待办看板、疑似战斗、风控日报 |
| DC 身份组同步 | 6 小时 | 算出待管理确认的身份组变更 |
| 截图搬迁 / 磁盘检查 / 数据库备份 | 6 小时 / 30 分钟 / 每天 | 需要配置 COS |
| 清理过期会话和验证码 | 每天 | |
| 图标预下载 | 每天 | 默认关，`ICON_PREFETCH=1` 开启 |

另外每 30 秒检查一次：CTA 报名到点锁定、拍卖到点结算、资源报告过期、投票截止、抽奖开奖。

---

## 多语言

成员在「账号与角色 → 界面语言」切换 **中文 / English / 한국어**，选择记在账号上；机器人私信也跟着这个语言。

- 前端代码照旧写中文，用 `tr('中文', ...参数)` 包起来；翻译在 `web/lib/i18n-en.ts`、`web/lib/i18n-ko.ts`（键 = 中文原文）。
- 两张表**不打进 JS 包**：`npm run dev / build / typecheck` 前会自动跑 `web/build-i18n.mjs`，拆成 `web/public/i18n/en.<哈希>.json`、`ko.<哈希>.json`（韩文已合进英文兜底），英文 / 韩文用户打开时只拉自己那一份，中文用户不下载。生成的文件不进 git。
- **加 / 改中文文案时 en、ko 两张表要一起改**，`server/test/i18n.test.ts` 会检查两张表的键和占位符是否一致。缺翻译时英文退回中文，韩文先退英文再退中文。
- 后端错误信息按请求头 `X-Lang` 翻译（`server/src/lib/i18nErrors*.ts`）；物品名按语言给官方名字。
- 韩文游戏用语以官方 localization 为准，官方没有的用社区叫法（补装 = 리기어、约架 = 약속전、球 = 오브）。
- 导出的 CSV / Excel 仍然是中文。

---

## 核心规则速查

### 补装等级上限

等效阶 = 阶 + 附魔（8.1 / 7.2 / 6.3 都是「平 9」）。

| 成员标签 | 上限 |
|---|---|
| 无 | 平 9 |
| 7.3 Regear | 平 10 |
| 8.3 Regear | 平 11 |

- 披风：6.3 Regear 补平 7，7.3 / 8.3 Regear 补平 8。
- 超上限的装备在审核卡片和「我的死亡」里红框标出；审核时可逐件调等级，Cut-off 发调整后的装备。
- 配置了 7.3 / 8.3 身份组后标签按身份组自动同步。

### 出勤

- 出勤分、出勤率、看板统一按**成员自己已批准的出勤申请**计算；出勤率 = 已结束的、本人有位置的 CTA。
- 出勤类型可设倍率，DC / KOOK 身份组可设固定倍率（只在允许的类型生效）；支持赛季。

### 箱子

每人一个固定箱子（补装和饭票都放这里），编号如 `Boar Army A-07`。成员按所在公会分到对应的箱子组，「下一个空箱子」按区顺序、号从小到大自动分配。

### 价格库

只列平 8 及以上的装备、武器、副手（披风从平 7 开始），默认同阶共价，可单件关闭或手填价格。没有市场报价时用历史挂单价兜底。

---

## 测试

```bash
cd server && npm test
```

类型检查：

```bash
cd server && npm run typecheck
```

```bash
cd web && npm run typecheck
```

---

## 需要注意的地方

- **死亡来源**：官方 `GET /events?guildId=` 实测只返回本公会的击杀，所以死亡改为按已绑定角色拉 `/players/{id}/deaths`，ZvZ 的大量死亡由战斗详情补齐。结果是**只有绑定了角色的成员**才有死亡卡片。
- **出勤门槛**：默认「本公会 > 20 且整场 > 40」才算公会战斗，可在设置里调。
- **补装备比例**：「补装备」方式下比例只用于显示补装价值，实际发装备本身；「发BA币」方式下 BA币 = 审核后价值 × 比例。
- **单实例**：SQLite + 进程内队列（CTA 抢位、拍卖出价、钱包写入都在进程内排队），不支持多实例横向扩展。
- **缓存**：CTA 报名表人人一样的部分按「场次 + 版本号 + 语言」缓存（配装模板 / 物品名改了最多 30 秒生效；管理视图不缓存）；查 loot 的只读页面复用当天的对账结果（管理改动后立即更新，其余变化未截止 2 分钟、已截止 30 分钟刷新）。
- **别在主线程做重活**：每天备份的完整性检查在 worker 线程里跑、打包用 `nice 19`；以前在主线程跑会让全站卡 6–14 秒。
- **轮询**：通知、管理待办、拍卖等定时刷新用 `useVisiblePoll`，标签页在后台就停。
- **排查卡顿**：`docker logs boar-regear` 里搜 `[slow-request]`（超过 2 秒的请求）、`[slow-query]`（超过 0.5 秒的 SQL，不含参数）、`[slow-loop]`（主线程一分钟内卡住超过 1 秒）。
- **机器人权限不足**时功能会降级而不是报错，后台「机器人」页面顶上有连接状态和缺少的权限提示。
