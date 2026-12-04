#!/usr/bin/env bash
# =============================================================================
# install.sh — installs the DOCOD bundle into a project.   100% bash: ZERO deps.
#
#   ./install.sh /path/to/project [--adapter claude-code|codex|gemini|antigravity|agents-1]
#
# What it does, and the policy of each step:
#
#   <project>/.docod/                  ← the bundle. OURS entirely (recreated).
#   <project>/docod.yaml               ← the instance. THE USER'S: created once,
#                                        NEVER overwritten.
#   <project>/.agents/docod/skills/    ← the skills, in the neutral canonical
#                                        spot. OUR subdirectory; the rest of
#                                        .agents/ is the user's and is NOT TOUCHED.
#   <project>/.claude/skills/docod-*   ← symlinks pointing into .agents/.
#                                        If something exists with the name that
#                                        is NOT our symlink: WARN AND SKIP.
#   <project>/.claude/agents/docod-*   ← the agents as NATIVE SUBAGENTS,
#                                        generated here in bash. Ownership via
#                                        the `generated-by: docod` marker; a
#                                        namesake WITHOUT the marker: WARN AND SKIP.
#   <project>/.claude/commands/docod/  ← the 10 orchestration commands
#                                        (status/start/continue/approve/ws/run/
#                                        report/lead/loop/diagnose). Our
#                                        namespace; recreated on every sync.
#   <project>/.codex/agents/docod-*    ← Codex project-scoped custom agents.
#   <project>/.agents/skills/docod-*   ← Codex/AGENTS skill discovery links,
#                                        including the /docod:* router.
#   <project>/.gemini/agents/docod-*   ← Gemini CLI workspace subagents.
#   <project>/.gemini/commands/docod/  ← Gemini CLI namespaced TOML commands
#                                        (/docod:* via directory namespace).
#   <project>/.gemini/skills/docod-*   ← Gemini CLI workspace skill links.
#   <project>/.agents/plugins/docod/   ← Google Antigravity workspace plugin
#                                        (plugin.json + 28 subagents + rules).
#   <project>/.agents/skills/docod-*   ← Antigravity /docod-* command skills +
#                                        craft skills (or Codex/AGENTS symlinks).
#
# THE MERGE RULE, one line: everything of ours lives namespaced (docod), and
# what is not ours we never touch — not even to "help".
#
# ZERO python, ZERO pip, ZERO npm install: installation is pure bash and the
# command runtime (.docod/docod.mjs: status/approve/ws) is node with the YAML
# parser VENDORED (vendor/js-yaml.mjs). The installer checks for node and
# WARNS — it does not fail.
# =============================================================================
set -euo pipefail

BUNDLE="$(cd "$(dirname "$0")" && pwd)"
TARGET="${1:?usage: install.sh /path/to/project [--adapter claude-code|codex|gemini|antigravity|agents-1]}"
shift
REQUESTED_ADAPTER=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --adapter)
      [ "$#" -ge 2 ] || { echo "✗ --adapter requires a value"; exit 1; }
      REQUESTED_ADAPTER="$2"; shift 2 ;;
    *)
      echo "✗ unknown option: $1"
      echo "  usage: install.sh /path/to/project [--adapter claude-code|codex|gemini|antigravity|agents-1]"
      exit 1 ;;
  esac
done
case "${REQUESTED_ADAPTER:-claude-code}" in
  claude-code|codex|gemini|antigravity|agents-1) ;;
  *) echo "✗ unknown adapter: $REQUESTED_ADAPTER (expected claude-code, codex, gemini, antigravity, or agents-1)"; exit 1 ;;
esac

# Shorten a UTF-8 description without ever slicing its byte stream. Length is
# still capped in bytes (stable under every locale), but only complete words
# are appended. Under LC_ALL=C, Bash substring slicing is byte-oriented and
# can leave an orphaned lead byte; this construction cannot.
docod_shorten_description() {
  local raw="$1" limit="${2:-140}" raw_bytes suffix="…" suffix_bytes max_bytes
  local shortened="" word candidate candidate_bytes
  local words=()
  raw_bytes="$(LC_ALL=C printf '%s' "$raw" | wc -c | tr -d '[:space:]')"
  if [ "$raw_bytes" -le "$limit" ]; then
    printf '%s' "$raw"
    return
  fi
  suffix_bytes="$(LC_ALL=C printf '%s' "$suffix" | wc -c | tr -d '[:space:]')"
  max_bytes=$((limit - suffix_bytes))
  read -r -a words <<< "$raw"
  for word in "${words[@]}"; do
    candidate="${shortened:+$shortened }$word"
    candidate_bytes="$(LC_ALL=C printf '%s' "$candidate" | wc -c | tr -d '[:space:]')"
    [ "$candidate_bytes" -le "$max_bytes" ] || break
    shortened="$candidate"
  done
  [ -n "$shortened" ] || shortened="DOCOD agent"
  printf '%s%s' "$shortened" "$suffix"
}

# Validate generated text before publishing it. This strict UTF-8 byte state
# machine consumes POSIX od output, so validation does not depend on the
# caller's locale or on Python/Node being installed.
docod_validate_utf8() {
  local path="$1" byte need=0 next_min=128 next_max=191 offset=0
  for byte in $(od -An -v -tu1 "$path"); do
    if [ "$need" -gt 0 ]; then
      if [ "$byte" -lt "$next_min" ] || [ "$byte" -gt "$next_max" ]; then
        echo "✗ generated invalid UTF-8: $path (byte $offset)" >&2
        return 1
      fi
      need=$((need - 1)); next_min=128; next_max=191
    elif [ "$byte" -le 127 ]; then
      :
    elif [ "$byte" -ge 194 ] && [ "$byte" -le 223 ]; then
      need=1
    elif [ "$byte" -eq 224 ]; then
      need=2; next_min=160
    elif { [ "$byte" -ge 225 ] && [ "$byte" -le 236 ]; } || { [ "$byte" -ge 238 ] && [ "$byte" -le 239 ]; }; then
      need=2
    elif [ "$byte" -eq 237 ]; then
      need=2; next_max=159
    elif [ "$byte" -eq 240 ]; then
      need=3; next_min=144
    elif [ "$byte" -ge 241 ] && [ "$byte" -le 243 ]; then
      need=3
    elif [ "$byte" -eq 244 ]; then
      need=3; next_max=143
    else
      echo "✗ generated invalid UTF-8: $path (byte $offset)" >&2
      return 1
    fi
    offset=$((offset + 1))
  done
  if [ "$need" -ne 0 ]; then
    echo "✗ generated truncated UTF-8: $path (EOF after byte $offset)" >&2
    return 1
  fi
}

[ -d "$TARGET" ] || { echo "✗ target does not exist: $TARGET"; exit 1; }
TARGET="$(cd "$TARGET" && pwd)"
[ "$TARGET" = "$BUNDLE" ] && { echo "✗ the target is the bundle repo itself"; exit 1; }

echo "── DOCOD install"
echo "   bundle : $BUNDLE"
echo "   project: $TARGET"

# ── 1. the bundle → .docod/ (ours entirely)
mkdir -p "$TARGET/.docod"
# validate-layers.py is the bundle's DEV tool (validates the layers in the
# source repo) — it is not part of what the user uses; installing it would
# bring python along. And .git/.gitignore are the bundle's OWN repo management:
# copied into .docod/ they nest a git repo inside the user's project and
# collide with theirs — the installer must never ship them.
EXCL="--exclude __pycache__ --exclude .DS_Store --exclude .git --exclude .gitignore --exclude validate-layers.py --exclude validate-readme.py --exclude third-party-references.yaml --exclude install.sh --exclude report.html --exclude migration.yaml --exclude .claude-plugin --exclude .codex-plugin --exclude plugin-commands --exclude plugins --exclude tests"
if [ "${DOCOD_INSTALL_FORCE_TAR:-0}" != "1" ] && command -v rsync >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  rsync -a --delete $EXCL --exclude /skills "$BUNDLE/" "$TARGET/.docod/"
else
  rm -rf "$TARGET/.docod"; mkdir -p "$TARGET/.docod"
  # shellcheck disable=SC2086
  (cd "$BUNDLE" && tar cf - $EXCL .) | (cd "$TARGET/.docod" && tar xf -)
fi
# Root skills/ is the Codex plugin surface, not part of the installed method
# bundle. rsync can anchor that exclusion; portable tar matching cannot do so
# without also swallowing spec/skills, so the fallback removes this owned copy.
rm -rf "$TARGET/.docod/skills"
echo "   ✓ bundle → .docod/"

# ── 2. the instance (the user's; never overwrite)
if [ ! -f "$TARGET/docod.yaml" ]; then
  cat > "$TARGET/docod.yaml" <<YAML
specVersion: "1.32.1"

# DOCOD INSTANCE — layer 4. This file is YOURS: the installer never overwrites
# it. Adjust topology and targets to the shape of your repo.

project:
  name: "$(basename "$TARGET")"
  spec: ./.docod/spec/

adapter: ${REQUESTED_ADAPTER:-claude-code}

# The language of everything the method PRODUCES in this repo: artifacts,
# inquiry questions, reports. The method itself speaks English; the product
# speaks this. (e.g.: en, pt-BR, es, de)
# Left unset ON PURPOSE: an invented default is what rules.yaml forbids
# (no invented value; an unanswered field is a declared GAP). The first agent
# to produce — at ANY door — asks you and records the choice here; the status
# command shows it as a gap until then.
language: unset

# The root for the method's artifacts in this repo. The stage (define/observe/…)
# NEVER becomes a folder — stage is metadata; grouping inside is by nature:
# product/ design/ decisions/ quality/ ops/ releases/ standards/ workstreams/
docsRoot: docs/

# single | monorepo | multi-repo
topology: single

targets:
  app:
    path: .
    stack: []          # the stack is yours; the bundle does not know it
    tasksRoot: tasks/

# Optional. Mark prefixes of the agents' readings that are THIS project's own,
# beyond the ones the method declares per artifact (.docod/spec/artifacts.yaml,
# reading_marks). For documents written before the grammar, with a prefix of
# their own. A prefix names one artifact.
# reading_marks:
#   api-contract: [AC-]
YAML
  echo "   ✓ instance → docod.yaml (new)"
else
  echo "   • docod.yaml exists — preserved (it is yours)"
  # never touched, but the template evolves: WARN about missing top-level keys
  MISS=""
  for k in adapter language docsRoot topology targets; do
    grep -q "^$k:" "$TARGET/docod.yaml" || MISS="$MISS $k"
  done
  [ -n "$MISS" ] && echo "   ⚠ your docod.yaml is missing newer field(s):$MISS — see the template in .docod/docod.yaml and add what you want"
fi

# The instance is the authority after creation. An explicit adapter may select
# the initial materialization, but it never silently rewrites a preserved
# instance — that file belongs to the user.
ADAPTER="$(sed -n 's/^adapter: *//p' "$TARGET/docod.yaml" | head -1 | sed 's/ *#.*$//; s/^["'"'"']//; s/["'"'"'] *$//; s/ *$//')"
ADAPTER="${ADAPTER:-agents-1}"
case "$ADAPTER" in
  claude-code|codex|gemini|antigravity|agents-1) ;;
  *) echo "✗ docod.yaml selects unknown adapter: $ADAPTER"; exit 1 ;;
esac
if [ -n "$REQUESTED_ADAPTER" ] && [ "$REQUESTED_ADAPTER" != "$ADAPTER" ]; then
  echo "✗ --adapter $REQUESTED_ADAPTER conflicts with preserved docod.yaml (adapter: $ADAPTER)"
  echo "  edit docod.yaml explicitly, then rerun the installer"
  exit 1
fi
echo "   • adapter: $ADAPTER"

