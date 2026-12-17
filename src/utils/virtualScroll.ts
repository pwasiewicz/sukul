// Wirtualizacja list wyzszych niz limit wysokosci elementu w przegladarce (~33,5 mln px w
// Chromium/WebKit): powyzej MAX_SCROLL_HEIGHT pozycja scrolla jest skalowana na indeks wiersza.

export const MAX_SCROLL_HEIGHT = 15_000_000;

export interface VirtualWindow {
  /** Pierwszy i za-ostatni renderowany wiersz */
  start: number;
  end: number;
  /** Wysokosc odstepow nad i pod renderowanymi wierszami */
  top: number;
  bottom: number;
  /** Wierszy na piksel scrolla / wierszy na piksel tresci (1 = bez skalowania) */
  scale: number;
}

export function needsScaling(total: number, rowHeight: number): boolean {
  return total * rowHeight > MAX_SCROLL_HEIGHT;
}

/** Okno dla listy skalowanej — liczone co klatke z dokladnej pozycji scrolla. */
export function scaledWindow(
  scrollTop: number,
  viewHeight: number,
  total: number,
  rowHeight: number,
  overscan: number
): VirtualWindow {
  const full = total * rowHeight;
  const viewH = Math.max(1, Math.min(viewHeight, MAX_SCROLL_HEIGHT - 1));
  const scale = (full - viewH) / (MAX_SCROLL_HEIGHT - viewH);
  const exact = (scrollTop * scale) / rowHeight;
  const first = Math.floor(exact);
  const start = Math.max(0, first - overscan);
  const end = Math.min(total, first + Math.ceil(viewH / rowHeight) + overscan + 1);
  // Wiersz `first` lezy dokladnie przy gornej krawedzi widoku (z ulamkiem)
  const top = Math.max(0, scrollTop - (exact - start) * rowHeight);
  const bottom = Math.max(0, MAX_SCROLL_HEIGHT - top - (end - start) * rowHeight);
  return { start, end, top, bottom, scale };
}

/** scrollTop, przy ktorym wiersz `row` jest u gory widoku (lista skalowana). */
export function scaledScrollTopFor(row: number, viewHeight: number, total: number, rowHeight: number): number {
  const full = total * rowHeight;
  const viewH = Math.max(1, Math.min(viewHeight, MAX_SCROLL_HEIGHT - 1));
  const scale = (full - viewH) / (MAX_SCROLL_HEIGHT - viewH);
  return (row * rowHeight) / scale;
}
