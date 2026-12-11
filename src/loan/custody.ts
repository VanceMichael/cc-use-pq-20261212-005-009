import { documents, type Archive, type Document } from "./archive.js";
import type { Agreement, Condition, Custody } from "../roll/manifest.js";
import { deduplicate, type Pointer } from "../roll/wire.js";

const stages = ["released", "arrived", "departed", "returned"] as const;
export type Phase = "arrival" | "return";

function findSteps(input: Archive, agreement: Agreement, phase: Phase) {
  const known = new Map(documents(input, "custody").filter(item => item.value.loan === agreement.loan)
    .map(item => [item.value.stage, item]));
  const planned = phase === "arrival" ? stages.slice(0, 2) : stages;
  const sequence: Document<Custody>[] = [];
  const issues: string[] = [];
  let crate: string | null = null;
  let minute = agreement.start - 1;
  for (const [i, stage] of planned.entries()) {
    const row = known.get(stage);
    if (!row) {
      issues.push(input.disputed.has("custody/" + agreement.loan + "/" + stage) ? "disputed " + stage : "missing " + stage);
      continue;
    }
    sequence.push(row);
    const dispatch = i < 2;
    const expectedSender = dispatch ? agreement.origin : agreement.host;
    const expectedReceiver = dispatch ? agreement.host : agreement.origin;
    if (row.value.by !== expectedSender || row.value.to !== expectedReceiver) {
      issues.push("wrong custody teams for " + stage);
    }
    if (row.value.minute <= minute || row.value.minute > agreement.end) {
      issues.push("invalid custody minute for " + stage);
    }
    if (crate !== null && row.value.case !== crate) {
      issues.push("unexpected container for " + stage);
    }
    minute = row.value.minute;
    crate ??= row.value.case;
  }
  return { sequence, issues, crate };
}

function conditionMatches(condition: Condition, agreement: Agreement, arrivalMinute: number, phase: Phase) {
  return condition.artifact === agreement.artifact
    && condition.verifiedBy === (phase === "arrival" ? agreement.host : agreement.origin)
    && condition.minute >= arrivalMinute && condition.minute - arrivalMinute <= 30
    && condition.minute <= agreement.end;
}

export function custody(input: Archive, agreement: Agreement, phase: Phase) {
  const trace = findSteps(input, agreement, phase);
  const relevant = phase === "arrival" ? ["on-arrival"] : ["on-arrival", "on-return"];
  const inspections = new Map(documents(input, "condition").filter(row => row.value.loan === agreement.loan)
    .map(row => [row.value.stage, row]));
  const found = new Map(trace.sequence.map(row => [row.value.stage, row.value.minute]));
  const pointers: Pointer[] = trace.sequence.flatMap(row => row.pointers);
  const missing = trace.issues.slice();
  const conclusions: { stage: Condition["stage"]; status: Condition["status"]; minute: number }[] = [];
  for (const stage of relevant as Condition["stage"][]) {
    const inspection = inspections.get(stage);
    const at = found.get(stage === "on-arrival" ? "arrived" : "returned");
    if (!inspection || at === undefined) {
      missing.push("missing compatible " + stage + " inspection");
      continue;
    }
    const value = inspection.value;
    pointers.push(...inspection.pointers);
    if (!conditionMatches(value, agreement, at, stage === "on-arrival" ? "arrival" : "return")) {
      missing.push("invalid " + stage + " inspection");
    } else {
      conclusions.push({ stage, status: value.status, minute: value.minute });
      if (value.status !== "clear") {
        missing.push("open conservation review " + stage);
      }
    }
  }
  return { issue: missing, case: trace.crate, conclusions, pointers: deduplicate(pointers),
    shipment: trace.sequence.map(row => row.value),
    first: found.get("released") ?? null, last: found.get(phase === "arrival" ? "arrived" : "returned") ?? null };
}