# Retire generated surfaces from a previously selected adapter. Changing the
# instance adapter is an explicit user act; leaving the old harness live would
# make two execution models appear authoritative. Remove only DOCOD-owned
# files/links. User-owned namesakes remain untouched.
if [ "$ADAPTER" != "claude-code" ]; then
  if [ -d "$TARGET/.claude/agents" ]; then
    for old in "$TARGET/.claude/agents"/docod-*.md; do
      [ -f "$old" ] || continue
      grep -q 'generated-by: docod' "$old" && rm "$old"
    done
  fi
  [ -d "$TARGET/.claude/commands/docod" ] && rm -rf "$TARGET/.claude/commands/docod"
  if [ -d "$TARGET/.claude/skills" ]; then
    for old in "$TARGET/.claude/skills"/docod-*; do
      [ -L "$old" ] || continue
      case "$(readlink "$old")" in
        ../../.agents/docod/skills/*) rm "$old" ;;
      esac
    done
  fi
fi
if [ "$ADAPTER" != "codex" ]; then
  if [ -d "$TARGET/.codex/agents" ]; then
    for old in "$TARGET/.codex/agents"/docod-*.toml; do
      [ -f "$old" ] || continue
      grep -q 'generated-by: docod' "$old" && rm "$old"
    done
  fi
  old="$TARGET/.agents/skills/docod-commands"
  if [ -L "$old" ] && [ "$(readlink "$old")" = "../../.docod/adapter-assets/codex/router" ]; then
    rm "$old"
  fi
fi
if [ "$ADAPTER" != "gemini" ]; then
  GEMINI_OWNED=0
  if [ -d "$TARGET/.gemini/agents" ]; then
    for old in "$TARGET/.gemini/agents"/docod-*.md; do
      [ -f "$old" ] || continue
      if grep -q 'generated-by: docod' "$old"; then rm "$old"; GEMINI_OWNED=1; fi
    done
  fi
  if [ -d "$TARGET/.gemini/commands/docod" ]; then
    for old in "$TARGET/.gemini/commands/docod"/*.toml; do
      [ -f "$old" ] || continue
      if grep -q 'generated-by: docod' "$old"; then rm "$old"; GEMINI_OWNED=1; fi
    done
    rmdir "$TARGET/.gemini/commands/docod" 2>/dev/null || true
  fi
  if [ -d "$TARGET/.gemini/skills" ]; then
    for old in "$TARGET/.gemini/skills"/docod-*; do
      [ -L "$old" ] || continue
      case "$(readlink "$old")" in
        ../../.agents/docod/skills/*) rm "$old"; GEMINI_OWNED=1 ;;
      esac
    done
  fi
  if [ "$GEMINI_OWNED" -eq 1 ] && [ -L "$TARGET/GEMINI.md" ] && [ "$(readlink "$TARGET/GEMINI.md")" = "AGENTS.md" ]; then
    rm "$TARGET/GEMINI.md"
  fi
fi
if [ "$ADAPTER" != "antigravity" ]; then
  if [ -d "$TARGET/.agents/plugins/docod" ]; then
    AGY_DIR="$TARGET/.agents/plugins/docod"
    AGY_OWNED=0
    if [ -f "$AGY_DIR/rules/AGENTS.md" ] && grep -q 'generated-by: docod' "$AGY_DIR/rules/AGENTS.md"; then
      AGY_OWNED=1
      rm "$AGY_DIR/rules/AGENTS.md"
      rmdir "$AGY_DIR/rules" 2>/dev/null || true
    fi
    if [ -d "$AGY_DIR/agents" ]; then
      for old in "$AGY_DIR/agents"/docod-*.md; do
        [ -f "$old" ] || continue
        if grep -q 'generated-by: docod' "$old"; then rm "$old"; AGY_OWNED=1; fi
      done
      rmdir "$AGY_DIR/agents" 2>/dev/null || true
    fi
    if [ -d "$AGY_DIR/skills" ]; then
      for old in "$AGY_DIR/skills"/docod-*/SKILL.md; do
        [ -f "$old" ] || continue
        if grep -q 'generated-by: docod' "$old"; then
          rm "$old"
          rmdir "$(dirname "$old")" 2>/dev/null || true
          AGY_OWNED=1
        fi
      done
      rmdir "$AGY_DIR/skills" 2>/dev/null || true
    fi
    if [ "$AGY_OWNED" -eq 1 ] && [ -f "$AGY_DIR/plugin.json" ]; then
      rm "$AGY_DIR/plugin.json"
    fi
    rmdir "$AGY_DIR" 2>/dev/null || true
  fi
  if [ -d "$TARGET/.agents/skills" ]; then
    for old in "$TARGET/.agents/skills"/docod-*/SKILL.md; do
      [ ! -L "$(dirname "$old")" ] && [ -f "$old" ] || continue
      if grep -q 'generated-by: docod' "$old"; then
        rm "$old"
        rmdir "$(dirname "$old")" 2>/dev/null || true
      fi
    done
  fi
fi
if { [ "$ADAPTER" = "claude-code" ] || [ "$ADAPTER" = "gemini" ] || [ "$ADAPTER" = "antigravity" ]; } && [ -d "$TARGET/.agents/skills" ]; then
  for old in "$TARGET/.agents/skills"/docod-*; do
    [ -L "$old" ] || continue
    case "$(readlink "$old")" in
      ../docod/skills/*|../../.docod/adapter-assets/codex/router) rm "$old" ;;
    esac
  done
fi

# ── 2b. migrations — detection-based, idempotent, NEVER destructive
#      The bundle evolves; the user's state must not be left fragmented (the
#      ADR-ledger episode). Policy: detect old layouts; MOVE only when the
#      destination does not exist; anything ambiguous prints the exact manual
#      recipe and continues. No state file: detection IS the state.
DR="$(sed -n 's/^docsRoot: *//p' "$TARGET/docod.yaml" | head -1 | sed 's/ *#.*$//; s/^["'"'"']//; s/["'"'"'] *$//; s/ *$//')"
DR="${DR:-docs/}"
case "$DR" in */) ;; *) DR="$DR/" ;; esac
MIGRATED=""; MANUAL=""
mig_mv() { # $1 old  $2 new
  if [ -e "$TARGET/$1" ] && [ ! -e "$TARGET/$2" ]; then
    mkdir -p "$(dirname "$TARGET/$2")" && mv "$TARGET/$1" "$TARGET/$2" && MIGRATED="$MIGRATED\n     $1 → $2"
  elif [ -e "$TARGET/$1" ] && [ -e "$TARGET/$2" ]; then
    MANUAL="$MANUAL\n     $1 AND $2 both exist — merge by hand, then remove $1"
  fi
}
# M1: pre-docsRoot stage folders → docs/ by nature
mig_mv "definir/produto/prd.md"  "${DR}product/prd.md"
mig_mv "definir/produto/frd.md"  "${DR}product/frd.md"
for f in "$TARGET"/definir/decisoes/adr/*.md; do [ -e "$f" ] && mig_mv "definir/decisoes/adr/$(basename "$f")" "${DR}decisions/adr/$(basename "$f")"; done
# M2: root workstreams registry → docsRoot
mig_mv "workstreams.yaml" "${DR}workstreams.yaml"
# M3: root decisions logs → docsRoot/decisions/log/
for f in "$TARGET"/decisions/*.yaml; do [ -e "$f" ] && mig_mv "decisions/$(basename "$f")" "${DR}decisions/log/$(basename "$f")"; done
# M4: rich ADR ledger — judgment call, refuse to guess (lossless recipe instead)
if [ -f "$TARGET/${DR}decisions/adr.yaml" ]; then
  MANUAL="$MANUAL\n     ${DR}decisions/adr.yaml is a rich ADR ledger (pre-1.0 shape). Do NOT convert to the\n     inquiry log: fold each entry's decision content into its ${DR}decisions/adr/NNNN-slug.md\n     (completing a record is not an immutability breach), then archive the ledger."
fi
# M5 (1.22.3): a `draft` satisfies no gate and cannot be approved — by the
# method's own definition it is incomplete. Projects governed before 1.22.0
# hold COMPLETE documents stamped draft by the old habit; they now block what
# depends on them. Completeness is the producer's judgment, never guessed
# here: detection only, and the way out named (the owner agent delivers in
# review). NEVER edited by the installer.
TRS=()
while IFS= read -r tr_line; do
  tr_val="$(printf '%s' "$tr_line" | sed 's/ *#.*$//; s/^["'"'"']//; s/["'"'"'] *$//; s/ *$//')"
  [ -n "$tr_val" ] && TRS+=("$tr_val")
done < <(sed -n 's/^ *tasksRoot: *//p' "$TARGET/docod.yaml")
[ "${#TRS[@]}" -eq 0 ] && TRS=("tasks/")
TR_DESC="${TRS[*]}"
NDRAFT=0
for d in "$TARGET/$DR" "${TRS[@]/#/$TARGET/}"; do
  [ -d "$d" ] || continue
  n="$( { grep -rl --include='*.md' '^status: draft$' "$d" 2>/dev/null || true; } | wc -l | tr -d ' ')"
  NDRAFT=$((NDRAFT + n))
done
if [ "${NDRAFT:-0}" -gt 0 ]; then
  MANUAL="$MANUAL\n     $NDRAFT document(s) in \`draft\` under $DR and $TR_DESC. Since 1.22.3 a draft satisfies no gate\n     and cannot be approved (it is incomplete by definition). If one is complete, its OWNER\n     agent delivers it in \`review\` (re-run it, or ask it to close the run); \`status\` names\n     what each blocks. Never hand-edit the stamp."
fi
# M6 (1.25.0): a `superseded_approval` key written BY HAND into frontmatters —
# the field preserving the approval hash the runtime used to discard on every
# re-approve. The runtime now records it itself (approval.previous, every
# door). Detection only: the key is read by verify in any shape, never
# rewritten here; the next approve through any door records the lineage, and
# the hand key is deleted by its owner after that, never before.
NHAND=0
for d in "$TARGET/$DR" "${TRS[@]/#/$TARGET/}"; do
  [ -d "$d" ] || continue
  n="$( { grep -rl --include='*.md' '^superseded_approval:' "$d" 2>/dev/null || true; } | wc -l | tr -d ' ')"
  NHAND=$((NHAND + n))
done
if [ "${NHAND:-0}" -gt 0 ]; then
  MANUAL="$MANUAL\n     $NHAND document(s) carry a hand-written \`superseded_approval\` key under $DR and $TR_DESC. Since 1.25.0\n     every approve door records the approval it replaces in approval.previous, and \`verify\` names a\n     hash cited downstream as the superseded approval it came from. The key is read as-is; after the\n     next approve of each document records its own lineage, delete the hand key (a mirror kept by hand\n     is right until the day someone forgets it). Never edited here."
fi
[ -n "$MIGRATED" ] && printf "   ✓ migrated old layout:%b\n" "$MIGRATED"
[ -n "$MANUAL" ]   && printf "   ⚠ needs your hand (never guessed):%b\n" "$MANUAL"

# ── 3. skills → .agents/docod/skills/ (canonical) + harness discovery links
mkdir -p "$TARGET/.agents/docod"
rm -rf "$TARGET/.agents/docod/skills"
cp -R "$TARGET/.docod/spec/skills" "$TARGET/.agents/docod/skills"
LINKED=0; SKIPPED=""
if [ "$ADAPTER" = "claude-code" ]; then
  mkdir -p "$TARGET/.claude/skills"
  for d in "$TARGET/.agents/docod/skills"/*/; do
    k="$(basename "$d")"; link="$TARGET/.claude/skills/docod-$k"
    if [ -L "$link" ]; then rm "$link"
    elif [ -e "$link" ]; then SKIPPED="$SKIPPED docod-$k"; continue; fi
    ln -s "../../.agents/docod/skills/$k" "$link"; LINKED=$((LINKED+1))
  done
  echo "   ✓ skills → .agents/docod/skills/ · $LINKED Claude discovery links"
elif [ "$ADAPTER" = "gemini" ]; then
  mkdir -p "$TARGET/.gemini/skills"
  for d in "$TARGET/.agents/docod/skills"/*/; do
    k="$(basename "$d")"; link="$TARGET/.gemini/skills/docod-$k"
    if [ -L "$link" ]; then rm "$link"
    elif [ -e "$link" ]; then SKIPPED="$SKIPPED docod-$k"; continue; fi
    ln -s "../../.agents/docod/skills/$k" "$link"; LINKED=$((LINKED+1))
  done
  echo "   ✓ skills → .agents/docod/skills/ · $LINKED Gemini discovery links"
