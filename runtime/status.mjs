import fs from "node:fs";
import path from "node:path";
import { isFileSafe, isDirSafe, globq } from "./fs.mjs";
import { yload, readFrontmatter } from "./frontmatter.mjs";
import { loadModel, docsRoot, findInstances, loadWorkstreams, projectState, possibleActions, warnConfigGap } from "./model.mjs";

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

export { cmdStatus, cmdStart };
