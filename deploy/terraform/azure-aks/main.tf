terraform {
  required_version = ">= 1.6.0"
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = ">= 3.90" }
    helm    = { source = "hashicorp/helm", version = ">= 2.12" }
  }
}

provider "azurerm" {
  features {}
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
