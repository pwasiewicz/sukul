export type ToastKind = "success" | "error" | "warning" | "info";

export interface Toast {
  message: string;
  kind: ToastKind;
}

export type ThemeName = "mocha" | "latte" | "gray";
export type MonacoThemeName = string;
