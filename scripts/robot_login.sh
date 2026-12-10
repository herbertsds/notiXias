#!/usr/bin/env bash
# Login manual no X para o robô (no seu computador). Instala o Camoufox num ambiente isolado na primeira vez.
set -euo pipefail
cd "$(dirname "$0")/.."
if ! .venv-robot/bin/python -c "import camoufox" 2>/dev/null; then  # primeira vez, ou ambiente antigo (Playwright)
  python3 -m venv .venv-robot
  .venv-robot/bin/pip install --quiet camoufox==0.5.9
  .venv-robot/bin/python -m camoufox fetch
fi
.venv-robot/bin/python robot/login.py
