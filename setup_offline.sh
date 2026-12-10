#!/usr/bin/env bash
# One-time setup (needs internet ONCE). After this, everything runs offline.
#   ./setup_offline.sh          -> batch digitizer only
#   ./setup_offline.sh --gui    -> also build the WebPlotDigitizer GUI for offline use
set -e
cd "$(dirname "$0")"

WPD_COMMIT=3a3ecb11606945d0701c8a488777e6861be70056   # version this script was tested with

if [ ! -d WebPlotDigitizer ]; then
  git clone https://github.com/automeris-io/WebPlotDigitizer.git
fi
( cd WebPlotDigitizer && git fetch --depth 1 origin "$WPD_COMMIT" 2>/dev/null || true; git checkout -q "$WPD_COMMIT" || echo "Using current WPD checkout" )

npm install --no-audit --no-fund        # pngjs + jpeg-js (pure JS, no native build)

if [ "$1" = "--gui" ]; then
  echo "Building WebPlotDigitizer GUI (needs Python 3 with jinja2 + babel: pip install jinja2 babel)"
  cd WebPlotDigitizer
  npm install --no-audit --no-fund
  npm run build
  echo
  echo "GUI built. Start it any time (offline) with:"
  echo "  cd WebPlotDigitizer && npx http-server -p 8080   then open http://localhost:8080/offline.html"
fi

echo
echo "Done. Test: node iex_wpd_batch.js --input samples --out digitized_test"
