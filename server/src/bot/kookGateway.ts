import WebSocket from 'ws';
import { config } from '../config';
import { kookApi, kookReplyCard, kookSend, kookSendDirect } from './kookRest';
import { botStatus, dispatchButton, dispatchMessage, type BotHandlers, type ChatAttachment } from './events';

/**
 * KOOK WebSocket（https://developer.kookapp.cn/doc/websocket）：只用来「收」，发消息走 REST。
 *
 * 信令：s=1 hello（d.code=0 才算连上）· s=0 事件（带 sn）· s=2 我们发 ping（每 30 秒，带最新 sn）
 *       s=3 pong · s=5 要求重连（清空 sn 重新连）。
 * 断线就重新拿网关地址重连（1s → 2s → … 最多 60s）。断线期间的消息会丢，对抽奖/互通影响不大。
 */

interface KookSignal {
  s: number;
  d?: Record<string, unknown> & { code?: number };
  sn?: number;
}

export interface KookEvent {
  channel_type: string; // GROUP | PERSON | BROADCAST
  type: number; // 1 文字 2 图片 3 视频 4 文件 9 KMarkdown 10 卡片 255 系统
  target_id: string;
  author_id: string;
  content: string;
  msg_id: string;
  extra?: {
    type?: number | string;
    guild_id?: string;
    author?: { id: string; username?: string; nickname?: string; avatar?: string; bot?: boolean };
    kmarkdown?: { raw_content?: string };
    attachments?: { type?: string; url?: string; name?: string; size?: number; file_type?: string };
    body?: {
      msg_id?: string;
      user_id?: string;
      value?: string;
      target_id?: string;
      channel_type?: string;
      guild_id?: string;
      user_info?: { id?: string; username?: string; nickname?: string; avatar?: string };
    };
  };
}

/** 成员上下线 / 进出语音 / 表情回应之类：太多，不记日志 */
const NOISY_EVENTS = /^(guild_member_(online|offline)|joined_channel|exited_channel|(added|deleted)_reaction|private_(added|deleted)_reaction|user_updated|updated_message|deleted_message)$/;

let socket: WebSocket | null = null;
let stopped = false;
let sn = 0;
let selfId: string | null = null;
let pingTimer: NodeJS.Timeout | null = null;
let pongTimer: NodeJS.Timeout | null = null;
let retryDelay = 1000;

function clearTimers() {
  if (pingTimer) clearInterval(pingTimer);
  if (pongTimer) clearTimeout(pongTimer);
  pingTimer = pongTimer = null;
}

function scheduleReconnect(handlers: BotHandlers, reason: string) {
  clearTimers();
  botStatus.kook.connected = false;
  if (stopped) return;
  console.warn(`[bot:kook] 断开（${reason}），${retryDelay / 1000}s 后重连`);
  setTimeout(() => void connect(handlers), retryDelay);
  retryDelay = Math.min(60_000, retryDelay * 2);
}

type CardNode = { type?: string; content?: string; src?: string; title?: string; size?: number | string; text?: CardNode; elements?: CardNode[]; fields?: CardNode[]; accessory?: CardNode; modules?: CardNode[] };

/**
 * 卡片消息（type 10）→ 文字 + 附件。KOOK 客户端发「图片 + 文字」、甚至单发图片，都是卡片：
 *   section / header / context 里的 kmarkdown / plain-text = 文字；image（container / image-group / section 右边的配图）= 图片；
 *   file / video / audio 模块 = 文件。
 */
export function parseKookCard(content: string): { text: string; attachments: ChatAttachment[] } {
  let cards: CardNode[];
  try {
    const parsed = JSON.parse(content);
    cards = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return { text: '', attachments: [] };
  }
  const lines: string[] = [];
  const attachments: ChatAttachment[] = [];
  const walk = (node: CardNode | undefined) => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'kmarkdown':
      case 'plain-text':
        if (node.content?.trim()) lines.push(node.content.trim());
        return;
      case 'image':
        if (node.src) attachments.push({ url: node.src, name: node.title || node.src.split('/').pop() || 'image.png', contentType: 'image/*', size: null });
        return;
      case 'file':
      case 'video':
      case 'audio':
        if (node.src) attachments.push({ url: node.src, name: node.title || node.src.split('/').pop() || 'file', contentType: null, size: typeof node.size === 'number' ? node.size : null });
        return;
    }
    walk(node.text);
    for (const child of [...(node.modules ?? []), ...(node.elements ?? []), ...(node.fields ?? [])]) walk(child);
    walk(node.accessory);
  };
  for (const card of cards) walk(card);
  return { text: lines.join('\n'), attachments };
}

