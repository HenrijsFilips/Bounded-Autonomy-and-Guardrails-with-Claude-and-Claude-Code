import * as dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CodeReviewOrchestrator } from './orchestrator.js';
import { ReportGenerator } from './utils/report-generator.js';
import { formatError } from './utils/error-handler.js';
import type { ReviewReport } from './types/report-types.js';

// Load environment variables
dotenv.config();

const USAGE = 'Usage: npm run dev -- <owner> <repo> <pr-number>\nExample: npm run dev -- facebook react 12345';

interface CliArgs {
  owner: string;
  repo: string;
  prNumber: number;
}

/**
 * Parse and validate CLI arguments. Returns an error message on failure.
 */
function parseArgs(argv: string[]): CliArgs | { error: string } {
  const [owner, repo, prStr] = argv;
  if (!owner || !repo || !prStr) {
    return { error: 'Missing required arguments.' };
  }
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) {
    return { error: `Invalid repository "${owner}/${repo}".` };
  }
  if (!/^\d+$/.test(prStr) || Number(prStr) <= 0) {
    return { error: `Invalid pull request number "${prStr}". Must be a positive integer.` };
  }
  return { owner, repo, prNumber: Number(prStr) };
}

/**
 * Validate authentication and model configuration. Returns error messages (empty if valid).
 */
function validateEnvironment(env: NodeJS.ProcessEnv): { errors: string[]; authMethod?: 'bedrock' | 'anthropic' } {
  const errors: string[] = [];
  let authMethod: 'bedrock' | 'anthropic' | undefined;

  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    authMethod = 'bedrock';
    if (!env.AWS_REGION) {
      errors.push('AWS_REGION must be set when using AWS Bedrock authentication.');
    }
  } else if (env.ANTHROPIC_API_KEY) {
    authMethod = 'anthropic';
  } else {
    errors.push(
      'No authentication configured. Set ONE of:\n' +
      '  Option 1 (Anthropic API): ANTHROPIC_API_KEY=sk-ant-...\n' +
      '  Option 2 (AWS Bedrock):   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_REGION'
    );
  }

  if (!env.ANTHROPIC_MODEL) {
    errors.push(
      'ANTHROPIC_MODEL is not set.\n' +
      '  Anthropic API: ANTHROPIC_MODEL=claude-sonnet-4-5-20250929\n' +
      '  AWS Bedrock:   ANTHROPIC_MODEL=us.anthropic.claude-sonnet-4-5-20250929-v1:0'
    );
  }

  return { errors, authMethod };
}

/**
 * Write Markdown, HTML and JSON reports. Returns the written file paths.
 */
async function saveReports(report: ReviewReport, outputDir: string): Promise<string[]> {
  const generator = new ReportGenerator();
  const { owner, repo, number } = report.pullRequest;
  const stamp = report.metadata.analyzedAt.replace(/[:.]/g, '-');
  const base = path.join(outputDir, `${owner}-${repo}-pr${number}-${stamp}`);

  await mkdir(outputDir, { recursive: true });
  const outputs: Array<[string, string]> = [
    [`${base}.md`, generator.generateMarkdownReport(report)],
    [`${base}.html`, generator.generateHTMLReport(report)],
    [`${base}.json`, generator.generateJSONReport(report)]
  ];
  await Promise.all(outputs.map(([file, content]) => writeFile(file, content, 'utf8')));
  return outputs.map(([file]) => file);
}

/**
 * Main entry point for the Claude Multi-Agent Code Review System
 * Usage: npm run dev <owner> <repo> <pr-number>
 */
async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if ('error' in args) {
    console.error(`❌ ${args.error}\n\n${USAGE}`);
    return 1;
  }

  const { errors, authMethod } = validateEnvironment(process.env);
  if (errors.length > 0) {
    errors.forEach(e => console.error(`❌ ${e}`));
    return 1;
  }

  if (authMethod === 'bedrock') {
    // Claude Code (used by the Agent SDK) only routes to Bedrock when this flag is set
    process.env.CLAUDE_CODE_USE_BEDROCK ??= '1';
    console.log('🔐 Using AWS Bedrock authentication');
  } else {
    console.log('🔐 Using Anthropic API authentication');
  }

  const projectRoot = path.resolve(process.env.PROJECT_ROOT ?? process.cwd());
  // npx-launched MCP servers can take longer than Claude Code's default startup timeout
  process.env.MCP_TIMEOUT ??= '120000';
  if (!existsSync(path.join(projectRoot, '.claude', 'skills'))) {
    console.warn(`⚠️  No .claude/skills directory found in PROJECT_ROOT (${projectRoot}); Skills will not load.`);
  }
  if (!process.env.GITHUB_TOKEN) {
    console.warn('⚠️  GITHUB_TOKEN not set; GitHub API rate limits are low and private repos are inaccessible.');
  }

  const { owner, repo, prNumber } = args;
  console.log(`🔍 Reviewing ${owner}/${repo}#${prNumber} with model ${process.env.ANTHROPIC_MODEL}...`);

  try {
    const orchestrator = new CodeReviewOrchestrator({ projectRoot });
    const report = await orchestrator.reviewPullRequest(owner, repo, prNumber);

    const files = await saveReports(report, path.join(projectRoot, 'reports'));

    const { summary } = report;
    console.log('\n✅ Review complete');
    console.log(`   Overall score:             ${summary.overallScore}/100`);
    console.log(`   Files reviewed:            ${summary.totalFiles}`);
    console.log(`   Critical issues:           ${summary.criticalIssues}`);
    console.log(`   High priority tests:       ${summary.highPriorityTests}`);
    console.log(`   Refactoring opportunities: ${summary.refactoringOpportunities}`);
    console.log(`   Duration:                  ${(report.metadata.duration / 1000).toFixed(1)}s`);
    console.log('\n📄 Reports:');
    files.forEach(f => console.log(`   ${f}`));
    return 0;
  } catch (error) {
    console.error(`\n❌ Review failed: ${formatError(error)}`);
    return 1;
  }
}

main().then(code => {
  process.exitCode = code;
});
