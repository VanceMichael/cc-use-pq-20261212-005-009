import type { Archive } from "../loan/archive.js";
import type { Phase } from "../loan/custody.js";
import { reviewLoan } from "../loan/review.js";
import { deduplicate, integer, type Pointer } from "../roll/wire.js";

type Category = "temperature" | "humidity" | "combined" | "no-reading" | "disputed" | "uncalibrated";
type Segment = {
  type: Category;
  first: number;
  last: number;
  samples: number;
  warmest: number | null;
  coldest: number | null;
  humidMax: number | null;
  humidMin: number | null;
  source: Pointer[];
};

type Exposure = NonNullable<ReturnType<typeof reviewLoan>["climate"]>;
type Measurement = Exposure["measurements"][number];

function update(segment: Segment, sample: Measurement) {
  segment.last = sample.minute;
  segment.samples++;
  if (sample.temp !== null) {
    segment.warmest = Math.max(segment.warmest ?? sample.temp, sample.temp);
    segment.coldest = Math.min(segment.coldest ?? sample.temp, sample.temp);
  }
  if (sample.humidity !== null) {
    segment.humidMax = Math.max(segment.humidMax ?? sample.humidity, sample.humidity);
    segment.humidMin = Math.min(segment.humidMin ?? sample.humidity, sample.humidity);
  }
}

export function excursionReport(input: Archive, loan: string, phase: Phase, limit: number) {
  integer(limit, 1, 200, "exposure record limit");
  const process = reviewLoan(input, loan, phase);
  const agreement = input.documents.get("agreement/" + loan)?.value;
  if (!process.climate || agreement?.kind !== "agreement") {
    return { loan, phase, clear: false, counts: null, measurements: 0, totalSegments: 0,
      truncated: false, segments: [], gaps: [], causes: process.problems };
  }
  const contract = agreement;
  const segments: Segment[] = [];
  const counts: Record<Category, number> = {
    temperature: 0, humidity: 0, combined: 0, "no-reading": 0, disputed: 0, uncalibrated: 0,
  };
  function category(row: Measurement): Category | null {
    if (row.status === "ok") {
      return null;
    }
    if (row.status === "outside-limits") {
      const temp = row.temp! < contract.tempLow || row.temp! > contract.tempHigh;
      const humidity = row.humidity! < contract.humidLow || row.humidity! > contract.humidHigh;
      return temp && humidity ? "combined" : temp ? "temperature" : "humidity";
    }
    return row.status === "missing" ? "no-reading" : row.status;
  }
  let previous: { type: Category; minute: number; segment: Segment | null } | null = null;
  let totalSegments = 0;
  for (const row of process.climate.measurements) {
    const type = category(row);
    if (!type) {
      previous = null;
      continue;
    }
    counts[type]++;
    if (previous && previous.type === type && row.minute - previous.minute <= agreement.maxGap) {
      if (previous.segment) {
        update(previous.segment, row);
        previous.segment.source.push(...row.sources);
      }
      previous.minute = row.minute;
    } else {
      let made = null;
      if (segments.length < limit) {
        made = { type, first: row.minute, last: row.minute, samples: 0, warmest: null, coldest: null,
          humidMin: null, humidMax: null, source: row.sources.slice() };
        update(made, row);
        segments.push(made);
      }
      totalSegments++;
      previous = { type, minute: row.minute, segment: made };
    }
  }
  return { loan, phase, clear: process.clear, counts, measurements: process.climate.measurements.length, totalSegments,
    truncated: totalSegments > segments.length, segments: segments.map(item => ({ ...item, source: deduplicate(item.source) })),
    gaps: process.climate.gaps, causes: process.problems };
}
