import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import { TEST_COVERAGE_ANALYZER_PROMPT } from '../prompts/index.js';
import { githubTools } from '../config/mcp.config.js';

export const testCoverageAnalyzer: AgentDefinition = {
  description:
    'Finds existing tests for a changed source file and identifies untested functions, branches and edge cases. ' +
    'Use for test coverage review of a changed file.',
  prompt: TEST_COVERAGE_ANALYZER_PROMPT,
  tools: ['Read', 'Grep', 'Glob', 'Skill', githubTools.getFileContents],
  model: 'inherit'
};
