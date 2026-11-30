import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { CodeReviewOrchestrator, type QueryFn } from '../src/orchestrator';
import { DEFAULT_RATE_LIMITS } from '../src/utils/rate-limiter';
import { ReviewReportSchema } from '../src/types/report-types';
import { ErrorCodes, ReviewError } from '../src/utils/error-handler';
import type { GitHubClient, PullRequestFile } from '../src/services/github-mcp-client';
import type { FileAnalysis } from '../src/types/analysis-results';

/**
 * Tests for CodeReviewOrchestrator
 * The GitHub MCP client and the Agent SDK query() are replaced with in-memory fakes.
 */

const PR_INFO = {
  number: 42,
  title: 'Add payment processing',
  state: 'open',
  baseRef: 'main',
  headSha: 'abc123',
  headOwner: 'forker',
  headRepo: 'shop'
};

function createGitHub(files: PullRequestFile[], overrides: Partial<GitHubClient> = {}): GitHubClient {
  return {
    getPullRequest: vi.fn(async () => PR_INFO),
    listPullRequestFiles: vi.fn(async () => files),
    getFileContent: vi.fn(async (_o: string, _r: string, p: string) => `// contents of ${p}\n`),
    close: vi.fn(async () => undefined),
    ...overrides
  };
}

function analysisFor(file: string, opts: { score?: number; critical?: boolean; hasTests?: boolean } = {}): FileAnalysis {
  return {
    codeQuality: {
      file: 'some/other/path.ts',
      issues: [
        ...(opts.critical
          ? [{ line: 10, severity: 'critical' as const, category: 'security' as const, description: 'SQL injection', suggestion: 'Use parameterized queries' }]
          : []),
        { line: 3, severity: 'low' as const, category: 'style' as const, description: 'Prefer const', suggestion: 'Use const' }
      ],
      overallScore: opts.score ?? 80,
      summary: `Quality summary for ${file}`
    },
    testCoverage: {
      file,
      hasTests: opts.hasTests ?? false,
      testFiles: [],
      untestedPaths: [
        { type: 'function', location: 'processPayment()', priority: 'high', reasoning: 'Handles money', suggestedTest: 'it charges the card' }
      ],
      coverageEstimate: 40,
      summary: 'Coverage summary'
    },
    refactorings: {
      file,
      suggestions: [
        { type: 'modernize', location: 'L1-5', impact: 'high', description: 'Use async/await', before: 'cb()', after: 'await fn()', benefits: 'Readability' }
      ],
      summary: 'Refactoring summary'
    }
  };
}

type QueryCall = Parameters<QueryFn>[0];

async function promptText(call: QueryCall): Promise<string> {
  if (typeof call.prompt === 'string') return call.prompt;
  for await (const msg of call.prompt) {
    const content = msg.message.content;
    return typeof content === 'string' ? content : JSON.stringify(content);
  }
  return '';
}

/**
 * Fake query(): emits the message sequence of an orchestrator that spawns 3 subagents
 * and returns the analysis produced by `respond` for the file named in the prompt.
 */
function createQuery(respond: (file: string, prompt: string) => unknown | Promise<unknown>) {
  const calls: QueryCall[] = [];
  const fn: QueryFn = (params) => {
    calls.push(params);
    return (async function* () {
      const prompt = await promptText(params);
      const file = /Repository path: (.+)/.exec(prompt)?.[1]?.trim() ?? 'unknown';
      yield { type: 'system', subtype: 'init', mcp_servers: [{ name: 'github', status: 'connected' }] } as unknown as SDKMessage;
      yield {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: ['code-quality-analyzer', 'test-coverage-analyzer', 'refactoring-suggester'].map((agent, i) => ({
            type: 'tool_use', id: `t${i}`, name: 'Task', input: { subagent_type: agent, prompt: '...' }
          }))
        }
      } as unknown as SDKMessage;
      const structured_output = await respond(file, prompt);
      yield {
        type: 'result',
        subtype: 'success',
        structured_output,
        usage: { input_tokens: 1200, output_tokens: 300 },
        num_turns: 4,
        total_cost_usd: 0.01
      } as unknown as SDKMessage;
    })();
  };
  return { fn, calls };
}

