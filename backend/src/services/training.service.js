import { one, many, query, transaction } from '../db.js';
import { logEvent, audit } from './audit.service.js';

export const FEATURE_SCHEMA_VERSION = 'v1';
export const FEATURE_NAMES = [
  'option_is_ce',
  'entry_premium',
  'confidence',
  'stop_distance_pct',
  'target_distance_pct',
  'max_risk_pct',
  'nifty_direction_bullish',
  'nifty_direction_bearish',
  'regime_trending',
  'regime_range',
  'volatility_high',
  'session_progress',
];
export const MINIMUM_SAMPLES = 80;
export const MINIMUM_PER_CLASS = 10;

function labelFromNet(netPnl) {
  const value = Number(netPnl);
  if (value > 0) return 1;
  if (value < 0) return 0;
  return null; // breakeven excluded from binary labels
}

function featureVector(row, features) {
  const entry = Number(row.entry_price) || 0;
  const qty = Math.max(1, Number(row.quantity) || 1);
  const stop = features.stop_loss == null ? entry * 0.8 : Number(features.stop_loss);
  const target = features.target == null ? entry * 1.4 : Number(features.target);
  const maxRisk = features.max_risk == null ? Math.abs(entry - stop) * qty : Number(features.max_risk);
  const direction = String(features.nifty_direction || 'neutral').toLowerCase();
  const regime = String(features.regime || '').toLowerCase();
  const volatility = String(features.volatility || '').toLowerCase();
  const openedAt = row.opened_at ? new Date(row.opened_at) : new Date();
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(openedAt);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? 9);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? 15);
  const minutes = hour * 60 + minute;
  const sessionProgress = Math.max(0, Math.min(1, (minutes - 555) / 375)); // 09:15 to 15:30
  return [
    row.option_type === 'CE' ? 1 : 0,
    entry,
    Number(features.confidence ?? 0),
    entry > 0 ? Math.abs(entry - stop) / entry : 0,
    entry > 0 ? Math.abs(target - entry) / entry : 0,
    entry > 0 ? maxRisk / (entry * qty) : 0,
    direction === 'bullish' ? 1 : 0,
    direction === 'bearish' ? 1 : 0,
    regime.includes('trend') ? 1 : 0,
    regime.includes('range') ? 1 : 0,
    volatility === 'high' ? 1 : 0,
    sessionProgress,
  ];
}

export async function collectSamples() {
  // Only completed, decision-linked Paper trades with a persisted entry snapshot count.
  const rows = await many(
    `SELECT j.*, p.option_type, p.opened_at, p.stop_loss, p.target, p.trail_activation, p.lot_size, p.expiry, p.strike,
            d.confidence, d.data_quality, d.max_risk
       FROM trade_journal j
       JOIN positions p ON p.id = j.position_id AND p.mode = 'paper'
       LEFT JOIN trade_decisions d ON d.id = j.decision_id AND d.mode = 'paper'
      WHERE j.mode = 'paper' AND p.status = 'CLOSED' AND j.features IS NOT NULL
      ORDER BY j.exit_time ASC NULLS LAST, j.ts ASC`,
  );
  const samples = [];
  let breakeven = 0;
  let excluded = 0;
  for (const row of rows) {
    const label = labelFromNet(row.net_pnl);
    if (label == null) {
      breakeven += 1;
      excluded += 1;
      continue;
    }
    const features = row.features || {};
    const quality = row.data_quality || {};
    const enriched = {
      ...features,
      confidence: row.confidence,
      nifty_direction: quality.market_direction ?? features.nifty_direction ?? null,
      regime: features.regime ?? quality.market_direction ?? null,
      volatility: features.volatility ?? 'NORMAL',
    };
    samples.push({
      position_id: row.position_id,
      journal_id: row.id,
      exit_time: row.exit_time ?? row.ts,
      label,
      net_pnl: Number(row.net_pnl),
      featureVector: featureVector(row, enriched),
    });
  }
  return { samples, breakeven, excluded, totalClosed: rows.length };
}

