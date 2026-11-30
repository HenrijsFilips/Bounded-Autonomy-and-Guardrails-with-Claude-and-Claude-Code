import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import { CODE_QUALITY_ANALYZER_PROMPT } from '../prompts/index.js';
import { eslintTools } from '../config/mcp.config.js';

export const codeQualityAnalyzer: AgentDefinition = {
  description:
    'Analyzes a single source file for bugs, security vulnerabilities, performance and maintainability issues. ' +
    'Use for code quality review of a changed file.',
  prompt: CODE_QUALITY_ANALYZER_PROMPT,
  tools: ['Read', 'Grep', 'Glob', 'Skill', eslintTools.lint],
  model: 'inherit'
};
