import type { Climate } from "../roll/climate.js";
import { manifestKey, type Manifest } from "../roll/manifest.js";
import { readVolume, type Tagged, type Volume } from "../roll/volume.js";
import { MAX_REQUEST, MAX_VOLUMES, type Pointer } from "../roll/wire.js";

type Note = { input: number; volume?: number; reason: string };
export type Document<T extends Manifest = Manifest> = { value: T; pointers: Pointer[] };
export interface Archive {
  files: Map<number, Volume>;
  copies: Map<number, number>;
  documents: Map<string, Document>;
  disputed: Map<string, Document[]>;
  probes: Map<string, Tagged<{ kind: "climate"; climate: Climate }>[]>;
  notes: Note[];
}

function collect(docs: Map<string, Document[]>, row: Tagged<Manifest>) {
  const name = manifestKey(row.value);
  const entry = docs.get(name) ?? [];
  const equivalent = entry.find(doc => JSON.stringify(doc.value) === JSON.stringify(row.value));
  if (equivalent) {
    equivalent.pointers.push(row.pointer);
  } else {
    entry.push({ value: row.value, pointers: [row.pointer] });
  }
  docs.set(name, entry);
}

export function archive(inputs: readonly Buffer[]): Archive {
  if (inputs.length > MAX_VOLUMES || inputs.reduce((total, raw) => total + raw.length, 0) > MAX_REQUEST) {
    throw new RangeError("archive capacity exceeded");
  }
  const candidates = new Map<number, { at: number; volume: Volume }[]>();
  const notes: Note[] = [];
  for (const [at, raw] of inputs.entries()) {
    try {
      const volume = readVolume(raw);
      const same = candidates.get(volume.volume) ?? [];
      same.push({ at, volume });
      candidates.set(volume.volume, same);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      notes.push({ input: at, reason: error.message });
    }
  }
  const found: Archive = { files: new Map(), copies: new Map(), documents: new Map(), disputed: new Map(), probes: new Map(), notes };
  const docs = new Map<string, Document[]>();
  let count = 0;
  for (const [id, same] of Array.from(candidates).sort(([a], [b]) => a - b)) {
    const first = same[0].volume;
    if (same.some(row => row.volume.digest !== first.digest)) {
      notes.push(...same.map(row => ({ input: row.at, volume: id, reason: "two distinct originals claim this volume" })));
      continue;
    }
    found.files.set(id, first);
    found.copies.set(id, same.length - 1);
    for (const row of first.sections) {
      if (row.value.kind === "climate") {
        const { probe, samples } = row.value.climate;
        count += samples.length;
        if (count > 400_000) {
          throw new RangeError("archive sample capacity exceeded");
        }
        const list = found.probes.get(probe) ?? [];
        list.push({ value: row.value, pointer: row.pointer });
        found.probes.set(probe, list);
      } else {
        collect(docs, { value: row.value, pointer: row.pointer });
      }
    }
  }
  for (const [key, variants] of docs) {
    if (variants.length === 1) {
      found.documents.set(key, variants[0]);
    } else {
      found.disputed.set(key, variants);
    }
  }
  notes.sort((a, b) => a.input - b.input);
  return found;
}

export function documents<T extends Manifest["kind"]>(input: Archive, kind: T) {
  return Array.from(input.documents.values()).filter(
    (row): row is Document<Extract<Manifest, { kind: T }>> => row.value.kind === kind,
  );
}

export function originalInventory(input: Archive) {
  return {
    volumes: Array.from(input.files.values()).map(item => ({ id: item.volume,
      digest: item.digest, edition: item.edition, records: item.sections.length, duplicates: input.copies.get(item.volume),
      rejected: item.bad })),
    disputeKeys: Array.from(input.disputed.keys()).sort(),
    probes: Array.from(input.probes.entries()).sort(([a], [b]) => a.localeCompare(b, "en")).map(([probe, results]) => ({
      probe, samples: results.reduce((sum, result) => sum + result.value.climate.samples.length, 0),
    })),
    notes: input.notes,
  };
}
