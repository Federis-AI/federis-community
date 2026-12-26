# HPC & Slurm Cluster Deployment Guide (vLLM + Federis)

This guide shows university AI labs and research institutes how to run **Federis AI** in front of a shared **Slurm-managed vLLM** cluster, giving each researcher or lab group scoped API keys, token budgets, and a tamper-evident audit trail without exposing raw GPU nodes.

## 1. Launch vLLM on a GPU Node via Slurm

Save as `vllm-server.sbatch` and submit with `sbatch vllm-server.sbatch`:

```bash
#!/usr/bin/env bash
#SBATCH --job-name=federis-vllm
#SBATCH --partition=gpu
#SBATCH --gres=gpu:1
#SBATCH --cpus-per-task=8
#SBATCH --mem=48G
#SBATCH --time=24:00:00
#SBATCH --output=logs/vllm-%j.out

module load cuda/12.4
source /scratch/$USER/venvs/vllm/bin/activate

MODEL_PATH="${MODEL_PATH:-/scratch/shared/models/Llama-3.1-8B-Instruct}"
PORT="${VLLM_PORT:-8000}"

echo "Starting vLLM on $(hostname):${PORT} with ${MODEL_PATH}"
python -m vllm.entrypoints.openai.api_server \
  --model "${MODEL_PATH}" \
  --host 0.0.0.0 \
  --port "${PORT}" \
  --tensor-parallel-size 1
```

Note the compute node hostname from `squeue -u $USER` (e.g., `gpu-node-04`).

## 2. Run Federis Control Plane on a Login/Service Node

On a service node with rootless Docker or Apptainer/Singularity, point Federis's inference gateway at the Slurm compute node:

```bash
export FEDERIS_INFERENCE_GATEWAY_MODE=vllm
export FEDERIS_INFERENCE_GATEWAY_VLLM_URL="http://gpu-node-04:8000"
docker compose up -d
```

For air-gapped clusters, pre-pull the images on a connected bastion, export them with `docker save`, and load them on the cluster node (`docker load` or `apptainer pull docker-archive://...`).

## 3. Per-Researcher Quotas & Auditability

1. Open the Admin Console (`http://localhost:5174`) or call the Admin API to create a **Department / Lab Group** and **Developer API Key** per researcher or project.
2. Configure **Token Budgets** per key or department so runaway evaluation scripts cannot starve shared GPU nodes.
3. Export hash-chained audit logs (`/api/v1/audit`) for reproducible experiment provenance.
