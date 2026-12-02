import prisma from '../db';
import type { SlashCommand } from '../bot/events';
import type { Lang } from '../lib/lang';
import { memberDashboard } from './dashboard';
import { langOf } from './discordOps';
import { myLoot } from './loot';
import { siteUrl } from './notify';
import { getSettings } from './settings';

/**
 * /me（只有自己看得到）：BA币余额、箱子号、本赛季出勤分 / 排名、待处理的补装 / 饭票 / 出勤申请、没交的 loot。
 */

const pick = <T>(lang: Lang, zh: T, en: T, ko: T) => (lang === 'en' ? en : lang === 'ko' ? ko : zh);
const fmt = (n: number) => n.toLocaleString('en-US');

/** 当前赛季（开始时间 ≤ 现在的最后一个）；没配赛季 = 全部 */
async function seasonRange(now = Date.now()) {
  const seasons = (await getSettings()).seasons;
  const current = [...seasons].reverse().find(s => !s.start || new Date(s.start).getTime() <= now);
  return { name: current?.name ?? null, from: current?.start ? new Date(current.start) : null, to: null };
}

export async function meText(discordUserId: string): Promise<{ text: string; lang: Lang; linked: boolean }> {
  const member = await prisma.member.findUnique({ where: { discordId: discordUserId } });
  const lang = langOf(member);
  if (!member) return { text: pick(lang, '这个 DC 账号还没绑定网站账号，先用 Discord 登录一次网站。', 'This Discord account is not linked yet — log in to the site with Discord once.', '이 Discord 계정은 아직 연결되지 않았습니다. Discord로 사이트에 한 번 로그인해 주세요.'), lang, linked: false };
  const season = await seasonRange();
  const [dash, loot] = await Promise.all([memberDashboard(member, { from: season.from, to: season.to }), myLoot(member)]);
  const unpaidLoot = loot.dues.filter(d => d.status === 'missing');
  const L = (zh: string, en: string, ko: string) => pick(lang, zh, en, ko);
  const lines = [
    `👤 **${member.displayName}**`,
    `💰 ${L('BA币', 'BA coins', 'BA 코인')}：**${fmt(dash.balance)}**`,
    `📦 ${L('箱子', 'Locker', '상자')}：${dash.lockerLabel ?? L('还没分配', 'not assigned', '미배정')}`,
  ];
  if (dash.attendance) lines.push(`📊 ${L('出勤分', 'Attendance', '출석 점수')}${season.name ? `（${season.name}）` : ''}：**${dash.attendance.score}**${dash.attendance.rank ? ` · #${dash.attendance.rank}/${dash.attendance.total}` : ''}`);
  const todo: string[] = [];
  const t = dash.todo;
  if (t.claimableDeaths) todo.push(L(`${t.claimableDeaths} 个死亡可以申请补装`, `${t.claimableDeaths} death(s) can be claimed`, `리기어 신청 가능한 사망 ${t.claimableDeaths}건`));
  if (t.claims.pending) todo.push(L(`补装待审核 ${t.claims.pending}`, `${t.claims.pending} regear pending`, `리기어 심사 대기 ${t.claims.pending}`));
  if (t.claims.waiting) todo.push(L(`补装待发货 ${t.claims.waiting}`, `${t.claims.waiting} regear to be delivered`, `리기어 지급 대기 ${t.claims.waiting}`));
  if (t.meals?.pending) todo.push(L(`饭票待审批 ${t.meals.pending}`, `${t.meals.pending} meal ticket(s) pending`, `식권 심사 대기 ${t.meals.pending}`));
  if (t.meals?.waiting) todo.push(L(`饭票待发放 ${t.meals.waiting}`, `${t.meals.waiting} meal ticket(s) to deliver`, `식권 지급 대기 ${t.meals.waiting}`));
  if (t.attendance?.pending) todo.push(L(`出勤申请待批 ${t.attendance.pending}`, `${t.attendance.pending} attendance request(s) pending`, `출석 신청 대기 ${t.attendance.pending}`));
  if (unpaidLoot.length) todo.push(L(`⚠️ 没交的 loot：${unpaidLoot.length} 天（${unpaidLoot.map(d => d.date).join('、')}）`, `⚠️ Loot not deposited: ${unpaidLoot.length} day(s) (${unpaidLoot.map(d => d.date).join(', ')})`, `⚠️ 미납 루트: ${unpaidLoot.length}일 (${unpaidLoot.map(d => d.date).join(', ')})`));
  if (t.cta.next) lines.push(`⚔️ ${L('下一场 CTA', 'Next CTA', '다음 CTA')}：${t.cta.next.title} <t:${Math.floor(new Date(t.cta.next.startTime).getTime() / 1000)}:R>`);
  lines.push('', todo.length ? todo.map(x => `· ${x}`).join('\n') : L('✅ 没有待处理的事', '✅ Nothing pending', '✅ 처리할 일이 없습니다'));
  return { text: lines.join('\n'), lang, linked: true };
}

export const meSlashCommand: SlashCommand = {
  definition: {
    name: 'me',
    description: 'My BA coins, locker, attendance and to-dos (only you can see it)',
    description_localizations: { 'zh-CN': '我的 BA币、箱子、出勤分和待办（只有自己看得到）', ko: '내 BA 코인, 상자, 출석 점수, 할 일 (나만 보임)' },
  },
  async run(invocation) {
    const { text, lang, linked } = await meText(invocation.userId);
    await invocation.reply(
      text,
      false,
      linked
        ? [
            { value: '', url: siteUrl('/dashboard'), label: pick(lang, '我的首页', 'My dashboard', '내 대시보드') },
            { value: '', url: siteUrl('/points'), label: pick(lang, 'BA币流水', 'BA coins', 'BA 코인') },
            { value: '', url: siteUrl('/deaths'), label: pick(lang, '申请补装', 'Claim regear', '리기어 신청') },
            { value: '', url: siteUrl('/loot'), label: pick(lang, '我的 loot', 'My loot', '내 루트') },
          ]
        : [{ value: '', url: siteUrl('/'), label: pick(lang, '打开网站', 'Open site', '사이트 열기') }]
    );
  },
};
