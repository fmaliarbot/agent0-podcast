import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { SkillLoader, SkillManifest } from '../../daemon/skill-loader';

const TEST_SKILLS_DIR = path.join(__dirname, '..', 'fixtures', 'test-rbac-skills');

const RBAC_MANIFEST: SkillManifest = {
  skills: {
    'public-skill': {
      path: 'skills/public/SKILL.md',
      description: 'Available to all users',
      requiredTools: ['Bash(curl:*)'],
      requiredEnvVars: ['PUBLIC_API_KEY'],
      modes: ['investigation', 'coding'],
      repos: ['*'],
    },
    'eng-only-skill': {
      path: 'skills/eng-only/SKILL.md',
      description: 'Requires eng role',
      requiredTools: ['Bash(ssh:*)'],
      requiredEnvVars: ['DB_PASSWORD', 'DB_HOST'],
      modes: ['investigation'],
      repos: ['*'],
      slackRoles: ['eng'],
    },
    'admin-or-eng-skill': {
      path: 'skills/admin-eng/SKILL.md',
      description: 'Requires admin OR eng role',
      requiredTools: ['Bash(psql:*)'],
      requiredEnvVars: ['ADMIN_KEY'],
      modes: ['investigation', 'coding'],
      repos: ['*'],
      slackRoles: ['admin', 'eng'],
    },
    'dev-only-skill': {
      path: 'skills/dev-only/SKILL.md',
      description: 'Only runs in dev environment',
      requiredTools: [],
      requiredEnvVars: [],
      modes: ['investigation'],
      repos: ['*'],
      environments: ['dev'],
    },
    'prod-eng-skill': {
      path: 'skills/prod-eng/SKILL.md',
      description: 'Prod env + eng role',
      requiredTools: ['Bash(kubectl:*)'],
      requiredEnvVars: ['KUBE_TOKEN'],
      modes: ['investigation'],
      repos: ['live-api'],
      slackRoles: ['eng'],
      environments: ['prod'],
    },
  },
};

describe('RBAC Skill Filtering', () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_SKILLS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(TEST_SKILLS_DIR, 'manifest.json'),
      JSON.stringify(RBAC_MANIFEST, null, 2)
    );
    vi.stubEnv('PUBLIC_API_KEY', 'pk-test');
    vi.stubEnv('DB_PASSWORD', 'secret');
    vi.stubEnv('DB_HOST', 'localhost');
    vi.stubEnv('ADMIN_KEY', 'ak-test');
    vi.stubEnv('KUBE_TOKEN', 'kt-test');
  });

  afterEach(() => {
    fs.rmSync(TEST_SKILLS_DIR, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('skills without slackRoles are available to everyone', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user']);

    expect(result.promptSection).toContain('public-skill');
    expect(result.roleFiltered).not.toContain('public-skill');
  });

  it('skills without slackRoles are available even without userRoles', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.promptSection).toContain('public-skill');
  });

  it('role-restricted skills are excluded when user lacks the role', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user']);

    expect(result.promptSection).not.toContain('eng-only-skill');
    expect(result.roleFiltered).toContain('eng-only-skill');
  });

  it('role-restricted skills are included when user has the required role', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user', 'eng']);

    expect(result.promptSection).toContain('eng-only-skill');
    expect(result.roleFiltered).not.toContain('eng-only-skill');
  });

  it('OR logic: skill accessible with any one of the required roles', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });

    const adminResult = loader.getSkillsForSession('investigation', undefined, ['user', 'admin']);
    expect(adminResult.promptSection).toContain('admin-or-eng-skill');

    const engResult = loader.getSkillsForSession('investigation', undefined, ['user', 'eng']);
    expect(engResult.promptSection).toContain('admin-or-eng-skill');
  });

  it('role-restricted skills excluded when no userRoles provided', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation');

    expect(result.promptSection).not.toContain('eng-only-skill');
    expect(result.roleFiltered).toContain('eng-only-skill');
  });

  it('environment filtering excludes skills for wrong environment', () => {
    vi.stubEnv('ENVIRONMENT', 'prod');
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user', 'eng']);

    expect(result.promptSection).not.toContain('dev-only-skill');
  });

  it('environment filtering includes skills for matching environment', () => {
    vi.stubEnv('ENVIRONMENT', 'dev');
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user']);

    expect(result.promptSection).toContain('dev-only-skill');
  });

  it('combined env + role filtering works together', () => {
    vi.stubEnv('ENVIRONMENT', 'prod');
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });

    const engResult = loader.getSkillsForSession('investigation', 'live-api', ['user', 'eng']);
    expect(engResult.promptSection).toContain('prod-eng-skill');

    const userResult = loader.getSkillsForSession('investigation', 'live-api', ['user']);
    expect(userResult.promptSection).not.toContain('prod-eng-skill');
    expect(userResult.roleFiltered).toContain('prod-eng-skill');
  });

  it('wrong environment excludes even with correct role', () => {
    vi.stubEnv('ENVIRONMENT', 'dev');
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });

    const result = loader.getSkillsForSession('investigation', 'live-api', ['user', 'eng']);
    expect(result.promptSection).not.toContain('prod-eng-skill');
  });

  it('allowedEnvVars collects env vars from accessible skills only', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });

    const userResult = loader.getSkillsForSession('investigation', undefined, ['user']);
    expect(userResult.allowedEnvVars).toContain('PUBLIC_API_KEY');
    expect(userResult.allowedEnvVars).not.toContain('DB_PASSWORD');
    expect(userResult.allowedEnvVars).not.toContain('DB_HOST');

    const engResult = loader.getSkillsForSession('investigation', undefined, ['user', 'eng']);
    expect(engResult.allowedEnvVars).toContain('PUBLIC_API_KEY');
    expect(engResult.allowedEnvVars).toContain('DB_PASSWORD');
    expect(engResult.allowedEnvVars).toContain('DB_HOST');
  });

  it('roleFiltered tracks which skills were excluded by role check', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user']);

    expect(result.roleFiltered).toContain('eng-only-skill');
    expect(result.roleFiltered).toContain('admin-or-eng-skill');
    expect(result.roleFiltered).not.toContain('public-skill');
  });

  it('deniedEnvVars contains env vars exclusive to role-filtered skills', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user']);

    expect(result.deniedEnvVars).toContain('DB_PASSWORD');
    expect(result.deniedEnvVars).toContain('DB_HOST');
    expect(result.deniedEnvVars).toContain('ADMIN_KEY');
    expect(result.deniedEnvVars).not.toContain('PUBLIC_API_KEY');
  });

  it('deniedEnvVars excludes vars also needed by accessible skills', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user', 'eng']);

    // eng gets admin-or-eng-skill (OR logic), so ADMIN_KEY is allowed
    expect(result.deniedEnvVars).not.toContain('ADMIN_KEY');
    expect(result.deniedEnvVars).not.toContain('DB_PASSWORD');
    expect(result.deniedEnvVars).not.toContain('DB_HOST');
    expect(result.deniedEnvVars).toEqual([]);
  });

  it('deniedEnvVars is empty when user has all roles', () => {
    const loader = new SkillLoader({ skillsRepoPath: TEST_SKILLS_DIR, cacheTtlMs: 0 });
    const result = loader.getSkillsForSession('investigation', undefined, ['user', 'eng', 'admin']);

    expect(result.deniedEnvVars).toEqual([]);
  });
});
