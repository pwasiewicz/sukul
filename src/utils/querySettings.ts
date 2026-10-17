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
