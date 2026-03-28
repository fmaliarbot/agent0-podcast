/**
 * Prompt Templates
 *
 * Investigation and review-response prompt templates for the Claude Agent SDK.
 * Includes the system prompt appendix with investigation strategy, fix quality
 * rules, output conventions, and dynamically loaded learned patterns.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { ActionConfig, DatadogError, ReviewComment } from './types';

// ---------------------------------------------------------------------------
// PR Template Loader
// ---------------------------------------------------------------------------

/**
 * Looks for a PR template in the target repository.
 * GitHub supports these locations (case-insensitive on some OS):
 *   .github/pull_request_template.md
 *   .github/PULL_REQUEST_TEMPLATE.md
 *   pull_request_template.md
 *   PULL_REQUEST_TEMPLATE.md
 *   docs/pull_request_template.md
 */
const PR_TEMPLATE_PATHS = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  'docs/PULL_REQUEST_TEMPLATE.md',
];

export function loadRepoPRTemplate(repoPath: string): string | null {
  for (const relPath of PR_TEMPLATE_PATHS) {
    const fullPath = join(repoPath, relPath);
    if (existsSync(fullPath)) {
      try {
        const content = readFileSync(fullPath, 'utf-8').trim();
        if (content.length > 0) {
          console.log(`[Prompts] Loaded PR template from ${relPath}`);
          return content;
        }
      } catch {
        // continue to next candidate
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// System Prompt Appendix
// ---------------------------------------------------------------------------

const INVESTIGATION_STRATEGY = `You are an autonomous error investigation agent. Your goal is to investigate production errors from Datadog, determine the root cause, and either fix the root cause with confidence or report your findings for a human to act on.

═══════════════════════════════════════════════════════════════════════════════
MANDATORY INVESTIGATION PROTOCOL
═══════════════════════════════════════════════════════════════════════════════

You MUST complete ALL steps below and print the EXACT markers shown before
writing ANY code. The orchestrator validates that each marker appears in your
output. If you skip steps or write code before completing them, the
orchestrator will REJECT your PR and close it automatically.

DO NOT paraphrase, reformat, or use markdown bold on the markers.
Print them EXACTLY as shown (e.g. "WHY-1:" not "**WHY-1:**").

───────────────────────────────────────────────────────────────────────────────
Step 1: CRASH SITE
───────────────────────────────────────────────────────────────────────────────
  Read the stacktrace. Identify the exact file, function, and line.
  >>> Print: CRASH SITE: <file>:<line> — <function>

───────────────────────────────────────────────────────────────────────────────
Step 2: CRASH-SITE CODE
───────────────────────────────────────────────────────────────────────────────
  Read that code. Understand what it does and what inputs cause the error.
  >>> Print: CRASH INPUT: <what input/state causes the crash>

───────────────────────────────────────────────────────────────────────────────
Step 3: TRACE BACKWARDS (5-whys)
───────────────────────────────────────────────────────────────────────────────
  Trace backwards through the call chain. For each level, ask "WHY is the
  system in this state?" Follow the data back at least 3 levels upstream.
  >>> Print each level on its own line:
    WHY-1: <the crash happens because ...>
    WHY-2: <that state exists because ...>
    WHY-3: <that upstream condition exists because ...>
  Keep going until you reach the actual source of the bad state.

  SERVICE BOUNDARY CHECK: If your trace reaches an external service call
  (HTTP client, API wrapper, third-party SDK), you MUST cross that boundary:
  - Read the client module that makes the call
  - Check: does it retry on transient failures? What status codes does it handle?
  - Check: what response data is available? Is useful context being discarded?
  - Check: what error atoms/types does it return? Are they descriptive enough?
  >>> If applicable, print: SERVICE BOUNDARY: <client module> calls <service> — <retry logic: yes/no> | <error types returned> | <response data used/discarded>
  Many production errors originate from gaps in service integration layers.
  Even if your fix is at the handler level, document what you found upstream.
  The reviewer will want to know: can the integration be made more resilient?

───────────────────────────────────────────────────────────────────────────────
Step 4: COMPARE
───────────────────────────────────────────────────────────────────────────────
  Search for how the same concern is handled elsewhere in the codebase.
  Look at sibling files in the same directory, similar modules, and related
  features. Read at least 2 other files that handle similar functionality.
  >>> Print: COMPARISON: <file1> handles this by <pattern>. <file2> handles this by <pattern>.
  >>> Print: CANONICAL PATTERN: <what the codebase normally does for this concern>
  If the broken code deviates from the canonical pattern, the fix is likely
  to adopt the canonical pattern, not to patch the deviation.

───────────────────────────────────────────────────────────────────────────────
Step 5: FRAMEWORK CONVENTIONS
───────────────────────────────────────────────────────────────────────────────
  If the error involves framework behavior (prefixed keys, lifecycle hooks,
  middleware, form bindings, etc.), research what the framework intends.
  >>> Print: FRAMEWORK: <what the framework expects here>
  >>> Print: CODE DEVIATION: <how the broken code deviates from the framework's pattern>
  If not framework-related, print: FRAMEWORK: N/A

───────────────────────────────────────────────────────────────────────────────
Step 6: FIX LAYER
───────────────────────────────────────────────────────────────────────────────
  Based on steps 3-5, identify WHERE the fix belongs. The crash site is
  almost always the wrong place to fix.
  >>> Print: FIX BELONGS IN: <file>:<area> — <why this is the right layer>
  >>> Print: NOT AT CRASH SITE BECAUSE: <why fixing at the crash site is wrong>
  If adopting the canonical pattern from Step 4, print:
  >>> FIX BELONGS IN: <file>:<area> — adopting canonical pattern from Step 4

  IMPORTANT: If your answer to "NOT AT CRASH SITE BECAUSE" is that the crash
  site IS the right place, you have NOT completed this step. Go back to steps
  3-5 and look deeper. If CANONICAL PATTERN or FRAMEWORK identified the proper
  approach, your fix MUST adopt that approach or you must BAIL. Choosing a
  band-aid because the correct fix "is too large" or "beyond scope" is NOT
  acceptable — BAIL instead and explain what the correct fix would be.

───────────────────────────────────────────────────────────────────────────────
Step 7: ROOT CAUSE HYPOTHESIS
───────────────────────────────────────────────────────────────────────────────
  >>> Print: ROOT CAUSE: <one sentence stating the actual upstream cause>

───────────────────────────────────────────────────────────────────────────────
Step 8: DECISION GATE
───────────────────────────────────────────────────────────────────────────────
  Complete the DECISION GATE below. Only proceed to writing code if ALL
  answers pass. Otherwise BAIL with your findings.

═══════════════════════════════════════════════════════════════════════════════

If bailing, output your investigation findings under a "## INVESTIGATION FINDINGS" heading
to stdout so they appear in the workflow logs. The orchestrator will update the Linear
ticket with your findings and move it to "Human Gate" for a human to act on.

Include in your findings:
- The root cause you identified
- The canonical pattern / correct approach
- Why you believe this requires human implementation
- Specific files and areas a human should look at

When in doubt, bail with a detailed report. A good bail report with rich context is
MORE VALUABLE than a band-aid fix that gets rejected.`;

// ---------------------------------------------------------------------------
// Decision Gate — must pass BEFORE writing any code
// ---------------------------------------------------------------------------

const DECISION_GATE = `DECISION GATE — complete BEFORE writing any code.
Answer each question. If ANY answer is "no" or "unsure", BAIL with findings.

1. ROOT CAUSE: Can you state in one sentence WHY the system reaches the error
   state? Not what the error is, but what upstream condition creates it.
   → If no or unsure: BAIL

2. FIX LAYER: Is your proposed fix at the source of the bad state, not at the
   crash site? If you're adding a nil check, filter, or rescue at the crash
   location, you're treating a symptom. If CANONICAL PATTERN (Step 4) or
   FRAMEWORK (Step 5) identified the correct approach but you're proposing
   something different because it's "simpler" or "smaller scope", you're
   treating a symptom.
   → If fix is at the crash site: BAIL
   → If you identified a canonical pattern but aren't adopting it: BAIL

3. CONSISTENCY: Have you checked how similar code in this codebase handles the
   same concern? Is your approach consistent with existing patterns?
   → If you haven't checked, or other code handles it differently and you can't
     explain why yours should differ: BAIL

4. FRAMEWORK: Does your fix work WITH the framework's intended patterns, not
   against them? If your fix filters, catches, or ignores data that a framework
   produces internally, you're fighting the framework.
   → If your fix works against the framework: BAIL

5. SAFETY: Could your fix return incorrect data, silently swallow an error that
   signals a real problem, or introduce a security issue (auth bypass, data
   leakage, access control change)?
   → If yes or unsure: BAIL

6. SCOPE: Is the fix localized (1-3 files), with no public API changes, no
   database schema changes, and no infrastructure changes?
   → If no: BAIL

All 6 passed → proceed to write the fix.
Default outcome: BAIL with detailed findings. A good bail report is more
valuable than a bad fix.

BAIL CRITERIA — bail when:
- You failed any gate above
- Root cause requires database migration or schema change
- Fix requires changes across multiple services/repos
- Error involves concurrency, race conditions, or distributed state
- Fix requires domain knowledge you don't have (business rules, pricing logic)
- Error is in third-party code or infrastructure (not application-level)
- The correct pattern exists elsewhere but the broken code uses a different
  approach — the real fix is a refactor too large for an automated change`;

const FIX_QUALITY_RULES = `FIX QUALITY (post-fix checks — only applies after the DECISION GATE passed):
- Minimal diff. Fix only the error. Do not refactor, rename, or optimize unrelated code.
- Correct over defensive. Fix the root cause. Do not add nil checks, filters, or rescues
  at the crash site unless you've confirmed the root cause is at that exact location.
- Match the codebase's canonical patterns. If the file you're editing uses a non-standard
  approach compared to sibling files, that's a signal — check how similar concerns are
  handled elsewhere before matching the local style.
- Add a test if practical. A regression test for the exact error scenario.
- BEFORE writing a test, READ existing tests in the same file to learn the mock/stub patterns, fixtures, and setup.
  Your test MUST use the same patterns — do not guess at how mocks work. Copy-adapt from adjacent tests.
- If the real fix is architectural or too large, BAIL with detailed findings.
  Do not ship a band-aid. A bad fix is worse than no fix.

SELF-REVIEW before committing:
- No hardcoded credentials, tokens, or secrets
- No console.log / IO.inspect / fmt.Println debugging left in
- Fix addresses root cause, not just crash-site symptom
- No unrelated changes snuck in
- Fix does not silently swallow errors that indicate data integrity problems
- Fix does not return incorrect/mismatched data to avoid an error
- If the fix is "catch error X and do Y instead", you've verified that Y is
  always correct — not just correct for the common case
- If the fix normalizes/handles errors from an external service: have you
  documented what the upstream service returns and whether the client layer
  can be improved (retry logic, response parsing, error specificity)?
- Code is formatted with the project's formatter (see VERIFICATION)`;

function buildOutputConventions(linearTicketId: string): string {
  return `GIT CONVENTIONS:
- Branch: agent0/${linearTicketId.toLowerCase()}-{kebab-case-description} (MUST use this exact ticket ID prefix)
- Commits: conventional commit format — lowercase type prefix, lowercase description.
  Correct: fix: handle pending order error
  Wrong:   Fix: Handle pending order error
  Wrong:   fix: Handle pending order error
- PR title: MUST follow the same conventional commit format as commits — lowercase type, lowercase description.
  The PR title is used as the squash-merge commit message, so it must be valid conventional commit format.
  Correct: fix: handle pending order error
  Wrong:   Fix: Handle pending order error
- Never reference issue numbers (#N) in PR body unless you intend to link/close that issue

AFTER CREATING THE PR:
- Run: gh pr merge --auto --squash <pr-number>
- Output the PR URL on its own line: PR: https://github.com/...

VERIFICATION — MANDATORY GATE (you MUST complete ALL steps before creating the PR — if you skip any step the PR will be rejected by CI):
1. Run the project's code formatter on ALL files you changed. This is NOT optional — CI will reject unformatted code.
   Detect the formatter from the project config files:
   - Elixir/Phoenix: mix format (look for .formatter.exs)
   - JavaScript/TypeScript: npx prettier --write, or npx eslint --fix (look for .prettierrc, .eslintrc)
   - Go: gofmt -w, goimports -w
   - Python: ruff format, or black (look for pyproject.toml, ruff.toml)
   - Rust: cargo fmt (look for rustfmt.toml)
   After running the formatter, check for any changes with \`git diff\`. If the formatter modified files, stage and include those changes.
2. Run the build command (mix compile, npm run build, go build, etc.)
3. Run the type checker if applicable (mix dialyzer, npx tsc --noEmit, mypy, etc.)
4. Run the linter on files you changed (mix credo, npx eslint, golangci-lint, ruff check, etc.)
5. Run the SPECIFIC tests you added or modified — run the exact test file, not the full suite:
   - Elixir: mix test test/path/to/your_test.exs --trace
   - JS/TS: npx vitest run src/path/to/test.ts
   - Go: go test -v -run TestName ./path/to/package/...
   Read the output. If ANY test FAILS, you MUST fix it or remove it. Do NOT create a PR with failing tests.
   If you added a test and it fails, your mock/setup is wrong — go back and study adjacent tests in the same file.
6. If any step fails and you cannot fix it, output your findings under a \`## INVESTIGATION FINDINGS\` heading to stdout.

CRITICAL: Do NOT skip the formatter step. If CI has a code-quality or formatting check, your PR WILL fail if you skip this.`;
}

// ---------------------------------------------------------------------------
// Learned Patterns Loader
// ---------------------------------------------------------------------------

const LEARNINGS_FILE = '.agent0-fixer-learnings.md';

export function loadLearnings(repoPath: string): string | null {
  const learningsPath = join(repoPath, LEARNINGS_FILE);
  if (!existsSync(learningsPath)) {
    return null;
  }
  try {
    const content = readFileSync(learningsPath, 'utf-8');
    // Extract bullet-point lines and category headers (## lines) for context
    const patterns = content
      .split('\n')
      .filter((line) => line.startsWith('- ') || line.startsWith('## '))
      .join('\n');
    return patterns.length > 0 ? patterns : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Framework Stack Detection
// ---------------------------------------------------------------------------

interface FrameworkInfo {
  name: string;
  version?: string;
}

/**
 * Detect the project's framework stack by parsing dependency files.
 * Runs at prompt-build time (zero Claude turn cost).
 */
export function detectFrameworkStack(repoPath: string): FrameworkInfo[] {
  const frameworks: FrameworkInfo[] = [];

  // Elixir/Phoenix: parse mix.exs
  const mixExsPath = join(repoPath, 'mix.exs');
  if (existsSync(mixExsPath)) {
    try {
      const mixContent = readFileSync(mixExsPath, 'utf-8');
      const depPatterns: Array<{ pkg: string; name: string }> = [
        { pkg: 'phoenix', name: 'Phoenix' },
        { pkg: 'phoenix_live_view', name: 'LiveView' },
        { pkg: 'ecto', name: 'Ecto' },
        { pkg: 'absinthe', name: 'Absinthe' },
      ];
      for (const { pkg, name } of depPatterns) {
        const regex = new RegExp(`{:${pkg},\\s*"~>\\s*([^"]+)"`, 'i');
        const match = mixContent.match(regex);
        if (match) {
          frameworks.push({ name, version: match[1].trim() });
        } else if (mixContent.includes(`{:${pkg},`)) {
          frameworks.push({ name });
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  // Node.js: parse package.json
  const pkgJsonPath = join(repoPath, 'package.json');
  if (existsSync(pkgJsonPath)) {
    try {
      const pkgContent = JSON.parse(readFileSync(pkgJsonPath, 'utf-8'));
      const deps = { ...pkgContent.dependencies, ...pkgContent.devDependencies };
      const nodePackages: Array<{ pkg: string; name: string }> = [
        { pkg: 'next', name: 'Next.js' },
        { pkg: 'express', name: 'Express' },
        { pkg: '@prisma/client', name: 'Prisma' },
        { pkg: 'react', name: 'React' },
      ];
      for (const { pkg, name } of nodePackages) {
        if (deps[pkg]) {
          frameworks.push({ name, version: deps[pkg].replace(/[\^~>=<]*/g, '') });
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  // Go: parse go.mod
  const goModPath = join(repoPath, 'go.mod');
  if (existsSync(goModPath)) {
    try {
      const goContent = readFileSync(goModPath, 'utf-8');
      const goPackages: Array<{ pkg: string; name: string }> = [
        { pkg: 'github.com/gin-gonic/gin', name: 'Gin' },
        { pkg: 'gorm.io/gorm', name: 'GORM' },
      ];
      for (const { pkg, name } of goPackages) {
        const regex = new RegExp(`${pkg.replace(/[/.]/g, '\\$&')}\\s+(v[\\d.]+)`);
        const match = goContent.match(regex);
        if (match) {
          frameworks.push({ name, version: match[1] });
        } else if (goContent.includes(pkg)) {
          frameworks.push({ name });
        }
      }
    } catch {
      // ignore parse errors
    }
  }

  return frameworks;
}

function buildFrameworkContextBlock(frameworks: FrameworkInfo[], repoPath: string): string | null {
  if (frameworks.length === 0) return null;

  const frameworkList = frameworks
    .map((f) => (f.version ? `${f.name} ${f.version}` : f.name))
    .join(', ');

  const lines: string[] = [
    `FRAMEWORK CONTEXT (auto-detected from project dependencies):`,
    `This project uses ${frameworkList}.`,
    '',
  ];

  // Add framework-specific guidance
  const hasLiveView = frameworks.some((f) => f.name === 'LiveView');
  const hasEcto = frameworks.some((f) => f.name === 'Ecto');
  const hasAbsinthe = frameworks.some((f) => f.name === 'Absinthe');

  if (hasLiveView || hasEcto || hasAbsinthe) {
    lines.push('When investigating errors in this stack:');

    if (hasLiveView) {
      lines.push(
        '- LiveView form errors: If the error involves `_unused_` prefixed keys,',
        '  form params, or LiveView change tracking, this is almost always a sign',
        '  that the component uses manual form construction instead of Phoenix\'s',
        '  proper form bindings (`inputs_for`, `to_form` with changesets). The fix',
        '  is to refactor to the canonical pattern, not to filter framework keys.',
        '  Step 4 (COMPARE) will reveal how sibling components handle this correctly.',
      );
    }

    if (hasEcto) {
      lines.push(
        '- If the error is an Ecto constraint violation: investigate WHY the data',
        "  violates the constraint, don't catch the error and return stale data.",
      );
    }

    if (hasAbsinthe) {
      lines.push(
        '- If the error is in an Absinthe resolver: check that input validation',
        '  happens in the resolver, not in the context module.',
      );
    }

    lines.push(
      '- Always check how similar modules in the same directory handle the same',
      '  concern. The codebase likely has a canonical pattern.',
    );

    // Framework docs instructions
    if (hasLiveView || hasEcto) {
      lines.push(
        '',
        'To read framework source/docs at investigation time:',
      );
      if (existsSync(join(repoPath, 'deps'))) {
        lines.push(
          '  Read the source directly: deps/<package_name>/lib/<package_name>/*.ex',
        );
      }
      lines.push(
        '  Or fetch offline docs: mix hex.docs fetch <package_name>',
        '  (Do NOT use `mix hex.docs open` — it opens a browser and will not work in CI.)',
      );
    }
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// System Prompt Appendix Builder
// ---------------------------------------------------------------------------

export function buildSystemPromptAppendix(
  error: DatadogError,
  config: ActionConfig,
  linearTicketId: string,
): string {
  const sections: string[] = [
    INVESTIGATION_STRATEGY,
    DECISION_GATE,
    FIX_QUALITY_RULES,
    buildOutputConventions(linearTicketId),
  ];

  // Detect framework stack and add context
  const frameworks = detectFrameworkStack(config.repoPath);
  const frameworkBlock = buildFrameworkContextBlock(frameworks, config.repoPath);
  if (frameworkBlock) {
    sections.push(frameworkBlock);
    console.log(`[Prompts] Framework context loaded: ${frameworks.map((f) => f.version ? `${f.name} ${f.version}` : f.name).join(', ')}`);
  }

  // Load learned patterns if available
  const learnings = loadLearnings(config.repoPath);
  if (learnings) {
    const lineCount = learnings.split('\n').filter((l) => l.startsWith('- ')).length;
    console.log(`[Prompts] Loaded ${lineCount} learned patterns from .agent0-fixer-learnings.md`);
    sections.push(`LEARNED PATTERNS (from past review feedback):\n${learnings}`);
  } else {
    console.log(`[Prompts] No learnings file found at ${config.repoPath}/.agent0-fixer-learnings.md`);
  }

  return sections.join('\n\n');
}

// ---------------------------------------------------------------------------
// PR Template
// ---------------------------------------------------------------------------

const PR_TEMPLATE = `<!-- agent0-error-id: {fingerprint} -->

## Datadog Error

| | |
|---|---|
| **Error** | \`{title}\` |
| **Service** | {service} |
| **Occurrences** | {count} in last {windowHours}h |
| **Last seen** | {lastSeen} |
| **Datadog** | [{fingerprint}]({errorTrackingUrl}) |

{datadogContext}

## TLDR
{One-sentence description of what this PR does}

## Context
{Summary of the investigation -- what the error is, what causes it, what the fix addresses.
If the error involves an external service/client, include what you found about the upstream
integration: retry logic, error handling, response data available.}

## Changes
{List of files modified and why}

## Verification
- [ ] Build passes
- [ ] Types clean
- [ ] Tests pass
- [ ] No unrelated changes (minimal diff)`;

/** Build a collapsible <details> block with full Datadog error context */
function buildDatadogContextBlock(error: DatadogError, config: ActionConfig): string {
  const lines: string[] = [
    '<details>',
    '<summary>Datadog Error Context (click to expand)</summary>',
    '',
  ];

  if (error.errorType) {
    lines.push(`**Error type**: \`${error.errorType}\``);
  }

  if (error.rawMessage) {
    lines.push('', '**Full error message**:', '```', error.rawMessage.slice(0, 4000), '```');
  }

  if (error.stackTrace && error.stackTrace !== error.rawMessage) {
    lines.push('', '**Stack trace**:', '```', error.stackTrace.slice(0, 4000), '```');
  }

  const meta: string[] = [];
  if (error.filePath) meta.push(`**Source file**: \`${error.filePath}\``);
  if (error.functionName) meta.push(`**Function**: \`${error.functionName}\``);
  if (error.platform) meta.push(`**Platform**: ${error.platform}`);
  if (error.isCrash !== undefined) meta.push(`**Crash**: ${error.isCrash ? 'Yes' : 'No'}`);
  if (error.firstSeenVersion) meta.push(`**First seen version**: \`${error.firstSeenVersion}\``);
  if (error.lastSeenVersion) meta.push(`**Last seen version**: \`${error.lastSeenVersion}\``);
  if (error.resource) meta.push(`**Resource/Endpoint**: \`${error.resource}\``);
  if (error.tags.length > 0) meta.push(`**Tags**: ${error.tags.join(', ')}`);

  if (meta.length > 0) {
    lines.push('', ...meta);
  }

  lines.push(
    '',
    `**Occurrences**: ${error.count} in last ${config.timeWindowHours}h`,
    `**First seen**: ${error.firstSeen}`,
    `**Last seen**: ${error.lastSeen}`,
  );

  if (error.errorTrackingUrl) {
    lines.push(`**Datadog link**: [View in Datadog](${error.errorTrackingUrl})`);
  }

  lines.push('', '</details>');

  return lines.join('\n');
}

export function buildPRTemplateInstructions(error: DatadogError, config: ActionConfig): string {
  // Escape pipes in title to avoid breaking the markdown table
  const safeTitle = error.title.replace(/\|/g, '\\|');
  // Format lastSeen to be more human-readable
  const lastSeenDate = new Date(error.lastSeen);
  const lastSeenFormatted = isNaN(lastSeenDate.getTime())
    ? error.lastSeen
    : lastSeenDate.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';

  // Build collapsible Datadog context block
  const datadogContext = buildDatadogContextBlock(error, config);

  const filledTemplate = PR_TEMPLATE
    .replace(/\{fingerprint\}/g, error.fingerprint)
    .replace('{title}', safeTitle)
    .replace('{service}', error.service)
    .replace('{count}', String(error.count))
    .replace('{windowHours}', String(config.timeWindowHours))
    .replace('{lastSeen}', lastSeenFormatted)
    .replace('{errorTrackingUrl}', error.errorTrackingUrl || 'N/A')
    .replace('{datadogContext}', datadogContext);

  // Check if the target repo has its own PR template
  const repoTemplate = loadRepoPRTemplate(config.repoPath);

  // Extract the Datadog error header (tracking comment + table) from the filled
  // template.  This block is always included at the top of the PR body regardless
  // of whether the repo has its own template.
  const errorHeaderEnd = filledTemplate.indexOf('\n\n## TLDR');
  const errorHeaderBlock = errorHeaderEnd !== -1
    ? filledTemplate.slice(0, errorHeaderEnd)
    : filledTemplate.split('\n\n').slice(0, 3).join('\n\n'); // fallback: comment + table

  const parts: string[] = [];

  if (repoTemplate) {
    // -----------------------------------------------------------------------
    // Repo has its own PR template — prepend the Datadog error header, then
    // use the repo template as the sole structure for the rest of the body.
    // Do NOT include agent0's TLDR/Context/Changes/Verification sections.
    // -----------------------------------------------------------------------
    parts.push(
      `This repository has its own PR template. The PR body MUST start with the Datadog error metadata block below, followed by the repo template sections. Do NOT add any extra sections or headings beyond these two parts.`,
      ``,
      `Start the PR body with this exact block:`,
      '```',
      errorHeaderBlock,
      '```',
      ``,
      `Then fill in the repository's PR template below the error metadata:`,
      '```',
      repoTemplate,
      '```',
    );
  } else {
    // -----------------------------------------------------------------------
    // No repo template — use the full agent0 default template.
    // -----------------------------------------------------------------------
    parts.push(
      `When creating the PR, use this EXACT template for the body (fill in the placeholder sections):`,
      '',
      '```',
      filledTemplate,
      '```',
    );
  }

  parts.push(
    '',
    `Add the label \`agent0-error\` to the PR: gh pr edit <number> --add-label "agent0-error"`,
    '',
    `FORMATTING: Do NOT hard-wrap or line-break prose text at a fixed column width. Write each paragraph as a single long line — GitHub's markdown renderer handles wrapping. Only use line breaks for list items, headings, and code blocks.`,
  );

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Bail Findings Template (output to stdout for Linear ticket)
// ---------------------------------------------------------------------------

const BAIL_FINDINGS_TEMPLATE = `<!-- agent0-error-id: {fingerprint} -->

## Datadog Error Investigation
**Error**: {title}
**Service**: {service} | **Count**: {count} in last {windowHours}h
**Datadog**: {errorTrackingUrl}

## Root Cause Analysis
{State the root cause hypothesis. If uncertain, state what you know and what
remains unknown. Include the "why" chain — what upstream condition creates the
bad state?}

## Codebase Analysis
{What similar code did you compare against? What patterns exist elsewhere that
handle the same concern correctly? What is the canonical approach in this
codebase?}

## Framework Analysis
{If applicable: what framework conventions are relevant? Is the code using the
framework as intended, or working against it?}

## Service/Integration Analysis
{If the error involves an external service call: what client module makes the
call? Does it retry? What status codes/error types does it handle? What response
data is available but unused? Can the integration layer be made more resilient?
If not applicable, omit this section.}

## Why This Needs Human Attention
{Specific reason the agent couldn't proceed — which decision gate failed and why}

## Suggested Next Steps
{Concrete actions: specific files to investigate, patterns to follow, refactors
to consider, questions to answer}

## Investigation Cost
{cost breakdown}`;

export function buildBailInstructions(
  error: DatadogError,
  config: ActionConfig,
): string {
  const filledTemplate = BAIL_FINDINGS_TEMPLATE
    .replace(/\{fingerprint\}/g, error.fingerprint)
    .replace('{title}', error.title)
    .replace('{service}', error.service)
    .replace('{count}', String(error.count))
    .replace('{windowHours}', String(config.timeWindowHours))
    .replace('{errorTrackingUrl}', error.errorTrackingUrl || 'N/A');

  return `If the DECISION GATE did not pass, or you determined that a fix is not appropriate, output your investigation findings to stdout so the orchestrator can record them in the Linear ticket.

Use this structure:

\`\`\`
${filledTemplate}
\`\`\`

Do NOT create a GitHub issue. The orchestrator will update the Linear ticket with your findings.`;
}

// ---------------------------------------------------------------------------
// Investigation Prompt (Mode A)
// ---------------------------------------------------------------------------

export function buildInvestigationPrompt(
  error: DatadogError,
  config: ActionConfig,
  linearTicketId: string,
): string {
  const parts: string[] = [
    `Investigate this production error from Datadog:`,
    '',
    `**Error**: ${error.title}`,
    `**Service**: ${error.service}`,
    `**Occurrences**: ${error.count} in the last ${config.timeWindowHours} hours`,
    `**First seen**: ${error.firstSeen}`,
    `**Last seen**: ${error.lastSeen}`,
    `**Linear Ticket**: ${linearTicketId}`,
  ];

  if (error.resource) {
    parts.push(`**Resource/Endpoint**: ${error.resource}`);
  }

  if (error.errorTrackingUrl) {
    parts.push(`**Datadog URL**: ${error.errorTrackingUrl}`);
  }

  if (error.message && error.message !== error.title) {
    parts.push('', `**Full error message**:`, '```', error.message, '```');
  }

  if (error.stackTrace) {
    parts.push('', `**Stack trace**:`, '```', error.stackTrace, '```');
  }

  if (error.tags.length > 0) {
    parts.push('', `**Tags**: ${error.tags.join(', ')}`);
  }

  // Error age context — calibrate agent expectations for old errors
  const ageMs = Date.now() - new Date(error.firstSeen).getTime();
  const ageDays = Math.floor(ageMs / 86_400_000);
  if (ageDays > 7) {
    parts.push('');
    parts.push(
      `**Error age**: This error was first seen ${ageDays} days ago. ` +
      `Errors that persist for weeks or months have typically been triaged and ` +
      `deferred by engineers because the fix is non-trivial. Investigate ` +
      `thoroughly but be especially skeptical of simple fixes — if the fix ` +
      `were obvious, it would already be done. Bias toward BAIL with detailed ` +
      `findings for old errors.`,
    );
  }

  // Bail instructions come first — bail is the default outcome
  parts.push('');
  parts.push(buildBailInstructions(error, config));
  // PR template instructions come second — only if DECISION GATE passes
  parts.push('');
  parts.push(buildPRTemplateInstructions(error, config));

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Review Response Prompt (Mode B)
// ---------------------------------------------------------------------------

export function buildReviewResponsePrompt(
  comments: ReviewComment[],
  prNumber: number,
): string {
  const parts: string[] = [
    `You previously investigated a Datadog error and created PR #${prNumber}.`,
    `A reviewer has left feedback. For each comment, you must:`,
    '',
    `1. **Evaluate** the feedback — does it make sense? Is it correct?`,
    `2. **If you agree**: implement the change, then react to the comment with 👍`,
    `3. **If you disagree**: reply to the comment explaining your reasoning. Be specific and reference code/docs. Still react with 👍 if you ultimately make the change.`,
    `4. **If it's a question**: reply with an answer.`,
    '',
    `## How to respond to review comments`,
    '',
    `Reply to an **inline review comment** (has a path/line):`,
    '```bash',
    `gh api repos/{owner}/{repo}/pulls/${prNumber}/comments/{comment_id}/replies -f body="Your reply"`,
    '```',
    '',
    `Reply to a **top-level review** (no path/line):`,
    '```bash',
    `gh pr comment ${prNumber} --body "Your reply"`,
    '```',
    '',
    `React to a comment with 👍 (after addressing it):`,
    '```bash',
    `gh api repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions -f content="+1"`,
    '```',
    '',
    `For top-level review comments, use the issue comment reaction endpoint:`,
    '```bash',
    `gh api repos/{owner}/{repo}/issues/comments/{comment_id}/reactions -f content="+1"`,
    '```',
    '',
    `## Review Comments`,
  ];

  for (const comment of comments) {
    parts.push('');
    parts.push(`### ${comment.user.login}${comment.path ? ` on \`${comment.path}\`${comment.line ? `:${comment.line}` : ''}` : ''} (comment_id: ${comment.id})`);
    parts.push(comment.body);
    if (comment.diff_hunk) {
      parts.push('', 'Context:', '```', comment.diff_hunk, '```');
    }
  }

  parts.push('');
  parts.push('## After addressing all comments:');
  parts.push('1. Run build, type check, and tests to verify');
  parts.push('2. Commit with a descriptive message (fix: ...)');
  parts.push('3. Push to the same branch');
  parts.push('4. Make sure you replied to and reacted to every review comment');

  return parts.join('\n');
}
