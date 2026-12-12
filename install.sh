#!/usr/bin/env bash
set -euo pipefail

HERDR_HOME="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
MOD_DST="$HERDR_HOME/mods/usage"

mkdir -p "$MOD_DST"
cp "$SRC_DIR/mods/usage/"{main.js,mod.json,collect.py,gauge.svg,refresh.svg} "$MOD_DST/"

herdr-app check "$MOD_DST"

LAYOUT_FILE="$HERDR_HOME/layouts/main-usage.json"
if [ ! -f "$LAYOUT_FILE" ]; then
  herdr-app do layout.clone --name main --as main-usage >/dev/null
  python3 - "$LAYOUT_FILE" <<'PY'
import json, sys

path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    doc = json.load(f)

def inject(node):
    children = node.get("children")
    if isinstance(children, list):
        for i, child in enumerate(children):
            if isinstance(child, dict) and child.get("id") == "sidebar-footer":
                if not any(isinstance(c, dict) and c.get("id") == "sidebar-usage" for c in children):
                    children.insert(i, {
                        "id": "sidebar-usage",
                        "type": "block",
                        "content": {"mod": "usage", "props": {"part": "bar"}},
                        "size": {"px": 30},
                    })
                return True
            if isinstance(child, dict) and inject(child):
                return True
    return False

inject(doc)
with open(path, "w", encoding="utf-8") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
PY
  echo "Created and activated personal layout: main-usage"
else
  echo "Updated mod at $MOD_DST (existing layout $LAYOUT_FILE kept untouched)"
fi
