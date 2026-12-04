import fs from "node:fs";
import path from "node:path";
import { die, atomicWriteFileSync, withQueueLock } from "./fs.mjs";
import { yload, ydump, readFrontmatter } from "./frontmatter.mjs";
import { loadModel, findInstances } from "./model.mjs";
import { RISKY_KINDS, readingsState } from "./readings.mjs";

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

export { cmdConfirm };
