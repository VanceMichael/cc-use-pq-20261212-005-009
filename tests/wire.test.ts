import assert from "node:assert/strict";
import test from "node:test";
import { decodeClimate, encodeClimate } from "../src/roll/climate.js";
import { readManifest } from "../src/roll/manifest.js";
import { buildVolume, readVolume } from "../src/roll/volume.js";
import { catalogCopies, compareOriginals } from "../src/roll/recover.js";
import { digest, integer, MAX_MINUTE, MAX_SECTIONS, readPointer } from "../src/roll/wire.js";
import { corrupt, scenario } from "../examples/fixtures.js";

test("both editions preserve observations but identify the true raw payload", () => {
  const { climate } = scenario();
  const one = buildVolume(11, 1, [{ kind: "climate", climate }]);
  const two = buildVolume(11, 2, [{ kind: "climate", climate }]);
  const decoded = readVolume(one);
  const delta = readVolume(two);
  assert.equal(decoded.edition, 1);
  assert.equal(delta.edition, 2);
  assert.deepEqual(decoded.sections[0].value, { kind: "climate", climate });
  assert.deepEqual(delta.sections[0].value, decoded.sections[0].value);
  assert.notEqual(delta.sections[0].pointer.digest, decoded.sections[0].pointer.digest);
  assert.deepEqual(delta.sections[0].pointer, {
    volume: 11,
    section: 1,
    start: 40,
    end: two.length,
    digest: digest(two.subarray(40)),
  });
});

test("encoder accepts both sign directions while preserving all physical bounds", () => {
  const climate = {
    probe: "winter",
    start: 2,
    step: 60,
    samples: [
      { temp: -1000, humidity: 1000 },
      { temp: 0, humidity: 500 },
      { temp: 1, humidity: 0 },
      { temp: -999, humidity: 1000 },
    ],
  };
  for (const delta of [true, false]) {
    const output = encodeClimate(climate, delta);
    assert.deepEqual(decodeClimate(output, delta), climate);
    assert.throws(() => decodeClimate(output.subarray(0, -1), delta), /match payload/);
    const altered = Buffer.concat([output, Buffer.from([0])]);
    assert.throws(() => decodeClimate(altered, delta), /match payload/);
  }
  const wide = { ...climate, samples: [{ temp: -1000, humidity: 500 }, { temp: 1000, humidity: 500 }] };
  assert.throws(() => encodeClimate(wide, true), /temperature change/);
  assert.deepEqual(decodeClimate(encodeClimate(wide, false), false), wide);
});

test("oversized, empty and overflow duration all fail before samples can be accepted", () => {
  const { climate } = scenario();
  assert.throws(() => encodeClimate({ ...climate, step: 0 }, false), /sample period/);
  assert.throws(() => encodeClimate({ ...climate, step: 61 }, false), /sample period/);
  assert.throws(() => encodeClimate({ ...climate, start: MAX_MINUTE - 1 }, false), /time horizon/);
  assert.throws(() => encodeClimate({ ...climate, samples: [] }, true), /sample count/);
  const many = Array.from({ length: 4097 }, () => ({ temp: 0, humidity: 0 }));
  assert.throws(() => encodeClimate({ ...climate, samples: many }, true), /sample count/);
  const malformed = encodeClimate(climate, false);
  malformed[1] = 255;
  assert.throws(() => decodeClimate(malformed, false), /ASCII/);
  assert.throws(() => decodeClimate(Buffer.alloc(0), false), /sample header/);
});

test("unsupported edition and corrupted directory are rejected as a whole", () => {
  const { contract } = scenario();
  const edits: Array<[(raw: Buffer) => void, RegExp]> = [
    [x => x.write("NONE"), /invalid environmental volume/],
    [x => x.writeUInt8(99, 4), /volume edition/],
    [x => x.writeUInt8(1, 5), /unusable section directory/],
    [x => x.writeUInt32LE(0, 8), /volume number/],
    [x => x.writeUInt16LE(MAX_SECTIONS + 1, 12), /section count/],
    [x => x.writeUInt16LE(1, 14), /unusable section directory/],
    [x => x.writeUInt32LE(0xffffffff, 16), /unusable section directory/],
  ];
  for (const [edit, expected] of edits) {
    const bytes = Buffer.from(contract);
    edit(bytes);
    assert.throws(() => readVolume(bytes), expected);
  }
  for (const short of [0, 20, 60]) {
    assert.throws(() => readVolume(contract.subarray(0, short)), RangeError);
  }
});

