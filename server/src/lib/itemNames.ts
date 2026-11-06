export type Locale = 'zh' | 'en' | 'ko';

/**
 * 物品 ID → 人能一眼看懂的名字（**纯函数**，不碰数据库、不发请求）。
 *
 * ## 为什么要这么显示
 *
 * 库里存的是官方 unique name：`T6_2H_CURSEDSTAFF_MORGANA@2`。
 * 官方自己给的中文名是「大师级天谴法杖」，附魔要另加后缀（游戏里就是 `.2`）。
 * 管理员要拿这个 ID 去游戏里对照、去市场查价，所以显示成：
 *
 * ```
 * T6_2H_CURSEDSTAFF_MORGANA@2   →   6.2 天谴法杖
 * ```
 *
 * 规则（用户明确要求）：
 *   - **前缀写 `等级.附魔`**：`6.2` = T6 附魔 2；没附魔就是 `8.0`（写 `.0` 更利于对照）；
 *   - **去掉官方的等级形容词**：`大师级天谴法杖` → `天谴法杖`
 *     （前面已经有 `6` 了，再写"大师级"是同一件事说两遍，还占格数）；
 *   - **原始 ID 不丢**：弹窗的说明行、网页的 tooltip、CSV 的 itemId 列都保留它 ——
 *     手工价目表、行情查询都是按 ID 走的，对账只能靠 ID。
 *
 * ## ⚠️ 一个踩过的坑
 *
 * 官方接口的 key 是**完整 unique name（含 `T6_` 前缀）**：
 * `items/T6_2H_CURSEDSTAFF_MORGANA/data`。
 * 别按"T6_ 后面那截"（`2H_CURSEDSTAFF_MORGANA`）去查 —— 那个 key 不存在，
 * 会静默退化成"没有名字"。`splitItemId().lookupKey` 就是给这件事准备的。
 */

/** 官方 `localizedNames` 的原文（语言代码 → 名字） */
export type LocalizedNames = Record<string, string>;

/** 官方语言代码（引擎只用这三种；其余留着以后加） */
export const NAME_LOCALES: Record<Locale, string> = {
  zh: 'ZH-CN',
  en: 'EN-US',
  ko: 'KO-KR',
};

/** 本语言没有名字时依次退到哪种（韩文界面先退英文，韩国玩家看英文比看中文容易） */
const FALLBACKS: Record<Locale, Locale[]> = {
  zh: ['en'],
  en: ['zh'],
  ko: ['en', 'zh'],
};

/**
 * 官方的"等级形容词"——显示时要去掉的那部分。
 *
 * 只列**确认在用的**：中文 / 英文 / 韩文 T2~T8（韩文取自官方 items.json 的 KO-KR）。T1 不参与补装（装备从 T4 起）。
 * ⚠️ 去掉之前必须**真的以它开头**才去，否则会误伤（例如"专家级…"只对 T5 生效）。
 */
const TIER_WORDS: Record<Locale, Record<number, string>> = {
  zh: {
    2: '新手级',
    3: '见习级',
    4: '老手级',
    5: '专家级',
    6: '大师级',
    7: '宗师级',
    8: '禅师级',
  },
  en: {
    2: "Novice's ",
    3: "Journeyman's ",
    4: "Adept's ",
    5: "Expert's ",
    6: "Master's ",
    7: "Grandmaster's ",
    8: "Elder's ",
  },
  ko: {
    2: '초심자의 ',
    3: '장인의 ',
    4: '숙련자의 ',
    5: '전문가의 ',
    6: '마스터의 ',
    7: '그랜드 마스터의 ',
    8: '장로의 ',
  },
};

export interface ParsedItemId {
  /** 原始 ID（`T6_2H_CURSEDSTAFF_MORGANA@2`） */
  raw: string;
  /**
   * ★ 查官方名字用的 key：**含 T 前缀、去掉 @N**。
   * `T6_2H_CURSEDSTAFF_MORGANA`
   */
  lookupKey: string;
  /** 等级（`T6` → 6）；ID 里没有 `T<n>_` 时为 null */
  tier: number | null;
  /** 附魔等级（`@2` → 2）；没有后缀时 0 */
  enchant: number;
}

