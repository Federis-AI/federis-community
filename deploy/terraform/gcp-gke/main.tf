terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = { source = "hashicorp/google", version = ">= 5.0" }
    helm   = { source = "hashicorp/helm", version = ">= 2.12" }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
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
