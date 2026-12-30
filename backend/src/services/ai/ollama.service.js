import { config } from '../../config.js';
import { one, query, many } from '../../db.js';
import { logEvent } from '../audit.service.js';

function timeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { controller, timer, clear: () => clearTimeout(timer) };
}

export async function getModelPreference() {
  const row = await one(`SELECT value FROM app_settings WHERE key = 'ai_model_preference'`);
  const value = typeof row?.value === 'string' ? row.value.replace(/"/g, '') : null;
  return value || config.aiModelPreference;
}

export async function setModelPreference(model) {
  const name = String(model || '').trim();
  if (!name) {
    const error = new Error('Model name is required.');
    error.status = 422;
    throw error;
  }
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('ai_model_preference', to_jsonb($1::text), now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [name],
  );
  return listModels();
}

export async function listModels() {
  const preferred = await getModelPreference();
  const t = timeout(config.ollamaTimeoutMs);
  try {
    const response = await fetch(`${config.ollamaUrl}/api/tags`, { signal: t.controller.signal });
    if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
    const payload = await response.json();
    const models = (payload.models ?? []).map((model) => model.name);
    const resolved = models.includes(preferred) ? preferred : (models.find((name) => name.startsWith(preferred.split(':')[0])) || models[0] || null);
    return {
      url: config.ollamaUrl,
      status: 'online',
      reachable: true,
      preferred,
      resolved,
      models,
      error: models.length ? null : 'Ollama is reachable but no local model is installed.',
    };
  } catch (error) {
    return {
      url: config.ollamaUrl,
      status: 'offline',
      reachable: false,
      preferred,
      resolved: null,
      models: [],
      error: error.name === 'AbortError' ? 'Ollama request timed out.' : (error.message || 'Ollama is unavailable.'),
    };
  } finally {
    t.clear();
  }
}

export async function generate({ prompt, system, model = null, timeoutMs = 60_000, options = null, format = null }) {
  const info = await listModels();
  if (!info.reachable || !info.resolved) {
    const error = new Error(info.error || 'Local Ollama model is unavailable.');
    error.status = 503;
    throw error;
  }
  const t = timeout(timeoutMs);
  try {
    const response = await fetch(`${config.ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: t.controller.signal,
      body: JSON.stringify({
        model: model || info.resolved,
        prompt,
        system: system || 'You explain deterministic trading-engine output. Never invent prices, indicators, orders or broker responses. Use only the supplied data.',
        stream: false,
        ...(format ? { format } : {}),
        options: { temperature: 0.2, ...(options || {}) },
      }),
    });
    if (!response.ok) throw new Error(`Ollama HTTP ${response.status}`);
    const payload = await response.json();
    return { model: model || info.resolved, text: payload.response ?? '' };
  } finally {
    t.clear();
  }
}

async function activeMode() {
  const { getMode } = await import('../execution/execution.service.js');
  return getMode();
}

export async function explainDecision(kind = 'decision') {
  const mode = await activeMode();
  const [signalRows, decisionRows, positionRows, events] = await Promise.all([
    many(`SELECT * FROM signals ORDER BY ts DESC LIMIT 1`),
    many(`SELECT id, ts, decision, symbol, status, reasons, mode FROM trade_decisions WHERE mode = $1 ORDER BY ts DESC LIMIT 5`, [mode]),
    many(`SELECT id, mode, symbol, quantity, entry_price, current_price, stop_loss, target, status FROM positions WHERE mode = $1 AND status = 'OPEN' LIMIT 5`, [mode]),
    many(`SELECT ts, level, category, message FROM system_events
           WHERE mode = $1 OR (mode IS NULL AND category NOT IN ('execution', 'risk'))
           ORDER BY ts DESC LIMIT 10`, [mode]),
  ]);
  const context = {
    kind,
    mode,
    latest_signal: signalRows[0] ?? null,
    recent_decisions: decisionRows,
    open_positions: positionRows,
    recent_events: events,
  };
  const prompt = `Explain this K.A.R.N.A. trading-engine state in plain, short English. State exact blockers and data gaps. Do not suggest or invent trades.\n\nENGINE DATA (JSON):\n${JSON.stringify(context, null, 2).slice(0, 12000)}`;
  try {
    const result = await generate({ prompt });
    await query(
      `INSERT INTO ai_analyses (kind, model, prompt_summary, output, grounded_on, agreement, mode)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [kind, result.model, `${kind} explanation requested`, result.text, JSON.stringify(context), 'explanation_only', mode],
    );
    return { ok: true, model: result.model, output: result.text, grounded_on: context };
  } catch (error) {
    return { ok: false, error: error.message, output: null, grounded_on: context };
  }
}

export async function chat(message, conversationId = null) {
  const mode = await activeMode();
  const positions = await many(`SELECT symbol, quantity, entry_price, current_price, status, mode FROM positions WHERE mode = $1 AND status = 'OPEN' LIMIT 5`, [mode]);
  const decisions = await many(`SELECT ts, decision, symbol, status, reasons, mode FROM trade_decisions WHERE mode = $1 ORDER BY ts DESC LIMIT 3`, [mode]);
  const context = { mode, open_positions: positions, recent_decisions: decisions, conversation_id: conversationId };
  const prompt = `Operator question: ${String(message || '').slice(0, 2000)}\n\nGROUNDED ENGINE DATA (JSON):\n${JSON.stringify(context, null, 2).slice(0, 10000)}`;
  const result = await generate({ prompt });
  await query(
    `INSERT INTO ai_analyses (kind, model, prompt_summary, output, grounded_on, agreement, mode)
     VALUES ('chat',$1,$2,$3,$4,'assistant',$5)`,
    [result.model, String(message || '').slice(0, 200), result.text, JSON.stringify(context), mode],
  );
  return {
    conversation_id: conversationId ?? 1,
    role: 'assistant',
    content: result.text,
    model: result.model,
    grounded: true,
  };
}

export async function recentAnalyses(limit = 20, mode = null) {
  if (mode === 'paper' || mode === 'live') {
    return many(
      `SELECT id, ts, kind, model, output, agreement, mode FROM ai_analyses WHERE mode = $2 ORDER BY ts DESC LIMIT $1`,
      [limit, mode],
    );
  }
  return many(`SELECT id, ts, kind, model, output, agreement, mode FROM ai_analyses ORDER BY ts DESC LIMIT $1`, [limit]);
}

export async function logAiFailure(message, error) {
  await logEvent('warn', 'ai', message, { error: error?.message });
}