/** KOOK 事件 → 统一的 ButtonClick / ChatMessage（纯函数，方便测试） */
export function translateKookEvent(event: KookEvent, ownId: string | null) {
  // 按钮点击是系统事件，KOOK 按「私聊」（channel_type=PERSON，target_id=Bot 自己）推过来；
  // 真正的频道在 extra.body.target_id。所以这里不看外层的 channel_type。
  if (event.type === 255 && event.extra?.type === 'message_btn_click' && event.extra.body?.value) {
    const body = event.extra.body;
    return {
      kind: 'button' as const,
      value: body.value!,
      userId: String(body.user_id ?? body.user_info?.id ?? ''),
      userName: body.user_info?.nickname || body.user_info?.username || String(body.user_id ?? ''),
      avatarUrl: body.user_info?.avatar || null,
      guildId: body.guild_id ?? null,
      channelId: String(body.target_id ?? ''),
      messageId: String(body.msg_id ?? ''),
      // 私信里的卡片：没有服务器，回复也要发私信
      direct: body.channel_type ? body.channel_type === 'PERSON' : !body.guild_id,
    };
  }

  const direct = event.channel_type === 'PERSON';
  if (!direct && event.channel_type !== 'GROUP') return null;
  if (![1, 2, 4, 9, 10].includes(event.type)) return null;
  const author = event.extra?.author;
  if (!author || author.bot || event.author_id === ownId || event.author_id === '1') return null;

  let attachments: ChatAttachment[] = [];
  let text = '';
  if (event.type === 9) text = event.extra?.kmarkdown?.raw_content ?? event.content;
  else if (event.type === 1) text = event.content;
  else if (event.type === 10) ({ text, attachments } = parseKookCard(event.content));
  else {
    const a = event.extra?.attachments;
    const url = a?.url || event.content;
    if (url) attachments.push({ url, name: a?.name || (event.type === 2 ? 'image.png' : 'file'), contentType: event.type === 2 ? 'image/*' : (a?.file_type ?? null), size: a?.size ?? null });
  }
  return {
    kind: direct ? ('direct' as const) : ('message' as const),
    guildId: direct ? null : (event.extra?.guild_id ?? null),
    channelId: direct ? '' : event.target_id,
    messageId: event.msg_id,
    authorId: event.author_id,
    authorName: author.nickname || author.username || event.author_id,
    avatarUrl: author.avatar || null,
    text,
    attachments,
  };
}

async function connect(handlers: BotHandlers) {
  if (stopped) return;
  try {
    if (!selfId) {
      const me = await kookApi<{ id: string; username: string; identify_num?: string }>('GET', '/user/me');
      selfId = String(me.id);
      botStatus.kook.user = `${me.username}${me.identify_num ? `#${me.identify_num}` : ''}`;
    }
    const { url } = await kookApi<{ url: string }>('GET', '/gateway/index?compress=0');
    socket = new WebSocket(url);
  } catch (error) {
    botStatus.kook.error = (error as Error).message;
    return scheduleReconnect(handlers, (error as Error).message);
  }

  const ws = socket;
  ws.on('message', raw => {
    let signal: KookSignal;
    try {
      signal = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (signal.s) {
      case 1: {
        if (signal.d?.code !== 0) {
          botStatus.kook.error = `握手失败 code=${signal.d?.code}`;
          ws.terminate();
          return;
        }
        sn = 0;
        retryDelay = 1000;
        botStatus.kook = { ...botStatus.kook, connected: true, error: null, since: new Date() };
        console.log(`[bot:kook] 已连接：${botStatus.kook.user}`);
        clearTimers();
        pingTimer = setInterval(() => {
          ws.send(JSON.stringify({ s: 2, sn }));
          pongTimer = setTimeout(() => ws.terminate(), 6_000);
        }, 30_000);
        return;
      }
      case 3:
        if (pongTimer) clearTimeout(pongTimer);
        return;
      case 5:
        sn = 0;
        ws.terminate();
        return;
      case 0: {
        if (typeof signal.sn === 'number') {
          if (signal.sn <= sn) return; // 重复推送
          sn = signal.sn;
        }
        const event = signal.d as unknown as KookEvent;
        const translated = translateKookEvent(event, selfId);
        if (!translated) {
          // 没处理的系统事件记一下类型（排查用；加入/退出服务器之类的会走到这里）
          const kind = String(event?.extra?.type ?? '');
          if (event?.type === 255 && !NOISY_EVENTS.test(kind)) console.log(`[bot:kook] 忽略系统事件 ${kind}（${event.channel_type}）`);
          return;
        }
        if (translated.kind === 'button') {
          const { kind: _kind, direct, ...click } = translated;
          void dispatchButton(handlers, {
            platform: 'kook',
            ...click,
            roleIds: [],
            reply: async (text, buttons) => {
              if (direct) return kookSendDirect(click.userId, buttons?.length ? 10 : 9, buttons?.length ? kookReplyCard(text, buttons) : text);
              // 只给点击者看的临时消息；有按钮就发卡片（每组最多 4 个按钮）
              if (!buttons?.length) return void (await kookSend(click.channelId, 9, text, { tempTargetId: click.userId }));
              await kookSend(click.channelId, 10, kookReplyCard(text, buttons), { tempTargetId: click.userId });
            },
          });
        } else {
          const { kind, ...message } = translated;
          void dispatchMessage(handlers, { platform: 'kook', ...message }, kind === 'direct');
        }
        return;
      }
    }
  });
  ws.on('close', code => scheduleReconnect(handlers, `close ${code}`));
  ws.on('error', error => {
    botStatus.kook.error = error.message;
  });
}

export async function startKook(handlers: BotHandlers): Promise<void> {
  if (!config.kook.botToken) return;
  stopped = false;
  await connect(handlers);
}

export function stopKook() {
  stopped = true;
  clearTimers();
  socket?.terminate();
  socket = null;
}
