# Federis AI Terraform / OpenTofu Modules

Starter infrastructure-as-code modules for deploying **Federis AI** via its official Helm chart (`deploy/helm/federis`) onto managed Kubernetes clusters:

- [`aws-eks/`](aws-eks/main.tf): AWS EKS + Helm release
- [`gcp-gke/`](gcp-gke/main.tf): GCP GKE Autopilot + Helm release
- [`azure-aks/`](azure-aks/main.tf): Azure AKS + Helm release

## Usage

```bash
cd deploy/terraform/aws-eks   # or gcp-gke / azure-aks
terraform init
terraform plan -var="namespace=federis"
```
