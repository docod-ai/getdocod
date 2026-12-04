#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d /tmp/docod-install-test.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT

fail() { echo "✗ $*" >&2; exit 1; }
assert_file() { [ -f "$1" ] || fail "missing file: $1"; }
assert_dir() { [ -d "$1" ] || fail "missing directory: $1"; }
assert_absent() { [ ! -e "$1" ] || fail "unexpected path: $1"; }
assert_count() {
  actual="$1"; expected="$2"; label="$3"
  [ "$actual" = "$expected" ] || fail "$label: expected $expected, got $actual"
}

# Backward-compatible default remains Claude Code.
CLAUDE="$TMP/claude"
mkdir -p "$CLAUDE"
bash "$ROOT/install.sh" "$CLAUDE" >/dev/null
grep -q '^adapter: claude-code$' "$CLAUDE/docod.yaml" || fail "default adapter is not claude-code"
assert_dir "$CLAUDE/.claude/commands/docod"
assert_count "$(find "$CLAUDE/.claude/agents" -maxdepth 1 -name 'docod-*.md' | wc -l | tr -d ' ')" "28" "Claude agents"
assert_absent "$CLAUDE/.codex/agents"
# A user-created GEMINI.md -> AGENTS.md symlink in a non-gemini project must
# NEVER be deleted on reinstall (no DOCOD-owned .gemini/ surface to retire).
(cd "$CLAUDE" && ln -s AGENTS.md GEMINI.md)
bash "$ROOT/install.sh" "$CLAUDE" >/dev/null
[ -L "$CLAUDE/GEMINI.md" ] || fail "reinstall deleted user-created GEMINI.md symlink in claude-code project"

# Codex materialization: 28 TOML agents, 13 craft skills + one command router,
# no Claude-specific agent/command surface, and every TOML parses.
CODEX="$TMP/codex"
mkdir -p "$CODEX/.codex/agents"
printf '%s\n' '# user-owned' 'name = "docod_frd"' 'description = "mine"' 'developer_instructions = "mine"' > "$CODEX/.codex/agents/docod-frd.toml"
# Force the byte-oriented locale that exposed the original shipping bug:
# `${desc:0:137}` split the infrastructure-design em dash after its E2 byte.
LC_ALL=C bash "$ROOT/install.sh" "$CODEX" --adapter codex >/dev/null
grep -q '^adapter: codex$' "$CODEX/docod.yaml" || fail "Codex adapter not recorded"
grep -q '^# user-owned$' "$CODEX/.codex/agents/docod-frd.toml" || fail "user-owned Codex agent was overwritten"
assert_count "$(find "$CODEX/.codex/agents" -maxdepth 1 -name 'docod-*.toml' | wc -l | tr -d ' ')" "28" "Codex agents including preserved collision"
assert_count "$(find "$CODEX/.agents/skills" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" "14" "Codex skill links"
assert_file "$CODEX/.agents/skills/docod-commands/SKILL.md"
assert_absent "$CODEX/.claude/commands"
assert_absent "$CODEX/.claude/agents"
python3 - "$CODEX" <<'PY'
import pathlib, sys, tomllib
root = pathlib.Path(sys.argv[1])
source = root / ".docod/agents/infrastructure-design.md"
description = next(
    line.removeprefix("description: ").strip('"')
    for line in source.read_text().splitlines()
    if line.startswith("description: ")
)
legacy_bytes = description.encode("utf-8")[:137] + "…".encode("utf-8")
try:
    legacy_bytes.decode("utf-8")
except UnicodeDecodeError:
    pass
else:
    raise AssertionError("UTF-8 truncation regression fixture no longer reaches a split codepoint")
for path in root.glob(".codex/agents/docod-*.toml"):
    if path.name == "docod-frd.toml":
        continue
    with path.open("rb") as fh:
        data = tomllib.load(fh)
    assert data["name"].startswith("docod_")
    assert data["description"]
    assert data["developer_instructions"]
PY

# Reinstall is idempotent and an explicit flag cannot silently rewrite a
# preserved instance owned by the user.
bash "$ROOT/install.sh" "$CODEX" --adapter codex >/dev/null
assert_count "$(find "$CODEX/.codex/agents" -maxdepth 1 -name 'docod-*.toml' | wc -l | tr -d ' ')" "28" "Codex agents after reinstall"
if bash "$ROOT/install.sh" "$CODEX" --adapter claude-code >/dev/null 2>&1; then
  fail "adapter mismatch should refuse"
fi

