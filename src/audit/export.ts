import { archive, type Archive } from "../loan/archive.js";
import { digest, integer, MAX_REQUEST, MAX_VOLUMES } from "../roll/wire.js";
import { readVolume } from "../roll/volume.js";
import { scanReceipt, verify } from "./receipt.js";

export function pack(input: Archive, current: readonly Buffer[], raw: unknown, max: number) {
  integer(max, 1, MAX_REQUEST, "transport byte limit");
  if (!verify(input, raw).valid) {
    return { complete: false as const, reason: "certificate cannot be verified" };
  }
  if (current.length > MAX_VOLUMES || current.reduce((sum, raw) => sum + raw.length, 0) > MAX_REQUEST) {
    throw new RangeError("packet set exceeds available material");
  }
  const receipt = scanReceipt(raw);
  const byHash = new Map(current.map(bytes => [digest(bytes), bytes]));
  const parts: { volume: number; bytes: Buffer }[] = [];
  let transferred = 0;
  for (const row of receipt.originals) {
    const bytes = byHash.get(row.sha);
    if (!bytes) {
      return { complete: false as const, reason: "physical original missing", volume: row.id };
    }
    transferred += bytes.length;
    parts.push({ volume: row.id, bytes });
  }
  if (transferred > max) {
    return { complete: false as const, reason: "transport capacity exceeded", required: transferred };
  }
  if (!verify(archive(parts.map(row => row.bytes)), receipt).valid) {
    return { complete: false as const, reason: "independent reproduction failed" };
  }
  return { complete: true as const, parts, transferred };
}

export function originalEvidence(input: Archive, receipt: unknown) {
  const validated = scanReceipt(receipt);
  const indexes = new Map(validated.originals.map(row => [row.id, { sha: row.sha, original: input.files.get(row.id),
      byNumber: new Map(input.files.get(row.id)?.sections.map(item => [item.pointer.section, item]) ?? []) }]));
  return validated.events.map(expected => {
    const current = indexes.get(expected.volume)!;
    const match = current.byNumber.get(expected.section);
    const state = !current.original ? "volume absent" : !match ? "section absent"
      : match.pointer.digest !== expected.digest || match.pointer.start !== expected.start || match.pointer.end !== expected.end
      ? "section changed" : current.original.digest !== current.sha ? "volume changed" : "confirmed";
    return { expected, state, kind: match?.value.kind ?? null };
  });
}

export function proveSection(original: Buffer, receipt: unknown, order: number) {
  const saved = scanReceipt(receipt);
  const item = saved.events[integer(order, 1, saved.events.length, "evidence index") - 1];
  const roll = readVolume(original);
  const claimed = saved.originals.find(row => row.id === item.volume)!;
  if (roll.volume !== claimed.id || roll.digest !== claimed.sha) {
    return { proved: false as const, cause: "different volume" };
  }
  const selected = roll.sections.find(row => row.pointer.section === item.section);
  if (!selected) {
    return { proved: false as const, cause: "no such readable section" };
  }
  if (selected.pointer.start !== item.start || selected.pointer.end !== item.end || selected.pointer.digest !== item.digest) {
    return { proved: false as const, cause: "physical section disagrees" };
  }
  return { proved: true as const, pointer: selected.pointer, kind: selected.value.kind };
}
