/**
 * Jaccard similarity over character bigrams — a crude "did anyone say anything
 * new" check. Whitespace is dropped first so re-wrapped text still counts
 * as the same contribution.
 */
export function similarity(a, b) {
  const grams = (s) => {
    const g = new Set();
    const t = String(s || '').replace(/\s+/g, '');
    for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2));
    return g;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}
