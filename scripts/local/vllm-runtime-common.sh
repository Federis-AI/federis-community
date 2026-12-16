# Shared by the scripts/local vLLM scripts: which vLLM runs on this machine.
#   metal  — Apple Silicon: vLLM-Metal, native on the GPU (Homebrew:
#            vllm-project/vllm-metal); Docker on macOS can't reach the GPU.
#   cuda   — Linux with an NVIDIA GPU: the official vllm/vllm-openai image.
#   cpu    — anything else: vLLM's CPU image.
vllm_flavor() {
  if [[ "$(uname -s)" == "Darwin" && "$(uname -m)" == "arm64" ]]; then echo metal
  elif command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1; then echo cuda
  else echo cpu
  fi
}
vllm_image() {
  case "$1" in
    cuda) echo "${VLLM_IMAGE:-vllm/vllm-openai:v0.14.0}" ;;
    *) echo "${VLLM_IMAGE:-vllm/vllm-openai-cpu:latest-$( [[ "$(uname -m)" == "arm64" || "$(uname -m)" == "aarch64" ]] && echo arm64 || echo x86_64)}" ;;
  esac
}
