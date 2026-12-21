// localStorage w pamieci (Node bez --localstorage-file ma tylko ostrzegajacy stub);
// czyszczony przed kazdym testem, zeby ustawienia nie przeciekaly miedzy testami.
import { beforeEach } from "vitest";

class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  clear() { this.data.clear(); }
  getItem(key: string) { return this.data.get(key) ?? null; }
  key(index: number) { return [...this.data.keys()][index] ?? null; }
  removeItem(key: string) { this.data.delete(key); }
  setItem(key: string, value: string) { this.data.set(key, String(value)); }
}

Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true, writable: true });

beforeEach(() => localStorage.clear());
