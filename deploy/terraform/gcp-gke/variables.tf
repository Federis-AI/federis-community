variable "project_id" {
  type        = string
  description = "GCP project ID containing the target GKE cluster."
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "cluster_name" {
  type        = string
  description = "Name of the existing GKE cluster to deploy Federis into."
}

variable "release_name" {
  type    = string
  default = "federis"
}

variable "namespace" {
  type    = string
  default = "federis"
}

variable "existing_secret" {
  type    = string
  default = "federis-api-secrets"
}
