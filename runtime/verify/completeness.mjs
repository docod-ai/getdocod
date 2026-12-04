import fs from "node:fs";
import path from "node:path";

function checkCompleteness(ctx) {
  const { root, selfKey, selfArt, p, fm, body0, oks, fails } = ctx;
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
}

export { checkCompleteness };
