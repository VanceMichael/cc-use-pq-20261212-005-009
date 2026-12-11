import { archive } from "../loan/archive.js";
import { readVolume } from "../roll/volume.js";
import { digest, fields, integer, MAX_REQUEST, MAX_VOLUME } from "../roll/wire.js";
import { scanReceipt, verify } from "./receipt.js";

export function receive(raw: unknown) {
  try {
    const packet = fields(raw, ["certificate", "total", "originals"] as const);
    const total = integer(packet.total, 1, MAX_REQUEST, "transfer size");
    const receipt = scanReceipt(packet.certificate);
    if (!Array.isArray(packet.originals) || packet.originals.length !== receipt.originals.length) {
      throw new RangeError("transfer lists the wrong number of originals");
    }
    const desired = new Map(receipt.originals.map(row => [row.id, row.sha]));
    const originals = new Map<number, Buffer>();
    let remaining = total;
    for (const input of packet.originals) {
      const row = fields(input, ["volume", "data"] as const);
      const id = integer(row.volume, 1, 0xffffffff, "original number");
      if (!desired.has(id) || originals.has(id)) {
        throw new RangeError("unknown or repeated original");
      }
      if (typeof row.data !== "string" || row.data.length === 0 || row.data.length > Math.ceil(Math.min(remaining, MAX_VOLUME) / 3) * 4
          || row.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(row.data)) {
        throw new RangeError("unreadable payload encoding");
      }
      const bytes = Buffer.from(row.data, "base64");
      if (bytes.toString("base64") !== row.data || bytes.length > remaining || bytes.length > MAX_VOLUME) {
        throw new RangeError("encoded bytes exceed stated bounds");
      }
      if (digest(bytes) !== desired.get(id) || readVolume(bytes).volume !== id) {
        throw new RangeError("supplied original conflicts with its citation");
      }
      remaining -= bytes.length;
      originals.set(id, bytes);
    }
    if (remaining) {
      throw new RangeError("total transferred bytes differ");
    }
    return verify(archive(Array.from(originals.values())), receipt);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { valid: false as const, status: error.message };
  }
}
