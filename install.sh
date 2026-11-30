#!/bin/sh
# Installs the zap CLI and the ZAP skill for one selected agent.
#   curl -fsSL https://raw.githubusercontent.com/ErickhReiz/zap/main/install.sh | sh
# or, from a clone: ./install.sh
set -e

REPO="${ZAP_REPO:-https://github.com/ErickhReiz/zap.git}"
DEST="${ZAP_SRC:-$HOME/.zap/src}"
BIN_DIR="${ZAP_BIN_DIR:-$HOME/.local/bin}"
AGENT="claude"
AGENT_SET=0

usage() {
  cat <<'USAGE'
Usage: install.sh [--agent claude|codex]

Default agent: claude
USAGE
}

set_agent() {
  if [ "$AGENT_SET" -eq 1 ]; then
    echo 'install.sh: specify --agent only once' >&2
    usage >&2
    exit 2
  fi
  case "$1" in
    claude|codex) AGENT="$1" ;;
    *)
      echo "install.sh: invalid agent '$1'; choose claude or codex" >&2
      usage >&2
      exit 2
      ;;
  esac
  AGENT_SET=1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --agent)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo 'install.sh: --agent requires claude or codex' >&2
        usage >&2
        exit 2
      fi
      set_agent "$2"
      shift 2
      ;;
    --agent=*)
      set_agent "${1#--agent=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "install.sh: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$AGENT" in
  claude)
    SKILL_ROOT="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"
    AGENT_LABEL="Claude Code"
    ;;
  codex)
    SKILL_ROOT="${CODEX_SKILLS_DIR:-$HOME/.agents/skills}"
    AGENT_LABEL="Codex"
    ;;
  *)
    echo "install.sh: invalid agent '$AGENT'; choose claude or codex" >&2
    usage >&2
    exit 2
    ;;
esac

SKILL_DIR="$SKILL_ROOT/zap"

command -v node >/dev/null 2>&1 || { echo "zap needs Node.js 20+ (https://nodejs.org)"; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || { echo "zap needs Node.js 20+, found $(node -v)"; exit 1; }

here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)
if [ -n "$here" ] && [ -f "$here/bin/zap.js" ]; then
  SRC="$here"
else
  command -v git >/dev/null 2>&1 || { echo "zap needs git to install"; exit 1; }
  if [ -d "$DEST/.git" ]; then git -C "$DEST" pull --ff-only -q; else git clone -q --depth 1 "$REPO" "$DEST"; fi
  SRC="$DEST"
fi

mkdir -p "$BIN_DIR" "$SKILL_DIR"
chmod +x "$SRC/bin/zap.js"
ln -sf "$SRC/bin/zap.js" "$BIN_DIR/zap"
cp "$SRC/skill/zap/SKILL.md" "$SKILL_DIR/SKILL.md"

echo "zap installed: $BIN_DIR/zap"
echo "skill installed for $AGENT_LABEL: $SKILL_DIR/SKILL.md"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "add $BIN_DIR to your PATH";; esac
echo
echo "next:"
echo "  zap init --name <your name>"
echo "  zap start"
echo "  zap invite      # send this token to the other dev"
if [ "$AGENT" = claude ]; then
  echo "then in Claude Code: /zap"
else
  echo 'then in Codex: invoke $zap or choose zap from /skills'
  echo "start a new Codex session to load the skill"
fi
