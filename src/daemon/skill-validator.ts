/**
 * Skill Validator
 *
 * Validates skills from the agentskills manifest using:
 * 1. Structural checks — SKILL.md exists, env vars set, scripts present
 * 2. Readiness checks — commands/tools available, repos accessible
 * 3. Integration test — Claude reads SKILL.md and exercises the skill
 *
 * All checks are derived from the manifest and SKILL.md content.
 * No hardcoded per-skill test definitions — adding a skill to the manifest
 * is all that's needed for it to be validated.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync, spawn } from 'child_process';
import { SkillLoader, SkillManifest, SkillManifestEntry } from './skill-loader';
import { buildClaudeEnv } from './auth';

export interface StructuralResult {
  skillFileExists: boolean;
  envVarsSet: boolean;
  missingEnvVars: string[];
  scriptsExist: boolean;
  missingScripts: string[];
}

export interface SmokeTestResult {
  skipped: boolean;
  passed: boolean;
  output: string;
  error?: string;
  durationMs: number;
}

export interface IntegrationResult {
  name: string;
  passed: boolean;
  output: string;
}

export interface IntegrationTestReport {
  ran: boolean;
  model: string;
  durationMs: number;
  results: IntegrationResult[];
  error?: string;
}

export interface SkillTestResult {
  name: string;
  description: string;
  structural: StructuralResult;
  smokeTest: SmokeTestResult;
}

export interface SkillValidationReport {
  timestamp: string;
  manifestOk: boolean;
  manifestError?: string;
  totalSkills: number;
  passed: number;
  failed: number;
  skipped: number;
  results: SkillTestResult[];
  integration: IntegrationTestReport;
  durationMs: number;
}

const REPOS_BASE = process.env.REPOS_PATH || '/repos';

export class SkillValidator {
  private skillsRepoPath: string;
  private skillLoader: SkillLoader;

  constructor(skillLoader: SkillLoader) {
    this.skillsRepoPath = skillLoader.repoPath;
    this.skillLoader = skillLoader;
  }

  /**
   * Readiness checks only — fast, free, no Claude.
   * Verifies manifest, structural integrity, env vars, repo availability, and tool presence.
   */
  async validate(skillName?: string): Promise<SkillValidationReport> {
    const start = Date.now();
    const report = this.emptyReport();

    const manifest = this.loadManifest(report);
    if (!manifest) {
      report.durationMs = Date.now() - start;
      return report;
    }

    let entries = Object.entries(manifest.skills);
    if (skillName) {
      entries = entries.filter(([name]) => name === skillName || name === `fan-${skillName}`);
      if (entries.length === 0) {
        report.manifestOk = true;
        report.manifestError = `Skill "${skillName}" not found in manifest`;
        report.durationMs = Date.now() - start;
        return report;
      }
    }
    report.totalSkills = entries.length;

    for (const [name, skill] of entries) {
      const result = await this.validateSkill(name, skill);
      report.results.push(result);
      this.tallyResult(report, result);
    }

    report.durationMs = Date.now() - start;
    return report;
  }

  /**
   * Full test — readiness checks + Claude CLI integration test.
   * Exercises skills through the actual --allowedTools permission chain.
   */
  async test(skillName?: string): Promise<SkillValidationReport> {
    const start = Date.now();
    const report = this.emptyReport();

    const manifest = this.loadManifest(report);
    if (!manifest) {
      report.durationMs = Date.now() - start;
      return report;
    }

    let entries = Object.entries(manifest.skills);
    if (skillName) {
      entries = entries.filter(([name]) => name === skillName || name === `fan-${skillName}`);
      if (entries.length === 0) {
        report.manifestOk = true;
        report.manifestError = `Skill "${skillName}" not found in manifest`;
        report.durationMs = Date.now() - start;
        return report;
      }
    }
    report.totalSkills = entries.length;

    for (const [name, skill] of entries) {
      const result = await this.validateSkill(name, skill);
      report.results.push(result);
      this.tallyResult(report, result);
    }

    // Integration test: skills that passed readiness, have tools, and support investigation mode
    const integrationCandidates = report.results
      .filter(r => {
        const skill = manifest.skills[r.name];
        if (!skill) return false;
        if (r.smokeTest.skipped || !r.smokeTest.passed) return false;
        if (skill.requiredTools.length === 0) return false;
        if (!skill.modes.includes('investigation')) return false;
        return true;
      })
      .map(r => ({ name: r.name, entry: manifest.skills[r.name] }));

    if (integrationCandidates.length > 0) {
      report.integration = await this.runIntegrationTest(integrationCandidates);
    }

    report.durationMs = Date.now() - start;
    return report;
  }

  private emptyReport(): SkillValidationReport {
    return {
      timestamp: new Date().toISOString(),
      manifestOk: false,
      totalSkills: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      results: [],
      integration: { ran: false, model: '', durationMs: 0, results: [] },
      durationMs: 0,
    };
  }

  private loadManifest(report: SkillValidationReport): SkillManifest | null {
    const manifestPath = path.join(this.skillsRepoPath, 'manifest.json');
    try {
      const raw = fs.readFileSync(manifestPath, 'utf-8');
      const manifest = JSON.parse(raw) as SkillManifest;
      report.manifestOk = true;
      return manifest;
    } catch (err) {
      report.manifestError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private tallyResult(report: SkillValidationReport, result: SkillTestResult): void {
    if (result.smokeTest.skipped) {
      report.skipped++;
    } else if (result.structural.skillFileExists && result.structural.envVarsSet && result.smokeTest.passed) {
      report.passed++;
    } else {
      report.failed++;
    }
  }

  private async validateSkill(name: string, skill: SkillManifestEntry): Promise<SkillTestResult> {
    const structural = this.runStructuralChecks(name, skill);
    const smokeTest = await this.runReadinessCheck(name, skill, structural);

    return { name, description: skill.description, structural, smokeTest };
  }

  private runStructuralChecks(_name: string, skill: SkillManifestEntry): StructuralResult {
    const skillFilePath = path.join(this.skillsRepoPath, skill.path);
    const skillFileExists = fs.existsSync(skillFilePath);

    const missingEnvVars = skill.requiredEnvVars.filter(v => !process.env[v]);
    const envVarsSet = missingEnvVars.length === 0;

    const missingScripts: string[] = [];
    for (const tool of skill.requiredTools) {
      if (tool.includes('/')) {
        const match = tool.match(/Bash\(([^:]+)/);
        if (match) {
          const scriptPath = path.join(this.skillsRepoPath, match[1]);
          if (!fs.existsSync(scriptPath)) {
            missingScripts.push(match[1]);
          }
        }
      }
    }

    return {
      skillFileExists,
      envVarsSet,
      missingEnvVars,
      scriptsExist: missingScripts.length === 0,
      missingScripts,
    };
  }

  // Shell builtins that `which` can't find but are always available
  private static SHELL_BUILTINS = new Set([
    'eval', 'source', 'export', 'cd', 'echo', 'printf', 'test',
    'read', 'set', 'unset', 'shift', 'return', 'exit', 'exec',
    'trap', 'wait', 'type', 'alias', 'unalias', 'builtin',
  ]);

  /**
   * Generic readiness check derived entirely from manifest fields.
   * Verifies env vars, repo availability, and command/tool accessibility.
   *
   * For repo-specific skills, tool availability is NOT checked globally —
   * those tools are managed by the repo's asdf/mise/direnv environment.
   */
  private async runReadinessCheck(
    _name: string,
    skill: SkillManifestEntry,
    structural: StructuralResult,
  ): Promise<SmokeTestResult> {
    if (!structural.envVarsSet) {
      return { skipped: true, passed: false, output: `missing env vars: ${structural.missingEnvVars.join(', ')}`, durationMs: 0 };
    }

    const isRepoSpecific = skill.repos.length > 0 && !skill.repos.includes('*');

    if (isRepoSpecific) {
      for (const repo of skill.repos) {
        if (!fs.existsSync(path.join(REPOS_BASE, repo))) {
          return { skipped: true, passed: false, output: `repo not available: ${repo}`, durationMs: 0 };
        }
      }
      // Repo-specific tools (mix, go, docker-compose, etc.) are managed by the
      // repo's .tool-versions / mise / direnv — don't check globally with `which`
      return { skipped: false, passed: true, output: 'repo available — tools managed by repo environment', durationMs: 0 };
    }

    const start = Date.now();
    const issues: string[] = [];

    for (const tool of skill.requiredTools) {
      const match = tool.match(/^Bash\(([^:)]+)/);
      if (!match) continue;
      const target = match[1];

      if (target.includes('=')) continue;
      if (target.includes('/')) continue;
      if (target.startsWith('./')) continue;
      if (SkillValidator.SHELL_BUILTINS.has(target)) continue;

      try {
        execSync(`bash -lc "which ${target}"`, {
          encoding: 'utf-8',
          timeout: 5000,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        issues.push(`command not found: ${target}`);
      }
    }

    const durationMs = Date.now() - start;

    if (issues.length > 0) {
      return { skipped: false, passed: false, output: issues.join('; '), durationMs };
    }

    if (skill.requiredTools.length === 0) {
      return { skipped: false, passed: true, output: 'knowledge-only — no tools required', durationMs };
    }

    return { skipped: false, passed: true, output: 'all tools available', durationMs };
  }

  /**
   * Spawn a single Claude CLI session that reads each skill's SKILL.md and
   * performs the minimal operation to verify it works. Skills are selected
   * dynamically — no hardcoded task list.
   */
  private async runIntegrationTest(
    skills: Array<{ name: string; entry: SkillManifestEntry }>,
  ): Promise<IntegrationTestReport> {
    const model = 'sonnet';
    const start = Date.now();

    const sessionSkills = this.skillLoader.getSkillsForSession('investigation');
    const allowedTools = sessionSkills.tools;

    const taskList = skills
      .map((s, i) => {
        const skillPath = `${this.skillsRepoPath}/${s.entry.path}`;
        let task = `${i + 1}. ${s.name}: Read the skill at ${skillPath}. ${s.entry.description}. Perform the simplest possible operation to verify it works.`;
        if (s.entry.promptHint) {
          task += ` Note: ${s.entry.promptHint}`;
        }
        return task;
      })
      .join('\n');

    const prompt = `You are running a skill validation test. For each skill below, read its SKILL.md file, then perform the simplest possible operation to verify it works.

Skills repo: ${this.skillsRepoPath}

${taskList}

IMPORTANT RULES:
- Read each skill's SKILL.md file first to get the exact commands
- Perform the MINIMAL operation (e.g. SELECT 1, validate endpoint, auth.test)
- If a command is rejected with "requires approval", report FAIL for that skill with reason "permission denied"
- Do NOT retry failed commands

After testing all skills, output EXACTLY this format (one line per skill, no other text):
RESULT: skill-name: PASS
RESULT: skill-name: FAIL: reason`;

    const claudePath = process.env.CLAUDE_PATH || '/usr/local/bin/claude';
    const args = [
      '--print',
      '--model', model,
      '--max-turns', '10',
      '--allowedTools', allowedTools.join(' '),
      '--add-dir', this.skillsRepoPath,
    ];

    const cliCmd = `${claudePath} ${args.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(' ')}`;
    const bashScript = `cd "${REPOS_BASE}" && ${cliCmd}`;
    const env = buildClaudeEnv({ AGENTSKILLS_PATH: this.skillsRepoPath });

    const expectedSkills = skills.map(s => s.name);

    return new Promise((resolve) => {
      const proc = spawn('bash', ['-c', bashScript], {
        cwd: REPOS_BASE,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      proc.stdin?.write(prompt);
      proc.stdin?.end();

      let stdout = '';
      let stderr = '';

      proc.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
      proc.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });

      const timeout = setTimeout(() => {
        proc.kill('SIGTERM');
        resolve({
          ran: true,
          model,
          durationMs: Date.now() - start,
          results: [],
          error: 'Integration test timed out after 120s',
        });
      }, 120_000);

      proc.on('close', (code) => {
        clearTimeout(timeout);
        const durationMs = Date.now() - start;

        if (code !== 0 && !stdout) {
          resolve({
            ran: true,
            model,
            durationMs,
            results: [],
            error: `Claude CLI exited with code ${code}: ${stderr.substring(0, 300)}`,
          });
          return;
        }

        const results = this.parseIntegrationResults(stdout, expectedSkills);
        resolve({ ran: true, model, durationMs, results });
      });

      proc.on('error', (err) => {
        clearTimeout(timeout);
        resolve({
          ran: true,
          model,
          durationMs: Date.now() - start,
          results: [],
          error: `Spawn error: ${err.message}`,
        });
      });
    });
  }

  private parseIntegrationResults(output: string, expectedSkills: string[]): IntegrationResult[] {
    const results: IntegrationResult[] = [];
    const lines = output.split('\n');

    for (const skill of expectedSkills) {
      const resultLine = lines.find(l =>
        l.includes('RESULT:') && l.toLowerCase().includes(skill.toLowerCase())
      );

      if (resultLine) {
        const passed = /PASS/i.test(resultLine) && !/FAIL/i.test(resultLine);
        const failReason = resultLine.match(/FAIL:\s*(.+)/i)?.[1]?.trim() || '';
        results.push({
          name: skill,
          passed,
          output: passed ? 'PASS' : (failReason || 'FAIL'),
        });
      } else {
        const mentionsSkill = output.toLowerCase().includes(skill.toLowerCase());
        const mentionsApproval = output.toLowerCase().includes('requires approval');
        results.push({
          name: skill,
          passed: false,
          output: mentionsApproval
            ? 'permission denied — tool not in allowedTools'
            : (mentionsSkill ? 'no RESULT line in output' : 'skill not tested'),
        });
      }
    }

    return results;
  }
}
