# HPC & Slurm Cluster Deployment Guide (vLLM + Federis)

This guide shows university AI labs and research institutes how to run **Federis AI** in front of a shared **Slurm-managed vLLM** cluster, giving each researcher or lab group scoped API keys, token budgets, and a tamper-evident audit trail without exposing raw GPU nodes.

## 1. Launch Multi-GPU vLLM on a Compute Node via Slurm

Save as `vllm-server.sbatch` and submit with `sbatch vllm-server.sbatch`:

```bash
#!/usr/bin/env bash
#SBATCH --job-name=federis-vllm
#SBATCH --partition=gpu
#SBATCH --gres=gpu:2
#SBATCH --cpus-per-task=16
#SBATCH --mem=96G
#SBATCH --time=24:00:00
#SBATCH --output=logs/vllm-%j.out

module load cuda/12.4
source /scratch/$USER/venvs/vllm/bin/activate

MODEL_PATH="${MODEL_PATH:-/scratch/shared/models/Llama-3.1-70B-Instruct}"
PORT="${VLLM_PORT:-8000}"

echo "Starting vLLM on $(hostname):${PORT} with ${MODEL_PATH}"
python -m vllm.entrypoints.openai.api_server \
  --model "${MODEL_PATH}" \
  --host 0.0.0.0 \
  --port "${PORT}" \
  --tensor-parallel-size 2
```

Check the assigned compute node with `squeue -u $USER` (e.g., `gpu-node-04`).

## 2. Run Federis on a Service Node (Rootless Docker or Apptainer)

### Option A: Rootless Docker Compose

```bash
export FEDERIS_INFERENCE_GATEWAY_MODE=vllm
export FEDERIS_INFERENCE_GATEWAY_VLLM_URL="http://gpu-node-04:8000"
docker compose up -d
```

### Option B: Air-Gapped Apptainer / Singularity

On a connected bastion, save and convert the images:

```bash
apptainer build federis-api.sif docker://ghcr.io/federis-ai/api:latest
apptainer build federis-inference-gateway.sif docker://ghcr.io/federis-ai/inference-gateway:latest
```

Run on the cluster service node:

```bash
apptainer exec --env FEDERIS_INFERENCE_GATEWAY_MODE=vllm,FEDERIS_INFERENCE_GATEWAY_VLLM_URL=http://gpu-node-04:8000 \
  federis-inference-gateway.sif node dist/server.js
```

## 3. Per-Researcher Quotas, Auditability & Metrics

1. Create a **Department / Lab Group** and **Developer API Key** per researcher or grant in the Admin Console (`http://localhost:5174`).
2. Set **Token Budgets** per key so runaway evaluation scripts cannot starve shared GPU nodes.
3. Scrape `/metrics` on `api` (`:4000/metrics`) and `inference-gateway` (`:8081/metrics`) with Prometheus to track lab GPU utilization and per-group token consumption.
4. Export hash-chained audit logs (`GET /api/audit`) for reproducible experiment provenance.
