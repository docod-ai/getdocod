#!/usr/bin/env node
/* ============================================================================
 * docod — the reference implementation of the commands (spec/commands.yaml).
 *
 * The human orchestrates. This gives them the state and the transition — it
 * never decides for them.
 *
 *   docod.mjs status              where we are: exists, counts, blocked, possible
 *   docod.mjs continue <ws>       one workstream's status + next steps
 *   docod.mjs start               where to enter, given what already exists
 *   docod.mjs approve <file> --by <who>
 *                                 the human gate: verdict with a hash in the frontmatter
 *   docod.mjs report              generates the HTML dashboard (documents,
 *                                 kanban, flow, workstreams) — static, offline
 *   docod.mjs where <ID>          where an id is defined NOW, and who cites it
 *   docod.mjs confirm <file> --marks <ids> --by <who>
 *                                 the human confirms an agent's readings — the
 *                                 sentence hashes are recorded, the state derived
 *   docod.mjs ws list             the workstreams and their states
 *   docod.mjs ws done <key>       closes a front
 *   docod.mjs ws abandon <key> --reason "..."
 *                                 abandons — reason MANDATORY
 *
 * Contract with the user: NEVER lie. An approval of content that changed shows
 * up as invalid; a gap shows up as a gap. All state is DERIVED from the files —
 * a hand-maintained index would be the tenth occurrence of this project's
 * recurring failure.
 *
 * ZERO installation dependencies: runs on plain node (>=18.3); the YAML parser
 * is vendored in vendor/js-yaml.mjs (MIT — vendor/js-yaml.LICENSE). No python,
 * pip, npm install — nothing. Runs at the root of the user's project (where
 * the instance's docod.yaml lives).
 * ==========================================================================*/
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { die, isFileSafe, isDirSafe, atomicWriteFileSync, globq, withQueueLock } from "./runtime/fs.mjs";
import { yload, ydump, CORE_SCHEMA, fmClose, sha16, sha256Text, sha256Body, readFrontmatter, writeFrontmatter } from "./runtime/frontmatter.mjs";
import {
  loadModel, docsRoot, resolvePaths, findInstances, recordSeq, taskSeq,
  effectiveStatusFrom, effectiveStatus, wsRegistry, loadWorkstreams,
  projectState, possibleActions, warnConfigGap,
} from "./runtime/model.mjs";
import { computeEnvelope, envelopeDiff, previousOf, buildApprovalRecord, repinDownstream } from "./runtime/approval.mjs";
import { RF_PAT, DIV_PAT, NFR_PAT, CRIT_CANON, CRIT_TRANSLATED, defAt, idBlocks, provenanceCensus, dimensionCensus } from "./runtime/grammar.mjs";
import { MARK_KINDS, RISKY_KINDS, markPrefixes, markRx, readingMarks, confirmationsFile, loadConfirmations, readingsState } from "./runtime/readings.mjs";
import { cmdStatus, cmdStart } from "./runtime/status.mjs";
import { cmdWhere } from "./runtime/where.mjs";
import { cmdApprove } from "./runtime/approve.mjs";
import { cmdWs } from "./runtime/ws.mjs";
import { cmdConfirm } from "./runtime/confirm.mjs";
import { eqFile, parseQueueOrDie, cmdQuestion } from "./runtime/question.mjs";
import { SEVERITIES, OBS_I18N, parseBandWhen, loadSnapshots, cmdObserve } from "./runtime/observe.mjs";
import { cmdRebless } from "./runtime/rebless.mjs";
import { cmdReport, cmdDiagnosticReport } from "./runtime/report.mjs";
import { VERIFY_PIPELINE, runVerifyChecks, cmdVerify } from "./runtime/verify/index.mjs";

/* ─────────────────────────────────────────────────────────────────────── cli */

const CLI_OPTS = Object.assign(Object.create(null), {
  status:   { ws: { type: "string" } },
  continue: {},
  start:    {},
  report:   { diagnostic: { type: "boolean" } },
  rebless:  { by: { type: "string" }, reason: { type: "string" }, only: { type: "string", multiple: true }, "repin-inputs": { type: "boolean" }, yes: { type: "boolean" } },
  verify:   {},
  approve:  { by: { type: "string" }, expect: { type: "string" }, correction: { type: "boolean" }, reason: { type: "string" }, impact: { type: "string" }, "no-impact": { type: "string" } },
  ws:       { reason: { type: "string" }, name: { type: "string" } },
  observe:  { record: { type: "boolean" } },
  confirm:  { marks: { type: "string" }, by: { type: "string" }, note: { type: "string" } },
  where:    {},
  question: { question: { type: "string" }, owner: { type: "string" }, "asked-by": { type: "string" }, blocking: { type: "string" }, by: { type: "string" }, answer: { type: "string" } },
});

// Free-text flags that legitimately accept dash-prefixed prose (e.g.
// `--reason "- fix typo"`). Identifier/path/hash flags (`--by`, `--expect`,
// `--impact`, `--only`, etc.) stay strict so a typo like `--by --corection`
// is refused instead of stamped as an approver name.
const FREE_TEXT_OPTS = new Set(["reason", "no-impact", "answer", "question", "note", "name"]);

