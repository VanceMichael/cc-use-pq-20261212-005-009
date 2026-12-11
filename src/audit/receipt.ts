import { deduplicate, digest, fields, hex, identifier, integer, MAX_VOLUME, pointerOrder, readPointer, type Pointer } from "../roll/wire.js";
import { reviewLoan } from "../loan/review.js";
import type { Archive } from "../loan/archive.js";
import type { Phase } from "../loan/custody.js";

interface Body {
  loan: string;
  artifact: string;
  phase: Phase;
  originals: Array<{ id: number; sha: string }>;
  events: Pointer[];
}
export interface Certificate extends Body {
  type: "museum-loan/4";
  digest: string;
}
const seal = (r: Body) => digest(Buffer.from(JSON.stringify(r)));

export function certify(input: Archive, loan: string, phase: Phase): Certificate | null {
  const completed = reviewLoan(input, loan, phase);
  if (!completed.clear || !completed.artifact || !completed.evidence.length) {
    return null;
  }
  const events = deduplicate(completed.evidence);
  const originals = Array.from(new Set(events.map(row => row.volume))).map(id => ({ id, sha: input.files.get(id)!.digest }));
  const value = { loan, artifact: completed.artifact, phase, originals, events };
  const receipt = { type: "museum-loan/4" as const, ...value, digest: seal(value) };
  if (Buffer.byteLength(JSON.stringify(receipt)) > MAX_VOLUME) {
    throw new RangeError("receipt exceeds archive limit");
  }
  return receipt;
}

export function scanReceipt(input: unknown): Certificate {
  const row = fields(input, ["type", "loan", "artifact", "phase", "originals", "events", "digest"] as const);
  if (row.type !== "museum-loan/4" || row.phase !== "arrival" && row.phase !== "return") {
    throw new RangeError("unknown certificate type or phase");
  }
  if (!Array.isArray(row.originals) || !row.originals.length || row.originals.length > 32
      || !Array.isArray(row.events) || !row.events.length || row.events.length > 16384) {
    throw new RangeError("invalid evidence list");
  }
  let last = 0;
  const originals = row.originals.map(raw => {
    const row = fields(raw, ["id", "sha"] as const);
    const id = integer(row.id, last + 1, 0xffffffff, "evidence volume id");
    last = id;
    return { id, sha: hex(row.sha) };
  });
  const used = new Set(originals.map(r => r.id));
  const events = row.events.map(readPointer);
  for (const [i, p] of events.entries()) {
    if (!used.has(p.volume) || i > 0 && pointerOrder(events[i - 1], p) >= 0) {
      throw new RangeError("unexpected order or duplicate origin");
    }
  }
  const normalized = { loan: identifier(row.loan), artifact: identifier(row.artifact),
    phase: row.phase as Phase, originals, events };
  const fingerprint = hex(row.digest);
  if (seal(normalized) !== fingerprint) {
    throw new RangeError("certificate digest does not verify");
  }
  return { type: row.type, ...normalized, digest: fingerprint };
}

export function verify(input: Archive, receipt: unknown) {
  let original;
  try {
    original = scanReceipt(receipt);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false as const, status: "receipt unreadable" };
  }
  const changed = original.originals.filter(row => input.files.get(row.id)?.digest !== row.sha);
  if (changed.length > 0) {
    return { valid: false as const, status: "originals missing or changed", originals: changed.map(row => row.id) };
  }
  const replay = certify(input, original.loan, original.phase);
  if (replay?.digest !== original.digest) {
    return { valid: false as const, status: "review cannot be reproduced" };
  }
  return { valid: true as const };
}
