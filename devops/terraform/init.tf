terraform {
  required_version = ">= 1.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    bucket               = "tf-state-334500011320-us-east-2"
    key                  = "development/us-east-2/applications/agent0/terraform.tfstate"
    region               = "us-east-2"
    skip_metadata_api_check = true
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Environment = var.environment
      Project     = "agent0"
      Owner       = "devops"
      ManagedBy   = "terraform"
    }
  }
}
