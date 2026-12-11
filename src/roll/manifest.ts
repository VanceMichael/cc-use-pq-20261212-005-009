import { fields, identifier, integer, MAX_MINUTE, temperature } from "./wire.js";

interface Window {
  start: number;
  end: number;
}
export interface Agreement extends Window {
  kind: "agreement";
  loan: string;
  artifact: string;
  host: string;
  origin: string;
  tempLow: number;
  tempHigh: number;
  humidLow: number;
  humidHigh: number;
  maxGap: number;
}
export interface Binding extends Window {
  kind: "binding";
  loan: string;
  probe: string;
  case: string;
}
export interface Calibration extends Window {
  kind: "calibration";
  probe: string;
  tempAdjust: number;
  humidAdjust: number;
}
export interface Custody {
  kind: "custody";
  loan: string;
  minute: number;
  stage: "released" | "arrived" | "departed" | "returned";
  by: string;
  to: string;
  case: string;
}
export interface Condition {
  kind: "condition";
  loan: string;
  minute: number;
  stage: "on-arrival" | "on-return";
  verifiedBy: string;
  status: "clear" | "observe" | "damage";
  artifact: string;
}
export type Manifest = Agreement | Binding | Calibration | Custody | Condition;
export const categories = ["agreement", "binding", "calibration", "custody", "condition"] as const;
export type Kind = Manifest["kind"];

function period(start: unknown, end: unknown): Window {
  const first = integer(start, 0, MAX_MINUTE - 1, "window start");
  return { start: first, end: integer(end, first + 1, MAX_MINUTE, "window end") };
}

function choice<T extends string>(value: unknown, options: readonly T[], name: string): T {
  if (!options.includes(value as T)) {
    throw new RangeError("unknown " + name);
  }
  return value as T;
}

export function readManifest(kind: Kind, input: unknown): Manifest {
  if (kind === "agreement") {
    const row = fields(input, ["loan", "artifact", "host", "origin", "start", "end", "tempLow",
      "tempHigh", "humidLow", "humidHigh", "maxGap"] as const);
    const host = identifier(row.host);
    const origin = identifier(row.origin);
    if (host === origin) {
      throw new RangeError("host and origin must be distinct");
    }
    const tempLow = temperature(row.tempLow as number);
    const humidLow = integer(row.humidLow, 0, 1000, "humidity lower boundary");
    return {
      kind, loan: identifier(row.loan), artifact: identifier(row.artifact), host, origin,
      ...period(row.start, row.end), tempLow, tempHigh: integer(row.tempHigh, tempLow + 1, 1000, "temperature upper boundary"),
      humidLow, humidHigh: integer(row.humidHigh, humidLow + 1, 1000, "humidity upper boundary"),
      maxGap: integer(row.maxGap, 1, 120, "allowed sample gap"),
    };
  }
  if (kind === "binding") {
    const row = fields(input, ["loan", "probe", "case", "start", "end"] as const);
    return { kind, loan: identifier(row.loan), probe: identifier(row.probe),
      case: identifier(row.case), ...period(row.start, row.end) };
  }
  if (kind === "calibration") {
    const row = fields(input, ["probe", "start", "end", "tempAdjust", "humidAdjust"] as const);
    return { kind, probe: identifier(row.probe), ...period(row.start, row.end),
      tempAdjust: integer(row.tempAdjust, -100, 100, "temperature offset"),
      humidAdjust: integer(row.humidAdjust, -100, 100, "humidity offset"),
    };
  }
  if (kind === "custody") {
    const row = fields(input, ["loan", "minute", "stage", "by", "to", "case"] as const);
    const by = identifier(row.by);
    const to = identifier(row.to);
    if (by === to) {
      throw new RangeError("custody requires two teams");
    }
    return { kind, loan: identifier(row.loan), minute: integer(row.minute, 0, MAX_MINUTE, "minute"),
      stage: choice(row.stage, ["released", "arrived", "departed", "returned"], "process"),
      by, to, case: identifier(row.case) };
  }
  const row = fields(input, ["loan", "minute", "stage", "verifiedBy", "status", "artifact"] as const);
  return { kind, loan: identifier(row.loan), minute: integer(row.minute, 0, MAX_MINUTE, "minute"),
    stage: choice(row.stage, ["on-arrival", "on-return"], "process"),
    status: choice(row.status, ["clear", "observe", "damage"], "condition"),
    verifiedBy: identifier(row.verifiedBy), artifact: identifier(row.artifact),
  };
}

export function manifestKey(row: Manifest) {
  switch (row.kind) {
    case "agreement": return "agreement/" + row.loan;
    case "binding": return "binding/" + row.loan + "/" + row.start;
    case "calibration": return "calibration/" + row.probe + "/" + row.start;
    case "condition": return "condition/" + row.loan + "/" + row.stage;
    case "custody": return "custody/" + row.loan + "/" + row.stage;
  }
}
