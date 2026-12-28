variable "cluster_name" {
  type        = string
  description = "Name of the existing Azure AKS cluster to deploy Federis into."
}

variable "resource_group_name" {
  type        = string
  description = "Azure resource group containing the target AKS cluster."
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