# An explicit instance edit may switch adapters. Generated Codex surfaces are
# then retired, while the user-owned collision remains.
sed -i.bak 's/^adapter: codex$/adapter: agents-1/' "$CODEX/docod.yaml"
rm -f "$CODEX/docod.yaml.bak"
bash "$ROOT/install.sh" "$CODEX" --adapter agents-1 >/dev/null
assert_count "$(find "$CODEX/.codex/agents" -maxdepth 1 -name 'docod-*.toml' | wc -l | tr -d ' ')" "1" "user-owned Codex agent after adapter switch"
grep -q '^# user-owned$' "$CODEX/.codex/agents/docod-frd.toml" || fail "adapter switch removed a user-owned Codex agent"
assert_absent "$CODEX/.agents/skills/docod-commands"
assert_count "$(find "$CODEX/.agents/skills" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" "13" "skill links after adapter switch"

# The installer itself must reject malformed generated UTF-8, clean the
# temporary output, and exit non-zero instead of relying on tomllib later.
BROKEN_BUNDLE="$TMP/invalid-utf8-bundle"
BROKEN_TARGET="$TMP/invalid-utf8-target"
BROKEN_LOG="$TMP/invalid-utf8.log"
mkdir -p "$BROKEN_BUNDLE" "$BROKEN_TARGET"
(cd "$ROOT" && tar -cf - --exclude .git .) | (cd "$BROKEN_BUNDLE" && tar -xf -)
python3 - "$BROKEN_BUNDLE/agents/api-contract.md" <<'PY'
import pathlib, sys
path = pathlib.Path(sys.argv[1])
data = path.read_bytes()
start = data.index(b"description:")
end = data.index(b"\n", start)
path.write_bytes(data[:start] + b'description: "invalid \xe2"' + data[end:])
PY
if LC_ALL=C bash "$BROKEN_BUNDLE/install.sh" "$BROKEN_TARGET" --adapter codex >"$BROKEN_LOG" 2>&1; then
  fail "installer published a Codex surface generated from invalid UTF-8"
fi
grep -q 'refusing to publish invalid Codex agent' "$BROKEN_LOG" || fail "installer did not explain its UTF-8 refusal"
assert_absent "$BROKEN_TARGET/.codex/agents/docod-api-contract.toml"
assert_absent "$BROKEN_TARGET/.docod/.codex-agent-api-contract.toml.tmp"

# Gemini CLI materialization: 28 Markdown subagents, 10 namespaced TOML
# commands (/docod:*), 13 workspace skill links, GEMINI.md root context,
# user-owned collision preservation, idempotent reinstall and clean retirement.
GEMINI="$TMP/gemini"
mkdir -p "$GEMINI/.gemini/agents" "$GEMINI/.gemini/commands/docod"
printf '%s\n' '---' 'name: docod-frd' 'description: "mine"' '---' 'user-owned agent' > "$GEMINI/.gemini/agents/docod-frd.md"
printf '%s\n' '# user-owned command' 'description = "mine"' 'prompt = "mine"' > "$GEMINI/.gemini/commands/docod/status.toml"
LC_ALL=C bash "$ROOT/install.sh" "$GEMINI" --adapter gemini >/dev/null
grep -q '^adapter: gemini$' "$GEMINI/docod.yaml" || fail "Gemini adapter not recorded"
grep -q '^user-owned agent$' "$GEMINI/.gemini/agents/docod-frd.md" || fail "user-owned Gemini agent was overwritten"
grep -q '^# user-owned command$' "$GEMINI/.gemini/commands/docod/status.toml" || fail "user-owned Gemini command was overwritten"
assert_count "$(find "$GEMINI/.gemini/agents" -maxdepth 1 -name 'docod-*.md' | wc -l | tr -d ' ')" "28" "Gemini agents including preserved collision"
assert_count "$(find "$GEMINI/.gemini/commands/docod" -maxdepth 1 -name '*.toml' | wc -l | tr -d ' ')" "10" "Gemini commands including preserved collision"
assert_count "$(find "$GEMINI/.gemini/skills" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" "13" "Gemini skill links"
[ -e "$GEMINI/GEMINI.md" ] || fail "missing GEMINI.md"
assert_absent "$GEMINI/.claude/commands"
assert_absent "$GEMINI/.claude/agents"
assert_absent "$GEMINI/.codex/agents"
python3 - "$GEMINI" <<'PY'
import pathlib, sys, tomllib
root = pathlib.Path(sys.argv[1])
expected_cmds = {"status", "start", "continue", "approve", "ws", "run", "report", "lead", "loop", "diagnose"}
found_cmds = {p.stem for p in (root / ".gemini/commands/docod").glob("*.toml")}
assert found_cmds == expected_cmds, f"Gemini commands mismatch: {found_cmds}"
for p in (root / ".gemini/commands/docod").glob("*.toml"):
    with p.open("rb") as fh:
        data = tomllib.load(fh)
    assert data["description"], f"empty description in {p}"
    assert data["prompt"], f"empty prompt in {p}"
    if p.stem in {"continue", "approve", "ws", "run", "lead", "loop", "diagnose"}:
        assert "{{args}}" in data["prompt"], f"missing {{{{args}}}} in {p}"
