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
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { load as _yload, dump as _ydump, CORE_SCHEMA } from "./vendor/js-yaml.mjs";

// YAML 1.2 core: dates stay STRINGS ("2026-07-17"), as the file says.
// The default schema (1.1) would convert them into Date — and reserialization
// would mutate the user's file. The runtime neither lies nor "improves" what it read.
const yload = (s) => _yload(s, { schema: CORE_SCHEMA });
const ydump = (o, opts = {}) => _ydump(o, { schema: CORE_SCHEMA, ...opts });

const die = (msg) => { console.error(msg); process.exit(1); };

/* ────────────────────────────────────────────────────────────── basic infra */

function fmClose(raw) {
  // Index of the CLOSING frontmatter delimiter: a LINE that is exactly `---`
  // (trailing blanks tolerated) — the search is ANCHORED to line starts.
  // The old unanchored indexOf("---", 3) matched the first "---" SUBSTRING
  // anywhere, so an ASCII comment rule (`# --------`) INSIDE the frontmatter
  // truncated it right there: every key below the rule silently became body
  // prose, verify stayed green (the keys it checks sat above the rule), and
  // a diagnostic's whole `report:` block vanished from the render. Field
  // case, two agents in one run. Returns the index of the `---` itself, so
  // every caller's slice(3, i2) / slice(i2 + 3) shape — and therefore the
  // computed body hash of every healthy file — is unchanged.
  const re = /\r?\n---[ \t]*(?=\r?\n|$)/g;
  re.lastIndex = 3;
  const m = re.exec(raw);
  return m ? m.index + (m[0].charCodeAt(0) === 13 ? 2 : 1) : -1;
}

function isFileSafe(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function isDirSafe(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function atomicWriteFileSync(p, content) {
  // Follow symlinks to their real target so atomic rename never replaces a
  // symlink with a regular file (leaving the real target untouched), and
  // preserve the existing file's permission bits (e.g. 0o600 stays 0o600).
  let target = p;
  let mode = null;
  try {
    target = fs.realpathSync(p);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    try {
      if (fs.lstatSync(p).isSymbolicLink())
        target = path.resolve(path.dirname(p), fs.readlinkSync(p));
    } catch { /* brand-new regular file */ }
  }
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.docod-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, content, mode != null ? { mode } : undefined);
  if (mode != null) { try { fs.chmodSync(tmp, mode); } catch { } }
  try { fs.renameSync(tmp, target); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { } throw e; }
}

function sha256Text(raw) {
  let body = raw;
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) body = raw.slice(i2 + 3);
  }
  return "sha256:" + crypto.createHash("sha256").update(body, "utf-8").digest("hex").slice(0, 16);
}

function sha256Body(p) {
  // Hash of the content EXCLUDING the frontmatter — same rule as staleness:
  // touching status/approval must not invalidate the approval itself.
  return sha256Text(fs.readFileSync(p, "utf-8"));
}

function readFrontmatter(p) {
  const raw = fs.readFileSync(p, "utf-8");
  if (!raw.startsWith("---")) return [{}, raw];
  const i2 = fmClose(raw);
  if (i2 < 0) return [{}, raw];
  try {
    return [yload(raw.slice(3, i2)) || {}, raw.slice(i2 + 3)];
  } catch {
    return [{}, raw];
  }
}

function writeFrontmatter(p, fm) {
  const raw = fs.readFileSync(p, "utf-8");
  let body = raw;
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) body = raw.slice(i2 + 3);
  }
  atomicWriteFileSync(p, "---\n" + ydump(fm, { sortKeys: false }) + "---" + body);
}

/* minimal home-grown glob: `*` within a segment and `**` for depth.
 * fs.globSync only exists from node 22 on — and node>=18 is the honest floor. */
