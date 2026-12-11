import { decodeClimate, encodeClimate, type Climate } from "./climate.js";
import { categories, readManifest, type Manifest } from "./manifest.js";
import { digest, integer, MAX_SECTIONS, MAX_VOLUME, type Pointer } from "./wire.js";

type Section = Manifest | { kind: "climate"; climate: Climate };
export type Tagged<T extends Section = Section> = { value: T; pointer: Pointer };
export type Diagnosis = { number: number; offset: number; reason: string };
export interface Volume {
  volume: number;
  edition: 1 | 2;
  digest: string;
  sections: Tagged[];
  bad: Diagnosis[];
}

const magic = "MCL4";
const start = 20;
const width = 20;
const payloadCap = 20_000;
const maxExpanded = 64_000;
const utf = new TextDecoder("utf-8", { fatal: true });

function body(row: Section, byDifference: boolean) {
  if (row.kind === "climate") {
    return { code: 64, material: encodeClimate(row.climate, byDifference) };
  }
  const { kind, ...values } = row;
  const normalized = readManifest(kind, values);
  const { kind: _, ...checked } = normalized;
  return { code: categories.indexOf(kind) + 1, material: Buffer.from(JSON.stringify(checked)) };
}

export function buildVolume(volume: number, edition: 1 | 2, input: Section[]) {
  integer(volume, 1, 0xffffffff, "volume number");
  integer(edition, 1, 2, "volume edition");
  integer(input.length, 0, MAX_SECTIONS, "section count");
  const encoded = input.map(value => body(value, edition === 2));
  const dataAt = start + input.length * width;
  const fileSize = dataAt + encoded.reduce((sum, row) => sum + row.material.length, 0);
  integer(fileSize, dataAt, MAX_VOLUME, "volume size");
  const file = Buffer.alloc(fileSize);
  file.write(magic, 0);
  file.writeUInt8(edition, 4);
  file.writeUInt32LE(volume, 8);
  file.writeUInt16LE(input.length, 12);
  file.writeUInt32LE(dataAt, 16);
  let offset = dataAt;
  for (const [i, { code, material }] of encoded.entries()) {
    const at = start + i * width;
    file.writeUInt16LE(i + 1, at);
    file.writeUInt8(code, at + 2);
    file.writeUInt32LE(offset, at + 4);
    file.writeUInt32LE(material.length, at + 8);
    Buffer.from(digest(material).slice(0, 16), "hex").copy(file, at + 12);
    material.copy(file, offset);
    offset += material.length;
  }
  return file;
}

function readHeader(file: Buffer) {
  if (file.length < start || file.length > MAX_VOLUME || file.toString("ascii", 0, 4) !== magic) {
    throw new RangeError("invalid environmental volume");
  }
  const edition = integer(file.readUInt8(4), 1, 2, "volume edition") as 1 | 2;
  const volume = integer(file.readUInt32LE(8), 1, 0xffffffff, "volume number");
  const count = integer(file.readUInt16LE(12), 0, MAX_SECTIONS, "section count");
  const dataAt = file.readUInt32LE(16);
  if (dataAt !== start + count * width || dataAt > file.length || file[5] || file.readUInt16LE(6) || file.readUInt16LE(14)) {
    throw new RangeError("unusable section directory");
  }
  return { volume, edition, count, dataAt };
}

interface Entry {
  number: number;
  code: number;
  offset: number;
  end: number;
  directory: number;
}

function inspectDirectory(file: Buffer, h: ReturnType<typeof readHeader>, bad: Diagnosis[]) {
  const entries: Entry[] = [];
  const counts = new Map<number, number>();
  for (let i = 0; i < h.count; i++) {
    const directory = start + i * width;
    const number = file.readUInt16LE(directory);
    counts.set(number, (counts.get(number) ?? 0) + 1);
    const offset = file.readUInt32LE(directory + 4);
    const size = file.readUInt32LE(directory + 8);
    if (file[directory + 3] || offset < h.dataAt || size < 1 || size > payloadCap || size > file.length - offset) {
      bad.push({ number, offset, reason: "section out of bounds" });
      continue;
    }
    entries.push({ number, offset, end: offset + size, code: file[directory + 2], directory });
  }
  const rejected = new Set<number>();
  let longest: Entry | undefined;
  for (const next of entries.toSorted((a, b) => a.offset - b.offset || a.end - b.end)) {
    if (longest && longest.end > next.offset) {
      rejected.add(next.directory);
      rejected.add(longest.directory);
    }
    if (!longest || next.end > longest.end) {
      longest = next;
    }
  }
  return entries.filter(row => {
    const reason = !row.number || counts.get(row.number) !== 1 ? "duplicate or zero section"
      : rejected.has(row.directory) ? "overlapping sections" : "";
    if (reason) {
      bad.push({ number: row.number, offset: row.offset, reason });
    }
    return !reason;
  });
}

export function readVolume(file: Buffer): Volume {
  const header = readHeader(file);
  const v: Volume = { volume: header.volume, edition: header.edition, digest: digest(file), sections: [], bad: [] };
  let expanded = 0;
  const ordered = inspectDirectory(file, header, v.bad).sort((a, b) => a.number - b.number);
  for (const { number, offset, end, code, directory } of ordered) {
    const payload = file.subarray(offset, end);
    const full = digest(payload);
    try {
      if (full.slice(0, 16) !== file.toString("hex", directory + 12, directory + 20)) {
        throw new RangeError("section digest differs");
      }
      let value: Section;
      if (code === 64) {
        const climate = decodeClimate(payload, v.edition === 2);
        expanded += climate.samples.length;
        if (expanded > maxExpanded) {
          throw new RangeError("volume sample budget exceeded");
        }
        value = { kind: "climate", climate };
      } else {
        const kind = categories[code - 1];
        if (!kind) {
          throw new RangeError("unknown document type");
        }
        value = readManifest(kind, JSON.parse(utf.decode(payload)));
      }
      v.sections.push({ value, pointer: { volume: v.volume, section: number, start: offset, end, digest: full } });
    } catch (error) {
      if (!(error instanceof RangeError || error instanceof SyntaxError || error instanceof TypeError)) {
        throw error;
      }
      v.bad.push({ number, offset, reason: error.message });
    }
  }
  v.bad.sort((a, b) => a.number - b.number || a.offset - b.offset);
  return v;
}