for p in (root / ".gemini/agents").glob("docod-*.md"):
    text = p.read_bytes().decode("utf-8")
    assert text.startswith("---\n"), f"missing frontmatter in {p}"
PY
# Reinstall is idempotent and mismatch refuses.
bash "$ROOT/install.sh" "$GEMINI" --adapter gemini >/dev/null
if bash "$ROOT/install.sh" "$GEMINI" --adapter codex >/dev/null 2>&1; then
  fail "Gemini adapter mismatch should refuse"
fi
# Switching away retires only DOCOD-owned Gemini surfaces; user-owned namesakes survive.
sed -i.bak 's/^adapter: gemini$/adapter: agents-1/' "$GEMINI/docod.yaml"
rm -f "$GEMINI/docod.yaml.bak"
bash "$ROOT/install.sh" "$GEMINI" --adapter agents-1 >/dev/null
assert_count "$(find "$GEMINI/.gemini/agents" -maxdepth 1 -name 'docod-*.md' | wc -l | tr -d ' ')" "1" "user-owned Gemini agent after adapter switch"
assert_count "$(find "$GEMINI/.gemini/commands/docod" -maxdepth 1 -name '*.toml' | wc -l | tr -d ' ')" "1" "user-owned Gemini command after adapter switch"
grep -q '^user-owned agent$' "$GEMINI/.gemini/agents/docod-frd.md" || fail "adapter switch removed user-owned Gemini agent"
grep -q '^# user-owned command$' "$GEMINI/.gemini/commands/docod/status.toml" || fail "adapter switch removed user-owned Gemini command"
assert_count "$(find "$GEMINI/.gemini/skills" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" "0" "Gemini skill links retired on adapter switch"
assert_absent "$GEMINI/GEMINI.md"

# Google Antigravity materialization: workspace skills in .agents/skills/
# (10 /docod-* slash command skills + 13 normalized craft skills) + workspace
# plugin in .agents/plugins/docod/ (plugin.json, 28 subagents with subagent: true,
# mainAgent: false, explicit tools, and rules/AGENTS.md), no GEMINI.md created,
# collision preservation, idempotent reinstall, and clean retirement.
AGY="$TMP/antigravity"
mkdir -p "$AGY/.agents/plugins/docod/agents" "$AGY/.agents/skills/docod-status"
printf '%s\n' '---' 'name: docod-frd' 'description: "mine"' '---' 'user-owned agy agent' > "$AGY/.agents/plugins/docod/agents/docod-frd.md"
printf '%s\n' '---' 'name: docod-status' 'description: "mine"' '---' 'user-owned agy skill' > "$AGY/.agents/skills/docod-status/SKILL.md"
LC_ALL=C bash "$ROOT/install.sh" "$AGY" --adapter antigravity >/dev/null
grep -q '^adapter: antigravity$' "$AGY/docod.yaml" || fail "Antigravity adapter not recorded"
grep -q '^user-owned agy agent$' "$AGY/.agents/plugins/docod/agents/docod-frd.md" || fail "user-owned Antigravity agent was overwritten"
grep -q '^user-owned agy skill$' "$AGY/.agents/skills/docod-status/SKILL.md" || fail "user-owned Antigravity skill was overwritten"
assert_file "$AGY/.agents/plugins/docod/plugin.json"
assert_file "$AGY/.agents/plugins/docod/rules/AGENTS.md"
assert_absent "$AGY/GEMINI.md"
assert_count "$(find "$AGY/.agents/plugins/docod/agents" -maxdepth 1 -name 'docod-*.md' | wc -l | tr -d ' ')" "28" "Antigravity agents including preserved collision"
assert_count "$(find "$AGY/.agents/skills" -mindepth 2 -maxdepth 2 -name 'SKILL.md' | wc -l | tr -d ' ')" "23" "Antigravity workspace skills (10 cmds + 13 craft)"
assert_absent "$AGY/.agents/plugins/docod/skills"
assert_absent "$AGY/.claude/commands"
assert_absent "$AGY/.claude/agents"
assert_absent "$AGY/.codex/agents"
assert_absent "$AGY/.gemini/commands"
python3 - "$AGY" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
pdir = root / ".agents/plugins/docod"
sdir = root / ".agents/skills"
manifest = json.loads((pdir / "plugin.json").read_text(encoding="utf-8"))
assert manifest["name"] == "docod"
assert manifest["displayName"] == "DOCOD"
assert manifest["version"]
assert manifest["description"]
expected_cmds = {f"docod-{c}" for c in ("status", "start", "continue", "approve", "ws", "run", "report", "lead", "loop", "diagnose")}
found_skills = {p.parent.name for p in sdir.glob("*/SKILL.md")}
assert expected_cmds.issubset(found_skills), f"missing command skills: {expected_cmds - found_skills}"
for p in sdir.glob("*/SKILL.md"):
    text = p.read_bytes().decode("utf-8")
    assert text.startswith("---\n"), f"missing frontmatter in {p}"
    fm = text.split("---\n", 2)[1]
    m_name = re.search(r"^name:\s*(\S+)", fm, re.M)
    m_desc = re.search(r"^description:\s*\S", fm, re.M)
    assert m_name and m_name.group(1) == p.parent.name, f"skill name must match dir in {p}: {m_name and m_name.group(1)}"
    assert m_desc, f"missing description in {p}"
