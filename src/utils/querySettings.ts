// Limit wierszy na result set (0 = bez limitu). Backend ucina wynik i ustawia
// `truncated`, zeby SELECT * na wielkiej tabeli nie zabil pamieci ani WebView.
export const MAX_ROWS_OPTIONS = [1_000, 10_000, 50_000, 100_000, 0] as const;
export const DEFAULT_MAX_ROWS = 10_000;

const LS_MAX_ROWS = "sukul-max-rows";

export function getMaxRows(): number {
  try {
    const v = Number(localStorage.getItem(LS_MAX_ROWS));
    return (MAX_ROWS_OPTIONS as readonly number[]).includes(v) && localStorage.getItem(LS_MAX_ROWS) !== null
      ? v
      : DEFAULT_MAX_ROWS;
  } catch {
    return DEFAULT_MAX_ROWS;
  }
}

export function setMaxRows(value: number): void {
  try {
    localStorage.setItem(LS_MAX_ROWS, String(value));
  } catch {
    // localStorage niedostepny - zostaje domyslny limit
  }
}

export function formatRowLimit(value: number): string {
  return value === 0 ? "Unlimited" : value.toLocaleString("en-US");
}

// --- Przelaczniki edytora (localStorage, domyslnie wlaczone) ---

function getFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function setFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // localStorage niedostepny
  }
}

const LS_BLANK_LINE = "sukul-blank-line-separates";
const LS_PARAMS = "sukul-query-params";

/** Pusta linia rozdziela zapytania przy Ctrl+Enter (zapytanie pod kursorem). */
export const getBlankLineSeparates = () => getFlag(LS_BLANK_LINE, true);
export const setBlankLineSeparates = (v: boolean) => setFlag(LS_BLANK_LINE, v);

/** Parametry `:name` — przed uruchomieniem pytaj o wartosci. */
export const getParamsEnabled = () => getFlag(LS_PARAMS, true);
export const setParamsEnabled = (v: boolean) => setFlag(LS_PARAMS, v);

// --- Wartosci parametrow :name (pamietane miedzy uruchomieniami, w localStorage — bez szyfrowania) ---

const LS_PARAM_VALUES = "sukul-param-values";
const MAX_PARAM_VALUES = 200;

export function loadParamValues(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(LS_PARAM_VALUES) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Zapisuje wartosci; ostatnio uzyte na koncu, przy przekroczeniu limitu odpadaja najstarsze. */
export function saveParamValues(values: Record<string, string>): void {
  try {
    const all = loadParamValues();
    for (const [name, value] of Object.entries(values)) {
      delete all[name]; // przesun na koniec (kolejnosc kluczy = kolejnosc uzycia)
      all[name] = value;
    }
    const entries = Object.entries(all).slice(-MAX_PARAM_VALUES);
    localStorage.setItem(LS_PARAM_VALUES, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // localStorage niedostepny
  }
}
