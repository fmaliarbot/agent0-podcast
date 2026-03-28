# =============================================================================
# General Settings
# =============================================================================

variable "aws_region" {
  type        = string
  default     = "us-east-2"
  description = "AWS region to deploy to"
}

variable "environment" {
  type        = string
  default     = "development"
  description = "Environment name (development, staging, production)"
}

# =============================================================================
# EC2 Instance Settings
# =============================================================================

variable "instance_type" {
  type        = string
  default     = "m6i.large"
  description = "EC2 instance type. Recommended: m6i.large (2 vCPU, 8GB RAM) for Claude sessions"
}

variable "key_name" {
  type        = string
  default     = "bastion-development"
  description = "SSH key pair name for EC2 access"
}

variable "root_volume_size" {
  type        = number
  default     = 100
  description = "Root EBS volume size in GB. Needs space for repos, worktrees, and Claude"
}

variable "ubuntu_version" {
  type        = string
  default     = "22.04"
  description = "Ubuntu LTS version"
}

# =============================================================================
# VPC Settings
# =============================================================================

variable "vpc_name" {
  type        = string
  default     = "fanatics-live"
  description = "Name tag of the VPC to deploy into"
}

variable "subnet_name" {
  type        = string
  default     = "fanatics-live-public-us-east-2a"
  description = "Name tag of the subnet to deploy into"
}

# =============================================================================
# Application Settings
# =============================================================================

variable "max_worktrees" {
  type        = number
  default     = 10
  description = "Maximum number of parallel investigation worktrees"
}

variable "nats_url" {
  type        = string
  default     = "nats://connect.ngs.global"
  description = "NATS server URL"
}
