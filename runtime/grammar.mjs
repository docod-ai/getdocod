// The id grammars the frd checks read. RF is the functional requirement; DIV
// carries its reverse FAMILY in the field (DIV-API-08, DIV-SEC-04 — a bare
// `DIV-\d` pattern, 1.26.0's, saw none of them and the ratification edge
// stayed silent on every real citation); RNF/NFR are the non-functional
// requirements two field projects number beside the RFs.
export const RF_PAT = String.raw`RF-\d{1,4}`;
export const DIV_PAT = String.raw`DIV(?:-[A-Z]{2,6})*-\d{1,4}`;
export const NFR_PAT = String.raw`(?:RNF|NFR)-\d{1,4}`;
// The criteria label, canonical and as the field translated it. The canonical
// one is method vocabulary; the translated one is READ so that a floor can say
// "translated" instead of "missing" — 57 requirements with scenarios were
// reported as having none because the label read `Critérios de aceite:`.
export const CRIT_CANON = /\*\*Acceptance criteria:\*\*/;
export const CRIT_TRANSLATED = /\*\*(Crit[ée]rios? de aceit[\p{L}]*|Criterios de aceptaci[óo]n)[:：]?\*\*/iu;

export function defAt(line, idPat, { cell = false } = {}) {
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

export function idBlocks(lines, idPat, opts = {}) {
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

export function provenanceCensus(body) {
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

export function dimensionCensus(body) {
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
