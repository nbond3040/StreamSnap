#!/usr/bin/env bash
# Install NVIDIA's VFX SDK (the `nvidia-vfx` Python package, which carries the RTX Video Super Resolution model) for StreamSnap's
# Live TV, in a Python environment of its own under ~/.local/share/streamsnap/vsr. Nothing is installed system-wide and no sudo is
# used. About 1.2 GB. NVIDIA's licence applies to the package.
#
# Needs: an NVIDIA RTX card (20-series or newer; 30-series or newer officially) and driver 570.190+, 580.82+ or 590.44+, and python3.
#   bin/install-vsr.sh            install (or update), then test it on the card
#   bin/install-vsr.sh --remove   delete it again
# Restart StreamSnap afterwards: the AI button appears in the Live TV player.
set -euo pipefail

DEST="${XDG_DATA_HOME:-$HOME/.local/share}/streamsnap/vsr"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${1:-}" == "--remove" ]]; then
  rm -rf -- "$DEST"; echo "Removed $DEST"; exit 0
fi

command -v nvidia-smi >/dev/null || { echo "No NVIDIA driver found (nvidia-smi)." >&2; exit 1; }
drv="$(nvidia-smi --query-gpu=driver_version --format=csv,noheader | head -1)"
echo "NVIDIA driver $drv on $(nvidia-smi --query-gpu=name --format=csv,noheader | head -1)"
IFS=. read -r major minor _ <<<"$drv"
ok=0
if (( major > 590 )) || { (( major == 590 )) && (( minor >= 44 )); }; then ok=1
elif (( major == 580 )) && (( minor >= 82 )); then ok=1
elif (( major == 570 )) && (( minor >= 190 )); then ok=1
fi
(( ok )) || { echo "The VFX SDK needs driver 570.190+, 580.82+ or 590.44+." >&2; exit 1; }

command -v python3 >/dev/null || { echo "python3 is needed." >&2; exit 1; }
mkdir -p "$(dirname "$DEST")"
[[ -x "$DEST/bin/python" ]] || python3 -m venv "$DEST"
"$DEST/bin/python" -m pip install --quiet --upgrade pip
# nvidia-vfx: the SDK and its model; cupy: hands frames to it on the card; numpy: frame buffers
"$DEST/bin/python" -m pip install --quiet --upgrade nvidia-vfx cupy-cuda12x numpy nvidia-cuda-runtime-cu12 nvidia-cuda-nvrtc-cu12

echo "Testing it on the card (the first run prepares the models for this card, which can take a minute)…"
"$DEST/bin/python" -I "$HERE/src/vsr/worker.py" --check
echo "Installed in $DEST. Restart StreamSnap; the AI button then shows in the Live TV player."
