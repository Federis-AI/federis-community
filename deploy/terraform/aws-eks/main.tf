terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws  = { source = "hashicorp/aws", version = ">= 5.0" }
    helm = { source = "hashicorp/helm", version = ">= 2.12" }
  }
}

provider "aws" {
  region = var.aws_region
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
