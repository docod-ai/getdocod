import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { die, isFileSafe, atomicWriteFileSync } from "./fs.mjs";
import { yload, fmClose, sha256Text, readFrontmatter } from "./frontmatter.mjs";
import { loadModel, docsRoot, findInstances, recordSeq, taskSeq, effectiveStatusFrom, loadWorkstreams, possibleActions } from "./model.mjs";

const BUNDLE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

  const tpl = fs.readFileSync(path.join(BUNDLE_ROOT, "report-template.html"), "utf-8");
  // < prevents a `</script>` inside a document from closing the JSON block
  const payload = JSON.stringify(data).replace(/</g, "\\u003c");
  const out = path.join(BUNDLE_ROOT, "report.html");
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
  const tpl = fs.readFileSync(path.join(BUNDLE_ROOT, "diagnostic-template.html"), "utf-8");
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

export { cmdReport, cmdDiagnosticReport };
