// Build read-only backtest results for stored post-market recommendations.
// The replay script supplies the scenario metrics; this module maps each
// recommendation to its test variants and decides PASS / FAIL with the same
// sample rules used by the backtest service.

import { MIN_VALIDATION_TRADES, MIN_OOS_TRADES } from '../backtest.service.js';

const CONDITION_SCENARIOS = [
  'block SUDDEN_REVERSAL',
  'block SUDDEN_REVERSAL + SIDEWAYS',
  'block SIDEWAYS',
];
const TRAILING_SCENARIOS = [
  'trail 15%',
  'trail 20%',
  'trail activation 8%',
  'trail 15% + activation 8%',
];

const METRIC_KEYS = ['trades', 'wins', 'losses', 'win_rate_pct', 'net_pnl', 'max_drawdown', 'profit_factor'];
const round2 = (value) => (value == null || !Number.isFinite(Number(value)) ? null : Math.round(Number(value) * 100) / 100);
const money = (value) => (value == null ? '—' : Number(value).toFixed(2));

function pickMetrics(metrics = {}) {
  return Object.fromEntries(METRIC_KEYS.map((key) => [key, key === 'trades' || key === 'wins' || key === 'losses'
    ? Number(metrics[key] ?? 0)
    : round2(metrics[key])]));
}

export function recommendationScenarios(item = {}) {
  const text = `${item.key ?? ''} ${item.problem ?? ''} ${item.proposed_change ?? ''}`.toLowerCase();
  if (/market[- ]condition|sudden_reversal|sideways|adx/.test(text)) {
    return { group: 'condition_filter', variants: CONDITION_SCENARIOS, primary: 'block SUDDEN_REVERSAL + SIDEWAYS' };
  }
  if (/trail|exit timing|give-back|profit give/.test(text)) {
    return { group: 'trailing', variants: TRAILING_SCENARIOS, primary: 'trail 15%' };
  }
  return { group: 'unmatched', variants: [], primary: null };
}

export function buildPostMarketBacktestResults({ report, scenarioResults = [], meta = {} } = {}) {
  const byKey = new Map(scenarioResults.map((row) => [row.key, row]));
  const baselineRow = byKey.get('baseline') ?? scenarioResults.find((row) => /baseline/i.test(String(row.key)));
  if (!baselineRow) throw new Error('Baseline scenario result is required.');
  const baseline = pickMetrics(baselineRow.metrics);
  const criteria = {
    minimum_total_trades: MIN_VALIDATION_TRADES,
    minimum_out_of_sample_trades: MIN_OOS_TRADES,
    out_of_sample_split: '70/30',
    improvement_rule: 'Net P&L must improve over baseline and max drawdown must not increase.',
    description: `A change passes only when the test uses a 70/30 in-sample/out-of-sample split, has at least ${MIN_VALIDATION_TRADES} total trades and ${MIN_OOS_TRADES} out-of-sample trades, improves net P&L and does not increase max drawdown.`,
  };

  const recommendations = (report?.loss_prevention ?? []).map((item, index) => {
    const mapping = recommendationScenarios(item);
    const variants = mapping.variants.filter((key) => byKey.has(key)).map((key) => {
      const row = byKey.get(key);
      const metrics = pickMetrics(row.metrics);
      const outOfSampleTrades = Number(row.out_of_sample_trades ?? 0);
      const delta = {
        trades: metrics.trades - baseline.trades,
        net_pnl: round2(metrics.net_pnl - baseline.net_pnl),
        max_drawdown: round2(metrics.max_drawdown - baseline.max_drawdown),
      };
      const reasons = [];
      if (metrics.trades < MIN_VALIDATION_TRADES) {
        reasons.push(`Total trades ${metrics.trades} are below the minimum ${MIN_VALIDATION_TRADES}.`);
      }
      if (outOfSampleTrades < MIN_OOS_TRADES) {
        reasons.push(`Out-of-sample trades ${outOfSampleTrades} are below the minimum ${MIN_OOS_TRADES}; the replay did not apply the 70/30 split.`);
      }
      if (!(Number(metrics.net_pnl) > Number(baseline.net_pnl))) {
        reasons.push(`Net P&L did not improve: ₹${money(metrics.net_pnl)} vs baseline ₹${money(baseline.net_pnl)} (change ₹${money(delta.net_pnl)}).`);
      }
      if (Number(metrics.max_drawdown) > Number(baseline.max_drawdown)) {
        reasons.push(`Max drawdown increased: ₹${money(metrics.max_drawdown)} vs baseline ₹${money(baseline.max_drawdown)} (change ₹${money(delta.max_drawdown)}).`);
      }
      return {
        scenario: key,
        passed: reasons.length === 0,
        metrics,
        delta,
        out_of_sample_trades: outOfSampleTrades,
        condition_blocks: Number(row.blocked?.condition ?? 0),
        quality_blocks: Number(row.blocked?.quality ?? 0),
        reasons,
      };
    });
    const primary = variants.find((variant) => variant.scenario === mapping.primary) ?? variants[0] ?? null;
    const passed = variants.some((variant) => variant.passed);
    const status = variants.length === 0 ? 'NOT_TESTED' : (passed ? 'PASSED' : 'FAILED');
    const failureReasons = primary
      ? primary.reasons
      : ['No matching replay scenario was run for this recommendation.'];
    const primaryContext = primary
      ? `Primary test ${primary.scenario}: ${primary.metrics.trades} trades, net ₹${money(primary.metrics.net_pnl)} vs baseline ₹${money(baseline.net_pnl)}, max drawdown ₹${money(primary.metrics.max_drawdown)} vs ₹${money(baseline.max_drawdown)}, condition blocks ${primary.condition_blocks}.`
      : '';
    return {
      index,
      key: item.key ?? null,
      problem: item.problem ?? null,
      proposed_change: item.proposed_change ?? null,
      test_group: mapping.group,
      primary_scenario: primary?.scenario ?? null,
      passed,
      status,
      summary: `${status}. ${primaryContext}`.trim(),
      failure_reasons: failureReasons,
      variants,
      auto_applied: false,
      requires_user_approval: true,
    };
  });

  return {
    schema_version: 1,
    tested_at: meta.tested_at || new Date().toISOString(),
    read_only: true,
    applied: false,
    approval_required: true,
    note: 'Read-only backtest results. No strategy, risk limit or configuration change is applied. Your approval is required before any change.',
    replay: {
      days: meta.replay_days ?? [],
      day_count: (meta.replay_days ?? []).length,
      actual_paper_trades: meta.actual_paper_trades ?? null,
      matched_paper_trades: meta.matched_paper_trades ?? null,
      baseline_replay_trades: baseline.trades,
      out_of_sample_split_applied: false,
      quote_approximation: meta.quote_approximation ?? null,
      exit_approximation: meta.exit_approximation ?? null,
    },
    criteria,
    baseline,
    scenarios: scenarioResults.map((row) => ({
      key: row.key,
      label: row.label ?? row.key,
      metrics: pickMetrics(row.metrics),
      condition_blocks: Number(row.blocked?.condition ?? 0),
      quality_blocks: Number(row.blocked?.quality ?? 0),
    })),
    recommendations,
  };
}
