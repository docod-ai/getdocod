import fs from "node:fs";
import path from "node:path";
import { die } from "./fs.mjs";
import { sha256Body, readFrontmatter, writeFrontmatter } from "./frontmatter.mjs";
import { loadModel, findInstances } from "./model.mjs";
import { computeEnvelope, envelopeDiff, buildApprovalRecord, repinDownstream } from "./approval.mjs";
import { provenanceCensus } from "./grammar.mjs";
import { readingsState } from "./readings.mjs";

function cmdApprove(root, arquivo, by, opt, correction = false) {
  const caminho = path.isAbsolute(arquivo) ? arquivo : path.join(root, arquivo);
  if (!fs.existsSync(caminho)) die(`✗ does not exist: ${arquivo}`);
  const [fm] = readFrontmatter(caminho);
  // DRAFT IS NOT APPROVED (1.22.3, the author's rule: "o que é draft agora
  // não se aprova, não executa"). method.yaml: draft = "incomplete, nobody
  // should depend on it" — the producer's own declaration. There is nothing
  // to approve: a complete document is delivered in `review` by its
  // producer (agent.yaml § write_order). 1.22.0–1.22.2 recorded such
  // approvals with from_status: draft; from here the door refuses, and the
  // human is pointed at the producer, never at the frontmatter.
  if ((fm.status || "draft") === "draft") {
    console.log("✗ this document is in `draft` — by the method's definition its producer left it INCOMPLETE" +
      (fm.draft_reason ? ` (draft_reason: ${String(fm.draft_reason).replace(/\s+/g, " ").slice(0, 80)})` : " (no draft_reason recorded)") + ".");
    console.log("  Draft is not approved and nothing downstream may depend on it. If the document IS complete, its");
    console.log("  producer delivers it in `review` (the producer's stamp, agent.yaml § write_order) — re-run the owner");
    console.log("  agent, or ask it to close the run. Do not hand-edit `status`: the stamp is the producer's record.");
    return 1;
  }
  // APPROVE WHAT WAS READ (1.28.0). The stamp hashes the file as it is at
  // the instant of the command — which is not necessarily the file the
  // approver read. Field case: an approve ran while an agent was still
  // writing the document; the record blessed text nobody had seen. With
  // --expect the approver names the content they read (`verify` prints the
  // hash; so does the previous approval) and the door refuses anything else.
  // Compare-and-set, the same reason the approval is a hash and not a click.
  const expect = opt("--expect");
  const want = expect == null ? null : String(expect).replace(/^sha256:/i, "").toLowerCase();
  if (want != null && !/^[0-9a-f]{8,64}$/.test(want))
    die("✗ --expect takes the content hash that was read (sha256:… — `docod.mjs verify <file>` prints it), at least 8 hex characters");
  // Checked HERE, before any work, and AGAIN on the very hash each door
  // writes into the record (the verifying agent's catch: the agent gate and
  // the census run between this check and the stamp, and the reason this flag
  // exists is an agent writing at the same time — a re-read hash that was
  // never compared would bless exactly the text the flag was passed to stop).
  const notExpected = (full) => {
    if (want == null) return false;
    const cur = full.slice("sha256:".length);
    if (cur.startsWith(want) || want.startsWith(cur)) return false;
    const prev = String(fm.approval?.content_hash ?? "").replace(/^sha256:/, "");
    console.log(`✗ NOT the content that was read: --expect sha256:${want.slice(0, 16)} and the file is now sha256:${cur}.`);
    if (prev && (prev.startsWith(want) || want.startsWith(prev)))
      console.log("  That is the hash of the approval being REPLACED — the version approved before the edit, not the one on disk. Nothing was stamped.");
    else
      console.log("  The document changed after it was read (an agent still writing, a late edit). Nothing was stamped.");
    console.log(`  Read it again — docod.mjs verify ${path.relative(root, caminho)} prints the current hash — and approve what you read.`);
    return true;
  };
  if (notExpected(sha256Body(caminho))) return 1;
  // agent gate before the human one, when it exists
  const { inst, arts } = loadModel(root);
  let selfKey = null, selfArt = null;
  for (const [k, a] of Object.entries(arts))
    if (findInstances(a, root, inst, "*").includes(caminho)) { selfKey = k; selfArt = a; break; }
  if (correction) {
    const rel = path.relative(root, caminho);
    const reason = opt("--reason");
    if (!reason || !reason.trim())
      die('✗ --correction requires --reason "<the factual fix and its evidence>" — a correction is RECORDED, never waved through');
    const ap = fm.approval;
    if (!ap?.content_hash) die("✗ --correction needs a prior approval — there is nothing to correct against");
    const h0 = sha256Body(caminho);
    if (notExpected(h0)) return 1;
    if (ap.content_hash === h0) die("✗ content is unchanged since the approval — nothing to correct");
    if (!ap.envelope)
      die("✗ this approval predates the envelope (1.19.0): the machine has no fingerprint to delimit the class.\n  Re-approve once through the full door; corrections become available from then on.");
    if (!selfArt) die("✗ unregistered artifact — the envelope contract belongs to registered artifacts; full ceremony applies");
    const cur = computeEnvelope(caminho, selfArt);
    const broken = envelopeDiff(ap.envelope, cur, selfArt);
    if (broken.length) {
      console.log("✗ NOT a correction — the machine delimits the class, never the author. Broken leg(s):");
      for (const b of broken) console.log(`  ✗ ${b}`);
      console.log("  The full ceremony applies:");
      console.log(`    docod.mjs approve ${rel} --by ${by} --impact <impact-file> | --no-impact "<why no radius>"`);
      return 1;
    }
    console.log(`ℹ correction confirmed INSIDE the envelope — structure, IDs, inputs and protected spine unchanged.`);
    console.log(`  Read the prose diff anyway (confirmation is yours, not the machine's): git log -p --since="${ap.at ?? ""}" -- ${rel}`);
    fm.status = "approved";
    delete fm.draft_reason;
    fm.approval = buildApprovalRecord(caminho, selfArt, {
      by, prevApproval: ap, hash: h0, envelope: cur,
      extra: { correction: true, correction_reason: reason.trim() },
    });
    writeFrontmatter(caminho, fm);
    console.log(`✓ corrected & re-approved by ${by} · ${h0} — recorded as CORRECTION (confirmed, not re-reviewed)`);
    repinDownstream(root, inst, arts, selfKey, ap.content_hash, h0);
    return 0;
  }
  const gates = ["system-design", "data-design", "api-contract", "infrastructure-design", "security-design", "slos"];
  const nomeBase = path.basename(caminho);
  for (const gk of gates)
    if (arts[gk] && nomeBase.startsWith(gk))
      console.log(`ℹ '${gk}' has an agent gate (design-review). The human approve confirms ON TOP of the verdict — confirm it exists and is newer than the last edit.`);
  // Re-approval of CHANGED content is the "touched a doc" moment — the ad-hoc
  // impact sweep happens exactly here when nothing demands the real one.
  // Mechanics, not posture: re-approving an amended artifact requires either
  // --impact <file> (the impact-analysis that mapped the radius) or
  // --no-impact "<reason>" (a recorded waiver). First approvals are untouched.
  const changed = fm.approval?.content_hash && fm.approval.content_hash !== sha256Body(caminho);
  if (changed) {
    const imp = opt("--impact"), noimp = opt("--no-impact");
    if (imp) {
      const ip = path.isAbsolute(imp) ? imp : path.join(root, imp);
      if (!fs.existsSync(ip)) die(`✗ --impact points at nothing: ${imp}`);
      fm.impact = path.relative(root, ip);
      delete fm.impact_waived;
    } else if (noimp && noimp.trim()) {
      fm.impact_waived = noimp.trim();
      delete fm.impact;
    } else {
      console.log("✗ this artifact was AMENDED after approval. Re-approving without mapping the radius");
      console.log("  is the ad-hoc sweep that misses stale downstream (it did, on record). Either:");
      console.log(`    docod.mjs approve ${path.relative(root, caminho)} --by ${by} --impact <impact-file>`);
      console.log(`    docod.mjs approve ${path.relative(root, caminho)} --by ${by} --no-impact "<why no radius>"`);
      console.log("  (cosmetic bulk changes have their own door: rebless)");
      return 1;
    }
  }
  // Re-approval visibility: approving content that CHANGED since the last
  // approval deserves eyes on the diff, not a rubber stamp. No forced reading
  // (a checkbox is theater); just make the unread visible and cheap to read.
  if (changed) {
    console.log(`ℹ content changed since the approval by ${fm.approval.by ?? "?"} on ${fm.approval.at ?? "?"}.`);
    console.log(`  See what changed before approving, e.g.: git log -p --since="${fm.approval.at ?? ""}" -- ${path.relative(root, caminho)}`);
  }
  // THE RATIFICATION MOMENT (1.26.0) — approving an FRD ratifies every
  // inference in it. The census verify prints is printed HERE too, because
  // this is where the human is being asked and the field showed the asking
  // never happened: 287 inferred criticalities, 92 invented numbers, 29
  // requirements with no origin, approved in one gate with nobody told.
  // Printed, never blocking: the machine counts, the human judges.
  if (selfKey === "frd") {
    const pc = provenanceCensus(readFrontmatter(caminho)[1]);
    if (pc.defs) {
      console.log(`ℹ you are ratifying ${pc.defs} requirement(s): ${pc.evidence} evidence · ${pc.decision} decision · ${pc.user} user-supplied · ${pc.inferred} INFERRED · ${pc.none.length} with NO origin` +
        (pc.none.length ? ` (${pc.none.slice(0, 6).join(", ")}${pc.none.length > 6 ? ", …" : ""})` : "") + ".");
      if (pc.inferred || pc.none.length)
        console.log("  An inferred requirement becomes YOUR decision at this stamp. Read those first; a number an agent chose is a target after you approve it.");
    }
  }
  // THE ATTENTION LIST (1.29.0). What this stamp is being asked to cover that
  // only a human can vouch for: the agent's readings nobody confirmed, and the
  // ones rewritten after their confirmation. Named by id, the risky kinds
  // first. Printed, never blocking — the same rule as the provenance census.
  if (selfKey) {
    const rs = readingsState(root, inst, caminho, readFrontmatter(caminho)[1], selfKey, arts);
    if (!rs.broken && rs.attention.length && selfArt?.lineage !== "snapshot") {
      console.log(`ℹ this document carries ${rs.attention.length} agent reading(s) you have not confirmed as written (${rs.rewritten.length} rewritten since you did, ${rs.pending.length} never): ${rs.attention.slice(0, 12).map(rs.tag).join(", ")}${rs.attention.length > 12 ? ", …" : ""}.`);
      console.log(`  The stamp makes them yours. To confirm them one by one first: docod.mjs confirm ${path.relative(root, caminho)} --marks <ids> --by ${by}`);
    }
  }
  const h = sha256Body(caminho);
  if (notExpected(h)) return 1;
  fm.status = "approved";
  delete fm.draft_reason;
  fm.approval = buildApprovalRecord(caminho, selfArt, { by, prevApproval: fm.approval, hash: h });
  writeFrontmatter(caminho, fm);
  console.log(`✓ approved by ${by} · ${h}`);
  console.log("  Validity is mechanical: edit the content and the approval invalidates itself.");
  return 0;
}

export { cmdApprove };
