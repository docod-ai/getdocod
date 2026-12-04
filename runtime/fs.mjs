import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const die = (msg) => { console.error(msg); process.exit(1); };

export function isFileSafe(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function isDirSafe(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

export function atomicWriteFileSync(p, content) {
  // Follow symlinks to their real target so atomic rename never replaces a
  // symlink with a regular file (leaving the real target untouched), and
  // preserve the existing file's permission bits (e.g. 0o600 stays 0o600).
  let target = p;
  let mode = null;
  try {
    target = fs.realpathSync(p);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    try {
      if (fs.lstatSync(p).isSymbolicLink())
        target = path.resolve(path.dirname(p), fs.readlinkSync(p));
    } catch { /* brand-new regular file */ }
  }
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.docod-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(tmp, content, mode != null ? { mode } : undefined);
  if (mode != null) { try { fs.chmodSync(tmp, mode); } catch { } }
  try { fs.renameSync(tmp, target); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { } throw e; }
}

/* minimal home-grown glob: `*` within a segment and `**` for depth.
 * fs.globSync only exists from node 22 on — and node>=18.3 is the honest floor. */
export function globq(pattern) {
  const segs = pattern.split(path.sep).filter((s, i) => s !== "" || i === 0);
  const out = [];
  const segRx = (s) => new RegExp("^" + s.split("*").map(x => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*") + "$");
  const walk = (dir, i, depth) => {
    if (depth > 24) return;
    if (i === segs.length) { out.push(dir); return; }
    const seg = segs[i];
    if (seg === "") { walk(path.sep, i + 1, depth); return; }        // absolute root
    if (seg === "**") {
      walk(dir, i + 1, depth + 1);
      for (const e of readdirSafe(dir))
        if (e.isDirectory()) walk(path.join(dir, e.name), i, depth + 1);
      return;
    }
    if (seg.includes("*")) {
      const rx = segRx(seg);
      for (const e of readdirSafe(dir))
        if (rx.test(e.name)) walk(path.join(dir, e.name), i + 1, depth + 1);
      return;
    }
    const p = path.join(dir, seg);
    if (fs.existsSync(p)) walk(p, i + 1, depth + 1);
  };
  const readdirSafe = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
  if (pattern.startsWith(path.sep)) walk(path.sep, 1, 0);
  else walk(".", 0, 0);
  return out.sort();
}

export function withQueueLock(file, fn) {
  // O_EXCL lockfile: atomic on POSIX, zero-dep. Two WELL-BEHAVED concurrent
  // `question add` calls would otherwise race the id allocation (both read
  // max, both write EQ-05), and appendFileSync is not atomic for large
  // payloads. The lock closes both. A stale lock is NEVER removed
  // automatically — a guard does not guess an ambiguous state; it refuses
  // with the recipe.
  const lock = file + ".lock";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + 10_000;
  for (;;) {
    let fd = null;
    try { fd = fs.openSync(lock, "wx"); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      let age = null;
      try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; /* released between check and stat */ }
      if (age > 30_000)
        die(`✗ queue lock held for ${Math.round(age / 1000)}s: ${lock}\n  If no docod process is running, remove the lock file and retry.\n  (Never removed automatically — the lock may belong to a live writer.)`);
      if (Date.now() > deadline)
        die(`✗ queue lock busy after 10s: ${lock}\n  Another writer is active — retry. If this repeats with no docod process running, remove the lock file.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120); // sleep without spinning
      continue;
    }
    // `die` inside the critical section calls process.exit, which SKIPS
    // finally blocks — a refusal must not leave a stale lock behind (the
    // planted corrupted-queue test caught exactly that). The 'exit' event
    // still fires on process.exit, so the release rides there too.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { fs.closeSync(fd); } catch { }
      try { fs.unlinkSync(lock); } catch { }
    };
    process.once("exit", release);
    try { return fn(); }
    finally {
      release();
      process.removeListener("exit", release);
    }
  }
}
