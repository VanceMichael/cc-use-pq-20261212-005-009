import assert from "node:assert/strict";
import test from "node:test";
import { archive, originalInventory } from "../src/loan/archive.js";
import { buildVolume } from "../src/roll/volume.js";
import { reviewLoan, loanRegister } from "../src/loan/review.js";
import { calibrationReview, circulation } from "../src/loan/conflicts.js";
import { compareReview, inspectProbe } from "../src/audit/compare.js";
import { excursionReport } from "../src/audit/excursions.js";
import { corrupt, id, scenario } from "../examples/fixtures.js";

test("outbound review reads only the arrived period while return needs the longer timeline", () => {
  const s = scenario();
  const data = archive(s.all.toReversed());
  const arrival = reviewLoan(data, id, "arrival");
  assert.equal(arrival.clear, true);
  assert.equal(arrival.artifact, "tile-a");
  assert.equal(arrival.custody?.last, 120);
  assert.deepEqual(arrival.climate?.measurements.map(x => [x.minute, x.temp, x.humidity, x.status]), [
    [100, 202, 483, "ok"],
    [110, 203, 486, "ok"],
    [120, 204, 489, "ok"],
  ]);
  const full = reviewLoan(data, id, "return");
  assert.equal(full.clear, true);
  assert.equal(full.climate?.measurements.length, 6);
  assert.equal(full.custody?.shipment.at(-1)?.stage, "returned");
  assert.equal(full.custody?.conclusions.length, 2);
  assert.equal(full.evidence.length, 10);
});

test("wrong team and damaged shipping evidence have phase-specific effects", () => {
  const s = scenario();
  const missing = archive([s.contract, s.environment, corrupt(s.handoff, 4)]);
  assert.deepEqual(reviewLoan(missing, id, "return").problems, [
    "missing returned",
    "missing compatible on-return inspection",
    "monitoring period cannot be verified",
  ]);
  assert.equal(reviewLoan(missing, id, "arrival").clear, true);
  const wrong = buildVolume(2, 1, [
    s.released,
    s.arrived,
    s.departed,
    { ...s.returned, by: "other" },
    s.arrival,
    s.returning,
  ]);
  const checked = reviewLoan(archive([s.contract, s.environment, wrong]), id, "return");
  assert.equal(checked.clear, false);
  assert.ok(checked.problems.includes("wrong custody teams for returned"));
  assert.equal(checked.climate?.cleared, true);
});

test("conditions need an independent phase-correct inspection with the actual artifact", () => {
  const s = scenario();
  const variants = [
    { ...s.arrival, status: "observe" as const },
    { ...s.arrival, verifiedBy: "home" },
    { ...s.arrival, minute: 119 },
    { ...s.arrival, artifact: "tile-b" },
  ];
  for (const inspected of variants) {
    const changed = buildVolume(2, 1, [s.released, s.arrived, s.departed, s.returned, inspected, s.returning]);
    const output = reviewLoan(archive([s.contract, s.environment, changed]), id, "arrival");
    assert.equal(output.clear, false);
    assert.equal(output.climate?.cleared, true);
    assert.ok(output.problems.includes(inspected.status === "observe" ? "open conservation review on-arrival" : "invalid on-arrival inspection"));
  }
});

test("loss of long-range monitoring or independent calibration is not coerced to safe", () => {
  const s = scenario();
  const short = buildVolume(3, 2, [{ kind: "climate", climate: { ...s.climate, samples: s.climate.samples.slice(0, 3) } }]);
  const before = archive([s.contract, s.handoff, short]);
  const after = reviewLoan(before, id, "return");
  assert.equal(after.clear, false);
  assert.deepEqual(after.climate?.gaps, [{ from: 120, to: 150 }]);
  assert.deepEqual(after.climate?.rejected.map(item => [item.minute, item.status]), [[150, "missing"]]);
  assert.equal(reviewLoan(before, id, "arrival").clear, true);
  const noCal = buildVolume(1, 1, [s.agreement, s.binding]);
  const untreated = reviewLoan(archive([noCal, s.handoff, s.environment]), id, "arrival");
  assert.deepEqual(untreated.climate?.rejected.map(item => item.status), Array(3).fill("uncalibrated"));
});

test("overlapping probe assignments cause an explicit refusal at the handoff", () => {
  const s = scenario();
  const moved = buildVolume(10, 2, [{ ...s.binding, probe: "probe-b", start: 112 }]);
  const picked = reviewLoan(archive([...s.all, moved]), id, "arrival");
  assert.equal(picked.clear, false);
  const point = picked.climate?.measurements.find(row => row.minute === 120);
  assert.equal(point?.status, "disputed");
  assert.deepEqual(point?.sources.map(row => row.volume), [1, 10]);
  assert.equal(picked.climate?.measurements[1].status, "ok");
});

test("untrusted originals are quarantined even if an earlier copy could complete the review", () => {
  const s = scenario();
  const read = archive([s.environment, s.contract, Buffer.from(s.handoff), s.contract, s.handoff]);
  assert.equal(read.copies.get(1), 1);
  assert.equal(read.copies.get(2), 1);
  assert.equal(read.files.size, 3);
  assert.equal(reviewLoan(read, id, "return").clear, true);
  const other = corrupt(s.handoff, 1);
  const quarantine = archive([...s.all, other]);
  const summary = originalInventory(quarantine);
  assert.deepEqual(summary.volumes.map(row => row.id), [1, 3]);
  assert.equal(summary.notes.length, 2);
  assert.equal(reviewLoan(quarantine, id, "arrival").clear, false);
});

