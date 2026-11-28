# OpenTofu (>= 1.7) client-side state & plan encryption configuration
# Set TF_VAR_state_passphrase in your CI/CD vault before running `tofu init && tofu apply`.

variable "state_passphrase" {
  description = "Passphrase for OpenTofu native AES-GCM client-side state encryption (min 16 chars)."
  type        = string
  sensitive   = true
}

terraform {
  encryption {
    key_provider "pbkdf2" "bridge_state_key" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "state_cipher" {
      keys = key_provider.pbkdf2.bridge_state_key
    }
    state {
      method   = method.aes_gcm.state_cipher
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state_cipher
      enforced = true
    }
  }
}
