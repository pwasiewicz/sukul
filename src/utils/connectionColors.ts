/** Paleta kolorow polaczen. W konfiguracji zapisywana jest nazwa, nie hex — paleta moze sie zmienic. */
export const CONNECTION_COLORS = [
  { id: "red", label: "Red (production)", hex: "#e5484d" },
  { id: "orange", label: "Orange", hex: "#f08c2e" },
  { id: "yellow", label: "Yellow", hex: "#d9b52c" },
  { id: "green", label: "Green", hex: "#46a758" },
  { id: "blue", label: "Blue", hex: "#3e83f8" },
  { id: "purple", label: "Purple", hex: "#8e4ec6" },
] as const;

export function connectionColorHex(color: string | undefined | null): string | undefined {
  if (!color) return undefined;
  return CONNECTION_COLORS.find((c) => c.id === color)?.hex;
}
