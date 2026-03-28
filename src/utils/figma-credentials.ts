/**
 * Figma OAuth Credential Manager
 *
 * Manages Figma MCP OAuth tokens:
 * - Validates token JSON structure
 * - Reads/writes ~/.claude/.credentials.json (merges without clobbering other entries)
 * - Stores/fetches from AWS Secrets Manager
 */

import * as fs from 'fs';
import * as path from 'path';

export interface FigmaMcpOAuthEntry {
  serverName: string;
  serverUrl: string;
  clientId: string;
  accessToken: string;
  expiresAt: number;
  refreshToken: string;
  scope: string;
}

interface CredentialsFile {
  mcpOAuth?: Record<string, FigmaMcpOAuthEntry>;
  [key: string]: unknown;
}

const CREDENTIALS_PATH = path.join(
  process.env.HOME || process.env.USERPROFILE || '/root',
  '.claude',
  '.credentials.json'
);

const FIGMA_SERVER_URL_PATTERN = /figma/i;

/**
 * Validate that a parsed object looks like a Figma MCP OAuth entry.
 */
export function validateFigmaToken(token: unknown): token is FigmaMcpOAuthEntry {
  if (!token || typeof token !== 'object') return false;
  const t = token as Record<string, unknown>;
  return (
    typeof t.accessToken === 'string' &&
    typeof t.refreshToken === 'string' &&
    typeof t.serverUrl === 'string' &&
    FIGMA_SERVER_URL_PATTERN.test(t.serverUrl)
  );
}

/**
 * Decode a base64-encoded Figma token payload and validate it.
 * Accepts either a single FigmaMcpOAuthEntry or { mcpOAuth: { "key": entry } }.
 */
export function decodeFigmaTokenPayload(base64: string): {
  key: string;
  entry: FigmaMcpOAuthEntry;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(base64, 'base64').toString('utf-8'));
  } catch {
    throw new Error('Invalid base64 or JSON payload');
  }

  // Accept { mcpOAuth: { "key": entry } } format (raw copy from .credentials.json)
  if (parsed && typeof parsed === 'object' && 'mcpOAuth' in (parsed as Record<string, unknown>)) {
    const oauth = (parsed as CredentialsFile).mcpOAuth;
    if (oauth) {
      const entries = Object.entries(oauth);
      const figmaEntry = entries.find(([, v]) => validateFigmaToken(v));
      if (figmaEntry) {
        return { key: figmaEntry[0], entry: figmaEntry[1] };
      }
    }
    throw new Error('No valid Figma entry found in mcpOAuth object');
  }

  // Accept a single entry
  if (validateFigmaToken(parsed)) {
    const entry = parsed as FigmaMcpOAuthEntry;
    const key = `figma|${entry.serverUrl}`;
    return { key, entry };
  }

  throw new Error(
    'Payload must be a Figma MCP OAuth entry with accessToken, refreshToken, and a serverUrl containing "figma"'
  );
}

/**
 * Merge a Figma OAuth entry into ~/.claude/.credentials.json.
 * Preserves all existing entries.
 */
export function writeFigmaTokenToCredentials(key: string, entry: FigmaMcpOAuthEntry): void {
  let credentials: CredentialsFile = {};

  if (fs.existsSync(CREDENTIALS_PATH)) {
    try {
      credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf-8'));
    } catch {
      credentials = {};
    }
  }

  if (!credentials.mcpOAuth) {
    credentials.mcpOAuth = {};
  }

  credentials.mcpOAuth[key] = entry;

  const dir = path.dirname(CREDENTIALS_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(credentials, null, 2), { mode: 0o600 });
  console.log(`[FigmaCredentials] Wrote Figma OAuth token to ${CREDENTIALS_PATH}`);
}

/**
 * (Re-)generate the MCP runtime config that uses mcp-remote as a stdio proxy
 * for the Figma remote MCP server, injecting the Bearer token from .credentials.json.
 * This is what gets passed to Claude CLI via --mcp-config.
 */
export function generateMcpRuntimeConfig(): void {
  const mcpConfigPath = process.env.MCP_CONFIG_PATH || path.join(
    process.env.HOME || process.env.USERPROFILE || '/root',
    '.claude',
    'mcp-runtime.json'
  );

  let accessToken = '';
  if (fs.existsSync(CREDENTIALS_PATH)) {
    try {
      const creds: CredentialsFile = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf-8'));
      const oauthEntries = Object.entries(creds.mcpOAuth || {});
      const figmaEntry = oauthEntries.find(([k]) => k.startsWith('figma'));
      if (figmaEntry) {
        accessToken = figmaEntry[1].accessToken || '';
      }
    } catch {
      // ignore parse errors
    }
  }

  const dir = path.dirname(mcpConfigPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (accessToken) {
    const config = {
      mcpServers: {
        figma: {
          command: 'npx',
          args: ['mcp-remote', 'https://mcp.figma.com/mcp', '--header', `Authorization:Bearer ${accessToken}`],
        },
      },
    };
    fs.writeFileSync(mcpConfigPath, JSON.stringify(config, null, 2));
    console.log(`[FigmaCredentials] Generated MCP runtime config with Figma auth at ${mcpConfigPath}`);
  } else {
    fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }, null, 2));
    console.log(`[FigmaCredentials] Generated empty MCP runtime config (no Figma token)`);
  }
}

/**
 * Store Figma token in AWS Secrets Manager.
 */
export async function storeFigmaTokenInAWS(
  secretId: string,
  key: string,
  entry: FigmaMcpOAuthEntry,
  region = 'us-east-1'
): Promise<void> {
  try {
    /* eslint-disable @typescript-eslint/no-var-requires */
    const {
      SecretsManagerClient,
      PutSecretValueCommand,
      CreateSecretCommand,
      ResourceNotFoundException,
    } = require('@aws-sdk/client-secrets-manager');
    /* eslint-enable @typescript-eslint/no-var-requires */

    const client = new SecretsManagerClient({ region });
    const payload = JSON.stringify({ key, entry });

    try {
      await client.send(
        new PutSecretValueCommand({ SecretId: secretId, SecretString: payload })
      );
    } catch (err: unknown) {
      if (err instanceof ResourceNotFoundException) {
        await client.send(
          new CreateSecretCommand({
            Name: secretId,
            SecretString: payload,
            Description: 'Figma MCP OAuth token for agent0',
          })
        );
      } else {
        throw err;
      }
    }

    console.log(`[FigmaCredentials] Stored Figma OAuth token in AWS SM: ${secretId}`);
  } catch (error) {
    console.error(`[FigmaCredentials] Failed to store in AWS SM: ${error}`);
    throw error;
  }
}

/**
 * Load Figma token from AWS Secrets Manager and write to ~/.claude/.credentials.json.
 */
export async function loadFigmaTokenFromAWS(
  secretId: string,
  region = 'us-east-1'
): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');

    const client = new SecretsManagerClient({ region });
    const response = await client.send(
      new GetSecretValueCommand({ SecretId: secretId })
    );

    if (!response.SecretString) {
      console.warn(`[FigmaCredentials] Empty secret at ${secretId}`);
      return false;
    }

    const { key, entry } = JSON.parse(response.SecretString);
    if (!validateFigmaToken(entry)) {
      console.warn(`[FigmaCredentials] Invalid token in AWS SM: ${secretId}`);
      return false;
    }

    writeFigmaTokenToCredentials(key, entry);
    return true;
  } catch (error) {
    console.warn(`[FigmaCredentials] Failed to load from AWS SM: ${error}`);
    return false;
  }
}
