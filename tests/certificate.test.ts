import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { archive } from "../src/loan/archive.js";
import { originalEvidence, pack, proveSection } from "../src/audit/export.js";
import { certify, scanReceipt, verify } from "../src/audit/receipt.js";
import { receive } from "../src/audit/receive.js";
import { bounded, main } from "../src/main.js";
import { corrupt, id, scenario } from "../examples/fixtures.js";

test("certificate joins separate physical evidence and survives input order", () => {
  const s = scenario();
  const ready = archive(s.all);
  const proof = certify(ready, id, "return");
  assert.ok(proof);
  assert.equal(proof.loan, id);
  assert.equal(proof.artifact, "tile-a");
  assert.equal(proof.phase, "return");
  assert.deepEqual(proof.originals.map(row => row.id), [1, 2, 3]);
  assert.equal(proof.events.length, 10);
  const reordered = archive([s.environment, s.handoff, s.contract, s.environment]);
  assert.deepEqual(certify(reordered, id, "return"), proof);
  assert.deepEqual(scanReceipt(JSON.parse(JSON.stringify(proof))), proof);
  assert.deepEqual(verify(reordered, proof), { valid: true });
});

test("incomplete review gives no certificate for the requested phase", () => {
  const s = scenario();
  const impaired = archive([s.contract, s.environment, corrupt(s.handoff, 6)]);
  assert.ok(certify(impaired, id, "arrival"));
  assert.equal(certify(impaired, id, "return"), null);
  assert.equal(certify(archive([]), id, "arrival"), null);
  assert.throws(() => certify(impaired, id, "receipt" as never), /unknown loan phase/);
});

test("self consistency is checked before taking original references as evidence", () => {
  const s = scenario();
  const input = archive(s.all);
  const proof = certify(input, id, "arrival")!;
  const different = structuredClone(proof);
  different.artifact = "tile-b";
  assert.throws(() => scanReceipt(different), /digest does not verify/);
  assert.deepEqual(verify(input, different), { valid: false, status: "receipt unreadable" });
  const repeated = structuredClone(proof);
  repeated.events.splice(1, 0, repeated.events[0]);
  assert.throws(() => scanReceipt(repeated), /duplicate origin/);
  const order = structuredClone(proof);
  order.originals.reverse();
  assert.throws(() => scanReceipt(order), /evidence volume id/);
  const wrong = { ...proof, type: "wrong" };
  assert.throws(() => scanReceipt(wrong), /unknown certificate/);
});

test("readback distinguishes lost rows, changed originals and omitted volumes", () => {
  const s = scenario();
  const proof = certify(archive(s.all), id, "return")!;
  const changed = archive([s.contract, corrupt(s.handoff, 4)]);
  assert.deepEqual(verify(changed, proof), { valid: false, status: "originals missing or changed", originals: [2, 3] });
  const trace = originalEvidence(changed, proof);
  assert.deepEqual(trace.slice(0, 3).map(row => row.state), Array(3).fill("confirmed"));
  assert.deepEqual(trace.filter(row => row.expected.volume === 2).map(row => row.state),
    ["volume changed", "volume changed", "volume changed", "section absent", "volume changed", "volume changed"]);
  assert.equal(trace.at(-1)?.state, "volume absent");
});

test("the selected evidence points to the actual source and byte range", () => {
  const s = scenario();
  const certificate = certify(archive(s.all), id, "return")!;
  const expected = certificate.events.findIndex(row => row.volume === 2 && row.section === 4) + 1;
  assert.ok(expected > 0);
  const record = proveSection(s.handoff, certificate, expected);
  assert.equal(record.proved, true);
  if (record.proved) {
    assert.equal(record.kind, "custody");
    assert.equal(record.pointer.section, 4);
  }
  assert.deepEqual(proveSection(s.contract, certificate, expected), { proved: false, cause: "different volume" });
  assert.deepEqual(proveSection(corrupt(s.handoff, 4), certificate, expected), { proved: false, cause: "different volume" });
  assert.throws(() => proveSection(s.handoff, certificate, 0), /evidence index/);
});

