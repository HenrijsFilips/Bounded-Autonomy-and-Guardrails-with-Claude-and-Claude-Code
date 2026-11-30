/**
 * Model Context Protocol (MCP) server configurations
 *
 * Required MCP Servers:
 * 1. GitHub - For PR/repo operations
 * 2. ESLint - For code linting and style analysis
 *
 * Documentation:
 * - MCP Protocol: https://modelcontextprotocol.io
 * - GitHub MCP: https://github.com/github/github-mcp-server
 * - ESLint MCP: https://eslint.org/docs/latest/use/mcp
 */

import type { McpStdioServerConfig } from '@anthropic-ai/claude-agent-sdk';

// On Windows `npx` is a .cmd shim, which can't be spawned directly without a shell
const isWindows = process.platform === 'win32';
const npx = (...args: string[]): Pick<McpStdioServerConfig, 'command' | 'args'> =>
  isWindows ? { command: 'cmd', args: ['/c', 'npx', ...args] } : { command: 'npx', args };

export const mcpServersConfig: Record<'github' | 'eslint', McpStdioServerConfig> = {
  /**
   * GitHub MCP Server
   * Provides tools for GitHub API operations.
   *
   * GITHUB_TOKEN is optional (recommended for private repos and higher rate limits).
   * The server expects it as GITHUB_PERSONAL_ACCESS_TOKEN.
   */
  github: {
    type: 'stdio',
    ...npx('-y', '@modelcontextprotocol/server-github'),
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: process.env.GITHUB_TOKEN || '' }
  },

  /**
   * ESLint MCP Server
   * Provides tools for linting and code quality analysis
   */
  eslint: {
    type: 'stdio',
    ...npx('-y', '@eslint/mcp@latest'),
    env: {}
  }
};

/**
 * Fully-qualified MCP tool names (mcp__<server>__<tool>) for allowedTools / agent tools
 */
export const githubTools = {
  getPullRequest: 'mcp__github__get_pull_request',
  getPullRequestFiles: 'mcp__github__get_pull_request_files',
  getFileContents: 'mcp__github__get_file_contents',
  searchCode: 'mcp__github__search_code'
} as const;

export const eslintTools = {
  lint: 'mcp__eslint__lint-files'
} as const;
