# =============================================================================
# Outputs
# =============================================================================

output "instance_id" {
  description = "EC2 instance ID"
  value       = aws_instance.agent0.id
}

output "instance_private_ip" {
  description = "Private IP address of the EC2 instance"
  value       = aws_instance.agent0.private_ip
}

output "instance_public_ip" {
  description = "Public IP address (Elastic IP) of the EC2 instance"
  value       = aws_eip.agent0.public_ip
}

output "security_group_id" {
  description = "Security group ID"
  value       = aws_security_group.agent0.id
}

output "iam_role_arn" {
  description = "IAM role ARN for the EC2 instance"
  value       = aws_iam_role.agent0.arn
}

output "ssh_command" {
  description = "SSH command to connect to the instance"
  value       = "ssh -i ~/.ssh/${var.key_name}.pem ubuntu@${aws_eip.agent0.public_ip}"
}

output "ansible_inventory_entry" {
  description = "Ansible inventory entry for this host"
  value       = <<-EOF
    [agent0]
    ${aws_eip.agent0.public_ip} ansible_user=ubuntu ansible_ssh_private_key_file=~/.ssh/${var.key_name}.pem
  EOF
}
