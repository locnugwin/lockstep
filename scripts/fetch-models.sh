#!/usr/bin/env bash
# Downloads the RTMPose + YOLOX ONNX models (OpenMMLab, Apache-2.0) into public/models/.
# They're too big for git (see .gitignore). Run once: npm run models
set -euo pipefail
cd "$(dirname "$0")/../public" && mkdir -p models && cd models
BASE=https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk
fetch() { # zip-name  output-name
  [ -f "$2" ] && { echo "✓ $2"; return; }
  tmp=$(mktemp -d); echo "↓ $2"
  curl -fsSL "$BASE/$1" -o "$tmp/m.zip" && unzip -q "$tmp/m.zip" -d "$tmp"
  mv "$(find "$tmp" -name '*.onnx' | head -1)" "$2"; rm -rf "$tmp"
}
fetch rtmpose-m_simcc-body7_pt-body7-halpe26_700e-256x192-4d3e73dd_20230605.zip rtmpose-m_halpe26.onnx
fetch yolox_tiny_8xb8-300e_humanart-6f3252f9.zip yolox_tiny_humanart.onnx
fetch yolox_m_8xb8-300e_humanart-c2c7a14a.zip yolox_m_humanart.onnx
