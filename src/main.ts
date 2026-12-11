import { open, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { pathToFileURL } from "node:url";
import { archive, originalInventory } from "./loan/archive.js";
import { loanRegister, reviewLoan } from "./loan/review.js";
import { certify, scanReceipt, verify } from "./audit/receipt.js";
import { originalEvidence, pack, proveSection } from "./audit/export.js";
import { compareReview, inspectProbe } from "./audit/compare.js";
import { excursionReport } from "./audit/excursions.js";
import { receive } from "./audit/receive.js";
import { circulation, calibrationReview } from "./loan/conflicts.js";
import { compareOriginals, catalogCopies } from "./roll/recover.js";
import { identifier, integer, MAX_REQUEST, MAX_VOLUME, MAX_VOLUMES } from "./roll/wire.js";

const commands = [
  "inventory VOLUME ...",
  "copies VOLUME ...",
  "sections OLD NEW MAX",
  "receive ENVELOPE",
  "circulation case|artifact LOW HIGH LIMIT VOLUME ...",
  "calibration PROBE LOW HIGH LIMIT VOLUME ...",
  "loan ID arrival|return VOLUME ...",
  "register arrival|return MAX VOLUME ...",
  "excursions ID arrival|return MAX VOLUME ...",
  "save ID arrival|return CERTIFICATE VOLUME ...",
  "verify CERTIFICATE VOLUME ...",
  "evidence CERTIFICATE VOLUME ...",
  "prove CERTIFICATE POSITION ORIGINAL",
  "send CERTIFICATE MAX_BYTES VOLUME ...",
  "compare ID arrival|return BEFORE ... -- AFTER ...",
  "probe PROBE LOW HIGH MAX VOLUME ...",
].join("\n");

export async function bounded(path: string, max: number) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(max)) {
      throw new RangeError("volume exceeds size or is not a regular file");
    }
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const result = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) {
        throw new RangeError("file ended before expected");
      }
      offset += result.bytesRead;
    }
    const after = await fd.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new RangeError("file changed during intake");
    }
    return bytes;
  } finally {
    await fd.close();
  }
}

async function workspace(paths: string[]) {
  if (!paths.length || paths.length > MAX_VOLUMES) {
    throw new RangeError("invalid volume count");
  }
  let remaining: number = MAX_REQUEST;
  const raw = [];
  for (const file of paths) {
    const data = await bounded(file, Math.min(MAX_VOLUME, remaining));
    remaining -= data.length;
    raw.push(data);
  }
  return { raw, input: archive(raw) };
}

function path(args: string[], i: number) {
  if (!args[i]) {
    throw new RangeError("path is required");
  }
  return args[i];
}

async function document(path: string) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bounded(path, MAX_VOLUME))) as unknown;
}

function count(value: string, max: number, min = 1) {
  if (!/^(0|[1-9][0-9]{0,8})$/.test(value)) {
    throw new RangeError("integer argument required");
  }
  return integer(Number(value), min, max, "numeric argument");
}

function phase(value: string) {
  if (value !== "arrival" && value !== "return") {
    throw new RangeError("select arrival or return");
  }
  return value;
}

export async function main(args: string[]) {
  const [action, ...params] = args;
  if (!action || action === "--help") {
    return commands;
  }
  if (action === "receive") {
    const limit = Math.ceil(MAX_REQUEST / 3) * 4 + MAX_VOLUME + 4096;
    const envelope = await bounded(path(params, 0), limit);
    return receive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(envelope)));
  }
  if (action === "copies") {
    return catalogCopies((await workspace(params)).raw);
  }
  if (action === "sections") {
    const left = await bounded(path(params, 0), MAX_VOLUME);
    const right = await bounded(path(params, 1), MAX_VOLUME);
    return compareOriginals(left, right, count(params[2], 200));
  }
  if (action === "circulation" || action === "calibration") {
    const first = count(params[1], 10_000_000, 0);
    const next = count(params[2], 10_000_000, first + 1);
    const cap = count(params[3], 200);
    const { input } = await workspace(params.slice(4));
    if (action === "calibration") {
      return calibrationReview(input, params[0], first, next, cap);
    }
    const scope = params[0];
    if (scope !== "case" && scope !== "artifact") {
      throw new RangeError("select case or artifact");
    }
    return circulation(input, scope, first, next, cap);
  }
  if (action === "inventory") {
    return originalInventory((await workspace(params)).input);
  }
  if (action === "loan" || action === "save") {
    const loan = identifier(params[0]);
    const target = phase(params[1]);
    const data = (await workspace(params.slice(action === "save" ? 3 : 2))).input;
    if (action === "loan") {
      return reviewLoan(data, loan, target);
    }
    const certificate = certify(data, loan, target);
    if (!certificate) {
      return { saved: false, issues: reviewLoan(data, loan, target).problems };
    }
    await writeFile(path(params, 2), JSON.stringify(certificate) + "\n", { flag: "wx" });
    return { saved: true, certificate };
  }
  if (action === "excursions") {
    const { input } = await workspace(params.slice(3));
    return excursionReport(input, identifier(params[0]), phase(params[1]), count(params[2], 200));
  }
  if (action === "register") {
    return loanRegister((await workspace(params.slice(2))).input, phase(params[0]), count(params[1], 200));
  }
  if (action === "probe") {
    const first = count(params[1], 10_000_000, 0);
    const last = count(params[2], 10_000_000, first);
    const cap = count(params[3], 200);
    return inspectProbe((await workspace(params.slice(4))).input, identifier(params[0]), first, last, cap);
  }
  if (action === "compare") {
    const split = params.indexOf("--", 2);
    if (split <= 2 || split + 1 >= params.length || params.indexOf("--", split + 1) !== -1) {
      throw new RangeError("separate the before and after files using --");
    }
    const before = (await workspace(params.slice(2, split))).input;
    const after = (await workspace(params.slice(split + 1))).input;
    return compareReview(before, after, identifier(params[0]), phase(params[1]));
  }
  if (action === "verify" || action === "evidence" || action === "send" || action === "prove") {
    const proof = await document(path(params, 0));
    if (action === "prove") {
      const index = count(params[1], 16_384);
      return proveSection(await bounded(path(params, 2), MAX_VOLUME), proof, index);
    }
    const { input, raw } = await workspace(params.slice(action === "send" ? 2 : 1));
    if (action === "verify") {
      return verify(input, proof);
    }
    if (action === "evidence") {
      return originalEvidence(input, proof);
    }
    const delivery = pack(input, raw, proof, count(params[1], MAX_REQUEST));
    return delivery.complete
      ? { certificate: scanReceipt(proof), total: delivery.transferred,
        originals: delivery.parts.map(part => ({ volume: part.volume, data: part.bytes.toString("base64") })) }
      : delivery;
  }
  throw new RangeError(commands);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await main(process.argv.slice(2));
    process.stdout.write((typeof result === "string" ? result : JSON.stringify(result, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  }
}
