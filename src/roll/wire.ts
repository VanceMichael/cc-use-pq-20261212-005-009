import { createHash } from "node:crypto";

export const MAX_VOLUME = 8 * 1024 * 1024;
export const MAX_REQUEST = 32 * 1024 * 1024;
export const MAX_SECTIONS = 512;
export const MAX_SAMPLES = 4096;
export const MAX_MINUTE = 10_000_000;
export const MAX_VOLUMES = 32;

export function digest(value: Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

export function integer(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError("invalid " + field);
  }
  return value;
}

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,23}$/.test(value)) {
    throw new RangeError("invalid archive identifier");
  }
  return value;
}

export interface Pointer {
  volume: number;
  section: number;
  start: number;
  end: number;
  digest: string;
}

export function pointerOrder(a: Pointer, b: Pointer) {
  return a.volume - b.volume || a.section - b.section;
}

export function deduplicate(pointers: readonly Pointer[]) {
  const unique = new Map(pointers.map(r => [r.volume + "/" + r.section, r]));
  return Array.from(unique.values()).sort(pointerOrder);
}

export function fields<T extends readonly string[]>(input: unknown, keys: T) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new RangeError("expected a record object");
  }
  const value = input as Record<T[number], unknown>;
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
    throw new RangeError("unexpected properties");
  }
  return value;
}

export function hex(value: unknown) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    throw new RangeError("invalid proof digest");
  }
  return value;
}

export function readPointer(raw: unknown): Pointer {
  const r = fields(raw, ["volume", "section", "start", "end", "digest"] as const);
  const start = integer(r.start, 20, MAX_VOLUME - 1, "proof offset");
  return {
    volume: integer(r.volume, 1, 0xffffffff, "volume"),
    section: integer(r.section, 1, 65535, "section"),
    start, end: integer(r.end, start + 1, MAX_VOLUME, "proof end"), digest: hex(r.digest),
  };
}

export function short(raw: number, field: string) {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(integer(raw, 0, 65535, field));
  return bytes;
}

export function word(raw: number, field: string) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(integer(raw, 0, 0xffffffff, field));
  return bytes;
}

export function temperature(raw: number) {
  return integer(raw, -1000, 1000, "tenths of a degree");
}
