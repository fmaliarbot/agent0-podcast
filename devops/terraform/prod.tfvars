# =============================================================================
# Production Environment Configuration
# =============================================================================
#
# Usage:
#   terraform plan -var-file=prod.tfvars
#   terraform apply -var-file=prod.tfvars
#

# Region - same as live-api production for lowest latency to RDS
aws_region = "us-west-2"

# Environment
environment = "production"

# Instance type - m6i.xlarge for Ollama (4 vCPU, 16GB RAM)
instance_type = "m6i.xlarge"

# SSH key - production bastion key
key_name = "bastion-development"

# VPC Settings - fanatics-live production VPC in us-west-2
vpc_name    = "fanatics-live"
subnet_name = "fanatics-live-public-us-west-2a"

# Disk - 100GB for repos, worktrees, and Ollama models
root_volume_size = 100

# NATS - localhost since we're self-hosting
nats_url = "nats://localhost:4222"
