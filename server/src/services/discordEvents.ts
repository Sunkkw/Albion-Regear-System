import prisma from '../db';
import { discordApi } from '../bot/discordRest';
import { ctaBus, type CtaChange } from './cta';
import { ctaLink } from './ctaBot';
import { discordReady } from './discordOps';
import { getSettings } from './settings';

/**
 * CTA ↔ DC 原生活动（Scheduled Event，服务器顶栏的「活动」+ 倒计时 + DC 自己的开始提醒）。
 * 设置里打开「同步建 DC 活动」后：报名中 / 已锁定、还没开打的场次建一个外部活动（地点 = 报名链接），
 * 改了标题 / 时间 / 指挥 / 集合点就跟着改；取消、退回草稿、结束就删掉。Bot 需要「管理活动」权限，失败只记日志。
 */

/** 活动时长（DC 外部活动必须有结束时间） */
const EVENT_LENGTH_MS = 2 * 3600_000;
const DEBOUNCE_MS = 10_000;

const lastSynced = new Map<string, string>();
const timers = new Map<string, NodeJS.Timeout>();

function description(event: { caller: string | null; massLocation: string | null; sets: string | null; note: string | null }, link: string) {
  const lines = [
    event.caller ? `Caller: ${event.caller}` : '',
    event.massLocation ? `Mass: ${event.massLocation}` : '',
    event.sets ? `Sets: ${event.sets}` : '',
    event.note ? event.note : '',
    link,
  ].filter(Boolean);
  return lines.join('\n').slice(0, 1000);
}

export async function syncScheduledEvent(eventId: string, now = Date.now()): Promise<'created' | 'updated' | 'deleted' | 'same' | 'off'> {
  const settings = await getSettings();
  const guildId = settings.discord.guildId;
  if (!discordReady() || !guildId) return 'off';
  const event = await prisma.ctaEvent.findUnique({ where: { id: eventId } });
  if (!event) return 'off';
  const wanted = settings.discordBot.ctaScheduledEvents && (event.status === 'open' || event.status === 'locked') && event.startTime.getTime() > now;

  if (!wanted) {
    // 开打后就不动了（DC 自己会显示进行中 / 过期）；只在取消 / 草稿 / 结束时删
    if (event.discordEventId && (event.status === 'cancelled' || event.status === 'draft' || event.status === 'ended' || !settings.discordBot.ctaScheduledEvents)) {
      await discordApi('DELETE', `/guilds/${guildId}/scheduled-events/${event.discordEventId}`).catch(error => {
        if (!/404|Unknown/i.test((error as Error).message)) throw error;
      });
      await prisma.ctaEvent.update({ where: { id: event.id }, data: { discordEventId: null } });
      lastSynced.delete(event.id);
      return 'deleted';
    }
    return 'off';
  }

  const link = ctaLink(event);
  const body = {
    name: event.title.slice(0, 100),
    privacy_level: 2,
    entity_type: 3,
    entity_metadata: { location: link.slice(0, 100) },
    scheduled_start_time: event.startTime.toISOString(),
    scheduled_end_time: new Date(event.startTime.getTime() + EVENT_LENGTH_MS).toISOString(),
    description: description(event, link),
  };
  const fingerprint = JSON.stringify(body);
  if (event.discordEventId && lastSynced.get(event.id) === fingerprint) return 'same';

  if (event.discordEventId) {
    try {
      await discordApi('PATCH', `/guilds/${guildId}/scheduled-events/${event.discordEventId}`, body);
      lastSynced.set(event.id, fingerprint);
      return 'updated';
    } catch (error) {
      if (!/404|Unknown/i.test((error as Error).message)) throw error;
      // 被人在 DC 里删了：重建
    }
  }
  const created = await discordApi<{ id: string }>('POST', `/guilds/${guildId}/scheduled-events`, body);
  await prisma.ctaEvent.update({ where: { id: event.id }, data: { discordEventId: created.id } });
  lastSynced.set(event.id, fingerprint);
  return 'created';
}

function syncSoon(eventId: string) {
  if (timers.has(eventId)) return;
  timers.set(
    eventId,
    setTimeout(() => {
      timers.delete(eventId);
      void syncScheduledEvent(eventId).catch(error => console.warn('[cta-event] 同步 DC 活动失败:', (error as Error).message));
    }, DEBOUNCE_MS)
  );
}

let listening = false;
/** Bot 启动时挂上：CTA 有变化（报名也算，指纹没变就不请求）→ 10 秒后同步一次 */
export function listenCtaScheduledEvents() {
  if (listening) return;
  listening = true;
  ctaBus.on('change', (change: CtaChange) => syncSoon(change.eventId));
}
