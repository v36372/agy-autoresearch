import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { closeAllDashboards } from './core/dashboard.ts';
import {
  runExperiment,
  runExperimentClear,
  runExperimentExport,
  runExperimentSet,
  runExperimentStatus,
} from './core/engine.ts';
import type { JsonObject } from './core/json.ts';
import { isJsonObject } from './core/json.ts';

const objectiveSchema = z.object({
  direction: z.enum(['lower', 'higher']),
  min_delta_percent: z.number().positive().optional(),
  name: z.string().min(1),
  unit: z.string().optional(),
  weight: z.number().positive().optional(),
});

const server = new McpServer({
  name: 'autoresearch-engine',
  version: '0.1.0',
});

server.registerTool(
  'experiment_set',
  {
    description:
      'Initialize or reconfigure an autoresearch optimization session in .auto/log.jsonl and activate the autonomous experiment loop.',
    inputSchema: {
      conversation_id: z
        .string()
        .optional()
        .describe('Conversation ID (injected automatically by PreToolUse hook).'),
      cwd: z
        .string()
        .optional()
        .describe('Workspace root directory (injected automatically by PreToolUse hook).'),
      direction: z
        .enum(['lower', 'higher'])
        .optional()
        .describe('Whether lower or higher metric values are better (default: lower).'),
      experiment_time_goal_seconds: z
        .number()
        .positive()
        .optional()
        .describe('Target max duration per experiment in seconds (default: 300).'),
      max_iterations: z
        .number()
        .int()
        .positive()
        .nullable()
        .optional()
        .describe('Optional hard cap on runs in this segment before pausing automatically.'),
      max_regression_percent: z
        .number()
        .positive()
        .nullable()
        .optional()
        .describe('Optional max regression floor per objective in geomean multi-objective mode.'),
      metric_name: z.string().min(1).describe('Exact primary METRIC key emitted by benchmark.'),
      metric_unit: z.string().optional().describe('Display unit (e.g. ms, s, kb, tok/s, %).'),
      name: z.string().min(1).describe('Short human-readable name for the optimization goal.'),
      objectives: z
        .array(objectiveSchema)
        .optional()
        .describe('Optional 2+ objectives for multi-objective geomean or pareto optimization.'),
      reset_baseline: z
        .boolean()
        .optional()
        .describe('Start a fresh baseline segment (default: true).'),
      selection_strategy: z
        .enum(['geomean', 'pareto'])
        .optional()
        .describe('Multi-objective selection strategy (default: geomean).'),
    },
  },
  async (args) => {
    const result = await runExperimentSet({
      conversationId: args.conversation_id,
      cwd: args.cwd ?? process.cwd(),
      direction: args.direction,
      experimentTimeGoalSeconds: args.experiment_time_goal_seconds,
      maxIterations: args.max_iterations,
      maxRegressionPercent: args.max_regression_percent,
      metricName: args.metric_name,
      metricUnit: args.metric_unit,
      name: args.name,
      objectives: args.objectives?.map((o) => ({
        direction: o.direction,
        minDeltaPercent: o.min_delta_percent,
        name: o.name,
        unit: o.unit,
        weight: o.weight,
      })),
      resetBaseline: args.reset_baseline,
      selectionStrategy: args.selection_strategy,
    });
    return {
      content: [{ text: result.text, type: 'text' }],
      isError: result.isError,
    };
  },
);

