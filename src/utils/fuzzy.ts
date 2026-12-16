// Dopasowanie "fuzzy" w stylu Ctrl+P z IDE: znaki zapytania po kolei w tekscie,
// premie za ciaglosc, poczatek slowa (`_`, `.`, camelCase) i prefiks.

export interface FuzzyMatch {
  score: number;
  /** Indeksy dopasowanych znakow w tekscie (do podswietlenia). */
  positions: number[];
}

function isBoundary(text: string, i: number): boolean {
  if (i === 0) return true;
  const prev = text[i - 1];
  const cur = text[i];
  if (prev === "_" || prev === "." || prev === "-" || prev === " " || prev === "$") return true;
  return prev >= "a" && prev <= "z" && cur >= "A" && cur <= "Z";
}

/** `query` musi byc juz zapisane malymi literami. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  if (!query) return { score: 0, positions: [] };
  const lower = text.toLowerCase();

  // Podciag ciagly — najsilniejsze dopasowanie
  const sub = lower.indexOf(query);
  if (sub >= 0) {
    // Podciag w srodku slowa ("ol" w "roles") slabszy niz inicjaly slow ("ol" → Order_Lines)
    let score = 40 + query.length * 4;
    if (sub === 0) score += 120;
    else if (isBoundary(text, sub)) score += 90;
    if (lower.length === query.length) score += 100;
    score -= (lower.length - query.length) * 0.5;
    return { score, positions: Array.from({ length: query.length }, (_, k) => sub + k) };
  }

  // Znaki po kolei: najpierw z preferencja poczatku slowa (np. "ol" → Order_Lines),
  // a gdy przeskok do granicy zostawil za malo tekstu — zwykle zachlanne dopasowanie
  return subsequence(query, text, lower, true) ?? subsequence(query, text, lower, false);
}

function subsequence(query: string, text: string, lower: string, preferBoundary: boolean): FuzzyMatch | null {
  const positions: number[] = [];
  let score = 0;
  let ti = 0;
  for (let qi = 0; qi < query.length; qi++) {
    const ch = query[qi];
    const anywhere = lower.indexOf(ch, ti);
    if (anywhere < 0) return null;
    const prev = positions[positions.length - 1];
    let found = anywhere;
    // Ciaglosc wygrywa z granica slowa
    if (preferBoundary && !(prev !== undefined && anywhere === prev + 1)) {
      for (let k = anywhere; k < lower.length; k++) {
        if (lower[k] === ch && isBoundary(text, k)) {
          found = k;
          break;
        }
      }
    }

    if (prev !== undefined && found === prev + 1) score += 6;
    if (isBoundary(text, found)) score += 8;
    if (found === 0) score += 10;
    score += 1;
    if (prev !== undefined) score -= Math.min(found - prev - 1, 5) * 0.5;
    positions.push(found);
    ti = found + 1;
  }
  // Same poczatki slow = inicjaly (np. "ol" → order_lines)
  if (query.length > 1 && positions.every((p) => isBoundary(text, p))) score += 30;
  score -= (lower.length - query.length) * 0.3;
  return { score, positions };
}
