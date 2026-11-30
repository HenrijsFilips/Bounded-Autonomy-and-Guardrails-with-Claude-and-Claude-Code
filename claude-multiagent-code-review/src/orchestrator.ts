import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  query,
  type Options,
  type SDKMessage,
  type SDKUserMessage
} from '@anthropic-ai/claude-agent-sdk';
import { subagents, AGENT_VERSION } from './agents/index.js';
import { mcpServersConfig, githubTools, eslintTools } from './config/mcp.config.js';
import { buildOrchestratorPrompt } from './prompts/index.js';
import { FileAnalysisSchema, FileAnalysisJSONSchema } from './types/analysis-results.js';
import { ReviewReportSchema, type ReviewReport } from './types/report-types.js';
import { GitHubMcpClient, type GitHubClient, type PullRequestFile, type PullRequestInfo } from './services/github-mcp-client.js';
import { RateLimiter, type RateLimiterConfig } from './utils/rate-limiter.js';
import { ReviewError, ErrorCodes, withRetry, withTimeout, formatError, isReviewError } from './utils/error-handler.js';
import {
  logger,
  logReviewStart,
  logReviewComplete,
  logReviewError,
  logAgentStart,
  logAgentComplete
} from './utils/logger.js';

type FileReview = ReviewReport['fileReviews'][number];
type Recommendation = ReviewReport['recommendations'][number];
type Priority = Recommendation['priority'];

/**
 * Signature of the Agent SDK query() function (injectable for testing)
 */
export type QueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}) => AsyncIterable<SDKMessage>;

/**
 * Orchestrator configuration options
 */
export interface OrchestratorOptions {
  /** Rate limits applied to agent requests (merged with defaults) */
  rateLimits?: Partial<RateLimiterConfig>;
  /** Pre-built rate limiter (takes precedence over rateLimits) */
  rateLimiter?: RateLimiter;
  /** Claude model for the orchestrator; subagents inherit it. Defaults to ANTHROPIC_MODEL */
  model?: string;
  /** Directory containing .claude/skills/. Defaults to PROJECT_ROOT or cwd */
  projectRoot?: string;
  /** Maximum number of files to review per PR */
  maxFiles?: number;
  /** Files larger than this are skipped */
  maxFileSizeBytes?: number;
  /** Retry attempts for GitHub and agent calls */
  maxRetries?: number;
  /** Base delay for exponential backoff */
  retryDelayMs?: number;
  /** Timeout for analyzing a single file (all three subagents) */
  agentTimeoutMs?: number;
  /** Max agentic turns per file analysis */
  maxTurns?: number;
  /** Extended thinking budget for the analysis session */
  maxThinkingTokens?: number;
  /** Token estimate used by the rate limiter for each file analysis */
  estimatedTokensPerFile?: number;
  /** GitHub data source (defaults to the GitHub MCP server) */
  githubClient?: GitHubClient;
  /** Agent SDK query function (defaults to the real SDK) */
  queryFn?: QueryFn;
}

const REVIEWABLE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.java', '.go', '.rb', '.rs', '.cs',
  '.php', '.kt', '.swift', '.c', '.cc', '.cpp', '.h', '.hpp', '.scala', '.vue', '.svelte'
]);
const IGNORED_PATH = /(^|\/)(node_modules|dist|build|vendor|\.next|coverage)\/|\.min\.[cm]?js$|\.d\.ts$/;

const PRIORITY_ORDER: Record<Priority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * Main Code Review Orchestrator
 * Coordinates subagents to analyze pull requests and generate comprehensive reports
 */
export class CodeReviewOrchestrator {
  private readonly rateLimiter: RateLimiter;
  private readonly model: string | undefined;
  private readonly projectRoot: string;
  private readonly maxFiles: number;
  private readonly maxFileSizeBytes: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly agentTimeoutMs: number;
  private readonly maxTurns: number;
  private readonly maxThinkingTokens: number | undefined;
  private readonly estimatedTokensPerFile: number;
  private readonly githubClientOverride?: GitHubClient;
  private readonly queryFn: QueryFn;