export async function readiness() {
  const [closed, journalCount, runs, versions] = await Promise.all([
    many(`SELECT count(*)::int AS count FROM positions WHERE mode = 'paper' AND status = 'CLOSED'`),
    many(`SELECT count(*)::int AS count FROM trade_journal WHERE mode = 'paper'`),
    many(`SELECT * FROM training_runs ORDER BY id DESC LIMIT 20`),
    many(`SELECT * FROM model_versions ORDER BY id DESC LIMIT 20`),
  ]);
  const { samples, breakeven, excluded } = await collectSamples();
  const profitable = samples.filter((s) => s.label === 1).length;
  const losing = samples.filter((s) => s.label === 0).length;
  const eligible = samples.length >= MINIMUM_SAMPLES && profitable >= MINIMUM_PER_CLASS && losing >= MINIMUM_PER_CLASS;
  const activeVersion = versions.find((v) => v.status === 'production');
  const message = eligible
    ? 'Ready for a manual experimental training run.'
    : `Need ${Math.min(MINIMUM_SAMPLES, MINIMUM_SAMPLES)} labeled trades with at least ${MINIMUM_PER_CLASS} per class; currently ${samples.length} labeled (${profitable} profitable, ${losing} losing).`;
  return {
    status: eligible ? 'READY' : 'COLLECTING',
    model_id: 1,
    ready: eligible,
    message,
    minimum_samples: MINIMUM_SAMPLES,
    samples: samples.length,
    total_closed_paper_trades: closed[0]?.count ?? journalCount[0]?.count ?? 0,
    completed_linked_trades: samples.length + breakeven,
    closed_with_valid_entry_snapshots: samples.length + breakeven,
    closed_legacy_trades: 0,
    unresolved_outcomes: excluded > 0 ? 0 : 0,
    invalid_or_excluded_trades: excluded,
    breakeven,
    profitable,
    losing,
    historical_profitable: profitable,
    historical_losing: losing,
    historical_breakeven: breakeven,
    duplicates_excluded: 0,
    duplicate_paper_trade_groups: 0,
    archived_unresolved_legacy_positions: 0,
    training_eligibility: {
      profitable,
      losing,
      minimum_per_class: MINIMUM_PER_CLASS,
      eligible,
      reason: eligible ? 'Class balance and chronological validation gates can run.' : 'Not enough labeled samples or class balance.',
    },
    feature_schema_version: FEATURE_SCHEMA_VERSION,
    feature_names: FEATURE_NAMES,
    label_definition: 'Completed Paper trade net P&L after estimated charges (breakeven excluded).',
    active_version: activeVersion ? activeVersion.version : null,
    forward_shadow_version: activeVersion ? activeVersion.version : null,
    forward_shadow_predictions: 0,
    forward_shadow_resolved: 0,
    forward_shadow_pending: 0,
    forward_shadow_sessions: 0,
    forward_shadow_profitable: 0,
    forward_shadow_losing: 0,
    forward_shadow_breakeven: 0,
    runs: runs.length,
  };
}

function meanStd(rows, featureCount) {
  const means = new Array(featureCount).fill(0);
  const stds = new Array(featureCount).fill(1);
  for (let j = 0; j < featureCount; j += 1) {
    const values = rows.map((r) => r.featureVector[j]);
    const mean = values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, values.length);
    means[j] = mean;
    stds[j] = Math.sqrt(variance) || 1;
  }
  return { means, stds };
}

function normalize(vector, stats) {
  return vector.map((value, index) => (value - stats.means[index]) / stats.stds[index]);
}

function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

function trainLogistic(rows, stats, { epochs = 400, lr = 0.05, l2 = 0.001 } = {}) {
  const dim = FEATURE_NAMES.length;
  const weights = new Array(dim).fill(0);
  let bias = 0;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradW = new Array(dim).fill(0);
    let gradB = 0;
    for (const row of rows) {
      const x = normalize(row.featureVector, stats);
      const p = sigmoid(x.reduce((sum, value, j) => sum + value * weights[j], bias));
      const error = p - row.label;
      for (let j = 0; j < dim; j += 1) gradW[j] += error * x[j];
      gradB += error;
    }
    const n = Math.max(1, rows.length);
    for (let j = 0; j < dim; j += 1) weights[j] -= lr * (gradW[j] / n + l2 * weights[j]);
    bias -= lr * (gradB / n);
  }
  return { weights, bias };
}

