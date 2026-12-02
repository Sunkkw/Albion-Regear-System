import prisma from '../db';
import { badRequest, notFound } from '../http';
import { discordSend } from '../bot/discordRest';
import { kmdEscape, kookCard, kookSend } from '../bot/kookRest';
import { withLang, type Lang } from '../lib/lang';
import { audit, type Actor } from './audit';
import { parseSides, sidesFor, type BattleSides } from './battles';
import { channelLang, type Texts } from './botLang';
import { templateMismatches } from './builds';
import { itemLabels, parseItems, type ClaimItem } from './claims';
import { attendanceGuildIds, getSettings } from './settings';
import { weaponFamily } from './stats';

/**
 * CTA 战后复盘报告（仅管理端使用）：
 *   汇总绑定战斗的对阵、参战人数、击杀/死亡/Fame、补装成本、MVP、武器/职责构成，以及 IP/配装模板合规情况。
 *   支持将脱敏或完整的战后摘要一键发送到 Discord / KOOK 频道。
 */

const APPROVED_STATUSES = ['approved', 'packed', 'delivered', 'points_credited'];
const COMPLIANCE_SLOTS = ['MainHand', 'OffHand', 'Head', 'Armor', 'Shoes', 'Cape'] as const;
const battleUrl = (id: number) => `https://albiononline.com/killboard/battles/${id}?server=live_sgp`;
const round = (n: number, digits = 2) => Math.round(n * 10 ** digits) / 10 ** digits;

const DEFAULT_MIN_IP = 1300;

interface EquipSlot {
  Type?: string;
  Quality?: number;
  Count?: number;
}

function parseEquipJson(raw: string): Record<string, EquipSlot | null> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, EquipSlot | null>) : {};
  } catch {
    return {};
  }
}