describe('CodeReviewOrchestrator', () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(path.join(tmpdir(), 'review-test-'));
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true });
  });

  const fastOptions = () => ({ projectRoot, model: 'test-model', maxRetries: 1, retryDelayMs: 0 });

  describe('Configuration', () => {
    it('should initialize with default options', () => {
      const orchestrator = new CodeReviewOrchestrator();
      expect(orchestrator.getRateLimits()).toEqual(DEFAULT_RATE_LIMITS);
    });

    it('should accept custom rate limit configuration', () => {
      const orchestrator = new CodeReviewOrchestrator({
        rateLimits: { maxRequestsPerMinute: 10, maxConcurrent: 2 }
      });
      expect(orchestrator.getRateLimits()).toEqual({
        maxRequestsPerMinute: 10,
        maxTokensPerMinute: DEFAULT_RATE_LIMITS.maxTokensPerMinute,
        maxConcurrent: 2
      });
    });
  });

  describe('reviewPullRequest', () => {
    it('should fetch PR files from GitHub MCP', async () => {
      const github = createGitHub([
        { filename: 'src/payment.ts', status: 'modified', additions: 10, deletions: 2, patch: '@@ -1 +1 @@' },
        { filename: 'src/legacy.js', status: 'removed', additions: 0, deletions: 50 },
        { filename: 'README.md', status: 'modified', additions: 1, deletions: 0 },
        { filename: 'node_modules/x/index.js', status: 'added', additions: 1, deletions: 0 }
      ]);
      const { fn, calls } = createQuery(file => analysisFor(file));

      const report = await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('shop-org', 'shop', 42);

      expect(github.getPullRequest).toHaveBeenCalledWith('shop-org', 'shop', 42);
      expect(github.listPullRequestFiles).toHaveBeenCalledWith('shop-org', 'shop', 42);
      // Only reviewable source files are fetched, from the PR head (fork) at the head commit
      expect(github.getFileContent).toHaveBeenCalledTimes(1);
      expect(github.getFileContent).toHaveBeenCalledWith('forker', 'shop', 'src/payment.ts', 'abc123');
      expect(calls).toHaveLength(1);
      expect(report.fileReviews.map(r => r.file)).toEqual(['src/payment.ts']);
    });

    it('should spawn all 3 subagents in parallel', async () => {
      const github = createGitHub([
        { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 },
        { filename: 'src/b.py', status: 'added', additions: 1, deletions: 0 }
      ]);

      let active = 0;
      let maxActive = 0;
      const writtenContents: string[] = [];
      const prompts: string[] = [];
      const { fn, calls } = createQuery(async (file, prompt) => {
        active++;
        prompts.push(prompt);
        maxActive = Math.max(maxActive, active);
        const localPath = /Absolute local path: (.+)/.exec(prompt)![1]!.trim();
        writtenContents.push(await readFile(localPath, 'utf8'));
        await new Promise(resolve => setTimeout(resolve, 20));
        active--;
        return analysisFor(file);
      });

      await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('o', 'r', 1);

      // Files are analyzed concurrently
      expect(maxActive).toBe(2);
      // The file was written to the local workspace for the subagents to Read
      expect(writtenContents[0]).toMatch(/^\/\/ contents of src\//);

      const options = calls[0]!.options!;
      expect(Object.keys(options.agents!).sort()).toEqual([
        'code-quality-analyzer',
        'refactoring-suggester',
        'test-coverage-analyzer'
      ]);
      for (const agent of Object.values(options.agents!)) {
        expect(agent.tools).toContain('Skill');
      }
      expect(options.allowedTools).toEqual(expect.arrayContaining([
        'Task', 'Skill', 'Read', 'mcp__github__get_file_contents', 'mcp__eslint__lint-files'
      ]));
      expect(Object.keys(options.mcpServers!)).toEqual(['github', 'eslint']);
      expect(options.settingSources).toEqual(['project']);
      expect(options.cwd).toBe(path.resolve(projectRoot));
      expect(options.outputFormat?.type).toBe('json_schema');

      const prompt = prompts[0]!;
      expect(prompt).toContain('IN PARALLEL');
      expect(prompt).toContain('ref="abc123"');
    });

    it('should aggregate results into ReviewReport', async () => {
      const github = createGitHub([
        { filename: 'src/payment.ts', status: 'modified', additions: 5, deletions: 0 },
        { filename: 'src/cart.ts', status: 'modified', additions: 5, deletions: 0 }
      ]);
      const { fn } = createQuery(file =>
        file === 'src/payment.ts'
          ? analysisFor(file, { score: 60, critical: true })
          : analysisFor(file, { score: 91, hasTests: true })
      );

      const report = await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('o', 'r', 7);

      expect(report.pullRequest).toEqual({ owner: 'o', repo: 'r', number: 7 });
      expect(report.summary).toEqual({
        totalFiles: 2,
        overallScore: 76, // round((60 + 91) / 2)
        criticalIssues: 1,
        highPriorityTests: 2,
        refactoringOpportunities: 2
      });

      // Subagent-reported paths are normalized to the PR path
      const payment = report.fileReviews.find(r => r.file === 'src/payment.ts')!;
      expect(payment.codeQuality.file).toBe('src/payment.ts');

      // Recommendations are sorted by priority, critical first
      expect(report.recommendations[0]).toMatchObject({ priority: 'critical', category: 'security', files: ['src/payment.ts'] });
      const priorities = report.recommendations.map(r => r.priority);
      const order = { critical: 0, high: 1, medium: 2, low: 3 };
      expect([...priorities].sort((a, b) => order[a] - order[b])).toEqual(priorities);
      expect(report.recommendations).toContainEqual(expect.objectContaining({ category: 'testing', files: ['src/payment.ts'] }));

      expect(report.metadata.agentVersions).toMatchObject({ orchestrator: '1.0.0' });
      expect(Object.keys(report.metadata.agentVersions)).toHaveLength(4);
      expect(() => ReviewReportSchema.parse(report)).not.toThrow();
    });

    it('should validate output with Zod schema', async () => {
      const github = createGitHub([
        { filename: 'src/good.ts', status: 'modified', additions: 1, deletions: 0 },
        { filename: 'src/bad.ts', status: 'modified', additions: 1, deletions: 0 }
      ]);
      const { fn } = createQuery(file => {
        const analysis = analysisFor(file);
        if (file === 'src/bad.ts') {
          // Score outside 0-100 violates CodeQualityResultSchema
          return { ...analysis, codeQuality: { ...analysis.codeQuality, overallScore: 150 } };
        }
        return analysis;
      });

      const report = await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('o', 'r', 1);

      // Invalid file output is dropped (graceful degradation) and flagged for manual review
      expect(report.fileReviews.map(r => r.file)).toEqual(['src/good.ts']);
      expect(report.recommendations).toContainEqual(expect.objectContaining({
        priority: 'high',
        category: 'review-incomplete',
        files: ['src/bad.ts']
      }));
    });

    it('should fail when every file analysis fails', async () => {
      const github = createGitHub([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }]);
      const { fn } = createQuery(() => ({ not: 'a valid analysis' }));

      const error = await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('o', 'r', 1)
        .catch(e => e);

      expect(error).toBeInstanceOf(ReviewError);
      expect(error.code).toBe(ErrorCodes.AGENT_FAILED);
    });

    it('should fall back to the base repo pull ref when PR metadata is unavailable', async () => {
      const github = createGitHub(
        [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0 }],
        { getPullRequest: vi.fn(async () => { throw new Error('head.repo is null'); }) }
      );
      const { fn } = createQuery(file => analysisFor(file));

      const report = await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('o', 'r', 9);

      expect(github.getFileContent).toHaveBeenCalledWith('o', 'r', 'src/a.ts', 'refs/pull/9/head');
      expect(report.fileReviews).toHaveLength(1);
    });

    it('should refuse PR file paths that escape the workspace', async () => {
      const github = createGitHub([
        { filename: '../../escape.ts', status: 'added', additions: 1, deletions: 0 },
        { filename: 'src/ok.ts', status: 'added', additions: 1, deletions: 0 }
      ]);
      const { fn } = createQuery(file => analysisFor(file));

      const report = await new CodeReviewOrchestrator({ ...fastOptions(), githubClient: github, queryFn: fn })
        .reviewPullRequest('o', 'r', 1);

      expect(github.getFileContent).not.toHaveBeenCalledWith('forker', 'shop', '../../escape.ts', 'abc123');
      expect(report.fileReviews.map(r => r.file)).toEqual(['src/ok.ts']);
    });
  });

  describe('Integration', () => {
    // These tests require actual API keys and should be skipped in CI
    it.skip('should review a real small PR', async () => {
      // Run manually with valid ANTHROPIC_API_KEY / ANTHROPIC_MODEL:
      const report = await new CodeReviewOrchestrator().reviewPullRequest('expressjs', 'express', 7610);
      expect(ReviewReportSchema.safeParse(report).success).toBe(true);
    });
  });
});
