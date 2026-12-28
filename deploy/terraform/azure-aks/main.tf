terraform {
  required_version = ">= 1.6.0"
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = ">= 3.90" }
    helm    = { source = "hashicorp/helm", version = ">= 2.12, < 3.0" }
  }
}

provider "azurerm" {
  features {}
}

data "azurerm_kubernetes_cluster" "target" {
  name                = var.cluster_name
  resource_group_name = var.resource_group_name
}

provider "helm" {
  kubernetes {
    host                   = data.azurerm_kubernetes_cluster.target.kube_config[0].host
    client_certificate     = base64decode(data.azurerm_kubernetes_cluster.target.kube_config[0].client_certificate)
    client_key             = base64decode(data.azurerm_kubernetes_cluster.target.kube_config[0].client_key)
    cluster_ca_certificate = base64decode(data.azurerm_kubernetes_cluster.target.kube_config[0].cluster_ca_certificate)
  }
}

resource "helm_release" "federis" {
  name             = var.release_name
  chart            = "${path.module}/../../helm/federis"
  namespace        = var.namespace
  create_namespace = true

  set {
    name  = "api.existingSecret"
    value = var.existing_secret
  }
}
