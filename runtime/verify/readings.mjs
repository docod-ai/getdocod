import fs from "node:fs";
import path from "node:path";
import { isFileSafe, globq } from "../fs.mjs";
import { yload } from "../frontmatter.mjs";
import { resolvePaths } from "../model.mjs";
import { RISKY_KINDS, readingsState } from "../readings.mjs";

function checkReadings(ctx) {
  const { root, inst, arts, selfKey, selfArt, p, body0, oks, warns, fails } = ctx;
  // THE AGENT'S READINGS, COUNTED (1.29.0) — see readingMarks(). Derived on
  // every run from the document and the confirmations log; the paragraph a
  // field project rewrote on each of twenty-two rounds ("SD-A01 to SD-A124
  // are confirmed, the rewritten sentence of SD-A106 goes back…") is this
  // block, and nobody maintains it.
  if (!(selfKey && p.endsWith(".md"))) return;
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

function checkDecisionSources(ctx) {
  const { root, inst, arts, selfKey, p, body0, oks, warns } = ctx;
  // THE SOURCE A SENTENCE CITES EXISTS (1.29.0). The field closes a sentence
  // with the decisions-log key of the answer it rests on — (`frd-q04-persona`).
  // A key that no log holds is a source that does not exist: a typo, or an
  // answer that was never recorded. Checked only in parentheses (the source
  // position) and only when the document demonstrably uses the convention —
  // at least one cited key resolves — so a backticked slug that is a package
  // name never rings.
  if (!(selfKey && p.endsWith(".md") && arts["decisions"])) return;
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

function checkAbsoluteAbsence(ctx) {
  const { selfArt, p, body0, warns } = ctx;
  // ABSOLUTE-ABSENCE guard — a produced narrative that claims no rationale/decision
  // exists at all ("not one why", "no decision on file", "never recorded") over-reads
  // a metric: a zero in ONE census class is not absence of the concept. The field
  // flatten was "0 user-supplied / 0 decided → not one why was ever recorded" — false,
  // because legacy rationale lives in `external`, recorded not ratified (see agent.yaml
  // reverse_conventions.census). Flag it so the author confirms against the sibling
  // classes or qualifies it. Snapshot narratives only; what a machine can check, it checks.
  if (!(p.endsWith(".md") && selfArt?.lineage === "snapshot")) return;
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

export { checkReadings, checkDecisionSources, checkAbsoluteAbsence };