test("meaningfully different transport releases preserve disagreement", () => {
  const s = scenario();
  const proof = buildVolume(17, 1, [{ ...s.released, minute: 101 }]);
  const before = archive([...s.all, proof]);
  const review = reviewLoan(before, id, "arrival");
  assert.deepEqual(Array.from(before.disputed.keys()), ["custody/loan-a/released"]);
  assert.deepEqual(review.problems, ["disputed released", "contradictory record custody/loan-a/released",
    "monitoring period cannot be verified"]);
  assert.equal(review.custody?.shipment.length, 1);
  assert.equal(review.clear, false);
});

test("registered value limits apply after calibration, including exact boundaries", () => {
  const s = scenario();
  const revised = [
    { temp: 172, humidity: 397 },
    { temp: 232, humidity: 547 },
    { temp: 233, humidity: 546 },
    { temp: 233, humidity: 550 },
    { temp: 231, humidity: 552 },
    { temp: 208, humidity: 550 },
  ];
  const encoded = buildVolume(3, 1, [{ kind: "climate", climate: { ...s.climate, samples: revised } }]);
  const changed = archive([s.contract, s.handoff, encoded]);
  const short = reviewLoan(changed, id, "arrival");
  assert.deepEqual(short.climate?.measurements.map(row => row.status), ["ok", "ok", "outside-limits"]);
  const observations = excursionReport(changed, id, "return", 2);
  assert.equal(observations.clear, false);
  assert.deepEqual(observations.counts, { temperature: 1, humidity: 2, combined: 1, "no-reading": 0, disputed: 0, uncalibrated: 0 });
  assert.equal(observations.totalSegments, 3);
  assert.equal(observations.truncated, true);
  assert.deepEqual(observations.segments.map(row => row.type), ["temperature", "combined"]);
});

test("loan register holds current agreement dispute and applies its page cap separately", () => {
  const s = scenario();
  const different = scenario("loan-b", 10);
  const conflict = buildVolume(18, 1, [{ ...different.agreement, host: "hall" }]);
  const input = archive([...s.all, ...different.all, conflict]);
  assert.equal(reviewLoan(input, "loan-b", "arrival").problems[0], "disputed agreement");
  assert.deepEqual(loanRegister(input, "arrival", 1), {
    total: 2,
    ready: 1,
    omitted: 1,
    loans: [{ loan: id, artifact: "tile-a", ready: true, issues: [], rejectedMinutes: 0 }],
  });
  assert.throws(() => loanRegister(input, "return", 0), /register length/);
});

test("section-level comparison shows actual operational differences", () => {
  const s = scenario();
  const baseline = archive(s.all);
  const update = buildVolume(7, 2, [{ kind: "climate", climate: { probe: "probe-a", step: 10,
    start: 120, samples: [{ temp: 210, humidity: 500 }] } }]);
  const later = archive([...s.all, update]);
  const compared = compareReview(baseline, later, id, "arrival");
  assert.equal(compared.wasReady, true);
  assert.equal(compared.nowReady, false);
  assert.deepEqual(compared.changedVolumes, [7]);
  assert.deepEqual(compared.changes, [{ minute: 120, was: "ok", now: "disputed", priorTemp: 204, nextTemp: null }]);
  const visible = inspectProbe(later, "probe-a", 100, 120, 3);
  assert.equal(visible.total, 3);
  assert.equal(visible.omitted, 0);
  assert.deepEqual(visible.records[2].options.map(row => row.volumes), [[3], [7]]);
});

test("temporal reports independently retain uncertain segments and bounds", () => {
  const s = scenario();
  const overlap = buildVolume(9, 1, [{ ...s.calibration, start: 115, end: 140, tempAdjust: 0 }]);
  const report = calibrationReview(archive([...s.all, overlap]), "probe-a", 95, 170, 2);
  assert.deepEqual(report.totals, { verified: 45, ambiguous: 25, absent: 5 });
  assert.equal(report.omitted, 2);
  assert.equal(report.rows[0].offset?.temp, -2);
  assert.equal(report.rows[1].issue, "ambiguous");
  assert.throws(() => calibrationReview(archive([]), "probe-a", 20, 19, 2), /through/);
});

test("circulation finds concurrent custody of the same container independently of arrival", () => {
  const s = scenario();
  const another = scenario("loan-b", 9);
  const input = archive([...s.all, ...another.all]);
  const result = circulation(input, "case", 110, 145, 1);
  assert.equal(result.occupations, 2);
  assert.equal(result.collisions, 1);
  assert.deepEqual(result.records.map(row => [row.key, row.earlier.loan, row.later.loan, row.start, row.through]),
    [["case-a", id, "loan-b", 110, 145]]);
  assert.equal(circulation(input, "artifact", 151, 160, 4).collisions, 0);
});

test("transport minutes on both sides of the registered interval cannot create fictitious exposure evidence", () => {
  const s = scenario();
  const wrong = buildVolume(2, 1, [
    { ...s.released, minute: 99 },
    s.arrived,
    s.departed,
    { ...s.returned, minute: 161 },
    s.arrival,
    s.returning,
  ]);
  const input = archive([s.contract, wrong, s.environment]);
  const present = reviewLoan(input, id, "arrival");
  assert.equal(present.clear, false);
  assert.ok(present.problems.includes("invalid custody minute for released"));
  assert.equal(present.climate, null);
  const review = reviewLoan(input, id, "return");
  assert.ok(review.problems.includes("invalid custody minute for returned"));
  assert.ok(review.problems.includes("monitoring period cannot be verified"));
});
