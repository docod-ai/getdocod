import path from "node:path";
import { yload, sha256Text } from "../frontmatter.mjs";
import { findInstances, recordSeq, taskSeq } from "../model.mjs";

function checkCore(ctx) {
  const { root, inst, arts, statuses, agents, p, raw, fmEnd, oks, warns, fails } = ctx;
  let fm = {};
  if (p.endsWith(".yaml") || p.endsWith(".yml")) {
    try { yload(raw); oks.push("YAML parses"); } catch (e) { fails.push("YAML does not parse: " + String(e.message).split("\n")[0]); }
  } else if (raw.startsWith("---")) {
    if (fmEnd < 0) fails.push("frontmatter opened with '---' but never closed (missing closing '---' line)");
    else {
      try { fm = yload(raw.slice(3, fmEnd)) || {}; oks.push("frontmatter parses"); }
      catch (e) { fails.push("frontmatter does not parse: " + String(e.message).split("\n")[0]); }
    }
  } else fails.push("no frontmatter (--- block) at the top");
  ctx.fm = fm;

  // The valid set is READ from method.yaml's status machine, never retyped:
  // the retyped trio failed every `superseded` document (legal, terminal,
  // "kept for history") and would have failed `rejected` — the third
  // always-red alarm, and an alarm that always rings stops being an alarm.
  if (fm.status) {
    if (statuses.includes(fm.status)) oks.push(`status '${fm.status}' valid`);
    else fails.push(`status '${fm.status}' not in ${statuses.join("|")} (the machine in spec/method.yaml)`);
  }
  // Printed for every document that can be approved NOW: one in review, and
  // one approved and since edited (the re-approval — the common case, and the
  // one the first draft of this line forgot: the conductor is told to pass
  // --expect and had nowhere to read the hash from, except the stale one in
  // the approval record, which the door then rightly refused).
  if (fmEnd >= 0) {
    const hNow = sha256Text(raw);
    if (fm.status === "review")
      oks.push(`content hash ${hNow} — this is the version being read; \`approve --expect ${hNow}\` stamps exactly it and refuses anything written after`);
    else if (fm.status === "approved" && fm.approval?.content_hash && fm.approval.content_hash !== hNow)
      oks.push(`content hash ${hNow} — the AMENDED version being read (the approval on record is of ${fm.approval.content_hash}); \`approve --expect ${hNow}\` re-approves exactly it and refuses anything written after`);
  }
  if (fm.status === "approved") {
    if (!fm.approval?.content_hash) fails.push("approved without approval.content_hash");
    else if (fm.approval.content_hash !== sha256Text(raw)) fails.push("approval hash MISMATCH — content changed after the approve");
    else oks.push("approval hash matches the current content" +
      (fm.approval.correction ? ` — recorded as CORRECTION by ${fm.approval.by ?? "?"} on ${fm.approval.at ?? "?"} (confirmed inside the envelope, not re-reviewed; reason on record)` : ""));
  }
  let selfKey = null, selfArt = null;
  for (const [k, a] of Object.entries(arts))
    if (findInstances(a, root, inst, "*").includes(p)) { selfKey = k; selfArt = a; break; }
  ctx.selfKey = selfKey;
  ctx.selfArt = selfArt;
  if (selfKey) oks.push(`registered artifact: ${selfKey}` + (selfArt.lineage === "snapshot" ? " (snapshot — inputs are observed-at)" : ""));
  // PRODUCED BY (1.26.0) — the record names the action that wrote it,
  // stamped with `status` (agent.yaml § write_order). Field case: the author
  // could not tell whether a second QA pass had been `run_qa` again or
  // `revalidate` — the records looked the same, and the method's economy
  // (revalidate re-executes the bugs, run_qa redoes the plan) was invisible.
  // Read when present; legacy records without it are not warned.
  if (fm.produced_by != null) {
    const m = String(fm.produced_by).match(/^([a-z0-9-]+)\.([a-z0-9_]+)$/);
    const act = m ? agents?.[m[1]]?.contract?.actions?.[m[2]] : null;
    const writesSelf = act && selfKey && [].concat(act.writes?.artifact ?? []).includes(selfKey);
    if (!m) warns.push(`produced_by '${fm.produced_by}' does not parse — the grammar is <agent-key>.<action>, e.g. qa-executor.revalidate`);
    else if (!act) warns.push(`produced_by names ${fm.produced_by}, an action no registered agent declares — a record signed by nobody the registry knows`);
    else if (selfKey && !writesSelf) warns.push(`produced_by names ${fm.produced_by}, whose contract does not write '${selfKey}' — the record claims a producer that could not have produced it`);
    else oks.push(`produced by ${fm.produced_by}` + (selfKey ? ` (declared writer of ${selfKey})` : ""));
  }
  // PER-TASK RECORDS (1.22.1): evidencias, qa, bugs and codereview are
  // numbered with the TASK's seq — qa-0003.md is the qa OF 0003_task.md, the
  // convention evidencias always had ("Task: {seq}_task.md"). 1.22.0 misread
  // the author's numbering as review ROUNDS ("the newest counts") and would
  // have marked task 1's qa as history behind task 3's; corrected here. The
  // record without its task is an orphan: a number that claims a task that
  // does not exist beside it.
  if (selfKey && selfArt.per_task && selfKey !== "task") {
    const n = recordSeq(selfKey, p);
    if (n == null) oks.push(`${selfKey} with no task number — a FOLDER-LEVEL record (the verdict of the whole ${path.basename(path.dirname(p))} task set, not of one task)`);
    else {
      const taskArt = arts["task"];
      const mate = (taskArt ? findInstances(taskArt, root, inst, "*") : []).find(f => path.dirname(f) === path.dirname(p) && taskSeq(f) === n);
      if (mate) oks.push(`belongs to task ${n} — ${path.basename(mate)} is beside it`);
      else warns.push(`numbered ${n} but NO task ${n} beside it — an orphan record claiming a task that does not exist in this folder (renumbered task, or a number invented as a round)`);
    }
  }
}

export { checkCore };
