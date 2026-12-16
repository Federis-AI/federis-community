#!/usr/bin/env bash
# Stops the vLLM that run-vllm-runtime.sh started: the native vLLM-Metal
# server, or the Docker container on other machines.
set -euo pipefail
CONTAINER_NAME="${VLLM_CONTAINER_NAME:-federis-local-vllm}"
if pkill -f "vllm serve" 2>/dev/null; then echo "[federis-vllm-stop] Stopped vLLM"; fi
if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "${CONTAINER_NAME}"; then
  docker rm -f "${CONTAINER_NAME}" >/dev/null
  echo "[federis-vllm-stop] Removed ${CONTAINER_NAME}"
fi
