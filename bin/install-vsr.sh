#!/usr/bin/env bash
# Install NVIDIA's VFX SDK (the `nvidia-vfx` Python package, which carries the RTX Video Super Resolution model) for StreamSnap's
# Live TV, in a Python environment of its own under ~/.local/share/streamsnap/vsr. Nothing is installed system-wide and no sudo is
# used. About 1.2 GB. NVIDIA's licence applies to the package.
#
# Needs: an NVIDIA RTX card (20-series or newer; 30-series or newer officially) and driver 570.190+, 580.82+ or 590.44+, and python3.
#   bin/install-vsr.sh            install (or update, or repair after a system upgrade), then test it on the card
#   bin/install-vsr.sh --remove   delete it again
# Restart StreamSnap afterwards (or Settings > Live TV > Check again): the AI button appears in the Live TV player.
#
# A system upgrade that moves to a new Python (Fedora 45) leaves the environment pointing at a Python that's gone: run this again.
# It builds a fresh environment beside the old one and swaps it in only once the test on the card passes. NVIDIA publishes the SDK
# for some Python versions only: when it has none for the system's Python, an older one installed alongside is tried
# (python3.13, python3.12, ...; on Fedora: sudo dnf install python3.13). STREAMSNAP_VSR_PYTHON3=/path/to/python picks one.
set -euo pipefail

DEST="${XDG_DATA_HOME:-$HOME/.local/share}/streamsnap/vsr"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ "${1:-}" == "--remove" ]]; then
  rm -rf -- "$DEST" "$DEST.new"; echo "Removed $DEST"; exit 0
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

# The Pythons to try: the one asked for, else the system's, then older ones installed alongside (newest first), each version once
candidates=()
if [[ -n "${STREAMSNAP_VSR_PYTHON3:-}" ]]; then candidates=("$STREAMSNAP_VSR_PYTHON3")
else for p in python3 python3.14 python3.13 python3.12 python3.11 python3.10; do command -v "$p" >/dev/null && candidates+=("$(command -v "$p")"); done
fi
(( ${#candidates[@]} )) || { echo "python3 is needed." >&2; exit 1; }
seen=" "
versions=()
for p in "${candidates[@]}"; do
  v="$("$p" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" || continue
  [[ "$seen" == *" $v "* ]] && continue
  seen+="$v "; versions+=("$p")
done

# What the current environment runs (nothing, when its Python is gone)
have=""
[[ -x "$DEST/bin/python" ]] && have="$("$DEST/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)"
[[ -e "$DEST" && -z "$have" ]] && echo "The current installation no longer runs (its Python was removed by a system upgrade): building a fresh one."

mkdir -p "$(dirname "$DEST")"
for py in "${versions[@]}"; do
  v="$("$py" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
  echo "Trying Python $v ($py)…"
  rm -rf -- "$DEST.new"
  "$py" -m venv "$DEST.new" || { echo "  couldn't make an environment with it (python$v -m venv)"; continue; }
  "$DEST.new/bin/python" -m pip install --quiet --upgrade pip || { echo "  pip failed"; continue; }
  # nvidia-vfx: the SDK and its model; cupy: hands frames to it on the card; numpy: frame buffers
  if ! "$DEST.new/bin/python" -m pip install --quiet --upgrade nvidia-vfx cupy-cuda12x numpy nvidia-cuda-runtime-cu12 nvidia-cuda-nvrtc-cu12; then
    echo "  NVIDIA's packages didn't install for Python $v (they're published for some versions only)."; continue
  fi
  echo "Testing it on the card (the first run prepares the models for this card, which can take a minute)…"
  if "$DEST.new/bin/python" -I "$HERE/src/vsr/worker.py" --check; then
    rm -rf -- "$DEST.old"; [[ -e "$DEST" ]] && mv -- "$DEST" "$DEST.old"
    mv -- "$DEST.new" "$DEST"; rm -rf -- "$DEST.old"
    echo "Installed in $DEST (Python $v). Restart StreamSnap, or Settings > Live TV > Check again: the AI button then shows in the Live TV player."
    exit 0
  fi
  echo "  the test on the card failed with Python $v."
done
rm -rf -- "$DEST.new"
echo >&2
echo "Couldn't set up the VFX SDK with any Python here (tried: ${seen# })." >&2
echo "NVIDIA may not publish it for this system's Python yet. Install an older Python alongside it and run this again:" >&2
echo "  Fedora: sudo dnf install python3.13      Ubuntu/Debian: sudo apt install python3.12-venv" >&2
[[ -e "$DEST" ]] && echo "(The previous installation was left as it was.)" >&2
exit 1
