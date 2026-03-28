/**
 * Secrets Manager
 *
 * Loads secrets from ejson files and/or AWS Secrets Manager.
 * Follows patterns from live-api's ejson usage.
 *
 * Priority order:
 * 1. Environment variables (for CI/testing)
 * 2. AWS Secrets Manager (if configured)
 * 3. ejson files (local development)
 */

import { execSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';

// Try to import AWS SDK - optional dependency
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let SecretsManager: any;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  SecretsManager = require('@aws-sdk/client-secrets-manager').SecretsManagerClient;
} catch {
  // AWS SDK not installed - that's fine for local dev
}

export interface SecretsConfig {
  // AWS Secrets Manager
  awsSecretId?: string; // e.g., 'agent0/production'
  awsRegion?: string;

  // ejson files (relative to cwd or absolute)
  ejsonFiles?: string[];

  // Required secrets (will throw if any missing)
  required?: string[];
}

export interface LoadedSecrets {
  // NATS
  NATS_URL?: string;
  NATS_CREDENTIALS?: string;
  NATS_TOKEN?: string;

  // Slack (Bot 1)
  SLACK_BOT_TOKEN_BOT1?: string;
  SLACK_SIGNING_SECRET_BOT1?: string;
  SLACK_APP_TOKEN_BOT1?: string;

  // Slack (Bot 2)
  SLACK_BOT_TOKEN_BOT2?: string;
  SLACK_SIGNING_SECRET_BOT2?: string;
  SLACK_APP_TOKEN_BOT2?: string;

  // Database - Live DB (PostgreSQL)
  DEV_LIVE_DB_PASSWORD?: string;
  PROD_LIVE_DB_PASSWORD?: string;
  // Database - PWCC (MySQL)
  DEV_PWCC_PASSWORD?: string;
  PROD_PWCC_PASSWORD?: string;
  // Database - Product Sync (PostgreSQL)
  DEV_PRODUCT_SYNC_DB_PASSWORD?: string;
  PROD_PRODUCT_SYNC_DB_PASSWORD?: string;
  // Umbrella repo (SOPS age key)
  UMBRELLA_SOPS_AGE_KEY?: string;
  // SSH
  PROD_SSH_PASSWORD?: string;

  // Linear (for ticket management)
  LINEAR_API_KEY?: string;
  LINEAR_TEAM_ID?: string;  // Default team for creating tickets

  // Other
  [key: string]: string | undefined;
}

/**
 * Load secrets from configured sources
 */
export async function loadSecrets(config: SecretsConfig = {}): Promise<LoadedSecrets> {
  const secrets: LoadedSecrets = {};

  // 1. Start with environment variables
  Object.keys(process.env).forEach((key) => {
    if (isSecretKey(key)) {
      secrets[key] = process.env[key];
    }
  });

  // 2. Try AWS Secrets Manager if configured
  if (config.awsSecretId && SecretsManager) {
    try {
      const awsSecrets = await loadFromAWSSecretsManager(
        config.awsSecretId,
        config.awsRegion || 'us-east-1'
      );
      Object.assign(secrets, awsSecrets);
      console.log(`[Secrets] Loaded from AWS Secrets Manager: ${config.awsSecretId}`);
    } catch (error) {
      console.warn(`[Secrets] AWS Secrets Manager failed: ${error}`);
    }
  }

  // 3. Try ejson files
  const ejsonFiles = config.ejsonFiles || getDefaultEjsonFiles();
  for (const file of ejsonFiles) {
    const resolved = resolveEjsonPath(file);
    if (resolved && existsSync(resolved)) {
      try {
        const ejsonSecrets = loadFromEjson(resolved);
        Object.assign(secrets, ejsonSecrets);
        console.log(`[Secrets] Loaded from ejson: ${resolved}`);
      } catch (error) {
        console.warn(`[Secrets] ejson failed for ${resolved}: ${error}`);
      }
    }
  }

  // 4. Validate required secrets
  if (config.required) {
    const missing = config.required.filter((key) => !secrets[key]);
    if (missing.length > 0) {
      throw new Error(`Missing required secrets: ${missing.join(', ')}`);
    }
  }

  return secrets;
}

/**
 * Load secrets from AWS Secrets Manager
 */
async function loadFromAWSSecretsManager(
  secretId: string,
  region: string
): Promise<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

  const client = new SecretsManagerClient({ region });
  const command = new GetSecretValueCommand({ SecretId: secretId });
  const response = await client.send(command);

  if (response.SecretString) {
    return JSON.parse(response.SecretString);
  }

  return {};
}

/**
 * Load secrets from ejson file using ejson2env
 */
function loadFromEjson(filePath: string): Record<string, string> {
  const secrets: Record<string, string> = {};

  try {
    // Use ejson2env to decrypt and output environment variables
    const output = execSync(`ejson2env ${filePath}`, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Parse the export statements
    // Output format: export KEY="value"
    const lines = output.split('\n');
    for (const line of lines) {
      const match = line.match(/^export\s+([A-Z_][A-Z0-9_]*)=["']?(.*)["']?$/);
      if (match) {
        const [, key, value] = match;
        // Remove surrounding quotes if present
        secrets[key] = value.replace(/^["']|["']$/g, '');
      }
    }
  } catch (error) {
    // Try alternative: ejson decrypt and parse JSON
    try {
      const output = execSync(`ejson decrypt ${filePath}`, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const parsed = JSON.parse(output);
      if (parsed.environment) {
        Object.assign(secrets, parsed.environment);
      }
    } catch {
      throw error;
    }
  }

  return secrets;
}

/**
 * Get default ejson file paths based on common patterns
 */
function getDefaultEjsonFiles(): string[] {
  return [
    'secrets.ejson',
    'secrets.local.ejson',
    'secrets_collect.ejson',
    // Also check in live-api if symlinked
    '../live-api/secrets.local.ejson',
  ];
}

/**
 * Resolve ejson path to absolute path
 */
function resolveEjsonPath(file: string): string | null {
  if (file.startsWith('/')) {
    return existsSync(file) ? file : null;
  }

  // Try relative to cwd
  const cwdPath = join(process.cwd(), file);
  if (existsSync(cwdPath)) {
    return cwdPath;
  }

  // Try relative to script directory
  const scriptPath = join(__dirname, '..', '..', file);
  if (existsSync(scriptPath)) {
    return scriptPath;
  }

  return null;
}

/**
 * Check if a key looks like a secret
 */
function isSecretKey(key: string): boolean {
  const secretPatterns = [
    /^NATS_/,
    /^SLACK_/,
    /PASSWORD$/,
    /^AWS_/,
    /TOKEN$/,
    /SECRET$/,
    /CREDENTIALS$/,
    /^DD_/, // Datadog
    /^LINEAR_/, // Linear API
  ];
  return secretPatterns.some((pattern) => pattern.test(key));
}

/**
 * Set loaded secrets as environment variables
 */
export function applySecretsToEnv(secrets: LoadedSecrets): void {
  for (const [key, value] of Object.entries(secrets)) {
    if (value !== undefined && !process.env[key]) {
      process.env[key] = value;
    }
  }
}

/**
 * Convenience function to load and apply secrets
 */
export async function initSecrets(config: SecretsConfig = {}): Promise<LoadedSecrets> {
  const secrets = await loadSecrets(config);
  applySecretsToEnv(secrets);
  return secrets;
}
