#!/bin/zsh
set -euo pipefail

PROJECT_DIR="/Users/Administrator1/Documents/SyscomCubiShow_v2"
export GOOGLE_APPLICATION_CREDENTIALS="${GOOGLE_APPLICATION_CREDENTIALS:-$PROJECT_DIR/ipo-ai-application-93ff65a10aaa.json}"
export STT_LOCATION="${STT_LOCATION:-asia-northeast1}"
export STT_RECOGNIZER="${STT_RECOGNIZER:-projects/72603805014/locations/asia-northeast1/recognizers/cubi-zh-tw}"
export GEMINI_SCRIPT_TIMEOUT_MS="${GEMINI_SCRIPT_TIMEOUT_MS:-40000}"
export GEMINI_TTS_TIMEOUT_MS="${GEMINI_TTS_TIMEOUT_MS:-70000}"

if [[ -z "${GEMINI_API_KEY:-}" ]]; then
  echo "Missing GEMINI_API_KEY. Please run:"
  echo 'export GEMINI_API_KEY="你的有效 Gemini API Key"'
  exit 1
fi

cd "$PROJECT_DIR"
npm run preflight
npm start
