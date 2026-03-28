# =============================================================================
# Data Sources
# =============================================================================

# Get Ubuntu 22.04 LTS AMI (x86_64 for m6i instances)
data "aws_ssm_parameter" "ubuntu_ami" {
  name = "/aws/service/canonical/ubuntu/server/${var.ubuntu_version}/stable/current/amd64/hvm/ebs-gp2/ami-id"
}

# VPC lookup
data "aws_vpc" "this" {
  filter {
    name   = "tag:Name"
    values = [var.vpc_name]
  }
}

# Subnet lookup
data "aws_subnet" "this" {
  vpc_id = data.aws_vpc.this.id
  filter {
    name   = "tag:Name"
    values = [var.subnet_name]
  }
}

# Default security group
data "aws_security_group" "default" {
  name   = "default"
  vpc_id = data.aws_vpc.this.id
}

# =============================================================================
# Security Groups
# =============================================================================

resource "aws_security_group" "agent0" {
  name        = "agent0-${var.environment}"
  description = "Security group for Agent0 investigation daemon"
  vpc_id      = data.aws_vpc.this.id

  # SSH access
  ingress {
    description = "SSH"
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]  # Consider restricting to VPN/office IPs
  }

  # All outbound traffic (for NATS, Slack, Datadog, GitHub, etc.)
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "agent0-${var.environment}"
  }
}

# =============================================================================
# IAM Role for EC2 (Secrets Manager, SSM, CloudWatch)
# =============================================================================

resource "aws_iam_role" "agent0" {
  name = "agent0-ec2-role-${var.environment}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Action = "sts:AssumeRole"
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
      }
    ]
  })

  tags = {
    Name = "agent0-ec2-role-${var.environment}"
  }
}

# Policy for AWS Secrets Manager access
resource "aws_iam_role_policy" "secrets_access" {
  name = "agent0-secrets-access"
  role = aws_iam_role.agent0.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret"
        ]
        Resource = [
          "arn:aws:secretsmanager:${var.aws_region}:*:secret:agent0/*"
        ]
      }
    ]
  })
}

# Policy for SSM Parameter Store access (for ejson keys, etc.)
resource "aws_iam_role_policy" "ssm_access" {
  name = "agent0-ssm-access"
  role = aws_iam_role.agent0.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath"
        ]
        Resource = [
          "arn:aws:ssm:${var.aws_region}:*:parameter/agent0/*"
        ]
      }
    ]
  })
}

# Policy for CloudWatch Logs
resource "aws_iam_role_policy" "cloudwatch_logs" {
  name = "agent0-cloudwatch-logs"
  role = aws_iam_role.agent0.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
          "logs:DescribeLogStreams"
        ]
        Resource = [
          "arn:aws:logs:${var.aws_region}:*:log-group:/agent0/*"
        ]
      }
    ]
  })
}

# Attach SSM managed policy for Session Manager access
resource "aws_iam_role_policy_attachment" "ssm_managed" {
  role       = aws_iam_role.agent0.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

# Instance profile
resource "aws_iam_instance_profile" "agent0" {
  name = "agent0-instance-profile-${var.environment}"
  role = aws_iam_role.agent0.name
}

# =============================================================================
# EC2 Instance
# =============================================================================

resource "aws_instance" "agent0" {
  ami                         = data.aws_ssm_parameter.ubuntu_ami.value
  instance_type               = var.instance_type
  subnet_id                   = data.aws_subnet.this.id
  associate_public_ip_address = true
  iam_instance_profile        = aws_iam_instance_profile.agent0.name
  key_name                    = var.key_name

  vpc_security_group_ids = [
    data.aws_security_group.default.id,
    aws_security_group.agent0.id
  ]

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_size
    encrypted             = true
    delete_on_termination = true

    tags = {
      Name = "agent0-root-${var.environment}"
    }
  }

  # User data script for initial setup
  user_data = <<-EOF
    #!/bin/bash
    set -e

    # Update system
    apt-get update
    apt-get upgrade -y

    # Install basic dependencies
    apt-get install -y \
      curl \
      git \
      jq \
      unzip \
      build-essential \
      mariadb-client \
      postgresql-client

    # Install Node.js 20
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs

    # Install pnpm
    npm install -g pnpm

    # Create ubuntu user home directories
    mkdir -p /home/ubuntu/.claude
    mkdir -p /home/ubuntu/.nats
    chown -R ubuntu:ubuntu /home/ubuntu

    # Signal completion
    touch /tmp/user-data-complete
  EOF

  tags = {
    Name = "agent0-${var.environment}"
  }

  lifecycle {
    ignore_changes = [ami]  # Don't replace instance on AMI updates
  }
}

# =============================================================================
# Elastic IP (optional - for stable IP)
# =============================================================================

resource "aws_eip" "agent0" {
  instance = aws_instance.agent0.id
  domain   = "vpc"

  tags = {
    Name = "agent0-eip-${var.environment}"
  }
}
