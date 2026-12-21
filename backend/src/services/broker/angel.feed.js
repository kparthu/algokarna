import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import { config } from '../../config.js';
import { restoreSession, getCredentialsDecrypted } from './broker.service.js';
import { processTick } from '../market/tick.service.js';
import { logEvent } from '../audit.service.js';

const EXCHANGE_TYPES = { NSE_CM: 1, NSE_FO: 2, BSE_CM: 3, BSE_FO: 4, MCX_FO: 5 };
const PRICE_DIVISOR = 100;

export function parseStreamPacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 51) return null;
  const mode = buffer.readUInt8(0);
  const exchangeType = buffer.readUInt8(1);
  let token = '';
  for (let i = 2; i < 27; i += 1) {
    const code = buffer[i];
    if (code === 0) break;
    token += String.fromCharCode(code);
  }
  const exchangeTimestampMs = Number(buffer.readBigInt64LE(35));
  const ltp = Number(buffer.readBigInt64LE(43)) / PRICE_DIVISOR;
  const packet = {
    mode,
    exchangeType,
    token,
    exchangeTimestamp: new Date(exchangeTimestampMs).toISOString(),
    ltp,
    volume: null,
    openInterest: null,
    bid: null,
    ask: null,
  };
  if (mode >= 2 && buffer.length >= 123) {
    packet.volume = Number(buffer.readBigInt64LE(67));
  }
  if (mode === 3 && buffer.length >= 379) {
    packet.openInterest = Number(buffer.readBigInt64LE(131));
    // Best-5 depth starts at offset 147: 10 entries of 20 bytes each.
    // Entry layout: flag(u16), qty(i64), price(i64), orders(u16).
    const readLevel = (index) => {
      const offset = 147 + index * 20;
      if (offset + 20 > buffer.length) return null;
      const price = Number(buffer.readBigInt64LE(offset + 10)) / PRICE_DIVISOR;
      return price > 0 ? price : null;
    };
    const bestBuy = readLevel(0);
    const bestSell = readLevel(5);
    packet.bid = bestBuy;
    packet.ask = bestSell;
  }
  return packet;
}

class AngelFeed extends EventEmitter {
  constructor() {
    super();
    this.socket = null;
    this.state = 'DISCONNECTED';
    this.subscribedTokens = { NSE: [], NFO: [] };
    this.lastMessageAt = null;
    this.lastError = null;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.manuallyStopped = true;
    this.receivedCount = 0;
  }

  status() {
    return {
      state: this.state,
      connected: this.state === 'CONNECTED',
      subscribed_nifty: this.subscribedTokens.NSE.length,
      subscribed_options: this.subscribedTokens.NFO.length,
      subscribed_option_tokens: this.subscribedTokens.NFO.length,
      last_message_at: this.lastMessageAt,
      last_error: this.lastError,
      received_count: this.receivedCount,
      reconnect_attempts: this.reconnectAttempts,
    };
  }

  async start({ spotToken, optionTokens = [] }) {
    this.manuallyStopped = false;
    this.subscribedTokens = {
      NSE: spotToken ? [String(spotToken)] : [],
      NFO: optionTokens.map(String),
    };
    if (this.socket && (this.state === 'CONNECTED' || this.state === 'CONNECTING')) {
      this.subscribe();
      return true;
    }
    return this.connect();
  }

  async connect() {
    if (this.manuallyStopped) return false;
    const session = await restoreSession();
    const cred = await getCredentialsDecrypted();
    if (!session || !cred) {
      this.state = 'DISCONNECTED';
      this.lastError = 'No verified broker session for WebSocket feed.';
      this.emit('status', this.status());
      return false;
    }
    this.state = 'CONNECTING';
    this.emit('status', this.status());
    const ws = new WebSocket(config.angelWsUrl, {
      headers: {
        Authorization: session.jwt,
        'x-api-key': cred.api_key,
        'x-client-code': cred.client_id,
        'x-feed-token': session.feedToken || '',
      },
      handshakeTimeout: 10_000,
    });
    this.socket = ws;

    ws.on('open', () => {
      this.state = 'CONNECTED';
      this.reconnectAttempts = 0;
      this.lastError = null;
      this.emit('status', this.status());
      this.subscribe();
      void logEvent('info', 'feed', 'Angel One WebSocket connected.');
    });
    ws.on('message', (data, isBinary) => {
      this.lastMessageAt = new Date().toISOString();
      if (!isBinary) {
        const text = data.toString();
        if (/ping/i.test(text)) {
          try { ws.send(text); } catch { /* noop */ }
        }
        return;
      }
      const packet = parseStreamPacket(data);
      if (!packet) return;
      this.receivedCount += 1;
      processTick({
        instrumentToken: Number(packet.token),
        exchange: packet.exchangeType === 2 ? 'NSE' : 'NSE',
        ltp: packet.ltp,
        bid: packet.bid,
        ask: packet.ask,
        volume: packet.volume,
        openInterest: packet.openInterest,
        exchangeTimestamp: packet.exchangeTimestamp,
        receivedTimestamp: new Date().toISOString(),
        source: 'angel_one_ws',
      });
    });
    ws.on('error', (error) => {
      this.lastError = error.message;
    });
    ws.on('close', () => {
      this.state = 'DISCONNECTED';
      this.emit('status', this.status());
      if (!this.manuallyStopped) this.scheduleReconnect();
    });
  }

  subscribe() {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const tokenList = [];
    if (this.subscribedTokens.NSE.length) {
      tokenList.push({ exchangeType: EXCHANGE_TYPES.NSE_CM, tokens: this.subscribedTokens.NSE });
    }
    if (this.subscribedTokens.NFO.length) {
      tokenList.push({ exchangeType: EXCHANGE_TYPES.NSE_FO, tokens: this.subscribedTokens.NFO });
    }
    if (!tokenList.length) return;
    this.socket.send(JSON.stringify({
      correlationID: 'karna-feed',
      action: 1, // subscribe
      params: { mode: 3, tokenList }, // SnapQuote
    }));
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delay = Math.min(1000 * 2 ** Math.min(this.reconnectAttempts, 5), 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  stop() {
    this.manuallyStopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try { this.socket.close(); } catch { /* noop */ }
    }
    this.socket = null;
    this.state = 'DISCONNECTED';
    this.emit('status', this.status());
  }
}

export const angelFeed = new AngelFeed();
