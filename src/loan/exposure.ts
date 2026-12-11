import type { Agreement, Binding, Calibration } from "../roll/manifest.js";
import { deduplicate, type Pointer } from "../roll/wire.js";
import { documents, type Archive, type Document } from "./archive.js";

type Reading = { minute: number; temp: number; humidity: number; probe: string; source: Pointer };
type State = "ok" | "disputed" | "uncalibrated" | "outside-limits" | "missing";
interface Verified {
  minute: number;
  status: State;
  temp: number | null;
  humidity: number | null;
  sources: Pointer[];
}

function sortWindow<T extends Binding | Calibration>(things: Document<T>[]) {
  return things.sort((a, b) => a.value.start - b.value.start || a.value.end - b.value.end);
}

function active<T extends Binding | Calibration>(windows: Document<T>[], at: number) {
  return windows.filter(row => row.value.start <= at && at < row.value.end);
}

function include(input: Archive, probe: string, low: number, high: number) {
  const data = new Map<number, Reading[]>();
  for (const row of input.probes.get(probe) ?? []) {
    const { start, step, samples } = row.value.climate;
    const i0 = Math.max(0, Math.ceil((low - start) / step));
    const i1 = Math.min(samples.length - 1, Math.floor((high - start) / step));
    for (let i = i0; i <= i1; i++) {
      const minute = start + i * step;
      const observed = data.get(minute) ?? [];
      observed.push({ minute, ...samples[i], probe, source: row.pointer });
      data.set(minute, observed);
    }
  }
  return data;
}

function observe(agreement: Agreement, bindings: Document<Binding>[], calibrations: Map<string, Document<Calibration>[]>,
  minute: number, readings: Reading[]): Verified {
  const attached = active(bindings, minute);
  const sources = attached.flatMap(row => row.pointers);
  if (attached.length !== 1) {
    return { minute, status: attached.length ? "disputed" : "missing", temp: null, humidity: null, sources };
  }
  const probe = attached[0].value.probe;
  const data = readings.filter(reading => reading.probe === probe);
  const records = active(calibrations.get(probe) ?? [], minute);
  if (!data.length) {
    return { minute, status: "missing", temp: null, humidity: null, sources };
  }
  sources.push(...data.map(reading => reading.source), ...records.flatMap(row => row.pointers));
  const original = data[0];
  if (data.some(r => r.temp !== original.temp || r.humidity !== original.humidity) || records.length > 1) {
    return { minute, status: "disputed", temp: null, humidity: null, sources: deduplicate(sources) };
  }
  if (!records.length) {
    return { minute, status: "uncalibrated", temp: null, humidity: null, sources: deduplicate(sources) };
  }
  const temp = original.temp + records[0].value.tempAdjust;
  const humidity = original.humidity + records[0].value.humidAdjust;
  const safe = temp >= agreement.tempLow && temp <= agreement.tempHigh
    && humidity >= agreement.humidLow && humidity <= agreement.humidHigh;
  return { minute, status: safe ? "ok" : "outside-limits", temp, humidity, sources: deduplicate(sources) };
}

export function exposure(input: Archive, agreement: Agreement, crate: string, from: number, to: number) {
  if (from < agreement.start || to < from || to > agreement.end) {
    throw new RangeError("invalid transport period");
  }
  const bindings = sortWindow(documents(input, "binding").filter(row =>
    row.value.loan === agreement.loan && row.value.case === crate && row.value.start <= to && row.value.end > from));
  const calibrationIndex = new Map<string, Document<Calibration>[]>();
  for (const row of documents(input, "calibration")) {
    const list = calibrationIndex.get(row.value.probe) ?? [];
    list.push(row);
    calibrationIndex.set(row.value.probe, list);
  }
  const data = new Map<number, Reading[]>();
  for (const probe of new Set(bindings.map(row => row.value.probe))) {
    for (const [minute, matching] of include(input, probe, from, to)) {
      const combined = data.get(minute) ?? [];
      combined.push(...matching);
      data.set(minute, combined);
    }
  }
  if (data.size > 16_000 || bindings.length > 128) {
    throw new RangeError("transport monitoring scope too large");
  }
  const minutes = Array.from(new Set([from, ...data.keys(), to])).sort((a, b) => a - b);
  const measurements = minutes.map(minute => observe(agreement, bindings, calibrationIndex, minute, data.get(minute) ?? []));
  const gaps: { from: number; to: number }[] = [];
  let previous = from;
  for (const row of measurements) {
    if (row.status !== "ok") {
      continue;
    }
    if (row.minute - previous > agreement.maxGap) {
      gaps.push({ from: previous, to: row.minute });
    }
    previous = row.minute;
  }
  if (to - previous > agreement.maxGap) {
    gaps.push({ from: previous, to });
  }
  const bad = measurements.filter(row => row.status !== "ok");
  return { from, to, measurements, gaps, rejected: bad,
    cleared: !gaps.length && !bad.length,
    evidence: deduplicate(measurements.flatMap(row => row.sources)) };
}
