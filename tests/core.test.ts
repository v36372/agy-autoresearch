import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  autoresearchSummaryPathsFor,
  buildAutoresearchCompactionSummary,
} from '../src/core/compaction.ts';
import { reconstructJsonlState } from '../src/core/jsonl.ts';
import { computeConfidence, formatNum, isBetter, parseMetricLines } from '../src/core/metrics.ts';
import {
  classifyCandidate,
  classifyGeoMeanCandidate,
  computeParetoFrontier,
  findCrossoverPair,
} from '../src/core/pareto.ts';
import { projectLog, projectObjectives } from '../src/core/projection.ts';
import { TimingCollector, summarizeTiming } from '../src/core/timing.ts';

await describe('parseMetricLines', async () => {
  await it('parses primary, secondary, unicode units, and ignores invalid or unsafe keys', () => {
    const out = [
      'warmup complete',
      'METRIC latency_ms=42.5',
      'METRIC throughput_toks=1850',
      'METRIC parse_µs=310',
      'METRIC __proto__=999',
      'METRIC constructor=123',
      'METRIC broken=notanumber',
      'METRIC latency_ms=39.25',
    ].join('\n');

    const map = parseMetricLines(out);
    assert.equal(map.get('latency_ms'), 39.25);
    assert.equal(map.get('throughput_toks'), 1850);
    assert.equal(map.get('parse_µs'), 310);
    assert.equal(map.has('__proto__'), false);
    assert.equal(map.has('constructor'), false);
    assert.equal(map.has('broken'), false);
  });
});

await describe('reconstructJsonlState & projection', async () => {
  await it('preserves minDeltaPercent on objectives, segments, and ignore/unignore events', () => {
    const jsonl = [
      JSON.stringify({
        bestDirection: 'lower',
        metricName: 'latency_ms',
        metricUnit: 'ms',
        name: 'Fast parser',
        objectives: [
          { direction: 'lower', minDeltaPercent: 2.5, name: 'latency_ms', unit: 'ms', weight: 2 },
          { direction: 'higher', minDeltaPercent: 1.5, name: 'throughput', unit: 'ops/s', weight: 1 },
        ],
        selectionStrategy: 'pareto',
        type: 'config',
      }),
      JSON.stringify({
        commit: 'aaa1111',
        confidence: null,
        description: 'baseline',
        metric: 100,
        metrics: { throughput: 500 },
        run: 1,
        status: 'keep',
        timestamp: 1000,
      }),
      JSON.stringify({
        commit: 'bbb2222',
        confidence: null,
        description: 'bad outlier',
        metric: 10,
        metrics: { throughput: 9999 },
        run: 2,
        status: 'keep',
        timestamp: 2000,
      }),
      JSON.stringify({ reason: 'broken harness', run: 2, type: 'ignore' }),
      JSON.stringify({
        commit: 'ccc3333',
        confidence: 2.5,
        description: 'faster loop',
        metric: 80,
        metrics: { throughput: 600 },
        run: 3,
        status: 'keep',
        timestamp: 3000,
      }),
    ].join('\n');

    const state = reconstructJsonlState(jsonl);
    assert.equal(state.objectives.length, 2);
    assert.equal(state.objectives[0]?.minDeltaPercent, 2.5);
    assert.equal(state.objectives[1]?.minDeltaPercent, 1.5);

    const view = projectLog(jsonl);
    assert.equal(view.counts.total, 2);
    assert.equal(view.baseline?.metric, 100);
    assert.equal(view.best?.metric, 80);
    assert.equal(view.best?.run, 3);

    const objView = projectObjectives({
      bestDirection: state.bestDirection,
      currentSegment: state.currentSegment,
      maxRegressionPercent: null,
      metricName: state.metricName,
      metricUnit: state.metricUnit,
      objectives: state.objectives,
      results: state.results,
      secondaryMetrics: state.secondaryMetrics,
      selectionStrategy: 'pareto',
    });
    assert.notEqual(objView, null);
    assert.deepEqual(objView?.frontierRuns, [3]);
  });
});