for p in (pdir / "agents").glob("docod-*.md"):
    text = p.read_bytes().decode("utf-8")
    assert text.startswith("---\n"), f"missing frontmatter in {p}"
    if p.name == "docod-frd.md":
        continue
    fm = text.split("---\n", 2)[1]
    assert "subagent: true" in fm, f"missing subagent: true in {p}"
    assert "mainAgent: false" in fm, f"missing mainAgent: false in {p}"
    assert "tools:" in fm and "run_command" in fm and "write_file" in fm, f"missing explicit tools in {p}"
PY
# Reinstall is idempotent and mismatch refuses.
bash "$ROOT/install.sh" "$AGY" --adapter antigravity >/dev/null
if bash "$ROOT/install.sh" "$AGY" --adapter gemini >/dev/null 2>&1; then
  fail "Antigravity adapter mismatch should refuse"
fi
# Switching away retires only DOCOD-owned Antigravity files; user-owned namesakes survive.
sed -i.bak 's/^adapter: antigravity$/adapter: agents-1/' "$AGY/docod.yaml"
rm -f "$AGY/docod.yaml.bak"
bash "$ROOT/install.sh" "$AGY" --adapter agents-1 >/dev/null
assert_count "$(find "$AGY/.agents/plugins/docod/agents" -maxdepth 1 -name 'docod-*.md' | wc -l | tr -d ' ')" "1" "user-owned Antigravity agent after adapter switch"
assert_count "$(find "$AGY/.agents/skills" -mindepth 2 -maxdepth 2 -type f -name 'SKILL.md' | wc -l | tr -d ' ')" "1" "user-owned Antigravity skill after adapter switch"
grep -q '^user-owned agy agent$' "$AGY/.agents/plugins/docod/agents/docod-frd.md" || fail "adapter switch removed user-owned Antigravity agent"
grep -q '^user-owned agy skill$' "$AGY/.agents/skills/docod-status/SKILL.md" || fail "adapter switch removed user-owned Antigravity skill"
assert_absent "$AGY/.agents/plugins/docod/plugin.json"
assert_absent "$AGY/.agents/plugins/docod/rules/AGENTS.md"

# Neutral materialization stays free of vendor-specific agent directories.
NEUTRAL="$TMP/agents-1"
mkdir -p "$NEUTRAL"
DOCOD_INSTALL_FORCE_TAR=1 bash "$ROOT/install.sh" "$NEUTRAL" --adapter agents-1 >/dev/null
grep -q '^adapter: agents-1$' "$NEUTRAL/docod.yaml" || fail "agents-1 adapter not recorded"
assert_absent "$NEUTRAL/.claude/agents"
assert_absent "$NEUTRAL/.codex/agents"
assert_count "$(find "$NEUTRAL/.agents/skills" -mindepth 1 -maxdepth 1 -type l | wc -l | tr -d ' ')" "13" "neutral skill links"
assert_file "$NEUTRAL/.docod/spec/skills/architecture-boundaries/SKILL.md"
assert_absent "$NEUTRAL/.docod/skills"

