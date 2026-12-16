#!/usr/bin/env bash
# Installs the vLLM engine this machine can run (see vllm-runtime-common.sh)
# and pre-downloads VLLM_MODELS (comma-separated Hugging Face ids) into the
# local Hugging Face cache, so the first start doesn't wait on a download.
# vLLM is an external Apache-2.0 engine the platform integrates with, not a
# bundled component.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/local/vllm-runtime-common.sh
source "${ROOT_DIR}/scripts/local/vllm-runtime-common.sh"
CACHE_DIR="${VLLM_CACHE_DIR:-${ROOT_DIR}/.federis/huggingface-cache}"
MODELS_CSV="${VLLM_MODELS:-}"
FLAVOR="$(vllm_flavor)"
mkdir -p "${CACHE_DIR}"
log() { echo "[federis-vllm-install] $*"; }

if [[ "${FLAVOR}" == metal ]]; then
  if ! command -v vllm >/dev/null 2>&1; then
    log "Installing vLLM-Metal (Homebrew)"
    brew tap vllm-project/vllm-metal https://github.com/vllm-project/vllm-metal
    brew install vllm-project/vllm-metal/vllm-metal
  fi
  PYTHON="$(brew --prefix vllm-metal)/libexec/bin/python"
else
  IMAGE="$(vllm_image "${FLAVOR}")"
  log "Pulling ${IMAGE} (${FLAVOR})"
  docker pull "${IMAGE}"
fi

IFS="," read -r -a MODELS <<< "${MODELS_CSV}"
for model in "${MODELS[@]}"; do
  model="$(echo "${model}" | xargs)"
  [[ -n "${model}" ]] || continue
  log "Downloading ${model} into ${CACHE_DIR}"
  if [[ "${FLAVOR}" == metal ]]; then
    HF_HOME="${CACHE_DIR}" HF_MODEL_ID="${model}" "${PYTHON}" -c "import os; from huggingface_hub import snapshot_download; snapshot_download(repo_id=os.environ['HF_MODEL_ID'])"
  else
    docker run --rm --entrypoint python3 ${HF_TOKEN:+-e HF_TOKEN="${HF_TOKEN}"} -e HF_MODEL_ID="${model}" \
      -v "${CACHE_DIR}:/root/.cache/huggingface" "${IMAGE}" \
      -c "import os; from huggingface_hub import snapshot_download; snapshot_download(repo_id=os.environ['HF_MODEL_ID'])"
  fi
done
log "Done (${FLAVOR})."