function globq(pattern) {
  const segs = pattern.split(path.sep).filter((s, i) => s !== "" || i === 0);
  const out = [];
  const segRx = (s) => new RegExp("^" + s.split("*").map(x => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
  const walk = (dir, i, depth) => {
    if (depth > 24) return;
    if (i === segs.length) { out.push(dir); return; }
    const seg = segs[i];
    if (seg === "" ) { walk(path.sep, i + 1, depth); return; }        // absolute root
    if (seg === "**") {
      walk(dir, i + 1, depth + 1);
      for (const e of readdirSafe(dir))
        if (e.isDirectory()) walk(path.join(dir, e.name), i, depth + 1);
      return;
    }
    if (seg.includes("*")) {
      const rx = segRx(seg);
      for (const e of readdirSafe(dir))
        if (rx.test(e.name)) walk(path.join(dir, e.name), i + 1, depth + 1);
      return;
    }
    const p = path.join(dir, seg);
    if (fs.existsSync(p)) walk(p, i + 1, depth + 1);
  };
  const readdirSafe = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  if (pattern.startsWith(path.sep)) walk(path.sep, 1, 0);
  else walk(".", 0, 0);
  return out.sort();
}

function loadModel(root) {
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

function docsRoot(inst) {
  // The artifacts root is the INSTANCE's decision (layer 4). Default: docs/.
  let d = inst?.docsRoot ?? "docs/";
  if (d && !d.endsWith("/")) d += "/";
  return d;
}

function resolvePaths(tpl, root, inst, ws = null) {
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

function findInstances(art, root, inst, ws = null) {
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
function recordSeq(key, file) {
  const base = path.basename(file).replace(/\.md$/, "");
  const m = new RegExp("^" + key.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&") + "[-_]?(\\d+)").exec(base);
  return m ? parseInt(m[1], 10) : null;
}
function taskSeq(file) {
  const m = path.basename(file).match(/^(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/* ─────────────────────────────────────────────────────────── derived state */

function effectiveStatusFrom(fm, bodyHash) {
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

function effectiveStatus(p) {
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

function wsRegistry(root, inst) {
  return path.join(root, docsRoot(inst), "workstreams.yaml");
}

function loadWorkstreams(root, inst) {
  const f = wsRegistry(root, inst);
  if (!fs.existsSync(f)) return {};
  return yload(fs.readFileSync(f, "utf-8")) || {};
}

function projectState(root, inst, arts, ws = null) {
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

function possibleActions(estado, agents) {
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

/* ──────────────────────────────────────────────────────────────────  comandos */

// CONFIG GAP — the product language was never chosen. install.sh writes it
// `unset` on purpose (rules.yaml: no invented value; an unanswered field is a
// declared GAP). Any agent about to PRODUCE must resolve it FIRST — ask the
// user, record it in docod.yaml — whatever door they entered. Surfaced from
// status (the state every door derives from) AND from start (the one door a
// brand-new user hits before ever running status): one trigger, door-blind.
function warnConfigGap(inst) {
  const lang = String(inst?.language ?? "").trim().toLowerCase();
  if (!lang || lang === "unset" || lang === "ask") {
    console.log("\n⚠ CONFIG GAP: docod.yaml `language:` is UNSET — the product language was never chosen.");
    console.log("  Before producing ANY artifact, inquiry or report, ask the user which language");
    console.log("  (the method reasons in English; the product speaks theirs: en, pt-BR, es, de…)");
    console.log("  and record it in docod.yaml. No door skips this; there is no silent default.");
  }
}

function cmdStatus(root, ws = null) {
  const { inst, arts, agents } = loadModel(root);
  const wss = loadWorkstreams(root, inst);

  console.log("═".repeat(70));
  console.log(`DOCOD · ${inst?.project?.name ?? "?"} · ${path.basename(root)}`);
  console.log("═".repeat(70));

  warnConfigGap(inst);

  if (Object.keys(wss).length) {
    console.log("\nWORKSTREAMS");
    for (const [k, w] of Object.entries(wss)) {
      const marca = { active: "●", done: "✓", abandoned: "✗" }[w.state] ?? "?";
      const extra = w.state === "abandoned" ? ` — ${w.abandoned_reason}` : "";
      console.log(`  ${marca} ${k.padEnd(20)} ${w.state ?? "?"}${extra}`);
    }
  } else {
    console.log("\nWORKSTREAMS: none registered (the prd creates one when run in ws scope)");
  }

  const alvoWs = ws || Object.keys(wss).find(k => wss[k].state === "active") || null;
  const estado = projectState(root, inst, arts, alvoWs);

  // a front on the filesystem NOT in the registry — a finding, not a front
  const registradas = new Set(Object.keys(wss));
  const noFs = new Set(globq(path.join(root, docsRoot(inst), "workstreams", "*"))
    .filter(d => isDirSafe(d)).map(d => path.basename(d)));
  const orfas = [...noFs].filter(k => !registradas.has(k)).sort();

  console.log(`\nARTIFACTS${alvoWs ? " · ws: " + alvoWs : ""}`);
  if (!Object.keys(estado).length) console.log("  (none yet)");
  const avisos = [];
  for (const key of Object.keys(estado).sort()) {
    for (const [rel, st, aviso] of estado[key]) {
      console.log(`  ${st.padEnd(10)} ${rel}`);
      if (aviso) avisos.push(`  ${rel}: ${aviso}`);
    }
  }
  if (orfas.length)
    avisos.push(`  workstreams/ has an unregistered folder: ${orfas.join(", ")} — a folder does not create a front; register or remove it`);
  if (avisos.length) {
    console.log("\nWARNINGS — the status does not lie:");
    for (const a of avisos) console.log(a);
  }

  // DECLARED DEBT — derived, never maintained (1.19.0): every standing
  // approved_with_comments verdict now SATISFIES downstream gates, and the
  // comments become debt the status surfaces on every run. Hiding one would
  // break "never lie"; asking anyone to keep a list would break "derived".
  {
    const debt = [];
    for (const [k, v] of Object.entries(estado))
      for (const [p, , , verd] of v)
        if (verd === "approved_with_comments") debt.push([k, p]);
    if (debt.length) {
      console.log(`\nDECLARED DEBT — ${debt.length} standing 'approved_with_comments' verdict(s) (they satisfy gates; the comments remain owed):`);
      for (const [k, p] of debt.slice(0, 8)) console.log(`  ◦ ${k}: ${p} — read the comments in the reviewer's record; closing them retires this line`);
      if (debt.length > 8) console.log(`  … and ${debt.length - 8} more`);
    }
  }

  // EXCEPTION STREAM — derived, never maintained (1.21.0), sibling of
  // DECLARED DEBT: every standing exception the method has granted, surfaced
  // in ONE place on every run. The records were always there — waived
  // preconditions, --no-impact reasons, partial rebless sweeps, correction
  // approvals — but SCATTERED across frontmatters, so reviewing "what got
  // excepted lately" meant re-reading documents. Nobody keeps this list; the
  // standing records ARE the list, and this block is the review board's
  // agenda. The machine assembles the evidence; the human makes the call —
  // reversing those roles would be dismantling governance, not automating it.
  {
    const exceptions = [];
    const seen = new Set();
    for (const art of Object.values(arts)) {
      if (String(art.owner ?? "").startsWith("{")) continue;
      for (const f of findInstances(art, root, inst, "*")) {
        if (!f.endsWith(".md") || !isFileSafe(f)) continue;
        const rel = path.relative(root, f);
        if (seen.has(rel)) continue;
        seen.add(rel);
        const [fm] = readFrontmatter(f);
        if (fm.approval?.correction)
          exceptions.push(["correction", `${rel} — approved by CONFIRMATION (${fm.approval.by ?? "?"}, ${fm.approval.at ?? "?"}), inside the envelope, not re-reviewed; the reason is on record`]);
        if (fm.approval?.rebless_scope)
          exceptions.push(["partial rebless", `${rel} — a batch re-approval swept a PARTIAL scope (${[].concat(fm.approval.rebless_scope).join(", ")}); what was scoped out was never looked at by that sweep`]);
        if (fm.approval?.from_status === "draft")
          exceptions.push(["approved from draft", `${rel} — approved by ${fm.approval.by ?? "?"} while its producer had it as INCOMPLETE (a 1.22.0–1.22.2 record; since 1.22.3 the approve door refuses drafts — this one stands as approved, on record here)`]);
        if (fm.impact_waived)
          exceptions.push(["impact waived", `${rel} — approved with --no-impact: ${String(fm.impact_waived).replace(/\s+/g, " ").slice(0, 70)}`]);
        if (Array.isArray(fm.waived_requires))
          for (const w of fm.waived_requires)
            exceptions.push(["waived require", `${rel} — precondition '${w?.artifact ?? "?"}' waived by ${w?.by ?? "?"}: ${String(w?.reason ?? "no reason recorded").replace(/\s+/g, " ").slice(0, 60)}`]);
        for (const k2 of Object.keys(fm))
          if (k2 !== "impact_waived" && k2 !== "waived_requires" && /waiv/i.test(k2))
            exceptions.push(["waived require", `${rel} — the frontmatter records '${k2}': a precondition waived at run time, in a legacy shape (who and why live in the record; the canonical field is waived_requires, agent.yaml § waivable)`]);
      }
    }
    // dev-side: the third-party name grants, visible when the register is the cwd's
    const tprF = path.join(root, "third-party-references.yaml");
    if (fs.existsSync(tprF)) {
      try {
        const g = yload(fs.readFileSync(tprF, "utf-8"));
        const n = Array.isArray(g?.allowed) ? g.allowed.length : 0;
        if (n) exceptions.push(["third-party grants", `${n} standing grant(s) in third-party-references.yaml — names are forbidden by default; each grant is a recorded decision (dev-side, never shipped)`]);
      } catch {
        exceptions.push(["third-party grants", "third-party-references.yaml DOES NOT PARSE — grants cannot be shown; treat as unreviewed, never as none"]);
      }
    }
    if (exceptions.length) {
      console.log(`\nEXCEPTION STREAM — ${exceptions.length} standing exception(s) (derived; the records ARE the list, this block is the review board's agenda):`);
      for (const [cls, line] of exceptions.slice(0, 10)) console.log(`  ◦ [${cls}] ${line}`);
      if (exceptions.length > 10) console.log(`  … and ${exceptions.length - 10} more`);
    }
  }

  // EXTERNAL QUESTIONS — the single queue (artifacts.yaml: external-questions).
  // Nobody inside the project can close these; scattered across per-agent
  // logs they are the easiest thing to lose. The status chases them.
  {
    const eqF = path.join(root, docsRoot(inst), "decisions", "external-questions.yaml");
    if (fs.existsSync(eqF)) {
      let eq = [];
      let eqBroken = null;
      try { eq = yload(fs.readFileSync(eqF, "utf-8")) || []; } catch (e) { eqBroken = String(e.message).split("\n")[0]; }
      if (eqBroken) {
        // A queue that does not parse is a LOSS CONDITION, never an empty
        // list. The old code swallowed this — and in the field a corrupted
        // queue rendered as "zero open questions" while eight entries were
        // gone. The status does not lie, so it says the worst thing it knows.
        console.log(`\n✗ EXTERNAL QUESTIONS — the queue DOES NOT PARSE: ${eqBroken}`);
        console.log(`  ${eqF}`);
        console.log("  Open questions CANNOT be shown — treat this as possible loss, not as an empty queue.");
        console.log("  Restore the file (entries are append-only: git history has every one), then run verify on it.");
      }
      const open = (Array.isArray(eq) ? eq : []).filter(q => (q?.state ?? "open") === "open");
      if (open.length) {
        console.log(`\nEXTERNAL QUESTIONS — ${open.length} open (only an outside owner can close these; chase the owner):`);
        for (const q of open.slice(0, 8))
          console.log(`  ? [${q.id ?? "?"}] → ${q.owner ?? "?"}: ${String(q.question ?? "").split("\n")[0].slice(0, 90)}`);
        if (open.length > 8) console.log(`  … and ${open.length - 8} more`);
      }
    }
  }

  const [possiveis, travadas] = possibleActions(estado, agents);
  console.log("\nPOSSIBLE NOW (requires satisfied):");
  for (const p of possiveis.sort().slice(0, 14)) console.log(`  → ${p}`);
  if (possiveis.length > 14) console.log(`  … and ${possiveis.length - 14} more`);
  if (travadas.length) {
    console.log("\nBLOCKED (and why):");
    const ts = travadas.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    for (const [nome, duras] of ts.slice(0, 10)) console.log(`  ✗ ${nome} — missing ${duras.join("; ")}`);
    if (travadas.length > 10) console.log(`  … and ${travadas.length - 10} more`);
  }
  console.log();
  return 0;
}

function cmdStart(root) {
  const { inst, arts } = loadModel(root);
  const estado = projectState(root, inst, arts);
  const wss = loadWorkstreams(root, inst);
  warnConfigGap(inst);
  console.log("ENTRY DOORS — given what exists here:\n");
  if (Object.keys(estado).length || Object.keys(wss).length) {
    console.log("  Artifacts already exist — this is not start, it is a continuation.");
    console.log("  → run `docod.mjs status` and go from what is possible.\n");
    return 0;
  }
  const temCodigo = ["src", "app", "lib", "services", "contexts"].some(d =>
    fs.existsSync(path.join(root, d)) && globq(path.join(root, d, "**", "*.*")).length > 0);
  console.log("  1. From scratch, with a rationale → business-case.create  (why invest?)");
  console.log("  2. From the idea, straight to product → prd.create_prd    (the what and the why)");
  console.log("  3. I have a ready-made PRD (mine or someone else's)");
  console.log("     → prd.create_prd importing: fits it into the structure and flags gaps");
  console.log("       as questions — easy to enter, hard to advance; the gate comes later");
  if (temCodigo) {
    console.log("  4. Legacy code detected        → reverse_* actions: prd, design, contract,");
    console.log("        model — all with provenance (evidence | inferred | user-supplied)");
  }
  console.log("\n  The human invokes the agent; start only points at the door.\n");
  return 0;
}

/* ─────────────────────────────────── the approval envelope (graduated-gate) */

// The approval never kept the text it blessed — only its hash — so "compare
// against the approved version" was impossible without a VCS the runtime
// refuses to depend on. The ENVELOPE closes that: every approval records a
// structural FINGERPRINT of what it blessed (section count, heading
// structure, the explicit ID inventory, the inputs[] set, and a hash per
// PROTECTED section — the document's spine, declared per artifact in the
// registry by ordinal, language-neutral). `approve --correction` compares
// the CURRENT document against the recorded fingerprint: the machine
// delimits the class, never the author ("just a correction" is the fork
// that burned 1.3.0). Inside the envelope, confirmation stays a HUMAN act
// with a recorded reason; outside it, the refusal NAMES the broken leg and
// the full ceremony applies. Diff size is deliberately not a leg: flipping
// `100ms` to `300ms` is one character and a semantic change — structure
// catches spines, thresholds do not.

function sha16(s) {
  return "sha256:" + crypto.createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 16);
}

function computeEnvelope(caminho, art) {
  const raw = fs.readFileSync(caminho, "utf-8");
  let body = raw, fm = {};
  if (raw.startsWith("---")) {
    const i2 = fmClose(raw);
    if (i2 >= 0) { try { fm = yload(raw.slice(3, i2)) || {}; } catch { /* envelope of an unparseable fm: body only */ } body = raw.slice(i2 + 3); }
  }
  const idRx = /\b([A-Z]{2,6}(?:-[A-Z]{2,6})*-\d{1,4})\b/g;  // the COVERAGE grammar — one ID vocabulary, not two
  const inputsTuples = (Array.isArray(fm.inputs) ? fm.inputs : [])
    .map((e) => [e?.artifact ?? "", e?.key ?? "", e?.external ? "ext" : "", e?.lineage ?? ""].join("|")).sort();
  const env = {
    sections: (body.match(/^## /gm) || []).length,
    headings: sha16((body.match(/^#{2,3} .*$/gm) || []).join("\n")),
    ids: [...new Set([...body.matchAll(idRx)].map((m) => m[1]))].sort(),
    inputs: sha16(inputsTuples.join("\n")),
  };
  const prot = Array.isArray(art?.protected) ? art.protected : [];
  if (prot.length) {
    const parts = body.split(/^## /m).slice(1);
    env.protected = {};
    for (const ord of prot) if (parts[ord - 1] != null) env.protected[String(ord)] = sha16(parts[ord - 1]);
  }
  return env;
}

function envelopeDiff(rec, cur, art) {
  const broken = [];
  if (rec.sections !== cur.sections) broken.push(`section count changed: ${rec.sections} → ${cur.sections}`);
  if (rec.headings !== cur.headings) broken.push("heading structure changed — a section was renamed, reordered, added or removed");
  const recIds = new Set(rec.ids || []), curIds = new Set(cur.ids || []);
  const gone = [...recIds].filter((x) => !curIds.has(x)), born = [...curIds].filter((x) => !recIds.has(x));
  if (gone.length || born.length)
    broken.push(`the ID inventory changed${gone.length ? ` — vanished: ${gone.join(", ")}` : ""}${born.length ? ` — new: ${born.join(", ")}` : ""}`);
  if (rec.inputs !== cur.inputs) broken.push("the declared inputs[] set changed — an edge was added or dropped");
  for (const [ord, h] of Object.entries(rec.protected || {}))
    if ((cur.protected || {})[ord] !== h)
      broken.push(`protected section ${ord} ('${art?.sections?.[ord - 1] ?? "#" + ord}') changed — that is the document's spine, and a spine edit takes the full ceremony`);
  return broken;
}

function previousOf(ap) {
  // ONE GENERATION OF LINEAGE (1.25.0). Every door that writes `approval`
  // overwrote the record it replaced and lost the content_hash the previous
  // approval blessed — the full door kept nothing, --correction kept {by, at}
  // without the hash, rebless kept only its reason. The field filled the hole
  // by hand: a `superseded_approval` key written by whoever re-approved,
  // never by the runtime, never read by it — a maintained mirror of what the
  // runtime discarded. The runtime records what it overwrites, at the moment
  // it overwrites it; the whole chain is git's, derived, never kept here.
  // The value this buys is concrete: a hash quoted downstream that matches
  // nothing today can be NAMED as the superseded approval it was copied
  // from, instead of "matches nothing" (verify's PROSE REFERENCES).
  if (!ap?.content_hash) return {};
  return { previous: { by: ap.by ?? "?", at: ap.at ?? "?", content_hash: ap.content_hash } };
}

function buildApprovalRecord(caminho, selfArt, { by, prevApproval, hash = null, envelope = null, extra = {} }) {
  // SINGLE BUILDER for every approval door (approve, approve --correction,
  // rebless). Born from the 1.25.0 rebless omission: building the approval
  // object in three places let rebless drop `envelope`, breaking subsequent
  // `approve --correction` calls on reblessed documents.
  const h = hash ?? sha256Body(caminho);
  const env = envelope ?? (selfArt ? computeEnvelope(caminho, selfArt) : null);
  return {
    by,
    at: new Date().toISOString().slice(0, 10),
    content_hash: h,
    ...(env ? { envelope: env } : {}),
    ...extra,
    ...previousOf(prevApproval),
  };
}

// The id grammars the frd checks read. RF is the functional requirement; DIV
// carries its reverse FAMILY in the field (DIV-API-08, DIV-SEC-04 — a bare
// `DIV-\d` pattern, 1.26.0's, saw none of them and the ratification edge
// stayed silent on every real citation); RNF/NFR are the non-functional
// requirements two field projects number beside the RFs.
const RF_PAT = String.raw`RF-\d{1,4}`;
const DIV_PAT = String.raw`DIV(?:-[A-Z]{2,6})*-\d{1,4}`;
const NFR_PAT = String.raw`(?:RNF|NFR)-\d{1,4}`;
// The criteria label, canonical and as the field translated it. The canonical
// one is method vocabulary; the translated one is READ so that a floor can say
// "translated" instead of "missing" — 57 requirements with scenarios were
// reported as having none because the label read `Critérios de aceite:`.
const CRIT_CANON = /\*\*Acceptance criteria:\*\*/;
const CRIT_TRANSLATED = /\*\*(Crit[ée]rios? de aceit[\p{L}]*|Criterios de aceptaci[óo]n)[:：]?\*\*/iu;

function defAt(line, idPat, { cell = false } = {}) {
  // POSITIONAL DEFINITION (1.26.0) — where an id DEFINES, by the shape of the
  // line and never by its mere presence on it. Sixth instance of the founding
  // parse class (COMP got its positional grammar in 1.21.0; RF, DIV and the
  // coverage ids were still first-match on any definition-shaped line):
  // planted, `> **Dependencies:** RF-002` before RF-001's criteria made the
  // old runtime name RF-001 as the requirement without a scenario — RF-001
  // had one, RF-002 had none — and `> **Traces:** OBJ-1` DEFINED an id that
  // COVERAGE then demanded of every task. Three shapes define:
  //   heading — the first id in a heading's text (`### RF-001`, `### 4.2
  //             RF-002 — title`, `### Requisito RF-003`): a heading is a
  //             title, not a label, and FRDs outside the template number
  //             and prefix theirs;
  //   bold    — an id INSIDE the line's first bold span, when that span is
  //             not a LABEL (a span ending in `:` — `**Dependencies:**`,
  //             `**Description:**`, `**Talks to:**` — is the method's label
  //             grammar, and what follows a label is a mention);
  //   cell    — the same bold rule in a table's first cell.
  // A PLAIN first cell (`| DIV-01 | … |`) defines only where the caller asks
  // (cell: true) — the DIV tables. The first draft of this function accepted
  // it for every id and was caught by the verifying agent before the commit:
  // a summary table above the definitions (`| RF-001 | A |`) became the
  // definition, RF-001 read as having no origin, RF-002 inherited RF-001's
  // provenance line, and `| SHA-256 | … |` in a system-design became an id
  // every task owed. `lead` says whether the id OPENS the title (nothing
  // before it but numbering and punctuation) — idBlocks ranks on it.
  // Returns { id, kind, level, lead } or null.
  const idRx = new RegExp(String.raw`\b(` + idPat + String.raw`)\b`);
  const leads = (text, h) => /^[\s\d.\-–—)(§#:*_`]*$/.test(text.slice(0, h.index));
  let m = /^\s*(?:>+\s*)?(#{1,6})\s+(.*)$/.exec(line);
  if (m) { const h = idRx.exec(m[2]); return h ? { id: h[1], kind: "heading", level: m[1].length, lead: leads(m[2], h) } : null; }
  m = /^\s*(\|\s*)?(?:>+\s*)?(?:[-*]\s+)?\*\*([^*]*)(?:\*\*|$)/.exec(line);
  if (m) {
    const span = m[2].trim();
    if (!/[:：]$/.test(span)) { const h = idRx.exec(span); if (h) return { id: h[1], kind: m[1] ? "cell" : "bold", level: 6, lead: leads(span, h) }; }
    return null;
  }
  if (cell) { m = new RegExp(String.raw`^\s*\|\s*(` + idPat + String.raw`)\b`).exec(line); if (m) return { id: m[1], kind: "cell", level: 6, lead: true }; }
  return null;
}

function idBlocks(lines, idPat, opts = {}) {
  // The block an id OWNS, for every check that reads "under the definition".
  // ONE definition per id, chosen by STANDING and never by coming first:
  //   3  the id opens a heading or a bold title (`> **RF-001 — title**`,
  //      `### 4.2 RF-002`) — or, where the caller reads tables (DIV), a row;
  //   2  the id sits inside a heading or bold title behind other words
  //      (`### Requisito RF-003`) — a definition only when nothing better
  //      exists, because this is also the shape of a MENTION (`## Summary of
  //      RF-001..RF-040`, `> **Important — RF-002 runs first**`);
  //   1  a table row (a summary table indexes, it does not define).
  // At equal standing the candidate followed by a label body (`**X:**` before
  // the next candidate or heading) wins — a definition owns a body, a mention
  // does not — and only then the first. Two candidates of standing 2 or 3
  // that BOTH own a body are an ambiguity the machine reports and does not
  // resolve: a duplicated or recycled id. First-wins was the last surviving
  // form of the founding parse class: reported from the field review as two
  // cases the 1.26.0 grammar still read wrong.
  // A block ends at the next chosen definition, or at a heading that closes
  // it — any heading for a bold/cell definition, a heading of the same or a
  // higher level for a heading definition. Without that bound the LAST
  // requirement owned the rest of the document.
  const cands = [];
  lines.forEach((line, i) => { const d = defAt(line, idPat, opts); if (d) cands.push({ ...d, start: i }); });
  cands.forEach((c, k) => {
    c.rank = c.kind === "cell" ? (opts.cell ? 3 : 1) : c.lead ? 3 : 2;
    c.body = false;
    const stop = k + 1 < cands.length ? cands[k + 1].start : lines.length;
    for (let i = c.start + 1; i < stop; i++) {
      if (/^\s*(?:>+\s*)?#{1,6}\s+\S/.test(lines[i])) break;
      if (/\*\*[^*\n]{1,60}[:：]\*\*/.test(lines[i])) { c.body = true; break; }
    }
  });
  const chosen = new Map();
  for (const c of cands) {
    const cur = chosen.get(c.id);
    if (!cur || c.rank > cur.rank || (c.rank === cur.rank && c.body && !cur.body)) chosen.set(c.id, c);
  }
  const defs = [...chosen.values()].sort((a, b) => a.start - b.start);
  const blocks = defs.map((d, k) => {
    let end = k + 1 < defs.length ? defs[k + 1].start : lines.length;
    for (let i = d.start + 1; i < end; i++) {
      const h = /^\s*(?:>+\s*)?(#{1,6})\s+\S/.exec(lines[i]);
      if (h && h[1].length <= d.level) { end = i; break; }
    }
    return { id: d.id, start: d.start, end, rank: d.rank };
  });
  blocks.ambiguous = defs
    .map(d => [d.id, cands.filter(c => c.id === d.id && c.rank === d.rank && c.rank >= 2 && c.body && d.body).map(c => c.start + 1)])
    .filter(([, at]) => at.length > 1);
  return blocks;
}

function provenanceCensus(body) {
  // THE PROVENANCE CENSUS (1.26.0) — per RF, the class of its `Provenance:`
  // line: evidence (file:line + fragment), decision (ADR / log), user-supplied,
  // inferred. The frd contract demanded provenance since the reverse was born
  // ("every claim carries provenance: evidence, inferred or user-supplied")
  // and gave it no label and no reader: the field marked inferences in two
  // homemade spellings (`[inferred]` in the title, "premissa inferida" in the
  // criterion) and NOTHING counted them — 287 criticalities inferred, 92
  // numbers invented, 29 requirements with no origin, all approved in one
  // gate, because the one who approved was never told the number. Homemade
  // marks are READ (an inference marked any way is an inference), never
  // rewritten, and named as homemade so the next FRD uses the label.
  //
  // READ FROM THE FIELD (1.27.0). 1.26.0 was written from the author's
  // description of one FRD and run for the first time against two real ones
  // a release later: 28 of 30 requirements reported "without origin" while
  // every one carried `**Origem:**` — the label had no name in the method, so
  // the agent named it, in its language. The homemade LABEL is now read and
  // its value classed like the canonical one's. And two requirements read as
  // "inferred" because their prose said "deixou de ser Assumption" and "não
  // inferida de log": the inference marks are now the bracket and the phrase
  // the field actually used as marks, never a word in a sentence.
  const lines = body.split("\n");
  const defs = idBlocks(lines, RF_PAT);
  const c = { defs: defs.length, evidence: 0, decision: 0, user: 0, inferred: 0, none: [], homemade: [], homemadeLabel: [], labels: new Set(), unparsed: [], divCites: [],
    ambiguous: defs.ambiguous, nfr: idBlocks(lines, NFR_PAT).length };
  const MARK = /\[inferr?ed\]|\[inferid[ao]\]|premissa inferida|^\s*(?:>+\s*)?(?:[-*]\s+)?\*\*Assumption[:：]?\*\*/i;
  const HOME = /\*\*((?:Origem|Origin|Source|Fonte|Proveni[êe]ncia|Proced[êe]ncia|Evid[êe]ncia|Evidence)\b[^*]{0,40}?)[:：]\*\*/i;
  const divRx = new RegExp(String.raw`\b` + DIV_PAT + String.raw`\b`, "g");
  const classOf = (v) => {
    // The class is the value's LEADING word — the template's grammar
    // (`evidence …`, `decision …`, `user-supplied …`, `inferred`). Content
    // heuristics only when no keyword leads, and decision before evidence:
    // `decision … docs/decisions/adr/0003.md:12` cites a file:line and is
    // still a decision. A finding id (DIV-…, RISK-…) is evidence BY
    // REFERENCE — the reverse recorded it with file:line on both sides;
    // whether a human ratified it is the other axis, the ratification edge's.
    const lead = (/^[`*_\s]*(inferr?ed|inferid[ao]|evidence|evid[êe]ncia|decision|decis[ãa]o|user[- ]supplied)\b/i.exec(v) || [])[1]?.toLowerCase();
    return lead ? (lead.startsWith("infer") ? "inferred" : lead.startsWith("user") ? "user" : lead.startsWith("evid") ? "evidence" : "decision")
      : /\bADR-\d|decisions?\//i.test(v) ? "decision"
      : /[\w./-]+\.[a-z]{1,4}:\d{1,5}\b/i.test(v) ? "evidence"
      : /\b(?:DIV|RISK)(?:-[A-Z]{2,6})*-\d{1,4}\b/.test(v) ? "evidence"
      : /\binferr?ed\b|\binferid[ao]\b/i.test(v) ? "inferred" : null;
  };
  defs.forEach(({ id, start, end }) => {
    const block = lines.slice(start, end);
    for (const l of block) for (const m of l.matchAll(divRx)) c.divCites.push([id, m[0]]);
    const pl = block.find(l => /\*\*Provenance:\*\*/.test(l));
    const hl = pl ? null : block.find(l => HOME.test(l));
    if (pl || hl) {
      const v = (pl ?? hl).replace(/^.*?\*\*[^*]+[:：]\*\*/, "").trim();
      if (hl) { c.homemadeLabel.push(id); c.labels.add(HOME.exec(hl)[1].trim()); }
      const cls = classOf(v);
      if (cls) c[cls]++; else c.unparsed.push(id);
    } else if (block.some(l => MARK.test(l))) { c.inferred++; c.homemade.push(id); }
    else c.none.push(id);
  });
  return c;
}

function dimensionCensus(body) {
  // THE DIMENSION CENSUS (1.27.0). create_frd demands, as JUDGMENT, that every
  // criterion "covers normal, boundary, error and state" — and the template
  // gave the four dimensions no label. Field case: a gap in an FRD said from
  // the first round that "only the pending criteria" were incomplete; the
  // real count appeared in the SEVENTH, when the coordinator counted labels
  // by hand. The agents had been labelling all along — `**Borda:**`,
  // `**Erro:**`, `**Estado:**` in one project, `*Normal:*` … `*Estado:*` in
  // another — in spellings they chose, because the method never gave them
  // one, and nothing counted. Vocabulary first (`normal · boundary · error ·
  // state`, never translated), then this count, from the first delivery.
  // Whether a criterion truly COVERS its dimension stays judgment; that each
  // requirement DECLARES the four — or says `n/a` with the reason — is a
  // count. Homemade and translated labels are read and named; an unlabeled
  // first criterion is read as `normal`, the field's own shape.
  const lines = body.split("\n");
  const DIMS = [["normal", /^(normal|happy(?: path)?|caminho feliz|nominal)$/i], ["boundary", /^(boundary|edge|borda|limite|fronteira)$/i],
    ["error", /^(error|erro|failure|falha)$/i], ["state", /^(state|estado)$/i]];
  const c = { rfs: 0, labeled: 0, totals: { normal: 0, boundary: 0, error: 0, state: 0 }, na: 0, missing: [], homemade: new Set(), positional: 0, bareNa: [], prose: [] };
  for (const { id, start, end } of idBlocks(lines, RF_PAT)) {
    const block = lines.slice(start, end);
    const li = block.findIndex(l => CRIT_CANON.test(l) || CRIT_TRANSLATED.test(l));
    if (li < 0) continue;
    const items = [];
    // criteria written as PROSE — on the label's own line or in the lines
    // under it — instead of a list
    const prose = [block[li].replace(/^.*?\*\*[^*]+[:：]?\*\*/, "").trim()];
    for (let i = li + 1; i < block.length; i++) {
      if (/^\s*(?:>+\s*)?\*\*[^*]+[:：]\*\*/.test(block[i])) break;      // the next label of the requirement
      const m = /^\s*(?:>+\s*)?[-*]\s+(.*)$/.exec(block[i]);
      if (m) items.push(m[1]);
      else prose.push(block[i].replace(/^\s*(?:>+\s*)?/, "").trim());
    }
    // NEVER A SILENT PARTIAL COUNT (1.28.0, the verifying agent's catch on
    // 1.27.0): a requirement whose criteria are prose had no list item, was
    // skipped here, and vanished from the census — "30 requirements, every
    // one declares the four" over a document with 31. The scenario floor
    // accepts prose criteria, so this count must see the same requirements:
    // prose is ONE criterion that declares no dimension, read as `normal`
    // like any unlabeled first criterion, and the other three are missing.
    if (!items.length && prose.some(Boolean)) { items.push(prose.filter(Boolean).join(" ")); c.prose.push(id); }
    if (!items.length) continue;
    c.rfs++;
    const have = new Set(), na = new Set();
    items.forEach((it, k) => {
      // `**Estado:** …`, `*Borda:* …`, `[error] …`, and the label with a gloss the
      // field wrote (`**Estado (é o critério que impõe a ordem):** …`) — the
      // first reading of a real frd counted that requirement as missing `state`.
      const m = /^(\*\*|\*|_|\[|`)?\s*([\p{L}][\p{L} ]{2,19}?)\s*(?:\([^)]{0,120}\)\s*)?(?:[:：]\s*(?:\*\*|\*|_|`)?|(?:\*\*|\*|_|`)\s*[:：]|\]\s*[:：]?)\s*(.*)$/u.exec(it);
      const dim = m ? (DIMS.find(([, rx]) => rx.test(m[2].trim())) || [])[0] : null;
      if (!dim) { if (k === 0) { have.add("normal"); c.positional++; } return; }
      c.labeled++;
      if (!(m[1] === "**" && m[2] === dim && /^\*\*[a-z]+:\*\*/.test(it))) c.homemade.add(m[2].trim());
      const n = /^(?:n\/a|n\.a\.|n[ãa]o se aplica|not applicable)\b[\s—–:,.;-]*(.*)$/i.exec(m[3]);
      if (!n) have.add(dim);
      else if (n[1].trim().length >= 3) { na.add(dim); c.na++; }
      else c.bareNa.push(`${id} (${dim})`);
    });
    for (const [d] of DIMS) if (have.has(d)) c.totals[d]++;
    const miss = DIMS.map(([d]) => d).filter(d => !have.has(d) && !na.has(d));
    if (miss.length) c.missing.push(`${id} (${miss.join(", ")})`);
  }
  return c;
}

function cmdWhere(root, id) {
  // WHERE AN ID LIVES, NOW (1.28.0) — derived at the moment of asking, never
  // kept. The method always said "reference by CONTENT, not by position"
  // (agent.yaml § reference_discipline) and gave the citer no way to turn an
  // id into a place, so documents cited each other by line number anyway —
  // and the runtime itself moved those lines: every approve grows the
  // frontmatter (the record, the envelope, the previous generation), which
  // shifts every line of the body below it. Field week: 40 citations
  // displaced in one contract, a review's line column wrong the moment the
  // reviewed document was approved. An id does not move; this prints where it
  // is today, for whoever needs to open the file.
  const { inst, arts } = loadModel(root);
  const files = [], seen = new Set();
  for (const [k, a] of Object.entries(arts))
    for (const f of findInstances(a, root, inst, "*")) {
      if (seen.has(f) || !f.endsWith(".md") || !isFileSafe(f)) continue;
      seen.add(f);
      const raw = fs.readFileSync(f, "utf-8");
      // where the BODY starts: the frontmatter repeats ids as bookkeeping (the
      // approval envelope inventories them) and that is not a citation
      const fmEnd = raw.startsWith("---") ? fmClose(raw) : -1;
      files.push([k, f, raw.split("\n"), fmEnd >= 0 ? raw.slice(0, fmEnd).split("\n").length : 0]);
    }
  const rxOf = (x) => new RegExp(String.raw`(?<![\w-])` + x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + String.raw`(?![\w-])`);
  const appears = (x) => { const rx = rxOf(x); return files.some(([, , lines, bodyAt]) => lines.some((l, i) => i >= bodyAt && rx.test(l))); };
  // Ids are upper-case by the method's grammar; a lower-case one typed at a
  // prompt is the same id. The literal is tried first — nothing is assumed
  // about a project's own spelling — and the upper-case form only when the
  // literal appears nowhere.
  if (!appears(id) && id.toUpperCase() !== id && appears(id.toUpperCase())) id = id.toUpperCase();
  const pat = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionRx = rxOf(id);
  const find = (opts) => {
    const out = [];
    for (const [k, f, lines, bodyAt] of files)
      for (const d of idBlocks(lines, pat, opts)) if (d.start >= bodyAt) out.push({ k, f, lines, line: d.start, rank: d.rank });
    return out.sort((a, b) => b.rank - a.rank);
  };
  // A heading or bold title first; a table row only when nothing better
  // defines it anywhere (DIV rows, assertion tables).
  let defs = find({});
  if (!defs.some(d => d.rank >= 2)) defs = find({ cell: true });
  // An ADR is defined by its file: the number in the name is the id.
  const adr = /^ADR-(\d{3,4})$/.exec(id);
  if (!defs.length && adr)
    for (const [k, f, lines] of files)
      if (k === "adr" && path.basename(f).startsWith(adr[1].padStart(4, "0") + "-"))
        defs.push({ k, f, lines, line: Math.max(0, lines.findIndex(l => /^#\s+\S/.test(l))), rank: 3 });
  const top = defs.length ? defs.filter(d => d.rank === defs[0].rank) : [];
  if (top.length) {
    console.log(`${id} is defined in:`);
    for (const d of top) {
      let sec = "";
      for (let i = d.line - 1; i >= 0; i--) { const h = /^#{1,6}\s+(.*\S)\s*$/.exec(d.lines[i]); if (h) { sec = h[1]; break; } }
      const [fm] = readFrontmatter(d.f);
      console.log(`  ${path.relative(root, d.f)}:${d.line + 1}` + (sec ? `  § ${sec}` : "") + `  [${d.k} · ${fm.status ?? "no status"}]`);
      console.log(`    ${d.lines[d.line].replace(/^\s*(?:>+\s*)?/, "").trim().slice(0, 110)}`);
    }
    // An id is scoped to its DOCUMENT: every workstream's frd has its own
    // RF-001 (first read of a real project printed a false alarm here). Two
    // definitions in different documents are a scope to name; two in the SAME
    // document are a duplicated id.
    const nFiles = new Set(top.map(d => d.f)).size;
    if (nFiles < top.length) console.log(`  ⚠ defined more than once in the same document — a duplicated or recycled id; verify that document`);
    else if (nFiles > 1) console.log(`  (defined in ${nFiles} documents — an id is scoped to its document; cite it with the document it belongs to)`);
  }
  // A reading's mark is not defined in a heading: it lives where the sentence
  // it closes lives. Print that, with its state.
  if (!top.length && /^[A-Z]{2,6}-A?\d{1,4}$/.test(id)) {
    let found = 0;
    for (const [k, f] of files) {
      const body = readFrontmatter(f)[1];
      const rs = readingsState(root, inst, f, body, k, arts);
      const mk = rs.marks.get(id);
      if (!mk) continue;
      const off = fs.readFileSync(f, "utf-8").split("\n").length - body.split("\n").length;
      const state = rs.confirmed.includes(id) ? "confirmed" : rs.rewritten.includes(id) ? "REWRITTEN since its confirmation" : "never confirmed";
      console.log(`${id} is an agent's reading${mk.kind ? ` [${mk.kind}]` : ""}, ${state}, in ${path.relative(root, f)}:`);
      mk.texts.forEach((t, n) => console.log(`  :${mk.lines[n] + off + 1}  “${t.slice(0, 200)}${t.length > 200 ? "…" : ""}”`));
      found++;
    }
    if (found) { console.log("  (derived now — the line moves; the mark does not)"); return 0; }
  }
  const cites = [];
  for (const [, f, lines, bodyAt] of files) {
    const own = new Set(top.filter(d => d.f === f).map(d => d.line));
    const n = lines.filter((l, i) => i >= bodyAt && !own.has(i) && mentionRx.test(l)).length;
    if (n) cites.push([path.relative(root, f), n]);
  }
  if (cites.length) {
    console.log(`cited in ${cites.length} document(s):`);
    for (const [f, n] of cites.sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${f}  (${n} line${n === 1 ? "" : "s"})`);
    if (cites.length > 12) console.log(`  … and ${cites.length - 12} more`);
  }
  if (!top.length) {
    console.log(`✗ ${id} is DEFINED in no registered artifact, in a shape the runtime reads (a heading, a bold title, or a table row carrying the id)` +
      (cites.length ? " — it is only cited. A citation of an id nobody defines points at nothing" : " — and nothing cites it"));
    return 1;
  }
  console.log("  (derived now from the files — cite the id, not this line number: the line moves on every edit and every approval)");
  return 0;
}

function repinDownstream(root, inst, arts, srcKey, oldHash, newHash) {
  // The correction's radius, executed instead of waived: every LIVE edge
  // that pinned the corrected artifact's previous hash moves to the new one.
  // Snapshot artifacts and snapshot/external edges are never touched (a
  // record stays a record — the rebless rule). Frontmatter only: downstream
  // approvals hash the body and stay valid by construction.
  let n = 0;
  for (const [, a] of Object.entries(arts)) {
    if (a.lineage === "snapshot" || a.format === "yaml") continue;
    for (const p of findInstances(a, root, inst, "*")) {
      if (!p.endsWith(".md") || !isFileSafe(p)) continue; // the glob can match directories — projectState's guard, here too
      const [fm] = readFrontmatter(p);
      if (!Array.isArray(fm.inputs)) continue;
      let touched = false;
      for (const e of fm.inputs) {
        if (e?.artifact !== srcKey || e.lineage === "snapshot" || e.external) continue;
        if (e.hash !== oldHash) continue;
        e.hash = newHash;
        e.repinned_by = `correction:${srcKey}:${new Date().toISOString().slice(0, 10)}`;
        touched = true;
      }
      if (touched) { writeFrontmatter(p, fm); n++; console.log(`  ↻ re-pinned ${path.relative(root, p)} (live edge on ${srcKey})`); }
    }
  }
  console.log(n
    ? `  ${n} downstream file(s) re-pinned — frontmatter only; their approvals hash the body and stay valid.`
    : "  no downstream live pin held the previous hash — nothing to re-pin.");
}

function cmdApprove(root, arquivo, by, opt, correction = false) {
  const caminho = path.isAbsolute(arquivo) ? arquivo : path.join(root, arquivo);
  if (!fs.existsSync(caminho)) die(`✗ does not exist: ${arquivo}`);
  const [fm] = readFrontmatter(caminho);
  // DRAFT IS NOT APPROVED (1.22.3, the author's rule: "o que é draft agora
  // não se aprova, não executa"). method.yaml: draft = "incomplete, nobody
  // should depend on it" — the producer's own declaration. There is nothing
  // to approve: a complete document is delivered in `review` by its
  // producer (agent.yaml § write_order). 1.22.0–1.22.2 recorded such
  // approvals with from_status: draft; from here the door refuses, and the
  // human is pointed at the producer, never at the frontmatter.
  if ((fm.status || "draft") === "draft") {
    console.log("✗ this document is in `draft` — by the method's definition its producer left it INCOMPLETE" +
      (fm.draft_reason ? ` (draft_reason: ${String(fm.draft_reason).replace(/\s+/g, " ").slice(0, 80)})` : " (no draft_reason recorded)") + ".");
    console.log("  Draft is not approved and nothing downstream may depend on it. If the document IS complete, its");
    console.log("  producer delivers it in `review` (the producer's stamp, agent.yaml § write_order) — re-run the owner");
    console.log("  agent, or ask it to close the run. Do not hand-edit `status`: the stamp is the producer's record.");
    return 1;
  }
  // APPROVE WHAT WAS READ (1.28.0). The stamp hashes the file as it is at
  // the instant of the command — which is not necessarily the file the
  // approver read. Field case: an approve ran while an agent was still
  // writing the document; the record blessed text nobody had seen. With
  // --expect the approver names the content they read (`verify` prints the
  // hash; so does the previous approval) and the door refuses anything else.
  // Compare-and-set, the same reason the approval is a hash and not a click.
  const expect = opt("--expect");
  const want = expect == null ? null : String(expect).replace(/^sha256:/i, "").toLowerCase();
  if (want != null && !/^[0-9a-f]{8,64}$/.test(want))
    die("✗ --expect takes the content hash that was read (sha256:… — `docod.mjs verify <file>` prints it), at least 8 hex characters");
  // Checked HERE, before any work, and AGAIN on the very hash each door
  // writes into the record (the verifying agent's catch: the agent gate and
  // the census run between this check and the stamp, and the reason this flag
  // exists is an agent writing at the same time — a re-read hash that was
  // never compared would bless exactly the text the flag was passed to stop).
  const notExpected = (full) => {
    if (want == null) return false;
    const cur = full.slice("sha256:".length);
    if (cur.startsWith(want) || want.startsWith(cur)) return false;
    const prev = String(fm.approval?.content_hash ?? "").replace(/^sha256:/, "");
    console.log(`✗ NOT the content that was read: --expect sha256:${want.slice(0, 16)} and the file is now sha256:${cur}.`);
    if (prev && (prev.startsWith(want) || want.startsWith(prev)))
      console.log("  That is the hash of the approval being REPLACED — the version approved before the edit, not the one on disk. Nothing was stamped.");
    else
      console.log("  The document changed after it was read (an agent still writing, a late edit). Nothing was stamped.");
    console.log(`  Read it again — docod.mjs verify ${path.relative(root, caminho)} prints the current hash — and approve what you read.`);
    return true;
  };
  if (notExpected(sha256Body(caminho))) return 1;
  // agent gate before the human one, when it exists
  const { inst, arts } = loadModel(root);
  let selfKey = null, selfArt = null;
  for (const [k, a] of Object.entries(arts))
    if (findInstances(a, root, inst, "*").includes(caminho)) { selfKey = k; selfArt = a; break; }
  if (correction) {
    const rel = path.relative(root, caminho);
    const reason = opt("--reason");
    if (!reason || !reason.trim())
      die('✗ --correction requires --reason "<the factual fix and its evidence>" — a correction is RECORDED, never waved through');
    const ap = fm.approval;
    if (!ap?.content_hash) die("✗ --correction needs a prior approval — there is nothing to correct against");
    const h0 = sha256Body(caminho);
    if (notExpected(h0)) return 1;
    if (ap.content_hash === h0) die("✗ content is unchanged since the approval — nothing to correct");
    if (!ap.envelope)
      die("✗ this approval predates the envelope (1.19.0): the machine has no fingerprint to delimit the class.\n  Re-approve once through the full door; corrections become available from then on.");
    if (!selfArt) die("✗ unregistered artifact — the envelope contract belongs to registered artifacts; full ceremony applies");
    const cur = computeEnvelope(caminho, selfArt);
    const broken = envelopeDiff(ap.envelope, cur, selfArt);
    if (broken.length) {
      console.log("✗ NOT a correction — the machine delimits the class, never the author. Broken leg(s):");
      for (const b of broken) console.log(`  ✗ ${b}`);
      console.log("  The full ceremony applies:");
      console.log(`    docod.mjs approve ${rel} --by ${by} --impact <impact-file> | --no-impact "<why no radius>"`);
      return 1;
    }
    console.log(`ℹ correction confirmed INSIDE the envelope — structure, IDs, inputs and protected spine unchanged.`);
    console.log(`  Read the prose diff anyway (confirmation is yours, not the machine's): git log -p --since="${ap.at ?? ""}" -- ${rel}`);
    fm.status = "approved";
    delete fm.draft_reason;
    fm.approval = buildApprovalRecord(caminho, selfArt, {
      by, prevApproval: ap, hash: h0, envelope: cur,
      extra: { correction: true, correction_reason: reason.trim() },
    });
    writeFrontmatter(caminho, fm);
    console.log(`✓ corrected & re-approved by ${by} · ${h0} — recorded as CORRECTION (confirmed, not re-reviewed)`);
    repinDownstream(root, inst, arts, selfKey, ap.content_hash, h0);
    return 0;
  }
  const gates = ["system-design", "data-design", "api-contract", "infrastructure-design", "security-design", "slos"];
  const nomeBase = path.basename(caminho);
  for (const gk of gates)
    if (arts[gk] && nomeBase.startsWith(gk))
      console.log(`ℹ '${gk}' has an agent gate (design-review). The human approve confirms ON TOP of the verdict — confirm it exists and is newer than the last edit.`);
  // Re-approval of CHANGED content is the "touched a doc" moment — the ad-hoc
  // impact sweep happens exactly here when nothing demands the real one.
  // Mechanics, not posture: re-approving an amended artifact requires either
  // --impact <file> (the impact-analysis that mapped the radius) or
  // --no-impact "<reason>" (a recorded waiver). First approvals are untouched.
  const changed = fm.approval?.content_hash && fm.approval.content_hash !== sha256Body(caminho);
  if (changed) {
    const imp = opt("--impact"), noimp = opt("--no-impact");
    if (imp) {
      const ip = path.isAbsolute(imp) ? imp : path.join(root, imp);
      if (!fs.existsSync(ip)) die(`✗ --impact points at nothing: ${imp}`);
      fm.impact = path.relative(root, ip);
      delete fm.impact_waived;
    } else if (noimp && noimp.trim()) {
      fm.impact_waived = noimp.trim();
      delete fm.impact;
    } else {
      console.log("✗ this artifact was AMENDED after approval. Re-approving without mapping the radius");
      console.log("  is the ad-hoc sweep that misses stale downstream (it did, on record). Either:");
      console.log(`    docod.mjs approve ${path.relative(root, caminho)} --by ${by} --impact <impact-file>`);
      console.log(`    docod.mjs approve ${path.relative(root, caminho)} --by ${by} --no-impact "<why no radius>"`);
      console.log("  (cosmetic bulk changes have their own door: rebless)");
      return 1;
    }
  }
  // Re-approval visibility: approving content that CHANGED since the last
  // approval deserves eyes on the diff, not a rubber stamp. No forced reading
  // (a checkbox is theater); just make the unread visible and cheap to read.
  if (changed) {
    console.log(`ℹ content changed since the approval by ${fm.approval.by ?? "?"} on ${fm.approval.at ?? "?"}.`);
    console.log(`  See what changed before approving, e.g.: git log -p --since="${fm.approval.at ?? ""}" -- ${path.relative(root, caminho)}`);
  }
  // THE RATIFICATION MOMENT (1.26.0) — approving an FRD ratifies every
  // inference in it. The census verify prints is printed HERE too, because
  // this is where the human is being asked and the field showed the asking
  // never happened: 287 inferred criticalities, 92 invented numbers, 29
  // requirements with no origin, approved in one gate with nobody told.
  // Printed, never blocking: the machine counts, the human judges.
  if (selfKey === "frd") {
    const pc = provenanceCensus(readFrontmatter(caminho)[1]);
    if (pc.defs) {
      console.log(`ℹ you are ratifying ${pc.defs} requirement(s): ${pc.evidence} evidence · ${pc.decision} decision · ${pc.user} user-supplied · ${pc.inferred} INFERRED · ${pc.none.length} with NO origin` +
        (pc.none.length ? ` (${pc.none.slice(0, 6).join(", ")}${pc.none.length > 6 ? ", …" : ""})` : "") + ".");
      if (pc.inferred || pc.none.length)
        console.log("  An inferred requirement becomes YOUR decision at this stamp. Read those first; a number an agent chose is a target after you approve it.");
    }
  }
  // THE ATTENTION LIST (1.29.0). What this stamp is being asked to cover that
  // only a human can vouch for: the agent's readings nobody confirmed, and the
  // ones rewritten after their confirmation. Named by id, the risky kinds
  // first. Printed, never blocking — the same rule as the provenance census.
  if (selfKey) {
    const rs = readingsState(root, inst, caminho, readFrontmatter(caminho)[1], selfKey, arts);
    if (!rs.broken && rs.attention.length && selfArt?.lineage !== "snapshot") {
      console.log(`ℹ this document carries ${rs.attention.length} agent reading(s) you have not confirmed as written (${rs.rewritten.length} rewritten since you did, ${rs.pending.length} never): ${rs.attention.slice(0, 12).map(rs.tag).join(", ")}${rs.attention.length > 12 ? ", …" : ""}.`);
      console.log(`  The stamp makes them yours. To confirm them one by one first: docod.mjs confirm ${path.relative(root, caminho)} --marks <ids> --by ${by}`);
    }
  }
  const h = sha256Body(caminho);
  if (notExpected(h)) return 1;
  fm.status = "approved";
  delete fm.draft_reason;
  fm.approval = buildApprovalRecord(caminho, selfArt, { by, prevApproval: fm.approval, hash: h });
  writeFrontmatter(caminho, fm);
  console.log(`✓ approved by ${by} · ${h}`);
  console.log("  Validity is mechanical: edit the content and the approval invalidates itself.");
  return 0;
}

function cmdWs(root, sub, key = null, reason = null, name = null) {
  const { inst } = loadModel(root);
  const f = wsRegistry(root, inst);
  const wss = loadWorkstreams(root, inst);
  if (sub === "list") {
    if (!Object.keys(wss).length)
      console.log("no workstream registered (the prd creates one when run in ws scope)");
    for (const [k, w] of Object.entries(wss))
      console.log(`  ${k.padEnd(20)} ${String(w.state ?? "?").padEnd(10)} created ${w.created ?? "?"}`);
    return 0;
  }
  if (sub === "add") {
    // The LIGHT door — the recorded exception, not a second default. The prd
    // remains the entry of a front (the what and the why); this exists for the
    // front whose work ALREADY EXISTS with file, approach and criteria (field
    // case: seven fix tasks that would have cost two artifacts to restate what
    // a report had already stated). A method better served by being bypassed
    // in a legitimate case is information about the method — this is the
    // method absorbing it. --reason is MANDATORY and travels in the registry:
    // a front born outside the prd without a recorded why is a front nobody
    // can audit.
    if (!key) die('usage: docod.mjs ws add <key> --reason "..." [--name "..."]');
    if (key in wss) die(`✗ workstream '${key}' is already registered`);
    if (!reason || !reason.trim())
      die('✗ ws add requires --reason: the prd is the default door; entering without it needs a recorded why (e.g. "tasks pre-exist from the field report of <date>")');
    wss[key] = {
      name: name || key, state: "active",
      created: new Date().toISOString().slice(0, 10),
      registered_by: "ws add", registered_reason: reason.trim(),
    };
    fs.mkdirSync(path.dirname(f), { recursive: true });
    atomicWriteFileSync(f, ydump(wss, { sortKeys: false }));
    console.log(`✓ ${key} → active (light registration, reason recorded)`);
    console.log("  The prd remains the default door — a front with a what-and-why still deserves one.");
    return 0;
  }
  if (!(key in wss)) die(`✗ workstream '${key}' not registered in workstreams.yaml`);
  if (sub === "done") wss[key].state = "done";
  else if (sub === "abandon") {
    if (!reason) die("✗ abandoning requires --reason: a ws that vanishes in silence is lost work with no record");
    wss[key].state = "abandoned";
    wss[key].abandoned_reason = reason;
  }
  atomicWriteFileSync(f, ydump(wss, { sortKeys: false }));
  console.log(`✓ ${key} → ${wss[key].state}`);
  return 0;
}

/* ────────────────────────────────────────── external-questions: the writer */

// The queue's write door. Born from a field incident (2026-08-14): three
// reverses of one diagnostic run appended in parallel by rewriting the whole
// file — the YAML stopped parsing and EIGHT prior entries vanished
// (EXT-001..006 and EXT-007..008, per the loss report the agents left as
// comments in the restored file); with the queue corrupted, `status` showed
// zero open questions. Two legs fix it: this command is the SINGLE WRITER
// (O_EXCL lock + candidate→parse→assert→write), and `verify` gained the
// per-family sequence check that makes any loss computable. Prevention is
// best-effort — an agent can still hand-edit — detection is mechanical.

/* ── THE AGENT'S READINGS (1.29.0) ─────────────────────────────────────────
 * agent.yaml § inquiry had one line for this since v1 — "High confidence
 * becomes a reviewable assertion, not a question" — and no vocabulary for the
 * assertion, no place for its confirmation, no reader. A field project built
 * all three by hand over two weeks: every sentence closed with its source in
 * parentheses (a decisions-log key, an ADR section, an RF), the sentences that
 * were the AGENT'S OWN READING closed with a numbered mark instead — `(SD-A117)`
 * in the system design, `(AC-34)` in the contract — and the confirmations kept
 * in a prose paragraph at the top of each document, rewritten on every one of
 * twenty-two rounds ("SD-A01 to SD-A124 are confirmed… the rewritten sentence
 * of SD-A106 goes back to the user…"). 211 marks in two documents; a
 * hand-maintained index of what a decisions log already knew.
 * The vocabulary is the field's, adopted. What changes is who keeps count:
 * the human CONFIRMS with a command that records the hash of each sentence,
 * and the state — confirmed, rewritten since, never confirmed — is derived on
 * every run. A sentence that changes after its confirmation goes back to
 * pending by itself; nobody writes that down.
 * ------------------------------------------------------------------------ */
const MARK_KINDS = ["rule", "restricts", "interprets", "reading"];
const RISKY_KINDS = new Set(["rule", "restricts", "interprets"]);

function markPrefixes(selfKey, arts) {
  // WHOSE MARK IS IT — declared, never guessed. The registry names the mark
  // prefix of each artifact (`reading_marks`); a project adds its own in
  // docod.yaml (merged by loadModel). The first draft
  // decided ownership by MAJORITY — the prefix seen most often in the body —
  // and the verifying agent broke it with five lines: a contract with one
  // reading of its own that cites four of the system design's lost its own
  // mark, listed the four citations as the contract's pending readings, and
  // `confirm` would have recorded them as confirmed there. Wrong, and shaped
  // exactly like a right answer.
  const own = [].concat(arts?.[selfKey]?.reading_marks ?? []).map(String);
  const foreign = new Set();
  for (const [k, a] of Object.entries(arts ?? {})) if (k !== selfKey) for (const x of [].concat(a?.reading_marks ?? [])) foreign.add(String(x));
  return { own, foreign };
}

function markRx(selfKey, arts) {
  // `<PREFIX>-A<n>` is the grammar: the A is what tells a reading's mark from
  // every other id in a parenthesis (RF-006, COMP-03, DR-001 are SOURCES).
  // Plus the prefixes this artifact declares — in the registry, or in the
  // project's own docod.yaml for a prefix that is that project's alone (a
  // bare `AC-nn` in one field contract; anywhere else `AC-01` is anybody's
  // acceptance criterion, and the runtime does not assume otherwise).
  const esc = (x) => x.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  const alts = [String.raw`[A-Z]{2,6}-A\d{1,4}`, ...markPrefixes(selfKey, arts).own.map(x => esc(x) + String.raw`\d{1,4}`)];
  return new RegExp(String.raw`\(((?:` + alts.join("|") + String.raw`))\b([^()]*)\)`, "g");
}

function readingMarks(body, selfKey, arts) {
  // Every mark in the body, with the text it CLOSES — "the mark stands for
  // the sentence, the paragraph or the block it closes" (the field's own
  // words). In a line, that is the sentence before it, back to the previous
  // mark or the previous sentence boundary; alone on a line, it is the block
  // above (a table, a paragraph, a fenced example).
  const lines = body.split("\n");
  const rx = markRx(selfKey, arts);
  const marks = new Map(); // id -> { kind, texts: [], lines: [] }
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(?:>+\s*)?```/.test(line)) { fence = !fence; return; }
    if (fence) return;
    for (const m of line.matchAll(rx)) {
      const id = m[1];
      // the kind is what follows the `·`, and only that: `(SD-A10, the reading
      // of ADR-3)` declares no kind — a word in a remark is not a declaration
      const kind = (new RegExp(String.raw`^\s*·\s*(` + MARK_KINDS.join("|") + String.raw`)\b`).exec(m[2]) || [])[1] ?? null;
      const before = line.slice(0, m.index);
      let text;
      if (!before.replace(/^\s*(?:>+\s*)?/, "").trim()) {
        // alone on its line: the block above it
        let j = i - 1;
        while (j >= 0 && !lines[j].replace(/^\s*(?:>+\s*)?/, "").trim()) j--;
        const blk = [];
        if (j >= 0 && /^\s*(?:>+\s*)?```/.test(lines[j])) {
          blk.unshift(lines[j--]);
          while (j >= 0 && !/^\s*(?:>+\s*)?```/.test(lines[j])) blk.unshift(lines[j--]);
          if (j >= 0) blk.unshift(lines[j]);
        } else
          while (j >= 0 && lines[j].replace(/^\s*(?:>+\s*)?/, "").trim() && !/^\s*(?:>+\s*)?#{1,6}\s/.test(lines[j])) blk.unshift(lines[j--]);
        text = blk.join("\n");
      } else {
        // the sentence it closes: peel what trails the sentence (its final
        // punctuation, its own source parentheses), then walk back to the
        // nearest boundary — the previous MARK, a sentence end, a table cell,
        // a label. A source in mid-sentence is not a boundary, and neither
        // is a semicolon: cutting there would leave the head of the sentence
        // outside the hash, and a confirmation that survives a rewrite of the
        // text it confirmed is the reassuring lie. Hashing a clause too many
        // costs one re-confirmation; hashing one too few costs the point.
        let end = before.length;
        for (;;) {
          const t = before.slice(0, end).replace(/[\s.;,:!?]+$/, "");
          // (a mark right before this one closes the SAME sentence — two
          // readings on one sentence — so it is peeled like a source)
          if (t.endsWith(")")) { const o = t.lastIndexOf("("); if (o < 0) { end = t.length; break; } end = o; continue; }
          end = t.length; break;
        }
        const head = before.slice(0, end);
        let start = 0;
        for (const b of head.matchAll(new RegExp(markRx(selfKey, arts).source + String.raw`\s*|[.!?]\s+|\|\s*|:\*\*\s*|^\s*(?:>+\s*)?(?:[-*]\s+)?`, "g")))
          start = Math.max(start, b.index + b[0].length);
        text = before.slice(start);
        // `Criteria (AC-32):` — a mark that ends its line with a colon opens
        // the block below it, and stands for that block too
        if (/^\s*:\s*$/.test(line.slice(m.index + m[0].length))) {
          let j = i + 1;
          while (j < lines.length && !lines[j].replace(/^\s*(?:>+\s*)?/, "").trim()) j++;
          while (j < lines.length && lines[j].replace(/^\s*(?:>+\s*)?/, "").trim() && !/^\s*(?:>+\s*)?#{1,6}\s/.test(lines[j])) text += "\n" + lines[j++];
        }
      }
      const cur = marks.get(id) ?? { kind: null, texts: [], lines: [] };
      cur.kind ??= kind;
      cur.texts.push(text.replace(/\s+/g, " ").trim());
      cur.lines.push(i);
      marks.set(id, cur);
    }
  });
  // A document's OWN readings carry the prefix its artifact DECLARES in the
  // registry — and nothing else is ever its own. A mark of a prefix another
  // artifact declares is a CITATION of that document's reading: a source,
  // confirmed (or not) over there. A mark of a prefix NOBODY declares is
  // reported as that, counted for no one and confirmable by no one.
  // There is no inference left. 1.29.0 kept one — "an artifact that declares
  // no prefix owns the single prefix that remains" — and the first run on the
  // real project it was built for showed it wrong four times in one listing:
  // three ADRs and an impact report that merely CITE a data-design or a
  // security-design reading were told they had readings of their own awaiting
  // the human, and `confirm` would have recorded them there; two reviews
  // were refused as ambiguous for citing the document they review.
  const prefixOf = (id) => id.replace(/\d+$/, "");
  const { own, foreign } = markPrefixes(selfKey, arts);
  const unknown = new Map();
  for (const [id, m] of [...marks]) {
    const px = prefixOf(id);
    if (own.includes(px)) continue;
    if (!foreign.has(px)) unknown.set(px, (unknown.get(px) ?? 0) + m.texts.length);
    marks.delete(id);
  }
  for (const m of marks.values()) m.hash = sha16([...m.texts].sort().join("\n"));
  marks.unknown = [...unknown.entries()].sort((a, b) => b[1] - a[1]);
  return marks;
}

function confirmationsFile(root, inst, docPath) {
  // ONE writer, one file: the runtime. The agents' own decision logs are
  // written by the agents; a file two parties append to races (the queue
  // lost eight entries that way, 2026-08-14).
  const rel = path.relative(root, docPath).split(path.sep).join("/");
  const m = new RegExp("^" + docsRoot(inst).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&") + "workstreams/([^/]+)/").exec(rel);
  return m ? path.join(root, docsRoot(inst), "workstreams", m[1], "decisions", "confirmations.yaml")
           : path.join(root, docsRoot(inst), "decisions", "log", "confirmations.yaml");
}

function loadConfirmations(root, inst, docPath) {
  // mark id -> { hash, by, at, key } — the LATEST confirmation of each mark
  // of this document. Derived from the log on every call, never cached.
  const f = confirmationsFile(root, inst, docPath);
  const out = new Map();
  if (!fs.existsSync(f)) return { out, file: f, broken: null };
  let items;
  try { items = yload(fs.readFileSync(f, "utf-8")); } catch (e) { return { out, file: f, broken: String(e.message).split("\n")[0] }; }
  if (!Array.isArray(items)) return { out, file: f, broken: items == null ? null : "not a list of entries" };
  const rel = path.relative(root, docPath).split(path.sep).join("/");
  for (const it of items) {
    if (it?.confirms?.file !== rel || typeof it.confirms.marks !== "object" || !it.confirms.marks) continue;
    for (const [id, h] of Object.entries(it.confirms.marks))
      out.set(id, { hash: String(h), by: it.answered_by ?? "?", at: it.asked_at ?? "?", key: it.key ?? "?" });
  }
  return { out, file: f, broken: null };
}

function readingsState(root, inst, docPath, body, selfKey, arts) {
  const marks = readingMarks(body, selfKey, arts);
  const { out: conf, file, broken } = loadConfirmations(root, inst, docPath);
  const st = { marks, file, broken, unknown: marks.unknown, confirmed: [], rewritten: [], pending: [], kinds: {} };
  for (const [id, m] of marks) {
    st.kinds[m.kind ?? "unclassified"] = (st.kinds[m.kind ?? "unclassified"] ?? 0) + 1;
    const c = conf.get(id);
    if (!c) st.pending.push(id);
    else if (c.hash === m.hash) st.confirmed.push(id);
    else st.rewritten.push(id);
  }
  const num = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  st.confirmed.sort(num); st.rewritten.sort(num); st.pending.sort(num);
  // the human's eyes first where they are owed most
  const byRisk = (a, b) => (RISKY_KINDS.has(marks.get(b).kind) - RISKY_KINDS.has(marks.get(a).kind)) || a.localeCompare(b, undefined, { numeric: true });
  st.attention = [...st.rewritten, ...st.pending].sort(byRisk);
  st.tag = (id) => { const k = marks.get(id).kind; return RISKY_KINDS.has(k) ? `${id} [${k}]` : id; };
  return st;
}

function cmdConfirm(root, arquivo, opt) {
  // THE HUMAN CONFIRMS AN AGENT'S READING — a recorded act, like approve, and
  // like approve never an agent's. It records the hash of each sentence as it
  // stands, so the confirmation belongs to that wording: rewrite the sentence
  // and it is pending again, with nobody keeping track.
  // A range (`SD-A01..SD-A59`) confirms the plain readings in it. A reading
  // that creates a RULE, RESTRICTS someone outside, or INTERPRETS a decision
  // is never confirmed by a range: it is named, one id at a time, and its
  // sentence is printed first. That is the whole economy: of five hundred
  // assertions confirmed in block in the field, about five needed the human.
  const { inst, arts } = loadModel(root);
  const p = path.isAbsolute(arquivo) ? arquivo : path.join(root, arquivo);
  if (!fs.existsSync(p)) die(`✗ does not exist: ${arquivo}`);
  const by = opt("--by"), spec = opt("--marks");
  if (!by || !spec) die('usage: docod.mjs confirm <file> --marks <ID>[,<ID>|<ID>..<ID>]... --by <who> [--note "..."]');
  let selfKey = null, selfArt = null;
  for (const [k, a] of Object.entries(arts))
    if (findInstances(a, root, inst, "*").includes(p)) { selfKey = k; selfArt = a; break; }
  if (!selfKey) die("✗ unregistered artifact — a reading is confirmed in a document the registry knows");
  const st = readingsState(root, inst, p, readFrontmatter(p)[1], selfKey, arts);
  if (st.broken) die(`✗ ${path.relative(root, st.file)} does not parse (${st.broken}) — nothing was written; a log that does not parse is repaired by hand, never appended to`);
  if (!st.marks.size && st.unknown.length)
    die(`✗ ${arquivo} carries marks of a prefix no artifact declares (${st.unknown.map(([x, n]) => `${x}: ${n}`).join(", ")}) and none of a prefix declared for '${selfKey}' — the machine does not guess whose they are. If they are this document's readings, declare the prefix in THIS project's docod.yaml (reading_marks: { ${selfKey}: [${st.unknown[0][0]}] }). Nothing was written`);
  if (!st.marks.size) die(`✗ no reading marks in ${arquivo} — nothing to confirm (the mark is \`(XX-Ann)\` closing the sentence that is the agent's reading)`);
  const named = new Set(), ranged = new Set(), unknown = [];
  for (const tok of spec.split(",").map(s => s.trim()).filter(Boolean)) {
    const r = /^(.+?)(\d+)\.\.(?:\1)?(\d+)$/.exec(tok);
    if (r) {
      const before = ranged.size;
      for (let n = +r[2]; n <= +r[3]; n++) for (const id of st.marks.keys()) { const mm = /^(.+?)(\d+)$/.exec(id); if (mm && mm[1] === r[1] && +mm[2] === n) ranged.add(id); }
      if (ranged.size === before && ![...st.marks.keys()].some(id => id.startsWith(r[1]))) unknown.push(tok);   // a range of a prefix this document has no mark of
    }
    else if (st.marks.has(tok)) named.add(tok);
    else unknown.push(tok);
  }
  if (unknown.length) die(`✗ not a mark of this document: ${unknown.join(", ")} — nothing was written (\`docod.mjs verify ${arquivo}\` lists the marks awaiting you)`);
  const confirmedNow = new Set(st.confirmed);
  const take = [], held = [], same = [];
  for (const id of new Set([...named, ...ranged])) {
    if (confirmedNow.has(id)) { same.push(id); continue; }
    if (!named.has(id) && RISKY_KINDS.has(st.marks.get(id).kind)) { held.push(id); continue; }
    take.push(id);
  }
  const num = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  take.sort(num); held.sort(num);
  for (const id of take) if (RISKY_KINDS.has(st.marks.get(id).kind)) {
    console.log(`  ${id} [${st.marks.get(id).kind}] — you are confirming:`);
    for (const t of st.marks.get(id).texts) console.log(`    “${t.slice(0, 400)}${t.length > 400 ? "…" : ""}”`);
  }
  if (!take.length) {
    console.log(`✗ nothing to confirm: ${same.length} already confirmed and unchanged` + (held.length ? `, ${held.length} held` : "") + ".");
    if (held.length) console.log(`  HELD — never confirmed by a range, name each one: ${held.map(st.tag).join(", ")}`);
    return 1;
  }
  const f = st.file;
  return withQueueLock(f, () => {
    const raw = fs.existsSync(f) ? fs.readFileSync(f, "utf-8") : "";
    let items = [];
    if (raw.trim()) { try { items = yload(raw); } catch (e) { die(`✗ ${f} does not parse — nothing was written: ${String(e.message).split("\n")[0]}`); } }
    if (!Array.isArray(items)) die(`✗ ${f} is not a list of entries — nothing was written`);
    const date = new Date().toISOString().slice(0, 10);
    let n = 1; while (items.some(it => it?.key === `confirm-${date}-${String(n).padStart(2, "0")}`)) n++;
    const key = `confirm-${date}-${String(n).padStart(2, "0")}`;
    const rel = path.relative(root, p).split(path.sep).join("/");
    const note = opt("--note");
    const entry = {
      key, question: `Do the agent's readings ${take.length === 1 ? take[0] : `${take[0]} … ${take[take.length - 1]} (${take.length})`} in ${rel} stand as written?`,
      answer: "confirmed", provenance: "user-supplied",
      asked_by: String(selfArt.owner ?? selfKey), answered_by: by, asked_at: date, affects: [selfKey],
      ...(note ? { note } : {}),
      confirms: { file: rel, marks: Object.fromEntries(take.map(id => [id, st.marks.get(id).hash])) },
    };
    const header = raw.trim() ? "" :
      "# confirmations — the human's confirmation of an agent's readings, with the\n" +
      "# hash of each sentence as confirmed. Written ONLY by `docod.mjs confirm`:\n" +
      "# the state (confirmed · rewritten since · never confirmed) is derived from\n" +
      "# this file by verify, never kept in a document's prose.\n";
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const candidate = (raw.trim() ? raw.replace(/\n*$/, "\n\n") : header) + ydump([entry], { sortKeys: false, lineWidth: 100 });
    let parsed = null;
    try { parsed = yload(candidate); } catch (e) { die(`✗ INTERNAL: candidate does not parse — nothing was written.\n  ${String(e.message).split("\n")[0]}`); }
    if (!Array.isArray(parsed) || parsed.length !== items.length + 1 || parsed.filter(it => it?.key === key).length !== 1)
      die("✗ INTERNAL: candidate does not hold exactly one new entry — nothing was written");
    atomicWriteFileSync(f, candidate);
    console.log(`✓ ${take.length} reading(s) confirmed by ${by} · ${key} → ${path.relative(root, f)}`);
    if (same.length) console.log(`  ${same.length} already confirmed and unchanged — left as they were`);
    if (held.length) console.log(`  HELD, not confirmed — a reading that creates a rule, restricts someone outside or interprets a decision is never confirmed by a range. Name each: ${held.map(st.tag).join(", ")}`);
    console.log("  The confirmation is of these sentences as they stand: rewrite one and it is pending again.");
    return 0;
  });
}

function eqFile(root, inst) {
  return path.join(root, docsRoot(inst), "decisions", "external-questions.yaml");
}

function withQueueLock(file, fn) {
  // O_EXCL lockfile: atomic on POSIX, zero-dep. Two WELL-BEHAVED concurrent
  // `question add` calls would otherwise race the id allocation (both read
  // max, both write EQ-05), and appendFileSync is not atomic for large
  // payloads. The lock closes both. A stale lock is NEVER removed
  // automatically — a guard does not guess an ambiguous state; it refuses
  // with the recipe.
  const lock = file + ".lock";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + 10_000;
  for (;;) {
    let fd = null;
    try { fd = fs.openSync(lock, "wx"); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      let age = null;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; /* released between check and stat */ }
      if (age > 30_000)
        die(`✗ queue lock held for ${Math.round(age / 1000)}s: ${lock}\n  If no docod process is running, remove the lock file and retry.\n  (Never removed automatically — the lock may belong to a live writer.)`);
      if (Date.now() > deadline)
        die(`✗ queue lock busy after 10s: ${lock}\n  Another writer is active — retry. If this repeats with no docod process running, remove the lock file.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120); // sleep without spinning
      continue;
    }
    // `die` inside the critical section calls process.exit, which SKIPS
    // finally blocks — a refusal must not leave a stale lock behind (the
    // planted corrupted-queue test caught exactly that). The 'exit' event
    // still fires on process.exit, so the release rides there too.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { fs.closeSync(fd); } catch { }
      try { fs.unlinkSync(lock); } catch { }
    };
    process.once("exit", release);
    try { return fn(); }
    finally {
      release();
      process.removeListener("exit", release);
    }
  }
}

function parseQueueOrDie(f, raw, why) {
  let items = [];
  if (raw.trim()) {
    try { items = yload(raw) || []; }
    catch (e) {
      die(`✗ the queue DOES NOT PARSE — refusing to ${why} over a corrupted file (writing would bury the evidence of what corrupted it).\n  ${String(e.message).split("\n")[0]}\n  Inspect ${f}, restore it (entries are append-only — git history has every one), then retry.`);
    }
    if (!Array.isArray(items)) die(`✗ the queue is not a YAML list: ${f} — inspect it before writing`);
  }
  return items;
}

function cmdQuestion(root, sub, pos, opt) {
  const { inst } = loadModel(root);
  const f = eqFile(root, inst);
  if (sub === "add") {
    const question = opt("--question"), owner = opt("--owner"), askedBy = opt("--asked-by");
    const blocking = (opt("--blocking") || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!question || !owner || !askedBy)
      die('usage: docod.mjs question add --question "..." --owner <who-outside> --asked-by <agent> [--blocking art1,art2]');
    return withQueueLock(f, () => {
      const raw = fs.existsSync(f) ? fs.readFileSync(f, "utf-8") : "";
      const items = parseQueueOrDie(f, raw, "append");
      // Next id in the CANONICAL family (EQ-nn). Other id families may exist
      // in the field (grandfathered — renumbering breaks the traceability of
      // documents that cite them); they are verify's to watch, never this
      // command's to touch.
      let max = 0;
      for (const it of items) {
        const m = /^EQ-(\d+)$/.exec(String(it?.id ?? ""));
        if (m) max = Math.max(max, parseInt(m[1], 10));
      }
      const id = "EQ-" + String(max + 1).padStart(2, "0");
      const entry = {
        id, question, owner, asked_by: askedBy,
        at: new Date().toISOString().slice(0, 10),
        ...(blocking.length ? { blocking } : {}),
        state: "open",
      };
      // candidate → parse → assert → write: the full future file must parse
      // and contain exactly one new entry BEFORE anything touches disk —
      // appending first and checking later is how the field queue nearly
      // buried its own corruption.
      const header = raw ? "" :
        "# external-questions — the single queue of questions only an OUTSIDE owner\n" +
        "# can close (spec/artifacts.yaml § external-questions). Append via\n" +
        "# `docod.mjs question add` — hand-edits race, and a race has already lost entries.\n";
      const block = ydump([entry], { sortKeys: false, lineWidth: 100 });
      const candidate = (raw ? raw.replace(/\n*$/, "\n\n") : header) + block;
      let parsed = null;
      try { parsed = yload(candidate); } catch (e) { die(`✗ INTERNAL: candidate does not parse — nothing was written.\n  ${String(e.message).split("\n")[0]}`); }
      const hits = (Array.isArray(parsed) ? parsed : []).filter((it) => String(it?.id ?? "") === id);
      if (hits.length !== 1) die(`✗ INTERNAL: candidate holds ${hits.length} '${id}' entries, expected exactly 1 — nothing was written`);
      if ((Array.isArray(parsed) ? parsed.length : 0) !== items.length + 1)
        die(`✗ INTERNAL: candidate holds ${parsed.length} entries, expected ${items.length + 1} — nothing was written`);
      atomicWriteFileSync(f, candidate);
      const back = yload(fs.readFileSync(f, "utf-8"));
      if (!(Array.isArray(back) && back.some((it) => String(it?.id ?? "") === id && (it.state ?? "open") === "open")))
        die(`✗ post-write assert FAILED for ${id} — inspect ${f} now`);
      console.log(`✓ ${id} appended (open) → owner: ${owner}`);
      console.log(`  asked by ${askedBy}${blocking.length ? " · blocking: " + blocking.join(", ") : ""} · the status chases it on every run`);
      return 0;
    });
  }
  if (sub === "answer") {
    const id = pos[1], by = opt("--by"), answer = opt("--answer");
    if (!id || !by || !answer)
      die('usage: docod.mjs question answer <id> --by <who-answered> --answer "verbatim answer"');
    if (!fs.existsSync(f)) die(`✗ no queue at ${f}`);
    return withQueueLock(f, () => {
      const raw = fs.readFileSync(f, "utf-8");
      const items = parseQueueOrDie(f, raw, "edit");
      const hits = items.filter((it) => String(it?.id ?? "") === id);
      if (hits.length === 0) die(`✗ ${id} is not in the queue`);
      if (hits.length > 1) die(`✗ ${id} appears ${hits.length}× — duplicate ids need a human look (run verify) before an answer lands`);
      const it = hits[0];
      if ((it.state ?? "open") === "answered")
        die(`✗ ${id} is already answered (by ${it.answer?.by ?? "?"} on ${it.answer?.at ?? "?"}) — an entry never flips back`);
      // SURGICAL block replacement. The file's comments are part of the
      // record (the field file carries its own loss report as YAML comments);
      // a whole-file redump would erase them. Only this entry's lines are
      // rewritten; every other byte stays.
      const lines = raw.split("\n");
      const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const idRe = new RegExp(`^\\s*(-\\s+)?id:\\s*['"]?${esc}['"]?\\s*(#.*)?$`);
      let idLine = -1;
      for (let i = 0; i < lines.length; i++) if (idRe.test(lines[i])) { idLine = i; break; }
      if (idLine < 0) die(`✗ INTERNAL: could not locate the '${id}' line in the raw file — nothing was written`);
      let start = idLine;
      while (start > 0 && !/^- /.test(lines[start])) start--;
      if (!/^- /.test(lines[start])) die(`✗ INTERNAL: could not locate the '- ' opener of ${id} — nothing was written`);
      let end = start + 1; // exclusive; stops before the next top-level entry
      while (end < lines.length && !/^- /.test(lines[end])) end++;
      // trailing comment/blank lines belong to the FILE, not to the block
      let keepFrom = end;
      while (keepFrom > start + 1 && (/^\s*$/.test(lines[keepFrom - 1]) || /^\s*#/.test(lines[keepFrom - 1]))) keepFrom--;
      const updated = { ...it, state: "answered", answer: { text: answer, by, at: new Date().toISOString().slice(0, 10) } };
      const newBlock = ydump([updated], { sortKeys: false, lineWidth: 100 }).replace(/\n$/, "");
      const candidate = [...lines.slice(0, start), ...newBlock.split("\n"), ...lines.slice(keepFrom)].join("\n");
      let parsed = null;
      try { parsed = yload(candidate); } catch (e) { die(`✗ INTERNAL: candidate does not parse — nothing was written.\n  ${String(e.message).split("\n")[0]}`); }
      if (!Array.isArray(parsed) || parsed.length !== items.length)
        die(`✗ INTERNAL: candidate holds ${Array.isArray(parsed) ? parsed.length : "?"} entries, expected ${items.length} — nothing was written`);
      const after = parsed.filter((x) => String(x?.id ?? "") === id);
      if (after.length !== 1 || after[0].state !== "answered" || after[0].answer?.by !== by)
        die(`✗ INTERNAL: candidate does not carry the answered ${id} — nothing was written`);
      atomicWriteFileSync(f, candidate);
      const back = yload(fs.readFileSync(f, "utf-8"));
      if (!(Array.isArray(back) && back.some((x) => String(x?.id ?? "") === id && x.state === "answered")))
        die(`✗ post-write assert FAILED for ${id} — inspect ${f} now`);
      console.log(`✓ ${id} → answered (by ${by}, recorded verbatim) — the entry never leaves the file`);
      return 0;
    });
  }
  die('usage: docod.mjs question add --question "..." --owner <who> --asked-by <agent> [--blocking a,b]\n       docod.mjs question answer <id> --by <who> --answer "..."');
}

/* ─────────────────────────────────────── observe: bands over metric snapshots */

// OBSERVE closes in execution, not on paper (1.16.0). The bands artifact is
// the machine-read contract; the INSTANCE produces dated metric snapshots
// ({docsRoot}ops/metrics/*.yaml — the runtime never collects); this command
// derives everything FRESH on every run — baseline included — because
// detection is the state and a state file would drift by tomorrow. Every
// evaluation prints its numbers: a pass that shows its work, a violation
// that names value, threshold and window. Old data is never used silently.

const SEVERITIES = ["critical", "high", "medium", "low"];

function parseBandWhen(s) {
  // grammar: (over|under) <number>[sigma] — nothing looser parses. A band
  // that does not parse is a config ERROR, never a silent skip.
  const m = /^(over|under)\s+(\d+(?:\.\d+)?)(sigma)?$/.exec(String(s ?? "").trim());
  return m ? { dir: m[1], n: parseFloat(m[2]), sigma: !!m[3] } : null;
}

function loadSnapshots(root, inst) {
  const dir = path.join(root, docsRoot(inst), "ops", "metrics");
  const files = [...globq(path.join(dir, "*.yaml")), ...globq(path.join(dir, "*.yml"))];
  const snaps = [], broken = [];
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
  for (const f of files) {
    if (!isFileSafe(f)) continue;
    try {
      const d = yload(fs.readFileSync(f, "utf-8"));
      if (d && typeof d === "object" && d.collected_at && d.metrics && typeof d.metrics === "object") {
        const atRaw = String(d.collected_at).trim();
        const atMs = Date.parse(atRaw);
        if (!ISO_DATE.test(atRaw) || !Number.isFinite(atMs))
          broken.push({ f, why: `invalid collected_at '${atRaw}' — expected ISO date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ)` });
        else
          snaps.push({ f, atRaw, at: atRaw.slice(0, 10), atMs, metrics: d.metrics });
      }
      else broken.push({ f, why: "missing collected_at or metrics — see spec/artifacts.yaml § bands for the snapshot shape" });
    } catch (e) { broken.push({ f, why: String(e.message).split("\n")[0] }); }
  }
  snaps.sort((a, b) => (a.atMs !== b.atMs ? a.atMs - b.atMs : a.f < b.f ? -1 : a.f > b.f ? 1 : 0));
  return { snaps, broken, dir };
}

const OBS_I18N = {
  "en":    { sections: ["Anomaly", "Evidence", "Impact", "Recommendation", "Open Questions"],
             gap: "GAP — owner judgment pending (observability.assess_observation fills this; the machine does not judge).",
             anomaly: (n) => `${n} control-band violation(s) detected by \`docod.mjs observe\`. The numbers are in Evidence, verbatim.` },
  "pt-BR": { sections: ["Anomalia", "Evidência", "Impacto", "Recomendação", "Questões em aberto"],
             gap: "GAP — julgamento do dono pendente (observability.assess_observation preenche; a máquina não julga).",
             anomaly: (n) => `${n} violação(ões) de banda de controle detectada(s) por \`docod.mjs observe\`. Os números estão em Evidência, verbatim.` },
};

function cmdObserve(root, record) {
  const { inst, arts } = loadModel(root);
  warnConfigGap(inst);
  const bandsArt = arts.bands;
  if (!bandsArt) die("✗ 'bands' is not in the artifact registry — the spec predates 1.16.0");
  const bandFiles = findInstances(bandsArt, root, inst, "*");
  console.log("OBSERVE — bands over snapshots, derived fresh (nothing is cached):\n");
  if (!bandFiles.length) {
    console.log(`  no bands declared — nothing to derive. The contract lives at ${docsRoot(inst)}ops/bands.yaml`);
    console.log("  (spec/artifacts.yaml § bands has the schema; observability.define_bands is the owning action)");
    return 0;
  }
  const { snaps, broken, dir } = loadSnapshots(root, inst);
  for (const b of broken) console.log(`  ⚠ snapshot unreadable: ${path.relative(root, b.f)} — ${b.why}`);
  const today = new Date();
  const violations = [], errors = [];
  const dayMs = 86400e3;
  for (const bf of bandFiles) {
    const rel = path.relative(root, bf);
    let doc = null;
    try { doc = yload(fs.readFileSync(bf, "utf-8")); }
    catch (e) { errors.push(`${rel}: does not parse — ${String(e.message).split("\n")[0]}`); continue; }
    const metrics = doc?.metrics;
    if (!Array.isArray(metrics)) { errors.push(`${rel}: no 'metrics:' list — see spec/artifacts.yaml § bands`); continue; }
    if (!snaps.length) {
      console.log(`  ✗ ${rel}: ${metrics.length} metric(s) declared and ZERO snapshots in ${path.relative(root, dir)}/ — observing blind`);
      console.log("    (the instance produces the snapshots; the runtime only derives — see the bands note)");
      errors.push(`${rel}: no snapshots to observe`);
      continue;
    }
    const latest = snaps[snaps.length - 1];
    const deltaMs = today - latest.atMs;
    const futureDays = deltaMs < -dayMs ? Math.ceil(-deltaMs / dayMs) : 0;
    const latestAge = deltaMs < 0 ? 0 : Math.floor(deltaMs / dayMs);
    const ageLabel = futureDays ? `${futureDays}d IN THE FUTURE` : `${latestAge}d ago`;
    console.log(`  ${rel} · latest snapshot ${path.basename(latest.f)} (collected ${latest.at}, ${ageLabel}) · history ${snaps.length} snapshot(s)`);
    if (futureDays) {
      console.log(`    ✗ latest snapshot is ${futureDays}d in the future (${latest.at}) — date error; freshness (max_age_days) cannot be trusted`);
      errors.push(`${rel}: latest snapshot ${path.basename(latest.f)} is ${futureDays}d in the future (${latest.at})`);
      continue;
    }
    for (const m of metrics) {
      const key = String(m?.key ?? "");
      if (!key) { errors.push(`${rel}: a metric with no 'key'`); continue; }
      if (m.max_age_days != null && latestAge > m.max_age_days) {
        console.log(`    ✗ ${key}: latest snapshot is ${latestAge}d old, max_age_days is ${m.max_age_days} — OBSERVING BLIND (old data is never used silently)`);
        violations.push({ key, severity: "high", line: `${key}: snapshot ${latestAge}d old > max_age_days ${m.max_age_days} — observing blind (${path.basename(latest.f)})` });
        continue;
      }
      const value = latest.metrics[key];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        const why = value === undefined
          ? "not in the latest snapshot — declared but not measured"
          : `invalid value (${value}) in the latest snapshot — expected a finite number`;
        console.log(`    ✗ ${key}: ${why}`);
        violations.push({ key, severity: "high", line: `${key}: ${why} (${path.basename(latest.f)})` });
        continue;
      }
      // Rolling baseline: window snapshots EXCLUDING the latest (the point
      // under judgment must not soften its own baseline); n >= 5 or the
      // sigma bands are reported as insufficient — declared, never guessed.
      let mean = null, sd = null, n = 0;
      const windowDays = m.baseline?.window_days;
      if (windowDays) {
        const cut = new Date(today - windowDays * dayMs).toISOString().slice(0, 10);
        const hist = snaps.slice(0, -1).filter((s) => s.at >= cut && typeof s.metrics[key] === "number" && Number.isFinite(s.metrics[key])).map((s) => s.metrics[key]);
        n = hist.length;
        if (n >= 5) {
          mean = hist.reduce((a, v) => a + v, 0) / n;
          sd = Math.sqrt(hist.reduce((a, v) => a + (v - mean) ** 2, 0) / n);
        }
      }
      for (const band of (Array.isArray(m.bands) ? m.bands : [])) {
        const w = parseBandWhen(band?.when);
        if (!w) { errors.push(`${rel}: ${key}: band '${band?.when}' does not parse — grammar is (over|under) <number>[sigma]; run verify on the bands file`); continue; }
        const sev = String(band?.severity ?? "");
        if (!SEVERITIES.includes(sev)) { errors.push(`${rel}: ${key}: band severity '${sev}' not in ${SEVERITIES.join("|")} (canonical, never translated)`); continue; }
        let thr, basis;
        if (w.sigma) {
          if (!windowDays) { errors.push(`${rel}: ${key}: sigma band without baseline.window_days`); continue; }
          if (mean === null) {
            console.log(`    • ${key} '${band.when}': insufficient history (n=${n} < 5 in ${windowDays}d window) — sigma band NOT evaluated, declared not guessed`);
            continue;
          }
          thr = w.dir === "over" ? mean + w.n * sd : mean - w.n * sd;
          basis = `mean ${mean.toFixed(4)} ${w.dir === "over" ? "+" : "−"} ${w.n}×σ ${sd.toFixed(4)} = ${thr.toFixed(4)}, window ${windowDays}d, n=${n}`;
        } else {
          thr = w.n;
          basis = `fixed threshold ${thr}`;
        }
        const hit = w.dir === "over" ? value > thr : value < thr;
        if (hit) {
          const line = `${key} = ${value} violates '${band.when}' (${basis}) → ${sev}`;
          console.log(`    ✗ ${line}`);
          violations.push({ key, severity: sev, line: `${line} · snapshot ${path.basename(latest.f)} · bands ${rel}` });
        } else {
          console.log(`    ✓ ${key} = ${value} within '${band.when}' (${basis})`);
        }
      }
    }
  }
  if (errors.length) {
    console.log("\nCONFIG ERRORS — the bands contract, not the system:");
    for (const e of errors) console.log(`  ✗ ${e}`);
  }
  console.log(`\n${violations.length} violation(s) · ${errors.length} config error(s)` +
    (!violations.length && !errors.length ? " — all bands respected, and every check above shows its numbers" : ""));
  if (record && violations.length) {
    const lang = inst?.language && OBS_I18N[inst.language] ? inst.language : "en";
    if (inst?.language && inst.language !== "unset" && !OBS_I18N[inst.language])
      console.log(`  ⚠ no observation template for language '${inst.language}' — headings fall back to English (the content contract is unchanged)`);
    const t = OBS_I18N[lang];
    const rank = (s) => SEVERITIES.indexOf(s);
    const sorted = [...violations].sort((a, b) => rank(a.severity) - rank(b.severity));
    const slug = sorted[0].key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const date = new Date().toISOString().slice(0, 10);
    const p = path.join(root, docsRoot(inst), "ops", "observations", `${date}-${slug}.md`);
    if (fs.existsSync(p)) die(`✗ ${path.relative(root, p)} already exists — complete today's record (assess_observation); do not fork it`);
    const bandsInputs = bandFiles.map((bf) => ({ artifact: "bands", key: path.relative(root, bf), hash: sha256Body(bf) }));
    const snapRel = snaps.length ? path.relative(root, snaps[snaps.length - 1].f) : null;
    const fmObj = {
      status: "draft", at: date,
      inputs: [...bandsInputs, ...(snapRel ? [{ artifact: "metrics-snapshot", external: true, key: snapRel, note: "instance-produced, outside the registry" }] : [])],
    };
    const body =
      `\n# Observation — ${date}\n\n` +
      `## ${t.sections[0]}\n\n${t.anomaly(violations.length)}\n\n` +
      `## ${t.sections[1]}\n\n` + sorted.map((v) => `- \`${v.line}\``).join("\n") + "\n\n" +
      `## ${t.sections[2]}\n\n${t.gap}\n\n` +
      `## ${t.sections[3]}\n\n${t.gap}\n\n` +
      `## ${t.sections[4]}\n\n${t.gap}\n`;
    const candidate = "---\n" + ydump(fmObj, { sortKeys: false }) + "---\n" + body;
    // candidate → parse → assert → write (the 1.13.0/1.15.0 law)
    let fmBack = null;
    try { const i2 = fmClose(candidate); fmBack = yload(candidate.slice(3, i2)); }
    catch (e) { die(`✗ INTERNAL: observation candidate does not parse — nothing written. ${String(e.message).split("\n")[0]}`); }
    if (fmBack?.status !== "draft" || (candidate.match(/^## /gm) || []).length !== 5)
      die("✗ INTERNAL: observation candidate malformed (status or section count) — nothing written");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    atomicWriteFileSync(p, candidate);
    const [chk] = readFrontmatter(p);
    if (chk.status !== "draft") die(`✗ post-write assert FAILED — inspect ${p}`);
    console.log(`\n✓ observation recorded (draft): ${path.relative(root, p)}`);
    console.log("  machine half filled (Anomaly, Evidence — verbatim numbers); judgment sections are declared gaps.");
    console.log("  Next: observability.assess_observation completes it; re-entry (prd / ws add / impact-analysis) is a HUMAN act.");
  } else if (record) {
    console.log("  --record: nothing to record — no violations.");
  }
  return violations.length || errors.length ? 1 : 0;
}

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

function cmdRebless(root, by, reason, yes, repin, only = []) {
  // The cascade-cost answer: a batched re-approval that shows its plan and
  // records its reason — never a silent rubber stamp. Born from a real case:
  // a product rename touched 361 prose points and invalidated 32 approvals.
  // Guards: --reason is MANDATORY and stored inside every re-approval (audit
  // shows it was a batch, and why); without --yes it only prints the plan;
  // input re-pins only for live-lineage inputs resolving to exactly one
  // current instance; snapshot/append-only/external inputs are never touched
  // (re-pinning a record would lie about what it analyzed).
  // --only <path> (repeatable) scopes the SWEEP. Field case: closing the
  // design body required sweeping the task files too, because rebless was
  // all-or-nothing — 128 re-pins, zero intellectual content, pure pointer
  // tax. Two semantics, both deliberate: the scope filters which FILES are
  // TOUCHED (re-approvals and re-pins), and CANNOT RESOLVE reports only
  // in-scope files — an out-of-scope orphan is the next sweep's problem, or
  // the --only did not free you from looking at what you scoped out. The plan
  // header names the scope live, and — the console scrolls away — each touched
  // approval PERSISTS `rebless_scope`, so the record itself, not just the
  // terminal, shows the sweep was partial and where its boundary was (the
  // bundle's own rule: announced in the console is not recorded on disk).
  if (!reason || !reason.trim()) die("rebless requires --reason: a batch re-approval without a recorded why IS the rubber stamp");
  const { inst, arts } = loadModel(root);
  const scope = only.map(o => path.normalize(String(o)).replace(/^\.\//, "").replace(/\/+$/, ""))
                    .filter(Boolean);
  const inScope = (rel) => !scope.length || scope.some(s => rel === s || rel.startsWith(s + path.sep));
  const plan = [], unresolved = [], seen = new Set();
  for (const [key, art] of Object.entries(arts)) {
    if (String(art.owner ?? "").startsWith("{")) continue;
    for (const f of findInstances(art, root, inst, "*")) {
      if (!f.endsWith(".md") || !isFileSafe(f)) continue;
      if (seen.has(f)) continue;
      seen.add(f);
      if (!inScope(path.relative(root, f))) continue;
      const [fm] = readFrontmatter(f);
      const invalid = fm.status === "approved" && fm.approval?.content_hash && fm.approval.content_hash !== sha256Body(f);
      const stale = [];
      if (repin && art.lineage !== "snapshot") for (const inp of fm.inputs || []) {
        if (inp.external) continue;
        if (inp.lineage === "snapshot") continue; // observed-at EDGE: re-pinning would lie about what was read
        const src = arts[inp.artifact];
        if (!src || src.append_only) continue;
        const cand = findInstances(src, root, inst, "*").filter(x => (x.endsWith(".md") || x.endsWith(".yaml")) && isFileSafe(x));
        if (cand.some(x => sha256Body(x) === inp.hash)) continue;
        // Eligibility is cardinality of RESOLUTION, not of type (found on day
        // one: adr has 11 instances, but the input's key names exactly one —
        // refusing an identified source is not honesty, it is a coarse guard).
        let tgt = null;
        if (cand.length === 1) tgt = cand[0];
        else if (inp.key) {
          // Normalize BOTH sides: extension off, path relative — keys are
          // written by agents as slugs OR paths, with or without .md (third
          // sub-edge: slash-keys came without extension and endsWith failed).
          // Fourth key shape found in the field: "project (docs/product/prd.md)"
          // — scope-prefixed with parentheses, written by agents. A trailing
          // parenthesized group that looks like a path IS the key; unwrap it
          // before normalizing (extension-strip and basename both choke on the
          // closing paren otherwise).
          let kraw = String(inp.key);
          const par = kraw.match(/\(([^()]+)\)\s*$/);
          if (par) kraw = par[1].trim();
          const strip = (q) => String(q).replace(/\.(md|yaml)$/, "").replace(/^\.\//, "");
          const kk = strip(kraw);
          const kb = path.basename(kk);
          const relOf = (x) => strip(path.relative(root, x));
          for (const test of [
            (x) => relOf(x) === kk,
            (x) => relOf(x).endsWith("/" + kk),
            (x) => path.basename(relOf(x)) === kb,
            (x) => path.basename(relOf(x)).startsWith(kb),
            (x) => path.basename(relOf(x)).includes(kb),
          ]) { const m = cand.filter(test); if (m.length === 1) { tgt = m[0]; break; } if (m.length > 1) break; }
        }
        if (tgt) stale.push([inp, tgt]);
        // "I don't know how to resolve this" is an ANSWER, never a silence.
        // Dropping the input here and later printing "nothing to rebless" let
        // a stale input walk out looking whole — a silent failure in the worst
        // direction a tool can fail. Record it; report it; exit non-zero.
        else unresolved.push({
          f, artifact: inp.artifact, key: inp.key ?? null,
          why: cand.length === 0 ? `no current instance of '${inp.artifact}' exists`
             : inp.key ? `key does not single out one of ${cand.length} candidate(s)`
             : `${cand.length} candidates and no key to tell them apart`,
        });
      }
      if (invalid || stale.length) plan.push({ f, fm, key, invalid, stale });
    }
  }
  const printUnresolved = () => {
    if (!unresolved.length) return;
    console.log(`\nCANNOT RESOLVE — ${unresolved.length} stale input(s) this tool will not guess at:`);
    for (const u of unresolved)
      console.log(`  ? ${path.relative(root, u.f)}: input '${u.artifact}'${u.key ? ` key '${u.key}'` : ""} — ${u.why}`);
    console.log("  Fix the input's key (or the missing source), or re-pin by hand — but know it is pending.");
  };
  if (!plan.length) {
    if (unresolved.length) {
      printUnresolved();
      console.log(`0 rebless-able; ${unresolved.length} unresolved. This is "I don't know how", NOT "nothing to do".`);
      return 1;
    }
    console.log(`nothing to rebless${scope.length ? ` within scope ${scope.join(", ")}` : ""} — no invalid approvals, no re-pinnable inputs`);
    return 0;
  }
  console.log(`REBLESS PLAN — reason: "${reason}"`);
  if (scope.length)
    console.log(`  scope: ${scope.join(", ")} — files outside the scope were NOT examined (partial sweep, on record)`);
  for (const p of plan) {
    const rel = path.relative(root, p.f);
    console.log(`  ${p.invalid ? "re-approve" : "          "}  ${rel}` + (p.stale.length ? `  (+${p.stale.length} input re-pin)` : ""));
    if (p.invalid) console.log(`     diff: git log -p --since="${p.fm.approval.at ?? ""}" -- ${rel}`);
  }
  printUnresolved();
  if (!yes) {
    console.log(`${plan.filter(p => p.invalid).length} re-approval(s), ${plan.reduce((n, p) => n + p.stale.length, 0)} input re-pin(s)` +
      (unresolved.length ? `, ${unresolved.length} UNRESOLVED (manual)` : "") + ".");
    console.log("This was the PLAN. Read the diffs, then run again with --yes to execute.");
    return unresolved.length ? 1 : 0;
  }
  for (const p of plan) {
    for (const [inp, srcFile] of p.stale) inp.hash = sha256Body(srcFile);
    if (p.invalid) {
      p.fm.approval = buildApprovalRecord(p.f, arts[p.key], {
        by, prevApproval: p.fm.approval,
        extra: { rebless_reason: reason, ...(scope.length ? { rebless_scope: scope } : {}) },
      });
    }
    writeFrontmatter(p.f, p.fm);
    console.log(`  ok ${path.relative(root, p.f)}`);
  }
  console.log(`rebless done by ${by} — the reason travels inside every approval it touched.` +
    (unresolved.length ? ` ${unresolved.length} input(s) remain UNRESOLVED (listed above).` : ""));
  return unresolved.length ? 1 : 0;
}

function cmdReport(root) {
  // O dashboard é o `status` com rosto: MESMO derived state, zero opinião
  // of its own. Static and self-contained — no server, no CDN, works offline.
  const { inst, arts, agents } = loadModel(root);
  const wss = loadWorkstreams(root, inst);
  const dr = docsRoot(inst);

  const docsByGroup = {};
  const estado = {};   // for possible/blocked — same as status
  const tasks = [];
  const taskDocs = []; // per-task records, attached to their task below
  const seen = new Set();
  for (const [key, art] of Object.entries(arts)) {
    if (String(art.owner ?? "").startsWith("{")) continue;
    // ws: "*" — the report shows ALL fronts, orphan folders included
    for (const a of findInstances(art, root, inst, "*")) {
      if (!(a.endsWith(".md") || a.endsWith(".yaml"))) continue;
      if (!isFileSafe(a)) continue;
      if (a.endsWith("workstreams.yaml")) continue;
      if (seen.has(a)) continue;
      seen.add(a);
      const rel = path.relative(root, a);
      const raw = fs.readFileSync(a, "utf-8");
      const [fm, body] = (() => {
        if (!raw.startsWith("---")) return [{}, raw];
        const i2 = fmClose(raw);
        if (i2 < 0) return [{}, raw];
        try { return [yload(raw.slice(3, i2)) || {}, raw.slice(i2 + 3)]; } catch { return [{}, raw]; }
      })();
      const isMd = a.endsWith(".md");
      const bodyHash = isMd ? sha256Text(raw) : null;
      const [st, warning, verd] = isMd ? effectiveStatusFrom(fm, bodyHash) : ["—", null, null];
      (estado[key] ??= []).push([rel, st, warning, verd]);

      const title = (body.match(/^#\s+(.+)$/m) || [])[1] || path.basename(a);
      const item = {
        artifact: key, kind: art.kind || null, path: rel, title,
        status: st, warning, verdict: verd,
        approval: fm.approval ? { by: fm.approval.by, at: String(fm.approval.at ?? "") } : null,
        changed: Boolean(isMd && fm.approval?.content_hash && fm.approval.content_hash !== bodyHash),
        body: isMd ? body.trim() : "```yaml\n" + body.trim() + "\n```",
      };
      if (key === "task") {
        const checked = (body.match(/-\s\[[xX]\]/g) || []).length;
        const unchecked = (body.match(/-\s\[\s\]/g) || []).length;
        const total = checked + unchecked;
        tasks.push({ ...item, checked, total, where: path.dirname(rel),
          lane: total ? (checked === total ? "done"
                         : checked > 0 ? "doing"
                         : fm.execution?.started ? "doing"   // stamped start: worked, nothing verified yet
                         : "todo")
                      : (st === "approved" ? "done" : fm.execution?.started ? "doing" : "todo") });
        continue; // tasks live in the kanban, not duplicated among documents
      }
      // PER-TASK RECORDS (1.22.1): evidencias, qa, bugs and codereview are
      // numbered with their task's seq and belong to THAT task — in the
      // report they ride inside the task on the Tasks tab, not among the
      // system's documents. Parked here; attached once every task is known.
      // An orphan (no task with that seq beside it) stays a document, with
      // its warning — the report never hides a file.
      if (art.per_task) {
        taskDocs.push({ ...item, where: path.dirname(rel), seq: recordSeq(key, a) });
        continue;
      }
      const group = rel.startsWith(dr)
        ? (rel.slice(dr.length).split("/").length > 1 ? rel.slice(dr.length).split("/")[0] : "root")
        : "target · next to the code";
      (docsByGroup[group] ??= []).push(item);
    }
  }
  // attach the per-task records to their task (same folder, same seq); the
  // order is the cycle's: proof, verdict, bugs, diff review
  const RECORD_ORDER = ["evidencias", "qa", "bugs", "codereview"];
  for (const t of tasks) {
    t.seq = taskSeq(t.path);
    t.docs = taskDocs.filter(d => d.where === t.where && d.seq != null && d.seq === t.seq)
      .sort((x, y) => RECORD_ORDER.indexOf(x.artifact) - RECORD_ORDER.indexOf(y.artifact));
  }
  // FOLDER-LEVEL records (no task number: `qa-report.md`, legacy `qa.md`,
  // `codereview.md`, `bugs.md`) belong to the whole task set — they ride on
  // the task GROUP's header, not on one task and not among the documents
  const folderDocs = {};   // where -> records
  const attached = new Set(tasks.flatMap(t => t.docs.map(d => d.path)));
  for (const d of taskDocs) if (!attached.has(d.path)) {
    if (d.seq == null && tasks.some(t => t.where === d.where)) {
      (folderDocs[d.where] ??= []).push(d);
      continue;
    }
    d.warning = (d.warning ? d.warning + " · " : "") +
      (d.seq == null ? "folder-level record in a folder with no tasks" : `numbered ${d.seq} but no task ${d.seq} beside it — orphan record`);
    (docsByGroup["target · next to the code"] ??= []).push(d);
  }
  for (const w of Object.keys(folderDocs))
    folderDocs[w].sort((x, y) => RECORD_ORDER.indexOf(x.artifact) - RECORD_ORDER.indexOf(y.artifact));

  const ORDER = ["product", "design", "decisions", "quality", "ops", "releases",
                 "standards", "workstreams", "root", "target · next to the code"];
  const docs = Object.keys(docsByGroup)
    .sort((a, b) => (ORDER.indexOf(a) + 99 * (ORDER.indexOf(a) < 0)) -
                    (ORDER.indexOf(b) + 99 * (ORDER.indexOf(b) < 0)))
    .map(g => ({ group: g, items: docsByGroup[g] }));

  const [possible, blocked] = possibleActions(estado, agents);
  // stage per action, so Flow groups by method stage (define → orchestrate →
  // confirm → observe → redefine) — the SDLC phases the README maps.
  const stageOf = (s) => { const m = String(s).match(/^([\w-]+)\.(\w+)/);
    return m ? (agents[m[1]]?.contract?.actions?.[m[2]]?.stage ?? null) : null; };

  const data = {
    project: inst?.project?.name ?? path.basename(root),
    language: inst?.language ?? "en",
    docsRoot: dr, generatedAt: new Date().toISOString().replace("T", " ").slice(0, 16),
    node: process.version, workstreams: wss, docs, tasks, folderDocs,
    possible: possible.sort().map(p => ({ label: p, stage: stageOf(p) })),
    blocked: blocked.sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0).map(([name, why]) => ({ name, why, stage: stageOf(name) })),
  };

  const here = path.dirname(fileURLToPath(import.meta.url));
  const tpl = fs.readFileSync(path.join(here, "report-template.html"), "utf-8");
  // < prevents a `</script>` inside a document from closing the JSON block
  const payload = JSON.stringify(data).replace(/</g, "\\u003c");
  const out = path.join(here, "report.html");
  // function replacement: a plain string here would interpret $&, $`, $' as
  // patterns — one shell snippet in a document body corrupted the JSON once.
  atomicWriteFileSync(out, tpl.replace('"__DOCOD_DATA__"', () => payload));
  console.log(`✓ report → ${path.relative(root, out)}`);
  console.log(`  open it in the browser: open ${path.relative(root, out)}`);
  console.log("  (static: reflects the state of NOW — regenerate after changes)");
  return 0;
}

function cmdDiagnosticReport(root) {
  // The SELLABLE surface of diagnostic mode. Same discipline as `report`: static,
  // self-contained, zero opinion of its own — it renders the `report:` data block
  // the tech-lead's consolidate_diagnostic already emitted (artifacts.yaml §
  // diagnostic, REPORT DATA CONTRACT). The template is dumb; the data is the work.
  const { inst } = loadModel(root);
  const dir = path.join(root, docsRoot(inst), "quality", "diagnostic");
  const files = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter(f => f.endsWith(".md") && !f.endsWith("-report.md")).map(f => path.join(dir, f))
    : [];
  if (!files.length)
    die(`✗ no diagnostic artifact in ${path.relative(root, dir)} — run /docod:diagnose first`);
  files.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)); // latest by dated {date}-{slug} name
  const dxFile = files[0];
  const [fm] = readFrontmatter(dxFile);
  const report = fm.report;
  if (!report || typeof report !== "object")
    die(`✗ ${path.relative(root, dxFile)} has no \`report:\` block — consolidate_diagnostic must emit the data contract (artifacts.yaml § diagnostic)`);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const tpl = fs.readFileSync(path.join(here, "diagnostic-template.html"), "utf-8");
  // < prevents a `</script>` inside any observed fragment from closing the block;
  // function replacement so $&, $`, $' in a fragment are not read as patterns.
  const payload = JSON.stringify(report).replace(/</g, "\\u003c");
  const out = dxFile.replace(/\.md$/, "-report.html");
  atomicWriteFileSync(out, tpl.replace("__DIAGNOSTIC_JSON__", () => payload));
  console.log(`✓ diagnostic report → ${path.relative(root, out)}`);
  console.log(`  open it in the browser: open ${path.relative(root, out)}`);
  console.log("  (static, self-contained, dated snapshot — pre-read, not pre-approved)");
  return 0;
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
  yload, ydump, fmClose, isFileSafe, isDirSafe, atomicWriteFileSync,
  sha16, sha256Text, sha256Body, readFrontmatter, writeFrontmatter,
  globq, loadModel, docsRoot, resolvePaths, findInstances, recordSeq, taskSeq,
  effectiveStatusFrom, effectiveStatus, loadWorkstreams, projectState, possibleActions,
  computeEnvelope, envelopeDiff, previousOf, buildApprovalRecord,
  defAt, idBlocks, provenanceCensus, dimensionCensus,
  markPrefixes, markRx, readingMarks, confirmationsFile, loadConfirmations, readingsState,
  withQueueLock, parseQueueOrDie, parseBandWhen, loadSnapshots, parseCli,
  cmdStatus, cmdStart, cmdApprove, cmdRebless, cmdObserve, cmdVerify,
  cmdReport, cmdDiagnosticReport, cmdWs, cmdQuestion, cmdConfirm, cmdWhere, main,
};

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]); }
  catch { return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]); }
}

if (isMainModule()) process.exit(main());
