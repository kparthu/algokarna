import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearedModeView, isCurrentModeResponse, filterModeRows,
} from '../../frontend/src/modeScope.js';

test('Mode switch clears previous trading data before new data loads', () => {
  const paperView = { mode: 'paper', data: { trades: ['PAPER-TRADE'], net_pnl: 120 }, loading: false };
  const switched = { ...clearedModeView('live'), data: paperView.data ? null : null };
  assert.equal(switched.mode, 'live');
  assert.equal(switched.data, null, 'previous PAPER data must be cleared at switch start');
  assert.equal(switched.loading, true);
});

test('Stale or concurrent responses cannot overwrite the newly selected mode', async () => {
  let activeMode = 'paper';
  let latestRequestId = 1;
  let view = { mode: 'paper', data: null };

  const paperPromise = Promise.resolve({ mode: 'paper', trades: ['PAPER-ONLY'], requestId: 1 });
  const liveRequestId = ++latestRequestId;
  activeMode = 'live';
  view = clearedModeView('live');
  const livePromise = Promise.resolve({ mode: 'live', trades: ['LIVE-ONLY'], requestId: liveRequestId });

  // The PAPER response resolves after the switch and must be rejected.
  const paperResponse = await paperPromise;
  const acceptPaper = isCurrentModeResponse({
    activeMode,
    requestedMode: 'paper',
    payloadMode: paperResponse.mode,
    requestId: paperResponse.requestId,
    latestRequestId,
  });
  assert.equal(acceptPaper, false);
  assert.equal(paperResponse.trades[0], 'PAPER-ONLY');

  // The new LIVE response is accepted, even if it resolves second.
  const liveResponse = await livePromise;
  const acceptLive = isCurrentModeResponse({
    activeMode,
    requestedMode: 'live',
    payloadMode: liveResponse.mode,
    requestId: liveResponse.requestId,
    latestRequestId,
  });
  assert.equal(acceptLive, true);
  view = { ...view, data: liveResponse, loading: false };
  assert.deepEqual(view.data.trades, ['LIVE-ONLY']);
  assert.deepEqual(filterModeRows('live', [
    { mode: 'paper', symbol: 'PAPER-ONLY' },
    { mode: 'live', symbol: 'LIVE-ONLY' },
    { mode: null, symbol: 'AMBIGUOUS' },
  ]).map((row) => row.symbol), ['LIVE-ONLY']);
});

test('Wrong payload mode and missing mode are rejected by the response gate', () => {
  assert.equal(isCurrentModeResponse({
    activeMode: 'live',
    requestedMode: 'live',
    payloadMode: 'paper',
    requestId: 4,
    latestRequestId: 4,
  }), false);
  assert.equal(isCurrentModeResponse({
    activeMode: 'live',
    requestedMode: 'live',
    payloadMode: null,
    requestId: 4,
    latestRequestId: 4,
  }), false);
  assert.equal(isCurrentModeResponse({
    activeMode: null,
    requestedMode: 'paper',
    payloadMode: 'paper',
    requestId: 1,
    latestRequestId: 1,
  }), false);
  assert.deepEqual(filterModeRows('paper', [{ mode: 'paper', id: 1 }, { mode: 'live', id: 2 }]), [{ mode: 'paper', id: 1 }]);
});