test("handoff limits actual packet bytes and excludes unrelated input", () => {
  const s = scenario();
  const unrelated = scenario("loan-b", 10);
  const wide = [...s.all, unrelated.handoff, s.contract];
  const input = archive(wide);
  const signed = certify(input, id, "arrival")!;
  const bytes = s.all.reduce((total, row) => total + row.length, 0);
  const transferred = pack(input, wide, signed, bytes);
  assert.equal(transferred.complete, true);
  if (transferred.complete) {
    assert.equal(transferred.transferred, bytes);
    assert.deepEqual(transferred.parts.map(row => row.volume), [1, 2, 3]);
  }
  assert.deepEqual(pack(input, wide, signed, bytes - 1),
    { complete: false, reason: "transport capacity exceeded", required: bytes });
  assert.deepEqual(pack(input, [s.environment, s.contract], signed, bytes),
    { complete: false, reason: "physical original missing", volume: 2 });
});

test("transport delivery rejects unknown, repeated, changed or miscounted bytes", () => {
  const s = scenario();
  const input = archive(s.all);
  const certificate = certify(input, id, "arrival")!;
  const originals = s.all.map((raw, i) => ({ volume: i + 1, data: raw.toString("base64") }));
  const total = s.all.reduce((bytes, item) => bytes + item.length, 0);
  assert.deepEqual(receive({ certificate, total, originals }), { valid: true });
  assert.deepEqual(receive({ certificate, total: total + 1, originals }),
    { valid: false, status: "total transferred bytes differ" });
  assert.deepEqual(receive({ certificate, total, originals: [originals[0], originals[0], originals[2]] }),
    { valid: false, status: "unknown or repeated original" });
  const outside = [...originals.slice(0, 2), { volume: 33, data: originals[2].data }];
  assert.deepEqual(receive({ certificate, total, originals: outside }), { valid: false, status: "unknown or repeated original" });
  const changed = [...originals.slice(0, 2), { volume: 3, data: corrupt(s.environment, 1).toString("base64") }];
  assert.deepEqual(receive({ certificate, total, originals: changed }),
    { valid: false, status: "supplied original conflicts with its citation" });
  const unreadable = [...originals.slice(0, 2), { volume: 3, data: "?" }];
  assert.deepEqual(receive({ certificate, total, originals: unreadable }), { valid: false, status: "unreadable payload encoding" });
});

test("entrypoint writes a fresh certificate and can move exact originals to a separate reader", async t => {
  const s = scenario();
  const directory = await mkdtemp(join(tmpdir(), "museum-receipts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const paths = await Promise.all(s.all.map(async (raw, i) => {
    const path = join(directory, "volume-" + i);
    await writeFile(path, raw);
    return path;
  }));
  await assert.rejects(bounded(directory, 20_000), /not a regular file/);
  await assert.rejects(bounded(paths[0], 2), /exceeds size/);
  const cert = join(directory, "cert");
  const envelope = join(directory, "delivery");
  const result = await main(["save", id, "return", cert, ...paths]);
  assert.ok(result && typeof result === "object" && "saved" in result && result.saved);
  assert.equal(JSON.parse(await readFile(cert, "utf8")).artifact, "tile-a");
  await assert.rejects(main(["save", id, "return", cert, ...paths]), /EEXIST/);
  assert.deepEqual(await main(["verify", cert, ...paths]), { valid: true });
  const delivery = await main(["send", cert, "100000", ...paths]);
  await writeFile(envelope, JSON.stringify(delivery));
  assert.deepEqual(await main(["receive", envelope]), { valid: true });
  await assert.rejects(main(["compare", id, "arrival", paths[0], "--"]), /separate the before/);
  await assert.rejects(main(["probe", "probe-a", "0100", "130", "3", ...paths]), /integer argument/);
});