/** 解析一个 itemId（纯字符串处理，任何输入都不会抛错） */
export function splitItemId(itemId: string): ParsedItemId {
  const raw = (itemId ?? '').trim();
  const at = raw.indexOf('@');

  const lookupKey = at === -1 ? raw : raw.slice(0, at);
  const enchantRaw = at === -1 ? '' : raw.slice(at + 1);

  const tierMatch = /^T(\d+)_/.exec(lookupKey);
  const enchant = /^\d+$/.test(enchantRaw) ? Number(enchantRaw) : 0;

  return {
    raw,
    lookupKey,
    tier: tierMatch ? Number(tierMatch[1]) : null,
    enchant,
  };
}

/** 去掉官方名字开头的等级形容词（`大师级天谴法杖` → `天谴法杖`） */
export function stripTierWord(name: string, tier: number | null, locale: Locale): string {
  if (tier === null) return name;

  // 韩文 T7 官方有两种写法：「그랜드 마스터의」和少数的「그랜드마스터의」
  const words = [TIER_WORDS[locale]?.[tier], locale === 'ko' && tier === 7 ? '그랜드마스터의 ' : undefined];
  const word = words.find(w => w && name.startsWith(w));
  if (!word) return name;

  const stripped = name.slice(word.length).trim();
  // 万一整个名字就是那个词（理论上不会有），保留原文更安全
  return stripped || name;
}

/** `6.2` / `8.0` 这种前缀 */
export function tierEnchantLabel(tier: number | null, enchant: number): string {
  if (tier === null) return enchant > 0 ? `.${enchant}` : '';
  return `${tier}.${enchant}`;
}

export interface ItemLabelOptions {
  /** 是否去掉等级形容词（默认 true —— 用户要的 `6.2 天谴法杖`） */
  stripTier?: boolean;
  /**
   * 是否去掉 `6.2` 这种阶级/附魔前缀（默认 false）。
   *
   * 装备统计页勾了"合并同名装备"之后，一行里躺着的是**同一件装备的各个档位**，
   * 再写 `6.3` 就自相矛盾了 —— 用户 2026-10 的要求："显示一个名字就行"。
   */
  omitTier?: boolean;
}

/**
 * 拼出显示用的名字：`6.2 天谴法杖`。
 *
 * 降级链（**任何一步失败都不会抛错**，最差回到原始 ID —— 显示层绝不能因为
 * 查不到名字就让卡片/弹窗渲染失败）：
 *   1. 官方名字（本语言）→ `6.2 天谴法杖`
 *   2. 官方名字（另一种语言，表里有但本语言缺）→ 用那个
 *   3. 没有名字但有等级 → `6.2 T6_2H_CURSEDSTAFF_MORGANA`（前缀仍然是管理员最需要的）
 *   4. 什么都没有 → 原始 ID
 */
export function formatItemLabel(
  itemId: string,
  names: LocalizedNames | null | undefined,
  locale: Locale,
  options: ItemLabelOptions = {}
): string {
  const parsed = splitItemId(itemId);
  const prefix = options.omitTier ? '' : tierEnchantLabel(parsed.tier, parsed.enchant);

  const sourceLocale = [locale, ...FALLBACKS[locale]].find(l => names?.[NAME_LOCALES[l]]) ?? locale;
  const localized = names?.[NAME_LOCALES[sourceLocale]] ?? null;

  if (!localized) {
    // 没有名字：前缀照给（管理员看 `6.2` 就知道是哪件档位），后面跟原始 ID 便于对照
    return prefix ? `${prefix} ${itemId}` : itemId;
  }

  // ⚠️ 去等级词必须用**这个名字本来那种语言**的词表：
  //    退化成英文名却拿中文词表去切，会切出 "6.2 Master's Thing" 这种半截货。
  const strip = options.stripTier ?? true;
  const name = strip ? stripTierWord(localized, parsed.tier, sourceLocale) : localized;

  return prefix ? `${prefix} ${name}` : name;
}

/** 把库里存的 `namesJson` 解析成对象（坏数据当"没有名字"，不抛错） */
export function parseNamesJson(namesJson: string | null | undefined): LocalizedNames | null {
  if (!namesJson) return null;

  try {
    const parsed = JSON.parse(namesJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

    const out: LocalizedNames = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim()) out[key] = value;
    }

    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** 这个官方名字里有没有本语言的名字（`missing` 报告用） */
export function hasLocaleName(names: LocalizedNames | null | undefined, locale: Locale): boolean {
  return Boolean(names?.[NAME_LOCALES[locale]]);
}
