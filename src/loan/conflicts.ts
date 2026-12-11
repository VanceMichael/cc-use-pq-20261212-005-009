import { deduplicate, identifier, integer, type Pointer } from "../roll/wire.js";
import { documents, type Archive } from "./archive.js";
import { reviewLoan } from "./review.js";

export interface Occupancy {
  loan: string;
  case: string;
  artifact: string;
  start: number;
  through: number;
  status: "arrived" | "returned" | "at-risk";
  evidence: Pointer[];
}

function overlap(a: Occupancy, b: Occupancy) {
  return a.start < b.through && b.start < a.through;
}

export function circulation(input: Archive, groupBy: "case" | "artifact", first: number, last: number, maxRows: number) {
  integer(first, 0, 10_000_000, "first minute");
  integer(last, first + 1, 10_000_000, "last minute");
  integer(maxRows, 1, 200, "row limit");
  if (groupBy !== "case" && groupBy !== "artifact") {
    throw new RangeError("select a container or artifact");
  }
  const custody = documents(input, "custody");
  const indexed = new Map<string, typeof custody>();
  for (const source of custody) {
    const bucket = indexed.get(source.value.loan) ?? [];
    bucket.push(source);
    indexed.set(source.value.loan, bucket);
  }
  const groups = new Map<string, Occupancy[]>();
  for (const agreement of documents(input, "agreement")) {
    const contract = agreement.value;
    const movements = indexed.get(contract.loan) ?? [];
    const out = movements.find(item => item.value.stage === "released");
    const back = movements.find(item => item.value.stage === "returned");
    if (!out || out.value.minute >= last || (back?.value.minute ?? contract.end) <= first) {
      continue;
    }
    const start = Math.max(first, out.value.minute);
    const through = Math.min(last, back?.value.minute ?? contract.end);
    if (through <= start) {
      continue;
    }
    const decision = reviewLoan(input, contract.loan, back ? "return" : "arrival");
    const occupancy: Occupancy = { loan: contract.loan, artifact: contract.artifact,
      case: out.value.case, start, through,
      status: decision.clear ? back ? "returned" : "arrived" : "at-risk",
      evidence: deduplicate([...agreement.pointers, ...movements.flatMap(row => row.pointers)]) };
    const found = groups.get(occupancy[groupBy]) ?? [];
    found.push(occupancy);
    groups.set(occupancy[groupBy], found);
  }

  const records: Array<{ key: string; earlier: Occupancy; later: Occupancy; start: number; through: number }> = [];
  let collisions = 0;
  let total = 0;
  for (const [key, bucket] of Array.from(groups).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    bucket.sort((a, b) => a.start - b.start || a.loan.localeCompare(b.loan, "en"));
    total += bucket.length;
    if (bucket.length > 128) {
      throw new RangeError("too many concurrent assignments for a single identity");
    }
    let active: Occupancy[] = [];
    for (const later of bucket) {
      active = active.filter(prior => prior.through > later.start);
      for (const earlier of active) {
        if (overlap(earlier, later)) {
          collisions++;
          if (records.length < maxRows) {
            records.push({ key, earlier, later, start: Math.max(earlier.start, later.start), through: Math.min(earlier.through, later.through) });
          }
        }
      }
      active.push(later);
    }
  }
  return { groupBy, from: first, through: last, occupations: total, collisions,
    omitted: collisions - records.length, records };
}

export function calibrationReview(input: Archive, probe: string, first: number, through: number, maxRows: number) {
  identifier(probe);
  integer(first, 0, 10_000_000, "from");
  integer(through, first + 1, 10_000_000, "through");
  integer(maxRows, 1, 200, "max rows");
  const options = documents(input, "calibration").filter(item =>
    item.value.probe === probe && item.value.start < through && item.value.end > first);
  const disputes = Array.from(input.disputed).filter(([key]) => key.startsWith("calibration/" + probe + "/"))
    .flatMap(([, rows]) => rows.filter(row => row.value.kind === "calibration" && row.value.start < through && row.value.end > first));
  const boundaries = new Set([first, through]);
  for (const item of [...options, ...disputes]) {
    if (item.value.kind === "calibration") {
      boundaries.add(Math.max(first, item.value.start));
      boundaries.add(Math.min(through, item.value.end));
    }
  }
  if (boundaries.size > 1024) {
    throw new RangeError("too many calibration boundaries");
  }
  const positions = Array.from(boundaries).sort((a, b) => a - b);
  const totals = { verified: 0, ambiguous: 0, absent: 0 };
  const rows = [];
  for (let i = 1; i < positions.length; i++) {
    const start = positions[i - 1];
    const end = positions[i];
    const known = options.filter(row => row.value.start <= start && row.value.end >= end);
    const contested = disputes.filter(row => row.value.kind === "calibration" && row.value.start <= start && row.value.end >= end);
    const issue = contested.length || known.length > 1 ? "ambiguous" : known.length ? "verified" : "absent";
    totals[issue] += end - start;
    if (rows.length < maxRows) {
      rows.push({ start, end, issue, offset: issue === "verified" ? { temp: known[0].value.tempAdjust,
        humidity: known[0].value.humidAdjust } : null, sources: deduplicate([...known, ...contested].flatMap(row => row.pointers)) });
    }
  }
  return { probe, first, through, totals, rows, omitted: positions.length - 1 - rows.length };
}
