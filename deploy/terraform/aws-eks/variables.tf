variable "aws_region" {
  type    = string
  default = "us-east-1"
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
