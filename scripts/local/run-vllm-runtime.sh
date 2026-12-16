#!/usr/bin/env bash
# Serves one model with vLLM's OpenAI-compatible API on HOST:PORT
# (default 127.0.0.1:8000) — the endpoint to register in the platform as a
# vLLM engine (http://localhost:8000/v1). Runs in the foreground; the API's
# GPU Scheduling runs it in the background.
#
#   VLLM_MODEL / FEDERIS_LOCAL_VLLM_MODEL   Hugging Face id (required); Apple
#                                           Silicon: an MLX build, e.g.
#                                           mlx-community/Qwen2.5-3B-Instruct-4bit
#   VLLM_MAX_MODEL_LEN (8192)  VLLM_GPU_MEMORY_UTILIZATION (0.2 metal, 0.9 cuda)
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/local/vllm-runtime-common.sh
source "${ROOT_DIR}/scripts/local/vllm-runtime-common.sh"
MODEL="${VLLM_MODEL:-${FEDERIS_LOCAL_VLLM_MODEL:-}}"
[[ -n "${MODEL}" ]] || { echo "Set VLLM_MODEL (or FEDERIS_LOCAL_VLLM_MODEL) to a Hugging Face model id." >&2; exit 1; }
HOST="${VLLM_HOST:-127.0.0.1}"
PORT="${VLLM_PORT:-8000}"
MAX_MODEL_LEN="${VLLM_MAX_MODEL_LEN:-8192}"
CACHE_DIR="${VLLM_CACHE_DIR:-${ROOT_DIR}/.federis/huggingface-cache}"
CONTAINER_NAME="${VLLM_CONTAINER_NAME:-federis-local-vllm}"
FLAVOR="$(vllm_flavor)"
mkdir -p "${CACHE_DIR}"

if [[ "${FLAVOR}" == metal ]]; then
  command -v vllm >/dev/null 2>&1 || { echo "vLLM-Metal isn't installed — run scripts/local/install-vllm-runtime.sh" >&2; exit 1; }
  export HF_HOME="${CACHE_DIR}"
  exec vllm serve "${MODEL}" --host "${HOST}" --port "${PORT}" \
    --max-model-len "${MAX_MODEL_LEN}" \
    --gpu-memory-utilization "${VLLM_GPU_MEMORY_UTILIZATION:-0.2}"
fi

docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
GPU_ARGS=()
[[ "${FLAVOR}" == cuda ]] && GPU_ARGS=(--gpus all)
exec docker run --rm --name "${CONTAINER_NAME}" ${GPU_ARGS[@]+"${GPU_ARGS[@]}"} \
  -p "${HOST}:${PORT}:8000" --shm-size=4g \
  ${HF_TOKEN:+-e HF_TOKEN="${HF_TOKEN}"} \
  -v "${CACHE_DIR}:/root/.cache/huggingface" \
  "$(vllm_image "${FLAVOR}")" \
  "${MODEL}" --host 0.0.0.0 --port 8000 --max-model-len "${MAX_MODEL_LEN}" \
  ${VLLM_GPU_MEMORY_UTILIZATION:+--gpu-memory-utilization "${VLLM_GPU_MEMORY_UTILIZATION}"}