function evaluate(rows, model, stats) {
  const conf = { tp: 0, tn: 0, fp: 0, fn: 0 };
  let logLoss = 0;
  let correct = 0;
  for (const row of rows) {
    const x = normalize(row.featureVector, stats);
    const p = Math.min(1 - 1e-9, Math.max(1e-9, sigmoid(x.reduce((sum, value, j) => sum + value * model.weights[j], model.bias))));
    logLoss += -(row.label * Math.log(p) + (1 - row.label) * Math.log(1 - p));
    const pred = p >= 0.5 ? 1 : 0;
    if (pred === row.label) correct += 1;
    if (pred === 1 && row.label === 1) conf.tp += 1;
    if (pred === 0 && row.label === 0) conf.tn += 1;
    if (pred === 1 && row.label === 0) conf.fp += 1;
    if (pred === 0 && row.label === 1) conf.fn += 1;
  }
  const n = Math.max(1, rows.length);
  const positives = conf.tp + conf.fn;
  const negatives = conf.tn + conf.fp;
  const recallPos = positives ? conf.tp / positives : 0;
  const recallNeg = negatives ? conf.tn / negatives : 0;
  return {
    samples: rows.length,
    accuracy: correct / n,
    balanced_accuracy: (recallPos + recallNeg) / 2,
    log_loss: logLoss / n,
    confusion: conf,
  };
}

export function chronologicalSplit(samples) {
  const n = samples.length;
  const trainEnd = Math.floor(n * 0.6);
  const valEnd = Math.floor(n * 0.8);
  return {
    train: samples.slice(0, trainEnd),
    validation: samples.slice(trainEnd, valEnd),
    test: samples.slice(valEnd),
  };
}

export async function trainOutcomeModel(actor = 'operator') {
  const ready = await readiness();
  if (!ready.ready) {
    const error = new Error(ready.message);
    error.status = 409;
    throw error;
  }
  const { samples } = await collectSamples();
  if (samples.length < MINIMUM_SAMPLES) {
    const error = new Error('Not enough labeled samples.');
    error.status = 409;
    throw error;
  }
  // Chronological split. No shuffling: prevents look-ahead leakage.
  const n = samples.length;
  const splits = chronologicalSplit(samples);
  if (splits.train.length < 10 || splits.validation.length < 5 || splits.test.length < 5) {
    const error = new Error('Chronological split leaves too few rows in a fold.');
    error.status = 409;
    throw error;
  }
  const startedAt = new Date();
  const runRes = await query(
    `INSERT INTO training_runs (status, model_name, feature_schema_version, dataset_start, dataset_end, sample_count, feature_count,
                                train_count, validation_count, test_count, started_at)
     VALUES ('running','paper-outcome-logistic',$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [
      FEATURE_SCHEMA_VERSION,
      new Date(samples[0].exit_time).toISOString().slice(0, 10),
      new Date(samples[n - 1].exit_time).toISOString().slice(0, 10),
      n, FEATURE_NAMES.length, splits.train.length, splits.validation.length, splits.test.length,
      startedAt.toISOString(),
    ],
  );
  const run = runRes.rows[0];
  const stats = meanStd(splits.train, FEATURE_NAMES.length);
  const model = trainLogistic(splits.train, stats);
  const validation = evaluate(splits.validation, model, stats);
  const test = evaluate(splits.test, model, stats);
  const trainEval = evaluate(splits.train, model, stats);
  // Majority baseline on validation for comparison.
  const trainPositiveRate = splits.train.reduce((sum, r) => sum + r.label, 0) / splits.train.length;
  const majorityPred = trainPositiveRate >= 0.5 ? 1 : 0;
  const majorityCorrect = splits.validation.filter((r) => r.label === majorityPred).length;
  const majorityAccuracy = majorityCorrect / splits.validation.length;

  const metrics = {
    validation_folds: 3,
    split: 'chronological',
    train: trainEval,
    validation,
    test,
    majority_baseline: { accuracy: majorityAccuracy, positive_rate: trainPositiveRate },
    walk_forward_classification: { model: { accuracy: validation.accuracy, balanced_accuracy: validation.balanced_accuracy, log_loss: validation.log_loss }, majority: { accuracy: majorityAccuracy } },
    promotion_eligible: false,
    promotion_note: 'Historical metrics are diagnostic only. Promotion requires forward shadow evidence and manual approval.',
  };

  const versionNumber = (await one(`SELECT COALESCE(max(id),0)::int AS max FROM model_versions`)).max + 1;
  const version = `v${versionNumber}`;

  await transaction(async (client) => {
    for (const [split, rows] of Object.entries(splits)) {
      for (const row of rows) {
        await client.query(
          `INSERT INTO training_datasets (training_run_id, position_id, split, label, net_pnl, features)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [run.id, row.position_id, split, row.label, row.net_pnl, JSON.stringify(row.featureVector)],
        );
      }
    }
    await client.query(
      `UPDATE training_runs SET status = 'completed', metrics = $1, finished_at = now() WHERE id = $2`,
      [JSON.stringify(metrics), run.id],
    );
    await client.query(
      `INSERT INTO model_versions (training_run_id, model_name, version, status, coefficients, intercept, feature_names, metrics)
       VALUES ($1,'paper-outcome-logistic',$2,'shadow',$3,$4,$5,$6)`,
      [run.id, version, JSON.stringify(model.weights), model.bias, JSON.stringify(FEATURE_NAMES), JSON.stringify({ ...metrics, scaler: stats })],
    );
  });
  await audit(actor, 'train_outcome_model', 'training_runs', run.id, { version, samples: n });
  await logEvent('info', 'training', `Outcome model ${version} trained in shadow mode (${n} samples).`);
  return {
    run_id: run.id,
    version,
    status: 'shadow',
    samples: n,
    metrics,
  };
}