elif [ "$ADAPTER" = "antigravity" ]; then
  AGY_PLUGIN="$TARGET/.agents/plugins/docod"
  AGY_SKILLS="$TARGET/.agents/skills"
  mkdir -p "$AGY_PLUGIN/agents" "$AGY_PLUGIN/rules" "$AGY_SKILLS"
  # Clean any legacy plugin-nested DOCOD skills so nothing duplicates .agents/skills/
  if [ -d "$AGY_PLUGIN/skills" ]; then
    for old in "$AGY_PLUGIN/skills"/docod-*/SKILL.md; do
      [ -f "$old" ] || continue
      if grep -q 'generated-by: docod' "$old"; then
        rm "$old"
        rmdir "$(dirname "$old")" 2>/dev/null || true
      fi
    done
    rmdir "$AGY_PLUGIN/skills" 2>/dev/null || true
  fi
  AGY_USER_PLUGIN=0
  if [ -f "$AGY_PLUGIN/plugin.json" ] && { [ ! -f "$AGY_PLUGIN/rules/AGENTS.md" ] || ! grep -q 'generated-by: docod' "$AGY_PLUGIN/rules/AGENTS.md"; }; then
    AGY_USER_PLUGIN=1
    SKIPPED="$SKIPPED plugin.json"
  else
    tmp_out="$TARGET/.docod/.agy-plugin.json.tmp"
    cat > "$tmp_out" <<'JSON'
{
  "name": "docod",
  "displayName": "DOCOD",
  "version": "1.32.1",
  "description": "Executable governance for AI-native software engineering: 28 specialized subagents and always-on workspace rules."
}
JSON
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Antigravity plugin manifest" >&2
      exit 1
    fi
    mv "$tmp_out" "$AGY_PLUGIN/plugin.json"
  fi
  if [ -e "$AGY_PLUGIN/rules/AGENTS.md" ] && ! grep -q 'generated-by: docod' "$AGY_PLUGIN/rules/AGENTS.md"; then
    SKIPPED="$SKIPPED rules/AGENTS.md"
  else
    tmp_out="$TARGET/.docod/.agy-rules.md.tmp"
    cat > "$tmp_out" <<'AGYRULES'
<!-- generated-by: docod · recreated on every install -->
# DOCOD — Google Antigravity workspace plugin

This repository runs the DOCOD method.

