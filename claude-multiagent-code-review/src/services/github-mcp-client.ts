import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mcpServersConfig } from '../config/mcp.config.js';
import { ReviewError, ErrorCodes } from '../utils/error-handler.js';
import { logger } from '../utils/logger.js';

export interface PullRequestInfo {
  number: number;
  title: string;
  state: string;
  baseRef: string;
  headSha: string;
  /** Owner/repo of the PR head (differs from the base repo for forks) */
  headOwner: string;
  headRepo: string;
}

export interface PullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

/**
 * GitHub data source used by the orchestrator
 */
export interface GitHubClient {
  getPullRequest(owner: string, repo: string, prNumber: number): Promise<PullRequestInfo>;
  listPullRequestFiles(owner: string, repo: string, prNumber: number): Promise<PullRequestFile[]>;
  getFileContent(owner: string, repo: string, filePath: string, ref: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * Fetches PR data deterministically through the GitHub MCP server
 * (the same server the subagents use), so the agents don't spend turns on it.
 */
export class GitHubMcpClient implements GitHubClient {
  private client?: Client;
  private connecting?: Promise<Client>;

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.connecting ??= (async () => {
      const cfg = mcpServersConfig.github;
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        env: { ...getDefaultEnvironment(), ...(cfg.env ?? {}) },
        stderr: 'ignore'
      });
      const client = new Client({ name: 'code-review-orchestrator', version: '1.0.0' });
      await client.connect(transport);
      logger.debug('Connected to GitHub MCP server');
      this.client = client;
      return client;
    })().catch(error => {
      this.connecting = undefined;
      throw new ReviewError(
        `Failed to start GitHub MCP server: ${error instanceof Error ? error.message : String(error)}`,
        ErrorCodes.GITHUB_API_ERROR
      );
    });
    return this.connecting;
  }

  private async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const client = await this.connect();
    let result;
    try {
      result = await client.callTool({ name, arguments: args });
    } catch (error) {
      throw this.toReviewError(name, error instanceof Error ? error.message : String(error));
    }

    const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.filter(c => c.type === 'text').map(c => c.text ?? '').join('\n');
    if (result.isError) {
      throw this.toReviewError(name, text);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ReviewError(`Unexpected response from GitHub tool ${name}`, ErrorCodes.GITHUB_API_ERROR, {
        response: text.slice(0, 200)
      });
    }
  }

  private toReviewError(tool: string, message: string): ReviewError {
    if (/not found/i.test(message)) {
      return new ReviewError(
        `GitHub resource not found (${tool}): ${message}`,
        tool === 'get_file_contents' ? ErrorCodes.FILE_NOT_FOUND : ErrorCodes.PR_NOT_FOUND
      );
    }
    if (/rate limit/i.test(message)) {
      return new ReviewError(`GitHub rate limit exceeded: ${message}`, ErrorCodes.RATE_LIMITED);
    }
    return new ReviewError(`GitHub tool ${tool} failed: ${message}`, ErrorCodes.GITHUB_API_ERROR);
  }

  async getPullRequest(owner: string, repo: string, prNumber: number): Promise<PullRequestInfo> {
    const pr = await this.callTool<{
      number: number;
      title: string;
      state: string;
      base: { ref: string };
      head: { sha: string; repo?: { name: string; owner: { login: string } } | null };
    }>('get_pull_request', { owner, repo, pull_number: prNumber });

    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      baseRef: pr.base.ref,
      headSha: pr.head.sha,
      headOwner: pr.head.repo?.owner.login ?? owner,
      headRepo: pr.head.repo?.name ?? repo
    };
  }

  async listPullRequestFiles(owner: string, repo: string, prNumber: number): Promise<PullRequestFile[]> {
    const files = await this.callTool<PullRequestFile[]>('get_pull_request_files', {
      owner,
      repo,
      pull_number: prNumber
    });
    return files.map(f => ({
      filename: f.filename,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      patch: f.patch
    }));
  }

  async getFileContent(owner: string, repo: string, filePath: string, ref: string): Promise<string> {
    const file = await this.callTool<{ type?: string; content?: string; encoding?: string; size?: number }>(
      'get_file_contents',
      { owner, repo, path: filePath, branch: ref }
    );
    if (Array.isArray(file) || file.type !== 'file' || typeof file.content !== 'string') {
      throw new ReviewError(`Not a file: ${filePath}`, ErrorCodes.FILE_NOT_FOUND);
    }
    return decodeContent(file.content, file.encoding, file.size);
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.connecting = undefined;
    if (client) {
      await client.close().catch(error => {
        logger.debug('Error closing GitHub MCP client', { error: String(error) });
      });
    }
  }
}

/**
 * server-github reports encoding "base64" but already returns decoded text,
 * so only decode when the payload actually looks like base64 of the right size.
 */
function decodeContent(content: string, encoding?: string, size?: number): string {
  if (encoding !== 'base64') return content;
  const compact = content.replace(/\s/g, '');
  const looksBase64 = /^[A-Za-z0-9+/]*={0,2}$/.test(compact);
  if (!looksBase64) return content;
  if (size !== undefined && Buffer.byteLength(content, 'utf8') === size) return content;
  return Buffer.from(compact, 'base64').toString('utf8');
}
