# OpenBao ACL policy `godseye-hermes-bindings-render` (installed by p19-activate-hermes.sh).
# Narrower replacement for `godseye-bindings-render.hcl`: the renderer AppRole may read exactly the provider
# documents it renders (the OpenAI Hermes binding, one optional binding per other Hermes provider - ADR-026 -,
# the optional OpenAI subscription credential and the coding binding), and their metadata (version and timestamps only, never values) so the activation
# script can check presence without reading a key. No list, no write, no other path.
path "godseye/data/bindings/hermes" {
  capabilities = ["read"]
}
path "godseye/data/bindings/hermes-anthropic" {
  capabilities = ["read"]
}
path "godseye/data/bindings/hermes-gemini" {
  capabilities = ["read"]
}
path "godseye/data/bindings/hermes-mistral" {
  capabilities = ["read"]
}
path "godseye/data/bindings/hermes-openrouter" {
  capabilities = ["read"]
}
path "godseye/data/bindings/hermes-openai-subscription" {
  capabilities = ["read"]
}
path "godseye/data/bindings/coding" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/hermes" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/hermes-anthropic" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/hermes-gemini" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/hermes-mistral" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/hermes-openrouter" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/hermes-openai-subscription" {
  capabilities = ["read"]
}
path "godseye/metadata/bindings/coding" {
  capabilities = ["read"]
}
# The `bao kv` CLI used by render-bindings.sh resolves the mount's KV version here first.
path "sys/internal/ui/mounts/godseye" {
  capabilities = ["read"]
}
