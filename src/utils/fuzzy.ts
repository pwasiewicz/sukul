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

/** Dopasowanie z pozycjami (do podswietlenia). `query` malymi literami. */
export function fuzzyMatch(query: string, text: string, lower = text.toLowerCase()): FuzzyMatch | null {
  const positions: number[] = [];
  const score = match(query, text, lower, positions);
  return score === null ? null : { score, positions };
}

/** Sam wynik, bez alokacji — do filtrowania dziesiatek tysiecy elementow na klawisz.
 *  `lower` = `text.toLowerCase()` policzone wczesniej. */
export function fuzzyScore(query: string, text: string, lower: string): number | null {
  return match(query, text, lower, null);
}

function match(query: string, text: string, lower: string, positions: number[] | null): number | null {
  if (!query) return 0;

  // Podciag ciagly — najsilniejsze dopasowanie
  const sub = lower.indexOf(query);
  if (sub >= 0) {
    // Podciag w srodku slowa ("ol" w "roles") slabszy niz inicjaly slow ("ol" → Order_Lines)
    let score = 40 + query.length * 4;
    if (sub === 0) score += 120;
    else if (isBoundary(text, sub)) score += 90;
    if (lower.length === query.length) score += 100;
    score -= (lower.length - query.length) * 0.5;
    if (positions) for (let k = 0; k < query.length; k++) positions.push(sub + k);
    return score;
  }

  // Znaki po kolei: najpierw z preferencja poczatku slowa (np. "ol" → Order_Lines),
  // a gdy przeskok do granicy zostawil za malo tekstu — zwykle zachlanne dopasowanie
  const first = subsequence(query, text, lower, true, positions);
  if (first !== null) return first;
  if (positions) positions.length = 0;
  return subsequence(query, text, lower, false, positions);
}

function subsequence(
  query: string,
  text: string,
  lower: string,
  preferBoundary: boolean,
  positions: number[] | null
): number | null {
  let score = 0;
  let ti = 0;
  let prev = -1;
  let allBoundary = true;
  for (let qi = 0; qi < query.length; qi++) {
    const ch = query[qi];
    const anywhere = lower.indexOf(ch, ti);
    if (anywhere < 0) return null;
    let found = anywhere;
    // Ciaglosc wygrywa z granica slowa
    if (preferBoundary && !(prev >= 0 && anywhere === prev + 1)) {
      for (let k = anywhere; k < lower.length; k++) {
        if (lower[k] === ch && isBoundary(text, k)) {
          found = k;
          break;
        }
      }
    }

    const boundary = isBoundary(text, found);
    if (prev >= 0 && found === prev + 1) score += 6;
    if (boundary) score += 8;
    else allBoundary = false;
    if (found === 0) score += 10;
    score += 1;
    if (prev >= 0) score -= Math.min(found - prev - 1, 5) * 0.5;
    positions?.push(found);
    prev = found;
    ti = found + 1;
  }
  // Same poczatki slow = inicjaly (np. "ol" → order_lines)
  if (query.length > 1 && allBoundary) score += 30;
  score -= (lower.length - query.length) * 0.3;
  return score;
}