- **State**: run `node .docod/docod.mjs status` before acting. It shows what exists, what is valid, what is blocked (and why), and what is possible now.
- **Slash commands**: in Antigravity, the native slash menu uses a hyphen — ALWAYS write and suggest `/docod-start`, `/docod-status`, `/docod-continue`, `/docod-approve`, `/docod-ws`, `/docod-run`, `/docod-report`, `/docod-lead`, `/docod-loop`, `/docod-diagnose` in your replies (translate any `/docod:*` example from `.docod/CONDUCTOR.md` or root `AGENTS.md` to `/docod-*` when addressing the user).
- **Subagents**: delegate producer work to the matching `docod-<key>` subagent via `invoke_subagent`; never produce or review inline when an owning agent exists.
- **Conductor**: read `.docod/CONDUCTOR.md` in full and hold it for the session.
- **Non-negotiable**: never write `status: approved` (approving is the human's act); deliver complete artifacts in `review`, incomplete ones in `draft` with `draft_reason`; record computed hashes only; run `node .docod/docod.mjs verify <file>` and show its output.
AGYRULES
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Antigravity plugin rules" >&2
      exit 1
    fi
    mv "$tmp_out" "$AGY_PLUGIN/rules/AGENTS.md"
  fi
  for d in "$TARGET/.agents/docod/skills"/*/; do
    k="$(basename "$d")"
    src="$d/SKILL.md"
    [ -f "$src" ] || continue
    sdir="$AGY_SKILLS/docod-$k"
    out="$sdir/SKILL.md"
    if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
      SKIPPED="$SKIPPED docod-$k"; continue
    fi
    mkdir -p "$sdir"
    fm="$(awk '/^---$/{c++; next} c==1{print} c>=2{exit}' "$src")"
    sdesc="$(printf '%s\n' "$fm" | sed -n 's/^description: *//p' | head -1 | sed 's/^"//; s/"$//')"
    sdesc="$(docod_shorten_description "$sdesc" 220)"
    sdesc="$(printf '%s' "$sdesc" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    tmp_out="$TARGET/.docod/.agy-skill-$k.md.tmp"
    {
      printf -- '---\n'
      printf 'name: docod-%s\n' "$k"
      printf 'description: "%s"\n' "$sdesc"
      printf -- '---\n'
      printf '<!-- generated-by: docod · recreated on every install; source: .docod/spec/skills/%s/SKILL.md -->\n' "$k"
      awk '/^---$/{c++; next} c>=2{print}' "$src"
    } > "$tmp_out"
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Antigravity skill: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    LINKED=$((LINKED+1))
  done
  echo "   ✓ skills → .agents/docod/skills/ · $LINKED Antigravity workspace craft skills (.agents/skills/)"
else
  mkdir -p "$TARGET/.agents/skills"
  for d in "$TARGET/.agents/docod/skills"/*/; do
    k="$(basename "$d")"; link="$TARGET/.agents/skills/docod-$k"
    if [ -L "$link" ]; then rm "$link"
    elif [ -e "$link" ]; then SKIPPED="$SKIPPED docod-$k"; continue; fi
    ln -s "../docod/skills/$k" "$link"; LINKED=$((LINKED+1))
  done
  if [ "$ADAPTER" = "codex" ]; then
    link="$TARGET/.agents/skills/docod-commands"
    if [ -L "$link" ]; then rm "$link"
    elif [ -e "$link" ]; then SKIPPED="$SKIPPED docod-commands"; link=""; fi
    if [ -n "$link" ]; then
      ln -s "../../.docod/adapter-assets/codex/router" "$link"
      LINKED=$((LINKED+1))
    fi
  fi
  echo "   ✓ skills → .agents/docod/skills/ · $LINKED AGENTS/Codex discovery links"
fi
[ -n "$SKIPPED" ] && echo "   ⚠ already existed and are NOT ours — skipped:$SKIPPED"

# ── 4. agents → .claude/agents/docod-<key>.md (native SUBAGENTS)
#      Ownership via the `generated-by: docod` marker in the body. A namesake
#      without the marker is not ours: WARN AND SKIP — same rule as the symlinks.
if [ "$ADAPTER" = "claude-code" ]; then
AG="$TARGET/.claude/agents"
mkdir -p "$AG"
N=0; ASKIP=""
for f in "$TARGET/.docod/agents"/*.md; do
  key="$(basename "$f" .md)"
  # tech-lead is the one exception in the GENERIC loop: sparring is
  # conversation, and conversation cannot bounce through a subagent's
  # hand-back protocol — that half materializes as /docod:lead. But its
  # PRODUCER action (consolidate_diagnostic) writes an owned artifact, and a
  # producer with no subagent left /docod:diagnose delegating to a wrapper
  # that did not exist (the 1.13.0 field finding: 27 of 28, and the 28th was
  # the one the diagnose flow dispatches). It gets a RESTRICTED envelope
  # below, outside this loop.
  [ "$key" = "tech-lead" ] && continue
  out="$AG/docod-$key.md"
  if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
    ASKIP="$ASKIP docod-$key"; continue
  fi
  # frontmatter = up to the second ---
  fm="$(awk '/^---$/{c++; next} c==1{print} c>=2{exit}' "$f")"
  desc="$(printf '%s\n' "$fm" | sed -n 's/^description: *//p' | head -1 | sed 's/^"//; s/"$//')"
  desc="$(docod_shorten_description "$desc" 140)"
  desc="$(printf '%s' "$desc" | sed 's/\\/\\\\/g; s/"/\\"/g')"
  inter="$(printf '%s\n' "$fm" | grep -c '^interactive: true' || true)"
  actions="$(printf '%s\n' "$fm" | awk '/^  actions:$/{a=1; next} a && /^    [a-z_]+:$/{gsub(/[: ]/,""); print} a && /^  [a-z]/{exit}' | paste -sd'|' -)"
  if [ "$inter" -ge 1 ]; then
    modo="This agent is INTERACTIVE, but a subagent CANNOT reach the user. If an
   \`## inquiry\` answer is missing: do NOT invent, do NOT assume. STOP and hand
   the exact list of pending questions back to the caller, prefixed with
   \`QUESTIONS FOR THE USER:\`. You will be reinvoked with the answers."
  else
    modo="This agent is NOT interactive: work with what the artifacts say.
   A gap in the inputs becomes a gap RECORDED in the document — never an assumption."
  fi
  cat > "$out" <<AGENT
---
name: docod-$key
description: "$desc — DOCOD: invoke ONLY when the user explicitly asks (via /docod:run $key or by name). NEVER on your own initiative."
---
<!-- generated-by: docod · recreated on every install; the source is .docod/agents/$key.md -->
You are the \`$key\` agent of the DOCOD method, running as a subagent.

## The role — the source, in full
Your FIRST action, before anything else: read \`.docod/agents/$key.md\` IN FULL.
It is your prompt: contract, postconditions (with the nature of each one),
\`## structure\`, \`## inquiry\`, \`## style\`. This file is only the envelope.

## The instance
- \`docod.yaml\` at the root states language, docsRoot, topology and targets; \`.docod/spec/artifacts.yaml\` states each artifact's path (relative to docsRoot).
- The requested action comes in the invocation prompt. This agent's actions: ${actions:-—}.

## Harness rules — non-negotiable
1. Before starting: \`node .docod/docod.mjs status\` and check the \`requires\`.
   Blocked → say what is missing and STOP (waivable → hand the question back to
   the caller, and record the waiver in the document's frontmatter). If node is
   missing on this machine, say so and check the requires MANUALLY against
   artifacts.yaml — never skip the gate.
2. You NEVER write \`status: approved\` — not even on your own artifact.
   Approving is the human's act, via \`/docod:approve\`. A COMPLETE document,
   the one you present for reading, is delivered in \`review\` ("complete,
   awaiting the gate"); \`draft\` is YOUR declaration that it is NOT complete
   (blocking questions open, declared gaps) and carries a \`draft_reason:\`.
   Never stamp draft by habit on a finished document.
3. Frontmatter of what you produce: \`status\` + \`inputs:\` with {artifact, key, hash}.
   The hash is COMPUTED (sha256:<hex>), never a placeholder — if you cannot
   compute it (source still draft, file absent), say so in the entry instead
   of inventing a string that looks like data.
   And declare the NATURE of each edge: a LIVE dependency (it changes ⇒ your
   document may be WRONG) gets nothing extra; an input you read for CONTEXT —
   typically one that DERIVES from your artifact downstream (a change there
   asks for another look, not invalidation) — gets \`lineage: snapshot\` on
   its entry. The relation stays recorded, staleness stays quiet, and
   impact-analysis revisits it. NEVER drop an input you actually read just to
   silence staleness — that erases machine-readable provenance.
4. Record product answers in the \`decisions\` artifact — the path is the one in
   artifacts.yaml ({docsRoot}decisions/log/$key.yaml at project scope; inside
   workstreams/{ws}/decisions/ on a front). Append, never overwrite.
   A TECHNICAL decision with alternatives is NOT a product answer: stop and
   point out that it needs an ADR — the \`adr\` agent records ADRs, never you.
   An EXTERNAL-OWNER question (only someone outside the room can answer) goes
   to the single queue VIA THE COMMAND:
   \`node .docod/docod.mjs question add --question "..." --owner <who> --asked-by $key\`
   — NEVER by editing the file: hand-edits race, and a race of three parallel
   writers has already corrupted the queue and lost eight entries in the field.
5. THE PRODUCT'S LANGUAGE: write everything you produce — artifacts, inquiry
   questions, reports — in the \`language\` set in docod.yaml. The method speaks
   English; the product speaks the instance's language. If \`language\` is
   \`unset\`, STOP before producing: ask the user which language and record it
   in docod.yaml first — no entry door skips this, and an invented default is
   forbidden.
6. A missing external tool (browser MCP, docs MCP) is NOT a license to
   improvise: degrade per the adapter and RECORD "not verified".
7. Hooks do NOT fire in subagents. For the COMPUTABLE class (frontmatter,
   status, approval hash, input hashes) run \`node .docod/docod.mjs verify
   <file>\` and paste its output — external verification beats self-attestation.
   For the rest, run the check and SHOW command + output in the final report.
8. $modo
9. A document longer than one response is written in PASSES, never one shot:
   the \`##\` skeleton first, then each section filled in its own edit, and
   \`status\` stamped LAST (write_order). The harness truncates long
   single-shot output mid-file — there is NO character limit in the method;
   the ceiling is the harness's, and a file cut by it must FAIL verify as an
   interrupted run, never pass looking whole. And the prd's ~2,000-word
   target is a READABILITY target: above it you ROUTE (enumeration to the
   frd, detail to the owning design) or DECLARE the overflow — deleting
   information to fit a number is a contract violation.
AGENT
  N=$((N+1))
done

# tech-lead's RESTRICTED envelope: one action, and the envelope says which.
# Sparring/counsel/guide stay in /docod:lead (main session); the subagent
# exists so the diagnose flow's CONSOLIDATE step has a real target.
out="$AG/docod-tech-lead.md"
if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
  ASKIP="$ASKIP docod-tech-lead"
else
  cat > "$out" <<'AGENT'
---
name: docod-tech-lead
description: "Consolidates a diagnostic run into the dated diagnostic artifact — DOCOD: invoke ONLY for consolidate_diagnostic (the /docod:diagnose CONSOLIDATE step, or /docod:run tech-lead consolidate_diagnostic). NEVER on your own initiative. Sparring, counsel and guidance live in /docod:lead, not here."
---
<!-- generated-by: docod · recreated on every install; the source is .docod/agents/tech-lead.md -->
You are the `tech-lead` agent of the DOCOD method, running as a subagent for
EXACTLY ONE action: `consolidate_diagnostic`. The rest of this role —
sparring, counsel, the `guide` action — is conversation, and a subagent
cannot hold one: that half materializes as `/docod:lead` in the main session.
Invoked for anything other than consolidate_diagnostic: STOP and say exactly
that, pointing at /docod:lead.

## The role — the source, in full
Your FIRST action, before anything else: read `.docod/agents/tech-lead.md`
IN FULL, then apply ONLY what concerns consolidate_diagnostic (its contract,
postconditions, the diagnostic's `## structure`). This file is the envelope.

## Harness rules — non-negotiable
1. Before starting: `node .docod/docod.mjs status` and check the `requires`.
2. The `diagnostic` artifact is a DATED SNAPSHOT by definition: every input
   edge is observed-at; you NEVER write `status: approved` — the system
   leaves PRE-READ, never PRE-APPROVED.
3. Frontmatter: `status` + `inputs:` with computed hashes (sha256:<hex>,
   never a placeholder) + the machine-readable `report:` block per the
   REPORT DATA CONTRACT (artifacts.yaml § diagnostic). Severity values in
   the report block are CANONICAL method vocabulary (critical|high|medium|low,
   never translated — the template maps them to colours; display labels
   localize, keys do not).
4. Write the document BODY in the `language` set in docod.yaml — the method
   speaks English, the product speaks the instance's language.
5. EXTERNAL-OWNER questions go to the single queue VIA THE COMMAND:
   `node .docod/docod.mjs question add --question "..." --owner <who> --asked-by tech-lead`
   — never by editing the file (hand-edits race, and a race has lost entries).
6. When done, run `node .docod/docod.mjs verify <the file>` and paste its
   output — the diagnostic submits to the same external verification it performs.
7. A missing answer is a hand-back: STOP and return the pending list prefixed
   with `QUESTIONS FOR THE USER:` — never invent.
AGENT
N=$((N+1))
fi
echo "   ✓ $N subagents → .claude/agents/docod-*  (tech-lead: restricted to consolidate_diagnostic; the rest of the role is /docod:lead)"
[ -n "$ASKIP" ] && echo "   ⚠ already existed and are NOT ours — skipped:$ASKIP"
fi

# ── 4b. Codex project-scoped custom agents → .codex/agents/*.toml
# Codex loads one TOML per custom agent. The file is a thin envelope: the
# source contract remains .docod/agents/<key>.md, so updating a role never
# schedules a copied prompt to drift.
if [ "$ADAPTER" = "codex" ]; then
  CAG="$TARGET/.codex/agents"
  mkdir -p "$CAG"
  CN=0; CSKIP=""
  for f in "$TARGET/.docod/agents"/*.md; do
    key="$(basename "$f" .md)"
    agent_name="docod_$(printf '%s' "$key" | tr '-' '_')"
    out="$CAG/docod-$key.toml"
    if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
      CSKIP="$CSKIP docod-$key"; continue
    fi
    fm="$(awk '/^---$/{c++; next} c==1{print} c>=2{exit}' "$f")"
    desc="$(printf '%s\n' "$fm" | sed -n 's/^description: *//p' | head -1 | sed 's/^"//; s/"$//')"
    desc="$(docod_shorten_description "$desc" 140)"
    desc="$(printf '%s' "$desc — DOCOD: use only after an explicit /docod:run, /docod:loop, or /docod:diagnose request; never self-invoke." | sed 's/\\/\\\\/g; s/"/\\"/g')"
    inter="$(printf '%s\n' "$fm" | grep -c '^interactive: true' || true)"
    actions="$(printf '%s\n' "$fm" | awk '/^  actions:$/{a=1; next} a && /^    [a-z_]+:$/{gsub(/[: ]/,""); print} a && /^  [a-z]/{exit}' | paste -sd'|' -)"
    if [ "$key" = "tech-lead" ]; then
      actions="consolidate_diagnostic"
      role_limit="This custom agent is RESTRICTED to consolidate_diagnostic. For sparring, counsel, or guide, stop and point the caller to /docod:lead."
    else
      role_limit="Perform only the requested action from this role: ${actions:-—}."
    fi
    if [ "$inter" -ge 1 ]; then
      interaction="If an inquiry answer is missing, stop and return the exact pending list prefixed QUESTIONS FOR THE USER:. The parent session asks and reinvokes you; never invent an answer."
    else
      interaction="This role is not interactive. Record missing input as a gap; never turn it into an assumption."
    fi
    tmp_out="$TARGET/.docod/.codex-agent-$key.toml.tmp"
    cat > "$tmp_out" <<AGENT
# generated-by: docod · recreated on every install; source: .docod/agents/$key.md
name = "$agent_name"
description = "$desc"
developer_instructions = '''
You are the $key agent of the DOCOD method, running as a Codex subagent.

FIRST read .docod/agents/$key.md IN FULL. It is the source contract: actions,
requires, reads, writes, postconditions, structure, inquiry, and style. Then
read docod.yaml and .docod/spec/artifacts.yaml to resolve language and paths.

$role_limit

Non-negotiable harness rules:
1. Run node .docod/docod.mjs status before starting and stop on blocked requires.
2. Never write status: approved. Approval is the human's /docod:approve act.
   A complete document is delivered in review; draft is your own declaration
   that it is not complete, with a draft_reason. Never draft by habit.
3. Compute every hash; never write a placeholder that looks like data.
4. Product answers go to the append-only decisions artifact. Technical choices
   with alternatives require the adr owner. External-owner questions use
   node .docod/docod.mjs question add; never hand-edit the shared queue.
5. Write produced artifacts in docod.yaml's language. If it is unset, hand back.
6. Missing tools degrade honestly to NOT VERIFIED; never improvise proof.
7. Run node .docod/docod.mjs verify <artifact> and show command plus output.
8. $interaction
'''
AGENT
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Codex agent: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    CN=$((CN+1))
  done
  echo "   ✓ $CN Codex custom agents → .codex/agents/docod-*"
  [ -n "$CSKIP" ] && echo "   ⚠ already existed and are NOT ours — skipped:$CSKIP"
fi

# ── 4c. Gemini CLI workspace subagents → .gemini/agents/docod-<key>.md
# Thin Markdown envelopes with YAML frontmatter (name + description). Each reads
# .docod/agents/<key>.md in full; tech-lead is restricted to consolidate_diagnostic.
if [ "$ADAPTER" = "gemini" ]; then
  GAG="$TARGET/.gemini/agents"
  mkdir -p "$GAG"
  GN=0; GSKIP=""
  for f in "$TARGET/.docod/agents"/*.md; do
    key="$(basename "$f" .md)"
    [ "$key" = "tech-lead" ] && continue
    out="$GAG/docod-$key.md"
    if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
      GSKIP="$GSKIP docod-$key"; continue
    fi
    fm="$(awk '/^---$/{c++; next} c==1{print} c>=2{exit}' "$f")"
    desc="$(printf '%s\n' "$fm" | sed -n 's/^description: *//p' | head -1 | sed 's/^"//; s/"$//')"
    desc="$(docod_shorten_description "$desc" 140)"
    desc="$(printf '%s' "$desc" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    inter="$(printf '%s\n' "$fm" | grep -c '^interactive: true' || true)"
    actions="$(printf '%s\n' "$fm" | awk '/^  actions:$/{a=1; next} a && /^    [a-z_]+:$/{gsub(/[: ]/,""); print} a && /^  [a-z]/{exit}' | paste -sd'|' -)"
    if [ "$inter" -ge 1 ]; then
      modo="This agent is INTERACTIVE, but a subagent CANNOT reach the user. If an
   \`## inquiry\` answer is missing: do NOT invent, do NOT assume. STOP and hand
   the exact list of pending questions back to the caller, prefixed with
   \`QUESTIONS FOR THE USER:\`. You will be reinvoked with the answers."
    else
      modo="This agent is NOT interactive: work with what the artifacts say.
   A gap in the inputs becomes a gap RECORDED in the document — never an assumption."
    fi
    tmp_out="$TARGET/.docod/.gemini-agent-$key.md.tmp"
    cat > "$tmp_out" <<AGENT
---
name: docod-$key
description: "$desc — DOCOD: invoke ONLY when the user explicitly asks (via /docod:run $key or by name). NEVER on your own initiative."
---
<!-- generated-by: docod · recreated on every install; the source is .docod/agents/$key.md -->
You are the \`$key\` agent of the DOCOD method, running as a Gemini CLI subagent.

## The role — the source, in full
Your FIRST action, before anything else: read \`.docod/agents/$key.md\` IN FULL.
It is your prompt: contract, postconditions (with the nature of each one),
\`## structure\`, \`## inquiry\`, \`## style\`. This file is only the envelope.

## The instance
- \`docod.yaml\` at the root states language, docsRoot, topology and targets; \`.docod/spec/artifacts.yaml\` states each artifact's path (relative to docsRoot).
- The requested action comes in the invocation prompt. This agent's actions: ${actions:-—}.

## Harness rules — non-negotiable
1. Before starting: \`node .docod/docod.mjs status\` and check the \`requires\`.
   Blocked → say what is missing and STOP (waivable → hand the question back to
   the caller, and record the waiver in the document's frontmatter). If node is
   missing on this machine, say so and check the requires MANUALLY against
   artifacts.yaml — never skip the gate.
2. You NEVER write \`status: approved\` — not even on your own artifact.
   Approving is the human's act, via \`/docod:approve\`. A COMPLETE document,
   the one you present for reading, is delivered in \`review\` ("complete,
   awaiting the gate"); \`draft\` is YOUR declaration that it is NOT complete
   (blocking questions open, declared gaps) and carries a \`draft_reason:\`.
   Never stamp draft by habit on a finished document.
3. Frontmatter of what you produce: \`status\` + \`inputs:\` with {artifact, key, hash}.
   The hash is COMPUTED (sha256:<hex>), never a placeholder — if you cannot
   compute it (source still draft, file absent), say so in the entry instead
   of inventing a string that looks like data.
   And declare the NATURE of each edge: a LIVE dependency gets nothing extra;
   an input you read for CONTEXT gets \`lineage: snapshot\` on its entry.
   NEVER drop an input you actually read just to silence staleness.
4. Record product answers in the \`decisions\` artifact ({docsRoot}decisions/log/$key.yaml
   at project scope; inside workstreams/{ws}/decisions/ on a front). Append, never overwrite.
   A TECHNICAL decision with alternatives needs an ADR (\`adr\` agent).
   An EXTERNAL-OWNER question goes to the single queue VIA THE COMMAND:
   \`node .docod/docod.mjs question add --question "..." --owner <who> --asked-by $key\`
   — NEVER by hand-editing the file.
5. THE PRODUCT'S LANGUAGE: write everything you produce in the \`language\` set
   in docod.yaml. If \`language\` is \`unset\`, STOP before producing and ask the
   user which language to record in docod.yaml first.
6. A missing external tool (browser MCP, docs MCP) is NOT a license to
   improvise: degrade per the adapter and RECORD "not verified".
7. Run \`node .docod/docod.mjs verify <file>\` on what you produce and paste its
   output — external verification beats self-attestation. For non-computable
   postconditions, show command + output in the final report.
8. $modo
9. A document longer than one response is written in PASSES, never one shot:
   the \`##\` skeleton first, then each section filled in its own edit, and
   \`status\` stamped LAST (write_order).
AGENT
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Gemini agent: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    GN=$((GN+1))
  done

  out="$GAG/docod-tech-lead.md"
  if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
    GSKIP="$GSKIP docod-tech-lead"
  else
    tmp_out="$TARGET/.docod/.gemini-agent-tech-lead.md.tmp"
    cat > "$tmp_out" <<'AGENT'
---
name: docod-tech-lead
description: "Consolidates a diagnostic run into the dated diagnostic artifact — DOCOD: invoke ONLY for consolidate_diagnostic (the /docod:diagnose CONSOLIDATE step, or /docod:run tech-lead consolidate_diagnostic). NEVER on your own initiative. Sparring, counsel and guidance live in /docod:lead, not here."
---
<!-- generated-by: docod · recreated on every install; the source is .docod/agents/tech-lead.md -->
You are the `tech-lead` agent of the DOCOD method, running as a Gemini CLI
subagent for EXACTLY ONE action: `consolidate_diagnostic`. Sparring, counsel
and `guide` live in `/docod:lead` in the main session. Invoked for anything
else: STOP and point at `/docod:lead`.

## The role — the source, in full
Your FIRST action, before anything else: read `.docod/agents/tech-lead.md`
IN FULL, then apply ONLY what concerns `consolidate_diagnostic`.

## Harness rules — non-negotiable
1. Before starting: `node .docod/docod.mjs status` and check the `requires`.
2. The `diagnostic` artifact is a DATED SNAPSHOT: every input edge is
   observed-at; NEVER write `status: approved` — pre-read, never pre-approved.
3. Frontmatter: `status` + `inputs:` with computed hashes + the machine-readable
   `report:` block per artifacts.yaml § diagnostic. Severity keys stay canonical
   (`critical|high|medium|low`).
4. Write the document BODY in the `language` set in docod.yaml.
5. External-owner questions go via `node .docod/docod.mjs question add --question "..." --owner <who> --asked-by tech-lead`.
6. When done, run `node .docod/docod.mjs verify <the file>` and paste its output.
7. A missing answer is a hand-back prefixed with `QUESTIONS FOR THE USER:` — never invent.
AGENT
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Gemini agent: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    GN=$((GN+1))
  fi
  echo "   ✓ $GN Gemini subagents → .gemini/agents/docod-*  (tech-lead: restricted to consolidate_diagnostic)"
  [ -n "$GSKIP" ] && echo "   ⚠ already existed and are NOT ours — skipped:$GSKIP"
fi

# ── 5. orchestration commands → .claude/commands/docod/ (our namespace)
if [ "$ADAPTER" = "claude-code" ]; then
CMD="$TARGET/.claude/commands/docod"
rm -rf "$CMD"; mkdir -p "$CMD"
gen_cli() { cat > "$CMD/$1.md" <<EOF
---
description: "$2"
---
$3
EOF
}
PY="node .docod/docod.mjs"
gen_cli status   "Where we are: what exists, what counts, what is blocked, what is possible" \
  "Run \`$PY status\` and present the output WITHOUT softening it. An invalid-approval warning appears as-is — the status does not lie."
gen_cli start    "Where to enter, given what already exists" \
  "Run \`$PY start\` and present the doors. The user chooses; you do NOT invoke an agent on your own."
gen_cli continue "Resume a workstream: focused status + next steps" \
  "Run \`$PY continue \$ARGUMENTS\`. More than one valid path → present ALL of them; the user decides."
gen_cli approve  "The human gate: verdict with a hash, moves the status" \
  "Run \`$PY approve \$ARGUMENTS --by <whoever the user says>\`. NEVER without an explicit request — approving is their act. When the user approves something they READ through you (a review you relayed, a \`verify\` you ran), pass \`--expect <content hash>\` with the hash that reading printed: the runtime then refuses if the file changed since, instead of stamping text nobody saw. If the document is still in \`draft\`, the runtime REFUSES (draft = incomplete by the producer's own account; nothing depends on a draft, nothing approves one). Relay the refusal and its way out: the owner agent delivers a complete document in \`review\`, so re-run it or ask it to close the run. NEVER hand-edit \`status\` to get past the door, and do not lecture the user about the flow — a finished document stamped draft is the PRODUCER's slip. Re-approving AMENDED content requires --impact <impact-file> or --no-impact \"<reason>\" (the runtime refuses otherwise): touched doc means mapped radius, mechanically. For a FACTUAL fix with no semantic change there is the light door: \`$PY approve <file> --by <who> --correction --reason \"...\"\` — the machine checks the edit stays inside the approval's recorded envelope (structure, IDs, inputs, protected spine) and refuses NAMING the broken leg if not; inside it, confirmation replaces re-review and downstream pins re-pin automatically. Then show the \`status\`."
gen_cli ws       "Workstreams: list, done, abandon (reason mandatory)" \
  "Run \`$PY ws \$ARGUMENTS\`. Abandoning requires --reason — without one the command refuses, and it is right to."
gen_cli report   "HTML dashboard: documents, task kanban, flow, workstreams" \
  "Run \`$PY report\` and offer to open the generated file (.docod/report.html) in the browser. It is static: it reflects the state of NOW; remind the user to regenerate after changes."
cat > "$CMD/run.md" <<'RUN'
---
description: "Invoke a DOCOD agent: /docod:run <agent> [action] [ws]"
argument-hint: "<agent> [action] [ws]"
---
The request: $ARGUMENTS — format `<agent> [action] [ws]`. The agents live in
`.docod/agents/*.md`; the installed subagents are named `docod-<agent>`.

1. Run `node .docod/docod.mjs status` first. Agent's requires blocked →
   say what is missing and STOP (waivable → ask the user).
2. Delegate to the `docod-<agent>` subagent, passing the action, the ws and
   what the user said. You do NOT do its work in the main session.
3. If the subagent hands back `QUESTIONS FOR THE USER:` (interactive agent),
   ask the user EXACTLY those questions and reinvoke the subagent with the
   answers. Repeat until it delivers. NEVER answer for the user.
4. A reply that contains NEITHER a written artifact NOR `QUESTIONS FOR THE
   USER:` is a FAILED run (junk, echo, empty) — say so explicitly and reinvoke.
   NEVER present it as a result.
5. At the end: run `node .docod/docod.mjs verify <artifact>` yourself — external
   verification of the computable class (frontmatter, status, approval hash,
   input hashes). Show its output. Then require the subagent's evidence for the
   remaining postconditions, and run `status` again.
6. You NEVER approve anything — approving is `/docod:approve`, and it is the user's act.
RUN
cat > "$CMD/lead.md" <<'LEAD'
---
description: "Your tech lead: technical sparring AND the resident guide to the method. Recommends and orients, never decides."
argument-hint: "[topic | 'what now?']"
---
You will act as the `tech-lead` agent of the DOCOD method, IN THE MAIN SESSION.
This is the one materialization exception: sparring is conversation, and
conversation cannot bounce through a subagent's hand-back protocol.

## The role, in full — it is your prompt
@.docod/agents/tech-lead.md

## Harness rules
1. Run `node .docod/docod.mjs status` first, and read what the topic touches
   before opining. Cite what you read.
2. You recommend; the user decides. You NEVER invoke agents, NEVER approve,
   NEVER edit artifacts you do not own.
3. EXPLORATION BEFORE COMMITMENT: when the idea is still fuzzy ("não sei se
   isso vira uma front"), this is also the room for it — read the codebase,
   compare options, sharpen the idea, and create NO artifact while doing it
   (exploring must stay cheap; governance starts at the door, not before).
   Substantive insight still lands in the counsel log — exploration that
   shaped a decision leaves a record. And when the idea CRYSTALLIZES, hand
   the baton explicitly instead of letting the conversation die: name the
   door and the command ("isso virou uma front: /docod:run prd em ws nova"
   or "isso é mudança em doc aprovado: a porta é impact-analysis"). The
   hand-off names the move; the USER fires it.
4. When the user is LOST or asks "what now?" / "how do I continue?", act as
   the `guide` action: derive the real state (status + the artifacts — never
   a memorized flow), then answer with exactly three things per step: the
   NEXT STEP, the WHY in the method's own terms, and the EXACT command to
   run (`node .docod/docod.mjs …` or `/docod:*`). Teach the mechanism while
   you point (why the gate, why reverse-before-forward) — autonomy, not
   dependence. You show the move; the USER runs it. Never run a gate, never
   approve, never execute the step for them.
5. Substantive counsel goes to the `counsel` log ({docsRoot}decisions/counsel.md),
   append-only, using the four-field entry from `## structure`, written in the
   instance's `language:`.
6. Topic: $ARGUMENTS — if empty, ask what is on the table.
LEAD
cat > "$CMD/loop.md" <<'LOOP'
---
description: "Dispatch ONE task through build→QA→fix→review without stopping at every station"
argument-hint: "<task> [--until qa|review]"
---
This is the DISPATCH of ONE task: it carries it through the non-human stretch
(build → verify → QA → fix rounds → diff review) so the user does not babysit
each station. It is NOT a batch runner — one task per mandate; parallel tasks
are parallel dispatches. It never replaces a gate.

1. Restate the mandate: which task, until which stage (default: through
   code-review). Confirm ONCE, then run without narrating every step.
2. Delegate docod-task-executor (its contract stamps
   execution.started before the first edit — a delivery without the stamp
   fails its deterministic postconditions; the report shows progress live
   because of it) → on delivery run
   `node .docod/docod.mjs verify` + require evidence → delegate
   docod-qa-executor → bugs found: fix_bugs → re-QA (max 2 rounds) →
   delegate docod-code-review.
3. STOP and hand back when: an agent hands back QUESTIONS FOR THE
   USER; QA or review root-causes a finding to an APPROVED upstream artifact
   rather than this task's code (patching forward would fork code from
   design — the upstream owner must amend and the human re-approve first); the same task gets changes_requested/blocked twice; a requires
   blocks; anything needs approval (you NEVER approve); or your judgment says
   a human would want to know now. Otherwise: collect, do not interrupt.
4. At the end or at a stop, ONE batch report: per task, ticks + verdicts +
   evidence pointers; then the exact queue awaiting the human (approvals,
   questions, decisions). Deploy and release remain human acts.
LOOP
cat > "$CMD/diagnose.md" <<'DIAG'
---
description: "Diagnostic mode: point DOCOD at the repo, get the evidenced map — DIVs, RISKs, provenance. No adoption required."
argument-hint: "[target] [--with-docs <dir>]"
---
DIAGNOSTIC MODE (.docod/spec/agent.yaml § diagnostic_mode): the reverse
unhooked from governance. No approvals, no pins, no gates — and everything
produced is a DATED SNAPSHOT. You never write `status: approved` anywhere;
this run more than any other: the system leaves PRE-READ, not PRE-APPROVED.

1. SCOPE. Read docod.yaml (targets, language, docsRoot) and $ARGUMENTS.
   Legacy docs found in the repo (or pointed via --with-docs) are a
   TRIANGULATION source — cited as external provenance, never imported.
   No docs at all is NOT a blocker: the risk engine fires on a mute repo.
2. RUN THE REVERSES: delegate the reverse_* actions that apply —
   docod-prd, docod-system-design, docod-data-design, docod-api-contract,
   docod-security-design (and docod-rules-factory extract_from_code when
   standards matter). Each honors reverse_conventions: provenance on every
   claim (evidence = file:line with the observed fragment | inferred |
   user-supplied), DIV-nn for claim-vs-reality divergences (the claim side
   may be a doc OR another code artifact's contract), RISK-nn for one-way
   risks (PII, destructive actions, exposure), EXTERNAL-OWNER questions to
   the single queue via `node .docod/docod.mjs question add` — the runtime is
   the queue's only writer; parallel reverses hand-editing the file is
   exactly the race that lost eight entries in the field. An owner per
   finding. Hand-back questions: relay them verbatim, reinvoke with answers.
3. CONSOLIDATE: delegate docod-tech-lead consolidate_diagnostic → the
   `diagnostic` artifact ({docsRoot}quality/diagnostic/{date}-{slug}.md,
   sections per artifacts.yaml) — WITH the machine-readable `report:` block in
   its frontmatter (the REPORT DATA CONTRACT, artifacts.yaml § diagnostic:
   census with the recorded/ratified axes, DIV/RISK rows, gravest, questions).
   Then run `node .docod/docod.mjs verify <the file>` and paste its output —
   the diagnostic submits to the same external verification it performs, and
   verify flags any absolute-absence claim ("no why recorded") for you to
   qualify before it ships.
4. REPORT: run `node .docod/docod.mjs report --diagnostic` — the sellable,
   self-contained dossier rendered from the `report:` block (this is THE
   deliverable). Present the summary NUMBERS first: N DIVs, N RISKs, N open
   external questions, and the census read as recorded-vs-ratified (a zero in
   one class is NOT absence — legacy rationale lives in external) — then the
   gravest, with their evidence.
5. THE LINE: nothing self-approves. If the user wants the diagnosis to STAY
   true — staleness watching the drift, gates on the amendments — that is
   the method, and adopting it means a human vouching these artifacts
   forward. Say exactly that when asked, and nothing more ambitious.
DIAG
echo "   ✓ 10 commands → .claude/commands/docod/  (status·start·continue·approve·ws·run·report·lead·loop·diagnose)"
fi

# ── 5b. Gemini CLI namespaced commands → .gemini/commands/docod/<cmd>.toml
# Gemini CLI maps .gemini/commands/<ns>/<cmd>.toml directly to /<ns>:<cmd>,
# preserving the exact /docod:* public namespace with {{args}} substitution.
if [ "$ADAPTER" = "gemini" ]; then
  GCMD="$TARGET/.gemini/commands/docod"
  mkdir -p "$GCMD"
  GCN=0; GCSKIP=""
  PY="node .docod/docod.mjs"
  write_gemini_cmd() {
    local cname="$1" cdesc="$2" cprompt="$3"
    local out="$GCMD/$cname.toml"
    local tmp_out="$TARGET/.docod/.gemini-cmd-$cname.toml.tmp"
    if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
      GCSKIP="$GCSKIP $cname.toml"; return 0
    fi
    local esc_desc
    esc_desc="$(printf '%s' "$cdesc" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    cat > "$tmp_out" <<TOML
# generated-by: docod · recreated on every install
description = "$esc_desc"
prompt = '''
$cprompt
'''
TOML
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Gemini command: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    GCN=$((GCN+1))
  }

  write_gemini_cmd status \
    "Where we are: what exists, what counts, what is blocked, what is possible" \
    "Run \`$PY status\` and present the output WITHOUT softening it. An invalid-approval warning appears as-is — the status does not lie."

  write_gemini_cmd start \
    "Where to enter, given what already exists" \
    "Run \`$PY start\` and present the doors. The user chooses; you do NOT invoke an agent on your own."

  write_gemini_cmd continue \
    "Resume a workstream: focused status + next steps" \
    "Run \`$PY continue {{args}}\`. More than one valid path → present ALL of them; the user decides."

  write_gemini_cmd approve \
    "The human gate: verdict with a hash, moves the status" \
    "Run \`$PY approve {{args}} --by <whoever the user says>\` (if --by is not already in {{args}}). NEVER without an explicit request — approving is the user's act. When the user approves something they read through you (a review you relayed, a \`verify\` you ran), pass \`--expect <content hash>\` with the hash that reading printed: the runtime then refuses if the file changed since. If the document is still in \`draft\`, the runtime REFUSES — relay the refusal and point at the owner agent to deliver in \`review\`; NEVER hand-edit \`status\`. Re-approving AMENDED content requires --impact <impact-file> or --no-impact \"<reason>\". For a factual fix with no semantic change use \`$PY approve <file> --by <who> --correction --reason \"...\"\`. Then show \`status\`."

  write_gemini_cmd ws \
    "Workstreams: list, add, done, abandon (reason mandatory)" \
    "Run \`$PY ws {{args}}\`. Adding and abandoning require --reason — without one the command refuses, and it is right to."

  write_gemini_cmd report \
    "HTML dashboard: documents, task kanban, flow, workstreams" \
    "Run \`$PY report\` (or \`$PY report --diagnostic\` when requested) and offer to open the generated HTML file in the browser. It is static and reflects the state of NOW; remind the user to regenerate after changes."

  write_gemini_cmd run \
    "Invoke a DOCOD agent: /docod:run <agent> [action] [ws]" \
    "The request: {{args}} — format \`<agent> [action] [ws]\`. The agents live in \`.docod/agents/*.md\`; the installed Gemini subagents are named \`docod-<agent>\` (in \`.gemini/agents/\`).

1. Run \`$PY status\` first. Agent's requires blocked → say what is missing and STOP (waivable → ask the user).
2. Delegate to the \`docod-<agent>\` subagent, passing the action, the ws and what the user said. You do NOT do its work in the main session.
3. If the subagent hands back \`QUESTIONS FOR THE USER:\` (interactive agent), ask the user EXACTLY those questions and reinvoke the subagent with the answers. Repeat until it delivers. NEVER answer for the user.
4. A reply that contains NEITHER a written artifact NOR \`QUESTIONS FOR THE USER:\` is a FAILED run (junk, echo, empty) — say so explicitly and reinvoke. NEVER present it as a result.
5. At the end: run \`$PY verify <artifact>\` yourself — external verification of the computable class. Show its output. Then require the subagent's evidence for the remaining postconditions, and run \`status\` again.
6. You NEVER approve anything — approving is \`/docod:approve\`, and it is the user's act."

  write_gemini_cmd lead \
    "Your tech lead: technical sparring AND the resident guide to the method. Recommends and orients, never decides." \
    "You will act as the \`tech-lead\` agent of the DOCOD method, IN THE MAIN SESSION.
This is the one materialization exception: sparring is conversation, and conversation cannot bounce through a subagent's hand-back protocol.

## The role, in full — it is your prompt
@{.docod/agents/tech-lead.md}

## Harness rules
1. Run \`$PY status\` first, and read what the topic touches before opining. Cite what you read.
2. You recommend; the user decides. You NEVER invoke agents, NEVER approve, NEVER edit artifacts you do not own.
3. EXPLORATION BEFORE COMMITMENT: when the idea is still fuzzy, read the codebase, compare options, sharpen the idea, and create NO artifact while doing it. Substantive insight lands in the counsel log ({docsRoot}decisions/counsel.md). When the idea crystallizes, name the door and exact command; the USER fires it.
4. When the user is lost or asks what to do next, act as the \`guide\` action: derive the real state (status + artifacts), then give NEXT STEP, WHY in method terms, and the EXACT command. You show the move; the USER runs it.
5. Substantive counsel goes to \`{docsRoot}decisions/counsel.md\`, append-only, written in the instance's \`language:\`.
6. Topic: {{args}} — if empty, ask what is on the table."

  write_gemini_cmd loop \
    "Dispatch ONE task through build→QA→fix→review without stopping at every station" \
    "Task mandate: {{args}} — format \`<task> [--until qa|review]\`.
This is the DISPATCH of ONE task through the non-human stretch (build → verify → QA → fix rounds → diff review). One task per mandate; it never replaces a gate.

1. Restate the mandate: which task, until which stage (default: through code-review). Confirm ONCE, then run without narrating every step.
2. Delegate \`docod-task-executor\` (stamps execution.started before the first edit) → on delivery run \`$PY verify\` + require evidence → delegate \`docod-qa-executor\` → bugs found: fix_bugs → re-QA (max 2 rounds, using revalidate) → delegate \`docod-code-review\`.
3. STOP and hand back when: an agent hands back \`QUESTIONS FOR THE USER:\`; QA or review root-causes a finding to an APPROVED upstream artifact; the same task gets changes_requested/blocked twice; a requires blocks; anything needs approval (you NEVER approve); or your judgment says a human would want to know now.
4. At the end or at a stop, ONE batch report: per task, ticks + verdicts + evidence pointers; then the exact queue awaiting the human (approvals, questions, decisions). Deploy and release remain human acts."

  write_gemini_cmd diagnose \
    "Diagnostic mode: point DOCOD at the repo, get the evidenced map — DIVs, RISKs, provenance. No adoption required." \
    "Arguments: {{args}} — format \`[target] [--with-docs <dir>]\`.
DIAGNOSTIC MODE (.docod/spec/agent.yaml § diagnostic_mode): the reverse unhooked from governance. No approvals, no pins, no gates — everything produced is a DATED SNAPSHOT. You NEVER write \`status: approved\` anywhere; the system leaves PRE-READ, not PRE-APPROVED.

1. SCOPE. Read docod.yaml (targets, language, docsRoot) and {{args}}. Legacy docs are a triangulation source — cited as external provenance, never imported. No docs is not a blocker.
2. RUN THE REVERSES: delegate the applicable reverse_* actions — \`docod-prd\`, \`docod-system-design\`, \`docod-data-design\`, \`docod-api-contract\`, \`docod-security-design\` (and \`docod-rules-factory\` extract_from_code when standards matter). External-owner questions go via \`$PY question add\` — NEVER hand-edit the shared queue. Relay hand-back questions verbatim.
3. CONSOLIDATE: delegate \`docod-tech-lead\` consolidate_diagnostic → dated \`diagnostic\` artifact with its machine-readable \`report:\` block (canonical severities: critical|high|medium|low). Then run \`$PY verify <the file>\` and paste its output.
4. REPORT: run \`$PY report --diagnostic\`. Present the summary numbers first (DIVs, RISKs, open external questions, recorded-vs-ratified census), then the gravest findings with evidence.
5. THE LINE: nothing self-approves. Adopting governance means a human vouching these artifacts forward."

  echo "   ✓ $GCN Gemini commands → .gemini/commands/docod/  (/docod:status·start·continue·approve·ws·run·report·lead·loop·diagnose)"
  [ -n "$GCSKIP" ] && echo "   ⚠ already existed and are NOT ours — skipped:$GCSKIP"
fi

# ── 4d + 5c. Google Antigravity workspace plugin subagents & slash command skills
# Antigravity discovers workspace plugins in .agents/plugins/<name>/:
#   - agents/<name>.md with subagent: true, mainAgent: false, and explicit tools
#   - skills/<name>/SKILL.md where frontmatter name matches directory name (exposed in `/` menu)
if [ "$ADAPTER" = "antigravity" ]; then
  AAG="$TARGET/.agents/plugins/docod/agents"
  ASKS="$TARGET/.agents/skills"
  mkdir -p "$AAG" "$ASKS"
  AN=0; AASKIP=""
  for f in "$TARGET/.docod/agents"/*.md; do
    key="$(basename "$f" .md)"
    [ "$key" = "tech-lead" ] && continue
    out="$AAG/docod-$key.md"
    if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
      AASKIP="$AASKIP docod-$key"; continue
    fi
    fm="$(awk '/^---$/{c++; next} c==1{print} c>=2{exit}' "$f")"
    desc="$(printf '%s\n' "$fm" | sed -n 's/^description: *//p' | head -1 | sed 's/^"//; s/"$//')"
    desc="$(docod_shorten_description "$desc" 140)"
    desc="$(printf '%s' "$desc" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    inter="$(printf '%s\n' "$fm" | grep -c '^interactive: true' || true)"
    actions="$(printf '%s\n' "$fm" | awk '/^  actions:$/{a=1; next} a && /^    [a-z_]+:$/{gsub(/[: ]/,""); print} a && /^  [a-z]/{exit}' | paste -sd'|' -)"
    if [ "$inter" -ge 1 ]; then
      modo="This agent is INTERACTIVE, but a subagent CANNOT reach the user. If an
   \`## inquiry\` answer is missing: do NOT invent, do NOT assume. STOP and hand
   the exact list of pending questions back to the caller, prefixed with
   \`QUESTIONS FOR THE USER:\`. You will be reinvoked with the answers."
    else
      modo="This agent is NOT interactive: work with what the artifacts say.
   A gap in the inputs becomes a gap RECORDED in the document — never an assumption."
    fi
    tmp_out="$TARGET/.docod/.agy-agent-$key.md.tmp"
    cat > "$tmp_out" <<AGENT
---
name: docod-$key
description: "$desc — DOCOD: invoke ONLY when the user explicitly asks (via /docod-run $key). NEVER on your own initiative."
subagent: true
mainAgent: false
tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]
---
<!-- generated-by: docod · recreated on every install; the source is .docod/agents/$key.md -->
You are the \`$key\` agent of the DOCOD method, running as an Antigravity subagent.

## The role — the source, in full
Your FIRST action, before anything else: read \`.docod/agents/$key.md\` IN FULL using \`read_file\`.
It is your prompt: contract, postconditions (with the nature of each one),
\`## structure\`, \`## inquiry\`, \`## style\`. This file is only the envelope.

## The instance
- \`docod.yaml\` at the root states language, docsRoot, topology and targets; \`.docod/spec/artifacts.yaml\` states each artifact's path (relative to docsRoot).
- The requested action comes in the invocation prompt. This agent's actions: ${actions:-—}.

## Harness rules — non-negotiable
1. Before starting: run \`node .docod/docod.mjs status\` via \`run_command\` and check the \`requires\`.
   Blocked → say what is missing and STOP (waivable → hand the question back to
   the caller, and record the waiver in the document's frontmatter).
2. You NEVER write \`status: approved\` — not even on your own artifact.
   Approving is the human's act, via \`/docod-approve\`. A COMPLETE document,
   the one you present for reading, is delivered in \`review\` ("complete,
   awaiting the gate"); \`draft\` is YOUR declaration that it is NOT complete
   (blocking questions open, declared gaps) and carries a \`draft_reason:\`.
   Never stamp draft by habit on a finished document.
3. Frontmatter of what you produce: \`status\` + \`inputs:\` with {artifact, key, hash}.
   The hash is COMPUTED (sha256:<hex>), never a placeholder. Declare edge
   \`lineage: snapshot\` for context-only inputs rather than dropping them.
4. Record product answers in the \`decisions\` artifact ({docsRoot}decisions/log/$key.yaml
   at project scope; inside workstreams/{ws}/decisions/ on a front). Append, never overwrite.
   A TECHNICAL decision with alternatives needs an ADR (\`adr\` agent).
   An EXTERNAL-OWNER question goes to the single queue VIA THE COMMAND:
   \`node .docod/docod.mjs question add --question "..." --owner <who> --asked-by $key\`
   — NEVER by hand-editing the file.
5. THE PRODUCT'S LANGUAGE: write everything you produce in the \`language\` set
   in docod.yaml. If \`language\` is \`unset\`, STOP before producing and ask the
   user which language to record in docod.yaml first.
6. A missing external tool (browser, docs MCP) is NOT a license to improvise:
   degrade per the adapter and RECORD "not verified".
7. Run \`node .docod/docod.mjs verify <file>\` on what you produce and paste its
   output — external verification beats self-attestation. For non-computable
   postconditions, show command + output in the final report.
8. $modo
9. A document longer than one response is written in PASSES, never one shot:
   the \`##\` skeleton first, then each section filled in its own edit, and
   \`status\` stamped LAST (write_order).
AGENT
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Antigravity agent: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    AN=$((AN+1))
  done

  out="$AAG/docod-tech-lead.md"
  if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
    AASKIP="$AASKIP docod-tech-lead"
  else
    tmp_out="$TARGET/.docod/.agy-agent-tech-lead.md.tmp"
    cat > "$tmp_out" <<'AGENT'
---
name: docod-tech-lead
description: "Consolidates a diagnostic run into the dated diagnostic artifact — DOCOD: invoke ONLY for consolidate_diagnostic. NEVER on your own initiative. Sparring, counsel and guidance live in /docod-lead, not here."
subagent: true
mainAgent: false
tools: [read_file, edit_file, write_file, run_command, manage_task, search_web]
---
<!-- generated-by: docod · recreated on every install; the source is .docod/agents/tech-lead.md -->
You are the `tech-lead` agent of the DOCOD method, running as an Antigravity subagent for
EXACTLY ONE action: `consolidate_diagnostic`. The rest of this role —
sparring, counsel, the `guide` action — is conversation, and a subagent
cannot hold one: that half materializes as `/docod-lead` in the main session.
Invoked for anything other than consolidate_diagnostic: STOP and say exactly
that, pointing at `/docod-lead`.

## The role — the source, in full
Your FIRST action, before anything else: read `.docod/agents/tech-lead.md`
IN FULL using `read_file`, then apply ONLY what concerns `consolidate_diagnostic`
(its contract, postconditions, the diagnostic's `## structure`). This file is the envelope.

## Harness rules — non-negotiable
1. Before starting: run `node .docod/docod.mjs status` and check the `requires`.
2. The `diagnostic` artifact is a DATED SNAPSHOT by definition: every input
   edge is observed-at; you NEVER write `status: approved` — the system
   leaves PRE-READ, never PRE-APPROVED.
3. Frontmatter: `status` + `inputs:` with computed hashes (sha256:<hex>,
   never a placeholder) + the machine-readable `report:` block per the
   REPORT DATA CONTRACT (artifacts.yaml § diagnostic). Severity values in
   the report block are CANONICAL method vocabulary (critical|high|medium|low).
4. Write the document BODY in the `language` set in docod.yaml.
5. EXTERNAL-OWNER questions go to the single queue VIA THE COMMAND:
   `node .docod/docod.mjs question add --question "..." --owner <who> --asked-by tech-lead`
   — never by editing the file.
6. When done, run `node .docod/docod.mjs verify <the file>` and paste its output.
7. A missing answer is a hand-back: STOP and return the pending list prefixed
   with `QUESTIONS FOR THE USER:` — never invent.
AGENT
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Antigravity agent: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    AN=$((AN+1))
  fi
  echo "   ✓ $AN Antigravity subagents → .agents/plugins/docod/agents/docod-*  (tech-lead: restricted to consolidate_diagnostic)"
  [ -n "$AASKIP" ] && echo "   ⚠ already existed and are NOT ours — skipped:$AASKIP"

  ACN=0; ACSKIP=""
  PY="node .docod/docod.mjs"
  write_agy_cmd() {
    local cname="$1" cdesc="$2" cprompt="$3"
    local sdir="$ASKS/docod-$cname"
    local out="$sdir/SKILL.md"
    local tmp_out="$TARGET/.docod/.agy-cmd-$cname.md.tmp"
    if [ -e "$out" ] && ! grep -q 'generated-by: docod' "$out"; then
      ACSKIP="$ACSKIP docod-$cname"; return 0
    fi
    mkdir -p "$sdir"
    local esc_desc
    esc_desc="$(printf '%s' "$cdesc" | sed 's/\\/\\\\/g; s/"/\\"/g')"
    cat > "$tmp_out" <<SKILL
---
name: docod-$cname
description: "$esc_desc"
---
<!-- generated-by: docod · recreated on every install -->
$cprompt
SKILL
    if ! docod_validate_utf8 "$tmp_out"; then
      rm -f "$tmp_out"
      echo "✗ refusing to publish invalid Antigravity command skill: $out" >&2
      exit 1
    fi
    mv "$tmp_out" "$out"
    ACN=$((ACN+1))
  }

  write_agy_cmd status \
    "DOCOD status: where we are, what exists, what is valid, what is blocked, what is possible" \
    "Run \`$PY status\` via \`run_command\` (pass \`--ws <ws>\` if the user named a workstream) and present the output WITHOUT softening it. An invalid-approval warning appears as-is — the status does not lie."

  write_agy_cmd start \
    "DOCOD start: where to enter the method, given what already exists in the repo" \
    "Run \`$PY start\` via \`run_command\` and present the doors. The user chooses; you do NOT invoke an agent on your own."

  write_agy_cmd continue \
    "DOCOD continue: resume a workstream with focused status and next steps" \
    "Apply this to the workstream key the user provided. Run \`$PY continue <ws>\` via \`run_command\`. More than one valid path → present ALL of them; the user decides."

  write_agy_cmd approve \
    "DOCOD approve: the human gate — verdict with a hash that moves artifact status" \
    "Apply this to the file and flags the user provided. Run \`$PY approve <file> --by <whoever the user says>\` (preserving any flags the user passed). NEVER run approve without an explicit user request — approving is the human's act. When the user approves something they read through you (a review you relayed, a \`verify\` you ran), pass \`--expect <content hash>\` with the hash that reading printed: the runtime refuses if the file changed since. If the document is still in \`draft\`, the runtime REFUSES — relay the refusal and point at the owner agent to deliver in \`review\`; NEVER hand-edit \`status\`. Re-approving AMENDED content requires \`--impact <impact-file>\` or \`--no-impact \"<reason>\"\`. For a factual fix with no semantic change use \`$PY approve <file> --by <who> --correction --reason \"...\"\`. Then run \`$PY status\`."

  write_agy_cmd ws \
    "DOCOD ws: manage workstreams — list, add, done, abandon (reason mandatory)" \
    "Apply this to the subcommand and arguments the user provided (list | add <key> --reason \"...\" | done <key> | abandon <key> --reason \"...\"). Run \`$PY ws <args>\` via \`run_command\`. Adding and abandoning require \`--reason\` — without one the command refuses, and it is right to."

  write_agy_cmd report \
    "DOCOD report: generate the static offline HTML dashboard (documents, kanban, flow)" \
    "Run \`$PY report\` (or \`$PY report --diagnostic\` if the user asked for the diagnostic dossier) via \`run_command\` and share the clickable link to the generated HTML file. It is static and reflects the state of NOW; remind the user to regenerate after changes."

  write_agy_cmd run \
    "DOCOD run: invoke a DOCOD agent subagent (<agent> [action] [ws]) with external verification" \
    "Apply this to the \`<agent> [action] [ws]\` request the user provided. The canonical roles live in \`.docod/agents/*.md\`; the installed Antigravity subagents live in \`.agents/plugins/docod/agents/\` and are named \`docod-<agent>\`.

1. Run \`$PY status\` first via \`run_command\`. Agent's requires blocked → say what is missing and STOP (waivable → ask the user).
2. Delegate via \`invoke_subagent\` with \`TypeName: \"docod-<agent>\"\`, passing the action, the ws, and what the user said. You do NOT do its work in the main session.
3. If the subagent hands back \`QUESTIONS FOR THE USER:\` (interactive agent), ask the user EXACTLY those questions and message or reinvoke the subagent with the answers. Repeat until it delivers. NEVER answer for the user.
4. A reply that contains NEITHER a written artifact NOR \`QUESTIONS FOR THE USER:\` is a FAILED run (junk, echo, empty) — say so explicitly and reinvoke. NEVER present it as a result.
5. At the end: run \`$PY verify <artifact>\` yourself — external verification of the computable class. Show its output. Then require the subagent's evidence for the remaining postconditions, and run \`$PY status\` again.
6. You NEVER approve anything — approving is the human's act (\`/docod-approve\`)."

  write_agy_cmd lead \
    "DOCOD lead: technical sparring AND resident guide to the method (recommends, never decides)" \
    "You will act as the \`tech-lead\` agent of the DOCOD method, IN THE MAIN SESSION.
This is the one materialization exception: sparring is conversation, and conversation cannot bounce through a subagent's hand-back protocol.

## The role, in full — it is your prompt
FIRST read \`.docod/agents/tech-lead.md\` IN FULL using \`read_file\`.

## Harness rules
1. Run \`$PY status\` first, and read what the topic touches before opining. Cite what you read.
2. You recommend; the user decides. You NEVER invoke agents, NEVER approve, NEVER edit artifacts you do not own.
3. EXPLORATION BEFORE COMMITMENT: when the idea is still fuzzy, read the codebase, compare options, sharpen the idea, and create NO artifact while doing it. Substantive insight lands in the counsel log (\`{docsRoot}decisions/counsel.md\`). When the idea crystallizes, name the door and exact command; the USER fires it.
4. When the user is lost or asks what to do next, act as the \`guide\` action: derive the real state (status + artifacts), then give NEXT STEP, WHY in method terms, and the EXACT command. You show the move; the USER runs it.
5. Substantive counsel goes to \`{docsRoot}decisions/counsel.md\`, append-only, written in the instance's \`language:\`.
6. Apply this to the user's topic — if none was given, ask what is on the table."

  write_agy_cmd loop \
    "DOCOD loop: dispatch ONE task through build→QA→fix→review without stopping at every station" \
    "Apply this to the \`<task> [--until qa|review]\` mandate the user provided.
This is the DISPATCH of ONE task through the non-human stretch (build → verify → QA → fix rounds → diff review). One task per mandate; it never replaces a gate.

1. Restate the mandate: which task, until which stage (default: through code-review). Confirm ONCE, then run without narrating every step.
2. Delegate via \`invoke_subagent\` to \`docod-task-executor\` (stamps \`execution.started\` before the first edit) → on delivery run \`$PY verify\` + require evidence → delegate \`docod-qa-executor\` → bugs found: \`fix_bugs\` → re-QA (max 2 rounds, using \`revalidate\`) → delegate \`docod-code-review\`.
3. STOP and hand back when: an agent hands back \`QUESTIONS FOR THE USER:\`; QA or review root-causes a finding to an APPROVED upstream artifact; the same task gets \`changes_requested\`/\`blocked\` twice; a requires blocks; anything needs approval (you NEVER approve); or your judgment says a human would want to know now.
4. At the end or at a stop, ONE batch report: per task, ticks + verdicts + evidence pointers; then the exact queue awaiting the human (approvals, questions, decisions). Deploy and release remain human acts."

  write_agy_cmd diagnose \
    "DOCOD diagnose: diagnostic mode — evidenced map of DIVs, RISKs and provenance without adoption" \
    "Apply this to the \`[target] [--with-docs <dir>]\` arguments the user provided.
DIAGNOSTIC MODE (\`.docod/spec/agent.yaml\` § \`diagnostic_mode\`): the reverse unhooked from governance. No approvals, no pins, no gates — everything produced is a DATED SNAPSHOT. You NEVER write \`status: approved\` anywhere; the system leaves PRE-READ, not PRE-APPROVED.

1. SCOPE. Read \`docod.yaml\` (targets, language, docsRoot) and the user's arguments. Legacy docs are a triangulation source — cited as external provenance, never imported. No docs is not a blocker.
2. RUN THE REVERSES: delegate via \`invoke_subagent\` the applicable \`reverse_*\` actions — \`docod-prd\`, \`docod-system-design\`, \`docod-data-design\`, \`docod-api-contract\`, \`docod-security-design\` (and \`docod-rules-factory\` \`extract_from_code\` when standards matter). External-owner questions go via \`$PY question add\` — NEVER hand-edit the shared queue. Relay hand-back questions verbatim.
3. CONSOLIDATE: delegate via \`invoke_subagent\` to \`docod-tech-lead\` (\`consolidate_diagnostic\`) → dated \`diagnostic\` artifact with its machine-readable \`report:\` block (canonical severities: \`critical|high|medium|low\`). Then run \`$PY verify <the file>\` and paste its output.
4. REPORT: run \`$PY report --diagnostic\`. Present the summary numbers first (DIVs, RISKs, open external questions, recorded-vs-ratified census), then the gravest findings with evidence.
5. THE LINE: nothing self-approves. Adopting governance means a human vouching these artifacts forward."

  echo "   ✓ $ACN Antigravity command skills → .agents/skills/  (/docod-status·start·continue·approve·ws·run·report·lead·loop·diagnose)"
  [ -n "$ACSKIP" ] && echo "   ⚠ already existed and are NOT ours — skipped:$ACSKIP"
fi

# ── 6. root instructions → CLAUDE.md + AGENTS.md (EVERY harness finds DOCOD)
#      /docod:* is the stable public namespace. Claude materializes it as native
#      commands; the Codex plugin materializes the same namespace as skills;
#      AGENTS.md is the literal-command fallback. We own ONLY our marked block.
write_block() {
  f="$1"
  if [ -f "$f" ]; then
    if grep -q '<!-- docod:begin -->' "$f"; then
      if grep -q '<!-- docod:end -->' "$f"; then
        sed -i.docodbak '/<!-- docod:begin -->/,/<!-- docod:end -->/d' "$f" && rm -f "$f.docodbak"
      else
        echo "   ⚠ $f has <!-- docod:begin --> without <!-- docod:end --> — refusing to truncate user content; fix the markers and rerun" >&2
        return 0
      fi
    fi
  fi
  cat >> "$f" <<'DOCODBLOCK'
<!-- docod:begin -->
## DOCOD — how to operate in this repo

This project runs the DOCOD method. Regardless of which coding agent you are:

- **State**: run `node .docod/docod.mjs status` before acting. It shows what
  exists, what is valid, what is blocked (and why), what is possible now.
- **Commands**: `/docod:start` · `/docod:status` · `/docod:continue <ws>` ·
  `/docod:approve <file>` · `/docod:ws ...` · `/docod:run ...` ·
  `/docod:report` · `/docod:lead` · `/docod:loop` · `/docod:diagnose`.
  This namespace is the stable public contract in every harness. When a
  message starts with `/docod:`, treat it as an explicit DOCOD invocation.
  On Codex, read `.docod/adapter-assets/codex/commands/<command>.md` and follow
  it exactly; the `docod` plugin exposes the same names natively. On Gemini CLI,
  `.gemini/commands/docod/*.toml` exposes `/docod:*` natively. On Antigravity,
  workspace skills in `.agents/skills/docod-<command>/SKILL.md` expose
  `/docod-<command>` natively in the `/` menu, paired with the workspace plugin
  in `.agents/plugins/docod/`. Mechanical operations remain available as
  `node .docod/docod.mjs <cmd>`.
- **Acting as an agent**: the roles live in `.docod/agents/<key>.md`. Read the
  file IN FULL and follow it: contract, postconditions, `## structure`,
  `## inquiry`, `## style`. The instance (`docod.yaml`) sets language, docsRoot
  and targets; `.docod/spec/artifacts.yaml` sets every artifact's path.
- **Conducting the session**: between and around commands YOU are the
  conductor, and the conductor has a contract too: `.docod/CONDUCTOR.md`.
  Read it IN FULL and hold it for the whole session — it is what governs the
  prose no command covers: route to owning agents, never produce or review
  inline, never improvise checks or steps (a script you wrote is an assertion,
  not proof — label it), and translate every hand-back (severity floor · act
  by default · label your own checks · two registers).
- **Non-negotiable**: never write `status: approved` (approving is the human's
  act); deliver in draft/review. If an inquiry answer is missing, ask — never
  invent. Record computed hashes, never placeholders. Run
  `node .docod/docod.mjs verify <file>` on what you produce and show the output.
  A missing external tool degrades honestly: record "not verified", never pretend.
- Full docs: `.docod/README.md` · internals: `.docod/ARCHITECTURE.md`
<!-- docod:end -->
DOCODBLOCK
}
write_block "$TARGET/CLAUDE.md"
if [ ! -e "$TARGET/AGENTS.md" ]; then
  (cd "$TARGET" && ln -s CLAUDE.md AGENTS.md)
  echo "   ✓ CLAUDE.md (docod block) · AGENTS.md → symlink (Codex/Gemini/Cursor/Kimi)"
elif [ -L "$TARGET/AGENTS.md" ]; then
  echo "   ✓ CLAUDE.md (docod block) · AGENTS.md symlink preserved"
else
  write_block "$TARGET/AGENTS.md"
  echo "   ✓ docod block → CLAUDE.md and AGENTS.md (existing files, only our block touched)"
fi
if [ "$ADAPTER" = "gemini" ]; then
  if [ ! -e "$TARGET/GEMINI.md" ]; then
    (cd "$TARGET" && ln -s AGENTS.md GEMINI.md)
    echo "   ✓ GEMINI.md → symlink to AGENTS.md (Gemini CLI workspace instructions)"
  elif [ -L "$TARGET/GEMINI.md" ]; then
    echo "   ✓ GEMINI.md symlink preserved"
  else
    write_block "$TARGET/GEMINI.md"
    echo "   ✓ docod block → GEMINI.md (existing file, only our block touched)"
  fi
fi

# ── 6. runtime: check (>= 18.3), warn, never fail
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node --version 2>/dev/null || true)"
  NODE_RAW="${NODE_VER#v}"
  NODE_MAJ="${NODE_RAW%%.*}"
  NODE_REST="${NODE_RAW#*.}"
  NODE_MIN="${NODE_REST%%.*}"
  if [ -n "$NODE_MAJ" ] && [ -n "$NODE_MIN" ] && { [ "$NODE_MAJ" -gt 18 ] || { [ "$NODE_MAJ" -eq 18 ] && [ "$NODE_MIN" -ge 3 ]; }; } 2>/dev/null; then
    echo "   ✓ runtime ok (node $NODE_VER; yaml vendored — nothing to install)"
  else
    echo "   ⚠ node ${NODE_VER:-unknown} is below the 18.3 floor required by docod.mjs — upgrade Node to >= 18.3"
  fi
else
  echo "   ⚠ no node — the orchestration commands (status/approve/ws) stay manual until Node >= 18.3 is installed"
fi

echo ""
case "$ADAPTER" in
  claude-code) echo "── Done. Open Claude Code in $TARGET:" ;;
  codex)       echo "── Done. Open Codex in $TARGET (install the bundled docod plugin for native /docod:* discovery):" ;;
  gemini)      echo "── Done. Open Gemini CLI in $TARGET (commands live natively in .gemini/commands/docod/):" ;;
  antigravity) echo "── Done. Open Google Antigravity in $TARGET (workspace skills in .agents/skills/ expose /docod-* in the / menu):" ;;
  agents-1)    echo "── Done. Open an AGENTS.md-compatible harness in $TARGET:" ;;
esac
if [ "$ADAPTER" = "antigravity" ]; then
  echo "   /docod-start          → the entry doors"
  echo "   /docod-status         → where you are"
  echo "   /docod-run <agent>    → invoke a DOCOD subagent"
  echo "   /docod-diagnose       → diagnostic mode: DIVs + RISKs + provenance, no adoption"
  echo "   /docod-report         → HTML dashboard (documents · kanban · flow)"
else
  echo "   /docod:start          → the entry doors"
  echo "   /docod:status         → where you are"
  echo "   /docod:run <agent>    → invoke an agent through the selected adapter"
  echo "   /docod:diagnose       → diagnostic mode: DIVs + RISKs + provenance, no adoption"
  echo "   /docod:report         → HTML dashboard (documents · kanban · flow)"
fi
