import { readVolume, type Diagnosis } from "./volume.js";
import { digest, integer, MAX_VOLUMES } from "./wire.js";

export interface SectionState {
  number: number;
  offset: number;
  left: "missing" | "bad" | "readable";
  right: "missing" | "bad" | "readable";
  samePayload: boolean | null;
  detail: string[];
}

export function compareOriginals(left: Buffer, right: Buffer, maxRows: number) {
  integer(maxRows, 1, 200, "maximum compared sections");
  const old = readVolume(left);
  const newer = readVolume(right);
  if (old.volume !== newer.volume) {
    return { match: false as const, reason: "different volume identifiers" };
  }
  const knownA = new Map(old.sections.map(row => [row.pointer.section, row]));
  const knownB = new Map(newer.sections.map(row => [row.pointer.section, row]));
  const broken = (rows: Diagnosis[]) => {
    const found = new Map<number, Diagnosis[]>();
    for (const row of rows) {
      const list = found.get(row.number) ?? [];
      list.push(row);
      found.set(row.number, list);
    }
    return found;
  };
  const wrongA = broken(old.bad);
  const wrongB = broken(newer.bad);
  const all = Array.from(new Set([...knownA.keys(), ...knownB.keys(), ...wrongA.keys(), ...wrongB.keys()])).sort((a, b) => a - b);
  const rows: SectionState[] = [];
  const totals = { same: 0, changed: 0, unreadable: 0 };
  for (const n of all) {
    const a = knownA.get(n);
    const b = knownB.get(n);
    const left = a ? "readable" : wrongA.has(n) ? "bad" : "missing";
    const right = b ? "readable" : wrongB.has(n) ? "bad" : "missing";
    const identical = a && b ? a.pointer.digest === b.pointer.digest : null;
    totals[identical === null ? "unreadable" : identical ? "same" : "changed"]++;
    if (rows.length < maxRows) {
      rows.push({ number: n, left, right, samePayload: identical,
        offset: a?.pointer.start ?? b?.pointer.start ?? wrongA.get(n)?.[0].offset ?? wrongB.get(n)![0].offset,
        detail: [...(wrongA.get(n) ?? []).map(r => "prior: " + r.reason),
          ...(wrongB.get(n) ?? []).map(r => "current: " + r.reason)] });
    }
  }
  return { match: true as const, volume: old.volume, sameEncoding: old.edition === newer.edition, totals,
    count: all.length, omitted: all.length - rows.length, rows };
}

export function catalogCopies(files: readonly Buffer[]) {
  if (!files.length || files.length > MAX_VOLUMES) {
    throw new RangeError("invalid comparison count");
  }
  const indexed = new Map<number, { byDigest: Map<string, number[]>; slots: number[]; editions: Set<number> }>();
  const rejected = [];
  for (const [i, raw] of files.entries()) {
    try {
      const volume = readVolume(raw);
      const group: { byDigest: Map<string, number[]>; slots: number[]; editions: Set<number> } = indexed.get(volume.volume) ?? { byDigest: new Map(), slots: [], editions: new Set() };
      const id = digest(raw);
      const locations = group.byDigest.get(id) ?? [];
      locations.push(i);
      group.byDigest.set(id, locations);
      group.slots.push(i);
      group.editions.add(volume.edition);
      indexed.set(volume.volume, group);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      rejected.push({ index: i, reason: error.message });
    }
  }
  return { rejected, volumes: Array.from(indexed).sort(([a],[b]) => a-b).map(([id, info]) => ({
    id, editions: Array.from(info.editions).sort(), slots: info.slots,
    copies: Array.from(info.byDigest, ([digest, physical]) => ({ digest, physical })),
    contested: info.byDigest.size > 1,
  })) };
}
