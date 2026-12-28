variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "cluster_name" {
  type        = string
  description = "Name of the existing AWS EKS cluster to deploy Federis into."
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