server.registerTool(
  'experiment',
  {
    description:
      'Run the benchmark command, parse METRIC lines, run optional .auto/checks.sh, auto-decide keep/discard/crash/checks_failed, git commit kept code or archive+revert rejected code, log to .auto/log.jsonl, and return metrics + coaching tips.',
    inputSchema: {
      asi: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Optional structured metadata (ASI) stored with the run in .auto/log.jsonl.'),
      checks_timeout_seconds: z
        .number()
        .positive()
        .optional()
        .describe('Timeout for .auto/checks.sh in seconds (default: 300).'),
      command: z.string().min(1).describe('Benchmark command to run (e.g. bash .auto/measure.sh).'),
      conversation_id: z
        .string()
        .optional()
        .describe('Conversation ID (injected automatically by PreToolUse hook).'),
      cwd: z
        .string()
        .optional()
        .describe('Workspace root directory (injected automatically by PreToolUse hook).'),
      description: z.string().min(1).describe('Short description of what this experiment tests.'),
      finding: z.string().optional().describe('What you observed or expect from this change.'),
      hypothesis: z.string().optional().describe('Why this change should improve the metric.'),
      keep_on_tie: z
        .boolean()
        .optional()
        .describe('Keep changes that tie the best metric (e.g. code simplifications).'),
      next_action_hint: z
        .string()
        .optional()
        .describe('Next experiment idea to pursue after this run.'),
      prev_learning: z
        .string()
        .optional()
        .describe('Key takeaway carried forward from the previous run.'),
      revisits_run: z
        .number()
        .int()
        .positive()
        .optional()
        .describe('Optional prior discarded run number being intentionally revisited.'),
      timeout_seconds: z
        .number()
        .positive()
        .optional()
        .describe('Timeout for benchmark command in seconds (default: 600).'),
    },
  },
  async (args) => {
    let cleanedAsi: JsonObject | undefined;
    if (args.asi !== undefined && isJsonObject(args.asi)) {
      cleanedAsi = args.asi;
    }
    const result = await runExperiment({
      asi: cleanedAsi,
      checksTimeoutSeconds: args.checks_timeout_seconds,
      command: args.command,
      conversationId: args.conversation_id,
      cwd: args.cwd ?? process.cwd(),
      description: args.description,
      finding: args.finding,
      hypothesis: args.hypothesis,
      keepOnTie: args.keep_on_tie,
      nextActionHint: args.next_action_hint,
      prevLearning: args.prev_learning,
      revisitsRun: args.revisits_run,
      timeoutSeconds: args.timeout_seconds,
    });
    return {
      content: [{ text: result.text, type: 'text' }],
      isError: result.isError,
    };
  },
);

server.registerTool(
  'experiment_status',
  {
    description:
      'Inspect current autoresearch session status, metrics, and recent runs, or pause/resume the autonomous loop.',
    inputSchema: {
      action: z
        .enum(['status', 'pause', 'resume'])
        .optional()
        .describe('Action to perform (default: status).'),
      conversation_id: z
        .string()
        .optional()
        .describe('Conversation ID (injected automatically by PreToolUse hook).'),
      cwd: z
        .string()
        .optional()
        .describe('Workspace root directory (injected automatically by PreToolUse hook).'),
    },
  },
  (args) => {
    const result = runExperimentStatus({
      action: args.action,
      conversationId: args.conversation_id,
      cwd: args.cwd ?? process.cwd(),
    });
    return {
      content: [{ text: result.text, type: 'text' }],
      isError: result.isError,
    };
  },
);

server.registerTool(
  'experiment_export',
  {
    description:
      'Start (or reuse) the live local HTTP + SSE browser dashboard for the current autoresearch session and return its URL.',
    inputSchema: {
      cwd: z
        .string()
        .optional()
        .describe('Workspace root directory (injected automatically by PreToolUse hook).'),
      port: z
        .number()
        .int()
        .min(0)
        .max(65_535)
        .optional()
        .describe('Optional local TCP port (0 = auto-assign).'),
    },
  },
  async (args) => {
    const result = await runExperimentExport({
      cwd: args.cwd ?? process.cwd(),
      port: args.port,
    });
    return {
      content: [{ text: result.text, type: 'text' }],
      isError: result.isError,
    };
  },
);

server.registerTool(
  'experiment_clear',
  {
    description:
      'Delete .auto/log.jsonl and reset the autonomous loop to paused (preserving .auto/prompt.md, .auto/measure.sh, and .auto/ideas.md).',
    inputSchema: {
      conversation_id: z
        .string()
        .optional()
        .describe('Conversation ID (injected automatically by PreToolUse hook).'),
      cwd: z
        .string()
        .optional()
        .describe('Workspace root directory (injected automatically by PreToolUse hook).'),
    },
  },
  (args) => {
    const result = runExperimentClear({
      conversationId: args.conversation_id,
      cwd: args.cwd ?? process.cwd(),
    });
    return {
      content: [{ text: result.text, type: 'text' }],
      isError: result.isError,
    };
  },
);

async function shutdown(): Promise<void> {
  await closeAllDashboards();
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});
process.stdin.on('close', () => {
  void shutdown();
});

try {
  const transport = new StdioServerTransport();
  await server.connect(transport);
} catch (error: unknown) {
  process.stderr.write(
    `[autoresearch-mcp] Fatal error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exit(1);
}