function parseCli(cmd, rest) {
  const options = Object.hasOwn(CLI_OPTS, cmd) ? CLI_OPTS[cmd] : null;
  if (!options) return { values: {}, positionals: rest };
  const norm = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") { norm.push(...rest.slice(i)); break; }
    if (a.startsWith("--") && !a.includes("=")) {
      const name = a.slice(2);
      if (FREE_TEXT_OPTS.has(name) && Object.hasOwn(options, name) && options[name].type === "string" && i + 1 < rest.length) {
        const next = rest[i + 1];
        const nextIsKnownFlag = next === "--" || (next.startsWith("--") && Object.hasOwn(options, next.slice(2).split("=")[0]));
        if (next.startsWith("-") && !nextIsKnownFlag) {
          norm.push(`${a}=${next}`);
          i++;
          continue;
        }
      }
    }
    norm.push(a);
  }
  try {
    return parseArgs({ args: norm, options, strict: true, allowPositionals: true });
  } catch (e) {
    die(`✗ ${e.message}`);
  }
}

function main(argv = process.argv.slice(2), root = process.cwd()) {
  const cmd = argv[0];
  const { values, positionals: pos } = parseCli(cmd, argv.slice(1));
  const opt = (name) => {
    const v = values[name.replace(/^--/, "")];
    return v === undefined ? null : v;
  };
  switch (cmd) {
    case "status":   return cmdStatus(root, opt("--ws"));
    case "continue": {
      if (!pos[0]) die("usage: docod.mjs continue <ws>");
      return cmdStatus(root, pos[0]);
    }
    case "start":    return cmdStart(root);
    case "report":   return values.diagnostic ? cmdDiagnosticReport(root) : cmdReport(root);
    case "rebless": {
      const by = opt("--by"), reason = opt("--reason");
      const only = Array.isArray(values.only) ? values.only : [];
      if (!by) die('usage: docod.mjs rebless --by <who> --reason "..." [--only <path>]... [--repin-inputs] [--yes]');
      return cmdRebless(root, by, reason, Boolean(values.yes), Boolean(values["repin-inputs"]), only);
    }
    case "verify": {
      if (!pos[0]) die("usage: docod.mjs verify <file>");
      return cmdVerify(root, pos[0]);
    }
    case "approve": {
      const by = opt("--by");
      if (!pos[0] || !by) die('usage: docod.mjs approve <file> --by <who> [--expect <content-hash>] [--correction --reason "..."]');
      return cmdApprove(root, pos[0], by, opt, Boolean(values.correction));
    }
    case "ws": {
      const sub = pos[0];
      if (!["list", "add", "done", "abandon"].includes(sub)) die("usage: docod.mjs ws list|add|done|abandon <key> [--reason ...] [--name ...]");
      return cmdWs(root, sub, pos[1] ?? null, opt("--reason"), opt("--name"));
    }
    case "observe":  return cmdObserve(root, Boolean(values.record));
    case "confirm": {
      if (!pos[0]) die('usage: docod.mjs confirm <file> --marks <ID>[,<ID>|<ID>..<ID>]... --by <who> [--note "..."]');
      return cmdConfirm(root, pos[0], opt);
    }
    case "where": {
      if (!pos[0]) die("usage: docod.mjs where <ID>   (RF-037, COMP-02, DIV-API-08, ADR-0017 — prints where the id is defined now, and who cites it)");
      return cmdWhere(root, pos[0]);
    }
    case "question": {
      const sub = pos[0];
      if (!["add", "answer"].includes(sub))
        die('usage: docod.mjs question add --question "..." --owner <who> --asked-by <agent> [--blocking a,b]\n       docod.mjs question answer <id> --by <who> --answer "..."');
      return cmdQuestion(root, sub, pos, opt);
    }
    default:
      die("commands: status [--ws X] · continue <ws> · start · report [--diagnostic] · verify <file> · rebless · approve <file> --by <who> · ws list|add|done|abandon · question add|answer · observe [--record] · where <ID> · confirm <file> --marks … --by <who>");
  }
}

export {
  die, isFileSafe, isDirSafe, atomicWriteFileSync, globq, withQueueLock,
  yload, ydump, CORE_SCHEMA, fmClose, sha16, sha256Text, sha256Body, readFrontmatter, writeFrontmatter,
  loadModel, docsRoot, resolvePaths, findInstances, recordSeq, taskSeq,
  effectiveStatusFrom, effectiveStatus, wsRegistry, loadWorkstreams, projectState, possibleActions, warnConfigGap,
  computeEnvelope, envelopeDiff, previousOf, buildApprovalRecord, repinDownstream,
  RF_PAT, DIV_PAT, NFR_PAT, CRIT_CANON, CRIT_TRANSLATED, defAt, idBlocks, provenanceCensus, dimensionCensus,
  MARK_KINDS, RISKY_KINDS, markPrefixes, markRx, readingMarks, confirmationsFile, loadConfirmations, readingsState,
  eqFile, parseQueueOrDie, SEVERITIES, OBS_I18N, parseBandWhen, loadSnapshots, parseCli,
  cmdStatus, cmdStart, cmdApprove, cmdRebless, cmdObserve, VERIFY_PIPELINE, runVerifyChecks, cmdVerify,
  cmdReport, cmdDiagnosticReport, cmdWs, cmdQuestion, cmdConfirm, cmdWhere, main,
};

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]); }
  catch { return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]); }
}

if (isMainModule()) process.exit(main());
