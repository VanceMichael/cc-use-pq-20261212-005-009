import { buildVolume, readVolume } from "../src/roll/volume.js";
import type { Agreement, Binding, Calibration, Condition, Custody } from "../src/roll/manifest.js";
import type { Climate } from "../src/roll/climate.js";

export const id = "loan-a";
export function scenario(loan = id, anchor = 0) {
  const agreement: Agreement = { kind: "agreement", loan, artifact: "tile-a", origin: "home", host: "show",
    start: 100, end: 160, tempLow: 170, tempHigh: 230, humidLow: 400, humidHigh: 550, maxGap: 15 };
  const binding: Binding = { kind: "binding", loan, case: "case-a", probe: "probe-a", start: 100, end: 161 };
  const calibration: Calibration = { kind: "calibration", probe: "probe-a", start: 90, end: 165, tempAdjust: -2, humidAdjust: 3 };
  const custody = (stage: Custody["stage"], minute: number, back = false): Custody => ({
    kind: "custody", loan, stage, minute, by: back ? "show" : "home", to: back ? "home" : "show", case: binding.case,
  });
  const inspection = (stage: Condition["stage"], minute: number, back = false): Condition => ({
    kind: "condition", loan, stage, minute, artifact: "tile-a", verifiedBy: back ? "home" : "show", status: "clear",
  });
  const arrived = custody("arrived", 120);
  const released = custody("released", 100);
  const departed = custody("departed", 130, true);
  const returned = custody("returned", 150, true);
  const arrival = inspection("on-arrival", 122);
  const returning = inspection("on-return", 155, true);
  const climate: Climate = { probe: "probe-a", start: 100, step: 10,
    samples: Array.from({ length: 6 }, (_, i) => ({ temp: 204 + i, humidity: 480 + i * 3 })) };
  const contract = buildVolume(anchor + 1, 1, [agreement, binding, calibration]);
  const handoff = buildVolume(anchor + 2, 1, [released, arrived, departed, returned, arrival, returning]);
  const environment = buildVolume(anchor + 3, 2, [{ kind: "climate", climate }]);
  return { agreement, binding, calibration, released, arrived, departed, returned, arrival, returning, climate,
    contract, handoff, environment, all: [contract, handoff, environment] };
}

export function corrupt(input: Buffer, n: number) {
  const before = readVolume(input);
  const part = before.sections.find(item => item.pointer.section === n);
  if (!part) {
    throw new RangeError("test section absent");
  }
  const copy = Buffer.from(input);
  copy[part.pointer.start] ^= 0x20;
  return copy;
}