  constructor(options: OrchestratorOptions = {}) {
    this.rateLimiter = options.rateLimiter ?? new RateLimiter(options.rateLimits);
    this.model = options.model ?? process.env.ANTHROPIC_MODEL;
    this.projectRoot = path.resolve(options.projectRoot ?? process.env.PROJECT_ROOT ?? process.cwd());
    this.maxFiles = options.maxFiles ?? 20;
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? 200_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.agentTimeoutMs = options.agentTimeoutMs ?? 10 * 60 * 1000;
    this.maxTurns = options.maxTurns ?? 30;
    this.maxThinkingTokens = options.maxThinkingTokens ?? 4096;
    this.estimatedTokensPerFile = options.estimatedTokensPerFile ?? 8000;
    this.githubClientOverride = options.githubClient;
    this.queryFn = options.queryFn ?? (query as QueryFn);
  }

  /**
   * Effective rate limit configuration
   */
  getRateLimits(): Readonly<RateLimiterConfig> {
    return this.rateLimiter.getConfig();
  }

  /**
   * Review a pull request using parallel subagent analysis
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param prNumber - Pull request number
   * @returns Complete review report
   */
  async reviewPullRequest(
    owner: string,
    repo: string,
    prNumber: number
  ): Promise<ReviewReport> {
    const startTime = Date.now();
    const github = this.githubClientOverride ?? new GitHubMcpClient();
    const workspace = path.join(
      this.projectRoot,
      '.review-workspace',
      `${sanitize(owner)}-${sanitize(repo)}-${prNumber}-${startTime}`
    );

    logReviewStart(owner, repo, prNumber);

    try {
      const [pr, allFiles] = await Promise.all([
        this.fetchPullRequestInfo(github, owner, repo, prNumber),
        withRetry(() => github.listPullRequestFiles(owner, repo, prNumber), this.maxRetries, this.retryDelayMs)
      ]);

      const files = this.selectReviewableFiles(allFiles);
      logger.info('Fetched pull request files', {
        title: pr.title,
        totalFiles: allFiles.length,
        reviewableFiles: files.length
      });

      const changedFiles = allFiles.map(f => f.filename);
      const results = await Promise.allSettled(
        files.map(file => this.reviewFile(github, { owner, repo, prNumber, pr, file, changedFiles, workspace }))
      );

      const fileReviews: FileReview[] = [];
      const failedFiles: string[] = [];
      results.forEach((result, idx) => {
        const filename = files[idx]!.filename;
        if (result.status === 'fulfilled') {
          fileReviews.push(result.value);
        } else {
          failedFiles.push(filename);
          logger.warn('File analysis failed; continuing with remaining files', {
            file: filename,
            error: formatError(result.reason)
          });
        }
      });

      if (files.length > 0 && fileReviews.length === 0) {
        throw new ReviewError('All file analyses failed', ErrorCodes.AGENT_FAILED, { failedFiles });
      }

      const report = this.buildReport(owner, repo, prNumber, fileReviews, failedFiles, startTime);
      const validated = ReviewReportSchema.safeParse(report);
      if (!validated.success) {
        throw new ReviewError(
          `Review report failed schema validation: ${validated.error.message}`,
          ErrorCodes.VALIDATION_FAILED
        );
      }

      logReviewComplete(owner, repo, prNumber, validated.data.summary.overallScore, validated.data.metadata.duration);
      return validated.data;
    } catch (error) {
      logReviewError(owner, repo, prNumber, error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
      if (!this.githubClientOverride) {
        await github.close();
      }
    }
  }

  /**
   * PR metadata, falling back to the base repo's pull ref when it can't be loaded
   * (e.g. server-github rejects PRs whose head fork was deleted). Missing PRs are
   * detected by listPullRequestFiles, which runs in parallel.
   */
  private async fetchPullRequestInfo(
    github: GitHubClient,
    owner: string,
    repo: string,
    prNumber: number
  ): Promise<PullRequestInfo> {
    try {
      return await withRetry(() => github.getPullRequest(owner, repo, prNumber), this.maxRetries, this.retryDelayMs);
    } catch (error) {
      logger.warn('Could not load PR metadata; using the base repository pull ref', {
        error: formatError(error)
      });
      return {
        number: prNumber,
        title: `Pull request #${prNumber}`,
        state: 'unknown',
        baseRef: 'unknown',
        headSha: `refs/pull/${prNumber}/head`,
        headOwner: owner,
        headRepo: repo
      };
    }
  }

  /**
   * Keep source files that were added/modified, skipping generated/vendored code
   */
  private selectReviewableFiles(files: PullRequestFile[]): PullRequestFile[] {
    const reviewable = files.filter(f =>
      f.status !== 'removed' &&
      REVIEWABLE_EXTENSIONS.has(path.extname(f.filename).toLowerCase()) &&
      !IGNORED_PATH.test(f.filename)
    );
    if (reviewable.length > this.maxFiles) {
      logger.warn('Too many files in PR; reviewing the most-changed files only', {
        reviewable: reviewable.length,
        maxFiles: this.maxFiles
      });
      return [...reviewable]
        .sort((a, b) => (b.additions + b.deletions) - (a.additions + a.deletions))
        .slice(0, this.maxFiles);
    }
    return reviewable;
  }

  /**
   * Fetch one file, write it to the local workspace, and run the three subagents on it
   */
  private async reviewFile(
    github: GitHubClient,
    ctx: {
      owner: string;
      repo: string;
      prNumber: number;
      pr: PullRequestInfo;
      file: PullRequestFile;
      changedFiles: string[];
      workspace: string;
    }
  ): Promise<FileReview> {
    const { file, pr, workspace } = ctx;
    const localPath = path.resolve(workspace, file.filename);
    if (!localPath.startsWith(workspace + path.sep)) {
      throw new ReviewError(`Refusing to write file outside workspace: ${file.filename}`, ErrorCodes.VALIDATION_FAILED);
    }

    const content = await withRetry(
      () => github.getFileContent(pr.headOwner, pr.headRepo, file.filename, pr.headSha),
      this.maxRetries,
      this.retryDelayMs
    );
    if (Buffer.byteLength(content, 'utf8') > this.maxFileSizeBytes) {
      throw new ReviewError(`File too large to review: ${file.filename}`, ErrorCodes.VALIDATION_FAILED, {
        maxFileSizeBytes: this.maxFileSizeBytes
      });
    }

    await mkdir(path.dirname(localPath), { recursive: true });
    await writeFile(localPath, content, 'utf8');

    const prompt = buildOrchestratorPrompt({
      owner: ctx.owner,
      repo: ctx.repo,
      prNumber: ctx.prNumber,
      prTitle: pr.title,
      file: file.filename,
      localPath,
      headOwner: pr.headOwner,
      headRepo: pr.headRepo,
      headSha: pr.headSha,
      patch: file.patch,
      changedFiles: ctx.changedFiles
    });

    const analysis = await withRetry(
      () => this.runWithRateLimit(() => this.runAnalysisWithTimeout(prompt, file.filename)),
      this.maxRetries,
      this.retryDelayMs
    );

    // Subagents may echo a different path format; the PR path is authoritative
    return {
      file: file.filename,
      codeQuality: { ...analysis.codeQuality, file: file.filename },
      testCoverage: { ...analysis.testCoverage, file: file.filename },
      refactorings: { ...analysis.refactorings, file: file.filename }
    };
  }

  private async runWithRateLimit<T>(fn: () => Promise<{ result: T; tokens?: number }>): Promise<T> {
    await this.rateLimiter.acquire(this.estimatedTokensPerFile);
    try {
      const { result, tokens } = await fn();
      this.rateLimiter.release(tokens);
      return result;
    } catch (error) {
      this.rateLimiter.release();
      throw error;
    }
  }

  private async runAnalysisWithTimeout(prompt: string, file: string) {
    const abortController = new AbortController();
    try {
      return await withTimeout(
        () => this.runAnalysis(prompt, file, abortController),
        this.agentTimeoutMs,
        `Analysis of ${file} timed out`
      );
    } catch (error) {
      if (isReviewError(error) && error.code === ErrorCodes.AGENT_TIMEOUT) {
        abortController.abort();
      }
      throw error;
    }
  }

  /**
   * Run the orchestrator agent for a single file. It spawns the three subagents
   * in parallel via the Task tool and returns their merged structured output.
   */
  private async runAnalysis(
    prompt: string,
    file: string,
    abortController: AbortController
  ): Promise<{ result: ReturnType<typeof FileAnalysisSchema.parse>; tokens?: number }> {
    const startTimes = new Map<string, { agent: string; start: number }>();

    const messages = this.queryFn({
      prompt: singleMessage(prompt),
      options: {
        model: this.model,
        cwd: this.projectRoot,
        settingSources: ['project'],
        agents: subagents,
        mcpServers: mcpServersConfig,
        allowedTools: [
          'Task',
          'Skill',
          'Read',
          'Grep',
          'Glob',
          githubTools.getFileContents,
          eslintTools.lint
        ],
        outputFormat: { type: 'json_schema', schema: FileAnalysisJSONSchema },
        maxTurns: this.maxTurns,
        maxThinkingTokens: this.maxThinkingTokens,
        abortController
      }
    });

    for await (const message of messages) {
      if (message.type === 'system' && message.subtype === 'init') {
        for (const server of message.mcp_servers ?? []) {
          if (server.status !== 'connected') {
            logger.warn('MCP server not connected', { server: server.name, status: server.status, file });
          }
        }
      } else if (message.type === 'assistant') {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'tool_use' && block.name === 'Task') {
            const agent = String((block.input as { subagent_type?: string }).subagent_type ?? 'unknown');
            startTimes.set(block.id, { agent, start: Date.now() });
            logAgentStart(agent, file);
          }
        }
      } else if (message.type === 'user') {
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result' && startTimes.has(block.tool_use_id)) {
              const { agent, start } = startTimes.get(block.tool_use_id)!;
              logAgentComplete(agent, file, Date.now() - start);
            }
          }
        }
      } else if (message.type === 'result') {
        if (message.subtype !== 'success') {
          throw new ReviewError(
            `Analysis of ${file} failed: ${message.subtype}`,
            message.subtype === 'error_max_structured_output_retries'
              ? ErrorCodes.STRUCTURED_OUTPUT_FAILED
              : ErrorCodes.AGENT_FAILED,
            { file, errors: message.errors }
          );
        }

        const parsed = FileAnalysisSchema.safeParse(message.structured_output);
        if (!parsed.success) {
          throw new ReviewError(
            `Structured output validation failed for ${file}: ${parsed.error.message}`,
            ErrorCodes.STRUCTURED_OUTPUT_FAILED,
            { file }
          );
        }

        const tokens = message.usage
          ? (message.usage.input_tokens ?? 0) + (message.usage.output_tokens ?? 0)
          : undefined;
        logger.debug('File analysis completed', { file, turns: message.num_turns, costUsd: message.total_cost_usd });
        return { result: parsed.data, tokens };
      }
    }

    throw new ReviewError(`Analysis of ${file} ended without a result`, ErrorCodes.AGENT_FAILED, { file });
  }

  private buildReport(
    owner: string,
    repo: string,
    prNumber: number,
    fileReviews: FileReview[],
    failedFiles: string[],
    startTime: number
  ): ReviewReport {
    const allIssues = fileReviews.flatMap(r => r.codeQuality.issues);
    const allUntested = fileReviews.flatMap(r => r.testCoverage.untestedPaths);

    const overallScore = fileReviews.length
      ? Math.round(fileReviews.reduce((sum, r) => sum + r.codeQuality.overallScore, 0) / fileReviews.length)
      : 100;

    const agentVersions: Record<string, string> = { orchestrator: AGENT_VERSION };
    for (const name of Object.keys(subagents)) {
      agentVersions[name] = this.model ? `${AGENT_VERSION} (${this.model})` : AGENT_VERSION;
    }

    return {
      pullRequest: { owner, repo, number: prNumber },
      fileReviews,
      summary: {
        totalFiles: fileReviews.length,
        overallScore,
        criticalIssues: allIssues.filter(i => i.severity === 'critical').length,
        highPriorityTests: allUntested.filter(p => p.priority === 'critical' || p.priority === 'high').length,
        refactoringOpportunities: fileReviews.reduce((sum, r) => sum + r.refactorings.suggestions.length, 0)
      },
      recommendations: buildRecommendations(fileReviews, failedFiles),
      metadata: {
        analyzedAt: new Date().toISOString(),
        duration: Date.now() - startTime,
        agentVersions
      }
    };
  }
}

