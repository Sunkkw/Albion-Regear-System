/**
 * CTA 武器库的武器分类（家族）：武器基础 ID → 分类。
 * 来自旧 bot 的内置清单（assets/cta-weapons.json，137 把，从官方物品表生成）。
 * 清单里没有的新武器按 ID 猜（2H_HOLYSTAFF_xxx → holystaff），猜不出归「其他」。
 */

export const WEAPON_FAMILIES = ["bow","crossbow","cursestaff","firestaff","froststaff","arcanestaff","holystaff","naturestaff","dagger","spear","axe","sword","quarterstaff","hammer","mace","knuckles","shapeshifterstaff"] as const;

export const WEAPON_FAMILY: Record<string, string> = {
  "2H_BOW": "bow",
  "2H_WARBOW": "bow",
  "2H_LONGBOW": "bow",
  "2H_LONGBOW_UNDEAD": "bow",
  "2H_BOW_HELL": "bow",
  "2H_BOW_KEEPER": "bow",
  "2H_BOW_AVALON": "bow",
  "2H_BOW_CRYSTAL": "bow",
  "2H_CROSSBOW": "crossbow",
  "2H_CROSSBOWLARGE": "crossbow",
  "MAIN_1HCROSSBOW": "crossbow",
  "2H_REPEATINGCROSSBOW_UNDEAD": "crossbow",
  "2H_DUALCROSSBOW_HELL": "crossbow",
  "2H_CROSSBOWLARGE_MORGANA": "crossbow",
  "2H_CROSSBOW_CANNON_AVALON": "crossbow",
  "2H_DUALCROSSBOW_CRYSTAL": "crossbow",
  "MAIN_CURSEDSTAFF": "cursestaff",
  "2H_CURSEDSTAFF": "cursestaff",
  "2H_DEMONICSTAFF": "cursestaff",
  "MAIN_CURSEDSTAFF_UNDEAD": "cursestaff",
  "2H_SKULLORB_HELL": "cursestaff",
  "2H_CURSEDSTAFF_MORGANA": "cursestaff",
  "MAIN_CURSEDSTAFF_AVALON": "cursestaff",
  "MAIN_CURSEDSTAFF_CRYSTAL": "cursestaff",
  "MAIN_FIRESTAFF": "firestaff",
  "2H_FIRESTAFF": "firestaff",
  "2H_INFERNOSTAFF": "firestaff",
  "MAIN_FIRESTAFF_KEEPER": "firestaff",
  "2H_FIRESTAFF_HELL": "firestaff",
  "2H_INFERNOSTAFF_MORGANA": "firestaff",
  "2H_FIRE_RINGPAIR_AVALON": "firestaff",
  "MAIN_FIRESTAFF_CRYSTAL": "firestaff",
  "MAIN_FROSTSTAFF": "froststaff",
  "2H_FROSTSTAFF": "froststaff",
  "2H_GLACIALSTAFF": "froststaff",
  "MAIN_FROSTSTAFF_KEEPER": "froststaff",
  "2H_ICEGAUNTLETS_HELL": "froststaff",
  "2H_ICECRYSTAL_UNDEAD": "froststaff",
  "MAIN_FROSTSTAFF_AVALON": "froststaff",
  "2H_FROSTSTAFF_CRYSTAL": "froststaff",
  "MAIN_ARCANESTAFF": "arcanestaff",
  "2H_ARCANESTAFF": "arcanestaff",
  "2H_ENIGMATICSTAFF": "arcanestaff",
  "MAIN_ARCANESTAFF_UNDEAD": "arcanestaff",
  "2H_ARCANESTAFF_HELL": "arcanestaff",
  "2H_ENIGMATICORB_MORGANA": "arcanestaff",
  "2H_ARCANE_RINGPAIR_AVALON": "arcanestaff",
  "2H_ARCANESTAFF_CRYSTAL": "arcanestaff",
  "MAIN_HOLYSTAFF": "holystaff",
  "2H_HOLYSTAFF": "holystaff",
  "2H_DIVINESTAFF": "holystaff",
  "MAIN_HOLYSTAFF_MORGANA": "holystaff",
  "2H_HOLYSTAFF_HELL": "holystaff",
  "2H_HOLYSTAFF_UNDEAD": "holystaff",
  "MAIN_HOLYSTAFF_AVALON": "holystaff",
  "2H_HOLYSTAFF_CRYSTAL": "holystaff",
  "MAIN_NATURESTAFF": "naturestaff",
  "2H_NATURESTAFF": "naturestaff",
  "2H_WILDSTAFF": "naturestaff",
  "MAIN_NATURESTAFF_KEEPER": "naturestaff",
  "2H_NATURESTAFF_HELL": "naturestaff",
  "2H_NATURESTAFF_KEEPER": "naturestaff",
  "MAIN_NATURESTAFF_AVALON": "naturestaff",
  "MAIN_NATURESTAFF_CRYSTAL": "naturestaff",
  "MAIN_DAGGER": "dagger",
  "2H_DAGGERPAIR": "dagger",
  "2H_CLAWPAIR": "dagger",
  "MAIN_RAPIER_MORGANA": "dagger",
  "MAIN_DAGGER_HELL": "dagger",
  "2H_IRONGAUNTLETS_HELL": "dagger",
  "2H_DUALSICKLE_UNDEAD": "dagger",
  "2H_DAGGER_KATAR_AVALON": "dagger",
  "2H_DAGGERPAIR_CRYSTAL": "dagger",
  "MAIN_SPEAR": "spear",
  "2H_SPEAR": "spear",
  "2H_GLAIVE": "spear",
  "MAIN_SPEAR_KEEPER": "spear",
  "2H_HARPOON_HELL": "spear",
  "2H_TRIDENT_UNDEAD": "spear",
  "MAIN_SPEAR_LANCE_AVALON": "spear",
  "2H_GLAIVE_CRYSTAL": "spear",
  "MAIN_AXE": "axe",
  "2H_AXE": "axe",
  "2H_HALBERD": "axe",
  "2H_HALBERD_MORGANA": "axe",
  "2H_SCYTHE_HELL": "axe",
  "2H_DUALAXE_KEEPER": "axe",
  "2H_AXE_AVALON": "axe",
  "2H_SCYTHE_CRYSTAL": "axe",
  "MAIN_SWORD": "sword",
  "2H_CLAYMORE": "sword",
  "2H_DUALSWORD": "sword",
  "MAIN_SCIMITAR_MORGANA": "sword",
  "2H_CLEAVER_HELL": "sword",
  "2H_DUALSCIMITAR_UNDEAD": "sword",
  "2H_CLAYMORE_AVALON": "sword",
  "MAIN_SWORD_CRYSTAL": "sword",
  "2H_QUARTERSTAFF": "quarterstaff",
  "2H_IRONCLADEDSTAFF": "quarterstaff",
  "2H_DOUBLEBLADEDSTAFF": "quarterstaff",
  "2H_COMBATSTAFF_MORGANA": "quarterstaff",
  "2H_TWINSCYTHE_HELL": "quarterstaff",
  "2H_ROCKSTAFF_KEEPER": "quarterstaff",
  "2H_QUARTERSTAFF_AVALON": "quarterstaff",
  "2H_DOUBLEBLADEDSTAFF_CRYSTAL": "quarterstaff",
  "MAIN_HAMMER": "hammer",
  "2H_POLEHAMMER": "hammer",
  "2H_HAMMER": "hammer",
  "2H_HAMMER_UNDEAD": "hammer",
  "2H_DUALHAMMER_HELL": "hammer",
  "2H_RAM_KEEPER": "hammer",
  "2H_HAMMER_AVALON": "hammer",
  "2H_HAMMER_CRYSTAL": "hammer",
  "MAIN_MACE": "mace",
  "2H_MACE": "mace",
  "2H_FLAIL": "mace",
  "MAIN_ROCKMACE_KEEPER": "mace",
  "MAIN_MACE_HELL": "mace",
  "2H_MACE_MORGANA": "mace",
  "2H_DUALMACE_AVALON": "mace",
  "MAIN_MACE_CRYSTAL": "mace",
  "2H_KNUCKLES_SET1": "knuckles",
  "2H_KNUCKLES_SET2": "knuckles",
  "2H_KNUCKLES_SET3": "knuckles",
  "2H_KNUCKLES_KEEPER": "knuckles",
  "2H_KNUCKLES_HELL": "knuckles",
  "2H_KNUCKLES_MORGANA": "knuckles",
  "2H_KNUCKLES_AVALON": "knuckles",
  "2H_KNUCKLES_CRYSTAL": "knuckles",
  "2H_SHAPESHIFTER_SET1": "shapeshifterstaff",
  "2H_SHAPESHIFTER_SET2": "shapeshifterstaff",
  "2H_SHAPESHIFTER_SET3": "shapeshifterstaff",
  "2H_SHAPESHIFTER_MORGANA": "shapeshifterstaff",
  "2H_SHAPESHIFTER_HELL": "shapeshifterstaff",
  "2H_SHAPESHIFTER_KEEPER": "shapeshifterstaff",
  "2H_SHAPESHIFTER_AVALON": "shapeshifterstaff",
  "2H_SHAPESHIFTER_CRYSTAL": "shapeshifterstaff",
};

