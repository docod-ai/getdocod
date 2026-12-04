import fs from "node:fs";
import path from "node:path";
import { die, isFileSafe, globq } from "./fs.mjs";
import { yload, fmClose, sha256Text, readFrontmatter } from "./frontmatter.mjs";

export function loadModel(root) {
  const instF = path.join(root, "docod.yaml");
  if (!fs.existsSync(instF)) die(`✗ docod.yaml not found in ${root} — run from the project root`);
  const inst = yload(fs.readFileSync(instF, "utf-8"));
  const specDir = path.normalize(path.join(root, inst?.project?.spec || "./spec/"));
  const arts = yload(fs.readFileSync(path.join(specDir, "artifacts.yaml"), "utf-8")).artifacts;
  // A PROJECT'S OWN MARK PREFIXES (1.29.1). The registry declares the prefix
  // of each artifact's readings and is the same for every project. A project
  // that wrote documents before the grammar, with a prefix of its own, says so
  // in ITS docod.yaml — `reading_marks: { api-contract: [AC-] }` — and the
  // runtime knows nothing about any project in particular. 1.29.0 carried one
  // project's legacy prefix in the shared registry: every other project whose
  // contract cites an acceptance criterion as `(AC-12)` would have been told
  // it had an unconfirmed agent reading. Merged here, once, so every reader
  // sees one list; a prefix still names ONE artifact, checked on load.
  if (inst?.reading_marks != null) {
    if (typeof inst.reading_marks !== "object" || Array.isArray(inst.reading_marks))
      die("✗ docod.yaml reading_marks: expected a map of artifact → list of prefixes, e.g. reading_marks: { api-contract: [AC-] }");
    for (const [k, list] of Object.entries(inst.reading_marks)) {
      if (!arts[k]) die(`✗ docod.yaml reading_marks: '${k}' is not an artifact of the registry`);
      for (const px of [].concat(list ?? []).map(String)) {
        if (!/^[A-Z]{2,6}-A?$/.test(px)) die(`✗ docod.yaml reading_marks: '${px}' is not a mark prefix (letters, a dash, optionally the A: SD-A, AC-)`);
        const holder = Object.entries(arts).find(([k2, a]) => k2 !== k && [].concat(a?.reading_marks ?? []).map(String).includes(px));
        if (holder) die(`✗ docod.yaml reading_marks: prefix '${px}' declared for '${k}' already belongs to '${holder[0]}' — a prefix names one artifact`);
        arts[k].reading_marks = [...new Set([...[].concat(arts[k].reading_marks ?? []).map(String), px])];
      }
    }
  }
  const agents = {};
  for (const f of globq(path.join(path.dirname(specDir), "agents", "*.md"))) {
    const [d] = readFrontmatter(f);
    if (d.key) agents[d.key] = d;
  }
  // The STATUS VOCABULARY comes from the spec, never retyped here. Field case
  // (the third always-red alarm in one week): verify hardcoded
  // draft|review|approved and failed every `superseded` document — a state
  // method.yaml itself defines as legal and terminal ("replaced by another
  // artifact; kept for history") — and would have failed `rejected` too. The
  // document described the world correctly; the checker did not know its own
  // specification. A retyped list is the same mirror-without-a-validator the
  // 1.9.0 sections fix killed, and the cure is the same, one step further:
  // do not validate the mirror — DELETE it and read the source.
  // The fallback below is the ONE surviving mirror of the status machine, and
  // a silent fallback fails PERMISSIVE: a spec that restricted the vocabulary
  // would be ignored without a word. So the degradation is never quiet — both
  // paths (unreadable file, missing status: block) announce themselves.
  let statuses = ["draft", "review", "approved", "rejected", "superseded"];
  try {
    const met = yload(fs.readFileSync(path.join(specDir, "method.yaml"), "utf-8"));
    if (met?.status && typeof met.status === "object" && Object.keys(met.status).length)
      statuses = Object.keys(met.status);
    else
      console.error("⚠ spec/method.yaml has no `status:` machine — status vocabulary degraded to the shipped five (permissive fallback; the spec is NOT being read)");
  } catch {
    console.error("⚠ spec/method.yaml unreadable — status vocabulary degraded to the shipped five (permissive fallback; the spec is NOT being read)");
  }
  return { inst, arts, agents, statuses };
}

