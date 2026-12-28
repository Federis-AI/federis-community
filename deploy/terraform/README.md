# Federis AI Terraform / OpenTofu Modules

Starter infrastructure-as-code modules for deploying **Federis AI** via its official Helm chart (`deploy/helm/federis`) onto an **existing** managed Kubernetes cluster, using each cloud provider's native cluster data source to authenticate the `helm` provider:

- [`aws-eks/`](aws-eks/main.tf): Connects to an existing AWS EKS cluster (`aws_eks_cluster` + `aws_eks_cluster_auth`) and installs the Helm release.
- [`gcp-gke/`](gcp-gke/main.tf): Connects to an existing GCP GKE cluster (`google_container_cluster` + `google_client_config`) and installs the Helm release.
- [`azure-aks/`](azure-aks/main.tf): Connects to an existing Azure AKS cluster (`azurerm_kubernetes_cluster`) and installs the Helm release.

## Usage

```bash
cd deploy/terraform/aws-eks   # or gcp-gke / azure-aks
terraform init
terraform plan -var="cluster_name=my-cluster" -var="namespace=federis"
```
