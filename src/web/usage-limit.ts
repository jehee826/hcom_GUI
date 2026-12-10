export type UsageLimit = 'quota' | 'rate';
export function usageLimit(value: string | null | undefined): UsageLimit | null {
  if (!value) return null;
  if (/usage[_ -]?limit|insufficient[_ -]quota|resource[_ -]exhausted|quota.{0,80}(?:exhaust|exceed|deplet|reached)|(?:exhaust|exceed).{0,80}quota|(?:third.party|model|token).{0,40}quota|(?:credit|balance).{0,40}(?:insufficient|exhaust|deplet)|no.{0,20}(?:remaining.{0,10})?(?:credits|quota)|(?:사용량|할당량).{0,30}(?:소진|초과|부족)/is.test(value)) return 'quota';
  if (/rate[_ -]?limit|too many requests|(?:code|status|HTTP)["'\s:=-]+429\b/i.test(value)) return 'rate';
  return null;
}

/** 정상 답변에서 사용량을 설명하는 문장은 오류로 바꾸지 않는다. */
export function structuredUsageLimit(value: string | null | undefined): UsageLimit | null {
  if (!value) return null;
  try {
    const record = JSON.parse(value.trim());
    const pending = [record];
    for (let depth = 0; pending.length && depth < 6; depth++) {
      const item = pending.shift();
      if (!item || typeof item !== 'object') continue;
      if (item.error || item.status === 'ERROR' || item.type === 'error' || Number(item.code) >= 400) return usageLimit(value);
      if (item.result) pending.push(item.result);
    }
  } catch {}
  return null;
}
