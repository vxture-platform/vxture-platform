/**
 * plan-labels.ts — 套餐机器键 → 展示文案
 * @package @vxture/website
 * @layer Presentation
 * @category Marketing / Pricing
 *
 * Chinese metric labels prefer the managed metric catalogue; other languages
 * use their dictionary because the catalogue currently stores Chinese names.
 * Missing labels fall back to the machine key without inventing metric data.
 */

import { useLocale, useTranslations } from "next-intl";

/** 机器键 → 词典键（`governance.quality` → `governance_quality`） */
function toDictKey(key: string): string {
  return key.replace(/[^A-Za-z0-9_]/g, "_");
}

export function usePlanLabels() {
  const t = useTranslations("products.subscription");
  const locale = useLocale();
  return {
    feature: (key: string): string => {
      const dictKey = `featureLabels.${toDictKey(key)}`;
      return t.has(dictKey) ? t(dictKey) : key;
    },
    quota: (key: string, managedLabel?: string): string => {
      if (locale.startsWith("zh") && managedLabel?.trim())
        return managedLabel.trim();
      const dictKey = `quotaLabels.${toDictKey(key)}`;
      return t.has(dictKey) ? t(dictKey) : key;
    },
    /** 枚举型配额值（如 sync.frequency 的 realtime）按键 + 值查词典 */
    quotaValue: (key: string, value: string): string => {
      const dictKey = `quotaValues.${toDictKey(key)}.${toDictKey(value)}`;
      return t.has(dictKey) ? t(dictKey) : value;
    },
  };
}
