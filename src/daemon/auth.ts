/**
 * Claude Authentication
 *
 * Handles selection between API key (pay-per-token) and OAuth token (subscription) authentication.
 *
 * CLAUDE_AUTH_METHOD: "auto" (default), "api", or "oauth"
 *   - auto: uses oauth locally, api in production (based on ENVIRONMENT)
 *   - api: force ANTHROPIC_API_KEY (pay-per-token billing)
 *   - oauth: force CLAUDE_CODE_OAUTH_TOKEN (subscription billing)
 */

export type ClaudeAuthMethod = 'api' | 'oauth';

/**
 * Determine which Claude auth method to use.
 * Returns 'api' or 'oauth' based on CLAUDE_AUTH_METHOD and ENVIRONMENT.
 */
export function getClaudeAuthMethod(): ClaudeAuthMethod {
  const authMethod = process.env.CLAUDE_AUTH_METHOD || 'auto';
  const environment = process.env.ENVIRONMENT || 'local';
  const hasApiKey = !!process.env.ANTHROPIC_API_KEY;
  const hasOAuthToken = !!process.env.CLAUDE_CODE_OAUTH_TOKEN;

  // Explicit override
  if (authMethod === 'api') {
    if (!hasApiKey) {
      console.error('ERROR: CLAUDE_AUTH_METHOD=api but ANTHROPIC_API_KEY is not set');
      process.exit(1);
    }
    return 'api';
  }
  if (authMethod === 'oauth') {
    if (!hasOAuthToken) {
      console.error('ERROR: CLAUDE_AUTH_METHOD=oauth but CLAUDE_CODE_OAUTH_TOKEN is not set');
      process.exit(1);
    }
    return 'oauth';
  }

  // Auto mode: production uses API key, local uses OAuth
  if (authMethod === 'auto') {
    if (environment === 'production') {
      if (!hasApiKey) {
        console.error('ERROR: ENVIRONMENT=production requires ANTHROPIC_API_KEY');
        process.exit(1);
      }
      return 'api';
    } else {
      // Local: prefer OAuth, fall back to API key
      if (hasOAuthToken) return 'oauth';
      if (hasApiKey) return 'api';
      console.error('ERROR: No Claude auth configured. Set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN');
      process.exit(1);
    }
  }

  // Invalid auth method
  console.error(`ERROR: Invalid CLAUDE_AUTH_METHOD: ${authMethod}. Use 'auto', 'api', or 'oauth'`);
  process.exit(1);
}

/**
 * Validate Claude authentication is configured and log which method is active.
 */
export function validateClaudeAuth(): void {
  const authMethod = getClaudeAuthMethod();
  const billingType = authMethod === 'api' ? 'pay-per-token' : 'subscription';
  console.log(`[Auth] Using Claude ${authMethod.toUpperCase()} authentication (${billingType})`);
}

/**
 * Build environment variables for Claude CLI, filtering auth based on CLAUDE_AUTH_METHOD.
 * Only passes the selected auth method to prevent API key taking precedence over OAuth.
 */
export function buildClaudeEnv(additionalEnv: Record<string, string> = {}): Record<string, string | undefined> {
  const authMethod = getClaudeAuthMethod();
  const env = { ...process.env, ...additionalEnv };

  // Only pass the selected auth credential to Claude CLI
  // (If both are set, API key takes precedence in Claude CLI, so we filter)
  if (authMethod === 'oauth') {
    delete env.ANTHROPIC_API_KEY;
    // CLAUDE_CODE_OAUTH_TOKEN is kept
  } else {
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    // ANTHROPIC_API_KEY is kept
  }

  // Disable Claude's native auto-memory — Agent0 manages its own memory via
  // directives.md (global) and user-prefs/ (per-user). Auto-memory conflicts
  // because it stores facts without user identity and can't be managed externally.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';

  return env;
}