/** ID 里能看出家族的词（清单外的新武器用）：2H_HOLYSTAFF_xxx → holystaff */
const FAMILY_HINTS: Array<[RegExp, string]> = [
  [/CROSSBOW|REPEATINGCROSSBOW/, 'crossbow'],
  [/BOW/, 'bow'],
  [/CURSEDSTAFF|CURSESTAFF/, 'cursestaff'],
  [/FIRESTAFF|INFERNOSTAFF/, 'firestaff'],
  [/FROSTSTAFF|ICEGAUNTLETS|ICECRYSTAL|GLACIALSTAFF/, 'froststaff'],
  [/ARCANESTAFF|ENIGMATIC|ARCANE_RINGPAIR/, 'arcanestaff'],
  [/HOLYSTAFF|DIVINESTAFF/, 'holystaff'],
  [/NATURESTAFF|WILDSTAFF/, 'naturestaff'],
  [/DAGGER|CLAWPAIR|DUALSICKLE/, 'dagger'],
  [/SPEAR|GLAIVE|HARPOON|TRIDENT/, 'spear'],
  [/AXE|HALBERD|SCYTHE/, 'axe'],
  [/SWORD|CLAYMORE|DUALSCIMITAR|CLEAVER/, 'sword'],
  [/QUARTERSTAFF|IRONCLADEDSTAFF|DOUBLEBLADEDSTAFF|COMBATSTAFF|TWINSCYTHE|ROCKSTAFF/, 'quarterstaff'],
  [/HAMMER|RAM_KEEPER/, 'hammer'],
  [/MACE|FLAIL/, 'mace'],
  [/KNUCKLES/, 'knuckles'],
  [/SHAPESHIFTER/, 'shapeshifterstaff'],
];