export function docsRoot(inst) {
  // The artifacts root is the INSTANCE's decision (layer 4). Default: docs/.
  let d = inst?.docsRoot ?? "docs/";
  if (d && !d.endsWith("/")) d += "/";
  return d;
}

export function resolvePaths(tpl, root, inst, ws = null) {
  // Unresolvable placeholders ({seq},{slug},{date},{version}) become globs.
  // ONE pattern PER TARGET: a monorepo instance has tasks under every target's
  // tasksRoot, and showing only the first would make the status/report lie by
  // omission (found in the first real project: the report saw part of the tasks).
  let base = tpl.replaceAll("{docsRoot}", docsRoot(inst));
  if (ws) base = base.replaceAll("{ws}", ws);
  const entries = Object.entries(inst.targets || {});
  const perTarget = (entries.length ? entries : [["*", {}]]).map(([name, t]) =>
    base.replaceAll("{target.tasksRoot}", t.tasksRoot || "tasks/")
        .replaceAll("{target.path}", t.path || ".")
        .replaceAll("{target}", name));
  // {ws} with no ws defined ALSO becomes a glob: an unregistered front's artifact
  // must SHOW UP (as a finding), not vanish. The status never lies.
  return [...new Set(perTarget.map(p =>
    path.join(root, p.replace(/\{(seq|slug|date|version|key|ws)\}/g, "*"))))];
}

export function findInstances(art, root, inst, ws = null) {
  const achados = new Set();
  for (const [scope, tpl] of Object.entries(art.path || {})) {
    if (scope === "ws" && !ws) continue;
    for (const pat of resolvePaths(tpl, root, inst, ws))
      for (const f of globq(pat)) achados.add(f);
    // PER-TASK records (1.22.2): the path became `<key>-{seq}.md`, and the
    // pre-1.22.0 FIXED name (`codereview.md`, `qa.md`, `bugs.md`) stopped
    // matching the glob — every existing project's legacy verdicts vanished
    // from status in silence (field, 2026-09-02). A record the registry
    // knew yesterday never becomes invisible: the fixed name is a FOLDER-
    // LEVEL record (see recordSeq) and stays discoverable.
    if (art.per_task && tpl.includes("-{seq}"))
      for (const pat of resolvePaths(tpl.replace("-{seq}", ""), root, inst, ws))
        for (const f of globq(pat)) achados.add(f);
  }
  return [...achados].sort();
}

// The TASK a per-task record belongs to. Field grammar (2026-09-02, a real
// tasks folder): tasks are `1_task.md` (no padding), evidencias are
// `evidencias-1.0.md` (the task's "1.0" heading id), the registry's own
// contract says `qa-0003.md`. One rule for all: the FIRST number after the
// artifact prefix, read numerically (1 == 01 == 0001; "1.0" is task 1).
// No number at all (`qa-report.md`, legacy `qa.md`/`codereview.md`) is a
// FOLDER-LEVEL record — the verdict of the whole task set, not an orphan.
export function recordSeq(key, file) {
  const base = path.basename(file).replace(/\.md$/, "");
  const m = new RegExp("^" + key.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&") + "[-_]?(\\d+)").exec(base);
  return m ? parseInt(m[1], 10) : null;
}

export function taskSeq(file) {
  const m = path.basename(file).match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/* ─────────────────────────────────────────────────────────── derived state */

export function effectiveStatusFrom(fm, bodyHash) {
  const st = fm.status || "draft";
  const ap = fm.approval;
  const verd = fm.verdict || null;
  if (st === "approved") {
    if (!ap || !ap.content_hash)
      return ["approved?", "⚠ approved with no approval record — who approved it?", verd];
    if (ap.content_hash !== bodyHash)
      return ["review", `⚠ INVALID approval — content changed after the approve by ${ap.by ?? "?"} on ${ap.at ?? "?"}`, verd];
  }
  return [st, null, verd];
}

export function effectiveStatus(p) {
  // The status that does NOT lie: approved only counts if the approval hash matches.
  // Third element: the frontmatter's verdict, when one exists — the gate-limbo
  // message needs it (see possibleActions), and re-reading the file there
  // would be a second parse of the same frontmatter.
  const raw = fs.readFileSync(p, "utf-8");
  let fm = {};
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) { try { fm = yload(raw.slice(3, i2)) || {}; } catch { fm = {}; } }
  }
  return effectiveStatusFrom(fm, sha256Text(raw));
}

