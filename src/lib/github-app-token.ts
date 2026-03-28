/**
 * GitHub App Installation Token Generator
 *
 * Uses the official Octokit SDK (@octokit/rest + @octokit/auth-app) to generate
 * short-lived installation access tokens from GitHub App credentials.
 *
 * Installation tokens expire after 1 hour. The TokenManager class handles
 * automatic refresh for long-running processes like the daemon.
 *
 * Required GitHub App permissions:
 *   - Contents: Read & Write       (git clone/push/fetch, branch mgmt)
 *   - Pull requests: Read & Write  (create, view, merge, edit, close PRs)
 *   - Issues: Read & Write         (labels, comments)
 *   - Metadata: Read               (always required)
 *
 * @see https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app
 * @see https://github.com/octokit/octokit.js#github-app
 */

import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GitHubAppCredentials {
  appId: string;
  privateKey: string;
  installationId: string;
}

// ---------------------------------------------------------------------------
// Private key normalization
// ---------------------------------------------------------------------------

/**
 * Decode a base64-encoded PEM private key.
 *
 * GITHUB_APP_PRIVATE_KEY is always stored as base64 to avoid multiline
 * env-var issues in K8s secrets, ejson, and CI.
 *
 *   echo "$(cat key.pem | base64)" > .env   # encode
 */
function decodePrivateKey(base64Key: string): string {
  return Buffer.from(base64Key.trim(), 'base64').toString('utf-8');
}

// ---------------------------------------------------------------------------
// Octokit instance factory
// ---------------------------------------------------------------------------

/**
 * Create an Octokit client authenticated as a GitHub App installation.
 *
 * The returned client automatically handles JWT generation and installation
 * token creation/caching — requests are authenticated transparently.
 *
 * @example
 *   const octokit = createAppOctokit(creds);
 *   const { data } = await octokit.rest.repos.listForOrg({ org: 'fanatics-live' });
 */
export function createAppOctokit(credentials: GitHubAppCredentials): Octokit {
  return new Octokit({
    authStrategy: createAppAuth,
    auth: {
      appId: credentials.appId,
      privateKey: decodePrivateKey(credentials.privateKey),
      installationId: Number(credentials.installationId),
    },
  });
}

/**
 * Generate an installation access token from GitHub App credentials.
 * The token is valid for 1 hour.
 *
 * Uses @octokit/auth-app internally — handles JWT signing, API call,
 * and response parsing.
 */
export async function generateInstallationToken(
  credentials: GitHubAppCredentials,
): Promise<{ token: string; expiresAt: string }> {
  const auth = createAppAuth({
    appId: credentials.appId,
    privateKey: decodePrivateKey(credentials.privateKey),
    installationId: Number(credentials.installationId),
  });

  const result = await auth({ type: 'installation' });
  return {
    token: result.token,
    expiresAt: (result as { expiresAt?: string }).expiresAt || new Date(Date.now() + 3600_000).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Credential Resolution
// ---------------------------------------------------------------------------

/**
 * Read GitHub App credentials from environment variables.
 * Returns null if any required variable is missing.
 */
export function getAppCredentialsFromEnv(): GitHubAppCredentials | null {
  const appId = process.env.GITHUB_APP_ID;
  const privateKey = process.env.GITHUB_APP_PRIVATE_KEY;
  const installationId = process.env.GITHUB_APP_INSTALLATION_ID;

  if (!appId || !privateKey || !installationId) {
    return null;
  }

  return { appId, privateKey, installationId };
}

/**
 * Get a GitHub token, preferring to generate one from App credentials.
 * Falls back to GITHUB_TOKEN / GH_TOKEN env vars for backward compatibility.
 *
 * Returns { token, source } where source indicates how the token was obtained.
 */
export async function resolveGitHubToken(): Promise<{
  token: string;
  source: 'github_app' | 'env_github_token' | 'env_gh_token';
} | null> {
  const appCreds = getAppCredentialsFromEnv();
  if (appCreds) {
    const { token } = await generateInstallationToken(appCreds);
    return { token, source: 'github_app' };
  }

  if (process.env.GITHUB_TOKEN) {
    return { token: process.env.GITHUB_TOKEN, source: 'env_github_token' };
  }
  if (process.env.GH_TOKEN) {
    return { token: process.env.GH_TOKEN, source: 'env_gh_token' };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Token Manager (auto-refresh for long-running processes)
// ---------------------------------------------------------------------------

const REFRESH_MARGIN_MS = 5 * 60 * 1000; // Refresh 5 minutes before expiry

export class GitHubTokenManager {
  private credentials: GitHubAppCredentials;
  private currentToken: string | null = null;
  private expiresAt: Date | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private onRefresh?: (token: string) => void;

  constructor(credentials: GitHubAppCredentials, onRefresh?: (token: string) => void) {
    this.credentials = credentials;
    this.onRefresh = onRefresh;
  }

  /**
   * Get a valid token, generating a new one if needed.
   */
  async getToken(): Promise<string> {
    if (this.currentToken && this.expiresAt && this.expiresAt.getTime() - Date.now() > REFRESH_MARGIN_MS) {
      return this.currentToken;
    }
    return this.refresh();
  }

  /**
   * Force a token refresh. Called automatically when the token is about to expire.
   */
  async refresh(): Promise<string> {
    const result = await generateInstallationToken(this.credentials);
    this.currentToken = result.token;
    this.expiresAt = new Date(result.expiresAt);

    this.scheduleRefresh();

    if (this.onRefresh) {
      this.onRefresh(this.currentToken);
    }

    return this.currentToken;
  }

  /**
   * Start the auto-refresh loop. Call this once on startup.
   */
  async start(): Promise<string> {
    return this.refresh();
  }

  /**
   * Stop the auto-refresh timer. Call this on shutdown.
   */
  stop(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  /**
   * Return an Octokit client authenticated as this App installation.
   * The client handles token rotation internally for API calls made through it.
   */
  getOctokit(): Octokit {
    return createAppOctokit(this.credentials);
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }

    if (!this.expiresAt) return;

    const msUntilRefresh = Math.max(
      this.expiresAt.getTime() - Date.now() - REFRESH_MARGIN_MS,
      30_000, // minimum 30s
    );

    this.refreshTimer = setTimeout(async () => {
      try {
        await this.refresh();
      } catch (err) {
        console.error('[GitHubTokenManager] Failed to refresh token:', err);
        this.refreshTimer = setTimeout(() => this.refresh().catch(console.error), 60_000);
      }
    }, msUntilRefresh);

    // Allow the process to exit even if the timer is still pending
    if (this.refreshTimer && typeof this.refreshTimer === 'object' && 'unref' in this.refreshTimer) {
      this.refreshTimer.unref();
    }
  }
}

/**
 * Create and start a token manager if GitHub App credentials are available.
 * Falls back to null if only static tokens are configured.
 *
 * When a manager is returned, `process.env.GITHUB_TOKEN` and `process.env.GH_TOKEN`
 * are kept in sync automatically so downstream `gh` CLI calls and git credential
 * helpers pick up fresh tokens.
 */
export async function createTokenManagerFromEnv(): Promise<GitHubTokenManager | null> {
  const creds = getAppCredentialsFromEnv();
  if (!creds) return null;

  const manager = new GitHubTokenManager(creds, (token) => {
    process.env.GITHUB_TOKEN = token;
    process.env.GH_TOKEN = token;
  });

  await manager.start();
  return manager;
}
