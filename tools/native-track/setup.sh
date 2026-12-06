#!/bin/sh
# one-time setup for the native tracker (macOS: uses CoreML; elsewhere it falls back to CPU)
cd "$(dirname "$0")" && python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt
