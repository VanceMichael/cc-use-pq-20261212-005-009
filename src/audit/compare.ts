import type { Archive } from "../loan/archive.js";
import type { Phase } from "../loan/custody.js";
import { reviewLoan } from "../loan/review.js";
import { identifier, integer } from "../roll/wire.js";

export function compareReview(before: Archive, after: Archive, loan: string, phase: Phase) {
  const original = reviewLoan(before, loan, phase);
  const current = reviewLoan(after, loan, phase);
  const op = original.climate?.measurements ?? [];
  const cp = current.climate?.measurements ?? [];
  const changes = [];
  const prior = new Map(op.map(row => [row.minute, row]));
  const present = new Map(cp.map(row => [row.minute, row]));
  const minutes = Array.from(new Set([...prior.keys(), ...present.keys()])).sort((a, b) => a - b);
  for (const at of minutes) {
    const first = prior.get(at);
    const next = present.get(at);
    if (first?.status === next?.status && first?.temp === next?.temp && first?.humidity === next?.humidity) {
      continue;
    }
    changes.push({ minute: at, was: first?.status ?? null, now: next?.status ?? null,
      priorTemp: first?.temp ?? null, nextTemp: next?.temp ?? null });
  }
  return { loan, phase, wasReady: original.clear, nowReady: current.clear, changes,
    newReasons: current.problems.filter(item => !original.problems.includes(item)),
    resolved: original.problems.filter(item => !current.problems.includes(item)),
    changedVolumes: Array.from(new Set([...before.files.keys(), ...after.files.keys()]))
      .filter(id => before.files.get(id)?.digest !== after.files.get(id)?.digest).sort((a, b) => a - b) };
}

export function inspectProbe(input: Archive, probe: string, low: number, high: number, limit: number) {
  identifier(probe);
  integer(low, 0, 10_000_000, "first minute");
  integer(high, low, 10_000_000, "last minute");
  integer(limit, 1, 200, "sample view limit");
  const sections = input.probes.get(probe) ?? [];
  const result = new Map<number, Map<string, { temp: number; humidity: number; volumes: number[] }>>();
  for (const section of sections) {
    const { start, step, samples } = section.value.climate;
    const first = Math.max(0, Math.ceil((low - start) / step));
    const last = Math.min(samples.length - 1, Math.floor((high - start) / step));
    for (let i = first; i <= last; i++) {
      const at = start + step * i;
      const sample = samples[i];
      const signature = sample.temp + "/" + sample.humidity;
      const found = result.get(at) ?? new Map();
      if (!found.has(signature)) {
        found.set(signature, { ...sample, volumes: [] });
      }
      const origin = found.get(signature)!.volumes;
      if (!origin.includes(section.pointer.volume)) {
        origin.push(section.pointer.volume);
      }
      result.set(at, found);
    }
  }
  const summarized = Array.from(result.keys()).sort((a, b) => a - b).slice(0, limit).map(minute => ({
    minute, options: Array.from(result.get(minute)!.values()).sort((a, b) => a.temp - b.temp || a.humidity - b.humidity),
  }));
  return { probe, from: low, through: high, total: result.size, omitted: result.size - summarized.length, records: summarized };
}