# Hardening regressions (1.29.2):
# (a) Self-install into the bundle directory itself must be refused.
SELF_BUNDLE="$TMP/self-bundle"
mkdir -p "$SELF_BUNDLE"
(cd "$ROOT" && tar -cf - --exclude .git .) | (cd "$SELF_BUNDLE" && tar -xf -)
if bash "$SELF_BUNDLE/install.sh" "$SELF_BUNDLE" >/dev/null 2>&1; then
  fail "installer allowed installing into the bundle repo itself"
fi

# (b) Claude Code adapter under LC_ALL=C produces valid UTF-8 and valid YAML frontmatter.
CLAUDE_C="$TMP/claude-c"
mkdir -p "$CLAUDE_C"
LC_ALL=C bash "$ROOT/install.sh" "$CLAUDE_C" --adapter claude-code >/dev/null
python3 - "$CLAUDE_C" <<'PY'
import pathlib, sys
root = pathlib.Path(sys.argv[1])
for p in root.glob(".claude/agents/docod-*.md"):
    text = p.read_bytes().decode("utf-8")
    assert text.startswith("---\n"), f"missing frontmatter in {p}"
PY

# (c) docod.yaml with inline YAML comments and unslashed docsRoot parses cleanly.
COMMENTED="$TMP/commented"
mkdir -p "$COMMENTED"
cat > "$COMMENTED/docod.yaml" <<'YAML'
specVersion: "1.30.0"
project:
  name: commented
  spec: ./.docod/spec/
adapter: codex # inline comment
language: en
docsRoot: "docs" # no trailing slash
topology: single
targets:
  app:
    path: .
    stack: []
    tasksRoot: tasks/ # inline comment
YAML
bash "$ROOT/install.sh" "$COMMENTED" >/dev/null
assert_count "$(find "$COMMENTED/.codex/agents" -maxdepth 1 -name 'docod-*.toml' | wc -l | tr -d ' ')" "28" "Codex agents with inline YAML comments"

# (d) CLAUDE.md with an unclosed <!-- docod:begin --> marker must NOT lose user content.
ORPHAN_MARK="$TMP/orphan-mark"
mkdir -p "$ORPHAN_MARK"
printf '# My Project\n<!-- docod:begin -->\nKeep this user note\n' > "$ORPHAN_MARK/CLAUDE.md"
bash "$ROOT/install.sh" "$ORPHAN_MARK" --adapter agents-1 >/dev/null 2>&1
grep -q 'Keep this user note' "$ORPHAN_MARK/CLAUDE.md" || fail "unclosed docod:begin truncated user CLAUDE.md"

# (e) Node < 18.3 (e.g. 18.2.0) warns instead of printing "runtime ok".
OLDNODE_BIN="$TMP/oldnode-bin"
OLDNODE_PROJ="$TMP/oldnode-proj"
mkdir -p "$OLDNODE_BIN" "$OLDNODE_PROJ"
printf '#!/usr/bin/env bash\necho v18.2.0\n' > "$OLDNODE_BIN/node"
chmod +x "$OLDNODE_BIN/node"
OLDNODE_OUT="$(PATH="$OLDNODE_BIN:$PATH" bash "$ROOT/install.sh" "$OLDNODE_PROJ" --adapter agents-1 2>&1)"
printf '%s' "$OLDNODE_OUT" | grep -q 'below the 18.3 floor' || fail "install.sh did not warn on Node 18.2.0"
if printf '%s' "$OLDNODE_OUT" | grep -q 'runtime ok'; then
  fail "install.sh printed runtime ok on Node 18.2.0"
fi

# The namespaced Codex plugin has one setup skill plus the ten public commands.
python3 - "$ROOT" <<'PY'
import json, pathlib, sys
root = pathlib.Path(sys.argv[1])
manifest = json.loads((root / ".codex-plugin" / "plugin.json").read_text())
assert manifest["name"] == "docod"
assert manifest["skills"] == "./skills/"
skills = {p.parent.name for p in (root / "skills").glob("*/SKILL.md")}
assert skills == {"setup-docod", "start", "status", "continue", "approve", "ws", "run", "report", "lead", "loop", "diagnose"}
assert (root / "skills" / "setup-docod").parents[1] == root
PY

echo "✓ adapter install tests passed"
