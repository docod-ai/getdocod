import fs from "node:fs";
import path from "node:path";
import { yload, sha16 } from "./frontmatter.mjs";
import { docsRoot } from "./model.mjs";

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
export const MARK_KINDS = ["rule", "restricts", "interprets", "reading"];
export const RISKY_KINDS = new Set(["rule", "restricts", "interprets"]);

export function markPrefixes(selfKey, arts) {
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

export function markRx(selfKey, arts) {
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

export function readingMarks(body, selfKey, arts) {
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

export function confirmationsFile(root, inst, docPath) {
  // ONE writer, one file: the runtime. The agents' own decision logs are
  // written by the agents; a file two parties append to races (the queue
  // lost eight entries that way, 2026-08-14).
  const rel = path.relative(root, docPath).split(path.sep).join("/");
  const m = new RegExp("^" + docsRoot(inst).replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&") + "workstreams/([^/]+)/").exec(rel);
  return m ? path.join(root, docsRoot(inst), "workstreams", m[1], "decisions", "confirmations.yaml")
           : path.join(root, docsRoot(inst), "decisions", "log", "confirmations.yaml");
}

export function loadConfirmations(root, inst, docPath) {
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

export function readingsState(root, inst, docPath, body, selfKey, arts) {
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
