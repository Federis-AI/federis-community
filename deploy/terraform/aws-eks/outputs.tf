output "release_name" {
  value = helm_release.federis.name
}

output "namespace" {
  value = helm_release.federis.namespace
}