test("successful section decoding is independent of later damaged sections", () => {
  const { handoff } = scenario();
  const expect = readVolume(handoff);
  const damaged = readVolume(handoff.subarray(0, -1));
  assert.deepEqual(damaged.sections, expect.sections.slice(0, -1));
  assert.deepEqual(damaged.bad, [{
    number: 6,
    offset: expect.sections.at(-1)!.pointer.start,
    reason: "section out of bounds",
  }]);
  const broken = readVolume(corrupt(handoff, 4));
  assert.deepEqual(broken.sections.map(row => row.pointer.section), [1, 2, 3, 5, 6]);
  assert.equal(broken.bad[0].reason, "section digest differs");
});

test("two overlapping sections are not admitted in numeric order", () => {
  const { contract } = scenario();
  const overlap = Buffer.from(contract);
  const firstOffset = overlap.readUInt32LE(24);
  const secondOffset = overlap.readUInt32LE(44);
  assert.ok(firstOffset < secondOffset);
  overlap.writeUInt32LE(secondOffset - 1, 44);
  const result = readVolume(overlap);
  assert.deepEqual(result.sections.map(row => row.pointer.section), [3]);
  assert.deepEqual(result.bad.map(row => [row.number, row.reason]), [[1, "overlapping sections"], [2, "overlapping sections"]]);
});

test("repeated ordinal invalidates both the earlier and later claimant", () => {
  const { contract } = scenario();
  const dup = Buffer.from(contract);
  dup.writeUInt16LE(1, 40);
  const result = readVolume(dup);
  assert.deepEqual(result.sections.map(row => row.pointer.section), [3]);
  assert.deepEqual(result.bad.map(row => row.number), [1, 1]);
  assert.ok(result.bad.every(row => row.reason === "duplicate or zero section"));
});

test("types are checked independently of digest and declared length", () => {
  const { contract } = scenario();
  const corruptType = Buffer.from(contract);
  corruptType[22] = 255;
  const seen = readVolume(corruptType);
  assert.deepEqual(seen.sections.map(row => row.value.kind), ["binding", "calibration"]);
  assert.deepEqual(seen.bad.map(row => row.reason), ["unknown document type"]);
  assert.throws(() => readManifest("binding", { loan: "a", probe: "p", case: "c", start: 2, end: 2 }), /window end/);
  assert.throws(() => readManifest("binding", { loan: "a", probe: "p", case: "c", start: 2, end: 3, debug: true }), /properties/);
  assert.throws(() => readManifest("binding", { loan: "a", probe: "非", case: "c", start: 2, end: 3 }), /identifier/);
});

test("partial recovery comparison never equates unreadable sections", () => {
  const { contract, handoff } = scenario();
  const damaged = corrupt(contract, 2);
  const report = compareOriginals(contract, damaged, 2);
  assert.equal(report.match, true);
  if (report.match) {
    assert.equal(report.volume, 1);
    assert.equal(report.count, 3);
    assert.equal(report.omitted, 1);
    assert.deepEqual(report.totals, { same: 2, changed: 0, unreadable: 1 });
    assert.deepEqual(report.rows.map(x => [x.number, x.left, x.right, x.samePayload]),
      [[1, "readable", "readable", true], [2, "readable", "bad", null]]);
  }
  assert.deepEqual(compareOriginals(contract, handoff, 5), { match: false, reason: "different volume identifiers" });
  assert.throws(() => compareOriginals(contract, damaged, 0), /maximum compared/);
});

test("inventory understands physical copies and keeps invalid files separate", () => {
  const { contract, handoff } = scenario();
  const state = catalogCopies([handoff, contract, corrupt(contract, 1), Buffer.from(contract), Buffer.alloc(2)]);
  assert.equal(state.rejected[0].index, 4);
  assert.equal(state.volumes[0].contested, true);
  assert.deepEqual(state.volumes[0].slots, [1, 2, 3]);
  assert.deepEqual(state.volumes[0].copies.map(row => row.physical), [[1, 3], [2]]);
  assert.equal(state.volumes[1].contested, false);
  assert.throws(() => catalogCopies([]), /invalid comparison count/);
});

test("certificate pointers and generic boundary checks enforce strict input types", () => {
  const { contract } = scenario();
  const pointer = readVolume(contract).sections[0].pointer;
  assert.deepEqual(readPointer(pointer), pointer);
  for (const value of ["22", 2.3, -1, undefined, null, Number.NaN]) {
    assert.throws(() => integer(value, 0, 100, "amount"), RangeError);
  }
  assert.throws(() => readPointer({ ...pointer, start: "40" }), /offset/);
  assert.throws(() => readPointer({ ...pointer, end: pointer.start }), /end/);
  assert.throws(() => readPointer({ ...pointer, digest: "x" }), /digest/);
});