export function weaponFamilyOf(weaponId: string): string {
  if (WEAPON_FAMILY[weaponId]) return WEAPON_FAMILY[weaponId];
  return FAMILY_HINTS.find(([re]) => re.test(weaponId))?.[1] ?? 'other';
}

/** 是不是战斗武器的基础 ID（排除采集工具） */
export function isCombatWeapon(weaponId: string): boolean {
  return /^(2H|MAIN)_[A-Z0-9_]+$/.test(weaponId) && !/^(2H|MAIN)_TOOL_/.test(weaponId);
}

/**
 * 战座（BM 位置用，武器库里的「战座」类）：每种只放最高级（赛季战座是水晶级）。
 * ID 是完整物品 ID（带阶 / UNIQUE_，号令猛犸象只有 @1），名字去掉了「水晶 / 禅师级」。来自 ao-bin-dumps 的 items.json。
 */
export const BATTLE_MOUNTS: Array<{ id: string; en: string; zh: string; ko: string }> = [
  { id: "UNIQUE_MOUNT_BEHEMOTH_CRYSTAL", en: "Behemoth", zh: "巨兽", ko: "베헤모스" },
  { id: "UNIQUE_MOUNT_ENT_CRYSTAL", en: "Ancient Ent", zh: "远古树人", ko: "고대 엔트" },
  { id: "UNIQUE_MOUNT_JUGGERNAUT_CRYSTAL", en: "Juggernaut", zh: "巨型魔像", ko: "저거너트" },
  { id: "UNIQUE_MOUNT_BASTION_CRYSTAL", en: "Roving Bastion", zh: "机动堡垒", ko: "방랑하는 요새" },
  { id: "UNIQUE_MOUNT_BEETLE_CRYSTAL", en: "Colossus Beetle", zh: "甲虫巨像", ko: "거대 딱정벌레" },
  { id: "UNIQUE_MOUNT_TANKBEETLE_CRYSTAL", en: "Phalanx Beetle", zh: "方阵甲虫", ko: "팔랑크스 딱정벌레" },
  { id: "UNIQUE_MOUNT_ARMORED_EAGLE_CRYSTAL", en: "Battle Eagle", zh: "战鹰", ko: "배틀 이글" },
  { id: "UNIQUE_MOUNT_TOWER_CHARIOT_CRYSTAL", en: "Tower Chariot", zh: "塔式战车", ko: "타워 전차" },
  { id: "UNIQUE_MOUNT_BATTLESPIDER_CRYSTAL", en: "Goliath Horseeater", zh: "巨型食马蜘蛛", ko: "골리앗 호스이터" },
  { id: "UNIQUE_MOUNT_RHINO_SEASON_CRYSTAL", en: "Battle Rhino", zh: "战斗犀牛", ko: "배틀 라이노" },
  { id: "T8_MOUNT_MAMMOTH_BATTLE@1", en: "Command Mammoth", zh: "号令猛犸象", ko: "지휘 맘모스" },
  { id: "T7_MOUNT_SWAMPDRAGON_BATTLE", en: "Flame Basilisk", zh: "烈焰蛇怪", ko: "화염의 바실리스크" },
  { id: "T7_MOUNT_ARMORED_SWAMPDRAGON_BATTLE", en: "Venom Basilisk", zh: "毒液蛇怪", ko: "독 바실리스크" },
  { id: "T6_MOUNT_SIEGE_BALLISTA", en: "Siege Ballista", zh: "攻城弩炮", ko: "공성포" },
];

const MOUNT_IDS = new Set(BATTLE_MOUNTS.map(m => m.id));

/** 是不是战座（完整物品 ID，不能去掉阶 / 附魔） */
export function isBattleMount(id: string): boolean {
  return MOUNT_IDS.has(id);
}

export function battleMountName(id: string, lang: 'zh' | 'en' | 'ko'): string | null {
  const mount = BATTLE_MOUNTS.find(m => m.id === id);
  return mount ? mount[lang] : null;
}

/** 位置上存的「武器」→ 取图 / 查名字用的物品 ID：武器统一 8.0（T8_xxx），战座本身就是完整 ID */
export function weaponItemId(id: string): string {
  return isBattleMount(id) ? id : `T8_${id}`;
}