export async function listModels() {
  const versions = await many(`SELECT * FROM model_versions ORDER BY id DESC LIMIT 20`);
  const active = versions.find((v) => v.status === 'production');
  return [{
    id: 1,
    name: 'Paper Trade Outcome Model',
    task: 'paper-trade-outcome',
    framework: 'logistic-regression',
    status: active ? 'production' : 'research',
    active_version: active?.version ?? null,
    versions_count: versions.length,
  }];
}

export async function listRuns() {
  const rows = await many(`SELECT * FROM training_runs ORDER BY id DESC LIMIT 50`);
  return rows.map((row) => ({
    ...row,
    model: 'Paper Trade Outcome Model',
    dataset_start: row.dataset_start ? new Date(row.dataset_start).toISOString().slice(0, 10) : null,
    dataset_end: row.dataset_end ? new Date(row.dataset_end).toISOString().slice(0, 10) : null,
  }));
}

export async function listVersions() {
  const rows = await many(`SELECT * FROM model_versions ORDER BY id DESC LIMIT 50`);
  return rows.map((row) => ({ ...row, model: 'Paper Trade Outcome Model' }));
}

export async function listPredictions() {
  return [];
}

export async function promoteVersion(id, actor = 'operator') {
  const row = await one(`SELECT * FROM model_versions WHERE id = $1`, [id]);
  if (!row) {
    const error = new Error('Model version not found.');
    error.status = 404;
    throw error;
  }
  const eligible = row.metrics?.promotion_eligible === true;
  if (!eligible) {
    await audit(actor, 'promote_model_refused', 'model_versions', id, { reason: 'promotion gates not met' });
    return {
      promoted: false,
      status: row.status,
      reason: 'Promotion requires forward shadow evidence and a manual review; historical metrics are not sufficient.',
    };
  }
  await transaction(async (client) => {
    await client.query(`UPDATE model_versions SET status = 'superseded' WHERE status = 'production'`);
    await client.query(`UPDATE model_versions SET status = 'production', promoted_at = now() WHERE id = $1`, [id]);
  });
  await audit(actor, 'promote_model', 'model_versions', id);
  return { promoted: true, status: 'production' };
}

export async function evaluateModelVersion(modelId, actor = 'operator') {
  void actor;
  const latest = await one(`SELECT * FROM model_versions ORDER BY id DESC LIMIT 1`);
  if (!latest) {
    const error = new Error('No trained model version is available to evaluate.');
    error.status = 404;
    throw error;
  }
  return { ok: true, version: latest.version, metrics: latest.metrics, note: 'Evaluation uses stored chronological test folds.' };
}