/**
 * Derive prioritized, de-duplicated recommendations from all file reviews
 */
export function buildRecommendations(fileReviews: FileReview[], failedFiles: string[] = []): Recommendation[] {
  const groups = new Map<string, Recommendation & { count: number; example: string }>();

  const add = (key: string, priority: Priority, category: string, file: string, example: string) => {
    const group = groups.get(key) ?? { priority, category, description: '', files: [], count: 0, example };
    group.count++;
    if (!group.files.includes(file)) group.files.push(file);
    groups.set(key, group);
  };

  for (const review of fileReviews) {
    for (const issue of review.codeQuality.issues) {
      if (issue.severity === 'info' || issue.severity === 'low') continue;
      add(`issue:${issue.severity}:${issue.category}`, issue.severity, issue.category, review.file, issue.suggestion || issue.description);
    }
    for (const untested of review.testCoverage.untestedPaths) {
      if (untested.priority !== 'critical' && untested.priority !== 'high') continue;
      add(`test:${untested.priority}`, untested.priority, 'testing', review.file, untested.location);
    }
    if (!review.testCoverage.hasTests) {
      add('test:missing', 'medium', 'testing', review.file, review.file);
    }
    for (const suggestion of review.refactorings.suggestions) {
      if (suggestion.impact !== 'high') continue;
      add('refactor:high', 'medium', 'refactoring', review.file, suggestion.description);
    }
  }

  const recommendations: Recommendation[] = [...groups.entries()].map(([key, g]) => {
    let description: string;
    if (key.startsWith('issue:')) {
      description = `Fix ${g.count} ${g.priority}-severity ${g.category} issue(s). Example: ${truncate(g.example, 160)}`;
    } else if (key === 'test:missing') {
      description = `No existing tests found for ${g.count} changed file(s); add unit tests before merging.`;
    } else if (key.startsWith('test:')) {
      description = `Add tests for ${g.count} untested ${g.priority}-priority code path(s), e.g. ${truncate(g.example, 120)}.`;
    } else {
      description = `Consider ${g.count} high-impact refactoring(s). Example: ${truncate(g.example, 160)}`;
    }
    return { priority: g.priority, category: g.category, description, files: g.files };
  });

  if (failedFiles.length > 0) {
    recommendations.push({
      priority: 'high',
      category: 'review-incomplete',
      description: `Automated analysis failed for ${failedFiles.length} file(s); review them manually.`,
      files: failedFiles
    });
  }

  return recommendations.sort(
    (a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || b.files.length - a.files.length
  );
}

async function* singleMessage(content: string): AsyncGenerator<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: null,
    session_id: 'code-review-orchestrator'
  };
}

function sanitize(value: string): string {
  return value.replace(/[^\w.-]/g, '_');
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
