import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { SkillLoader, SkillManifest } from '../daemon/skill-loader';

const TEST_SKILLS_DIR = path.join(__dirname, 'fixtures', 'test-agentskills');

const SAMPLE_MANIFEST: SkillManifest = {
  skills: {
    'datadog-api': {
      path: 'skills/datadog-api/SKILL.md',
      description: 'Query Datadog logs, traces, and metrics via REST API',
      requiredTools: ['Bash(curl:*)'],
      requiredEnvVars: ['DATADOG_API_KEY', 'DATADOG_APP_KEY'],
      modes: ['investigation', 'coding'],
      repos: ['*'],
      promptHint: 'Env vars DATADOG_API_KEY and DATADOG_APP_KEY are ALREADY SET.',
    },
    'db-connect': {
      path: 'skills/db-connect/SKILL.md',
      description: 'Database connection commands for PostgreSQL and MySQL',
      requiredTools: ['Bash(psql:*)', 'Bash(mariadb:*)', 'Bash(PGPASSWORD=*)', 'Bash(ssh:*)'],
      requiredEnvVars: [],
      modes: ['investigation', 'coding'],
      repos: ['live-api', 'back-office-go'],
      promptHint: 'All database env vars are ALREADY SET.',
    },
    'snowflake-api': {
      path: 'skills/snowflake-api/SKILL.md',
      description: 'Query Snowflake data warehouse',
      requiredTools: ['Bash(curl:*)', 'Bash(python3:*)'],
      requiredEnvVars: ['SNOWFLAKE_ACCOUNT'],
      modes: ['investigation'],
      repos: ['live-api'],
    },
    'live-api-mix': {
      path: 'skills/live-api-mix/SKILL.md',
      description: 'Running mix commands in live-api',
      requiredTools: ['Bash(mix:*)', 'Bash(elixir:*)'],
      requiredEnvVars: [],
      modes: ['coding'],
      repos: ['live-api'],
    },
  },
};

describe('SkillLoader', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_SKILLS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(TEST_SKILLS_DIR, 'manifest.json'),
      JSON.stringify(SAMPLE_MANIFEST, null, 2)
    );
  });

  afterEach(() => {
    fs.rmSync(TEST_SKILLS_DIR, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('loads manifest and returns skills for investigation mode', () => {
    vi.stubEnv('DATADOG_API_KEY', 'test-key');
    vi.stubEnv('DATADOG_APP_KEY', 'test-app-key');

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.skillCount).toBeGreaterThanOrEqual(2);
    expect(result.tools).toContain('Bash(curl:*)');
    expect(result.promptSection).toContain('datadog-api');
    expect(result.promptSection).toContain('db-connect');
  });

  it('filters skills by mode', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('coding', 'live-api');

    // live-api-mix should appear in coding mode
    expect(result.promptSection).toContain('live-api-mix');
    // snowflake-api is investigation-only
    expect(result.promptSection).not.toContain('snowflake-api');
  });

  it('filters skills by repo', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });

    // db-connect applies to live-api and back-office-go only
    const liveApiResult = loader.getSkillsForSession('investigation', 'live-api');
    expect(liveApiResult.promptSection).toContain('db-connect');

    const sensuResult = loader.getSkillsForSession('investigation', 'sensu');
    expect(sensuResult.promptSection).not.toContain('db-connect');
  });

  it('excludes skills when required env vars are missing', () => {
    // DATADOG_API_KEY and DATADOG_APP_KEY not set
    vi.stubEnv('DATADOG_API_KEY', '');
    vi.stubEnv('DATADOG_APP_KEY', '');
    delete process.env.DATADOG_API_KEY;
    delete process.env.DATADOG_APP_KEY;

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.promptSection).not.toContain('datadog-api');
  });

  it('includes skills with wildcard repo for any repo', () => {
    vi.stubEnv('DATADOG_API_KEY', 'test-key');
    vi.stubEnv('DATADOG_APP_KEY', 'test-app-key');

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', 'fanatics-live-ios');

    // datadog-api has repos: ['*'] so should appear for any repo
    expect(result.promptSection).toContain('datadog-api');
  });

  it('deduplicates tool permissions across skills', () => {
    vi.stubEnv('DATADOG_API_KEY', 'test-key');
    vi.stubEnv('DATADOG_APP_KEY', 'test-app-key');

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', 'live-api');

    // Both datadog-api and snowflake-api (if env vars set) need Bash(curl:*)
    const curlCount = result.tools.filter(t => t === 'Bash(curl:*)').length;
    expect(curlCount).toBe(1);
  });

  it('includes promptHint in output', () => {
    vi.stubEnv('DATADOG_API_KEY', 'test-key');
    vi.stubEnv('DATADOG_APP_KEY', 'test-app-key');

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.promptSection).toContain('Env vars DATADOG_API_KEY and DATADOG_APP_KEY are ALREADY SET.');
  });

  it('returns empty results when manifest is missing', () => {
    const loader = new SkillLoader({ skillsRepoPath: '/nonexistent/path', cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.tools).toEqual([]);
    expect(result.promptSection).toBe('');
    expect(result.skillCount).toBe(0);
  });

  it('returns empty results when manifest is invalid JSON', () => {
    fs.writeFileSync(path.join(TEST_SKILLS_DIR, 'manifest.json'), 'not valid json');
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.tools).toEqual([]);
    expect(result.skillCount).toBe(0);
  });

  it('exposes repoPath for --add-dir usage', () => {
    const loader = new SkillLoader({ skillsRepoPath: '/custom/path' });
    expect(loader.repoPath).toBe('/custom/path');
  });

  it('uses SKILLS_REPO_PATH env var as default', () => {
    vi.stubEnv('SKILLS_REPO_PATH', '/env/path/agentskills');
    const loader = new SkillLoader();
    expect(loader.repoPath).toBe('/env/path/agentskills');
  });

  it('resolves repo-relative paths in requiredTools to absolute', () => {
    const manifestWithPath: SkillManifest = {
      skills: {
        'spanner-api': {
          path: 'plugins/fan-agent0/skills/fan-spanner-api/SKILL.md',
          description: 'Query Spanner',
          requiredTools: ['Bash(plugins/fan-agent0/skills/fan-spanner-api/scripts/spanner-query.sh:*)'],
          requiredEnvVars: [],
          modes: ['investigation'],
          repos: ['*'],
        },
      },
    };
    fs.writeFileSync(
      path.join(TEST_SKILLS_DIR, 'manifest.json'),
      JSON.stringify(manifestWithPath, null, 2)
    );

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.tools).toHaveLength(1);
    expect(result.tools[0]).toBe(
      `Bash(${TEST_SKILLS_DIR}/plugins/fan-agent0/skills/fan-spanner-api/scripts/spanner-query.sh:*)`
    );
  });

  it('does not modify bare command tool patterns', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('coding', 'live-api');

    expect(result.tools).toContain('Bash(mix:*)');
    expect(result.tools).toContain('Bash(elixir:*)');
  });

  it('prompt includes SKILL.md file paths for Read access', () => {
    vi.stubEnv('DATADOG_API_KEY', 'test-key');
    vi.stubEnv('DATADOG_APP_KEY', 'test-app-key');

    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.promptSection).toContain('Read the relevant SKILL.md');
    expect(result.promptSection).toContain('SKILL.md');
    expect(result.promptSection).toContain(`${TEST_SKILLS_DIR}/skills/datadog-api/SKILL.md`);
  });
});
