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

/* ──────────────────────────────────────────────────────────────────  comandos */

function cmdVerify(root, file) {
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
  const oks = [], fails = [], warns = [];
  const HASH_RX = /^sha256:[0-9a-f]{8,64}$/;
  const raw = fs.readFileSync(p, "utf-8");
  let fm = {};
  let body0 = "";
  const fmEnd = raw.startsWith("---") ? fmClose(raw) : -1;
  if (fmEnd >= 0) body0 = raw.slice(fmEnd + 3);
  if (p.endsWith(".yaml") || p.endsWith(".yml")) {
    try { yload(raw); oks.push("YAML parses"); } catch (e) { fails.push("YAML does not parse: " + String(e.message).split("\n")[0]); }
  } else if (raw.startsWith("---")) {
    if (fmEnd < 0) fails.push("frontmatter opened with '---' but never closed (missing closing '---' line)");
    else {
      try { fm = yload(raw.slice(3, fmEnd)) || {}; oks.push("frontmatter parses"); }
      catch (e) { fails.push("frontmatter does not parse: " + String(e.message).split("\n")[0]); }
    }
  } else fails.push("no frontmatter (--- block) at the top");
  // The valid set is READ from method.yaml's status machine, never retyped:
  // the retyped trio failed every `superseded` document (legal, terminal,
  // "kept for history") and would have failed `rejected` — the third
  // always-red alarm, and an alarm that always rings stops being an alarm.
  if (fm.status) {
    if (statuses.includes(fm.status)) oks.push(`status '${fm.status}' valid`);
    else fails.push(`status '${fm.status}' not in ${statuses.join("|")} (the machine in spec/method.yaml)`);
  }
  // Printed for every document that can be approved NOW: one in review, and
  // one approved and since edited (the re-approval — the common case, and the
  // one the first draft of this line forgot: the conductor is told to pass
  // --expect and had nowhere to read the hash from, except the stale one in
  // the approval record, which the door then rightly refused).
  if (fmEnd >= 0) {
    const hNow = sha256Text(raw);
    if (fm.status === "review")
      oks.push(`content hash ${hNow} — this is the version being read; \`approve --expect ${hNow}\` stamps exactly it and refuses anything written after`);
    else if (fm.status === "approved" && fm.approval?.content_hash && fm.approval.content_hash !== hNow)
      oks.push(`content hash ${hNow} — the AMENDED version being read (the approval on record is of ${fm.approval.content_hash}); \`approve --expect ${hNow}\` re-approves exactly it and refuses anything written after`);
  }
  if (fm.status === "approved") {
    if (!fm.approval?.content_hash) fails.push("approved without approval.content_hash");
    else if (fm.approval.content_hash !== sha256Text(raw)) fails.push("approval hash MISMATCH — content changed after the approve");
    else oks.push("approval hash matches the current content" +
      (fm.approval.correction ? ` — recorded as CORRECTION by ${fm.approval.by ?? "?"} on ${fm.approval.at ?? "?"} (confirmed inside the envelope, not re-reviewed; reason on record)` : ""));
  }
  let selfKey = null, selfArt = null;
  for (const [k, a] of Object.entries(arts))
    if (findInstances(a, root, inst, "*").includes(p)) { selfKey = k; selfArt = a; break; }
  if (selfKey) oks.push(`registered artifact: ${selfKey}` + (selfArt.lineage === "snapshot" ? " (snapshot — inputs are observed-at)" : ""));
  // PRODUCED BY (1.26.0) — the record names the action that wrote it,
  // stamped with `status` (agent.yaml § write_order). Field case: the author
  // could not tell whether a second QA pass had been `run_qa` again or
  // `revalidate` — the records looked the same, and the method's economy
  // (revalidate re-executes the bugs, run_qa redoes the plan) was invisible.
  // Read when present; legacy records without it are not warned.
  if (fm.produced_by != null) {
    const m = String(fm.produced_by).match(/^([a-z0-9-]+)\.([a-z0-9_]+)$/);
    const act = m ? agents?.[m[1]]?.contract?.actions?.[m[2]] : null;
    const writesSelf = act && selfKey && [].concat(act.writes?.artifact ?? []).includes(selfKey);
    if (!m) warns.push(`produced_by '${fm.produced_by}' does not parse — the grammar is <agent-key>.<action>, e.g. qa-executor.revalidate`);
    else if (!act) warns.push(`produced_by names ${fm.produced_by}, an action no registered agent declares — a record signed by nobody the registry knows`);
    else if (selfKey && !writesSelf) warns.push(`produced_by names ${fm.produced_by}, whose contract does not write '${selfKey}' — the record claims a producer that could not have produced it`);
    else oks.push(`produced by ${fm.produced_by}` + (selfKey ? ` (declared writer of ${selfKey})` : ""));
  }
  // PER-TASK RECORDS (1.22.1): evidencias, qa, bugs and codereview are
  // numbered with the TASK's seq — qa-0003.md is the qa OF 0003_task.md, the
  // convention evidencias always had ("Task: {seq}_task.md"). 1.22.0 misread
  // the author's numbering as review ROUNDS ("the newest counts") and would
  // have marked task 1's qa as history behind task 3's; corrected here. The
  // record without its task is an orphan: a number that claims a task that
  // does not exist beside it.
  if (selfKey && selfArt.per_task && selfKey !== "task") {
    const n = recordSeq(selfKey, p);
    if (n == null) oks.push(`${selfKey} with no task number — a FOLDER-LEVEL record (the verdict of the whole ${path.basename(path.dirname(p))} task set, not of one task)`);
    else {
      const taskArt = arts["task"];
      const mate = (taskArt ? findInstances(taskArt, root, inst, "*") : []).find(f => path.dirname(f) === path.dirname(p) && taskSeq(f) === n);
      if (mate) oks.push(`belongs to task ${n} — ${path.basename(mate)} is beside it`);
      else warns.push(`numbered ${n} but NO task ${n} beside it — an orphan record claiming a task that does not exist in this folder (renumbered task, or a number invented as a round)`);
    }
  }
  // THE QUEUE CHECKS — external-questions only. Born from a field loss
  // (2026-08-14): three parallel writers rewrote the whole file, the YAML
  // stopped parsing, and eight entries vanished while this command still
  // said "YAML parses ✓" — two checks total, both green over the wreck.
  // The queue's entry_schema declares sequential ids, which makes loss
  // COMPUTABLE: an append-only entry never leaves the file, so a hole in
  // the sequence IS a lost (or never-recorded) entry. Checked PER PREFIX
  // FAMILY, not per canonical grammar: the field file carries two id
  // families (EQ-nn canonical, EXT-nnn grandfathered — renumbering would
  // break the documents that cite them), and the lost eight were EXT-nnn.
  // A check keyed to EQ-nn alone would have passed green over exactly the
  // entries the field lost — the false-green this whole check exists to kill.
  if (selfKey === "external-questions") {
    let qs = null;
    try { qs = yload(raw); } catch { /* the parse failure is already a fail above */ }
    if (Array.isArray(qs)) {
      const ids = qs.map((q) => String(q?.id ?? ""));
      // global uniqueness — two writers colliding leaves duplicates
      const count = new Map();
      for (const v of ids) if (v) count.set(v, (count.get(v) ?? 0) + 1);
      const dups = [...count].filter(([, n]) => n > 1);
      if (dups.length) fails.push(`duplicate id(s): ${dups.map(([v, n]) => `${v} ×${n}`).join(", ")} — two writers collided, or an entry was pasted twice`);
      else oks.push(`${qs.length} entr${qs.length === 1 ? "y" : "ies"}, ids unique`);
      // per-family sequence
      const fams = new Map();
      for (const v of ids) {
        const m = /^([A-Za-z]+)-(\d+)$/.exec(v);
        if (m) {
          const k = m[1];
          if (!fams.has(k)) fams.set(k, { nums: [], width: 0 });
          const fam = fams.get(k);
          fam.nums.push(parseInt(m[2], 10));
          fam.width = Math.max(fam.width, m[2].length);
        } else if (v) warns.push(`id '${v}' matches no <PREFIX>-<number> family — the sequence check cannot watch it`);
      }
      for (const [famK, fam] of [...fams].sort()) {
        const uniq = [...new Set(fam.nums)].sort((a, b) => a - b);
        const label = (n) => `${famK}-${String(n).padStart(fam.width, "0")}`;
        const missing = [];
        for (let n = uniq[0]; n <= uniq[uniq.length - 1]; n++) if (!uniq.includes(n)) missing.push(n);
        if (missing.length)
          fails.push(`sequence gap in the ${famK} family: missing ${missing.map(label).join(", ")} — an entry was lost or never recorded (append-only entries never leave the file)`);
        else oks.push(`${famK} family sequential: ${label(uniq[0])}–${label(uniq[uniq.length - 1])}, no gaps`);
        if (uniq[0] > 1)
          warns.push(`${famK} family starts at ${label(uniq[0])} — entries below it may have been lost before this file's history, or numbering started high; check the documents that cite ${famK}- ids`);
      }
      // entry shape — the current schema, with the field's legacy names read
      // via alias and NEVER failed: those are precisely the restored entries,
      // and a false positive on them trains the reader to skip this section.
      const ALIAS = { raised_by: "asked_by", blocks: "blocking" };
      let legacy = 0;
      qs.forEach((q, i) => {
        const idv = ids[i] || `entry #${i + 1}`;
        const st = q?.state ?? "open";
        if (!["open", "answered"].includes(st)) fails.push(`${idv}: state '${st}' not in open|answered`);
        const has = (k) => q?.[k] != null || Object.entries(ALIAS).some(([lk, nk]) => nk === k && q?.[lk] != null);
        if (Object.keys(ALIAS).some((lk) => q?.[lk] != null)) legacy++;
        if (!has("question")) warns.push(`${idv}: no question text`);
        if (st === "open" && !has("owner")) warns.push(`${idv}: open with no owner — nobody to chase`);
        if (st === "answered" && q?.answer == null) warns.push(`${idv}: answered with no recorded answer — the record is the point`);
      });
      if (legacy)
        warns.push(`${legacy} entr${legacy === 1 ? "y has" : "ies have"} legacy field names (raised_by/blocks — a pre-1.13.0 field grammar): read via alias, never rewritten (renaming grandfathered entries breaks traceability)`);
    }
  }
  // THE BANDS CHECKS (1.16.0) — the observe contract must parse BEFORE the
  // day it is needed: a band that does not parse at observe time is a
  // detection hole discovered during the incident. Same tiering discipline
  // as everywhere: config that cannot work fails; config that smells warns.
  if (selfKey === "bands") {
    let bd = null;
    try { bd = yload(raw); } catch { /* the parse failure is already a fail above */ }
    if (bd && !Array.isArray(bd.metrics)) fails.push("no 'metrics:' list — the bands contract is metrics: [{key, bands: [...]}] (spec/artifacts.yaml § bands)");
    if (bd && Array.isArray(bd.metrics)) {
      const seen = new Set();
      let nb = 0;
      bd.metrics.forEach((m, i) => {
        const key = String(m?.key ?? "");
        if (!key) { fails.push(`metric #${i + 1} has no 'key'`); return; }
        if (seen.has(key)) fails.push(`metric key '${key}' declared twice — the second silently shadows nothing; it confuses everything`);
        seen.add(key);
        const bands = Array.isArray(m?.bands) ? m.bands : null;
        if (!bands || !bands.length) { fails.push(`${key}: no bands — a metric with no band is telemetry; telemetry lives in the slos`); return; }
        let usesSigma = false;
        for (const b of bands) {
          nb++;
          const w = parseBandWhen(b?.when);
          if (!w) fails.push(`${key}: band '${b?.when}' does not parse — grammar is (over|under) <number>[sigma]`);
          else if (w.sigma) usesSigma = true;
          const sev = String(b?.severity ?? "");
          if (!SEVERITIES.includes(sev)) fails.push(`${key}: band severity '${sev}' not in ${SEVERITIES.join("|")} — canonical keys, never translated`);
        }
        if (usesSigma && !(m?.baseline?.window_days > 0))
          fails.push(`${key}: sigma band without a positive baseline.window_days — a rolling baseline needs a declared window`);
        if (m?.max_age_days != null && !(m.max_age_days > 0))
          warns.push(`${key}: max_age_days is not a positive number — the observing-blind guard will not arm`);
      });
      if (!fails.some((f) => f.includes("band") || f.includes("metric")))
        oks.push(`${bd.metrics.length} metric(s), ${nb} band(s): keys unique, grammar parses, severities canonical`);
    }
  }
  // THE EVALS CHECKS (1.17.0) — the suite's ids are the contract: a case
  // never vanishes (a retired one keeps its heading, marked `retired:`), so
  // a hole in the EV sequence IS a silent deletion — the same computability
  // the queue taught in 1.13.0. The three case labels are method vocabulary;
  // their content speaks the instance's language, so only the LABELS are
  // watched — matching translated content would false-fail (the section-name
  // lesson).
  if (selfKey === "evals") {
    const heads = [...body0.matchAll(/^### +EV-(\d+)\b.*$/gm)];
    if (heads.length) {
      const nums = heads.map((h) => parseInt(h[1], 10));
      const width = Math.max(...heads.map((h) => h[1].length));
      const label = (x) => "EV-" + String(x).padStart(width, "0");
      const dup = nums.filter((v, i) => nums.indexOf(v) !== i);
      if (dup.length) fails.push(`duplicate case id(s): ${[...new Set(dup)].map(label).join(", ")} — two cases answering one id judges neither`);
      const uniq = [...new Set(nums)].sort((a, b) => a - b);
      const missing = [];
      for (let x = uniq[0]; x <= uniq[uniq.length - 1]; x++) if (!uniq.includes(x)) missing.push(x);
      if (missing.length) fails.push(`hole in the EV sequence: missing ${missing.map(label).join(", ")} — a case never vanishes; a retired one keeps its heading marked \`retired:\``);
      if (!dup.length && !missing.length) oks.push(`${heads.length} case(s), EV ids unique and gapless (${label(uniq[0])}–${label(uniq[uniq.length - 1])})`);
      // per-case labeled lines: the block runs to the next ### or section
      const blocks = body0.split(/^### /m).slice(1);
      let retired = 0;
      for (const b of blocks) {
        const m = /^EV-(\d+)\b/.exec(b);
        if (!m) continue;
        const idv = label(parseInt(m[1], 10));
        if (/^retired:/m.test(b)) { retired++; continue; }
        for (const lbl of ["Task:", "Acceptance:", "Origin:"])
          if (!b.includes(lbl)) warns.push(`${idv}: no \`${lbl}\` line — the label is method vocabulary (content localizes; labels do not)`);
      }
      if (retired) oks.push(`${retired} retired case(s) — heading kept, id preserved`);
    } else if (body0.trim()) warns.push("no `### EV-nn` case headings found — the suite's case convention is in artifacts.yaml § evals");
  }
  // THE TRACEABILITY INVARIANT (1.21.0) — the declared-links × table check,
  // third member of the coverage check-class family (defined→cited,
  // sections×structure, now declared-links×table). Born as a promotion: the
  // SAME set-equality invariant was improvised as a throwaway script FOUR
  // times across one review loop, with four different parse bugs — and one
  // bug made the sets match by accident, hiding the single real divergence
  // from the very instrument presented as proof. Vocabulary first (the
  // COVERAGE precedent): the grammar lives in the system-design owner's
  // ## structure — `Traces to:` is a never-translate label, table cells
  // separate components with `·` (comma tolerated), and an id INSIDE A
  // PARENTHESIS is a mention, not an assignment. The check reports set
  // DIFFERENCES — which id, which side — never a bare count: a count that
  // matches by accident is this check's founding bug.
  if (selfKey === "system-design" && p.endsWith(".md")) {
    const stripMentions = (s) => s.replace(/\([^)]*\)/g, " ");
    const rfIds = (s) => [...stripMentions(s).matchAll(/\bRF-\d{1,4}\b/g)].map(m => m[0]);
    const compIds = (s) => [...stripMentions(s).matchAll(/\bCOMP-\d{1,4}\b/g)].map(m => m[0]);
    // side A — the `Traces to:` lines, each under the last DEFINED component.
    // A definition is POSITIONAL: the block opener `**COMP-nn — Name**`
    // (blockquoted or a heading), the id at the START followed by the name
    // dash. Presence is not definition — `**Talks to:** COMP-02 (why)` is the
    // template's own prescribed output, and a guard that promotes a mention
    // to a definition is the founding parse-bug class reborn (caught by this
    // release's OWN planted-bug run before it shipped).
    const compDefRx = /^\s*(?:>+\s*)?(?:#{1,6}\s+)?\*{0,2}(COMP-\d{1,4})\*{0,2}\s*[—–-]/;
    const fromLines = new Map();   // RF -> Set(comp)
    let curComp = null, tracesLines = 0, compHeads = 0;
    for (const line of body0.split("\n")) {
      const dm = compDefRx.exec(line);
      if (dm) { curComp = dm[1]; compHeads++; }
      if (/\*\*Traces to:\*\*/.test(line)) {
        tracesLines++;
        if (curComp) for (const rf of rfIds(line.slice(line.indexOf("Traces to:")))) {
          if (!fromLines.has(rf)) fromLines.set(rf, new Set());
          fromLines.get(rf).add(curComp);
        }
      }
    }
    // side B — the traceability table: rows whose first cell holds an RF id
    // and whose second cell holds component ids (`·`-separated; parenthesis
    // = mention, stripped above)
    const fromTable = new Map();   // RF -> Set(comp)
    for (const line of body0.split("\n")) {
      if (!/^\s*\|/.test(line) || /^\s*\|[\s:|-]+\|?\s*$/.test(line)) continue;
      const cells = line.split("|").map(c => c.trim()).filter((c, i, a) => !(i === 0 && !c) && !(i === a.length - 1 && !c));
      if (cells.length < 2) continue;
      const rfs = rfIds(cells[0]); if (!rfs.length) continue;
      const comps = compIds(cells.slice(1).join(" "));
      for (const rf of rfs) {
        if (!fromTable.has(rf)) fromTable.set(rf, new Set());
        for (const c of comps) fromTable.get(rf).add(c);
      }
    }
    if (fromLines.size && fromTable.size) {
      const diffs = [];
      for (const rf of new Set([...fromLines.keys(), ...fromTable.keys()])) {
        const a = fromLines.get(rf), b = fromTable.get(rf);
        if (!a) { diffs.push(`${rf}: in the table (→ ${[...b].sort().join("·")}) but NO component declares it in a \`Traces to:\` line`); continue; }
        if (!b) { diffs.push(`${rf}: declared by ${[...a].sort().join("·")} but MISSING from the traceability table`); continue; }
        const onlyA = [...a].filter(c => !b.has(c)), onlyB = [...b].filter(c => !a.has(c));
        if (onlyA.length || onlyB.length)
          diffs.push(`${rf}: ${onlyA.length ? `${onlyA.sort().join("·")} declare(s) it but the table does not assign them` : ""}${onlyA.length && onlyB.length ? "; " : ""}${onlyB.length ? `the table assigns ${onlyB.sort().join("·")} but their \`Traces to:\` lines do not say so` : ""}`);
      }
      if (diffs.length)
        fails.push(`traceability invariant BROKEN — ${diffs.length} set difference(s) between the components' \`Traces to:\` lines and the traceability table (an id inside a parenthesis is a mention, not an assignment): ${diffs.slice(0, 5).join(" · ")}${diffs.length > 5 ? ` · … and ${diffs.length - 5} more` : ""}`);
      else oks.push(`traceability invariant holds: ${fromLines.size} RF(s) × the components that declare them — \`Traces to:\` lines and the traceability table carry the SAME sets (differences, never counts, are what the machine compares)`);
    } else if (fromLines.size || fromTable.size) {
      warns.push(`traceability invariant cannot arm — only ONE side of the vocabulary is present (${fromLines.size ? "`Traces to:` lines without a parseable RF×component table" : "an RF×component table without `Traces to:` lines"}); half a declared link is a link nothing can cross-check`);
    } else if (compHeads && !tracesLines) {
      warns.push(`${compHeads} component(s) declared but no \`Traces to:\` label found — the label is method vocabulary, never translated (content localizes; labels do not); without it the traceability invariant cannot watch this design`);
    }
  }
  // THE SCENARIO FLOOR (1.21.0) — every RF carries at least one acceptance
  // criterion. A requirement with no scenario is acceptance nobody can check.
  // Warn, never fail at birth: legacy frds predate the label vocabulary, and
  // a false positive trains the user to skip the section. Same labels rule
  // as evals: `Acceptance criteria:` is method vocabulary; the content
  // beside it speaks the instance's language.
  if (selfKey === "frd" && p.endsWith(".md")) {
    const lines = body0.split("\n");
    // [start, RF-id, end] — POSITIONAL definitions and bounded blocks (idBlocks); a mention never opens a block
    const defs = idBlocks(lines, RF_PAT).map(b => [b.start, b.id, b.end]);
    if (defs.length) {
      const bare = [], translated = [];
      let translatedAs = null;
      defs.forEach(([start, id, end]) => {
        const block = lines.slice(start, end);
        const has = (rx) => { const li = block.findIndex(l => rx.test(l)); return li >= 0 && (block.slice(li + 1).some(l => /^\s*>?\s*[-*]\s+\S/.test(l)) || new RegExp(rx.source + String.raw`\s*\S`, rx.flags).test(block[li])); };
        if (has(CRIT_CANON)) return;
        // A scenario under a TRANSLATED label is not a missing scenario. The
        // first reading of a real field frd reported 57 requirements "with no
        // scenario" — every one had four, under `Critérios de aceite:`. Say
        // what is true: the criterion exists, the label is not the method's.
        if (has(CRIT_TRANSLATED)) { translated.push(id); translatedAs ??= CRIT_TRANSLATED.exec(block.find(l => CRIT_TRANSLATED.test(l)))[1]; }
        else bare.push(id);
      });
      // THE BOUNDED-RESTRICTION FLOOR (1.23.0) — a declared restriction travels
      // whole or it warns. The machine does NOT guess what a restriction is
      // (that needs a word list, which false-fires and trains the reader to
      // skip); it checks that a restriction the producer DECLARED with
      // `Restricts:` also carries its `Keeps possible:` — who is restricted
      // never without what survives. Field case (2026-09-02): "never a global
      // list of users" forbade a capability the objective only wanted to
      // gate; undeclared, it passes here in silence — correctly — and the
      // detection net downstream (executor stop-row, qa "taken away", the
      // test-plan backstop) is what catches the undeclared one.
      const halfBound = [];
      defs.forEach(([start, id, end]) => {
        const block = lines.slice(start, end);
        const hasR = block.some(l => /\*\*Restricts:\*\*\s*\S/.test(l));
        const hasK = block.some(l => /\*\*Keeps possible:\*\*\s*\S/.test(l));
        if (hasR && !hasK) halfBound.push(id);
      });
      if (halfBound.length)
        warns.push(`bounded restriction: ${halfBound.length} requirement(s) declare \`Restricts:\` with no \`Keeps possible:\` — ${halfBound.slice(0, 6).join(", ")}${halfBound.length > 6 ? ", …" : ""}. A restriction declared without what survives it is a law nobody downstream can weigh; name what stays possible, and for whom`);
      else if (defs.some(([start, , end]) => lines.slice(start, end).some(l => /\*\*Restricts:\*\*\s*\S/.test(l))))
        oks.push(`bounded restriction: every requirement that declares \`Restricts:\` also declares \`Keeps possible:\``);
      if (translated.length)
        warns.push(`scenario floor: ${translated.length} requirement(s) carry their criteria under a TRANSLATED label (\`${translatedAs}:\`) — ${translated.slice(0, 6).join(", ")}${translated.length > 6 ? ", …" : ""}. The scenarios exist and were read; the label is method vocabulary (\`Acceptance criteria:\` — content localizes, labels do not), and every reader that looks for it by name finds nothing here`);
      if (bare.length)
        warns.push(`scenario floor: ${bare.length} requirement(s) with no \`Acceptance criteria:\` scenario under the definition — ${bare.slice(0, 6).join(", ")}${bare.length > 6 ? ", …" : ""}. A requirement with no scenario is acceptance nobody can check; the label is method vocabulary (content localizes; labels do not)`);
      else if (!translated.length) oks.push(`scenario floor: all ${defs.length} requirement(s) carry at least one acceptance criterion under an \`Acceptance criteria:\` label`);
    }
    // THE DIMENSION CENSUS (1.27.0) — see dimensionCensus(). Counted, never
    // judged: whether a criterion truly covers its dimension is the
    // reviewer's; that the requirement DECLARES the four is this line.
    {
      const dc = dimensionCensus(body0);
      if (dc.rfs && !dc.labeled)
        warns.push(`dimension census: ${dc.rfs} requirement(s) with criteria and NO criterion declares its dimension (\`normal\` · \`boundary\` · \`error\` · \`state\`). The contract asks every requirement to cover the four, as judgment; unlabeled, nobody can COUNT what is covered — a gap that says "only a few are incomplete" stays unmeasured until someone counts by hand`);
      else if (dc.rfs) {
        const t = dc.totals;
        oks.push(`dimension census: ${dc.rfs} requirement(s) with criteria — normal ${t.normal} · boundary ${t.boundary} · error ${t.error} · state ${t.state}` + (dc.na ? ` · ${dc.na} declared n/a with a reason` : "") +
          (dc.missing.length ? "" : " — every requirement declares the four (coverage of each is the reviewer's judgment; the declaration is this count)"));
        if (dc.missing.length)
          warns.push(`dimension census: ${dc.missing.length} of ${dc.rfs} requirement(s) do not declare the four dimensions — ${dc.missing.slice(0, 8).join("; ")}${dc.missing.length > 8 ? "; …" : ""}. Write the missing criterion, or declare it \`n/a\` with the reason; this is the count a gap section owes instead of "some are incomplete"`);
        if (dc.homemade.size || dc.positional)
          warns.push(`dimension census: labels read in a homemade or translated form` + (dc.homemade.size ? ` (${[...dc.homemade].slice(0, 6).join(", ")})` : "") + (dc.positional ? `${dc.homemade.size ? ";" : ""} an unlabeled first criterion read as \`normal\` in ${dc.positional} requirement(s)` : "") +
            `. Counted here; the labels are method vocabulary — \`**normal:**\` · \`**boundary:**\` · \`**error:**\` · \`**state:**\` — and a label outside it is counted by nobody else`);
        if (dc.prose.length)
          warns.push(`dimension census: ${dc.prose.length} requirement(s) write their criteria as PROSE, not as a list — ${dc.prose.slice(0, 6).join(", ")}${dc.prose.length > 6 ? ", …" : ""}. Counted as one criterion that declares no dimension; one criterion per line, each opening with its label, is what makes them countable`);
        if (dc.bareNa.length)
          warns.push(`dimension census: ${dc.bareNa.length} dimension(s) declared \`n/a\` with NO reason — ${dc.bareNa.slice(0, 6).join("; ")}. A dimension is waived with its why, or it is missing`);
      }
    }
    // THE PROVENANCE CENSUS (1.26.0) — see provenanceCensus(). Reported, not
    // judged: inferred is honest; the machine counts and the human ratifies at
    // approve, where the same census prints again. What WARNS is what no
    // reader can count — a requirement with no provenance at all, a mark in a
    // homemade spelling, a value the grammar cannot class.
    const pc = provenanceCensus(body0);
    // NEVER A SILENT ZERO. An frd whose requirements are written in a shape
    // the grammar does not read (plain table rows, ids buried in prose) has
    // no definitions here — and every floor above and the census below would
    // simply not run, which reads as "nothing to report". Say it.
    if (!pc.defs) {
      const seen = new Set([...body0.matchAll(/\bRF-\d{1,4}\b/g)].map(m => m[0]));
      if (seen.size)
        warns.push(`${seen.size} RF id(s) appear in this document and NONE is defined in a shape verify reads (a heading or a bold title carrying the id — the template's \`> **RF-001 — title**\`). The scenario floor, the bounded-restriction floor, the dimension census and the provenance census DID NOT RUN: this is not a clean result, it is an unread document`);
    }
    if (pc.ambiguous.length)
      warns.push(`${pc.ambiguous.length} requirement id(s) are DEFINED more than once in equal standing — ${pc.ambiguous.slice(0, 4).map(([id, at]) => `${id} (body lines ${at.join(", ")})`).join("; ")}${pc.ambiguous.length > 4 ? "; …" : ""}. The first was read; a duplicated or recycled id makes every floor read one requirement and skip the other (a dead id stays dead — frd § Never)`);
    if (pc.defs) {
      oks.push(`provenance census: ${pc.defs} requirement(s) — ${pc.evidence} evidence · ${pc.decision} decision · ${pc.user} user-supplied · ${pc.inferred} inferred · ${pc.none.length} without origin` +
        (pc.inferred ? ` (an inferred requirement is honest; approving this document RATIFIES ${pc.inferred} inference(s) — the approve door prints this count again)` : "") +
        (pc.nfr ? ` · and ${pc.nfr} non-functional requirement(s) (RNF/NFR) defined here that NO floor of this command reads — the count above is the RFs'` : ""));
      if (pc.none.length)
        warns.push(`provenance: ${pc.none.length} requirement(s) with NO \`Provenance:\` line and no inference mark — ${pc.none.slice(0, 6).join(", ")}${pc.none.length > 6 ? ", …" : ""}. A requirement nobody can trace to code, decision, person or inference is the one an agent invented without saying so; write the line (evidence · decision · user-supplied · inferred)`);
      if (pc.homemadeLabel.length)
        warns.push(`provenance: ${pc.homemadeLabel.length} requirement(s) carry their origin under a homemade label (\`${[...pc.labels].slice(0, 3).join(":`, `")}:\`) instead of \`Provenance:\` — read and classed here by its value; the label is method vocabulary, and a line outside it is counted by nobody else`);
      if (pc.homemade.length)
        warns.push(`provenance: ${pc.homemade.length} requirement(s) mark an inference in a homemade way (\`[inferred]\`, "premissa inferida", \`**Assumption**\`) instead of \`Provenance: inferred\` — ${pc.homemade.slice(0, 6).join(", ")}${pc.homemade.length > 6 ? ", …" : ""}. Read as inferred here; the label is method vocabulary, and a mark outside it is counted by nobody else`);
      if (pc.unparsed.length)
        warns.push(`provenance: ${pc.unparsed.length} origin value(s) outside the four classes (evidence · decision · user-supplied · inferred) — ${pc.unparsed.slice(0, 6).join(", ")}${pc.unparsed.length > 6 ? ", …" : ""}. The line exists and says something the machine cannot class; start it with the class`);
      // THE RATIFICATION EDGE — an RF that cites DIV-nn is building on a
      // divergence an agent recorded. Recorded is not ratified (agent.yaml §
      // census: `external` and the reverse's findings are "recorded, not
      // ratified, never citable as evidence"). Field case: a reverse
      // diagnosis never approved by the human classified a legacy behavior
      // as accidental; the FRD built a rule on it that the legacy schema
      // contradicted. The DIV's home document must be APPROVED (hash valid)
      // for the citation to stand as ratified; a DIV defined in THIS document
      // is ratified together with it and is not checked here.
      if (pc.divCites.length) {
        const homes = new Map(); // DIV-id → [file, ratified, artifact, status, standing]
        for (const [k2, a2] of Object.entries(arts))
          for (const f2 of findInstances(a2, root, inst, "*")) {
            if (!f2.endsWith(".md") || f2 === p || !isFileSafe(f2)) continue;
            const [fm2, b2] = readFrontmatter(f2);
            const ratified = fm2.status === "approved" && fm2.approval?.content_hash === sha256Body(f2);
            // DIVs live in tables: the row defines here, and only here. By
            // STANDING across files too — a heading that mentions a DIV in one
            // document never outranks the row that defines it in another.
            for (const d of idBlocks(b2.split("\n"), DIV_PAT, { cell: true }))
              if (!homes.has(d.id) || d.rank > homes.get(d.id)[4]) homes.set(d.id, [path.relative(root, f2), ratified, k2, fm2.status ?? "no status", d.rank]);
          }
        const selfDivs = new Set(idBlocks(body0.split("\n"), DIV_PAT, { cell: true }).map(d => d.id));
        // Counted as the message says: REQUIREMENTS, and distinct citations. A
        // DIV cited three times in one block is one citation by one requirement
        // (1.26.0 counted the mentions and called them requirements).
        const unratSet = new Set(), nowhereSet = new Set(), unratRf = new Set(), nowhereRf = new Set();
        for (const [rf, div] of pc.divCites) {
          if (selfDivs.has(div)) continue;
          const h = homes.get(div);
          if (!h) { nowhereSet.add(`${rf} → ${div}`); nowhereRf.add(rf); }
          else if (!h[1]) { unratSet.add(`${rf} → ${div} (${h[0]}, ${h[3]})`); unratRf.add(rf); }
        }
        const unrat = [...unratSet], nowhere = [...nowhereSet];
        if (unrat.length)
          warns.push(`ratification: ${unratRf.size} requirement(s) build on a divergence NO HUMAN RATIFIED (${unrat.length} citation(s)) — ${unrat.slice(0, 4).join("; ")}${unrat.length > 4 ? "; …" : ""}. A DIV an agent recorded is an observation until its document is approved; until then the requirement's provenance is inferred, and the question belongs to the human before the gate`);
        if (nowhere.length)
          warns.push(`ratification: ${nowhereRf.size} requirement(s) cite a DIV defined in no registered artifact — ${nowhere.slice(0, 4).join("; ")}${nowhere.length > 4 ? "; …" : ""}. A divergence with no home document is a claim nobody can ratify`);
        if (!unrat.length && !nowhere.length)
          oks.push(`ratification: every DIV this document builds on lives in an approved document (or in this one, ratified together)`);
      }
    }
  }
  // THE ENFORCEMENT EDGE (1.21.0) — the decision → check link, fourth member
  // of the declared-links family. An architectural rule recorded in an adr is
  // enforced, at best, by a reviewer's memory; the OPTIONAL frontmatter edge
  // `enforced_by: [EV-nn, ...]` names the evals case that holds the rule up,
  // and a DECLARED edge is a checked edge: pointing at nothing FAILS, and
  // pointing at a retired case FAILS too — a retired check enforces nothing,
  // and an unenforced rule wearing an edge is worse than one saying so. The
  // reverse direction (which decision a case serves) is the case's Origin:
  // line; the case's continuous run is the adapters' merge_gate point.
  if (fm.enforced_by != null) {
    const edges = Array.isArray(fm.enforced_by) ? fm.enforced_by : [fm.enforced_by];
    const live = new Set(), retiredSet = new Set();
    const evArt = arts["evals"];
    for (const f of evArt ? findInstances(evArt, root, inst, "*") : []) {
      if (!f.endsWith(".md") || !isFileSafe(f)) continue;
      for (const b of readFrontmatter(f)[1].split(/^### /m).slice(1)) {
        const m = /^EV-(\d+)\b/.exec(b);
        if (m) (/^retired:/m.test(b) ? retiredSet : live).add(parseInt(m[1], 10));
      }
    }
    for (const e of edges) {
      const m = /^EV-(\d+)$/.exec(String(e).trim());
      if (!m) { fails.push(`enforcement edge '${String(e).slice(0, 24)}' does not parse — the grammar is EV-<number>, an id in the evals suite`); continue; }
      const n = parseInt(m[1], 10);
      if (live.has(n)) oks.push(`enforcement edge EV-${m[1]} resolves to a live case in the evals suite — the decision → check chain is closed (its continuous run is the merge gate's job, not this command's)`);
      else if (retiredSet.has(n)) fails.push(`enforcement edge EV-${m[1]} points at a RETIRED case — a retired check enforces nothing; the rule is unenforced: re-arm the case or remove the edge and say so`);
      else if (!live.size && !retiredSet.size) fails.push(`enforcement edge EV-${m[1]} declared but NO evals suite exists — the decision claims a check nobody wrote (the suite's contract is artifacts.yaml § evals)`);
      else fails.push(`enforcement edge EV-${m[1]} is DANGLING — no such case in the evals suite; the decision claims a check that does not exist, which is exactly the broken link this edge exists to name`);
    }
  }
  // THE REFUTATION FLOOR (1.24.0) — a finding survives its own refutation
  // before it exists, and the survival is WRITTEN: every finding block in a
  // reviewer's record (DR-nn, CR-nn, BUG-nn) carries a `Refuted:` line. The
  // machine checks the label, not the argument: the argument is the
  // reviewer's judgment (its postcondition); the label's presence is what a
  // producer cannot self-attest. Warn tier: legacy records predate the label.
  // Field motive: the review loop's exhaustion ("um vai e vem que confunde")
  // and the doctrine already on record without a mechanism — design-review
  // "a reviewer who always finds something is performing rigor, not
  // exercising it".
  if (["design-review", "codereview", "qa"].includes(selfKey) && p.endsWith(".md")) {
    const lines = body0.split("\n");
    const heads = [];
    lines.forEach((l, i) => { const m = /^>\s*\*\*((?:DR|CR|BUG)-\d{1,4})\*\*/.exec(l); if (m) heads.push([i, m[1]]); });
    if (heads.length) {
      const bare = [];
      heads.forEach(([start, id], k) => {
        const end = k + 1 < heads.length ? heads[k + 1][0] : lines.length;
        if (!lines.slice(start, end).some(l => /\*\*Refuted:\*\*\s*\S/.test(l))) bare.push(id);
      });
      if (bare.length)
        warns.push(`refutation floor: ${bare.length} finding(s) with no \`Refuted:\` line — ${bare.slice(0, 6).join(", ")}${bare.length > 6 ? ", …" : ""}. A finding that never faced its own refutation is an opinion with a severity; write what was tried to kill it and why it survived (the label is method vocabulary, never translated)`);
      else oks.push(`refutation floor: all ${heads.length} finding(s) carry a \`Refuted:\` line`);
    }
  }
  // THE BENIGN-PATH FLOOR (1.24.0) — the other half of the bounded
  // restriction, the half 1.23.0 left with nobody on the other side: the frd
  // declares `Restricts:` / `Keeps possible:`, task-extraction carries them,
  // and NOTHING verified the surviving side. A cross-artifact check, the
  // shape of the traceability invariant: every RF that declares `Restricts:`
  // in the frd(s) must have, in this test-plan, at least one case citing the
  // RF and carrying `Keeps possible:`. A detector verified only against the
  // actor it blocks ships broken and passes its own suite. Warn tier at birth.
  if (selfKey === "test-plan" && p.endsWith(".md")) {
    const restricting = new Map(); // RF -> frd file
    const frdArt = arts["frd"];
    for (const f of frdArt ? findInstances(frdArt, root, inst, "*") : []) {
      if (!f.endsWith(".md") || !isFileSafe(f)) continue;
      const fl = readFrontmatter(f)[1].split("\n");
      idBlocks(fl, RF_PAT).forEach(({ id, start, end }) => {
        if (fl.slice(start, end).some(l => /\*\*Restricts:\*\*\s*\S/.test(l)) && !restricting.has(id)) restricting.set(id, path.relative(root, f));
      });
    }
    if (restricting.size) {
      const lines = body0.split("\n");
      const cases = [];
      lines.forEach((l, i) => { if (/^>\s*\*\*TC-\d{1,4}\b/.test(l)) cases.push(i); });
      const covered = new Set();
      cases.forEach((start, k) => {
        const end = k + 1 < cases.length ? cases[k + 1] : lines.length;
        const block = lines.slice(start, end);
        if (!block.some(l => /\*\*Keeps possible:\*\*\s*\S/.test(l))) return;
        for (const rf of block[0].match(/\bRF-\d{1,4}\b/g) || []) covered.add(rf);
      });
      const missing = [...restricting].filter(([rf]) => !covered.has(rf));
      if (missing.length)
        warns.push(`benign path: ${missing.length} restricting requirement(s) with no case on the surviving side — ${missing.slice(0, 6).map(([rf, src]) => `${rf} (${src})`).join(", ")}${missing.length > 6 ? ", …" : ""}. The RF declares \`Restricts:\`; this plan has no TC citing it that carries \`Keeps possible:\`. A restriction verified only against the actor it blocks is verified on one side`);
      else oks.push(`benign path: every restricting RF (${restricting.size}) has a case on the surviving side (\`Keeps possible:\`)`);
    }
  }
  // COMPLETENESS — the truncation detector. The contract (artifacts.yaml)
  // declares the MINIMUM sections; a run that died mid-write leaves fewer
  // `##` heads than the contract. COUNT, not names: instance docs are written
  // in the instance language, and name-matching would false-fail. A declared
  // "Title" section rides in the H1, not in an H2 — discounted.
  if (selfKey && selfArt.sections && p.endsWith(".md")) {
    const min = selfArt.sections.length -
      (String(selfArt.sections[0]).toLowerCase() === "title" ? 1 : 0);
    const got = (body0.match(/^##\s+/gm) || []).length;
    if (got < min) fails.push(`document has ${got} section(s) ('##' headings); the '${selfKey}' contract declares ${min} minimum — truncated or incomplete run`);
    else oks.push(`sections: ${got} ≥ ${min} declared minimum`);
  }
  // The incomplete-run marker: the producer stamps `status` LAST (see
  // agent.yaml `write_order`). A registered artifact with a body and no
  // status is an interrupted run by definition. Rules are exempt (kind: rule
  // documents are discipline, not runs).
  if (selfKey && p.endsWith(".md") && selfArt.kind !== "rule" && !fm.status)
    fails.push(`registered artifact with no 'status' in the frontmatter — an interrupted run (the producer stamps status LAST; its absence IS the incomplete-run marker)`);
  // KEPT PROMISES — a frontmatter that names a companion file promises it
  // exists; an interrupted run leaves promises unkept and nothing noticed
  // (field case: the truncated FRD's promised frd.yaml). inputs[] is excluded
  // (artifact references, resolved by hash below); approval is metadata.
  {
    const promised = [];
    const walk = (v, trail) => {
      if (trail[0] === "inputs" || trail[0] === "approval") return;
      if (trail[trail.length - 1] === "template") return; // bundle mold reference (rules), not an instance promise
      if (typeof v === "string") {
        if (/^[\w][\w./-]*\.(md|ya?ml)$/.test(v) && !v.includes("*")) promised.push([trail.join("."), v]);
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, [...trail, i]));
      else if (v && typeof v === "object") for (const [k2, x] of Object.entries(v)) walk(x, [...trail, k2]);
    };
    for (const [k2, v] of Object.entries(fm)) walk(v, [k2]);
    for (const [field, rel] of promised) {
      if ([path.join(path.dirname(p), rel), path.join(root, rel)].some(c => fs.existsSync(c)))
        oks.push(`frontmatter promise kept: ${field} → ${rel}`);
      else fails.push(`frontmatter promises '${rel}' (${field}) and it does not exist — an interrupted run leaves its promises unkept`);
    }
  }
  // Cited-but-undeclared guard: a body that cites ADR-nnnn the frontmatter does
  // not declare is a link the machine cannot check (declared-inputs-coverage).
  // SKIPPED for append-only logs (counsel): citing ADRs is their function —
  // the log is the ADR's prehistory, and warning on every entry is noise by
  // construction. And a document never cites ITSELF into staleness: the ADR's
  // own number (its `## structure` requires the ID in the title) is excluded —
  // an alert that fires on every ADR ever written trains the reader to skip
  // the line where a real problem will one day be.
  if (!selfArt?.append_only) {
    // Extract the ADR NUMBER from the key whatever its shape (slug "0004-sync"
    // or full path ".../adr/0004-sync...md") — slice(0,4) matched "docs" on
    // path keys and false-warned on EVERY declared ADR. When everything warns,
    // nothing warns.
    const declared = new Set();
    for (const i of (fm.inputs || [])) if (i.artifact === "adr") {
      const m = String(i.key ?? "").match(/(\d{3,4})/);
      if (m) declared.add(m[1].padStart(4, "0"));
    }
    let own = null;
    if (selfKey === "adr" || p.split(path.sep).includes("adr")) {
      const m = path.basename(p).match(/^(\d{3,4})-/);
      if (m) own = m[1].padStart(4, "0");
    }
    const cited = new Set([...body0.matchAll(/ADR-(\d{3,4})/g)].map(m => m[1].padStart(4, "0")));
    for (const n of cited) if (n !== own && ![...declared].some(k => k.startsWith(n)))
      warns.push(`body cites ADR-${n} but inputs[] does not declare it — undeclared link, invisible to staleness`);
    // STANDING ON A SUPERSEDED DECISION (1.28.0). An ADR is a snapshot: its
    // hash never goes stale, so a document that declares or cites an ADR
    // since SUPERSEDED kept every check green — the input still "matched".
    // The field coordinator found these by hand. Living documents only: a
    // record of a moment (a review, an evidence file, another ADR) observed
    // the decision that stood then, and does not rot.
    if (selfArt?.lineage !== "snapshot" && arts["adr"]) {
      const adrFiles = findInstances(arts["adr"], root, inst, "*").filter(f => f.endsWith(".md") && isFileSafe(f));
      for (const n of new Set([...declared, ...cited])) {
        if (n === own) continue;
        const f = adrFiles.find(x => path.basename(x).startsWith(n + "-"));
        if (!f) continue;
        const [afm, abody] = readFrontmatter(f);
        const byBody = (/\*\*Superseded by:\*\*\s*(ADR-\d{3,4})/.exec(abody) || [])[1];
        const by = afm.superseded_by ?? byBody ?? null;
        if (afm.status === "superseded" || by)
          warns.push(`depends on ADR-${n}, which is SUPERSEDED${by ? ` by ${String(by).replace(/^(\d)/, "ADR-$1")}` : ""} — this document stands on a decision that no longer does. Re-read it against the superseding ADR and re-cite, or say here why the old decision still governs this part`);
      }
    }
  }
  // PROSE REFERENCES — the two rot vectors caught in the field, four times,
  // four owners. (a) A hash quoted in the BODY is a claim staleness does not
  // watch: one survived three rounds and an approval while wrong. Check it
  // against every current instance and the declared inputs; matching nothing
  // means it drifted or was born wrong. (b) A NAKED file:line anchor rots on
  // any edit of the cited file and nothing tells the citer — warned on LIVE
  // lineage only (a snapshot is a record of a moment; its anchors observe,
  // they do not rot — but see below: snapshots still get the fragment check,
  // reported as OBSERVATION, because the dossier's trust strip counts
  // "anchors verified" and a number the machine never checked would be the
  // exact self-attestation this command exists to kill; a FRESH snapshot
  // whose fragment is not at the line is mis-transcribed evidence, an OLD
  // one is the drift the method would have watched — the reader dates it,
  // the machine only reports as-of-now). NAKED is the operative word: the reverse's evidence
  // discipline REQUIRES file:line citations of code, and a guard that fires
  // on the method's own prescribed output is defect #3 reborn. The line is
  // drawn by content, and CHECKED not trusted: an anchor carrying the observed
  // fragment in backticks on the same line (`path:line` + `what was seen`) is
  // re-read against the cited file — fragment at the line = evidence proven,
  // fragment elsewhere = the drift caught and named, fragment gone = evidence
  // rotted. Presence of backticks is not a free pass (that is gameable); the
  // machine checks the fragment, the same "what a machine can check, a machine
  // checks" the correction gate will use.
  // THE HAND-MAINTAINED LINEAGE KEY (1.25.0). Field case, three artifacts:
  // the runtime overwrote every approval it replaced and kept no hash of the
  // previous one, so whoever re-approved wrote `superseded_approval` into the
  // frontmatter by hand — true lineage, read by nobody, and a mirror that rots
  // the first time an approve happens without the hand remembering. The
  // runtime now records the generation it overwrites (approval.previous, all
  // three doors). The hand key is READ here, never written, never rewritten:
  // its hashes count as superseded (below), and its presence is named.
  if (fm.superseded_approval != null)
    warns.push("frontmatter carries `superseded_approval` — a hand-maintained key the runtime never wrote and never read; since 1.25.0 every approve door records the approval it replaces in approval.previous, so the next approve through any door records this lineage itself. Then delete the hand key: a mirror kept by hand is right until the day someone forgets it, and that day it reassures");
  {
    const citedHashes = [...body0.matchAll(/sha256:([0-9a-f]{8,64})/g)].map(m => m[1]);
    if (citedHashes.length) {
      const current = new Set();
      // superseded: hash prefix → "artifact (replaced on AT by BY)". The
      // runtime's own record first; the field's hand key read in ANY shape
      // (a deep scan for sha256 strings — the shape was never ours to fix).
      const superseded = new Map();
      for (const [k, a] of Object.entries(arts))
        for (const f of findInstances(a, root, inst, "*"))
          if ((f.endsWith(".md") || f.endsWith(".yaml")) && isFileSafe(f)) {
            current.add(sha256Body(f).slice("sha256:".length));
            if (!f.endsWith(".md")) continue;
            const [ofm] = readFrontmatter(f);
            const prev = ofm.approval?.previous;
            const pm = String(prev?.content_hash ?? "").match(/^sha256:([0-9a-f]+)$/);
            if (pm) superseded.set(pm[1].slice(0, 16), `${k} (replaced on ${ofm.approval?.at ?? "?"} by ${ofm.approval?.by ?? "?"}; the superseded approval was ${prev.by ?? "?"}'s on ${prev.at ?? "?"})`);
            if (ofm.superseded_approval != null)
              for (const m of JSON.stringify(ofm.superseded_approval).matchAll(/sha256:([0-9a-f]{8,64})/g))
                if (!superseded.has(m[1].slice(0, 16))) superseded.set(m[1].slice(0, 16), `${k} (recorded in its hand-written superseded_approval key)`);
          }
      for (const i of (fm.inputs || [])) {
        const m = String(i.hash ?? "").match(/^sha256:([0-9a-f]+)$/);
        if (m) current.add(m[1].slice(0, 16));
      }
      for (const h of new Set(citedHashes)) {
        const pre = h.slice(0, 16);
        if ([...current].some(c => c.startsWith(pre) || pre.startsWith(c))) continue;
        const sup = [...superseded.entries()].find(([c]) => c.startsWith(pre) || pre.startsWith(c));
        if (sup)
          warns.push(`body cites hash sha256:${h.slice(0, 12)}… which is a SUPERSEDED approval of ${sup[1]} — the text was written against a version that no longer stands; re-read it against the current approval and re-cite, or drop the hash`);
        else
          warns.push(`body cites hash sha256:${h.slice(0, 12)}… that matches NO current artifact and NO declared input — a prose hash nothing watches; declare it in inputs[] or drop it from the text`);
      }
    }
    if (selfArt && p.endsWith(".md")) {
      const snap = selfArt.lineage === "snapshot";
      const TLD = /^(com|org|net|io|ai|dev|co|br)$/;
      const ANCHOR = /([\w./-]+\.([a-z]{1,4})):(\d{1,5})\b/g;
      const norm = (s) => s.replace(/\s+/g, " ").trim();
      const fileCache = new Map();
      const readLines = (fp) => { if (!fileCache.has(fp)) fileCache.set(fp, fs.readFileSync(fp, "utf-8").split("\n")); return fileCache.get(fp); };
      const resolveFile = (rel) => {
        for (const c of [path.join(path.dirname(p), rel), path.join(root, rel)])
          if (isFileSafe(c)) return c;
        return null;
      };
      const W = 2; // window around the cited line: tolerate small edits, catch real drift
      let naked = 0, proven = 0, drifted = 0, rotted = 0, unresolvable = 0;
      // A LINE NUMBER INTO A GOVERNED DOCUMENT (1.28.0) is a different animal
      // from a line number into code. The reverse's discipline — file:line
      // WITH the fragment — is for code, which changes when someone changes
      // it. A governed document's lines move on every edit AND on every
      // approval: the runtime itself grows the frontmatter (the record, the
      // envelope, the previous generation), shifting the whole body. Field
      // week: 40 citations displaced in one contract; a review's line column
      // wrong the moment the reviewed document was approved. The method's own
      // rule was already "cite the section by name"; nothing enforced it and
      // nothing resolved an id. Counted apart, named with the way out.
      const governed = new Set();
      for (const a2 of Object.values(arts))
        for (const f2 of findInstances(a2, root, inst, "*")) if (f2.endsWith(".md")) governed.add(path.resolve(f2));
      let docAnchors = 0, docMoved = 0, docExample = null;
      // THE FORM THE FIELD ACTUALLY WRITES (1.29.0). 1.28.0 counted
      // `file.md:834` and the project it was written for had none: its 165
      // line citations in one contract read `system design L834`, `ADR-0012
      // L140`, `FRD L412`. Written from a description, again, and silent on
      // the real document. An `Lnnn` token in a governed document's prose is
      // a line citation of some document; the machine cannot even re-read it
      // (no file, no fragment), which is one more reason it should be an id.
      let lRefs = 0, lExample = null, inFence = false;
      for (const line of body0.split("\n")) {
        if (/^\s*(?:>+\s*)?```/.test(line)) { inFence = !inFence; continue; }
        if (inFence) continue;
        const prose = line.replace(/`[^`]*`/g, "");
        const n = (prose.match(/\bL\d{2,5}\b/g) || []).length;
        if (!n) continue;
        lRefs += n;
        lExample ??= (/(?:(?!L\d)[\p{L}][\p{L}0-9-]*(?: (?!L\d)[\p{L}][\p{L}-]*)? )?\bL\d{2,5}\b/u.exec(prose) || [""])[0].trim();
      }
      for (const line of body0.split("\n")) {
        const anchors = [...line.matchAll(ANCHOR)].filter(m => !TLD.test(m[2]));
        if (!anchors.length) continue;
        // backtick spans that are NOT themselves anchors = the observed fragments
        const frags = [...line.matchAll(/`([^`]+)`/g)].map(m => m[1])
          .filter(s => ![...s.matchAll(ANCHOR)].some(m => !TLD.test(m[2])));
        for (const a of anchors) {
          const file = resolveFile(a[1]);
          const isDoc = Boolean(file) && governed.has(path.resolve(file));
          if (isDoc) { docAnchors++; docExample ??= `${a[1]}:${a[3]}`; }
          if (!frags.length) { if (!isDoc) naked++; continue; }   // presence is required, but not enough
          if (!file) { unresolvable++; continue; }          // carries a fragment, cannot verify
          const srcLines = readLines(file), ln = +a[3];
          const win = norm(srcLines.slice(Math.max(0, ln - 1 - W), ln + W).join(" "));
          const whole = norm(srcLines.join(" "));
          let hit = false, near = false;
          for (const fr of frags) { const nf = norm(fr); if (!nf) continue; if (win.includes(nf)) { hit = true; break; } if (whole.includes(nf)) near = true; }
          if (isDoc) { if (!hit) docMoved++; continue; }     // reported once, below, with the way out — not as code drift
          if (hit) proven++; else if (near) drifted++; else rotted++;
        }
      }
      if (snap) {
        // Snapshot: OBSERVATION, never a warning and never a failure — the
        // record observed a moment; only the reader knows if this snapshot is
        // fresh (mismatch = mis-transcription) or old (mismatch = the drift
        // the method would have watched). The machine reports as-of-now so
        // the dossier's "anchors verified" is a checked number, not a claim.
        if (proven || drifted || rotted || unresolvable)
          oks.push(`snapshot evidence, as of NOW: ${proven} anchor(s) match the cited line, ${drifted} moved elsewhere in the file, ${rotted} no longer in the file, ${unresolvable} unresolvable path(s) — fresh snapshot ⇒ fix the transcription; old snapshot ⇒ drift since the record (expected; a new diagnosis measures it)`);
        if (docAnchors || lRefs)
          oks.push(`snapshot evidence: ${docAnchors + lRefs} reference(s) cite a governed document by LINE (e.g. ${docExample ?? lExample})` + (docMoved ? `, ${docMoved} no longer at that line` : "") + ` — observed, not warned: this record saw a moment. The next record cites the id or the §section; a governed document's lines move at every approval`);
      } else {
        if (docAnchors || lRefs)
          warns.push(`${docAnchors + lRefs} reference(s) cite a GOVERNED DOCUMENT by line number (e.g. ${docExample ?? lExample})` + (lRefs ? ` — ${lRefs} in the \`Lnnn\` form, which names no file the machine could re-read` : "") + (docMoved ? ` — ${docMoved} already point at the wrong line` : "") + `. A governed document's lines move on every edit AND on every approval (the approval record grows the frontmatter above the body): cite the id or the §section instead. \`docod.mjs where <ID>\` prints where an id lives now, and an id does not move`);
        if (proven) oks.push(`prose evidence: ${proven} file:line anchor(s) verified — the observed fragment is present at the cited line`);
        if (naked)
          warns.push(`body anchors ${naked} reference(s) by NAKED file:line (no observed fragment alongside) — a bare line anchor rots on any edit of the cited file and nothing tells the citer; cite the anchor WITH the observed fragment in backticks on the same line, or reference by section name and declare the source in inputs[]`);
        if (drifted)
          warns.push(`${drifted} file:line anchor(s) DRIFTED — the observed fragment is no longer at the cited line but still exists elsewhere in the cited file; the line moved, update the anchor`);
        if (rotted)
          warns.push(`${rotted} file:line anchor(s) carry an observed fragment that is GONE from the cited file — evidence rotted or was mis-transcribed; re-verify against the current code`);
        if (unresolvable)
          warns.push(`${unresolvable} file:line anchor(s) carry a fragment but the cited path could not be resolved to verify it — check the path is project-relative`);
      }
    }
  }
  // THE AGENT'S READINGS, COUNTED (1.29.0) — see readingMarks(). Derived on
  // every run from the document and the confirmations log; the paragraph a
  // field project rewrote on each of twenty-two rounds ("SD-A01 to SD-A124
  // are confirmed, the rewritten sentence of SD-A106 goes back…") is this
  // block, and nobody maintains it.
  if (selfKey && p.endsWith(".md")) {
    const rs = readingsState(root, inst, p, body0, selfKey, arts);
    if (rs.broken) fails.push(`${path.relative(root, rs.file)} does not parse (${rs.broken}) — the confirmations of this document's readings cannot be read; possible LOSS, never "none confirmed"`);
    else if (rs.marks.size) {
      const kinds = Object.entries(rs.kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${k}`).join(" · ");
      // A RECORD OF A MOMENT (a review, an impact report, an ADR) is observed,
      // never chased: its readings were the reviewer's at the time, the record
      // does not change, and asking the human today to confirm a hundred
      // sentences of four past reviews is the bureaucracy this release exists
      // to remove. Counted and shown; `confirm` still works if he wants it.
      const record = selfArt?.lineage === "snapshot";
      oks.push(`agent readings: ${rs.marks.size} mark(s) — ${rs.confirmed.length} confirmed · ${rs.rewritten.length} rewritten since confirmation · ${rs.pending.length} never confirmed (${kinds})` +
        (record ? " — a record of a moment: observed, not chased" : ""));
      const cmd = `docod.mjs confirm ${path.relative(root, p)} --marks <ids> --by <who>`;
      if (record) { /* observed */ }
      else if (rs.rewritten.length)
        warns.push(`readings: ${rs.rewritten.length} sentence(s) were REWRITTEN after the human confirmed them — ${rs.rewritten.slice(0, 10).map(rs.tag).join(", ")}${rs.rewritten.length > 10 ? ", …" : ""}. The confirmation was of the old wording; the new one awaits the human again (${cmd})`);
      if (!record && rs.pending.length) {
        const risky = rs.pending.filter(id => RISKY_KINDS.has(rs.marks.get(id).kind));
        const first = [...risky, ...rs.pending.filter(id => !risky.includes(id))];
        warns.push(`readings: ${rs.pending.length} agent reading(s) NEVER confirmed by the human — ${first.slice(0, 10).map(rs.tag).join(", ")}${first.length > 10 ? ", …" : ""}` +
          (risky.length ? `. ${risky.length} of them create a rule, restrict someone outside or interpret a decision: those are read ONE BY ONE and named in the command, never confirmed by a range` : "") +
          `. An agent's reading is not the user's decision until the user says so: ${cmd}` +
          (rs.confirmed.length + rs.rewritten.length === 0 ? " — and if these were confirmed before 1.29.0 and recorded in prose, one command with the range records them" : ""));
      }
    }
    if (rs.unknown.length)
      warns.push(`readings: ${rs.unknown.reduce((n, [, c]) => n + c, 0)} mark(s) carry a prefix NO artifact declares (${rs.unknown.map(([x, n]) => `${x}: ${n}`).join(", ")}) — counted for no one and confirmable by no one. If they are this document's own readings, declare the prefix in THIS project's docod.yaml — \`reading_marks: { ${selfKey}: [${rs.unknown[0][0]}] }\`; if they cite another document's, declare it there for that artifact. Never in .docod/spec: that registry is the method's, the same for every project, and the next install overwrites it. The machine does not guess whose a mark is`);
  }
  // THE SOURCE A SENTENCE CITES EXISTS (1.29.0). The field closes a sentence
  // with the decisions-log key of the answer it rests on — (`frd-q04-persona`).
  // A key that no log holds is a source that does not exist: a typo, or an
  // answer that was never recorded. Checked only in parentheses (the source
  // position) and only when the document demonstrably uses the convention —
  // at least one cited key resolves — so a backticked slug that is a package
  // name never rings.
  if (selfKey && p.endsWith(".md") && arts["decisions"]) {
    const keys = new Set();
    let unreadable = 0;
    // the logs are one file PER AGENT ({agent} in the registry's path, which
    // the instance finder does not expand): every agent's log is searched
    const logs = new Set();
    for (const tpl of Object.values(arts["decisions"].path || {}))
      for (const pat of resolvePaths(tpl.replaceAll("{agent}", "*"), root, inst, "*")) for (const lf of globq(pat)) logs.add(lf);
    for (const lf of logs) {
      if (!/\.ya?ml$/.test(lf) || !isFileSafe(lf)) continue;
      let d; try { d = yload(fs.readFileSync(lf, "utf-8")); } catch { unreadable++; continue; }
      for (const it of Array.isArray(d) ? d : Object.values(d ?? {}).flat())
        for (const k of [it?.key, it?.id]) if (typeof k === "string") keys.add(k);
    }
    if (keys.size) {
      const cited = new Set();
      for (const par of body0.matchAll(/\(([^()]{3,400})\)/g))
        for (const k of par[1].matchAll(/`([a-z0-9]+(?:-[a-z0-9]+){2,})`/g)) cited.add(k[1]);
      const hit = [...cited].filter(k => keys.has(k)), miss = [...cited].filter(k => !keys.has(k));
      if (hit.length) {
        oks.push(`sources: ${hit.length} decisions-log key(s) cited in this document resolve to a recorded answer`);
        if (miss.length)
          warns.push(`sources: ${miss.length} cited key(s) are in NO decisions log — ${miss.slice(0, 5).map(k => "`" + k + "`").join(", ")}${miss.length > 5 ? ", …" : ""}. A sentence that rests on an answer nobody recorded rests on nothing: record the answer, or fix the key` +
            (unreadable ? ` (${unreadable} log file(s) did not parse and were not searched — the key may live there)` : ""));
      }
    }
  }
  // ABSOLUTE-ABSENCE guard — a produced narrative that claims no rationale/decision
  // exists at all ("not one why", "no decision on file", "never recorded") over-reads
  // a metric: a zero in ONE census class is not absence of the concept. The field
  // flatten was "0 user-supplied / 0 decided → not one why was ever recorded" — false,
  // because legacy rationale lives in `external`, recorded not ratified (see agent.yaml
  // reverse_conventions.census). Flag it so the author confirms against the sibling
  // classes or qualifies it. Snapshot narratives only; what a machine can check, it checks.
  if (p.endsWith(".md") && selfArt?.lineage === "snapshot") {
    const ABS = [
      /\bnot one\b[^.]{0,40}\b(?:why|rationale|reason|decision|recorded)/i,
      /\bno\b[^.,;]{0,30}\b(?:why|rationale|reason|decision)\b[^.,;]{0,30}\b(?:recorded|documented|exists?|on file|ever)/i,
      /\b(?:never|not once)\b[^.,;]{0,25}\b(?:recorded|decided|ratified|documented)\b/i,
      // pt: concept word AND an absence/record verb — "nenhuma razão foi
      // registrada" fires; "nenhuma decisão pendente" must NOT (a false
      // positive trains the reader to ignore the alert — house law).
      /\bnenhum[ao]?\b[^.,;]{0,45}\b(?:porqu\w*|raz[aã]o|racional|decis\w{2,})\b[^.,;]{0,40}\b(?:registrad\w*|documentad\w*|gravad\w*|anotad\w*|existe\w*|em arquivo)/i,
      /\b(?:nunca|jamais)\b[^.,;]{0,30}\b(?:registrad\w*|documentad\w*|decidid\w*|ratificad\w*)\b/i,
    ];
    const hits = [];
    for (const line of body0.split("\n"))
      for (const rx of ABS) { const m = line.match(rx); if (m) { hits.push(m[0].replace(/\s+/g, " ").trim().slice(0, 56)); break; } }
    if (hits.length)
      warns.push(`${hits.length} absolute-absence claim(s) about rationale/decisions (e.g. "${hits[0]}…") — a zero in one census class is NOT absence of the concept; legacy rationale lives in 'external' (recorded, not ratified). Confirm each against the sibling classes, or qualify it ("recorded but never re-ratified")`);
  }
  // COVERAGE — the invariant that lived nowhere. Every gate checks its
  // artifact against its INPUT; nothing checked the input was fully CARRIED
  // FORWARD. Field case (the auth hole, found at task 6 of dozens): the
  // system-design defined "COMP-07 — Identidade & Autorização"; extraction
  // produced the component's NOUNS (tables, enrollment, roles) and lost its
  // VERB (authenticate a request). Every reviewer passed because every
  // reviewer was right inside its own frame — design-review checks design
  // vs ADRs, code-review and QA judge against the task, and the task asked
  // for no auth. And the RF-coverage postcondition ALREADY EXISTED in the
  // extraction contract — in band, where deterministic checks degenerate
  // into self-attestation (the exact lesson that created this command). So
  // the invariant lives HERE, external, run by the caller: every ID DEFINED
  // upstream (definition-shaped lines — headings, bold entries — in the
  // system-design and the FRD) must be CITED by at least one task file. A
  // citation, including a declared gap in the index, is visibility; zero
  // citations is a hole nobody has looked at.
  if (selfKey === "tasks") {
    const ID_GRAMMAR = String.raw`[A-Z]{2,6}(?:-[A-Z]{2,6})*-\d{1,4}`; // one ID vocabulary (computeEnvelope's), as a pattern source — no regex sliced by position
    const defined = new Map(); // id -> defining file (relative)
    for (const srcKey of ["system-design", "frd"]) {
      const art = arts[srcKey]; if (!art) continue;
      for (const f of findInstances(art, root, inst, "*")) {
        if (!f.endsWith(".md") || !isFileSafe(f)) continue;
        const [, sbody] = readFrontmatter(f);
        for (const line of sbody.split("\n")) {
          const id = defAt(line, ID_GRAMMAR)?.id; // the COVERAGE grammar, positional: `> **Traces:** OBJ-1` defines nothing, and neither does a plain table cell (`| SHA-256 | … |`)
          if (id && !id.startsWith("ADR-") && !defined.has(id))
            defined.set(id, path.relative(root, f));
        }
      }
    }
    if (defined.size) {
      let corpus = "";
      for (const k of ["tasks", "task"]) {
        const art = arts[k]; if (!art) continue;
        for (const f of findInstances(art, root, inst, "*"))
          if (f.endsWith(".md") && isFileSafe(f))
            corpus += readFrontmatter(f)[1] + "\n";
      }
      const missing = [...defined].filter(([id]) => !corpus.includes(id));
      if (missing.length)
        warns.push(`COVERAGE: ${missing.length} ID(s) defined upstream have NO task citing them — ${missing.slice(0, 6).map(([id, src]) => `${id} (${src})`).join(", ")}${missing.length > 6 ? ", …" : ""}. Every component/requirement maps to >=1 task, or the gap is DECLARED in the index; extracting a component's nouns while losing its verb is how an auth layer goes missing until task 6`);
      else oks.push(`coverage (visibility): all ${defined.size} upstream-defined ID(s) are cited by at least one task or declared as a gap — citation proves each ID was SEEN by extraction, not that it was built; the verb remains extraction's judgment`);
    }
  }
  for (const inp of fm.inputs || []) {
    if (inp.hash != null && !HASH_RX.test(String(inp.hash)))
      warns.push(`input ${inp.artifact}: hash field holds a NON-HASH value ('${String(inp.hash).slice(0, 40)}') — placeholder written instead of a computed hash`);
    if (inp.external) { oks.push(`input ${inp.artifact}: external provenance (recorded, not resolvable)`); continue; }
    const art = arts[inp.artifact];
    if (!art) { fails.push(`input '${inp.artifact}' is not a registered artifact (mark it external: true if it is outside the registry)`); continue; }
    if (selfArt?.lineage === "snapshot") {
      // a RECORD points at the versions it analyzed; "refreshing" them would lie
      if (inp.lineage === "live")
        warns.push(`input ${inp.artifact}: edge lineage 'live' inside a SNAPSHOT artifact is ignored — a record of a moment never fails; refreshing what it read would lie about what was analyzed`);
      oks.push(`input ${inp.artifact}: observed-at ${inp.hash} (snapshot lineage — not live-checked)`);
      continue;
    }
    if (art.append_only) {
      oks.push(`input ${inp.artifact}: observed state of an append-only source (grows by design — not live-checked)`);
      continue;
    }
    // EDGE-LEVEL lineage — the relation to ONE input is not always the
    // artifact's relation to ALL of them. Field case: security-design vs
    // data-design is a LIVE dependency (the model changes ⇒ the threat model
    // may be WRONG), but the api-contract DERIVES from the security-design —
    // a contract change asks for another look, not invalidation. One
    // artifact-level value forced a false choice (both permanently red, or
    // no alarm at all), and the field workaround — dropping the input and
    // citing it in prose — erased machine-readable provenance: six months
    // later the file reads as "written without looking at the contract".
    // `lineage: snapshot` ON THE ENTRY keeps the relation WRITTEN and the
    // alarm honest: observed-at, reported, never failed — impact-analysis,
    // not staleness, revisits it. Downgrade only; a live edge inside a
    // snapshot artifact stays ignored (above).
    if (inp.lineage != null && !["live", "snapshot"].includes(String(inp.lineage)))
      warns.push(`input ${inp.artifact}: unknown edge lineage '${String(inp.lineage).slice(0, 20)}' — use live | snapshot; treating as live`);
    if (inp.lineage === "snapshot") {
      oks.push(`input ${inp.artifact}: observed-at ${inp.hash} (EDGE-level snapshot — the relation is recorded; when this input changes, impact-analysis revisits it, staleness stays quiet)`);
      continue;
    }
    const cand = findInstances(art, root, inst, "*").filter(f => (f.endsWith(".md") || f.endsWith(".yaml")) && isFileSafe(f));
    const hit = cand.find(f => sha256Body(f) === inp.hash);
    if (hit) {
      oks.push(`input ${inp.artifact}: hash matches ${path.relative(root, hit)}`);
      if (hit.endsWith(".md") && readFrontmatter(hit)[0].status === "superseded")
        warns.push(`input ${inp.artifact}: ${path.relative(root, hit)} is SUPERSEDED — the hash matches a document that no longer stands; re-pin to what replaced it`);
    }
    else fails.push(`input ${inp.artifact}: NO instance matches the declared hash — stale input or wrong hash`);
  }
  // Attribution mismatch — first-class opposition of two judgments with
  // opposite biases: qa says a bug is local, the diff review smells upstream.
  // Neither alone is the alarm; the DISAGREEMENT is. Warn, not fail: two
  // low-confidence judgments disagreeing deserve eyes, not a halted line.
  if (selfKey === "codereview" && Array.isArray(fm.upstream_smells) && fm.upstream_smells.length) {
    // the sibling qa is the SAME TASK's qa (1.22.1): codereview-0003 opposes
    // qa-0003 — both numbered with the task's seq; the pre-1.22.0 fixed
    // `qa.md` is read as a legacy fallback, never failed
    const myN = recordSeq("codereview", p);
    const qaArt = arts["qa"];
    const qas = (qaArt ? findInstances(qaArt, root, inst, "*") : []).filter(f =>
      path.dirname(f) === path.dirname(p) && isFileSafe(f));
    const qaMate = myN != null ? qas.find(f => recordSeq("qa", f) === myN) : null;
    const qaFolder = qas.find(f => recordSeq("qa", f) == null);
    const qaP = qaMate || qaFolder || path.join(path.dirname(p), "qa.md");
    if (!fs.existsSync(qaP)) warns.push(`upstream_smells declared but no qa ${myN != null ? `for task ${myN} ` : ""}beside this review to oppose them against`);
    else {
      if (qaMate) oks.push(`opposing against ${path.basename(qaP)} — the same task's qa`);
      else if (qaFolder) oks.push(`opposing against ${path.basename(qaP)} — the folder-level qa${myN != null ? ` (no per-task qa for task ${myN})` : ""}`);
      const [qfm] = readFrontmatter(qaP);
      const bugs = Object.fromEntries((qfm.bugs || []).map(x => [x.id, x.root_cause]));
      for (const id of fm.upstream_smells)
        if (bugs[id] === "local")
          warns.push(`attribution MISMATCH on ${id}: qa says local, review smells upstream — oppose them before merging`);
    }
  }
  for (const o of oks) console.log(`  ✓ ${o}`);
  for (const w of warns) console.log(`  ⚠ ${w}`);
  for (const f of fails) console.log(`  ✗ ${f}`);
  console.log(fails.length ? `VERIFY FAILED — ${fails.length} problem(s)` :
    warns.length ? `VERIFY OK — with ${warns.length} warning(s)` : "VERIFY OK");
  return fails.length ? 1 : 0;
}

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
  cmdStatus, cmdStart, cmdApprove, cmdRebless, cmdObserve, cmdVerify,
  cmdReport, cmdDiagnosticReport, cmdWs, cmdQuestion, cmdConfirm, cmdWhere, main,
};

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]); }
  catch { return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]); }
}

if (isMainModule()) process.exit(main());
