import fs from "node:fs";
import path from "node:path";
import { die } from "../fs.mjs";
import { fmClose } from "../frontmatter.mjs";
import { loadModel } from "../model.mjs";
import { checkCore } from "./core.mjs";
import { checkExternalQuestions, checkBands, checkEvals } from "./yaml-contracts.mjs";
import { checkTraceability, checkFrd, checkEnforcementEdge, checkRefutationFloor, checkBenignPath } from "./specs.mjs";
import { checkCompleteness } from "./completeness.mjs";
import { checkAdrLinks, checkSupersededKeyAndProseHashes, checkAnchors } from "./references.mjs";
import { checkReadings, checkDecisionSources, checkAbsoluteAbsence } from "./readings.mjs";
import { checkTaskCoverage, checkInputs, checkAttributionMismatch } from "./cross-artifact.mjs";

// Ordered pipeline — execution order matches the historical cmdVerify sequence
// strictly so output lines (`oks`, `warns`, `fails`) stay byte-identical.
const VERIFY_PIPELINE = [
  checkCore,
  checkExternalQuestions,
  checkBands,
  checkEvals,
  checkTraceability,
  checkFrd,
  checkEnforcementEdge,
  checkRefutationFloor,
  checkBenignPath,
  checkCompleteness,
  checkAdrLinks,
  checkSupersededKeyAndProseHashes,
  checkAnchors,
  checkReadings,
  checkDecisionSources,
  checkAbsoluteAbsence,
  checkTaskCoverage,
  checkInputs,
  checkAttributionMismatch,
];

function runVerifyChecks(root, file) {
  // EXTERNAL verification of the computable class — run by the CALLER, never by
  // the producer. Born from the first real test: "deterministic" enforced in
  // band degenerated into self-attestation, and it diverged (wrong hash cited,
  // wrong counts). What a machine can check, a machine checks.
  // WHAT IT CHECKS: parseability, status validity, approval hash, input
  // provenance/hashes, COMPLETENESS (section count vs the contract's declared
  // minimum, kept frontmatter promises, presence of status) and prose
  // references (undeclared ADR links, prose-cited hashes, file:line anchors).
  // Completeness entered after the field case that named this command a liar:
  // a truncated FRD — 11 requirements and 4 sections short, its promised
  // frd.yaml missing — passed with VERIFY OK and a hundred ✓.
  // Deliberately NOT checked: section NAMES (docs are written in the instance
  // language; matching English names would false-fail, and a false positive
  // trains the user to ignore the alert — hence COUNT, which is language-
  // neutral), and judgment/evidence postconditions (not computable — they
  // remain gated by reviewers).
  const { inst, arts, statuses, agents } = loadModel(root);
  const p = path.isAbsolute(file) ? file : path.join(root, file);
  if (!fs.existsSync(p)) die(`✗ does not exist: ${file}`);
  const raw = fs.readFileSync(p, "utf-8");
  const fmEnd = raw.startsWith("---") ? fmClose(raw) : -1;
  const body0 = fmEnd >= 0 ? raw.slice(fmEnd + 3) : "";
  const ctx = {
    root, inst, arts, statuses, agents, p, raw, fmEnd, body0,
    fm: {}, selfKey: null, selfArt: null,
    oks: [], fails: [], warns: [],
  };
  for (const check of VERIFY_PIPELINE) check(ctx);
  return ctx;
}

function cmdVerify(root, file) {
  const { oks, warns, fails } = runVerifyChecks(root, file);
  for (const o of oks) console.log(`  ✓ ${o}`);
  for (const w of warns) console.log(`  ⚠ ${w}`);
  for (const f of fails) console.log(`  ✗ ${f}`);
  console.log(fails.length ? `VERIFY FAILED — ${fails.length} problem(s)` :
    warns.length ? `VERIFY OK — with ${warns.length} warning(s)` : "VERIFY OK");
  return fails.length ? 1 : 0;
}

export { VERIFY_PIPELINE, runVerifyChecks, cmdVerify };
