import fs from "node:fs";
import path from "node:path";
import { isFileSafe } from "../fs.mjs";
import { sha256Body, readFrontmatter } from "../frontmatter.mjs";
import { findInstances, recordSeq } from "../model.mjs";
import { defAt } from "../grammar.mjs";

const HASH_RX = /^sha256:[0-9a-f]{8,64}$/;

function checkTaskCoverage(ctx) {
  const { root, inst, arts, selfKey, oks, warns } = ctx;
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
  if (selfKey !== "tasks") return;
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

function checkInputs(ctx) {
  const { root, inst, arts, selfArt, fm, oks, warns, fails } = ctx;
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
}

function checkAttributionMismatch(ctx) {
  const { root, inst, arts, selfKey, p, fm, oks, warns } = ctx;
  // Attribution mismatch — first-class opposition of two judgments with
  // opposite biases: qa says a bug is local, the diff review smells upstream.
  // Neither alone is the alarm; the DISAGREEMENT is. Warn, not fail: two
  // low-confidence judgments disagreeing deserve eyes, not a halted line.
  if (!(selfKey === "codereview" && Array.isArray(fm.upstream_smells) && fm.upstream_smells.length)) return;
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

export { checkTaskCoverage, checkInputs, checkAttributionMismatch };
