import { deduplicate, identifier, type Pointer } from "../roll/wire.js";
import { documents, type Archive } from "./archive.js";
import { custody, type Phase } from "./custody.js";
import { exposure } from "./exposure.js";

export interface Review {
  loan: string;
  phase: Phase;
  artifact: string | null;
  clear: boolean;
  problems: string[];
  custody: ReturnType<typeof custody> | null;
  climate: ReturnType<typeof exposure> | null;
  evidence: Pointer[];
}

function conflicts(input: Archive, loan: string, probes: Set<string>, arrival: boolean) {
  const bad: string[] = [];
  for (const key of input.disputed.keys()) {
    const [group, id, detail] = key.split("/");
    if (group === "calibration" ? probes.has(id) : id === loan) {
      if (arrival && ((group === "condition" && detail === "on-return")
          || (group === "custody" && ["departed", "returned"].includes(detail)))) {
        continue;
      }
      bad.push(key);
    }
  }
  return bad.sort();
}

export function reviewLoan(input: Archive, loan: string, phase: Phase): Review {
  identifier(loan);
  if (phase !== "arrival" && phase !== "return") {
    throw new RangeError("unknown loan phase");
  }
  const found = documents(input, "agreement").find(row => row.value.loan === loan);
  if (!found) {
    return { loan, phase, artifact: null, clear: false,
      problems: [input.disputed.has("agreement/" + loan) ? "disputed agreement" : "missing agreement"],
      custody: null, climate: null, evidence: [] };
  }
  const agreement = found.value;
  const procedures = custody(input, agreement, phase);
  const problems = procedures.issue.slice();
  const probes = new Set(documents(input, "binding").filter(row => row.value.loan === loan).map(row => row.value.probe));
  for (const key of conflicts(input, loan, probes, phase === "arrival")) {
    problems.push("contradictory record " + key);
  }
  let climate = null;
  if (procedures.case !== null && procedures.first !== null && procedures.last !== null
      && procedures.first >= agreement.start && procedures.last <= agreement.end && procedures.last > procedures.first) {
    climate = exposure(input, agreement, procedures.case, procedures.first, procedures.last);
    if (climate.gaps.length) {
      problems.push("monitoring gap exceeds agreement");
    }
    if (climate.rejected.length > 0) {
      problems.push("unresolved environmental conditions");
    }
  } else {
    problems.push("monitoring period cannot be verified");
  }
  const evidence = deduplicate([...found.pointers, ...procedures.pointers, ...(climate?.evidence ?? [])]);
  return { loan, phase, artifact: agreement.artifact, clear: problems.length === 0, problems,
    custody: procedures, climate, evidence };
}

export function loanRegister(input: Archive, phase: Phase, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new RangeError("invalid register length");
  }
  const keys = new Set([...input.documents.keys(), ...input.disputed.keys()].filter(key => key.startsWith("agreement/"))
    .map(key => key.slice(10)));
  const out = [];
  let ready = 0;
  for (const loan of Array.from(keys).sort()) {
    const result = reviewLoan(input, loan, phase);
    ready += Number(result.clear);
    if (out.length < limit) {
      out.push({ loan, artifact: result.artifact, ready: result.clear, issues: result.problems,
        rejectedMinutes: result.climate?.rejected.length ?? 0 });
    }
  }
  return { total: keys.size, ready, omitted: keys.size - out.length, loans: out };
}
