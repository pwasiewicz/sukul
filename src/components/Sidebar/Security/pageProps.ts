// Propsy stron okna Security (wspolne dla silnikow).

import type { OptionsFor, Principal, SecurityOptions } from "../../../types/database";

export interface PageProps {
  page: string;
  value: Principal;
  isNew: boolean;
  /** Stan z serwera (null = nowy obiekt) */
  original: Principal | null;
  options: SecurityOptions;
  onChange: (p: Principal) => void;
  password: string;
  confirm: string;
  onPassword: (v: string) => void;
  onConfirm: (v: string) => void;
}

export type TypedPageProps<T extends Principal> = Omit<PageProps, "value" | "options"> & {
  value: T;
  options: OptionsFor<T["kind"]>;
};