export async function ctaPostBattleReport(eventId: string, options: { minIp?: number } = {}) {
  const event = await prisma.ctaEvent.findUnique({
    where: { id: eventId },
    include: {
      slots: { include: { signup: true } },
      signups: { include: { slot: { select: { role: true, position: true } } } },
      battles: { include: { battle: true } },
    },
  });
  if (!event) throw notFound('场次不存在');

  const minIp = Number.isFinite(options.minIp) ? Math.max(0, Math.min(3000, Math.round(options.minIp!))) : DEFAULT_MIN_IP;
  const bound = [...event.battles].sort((a, b) => a.battle.startTime.getTime() - b.battle.startTime.getTime());

  const slottedSignups = event.signups.filter(s => s.slotId && s.slot);
  if (!bound.length) {
    return {
      event: { id: event.id, title: event.title, startTime: event.startTime, status: event.status, caller: event.caller, massLocation: event.massLocation },
      boundCount: 0,
      minIp,
      summary: {
        battlesCount: 0,
        signedUp: slottedSignups.length,
        attendedSigned: 0,
        uniqueOurPlayers: 0,
        totalKills: 0,
        totalDeaths: 0,
        kd: 0,
        totalFame: 0,
        maps: [] as string[],
        foes: [] as Array<{ name: string; maxPlayers: number; kills: number; deaths: number; appearances: number }>,
      },
      battles: [] as Array<{ id: number; startTime: Date; endTime: Date; map: string | null; sides: BattleSides | null; ourPlayers: number; ourKills: number; ourDeaths: number; ourFame: number; url: string }>,
      regear: {
        deathCount: 0,
        claimCount: 0,
        approvedCount: 0,
        pendingCount: 0,
        rejectedCount: 0,
        totalCost: 0,
        pendingEstCost: 0,
        topClaims: [] as Array<{ id: string; characterName: string; role: string; status: string; value: number; deathEventId: number | null }>,
      },
      composition: {
        weapons: [] as Array<{ weaponId: string; iconId: string; name: string; count: number }>,
        roles: [] as Array<{ role: string; count: number }>,
      },
      mvps: {
        topKills: [] as Array<{ playerId: string; name: string; kills: number; deaths: number; fame: number; weaponName: string | null; weaponIconId: string | null }>,
        topFame: [] as Array<{ playerId: string; name: string; kills: number; deaths: number; fame: number; weaponName: string | null; weaponIconId: string | null }>,
        survivors: [] as Array<{ playerId: string; name: string; kills: number; deaths: number; fame: number; weaponName: string | null; weaponIconId: string | null }>,
      },
      compliance: {
        minIp,
        avgIp: null as number | null,
        minObservedIp: null as number | null,
        lowIpDeaths: [] as Array<{ eventId: number; characterName: string; ip: number; weaponName: string | null; weaponIconId: string | null }>,
        checkedCount: 0,
        mismatchCount: 0,
        mismatches: [] as Array<{ deathEventId: number; characterName: string; role: string; ip: number; slots: string[] }>,
      },
    };
  }

  const settings = await getSettings();
  const allowed = attendanceGuildIds(settings);
  const battleIds = bound.map(b => b.battleId);

  // 报名者拥有的所有角色 → memberId（判断参战用）
  const characters = event.signups.length
    ? await prisma.character.findMany({ where: { memberId: { in: event.signups.map(s => s.memberId) } }, select: { id: true, memberId: true } })
    : [];
  const owner = new Map<string, string>(characters.map(c => [c.id, c.memberId]));
  for (const s of event.signups) owner.set(s.characterId, s.memberId);

  const [allPlayers, deaths] = await Promise.all([
    prisma.battlePlayer.findMany({ where: { battleId: { in: battleIds } } }),
    prisma.death.findMany({ where: { battleId: { in: battleIds } }, orderBy: { timestamp: 'asc' } }),
  ]);

  // 我方：在统计出勤的自家公会里；没有公会的只有是报名成员的角色才算（否则无公会的敌人 / 路人会混进来）
  const ourPlayers = allPlayers.filter(p => (p.guildId ? allowed.has(p.guildId) : owner.has(p.playerId)));
  const ourDeaths = deaths.filter(d => (d.victimGuildId ? allowed.has(d.victimGuildId) : owner.has(d.victimId)));
  const deathEventIds = ourDeaths.map(d => d.eventId);
  const claims = deathEventIds.length ? await prisma.claim.findMany({ where: { deathEventId: { in: deathEventIds } } }) : [];

  // 对阵 & 每场战斗汇总
  const hitGuilds = new Map<number, Map<string, number>>();
  const byBattlePlayers = new Map<number, typeof ourPlayers>();
  for (const p of ourPlayers) {
    byBattlePlayers.set(p.battleId, [...(byBattlePlayers.get(p.battleId) ?? []), p]);
    if (p.guildId && owner.has(p.playerId)) {
      const m = hitGuilds.get(p.battleId) ?? new Map<string, number>();
      m.set(p.guildId, (m.get(p.guildId) ?? 0) + 1);
      hitGuilds.set(p.battleId, m);
    }
  }

  const mapsSet = new Set<string>();
  const foeMap = new Map<string, { name: string; maxPlayers: number; kills: number; deaths: number; appearances: number }>();
  const battleSummaries = bound.map(b => {
    const stored = parseSides(b.battle.sidesJson);
    const sides = stored ? sidesFor(stored, hitGuilds.get(b.battleId)) : null;
    if (sides?.map) mapsSet.add(sides.map);
    for (const f of sides?.foes ?? []) {
      const prev = foeMap.get(f.name) ?? { name: f.name, maxPlayers: 0, kills: 0, deaths: 0, appearances: 0 };
      prev.maxPlayers = Math.max(prev.maxPlayers, f.players);
      prev.kills += f.kills;
      prev.deaths += f.deaths;
      prev.appearances += 1;
      foeMap.set(f.name, prev);
    }
    const list = byBattlePlayers.get(b.battleId) ?? [];
    const ourKills = sides?.us?.kills ?? list.reduce((s, p) => s + p.kills, 0);
    const ourDeathsCount = sides?.us?.deaths ?? list.reduce((s, p) => s + p.deaths, 0);
    const ourFame = list.reduce((s, p) => s + p.killFame, 0);
    return {
      id: b.battleId,
      startTime: b.battle.startTime,
      endTime: b.battle.endTime,
      map: sides?.map ?? null,
      sides,
      ourPlayers: list.length,
      ourKills,
      ourDeaths: ourDeathsCount,
      ourFame,
      url: battleUrl(b.battleId),
    };
  });

  // 个人聚合（MVP & 武器构成）
  const seenMembers = new Set<string>();
  const playerAgg = new Map<string, { playerId: string; name: string; kills: number; deaths: number; fame: number; weaponCounts: Map<string, number> }>();
  const weaponPlayers = new Map<string, Set<string>>();

  for (const p of ourPlayers) {
    const mId = owner.get(p.playerId);
    if (mId) seenMembers.add(mId);
    const agg = playerAgg.get(p.playerId) ?? { playerId: p.playerId, name: p.name, kills: 0, deaths: 0, fame: 0, weaponCounts: new Map() };
    agg.name = agg.name || p.name;
    agg.kills += p.kills;
    agg.deaths += p.deaths;
    agg.fame += p.killFame;
    if (p.weapon) {
      const fam = weaponFamily(p.weapon);
      agg.weaponCounts.set(fam, (agg.weaponCounts.get(fam) ?? 0) + 1);
      const set = weaponPlayers.get(fam) ?? new Set<string>();
      set.add(p.playerId);
      weaponPlayers.set(fam, set);
    }
    playerAgg.set(p.playerId, agg);
  }

  // 职责构成（报名且到场的）
  const roleCounts = new Map<string, number>();
  for (const s of slottedSignups) {
    if (seenMembers.has(s.memberId)) {
      roleCounts.set(s.slot!.role, (roleCounts.get(s.slot!.role) ?? 0) + 1);
    }
  }

  // 补装成本
  let approvedCount = 0;
  let pendingCount = 0;
  let rejectedCount = 0;
  let totalCost = 0;
  let pendingEstCost = 0;
  const claimValueOf = (c: (typeof claims)[number]) => (APPROVED_STATUSES.includes(c.status) ? c.points ?? c.approvedValue ?? c.estValue : c.estValue);
  for (const c of claims) {
    if (APPROVED_STATUSES.includes(c.status)) {
      approvedCount += 1;
      totalCost += c.points ?? c.approvedValue ?? 0;
    } else if (c.status === 'pending') {
      pendingCount += 1;
      pendingEstCost += c.estValue;
    } else if (c.status === 'rejected') {
      rejectedCount += 1;
    }
  }
  const topClaims = [...claims]
    .filter(c => c.status !== 'rejected')
    .sort((a, b) => claimValueOf(b) - claimValueOf(a))
    .slice(0, 5)
    .map(c => ({ id: c.id, characterName: c.characterName, role: c.role, status: c.status, value: claimValueOf(c), deathEventId: c.deathEventId }));

  // 死亡 IP & 装备合规
  const ipValues = ourDeaths.map(d => d.victimIp).filter(ip => ip > 0);
  const avgIp = ipValues.length ? Math.round(ipValues.reduce((a, b) => a + b, 0) / ipValues.length) : null;
  const minObservedIp = ipValues.length ? Math.min(...ipValues) : null;

  const deathWeaponFam = new Map<number, string>();
  const labelIds = new Set<string>();
  for (const fam of weaponPlayers.keys()) labelIds.add(`T8_${fam}`);
  for (const d of ourDeaths) {
    const main = parseEquipJson(d.victimEquipJson).MainHand?.Type;
    if (main) {
      const fam = weaponFamily(main);
      deathWeaponFam.set(d.eventId, fam);
      labelIds.add(`T8_${fam}`);
    }
  }
  const labels = await itemLabels(labelIds);
  const weaponLabel = (fam: string) => (labels[`T8_${fam}`] ?? fam).replace(/^8\.0 /, '');

  const lowIpDeaths = ourDeaths
    .filter(d => d.victimIp > 0 && d.victimIp < minIp)
    .sort((a, b) => a.victimIp - b.victimIp)
    .slice(0, 30)
    .map(d => {
      const fam = deathWeaponFam.get(d.eventId) ?? null;
      return {
        eventId: d.eventId,
        characterName: d.victimName,
        ip: d.victimIp,
        weaponName: fam ? weaponLabel(fam) : null,
        weaponIconId: fam ? `T8_${fam}` : null,
      };
    });

  // 配装模板核对：优先用 Claim（有实际选定的职责和装备），没有 Claim 的则从 CTA 报名职位查
  const slotRoleByCharacter = new Map<string, string>();
  const slotRoleByMember = new Map<string, string>();
  for (const s of slottedSignups) {
    slotRoleByCharacter.set(s.characterId, s.slot!.role);
    slotRoleByMember.set(s.memberId, s.slot!.role);
  }
  const claimByDeath = new Map(claims.filter(c => c.deathEventId !== null).map(c => [c.deathEventId!, c]));
  const checkInputs: Array<{ id: string; role: string; items: ClaimItem[]; meta: { deathEventId: number; characterName: string; role: string; ip: number } }> = [];

  for (const d of ourDeaths) {
    const claim = claimByDeath.get(d.eventId);
    if (claim) {
      checkInputs.push({
        id: `d:${d.eventId}`,
        role: claim.role,
        items: parseItems(claim.itemsJson),
        meta: { deathEventId: d.eventId, characterName: d.victimName, role: claim.role, ip: d.victimIp },
      });
      continue;
    }
    const mId = owner.get(d.victimId);
    const role = slotRoleByCharacter.get(d.victimId) ?? (mId ? slotRoleByMember.get(mId) : undefined);
    if (!role) continue;
    const eq = parseEquipJson(d.victimEquipJson);
    const items: ClaimItem[] = [];
    for (const slot of COMPLIANCE_SLOTS) {
      const itemId = eq[slot]?.Type;
      if (itemId) items.push({ slot, itemId, quality: eq[slot]?.Quality ?? 1, count: eq[slot]?.Count ?? 1, unitPrice: 0 });
    }
    if (items.length) {
      checkInputs.push({
        id: `d:${d.eventId}`,
        role,
        items,
        meta: { deathEventId: d.eventId, characterName: d.victimName, role, ip: d.victimIp },
      });
    }
  }
  const mismatchMap = checkInputs.length ? await templateMismatches(checkInputs.map(({ id, role, items }) => ({ id, role, items }))) : {};
  const checkedRows = checkInputs.filter(row => mismatchMap[row.id] !== null && mismatchMap[row.id] !== undefined);
  const mismatches = checkedRows
    .filter(row => (mismatchMap[row.id]?.length ?? 0) > 0)
    .map(row => ({ ...row.meta, slots: mismatchMap[row.id]! }))
    .slice(0, 30);

  // 排行与武器构成
  const topWeaponOf = (agg: { weaponCounts: Map<string, number> }) => [...agg.weaponCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const mvpRow = (a: { playerId: string; name: string; kills: number; deaths: number; fame: number; weaponCounts: Map<string, number> }) => {
    const fam = topWeaponOf(a);
    return { playerId: a.playerId, name: a.name, kills: a.kills, deaths: a.deaths, fame: a.fame, weaponName: fam ? weaponLabel(fam) : null, weaponIconId: fam ? `T8_${fam}` : null };
  };

  const allAgg = [...playerAgg.values()];
  const totalKills = battleSummaries.reduce((s, b) => s + b.ourKills, 0);
  const totalDeaths = battleSummaries.reduce((s, b) => s + b.ourDeaths, 0);
  const totalFame = battleSummaries.reduce((s, b) => s + b.ourFame, 0);

  return {
    event: { id: event.id, title: event.title, startTime: event.startTime, status: event.status, caller: event.caller, massLocation: event.massLocation },
    boundCount: bound.length,
    minIp,
    summary: {
      battlesCount: bound.length,
      signedUp: slottedSignups.length,
      attendedSigned: slottedSignups.filter(s => seenMembers.has(s.memberId)).length,
      uniqueOurPlayers: playerAgg.size,
      totalKills,
      totalDeaths,
      kd: round(totalKills / Math.max(1, totalDeaths)),
      totalFame,
      maps: [...mapsSet],
      foes: [...foeMap.values()].sort((a, b) => b.maxPlayers - a.maxPlayers || b.kills - a.kills),
    },
    battles: battleSummaries,
    regear: {
      deathCount: ourDeaths.length,
      claimCount: claims.length,
      approvedCount,
      pendingCount,
      rejectedCount,
      totalCost,
      pendingEstCost,
      topClaims,
    },
    composition: {
      weapons: [...weaponPlayers.entries()]
        .map(([fam, set]) => ({ weaponId: fam, iconId: `T8_${fam}`, name: weaponLabel(fam), count: set.size }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 15),
      roles: [...roleCounts.entries()].map(([role, count]) => ({ role, count })).sort((a, b) => b.count - a.count),
    },
    mvps: {
      topKills: allAgg.filter(a => a.kills > 0).sort((a, b) => b.kills - a.kills || b.fame - a.fame).slice(0, 5).map(mvpRow),
      topFame: allAgg.filter(a => a.fame > 0).sort((a, b) => b.fame - a.fame).slice(0, 5).map(mvpRow),
      survivors: allAgg.filter(a => a.deaths === 0 && a.kills > 0).sort((a, b) => b.kills - a.kills || b.fame - a.fame).slice(0, 5).map(mvpRow),
    },
    compliance: {
      minIp,
      avgIp,
      minObservedIp,
      lowIpDeaths,
      checkedCount: checkedRows.length,
      mismatchCount: checkedRows.filter(row => (mismatchMap[row.id]?.length ?? 0) > 0).length,
      mismatches,
    },
  };
}

/* ------------------------------ 发布战后复盘到频道 ------------------------------ */

type Report = Awaited<ReturnType<typeof ctaPostBattleReport>>;

const RT = {
  overview: { zh: '战况概览', en: 'Summary', ko: '전투 요약' },
  foes: { zh: '主要对手', en: 'Opponents', ko: '상대' },
  regear: { zh: '补装成本', en: 'Regear cost', ko: '리기어 비용' },
  mvpKills: { zh: '击杀 MVP', en: 'Top kills', ko: '처치 MVP' },
  mvpFame: { zh: 'Fame MVP', en: 'Top fame', ko: '명성 MVP' },
  weapons: { zh: '出战武器（前 5）', en: 'Top weapons', ko: '주요 무기' },
  compliance: { zh: 'IP / 配装检查', en: 'IP / Build check', ko: 'IP / 빌드 점검' },
} satisfies Record<string, Texts>;

const fmtNum = (n: number) => n.toLocaleString('en-US');

/** 玩家 / 公会 / 武器名里可能有 * _ ~ ` 之类的符号，插进 markdown 前要转义 */
const discordEscape = (text: string) => text.replace(/([\\*_~`|>])/g, '\\$1');

function formatReportLines(r: Report, lang: Lang, opts: { includeCost: boolean; includeCompliance: boolean; esc: (text: string) => string }) {
  const esc = opts.esc;
  const s = r.summary;
  const sections: Array<{ name: string; value: string }> = [];

  const overviewText =
    lang === 'en'
      ? `Battles: **${s.battlesCount}**${s.maps.length ? ` (${s.maps.map(esc).join(', ')})` : ''}\nAttendance: **${s.attendedSigned}/${s.signedUp}** signed · **${s.uniqueOurPlayers}** unique in battle\nK/D: **${s.totalKills} / ${s.totalDeaths}** (${s.kd}) · Kill Fame: **${fmtNum(s.totalFame)}**`
      : lang === 'ko'
        ? `전투: **${s.battlesCount}**회${s.maps.length ? ` (${s.maps.map(esc).join(', ')})` : ''}\n출석: 신청자 **${s.attendedSigned}/${s.signedUp}** · 실제 참전 **${s.uniqueOurPlayers}**명\nK/D: **${s.totalKills} / ${s.totalDeaths}** (${s.kd}) · 처치 명성: **${fmtNum(s.totalFame)}**`
        : `战斗场数：**${s.battlesCount}**${s.maps.length ? `（${s.maps.map(esc).join('、')}）` : ''}\n参战出勤：报名 **${s.attendedSigned}/${s.signedUp}** · 实际参战 **${s.uniqueOurPlayers}** 人\nK/D：**${s.totalKills} / ${s.totalDeaths}** (${s.kd}) · Kill Fame：**${fmtNum(s.totalFame)}**`;
  sections.push({ name: RT.overview[lang], value: overviewText });

  if (s.foes.length) {
    const foesText = s.foes
      .slice(0, 4)
      .map(f =>
        lang === 'en'
          ? `· **${esc(f.name)}** (${f.maxPlayers} max, K ${f.kills} / D ${f.deaths})`
          : lang === 'ko'
            ? `· **${esc(f.name)}** (최대 ${f.maxPlayers}명, 킬 ${f.kills} / 데스 ${f.deaths})`
            : `· **${esc(f.name)}**（最高 ${f.maxPlayers} 人，杀 ${f.kills} / 死 ${f.deaths}）`
      )
      .join('\n');
    sections.push({ name: RT.foes[lang], value: foesText });
  }

  if (opts.includeCost) {
    const rg = r.regear;
    const costText =
      lang === 'en'
        ? `Deaths: **${rg.deathCount}** · Claims: **${rg.claimCount}** (Approved ${rg.approvedCount}, Pending ${rg.pendingCount})\nApproved Cost: **${fmtNum(rg.totalCost)}** BA coins${rg.pendingEstCost ? ` · Pending Est: ${fmtNum(rg.pendingEstCost)}` : ''}`
        : lang === 'ko'
          ? `사망: **${rg.deathCount}** · 신청: **${rg.claimCount}**건 (승인 ${rg.approvedCount}, 대기 ${rg.pendingCount})\n승인 비용: **${fmtNum(rg.totalCost)}** BA코인${rg.pendingEstCost ? ` · 대기 추정 ${fmtNum(rg.pendingEstCost)}` : ''}`
          : `我方死亡：**${rg.deathCount}** · 补装申请：**${rg.claimCount}** 条（已批 ${rg.approvedCount}，待审 ${rg.pendingCount}）\n已批支出：**${fmtNum(rg.totalCost)}** BA币${rg.pendingEstCost ? ` · 待审估价 ${fmtNum(rg.pendingEstCost)}` : ''}`;
    sections.push({ name: RT.regear[lang], value: costText });
  }

  if (r.mvps.topKills.length) {
    sections.push({
      name: RT.mvpKills[lang],
      value: r.mvps.topKills.slice(0, 3).map((m, i) => `${i + 1}. **${esc(m.name)}** — ${m.kills}K / ${m.deaths}D`).join('\n'),
    });
  }
  if (r.mvps.topFame.length) {
    sections.push({
      name: RT.mvpFame[lang],
      value: r.mvps.topFame.slice(0, 3).map((m, i) => `${i + 1}. **${esc(m.name)}** — ${fmtNum(m.fame)}`).join('\n'),
    });
  }
  if (r.composition.weapons.length) {
    sections.push({
      name: RT.weapons[lang],
      value: r.composition.weapons.slice(0, 5).map(w => `· ${esc(w.name)} ×${w.count}`).join('\n'),
    });
  }
  if (opts.includeCompliance) {
    const c = r.compliance;
    const compText =
      lang === 'en'
        ? `Avg Death IP: **${c.avgIp ?? '—'}** · Below ${c.minIp}: **${c.lowIpDeaths.length}** · Build Mismatches: **${c.mismatchCount}**/${c.checkedCount}`
        : lang === 'ko'
          ? `평균 사망 IP: **${c.avgIp ?? '—'}** · ${c.minIp} 미만: **${c.lowIpDeaths.length}** · 빌드 불일치: **${c.mismatchCount}**/${c.checkedCount}`
          : `平均死亡 IP：**${c.avgIp ?? '—'}** · 低于 ${c.minIp}：**${c.lowIpDeaths.length}** 次 · 配装不符：**${c.mismatchCount}**/${c.checkedCount}`;
    sections.push({ name: RT.compliance[lang], value: compText });
  }
  return sections;
}

export async function publishCtaReport(
  actor: Actor,
  eventId: string,
  input: { discordChannelId?: unknown; kookChannelId?: unknown; minIp?: unknown; includeCost?: unknown; includeCompliance?: unknown }
) {
  const dcId = typeof input.discordChannelId === 'string' ? input.discordChannelId.trim() : '';
  const kkId = typeof input.kookChannelId === 'string' ? input.kookChannelId.trim() : '';
  if (!dcId && !kkId) throw badRequest('请至少选择一个要发送的频道');
  if (dcId && !/^\d{15,25}$/.test(dcId)) throw badRequest('Discord 频道 ID 格式不对');
  if (kkId && !/^\d{5,25}$/.test(kkId)) throw badRequest('KOOK 频道 ID 格式不对');

  const minIp = input.minIp !== undefined && input.minIp !== '' ? Number(input.minIp) : DEFAULT_MIN_IP;
  const includeCost = input.includeCost !== false;
  const includeCompliance = input.includeCompliance === true;

  // 先检查是否有绑定战斗
  const check = await ctaPostBattleReport(eventId, { minIp });
  if (check.boundCount === 0) throw badRequest('还没有绑定战斗，无法发送复盘报告');

  // 每个平台分开发：一边失败不影响另一边，结果和失败原因都返回给前端，并且总是记审计
  const sent: string[] = [];
  const warnings: string[] = [];
  if (dcId) {
    try {
      const lang = await channelLang('discord');
      const report = await withLang(lang, () => ctaPostBattleReport(eventId, { minIp }));
      const sections = formatReportLines(report, lang, { includeCost, includeCompliance, esc: discordEscape });
      await discordSend(dcId, {
        embeds: [
          {
            title: `📊 ${report.event.title}`.slice(0, 256),
            color: 0xe0a33a,
            timestamp: report.event.startTime.toISOString(),
            fields: sections.map(s => ({ name: s.name, value: s.value.slice(0, 1024), inline: false })),
          },
        ],
      });
      sent.push('discord');
    } catch (error) {
      warnings.push(`Discord: ${(error as Error).message}`);
    }
  }
  if (kkId) {
    try {
      const lang = await channelLang('kook');
      const report = await withLang(lang, () => ctaPostBattleReport(eventId, { minIp }));
      const sections = formatReportLines(report, lang, { includeCost, includeCompliance, esc: kmdEscape });
      const modules: unknown[] = [
        { type: 'header', text: { type: 'plain-text', content: `📊 ${report.event.title}`.slice(0, 100) } },
        ...sections.map(s => ({ type: 'section', text: { type: 'kmarkdown', content: `**${kmdEscape(s.name)}**\n${s.value}` } })),
      ];
      await kookSend(kkId, 10, kookCard(modules, 'info'));
      sent.push('kook');
    } catch (error) {
      warnings.push(`KOOK: ${(error as Error).message}`);
    }
  }

  await audit(actor, 'cta.report.publish', eventId, { title: check.event.title, sent, warnings, includeCost, includeCompliance });
  if (!sent.length) throw badRequest(`发送失败：${warnings.join('；')}`);
  return { sent, warnings };
}
