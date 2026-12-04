import path from "node:path";
import { isFileSafe } from "../fs.mjs";
import { sha256Body, readFrontmatter } from "../frontmatter.mjs";
import { findInstances } from "../model.mjs";
import { RF_PAT, DIV_PAT, CRIT_CANON, CRIT_TRANSLATED, idBlocks, provenanceCensus, dimensionCensus } from "../grammar.mjs";

function checkTraceability(ctx) {
  const { selfKey, p, body0, oks, warns, fails } = ctx;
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
  if (!(selfKey === "system-design" && p.endsWith(".md"))) return;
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

function checkFrd(ctx) {
  const { root, inst, arts, selfKey, p, body0, oks, warns } = ctx;
  // THE SCENARIO FLOOR (1.21.0) — every RF carries at least one acceptance
  // criterion. A requirement with no scenario is acceptance nobody can check.
  // Warn, never fail at birth: legacy frds predate the label vocabulary, and
  // a false positive trains the user to skip the section. Same labels rule
  // as evals: `Acceptance criteria:` is method vocabulary; the content
  // beside it speaks the instance's language.
  if (!(selfKey === "frd" && p.endsWith(".md"))) return;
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

function checkEnforcementEdge(ctx) {
  const { root, inst, arts, fm, oks, fails } = ctx;
  // THE ENFORCEMENT EDGE (1.21.0) — the decision → check link, fourth member
  // of the declared-links family. An architectural rule recorded in an adr is
  // enforced, at best, by a reviewer's memory; the OPTIONAL frontmatter edge
  // `enforced_by: [EV-nn, ...]` names the evals case that holds the rule up,
  // and a DECLARED edge is a checked edge: pointing at nothing FAILS, and
  // pointing at a retired case FAILS too — a retired check enforces nothing,
  // and an unenforced rule wearing an edge is worse than one saying so. The
  // reverse direction (which decision a case serves) is the case's Origin:
  // line; the case's continuous run is the adapters' merge_gate point.
  if (fm.enforced_by == null) return;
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

function checkRefutationFloor(ctx) {
  const { selfKey, p, body0, oks, warns } = ctx;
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
  if (!(["design-review", "codereview", "qa"].includes(selfKey) && p.endsWith(".md"))) return;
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

function checkBenignPath(ctx) {
  const { root, inst, arts, selfKey, p, body0, oks, warns } = ctx;
  // THE BENIGN-PATH FLOOR (1.24.0) — the other half of the bounded
  // restriction, the half 1.23.0 left with nobody on the other side: the frd
  // declares `Restricts:` / `Keeps possible:`, task-extraction carries them,
  // and NOTHING verified the surviving side. A cross-artifact check, the
  // shape of the traceability invariant: every RF that declares `Restricts:`
  // in the frd(s) must have, in this test-plan, at least one case citing the
  // RF and carrying `Keeps possible:`. A detector verified only against the
  // actor it blocks ships broken and passes its own suite. Warn tier at birth.
  if (!(selfKey === "test-plan" && p.endsWith(".md"))) return;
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

export { checkTraceability, checkFrd, checkEnforcementEdge, checkRefutationFloor, checkBenignPath };
