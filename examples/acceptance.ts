import assert from "node:assert/strict";
import { archive } from "../src/loan/archive.js";
import { reviewLoan } from "../src/loan/review.js";
import { certify } from "../src/audit/receipt.js";
import { pack } from "../src/audit/export.js";
import { receive } from "../src/audit/receive.js";
import { corrupt, scenario, id } from "./fixtures.js";

const sample = scenario();
const impaired = archive([sample.contract, corrupt(sample.handoff, 4), sample.environment]);
const early = reviewLoan(impaired, id, "arrival");
const late = reviewLoan(impaired, id, "return");
assert.equal(early.clear, true);
assert.equal(late.clear, false);
assert.ok(late.problems.includes("missing returned"));
assert.equal(certify(impaired, id, "return"), null);
const ready = archive(sample.all);
const certificate = certify(ready, id, "return");
assert.ok(certificate);
assert.equal(certificate.originals.length, 3);
const max = sample.all.reduce((sum, item) => sum + item.length, 0);
const result = pack(ready, sample.all, certificate, max);
assert.equal(result.complete, true);
assert.deepEqual(receive({ certificate, total: result.transferred,
  originals: result.parts.map(row => ({ volume: row.volume, data: row.bytes.toString("base64") })).reverse() }), { valid: true });
assert.equal(pack(ready, sample.all, certificate, max - 1).complete, false);
console.log(JSON.stringify({ partialArrival: early.clear, damage: late.problems, sealed: certificate.digest, transfer: max }));