await describe('pareto & geomean multi-objective logic', async () => {
  const objectives = [
    { direction: 'lower' as const, name: 'latency', weight: 1 },
    { direction: 'higher' as const, name: 'throughput', weight: 1 },
  ];

  await it('identifies non-dominated specialists and crossover pairs', () => {
    const candidates = [
      { commit: 'a', description: 'base', run: 1, values: { latency: 100, throughput: 100 } },
      { commit: 'b', description: 'low-lat', run: 2, values: { latency: 60, throughput: 110 } },
      { commit: 'c', description: 'hi-tps', run: 3, values: { latency: 90, throughput: 200 } },
      { commit: 'd', description: 'dominated', run: 4, values: { latency: 95, throughput: 105 } },
    ];
    const pf = computeParetoFrontier(candidates, objectives);
    assert.deepEqual(
      pf.frontier.map((p) => p.run),
      [2, 3],
    );
    const crossover = findCrossoverPair(pf);
    assert.notEqual(crossover, null);
    assert.equal(crossover?.left.run, 2);
    assert.equal(crossover?.right.run, 3);

    const dominatedVerdict = classifyCandidate(
      { latency: 95, throughput: 150 },
      pf.frontier,
      objectives,
    );
    assert.equal(dominatedVerdict.status, 'discard');
  });

  await it('enforces maxRegressionPercent floor in geomean mode', () => {
    const existing = [
      { commit: 'a', description: 'base', run: 1, values: { latency: 100, throughput: 100 } },
    ];
    // Throughput tripled, but latency doubled (-50% regression on latency -> exceeds 10% floor)
    const verdict = classifyGeoMeanCandidate(
      { latency: 200, throughput: 300 },
      existing,
      objectives,
      10,
    );
    assert.equal(verdict.status, 'discard');
    assert.match(verdict.reason, /max regression floor/);
  });
});

await describe('confidence, formatting, timing, and compaction summary', async () => {
  await it('computes MAD confidence and formats metrics cleanly', () => {
    assert.equal(formatNum(1234.56, 'ms'), '1,234.6ms');
    assert.equal(formatNum(0.0042, 's'), '0.0042s');
    assert.equal(isBetter(10, 20, 'lower'), true);
    assert.equal(isBetter(20, 10, 'higher'), true);

    const runs = [
      { commit: 'a', confidence: null, description: 'base', metric: 100, metrics: {}, run: 1, segment: 0, status: 'keep' as const, timestamp: 1 },
      { commit: 'b', confidence: null, description: 'd1', metric: 101, metrics: {}, run: 2, segment: 0, status: 'discard' as const, timestamp: 2 },
      { commit: 'c', confidence: null, description: 'd2', metric: 99, metrics: {}, run: 3, segment: 0, status: 'discard' as const, timestamp: 3 },
      { commit: 'd', confidence: null, description: 'win', metric: 80, metrics: {}, run: 4, segment: 0, status: 'keep' as const, timestamp: 4 },
    ];
    const conf = computeConfidence(runs, 0, 'lower');
    assert.notEqual(conf, null);
    assert.ok((conf ?? 0) >= 5);
  });

  await it('collects custom TIMING spans and builds deterministic compaction summary', () => {
    const collector = new TimingCollector(1000);
    collector.feed('TIMING start compile 1100\nTIMING end compile 1750\n', 'stdout', 1750);
    collector.feed('TIMING start checks 1800\n', 'stdout', 1800);
    const spans = collector.finish(2000);
    assert.equal(spans.length, 1);
    assert.equal(collector.warnings.length, 1);

    const summary = summarizeTiming(
      [
        { endedAt: 2000, name: 'experiment', source: 'automatic', startedAt: 1000 },
        ...spans,
      ],
      800,
      2100,
    );
    assert.equal(summary.runSeconds, 1);
    assert.equal(summary.longest?.name, 'compile');

    const tmp = mkdtempSync(path.join(tmpdir(), 'agy-ar-compact-'));
    try {
      mkdirSync(path.join(tmp, '.auto'), { recursive: true });
      writeFileSync(path.join(tmp, '.auto', 'prompt.md'), '# Rules\nOnly edit src/parser.ts\n');
      writeFileSync(path.join(tmp, '.auto', 'ideas.md'), '- Try SIMD scanning\n');
      writeFileSync(
        path.join(tmp, '.auto', 'log.jsonl'),
        [
          JSON.stringify({ bestDirection: 'lower', metricName: 'ms', metricUnit: 'ms', name: 'Speedup', type: 'config' }),
          JSON.stringify({ asi: { finding: 'baseline stable', hypothesis: 'measure' }, commit: 'aaa', confidence: null, description: 'baseline', metric: 100, metrics: {}, run: 1, status: 'keep', timestamp: 1 }),
          JSON.stringify({ asi: { finding: 'inlining cut 20ms', next_action_hint: 'pool buffers' }, commit: 'bbb', confidence: 4, description: 'inline hot path', metric: 80, metrics: {}, run: 2, status: 'keep', timestamp: 2 }),
        ].join('\n') + '\n',
      );

      const md = buildAutoresearchCompactionSummary(autoresearchSummaryPathsFor(tmp));
      assert.match(md, /# Autoresearch Compaction Summary/);
      assert.match(md, /Only edit src\/parser\.ts/);
      assert.match(md, /Try SIMD scanning/);
      assert.match(md, /inline hot path/);
      assert.match(md, /next: pool buffers/);
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  });
});
