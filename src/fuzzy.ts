/** Fuzzy path ranking for @file suggestions. */

/** How well a path matches what was typed (higher is better), or null when it does not. */
export function fuzzyScore(query: string, target: string): number | null {
  const needle = query.toLowerCase();
  const hay = target.toLowerCase();
  const trimmed = hay.endsWith("/") ? hay.slice(0, -1) : hay;
  const base = trimmed.lastIndexOf("/") + 1;
  const length = hay.length / 100;
  if (needle === "") return -(hay.split("/").length * 10) - length;
  const inName = hay.indexOf(needle, base);
  if (inName >= 0) return (inName === base ? 2000 : 1500) - length;
  const inPath = hay.indexOf(needle);
  if (inPath >= 0) return (inPath === 0 ? 1200 : 1000) - length;
  // Letters in order: try the file name first, then the whole path.
  return subsequence(needle, hay, target, base, 500) ?? subsequence(needle, hay, target, 0, 0);
}

function subsequence(needle: string, hay: string, original: string, from: number, bonus: number): number | null {
  let score = bonus - hay.length / 100;
  let last = from - 1;
  for (const char of needle) {
    const at = hay.indexOf(char, last + 1);
    if (at < 0) return null;
    const before = original[at - 1];
    const starts = before === undefined || "/_-. ".includes(before) || (original[at] !== hay[at] && before === hay[at - 1]);
    if (at === last + 1) score += 8;
    else score -= Math.min(5, at - last - 1);
    if (starts) score += 10;
    last = at;
  }
  return score;
}

export function fuzzyRank(query: string, entries: Iterable<string>, limit: number): string[] {
  const scored: [number, string][] = [];
  for (const entry of entries) {
    const score = fuzzyScore(query, entry);
    if (score !== null) scored.push([score, entry]);
  }
  scored.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
  return scored.slice(0, limit).map((s) => s[1]);
}
