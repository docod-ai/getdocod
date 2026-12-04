import fs from "node:fs";
import path from "node:path";
import { isFileSafe } from "./fs.mjs";
import { fmClose, readFrontmatter } from "./frontmatter.mjs";
import { loadModel, findInstances } from "./model.mjs";
import { idBlocks } from "./grammar.mjs";
import { readingsState } from "./readings.mjs";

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

export { cmdWhere };
