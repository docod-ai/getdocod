import fs from "node:fs";
import path from "node:path";
import { die, atomicWriteFileSync } from "./fs.mjs";
import { ydump } from "./frontmatter.mjs";
import { loadModel, wsRegistry, loadWorkstreams } from "./model.mjs";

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

export { cmdWs };
