// "No invented numbers" check from the design (§5): every money amount in the
// assistant's prose must match a price a tool returned, or an amount the
// shopper typed (e.g. a budget). Unmatched amounts raise a notice in the panel.

const AMOUNT =
  /(?:[$€£¥]|\b(?:USD|EUR|GBP|JPY)\s?)\s?(\d{1,3}(?:[,\s]\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|(\d{1,3}(?:[,.\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s?(?:[$€£¥]|\b(?:USD|EUR|GBP|JPY)\b)/g;

function toNumber(raw: string): number {
  // Treat a trailing ",dd" as decimals (EU style); strip other separators.
  const eu = /,\d{1,2}$/.test(raw);
  const cleaned = eu ? raw.replace(/[.\s]/g, "").replace(",", ".") : raw.replace(/[,\s]/g, "");
  return Number(cleaned);
}

export function extractAmounts(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    const raw = m[1] ?? m[2];
    if (raw === undefined) continue;
    const n = toNumber(raw);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

/**
 * Amounts that aren't a known price, nor the difference between two known
 * prices ("$48.46 more than the A480" is legitimate arithmetic).
 */
export function unmatchedAmounts(text: string, known: Iterable<number>): number[] {
  const knownList = [...known];
  const matches = (n: number) =>
    knownList.some((k) => Math.abs(k - n) < 0.01) ||
    knownList.some((a) => knownList.some((b) => a > b && Math.abs(a - b - n) < 0.01));
  return extractAmounts(text).filter((n) => !matches(n));
}