export function wsRegistry(root, inst) {
  return path.join(root, docsRoot(inst), "workstreams.yaml");
}

export function loadWorkstreams(root, inst) {
  const f = wsRegistry(root, inst);
  if (!fs.existsSync(f)) return {};
  return yload(fs.readFileSync(f, "utf-8")) || {};
}

export function projectState(root, inst, arts, ws = null) {
  const estado = {};
  for (const [key, art] of Object.entries(arts)) {
    if (String(art.owner ?? "").startsWith("{")) continue;
    const itens = [];
    for (const a of findInstances(art, root, inst, ws)) {
      if (!(a.endsWith(".md") || a.endsWith(".yaml"))) continue;
      if (!isFileSafe(a)) continue;
      if (a.endsWith("workstreams.yaml")) continue;
      const [st, aviso, verd] = a.endsWith(".md") ? effectiveStatus(a) : ["—", null, null];
      itens.push([path.relative(root, a), st, aviso, verd]);
    }
    if (itens.length) estado[key] = itens;
  }
  return estado;
}

export function possibleActions(estado, agents) {
  const okStatus = {}, verdicts = {};
  for (const [k, v] of Object.entries(estado)) {
    okStatus[k] = new Set(v.map(([, st]) => st));
    verdicts[k] = new Set(v.map(([, , , verd]) => verd).filter(Boolean));
  }
  const possiveis = [], travadas = [];
  for (const [ag, d] of Object.entries(agents)) {
    for (const [an, a] of Object.entries(d.contract?.actions || {})) {
      const faltas = [];
      for (const r of a?.requires || []) {
        const aceitos = new Set(r.status || []);
        const tem = okStatus[r.artifact] || new Set();
        if (![...tem].some(s => aceitos.has(s))) {
          // The approved_with_comments limbo, CLOSED by the author (1.19.0,
          // the graduated-gate decision): a standing with-comments verdict
          // SATISFIES a gate that asks for 'approved'. The comments do not
          // vanish — they are DERIVED declared debt, surfaced by status on
          // every run (nobody maintains a list; the standing verdict IS the
          // list). Before this, a one-cell fix on a with-comments design
          // re-triggered the full ceremony and still demanded a waiver,
          // because the gate compared literally — the field's "vai e vem".
          if (aceitos.has("approved") && (verdicts[r.artifact] || new Set()).has("approved_with_comments"))
            continue;
          const falta = `${r.artifact} in [${[...aceitos].sort().map(s => `'${s}'`).join(", ")}]` + (r.waivable ? " (waivable)" : "");
          faltas.push([falta, Boolean(r.waivable)]);
        }
      }
      if (!faltas.length) possiveis.push(`${ag}.${an}`);
      else if (faltas.every(([, w]) => w))
        possiveis.push(`${ag}.${an}  (waivable: missing ${faltas.map(([f]) => f).join("; ")})`);
      else
        travadas.push([`${ag}.${an}`, faltas.filter(([, w]) => !w).map(([f]) => f)]);
    }
  }
  return [possiveis, travadas];
}

// CONFIG GAP — the product language was never chosen. install.sh writes it
// `unset` on purpose (rules.yaml: no invented value; an unanswered field is a
// declared GAP). Any agent about to PRODUCE must resolve it FIRST — ask the
// user, record it in docod.yaml — whatever door they entered. Surfaced from
// status (the state every door derives from) AND from start (the one door a
// brand-new user hits before ever running status): one trigger, door-blind.
export function warnConfigGap(inst) {
  const lang = String(inst?.language ?? "").trim().toLowerCase();
  if (!lang || lang === "unset" || lang === "ask") {
    console.log("\n⚠ CONFIG GAP: docod.yaml `language:` is UNSET — the product language was never chosen.");
    console.log("  Before producing ANY artifact, inquiry or report, ask the user which language");
    console.log("  (the method reasons in English; the product speaks theirs: en, pt-BR, es, de…)");
    console.log("  and record it in docod.yaml. No door skips this; there is no silent default.");
  }
}
