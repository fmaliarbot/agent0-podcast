# Agent0 Infrastructure

Fully automated deployment via CircleCI. Terraform creates infrastructure, Ansible provisions the server, and secrets are injected from CircleCI contexts.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                      AWS EC2 (m6i.large)                     │
│                                                              │
│  ┌─────────────────────────────────────────────────────────┐│
│  │ agent0-daemon (systemd)                                 ││
│  │  - Listens for NATS investigation requests              ││
│  │  - Manages git worktrees                                ││
│  │  - Spawns Claude sessions                               ││
│  └─────────────────────────────────────────────────────────┘│
│                                                              │
│  ┌─────────────────────────────────────────────────────────┐│
│  │ agent0-slack (systemd)                                  ││
│  │  - Connects to Slack via Socket Mode                    ││
│  │  - Bridges messages to NATS                             ││
│  └─────────────────────────────────────────────────────────┘│
│                                                              │
│  ┌───────────────┐ ┌───────────────┐ ┌───────────────┐     │
│  │ live-api/     │ │ live-web/     │ │ worktree-1/   │ ... │
│  │ (main repo)   │ │ (linked)      │ │ (investigation)│     │
│  └───────────────┘ └───────────────┘ └───────────────┘     │
└─────────────────────────────────────────────────────────────┘
```

## Deployment (via CircleCI)

### Prerequisites

1. **CircleCI Contexts** - Create these in CircleCI project settings:

   **`dev_aws_contexts`** (shared):
   - `AWS_ACCESS_KEY_ID`
   - `AWS_SECRET_ACCESS_KEY`
   - `ANSIBLE_PRIVATE_KEY` (base64 encoded SSH key)
   - `GITHUB_APP_ID` (GitHub App numeric ID)
   - `GITHUB_APP_PRIVATE_KEY` (GitHub App private key PEM)
   - `GITHUB_APP_INSTALLATION_ID` (GitHub App installation ID for fanatics-live org)

   **`agent0-secrets`** (agent0 specific):
   - `SLACK_BOT_TOKEN_BOT1` (xoxb-...)
   - `SLACK_SIGNING_SECRET_BOT1`
   - `SLACK_APP_TOKEN_BOT1` (xapp-...)
   - `SLACK_BOT_TOKEN_BOT2` (xoxb-...) - optional
   - `SLACK_SIGNING_SECRET_BOT2` - optional
   - `SLACK_APP_TOKEN_BOT2` (xapp-...) - optional
   - `NATS_CREDENTIALS_BASE64` (base64 encoded .creds file)
   - `DD_API_KEY` (Datadog API key)
   - `DD_APP_KEY` (Datadog App key)

2. **S3 Backend** - Terraform state bucket must exist:
   - Bucket: `tf-state-334500011320-us-east-2`
   - Key: `development/us-east-2/applications/agent0/terraform.tfstate`

### Deploy

1. Go to CircleCI → Pipelines → agent0
2. Click "Trigger Pipeline" on `main` branch
3. Approve the `hold-deploy` job
4. Wait for deployment (~10-15 minutes)
5. (Optional) Approve `hold-cleanup` to destroy when done

### Restart (pull latest code)

1. Trigger the `restart-agent0` workflow
2. Approve `hold-restart`
3. This pulls latest code and restarts services without full redeploy

## CircleCI Workflows

| Workflow | Description |
|----------|-------------|
| `deploy-agent0` | Full deploy: Terraform → Ansible → Start services |
| `restart-agent0` | Quick restart: Pull code → Rebuild → Restart services |

## What CircleCI Does Automatically

1. **Terraform**: Creates EC2, security groups, IAM roles, Elastic IP
2. **Generates inventory**: Dynamically from Terraform output (no manual inventory.ini)
3. **Ansible**: Installs Node.js, Claude CLI, clones repos, creates systemd services
4. **Copies secrets**: NATS creds, Slack tokens, Datadog keys from CircleCI contexts
5. **Starts services**: Enables and starts agent0-daemon and agent0-slack

## Manual Access

After deployment, SSH into the server:

```bash
# Get IP from CircleCI output or Terraform
cd devops/terraform
terraform output instance_public_ip

# SSH in
ssh -i ~/.ssh/bastion-development ubuntu@<IP>

# Check services
sudo systemctl status agent0-daemon
sudo systemctl status agent0-slack

# View logs
journalctl -u agent0-daemon -f
journalctl -u agent0-slack -f

# Restart manually
sudo systemctl restart agent0-daemon agent0-slack
```

## Local Development (Manual Deploy)

If you need to deploy without CircleCI:

```bash
# 1. Terraform
cd devops/terraform
terraform init
terraform workspace select development
terraform apply

# 2. Get IP and create inventory
SERVER_IP=$(terraform output -raw instance_public_ip)
cat > ../ansible/inventory << EOF
[agent0]
${SERVER_IP} ansible_user=ubuntu ansible_ssh_private_key_file=~/.ssh/bastion-development

[agent0:vars]
ansible_python_interpreter=/usr/bin/python3
EOF

# 3. Run Ansible (using GitHub App credentials)
export GITHUB_APP_ID=123456
export GITHUB_APP_PRIVATE_KEY="$(cat agent0-app.pem)"
export GITHUB_APP_INSTALLATION_ID=12345678
ansible-playbook -i ../ansible/inventory ../ansible/provision.yml

# 4. Copy secrets manually
scp ~/.nats/agent0.creds ubuntu@${SERVER_IP}:~/.nats/
ssh ubuntu@${SERVER_IP} "cat >> ~/agent0/.env" << EOF
SLACK_BOT_TOKEN_BOT1=xoxb-xxx
SLACK_SIGNING_SECRET_BOT1=xxx
SLACK_APP_TOKEN_BOT1=xapp-xxx
DD_API_KEY=xxx
DD_APP_KEY=xxx
EOF

# 5. Start services
ssh ubuntu@${SERVER_IP} "sudo systemctl start agent0-daemon agent0-slack"
```

## Terraform Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `aws_region` | `us-east-2` | AWS region |
| `environment` | `development` | Environment/workspace name |
| `instance_type` | `m6i.large` | EC2 instance type (2 vCPU, 8GB RAM) |
| `root_volume_size` | `100` | Root EBS volume size (GB) |
| `key_name` | `bastion-development` | SSH key pair name |

## Cost Estimate

- **m6i.large**: ~$70/month (on-demand)
- **100GB gp3 EBS**: ~$8/month
- **Elastic IP**: Free when attached

**Total**: ~$80/month

Consider Reserved Instances for production (~40% savings).

## Destroying Infrastructure

Via CircleCI:
1. Approve `hold-cleanup` job after deploy

Or manually:
```bash
cd devops/terraform
terraform workspace select development
terraform destroy
```
