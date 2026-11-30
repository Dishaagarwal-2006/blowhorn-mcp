// SPDX-License-Identifier: Apache-2.0
/*
 * The consistency rules for schemas/hosted-mcp-tools.json, held offline by
 * `make hosted-check` (scripts/check-drift.js). The file records, per Cloud
 * version, the exact tools Cloud's /mcp lists. The rules keep it from saying
 * something the contract (meshery/schemas docs/mcp-operation-contract.md) does
 * not: a tool in a floor must be an operation Cloud serves, a contract-only
 * operation (served: false) is never required or optional, and the floors rise
 * together on production and on staging.
 */
import { compareCloudVersion, parseCloudVersion } from "./check-cloud-version.js";

/** Human-readable problems with `contract`, empty when it is consistent. */
export function toolsContractProblems(contract) {
  const problems = [];
  const ops = new Map();
  for (const op of contract.operations ?? []) {
    if (ops.has(op.name)) problems.push(`operation ${op.name} is listed twice`);
    ops.set(op.name, op);
    if (typeof op.served !== "boolean") problems.push(`operation ${op.name} must say served: true or false`);
    if (op.access !== "read" && op.access !== "write") problems.push(`operation ${op.name} has access ${JSON.stringify(op.access)}, not read or write`);
    if (op.access === "write" && !op.scope) problems.push(`write operation ${op.name} names no scope`);
    if (op.access === "read" && op.scope) problems.push(`read operation ${op.name} must not name a scope`);
  }
  const sets = [["belowFloor", contract.belowFloor], ...(contract.floors ?? []).map((f) => [`floor ${f.name}`, f])];
  for (const [label, set] of sets) {
    if (!set) {
      problems.push(`${label} is missing`);
      continue;
    }
    const all = [...(set.required ?? []), ...(set.optional ?? [])];
    if (new Set(all).size !== all.length) problems.push(`${label} lists a tool twice`);
    for (const name of all) {
      if (!ops.has(name)) problems.push(`${label} names ${name}, which is not an operation`);
      else if (!ops.get(name).served) problems.push(`${label} names ${name}, which Cloud does not serve (served: false)`);
    }
  }
  const served = [...ops.values()].filter((o) => o.served).map((o) => o.name);
  const top = contract.floors?.at(-1);
  if (top) {
    const listed = new Set([...top.required, ...top.optional]);
    for (const name of served) if (!listed.has(name)) problems.push(`${name} is served but the highest floor (${top.name}) lists it neither as required nor optional`);
  }
  const floors = contract.floors ?? [];
  const seen = new Set();
  for (const f of floors) {
    if (seen.has(f.name)) problems.push(`floor ${f.name} is listed twice`);
    seen.add(f.name);
  }
  for (let i = 0; i < floors.length; i++) {
    const f = floors[i];
    for (const kind of ["production", "staging"]) {
      const v = parseCloudVersion(kind, f[kind]);
      if (!v || !v.every(Number.isFinite)) problems.push(`floor ${f.name} has no numeric ${kind} version (${JSON.stringify(f[kind])})`);
      else if (i > 0) {
        const before = parseCloudVersion(kind, floors[i - 1][kind]);
        if (before && compareCloudVersion(v, before) <= 0) problems.push(`floor ${f.name} ${kind} ${f[kind]} is not above the floor before it (${floors[i - 1][kind]})`);
      }
    }
    const previous = i === 0 ? contract.belowFloor : floors[i - 1];
    if (previous) {
      const have = new Set([...f.required, ...f.optional]);
      for (const name of previous.required) if (!f.required.includes(name)) problems.push(`floor ${f.name} drops ${name}, which the set below it requires`);
      for (const name of previous.optional ?? []) if (!have.has(name)) problems.push(`floor ${f.name} drops ${name}, which the set below it lists`);
    }
  }
  return problems;
}
