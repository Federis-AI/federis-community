terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = { source = "hashicorp/google", version = ">= 5.0" }
    helm   = { source = "hashicorp/helm", version = ">= 2.12, < 3.0" }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

data "google_client_config" "default" {}

data "google_container_cluster" "target" {
  name     = var.cluster_name
  location = var.region
}

provider "helm" {
  kubernetes {
    host                   = "https://${data.google_container_cluster.target.endpoint}"
    cluster_ca_certificate = base64decode(data.google_container_cluster.target.master_auth[0].cluster_ca_certificate)
    token                  = data.google_client_config.default.access_token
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
