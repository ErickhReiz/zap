#!/bin/sh
# Installs the zap CLI and the /zap skill for Claude Code.
#   curl -fsSL https://raw.githubusercontent.com/ErickhReiz/zap/main/install.sh | sh
# or, from a clone: ./install.sh
set -e

REPO="${ZAP_REPO:-https://github.com/ErickhReiz/zap.git}"
DEST="${ZAP_SRC:-$HOME/.zap/src}"
BIN_DIR="${ZAP_BIN_DIR:-$HOME/.local/bin}"
SKILL_DIR="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}/zap"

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
echo "skill installed: $SKILL_DIR/SKILL.md"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) echo "add $BIN_DIR to your PATH";; esac
echo
echo "next:"
echo "  zap init --name <your name>"
echo "  zap start"
echo "  zap invite      # send this token to the other dev"
echo "then in Claude Code: /zap"
