'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 3000);
const API = 'https://api.coindcx.com';
const PUBLIC = 'https://public.coindcx.com';
const KEY = process.env.COINDCX_API_KEY;
const SECRET = process.env.COINDCX_API_SECRET;
const ROOT = __dirname;

let instrumentsCache = [];
let instrumentsAt = 0;
const submittedSignals = new Map();
const orderLocks = new Set();

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

async function jsonRequest(url, options = {}) {
  const r = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000)
  });

  const text = await r.text();
  let data;

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`CoinDCX returned non-JSON HTTP ${r.status}`);
  }

  if (!r.ok) {
    throw new Error(data.message || data.error || `CoinDCX HTTP ${r.status}`);
  }

  return data;
}

function signedHeaders(body) {
  if (!KEY || !SECRET) {
    throw new Error('CoinDCX API credentials are not configured on server');
  }

  const payload = JSON.stringify(body);
  const signature = crypto
    .createHmac('sha256', SECRET)
    .update(payload)
    .digest('hex');

  return {
    'Content-Type': 'application/json',
    'X-AUTH-APIKEY': KEY,
    'X-AUTH-SIGNATURE': signature
  };
}

function signedGet(endpoint, body) {
  const payload = JSON.stringify(body);
  const headers = {
    ...signedHeaders(body),
    'Content-Length': Buffer.byteLength(payload)
  };

  const u = new URL(API + endpoint);

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'GET',
      headers,
      timeout: 15000
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', c => raw += c);

      res.on('end', () => {
        let d;

        try {
          d = raw ? JSON.parse(raw) : {};
        } catch {
          return reject(new Error('CoinDCX GET returned non-JSON'));
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(
            d.message || d.error || `CoinDCX HTTP ${res.statusCode}`
          ));
        }

        resolve(d);
      });
    });

    req.on('timeout', () => req.destroy(
      new Error('CoinDCX request timed out')
    ));

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function privatePost(endpoint, body) {
  return jsonRequest(API + endpoint, {
    method: 'POST',
    headers: signedHeaders(body),
    body: JSON.stringify(body)
  });
}

async function getInstruments() {
  if (
    instrumentsCache.length &&
    Date.now() - instrumentsAt < 30000
  ) {
    return instrumentsCache;
  }

  const url = API +
    '/exchange/v1/derivatives/futures/data/active_instruments' +
    '?margin_currency_short_name%5B%5D=USDT';

  const d = await jsonRequest(url);

  if (!Array.isArray(d)) {
    throw new Error('Invalid CoinDCX instruments response');
  }

  instrumentsCache = d.filter(
    x => typeof x === 'string' && x.endsWith('_USDT')
  );

  instrumentsAt = Date.now();
  return instrumentsCache;
}

function symbolFromPair(pair) {
  return String(pair)
    .replace(/^B-/, '')
    .replace(/_/g, '')
    .toUpperCase();
}

function pairFromSymbol(symbol, pairs) {
  const wanted = String(symbol || '')
    .toUpperCase()
    .replace(/_/g, '');

  return pairs.find(p => symbolFromPair(p) === wanted);
}

async function getTickers() {
  const d = await jsonRequest(
    PUBLIC + '/market_data/v3/current_prices/futures/rt'
  );

  if (!d || !d.prices || typeof d.prices !== 'object') {
    throw new Error('Invalid futures current-price response');
  }

  return Object.entries(d.prices).map(([pair, x]) => ({
    symbol: symbolFromPair(pair),
    pair,
    lastPrice: Number(x.ls || 0),
    highPrice: Number(x.h || 0),
    lowPrice: Number(x.l || 0),
    volume: Number(x.v || 0),
    priceChangePercent: Number(x.pc || 0),
    quoteVolume: Number(x.v || 0) * Number(x.ls || 0)
  }));
}

async function getCandles(pair, interval, limit) {
  const resolution =
    interval === '5m' ? '5' :
    interval === '1m' ? '1' : null;

  if (!resolution) {
    throw new Error('Only 1m and 5m candles are supported');
  }

  const n = Math.max(60, Math.min(200, Number(limit) || 100));
  const now = Math.floor(Date.now() / 1000);
  const step = Number(resolution) * 60;
  const from = now - step * n;

  const url =
    PUBLIC +
    '/market_data/candlesticks' +
    `?pair=${encodeURIComponent(pair)}` +
    `&from=${from}&to=${now}` +
    `&resolution=${resolution}&pcode=f`;

  const d = await jsonRequest(url);

  if (!d || d.s !== 'ok' || !Array.isArray(d.data)) {
    throw new Error(`No ${interval} candles for ${pair}`);
  }

  return d.data.map(k => [
    Number(k.time),
    String(k.open),
    String(k.high),
    String(k.low),
    String(k.close),
    String(k.volume),
    '0', '0', '0', '0'
  ]);
}

async function getWallet() {
  const d = await signedGet(
    '/exchange/v1/derivatives/futures/wallets',
    { timestamp: Date.now() }
  );

  const w = Array.isArray(d)
    ? d.find(x => x.currency_short_name === 'USDT')
    : null;

  if (!w) {
    throw new Error('USDT futures wallet not found');
  }

  const balance = Number(w.balance || 0);
  const locked = Number(w.locked_balance || 0);

  return {
    currency: 'USDT',
    balance,
    available: balance,
    locked,
    crossOrderMargin: Number(w.cross_order_margin || 0),
    crossPositionMargin: Number(w.cross_user_margin || 0),
    total: balance + locked
  };
}

async function getPositions() {
  const d = await privatePost(
    '/exchange/v1/derivatives/futures/positions',
    {
      timestamp: Date.now(),
      page: '1',
      size: '100',
      margin_currency_short_name: ['USDT']
    }
  );

  if (!Array.isArray(d)) {
    throw new Error('Invalid futures positions response');
  }

  return d;
}

function activePositions(positions) {
  return positions.filter(
    p => Math.abs(Number(p.active_pos || 0)) > 0
  );
}

async function openMarketOrder(input) {
  const signalKey = String(input.signalKey || '');

  if (!signalKey) {
    throw new Error('Signal key required for duplicate-order protection');
  }

  if (submittedSignals.has(signalKey)) {
    throw new Error('This V230 signal was already submitted; duplicate blocked');
  }

  if (orderLocks.has(signalKey)) {
    throw new Error('This signal is currently being submitted');
  }

  orderLocks.add(signalKey);

  try {
    const pairs = await getInstruments();
    const pair = pairFromSymbol(input.symbol, pairs);

    if (!pair) {
      throw new Error('USDT perpetual pair not found');
    }

    const side = String(input.side || '').toLowerCase();

    if (!['buy', 'sell'].includes(side)) {
      throw new Error('Invalid order side');
    }

    const quantity = Number(input.quantity);
    const leverage = Number(input.leverage || 10);

    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('Invalid order quantity');
    }

    if (leverage !== 10) {
      throw new Error('V230 leverage is fixed at 10x');
    }

    const positions = activePositions(await getPositions());

    if (positions.length >= 2) {
      throw new Error('Maximum 2 active CoinDCX positions reached');
    }

    if (positions.some(
      p => String(p.pair).toUpperCase() === pair.toUpperCase()
    )) {
      throw new Error('Position already exists for this pair');
    }

    await privatePost(
      '/exchange/v1/derivatives/futures/positions/update_leverage',
      {
        timestamp: Date.now(),
        leverage: '10',
        pair,
        margin_currency_short_name: 'USDT'
      }
    );

    const body = {
      timestamp: Date.now(),
      order: {
        side,
        pair,
        order_type: 'market_order',
        price: 0,
        total_quantity: quantity,
        leverage: 10,
        notification: 'no',
        hidden: false,
        post_only: false
      }
    };

    const result = await privatePost(
      '/exchange/v1/derivatives/futures/orders/create',
      body
    );

    submittedSignals.set(signalKey, {
      at: Date.now(),
      pair,
      side,
      result
    });

    if (submittedSignals.size > 5000) {
      submittedSignals.delete(
        submittedSignals.keys().next().value
      );
    }

    return {
      accepted: true,
      signalKey,
      pair,
      side,
      exchange: result
    };

  } finally {
    orderLocks.delete(signalKey);
  }
}

async function setPositionTPSL(input) {
  if (!input.id) {
    throw new Error('Position ID required');
  }

  const tp = Number(input.takeProfit);
  const sl = Number(input.stopLoss);

  if (
    !Number.isFinite(tp) ||
    !Number.isFinite(sl) ||
    tp <= 0 ||
    sl <= 0
  ) {
    throw new Error('Valid TP and SL prices required');
  }

  const r = await privatePost(
    '/exchange/v1/derivatives/futures/positions/create_tpsl',
    {
      timestamp: Date.now(),
      id: input.id,
      take_profit: {
        stop_price: tp,
        order_type: 'take_profit_market'
      },
      stop_loss: {
        stop_price: sl,
        order_type: 'stop_market'
      }
    }
  );

  if (r && r.success === false) {
    throw new Error('CoinDCX rejected TP/SL: ' + JSON.stringify(r));
  }

  return r;
}

async function exitPosition(id) {
  if (!id) {
    throw new Error('Position ID required');
  }

  return privatePost(
    '/exchange/v1/derivatives/futures/positions/exit',
    {
      timestamp: Date.now(),
      id
    }
  );
}

async function handleAPI(req, res, url) {
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, {
        status: 'online',
        liveTradingConfigured: Boolean(KEY && SECRET),
        marketData: 'CoinDCX futures public API',
        strategy: 'V230 unchanged'
      });
    }

    if (
      req.method === 'GET' &&
      url.pathname === '/api/exchange-info'
    ) {
      const pairs = await getInstruments();

      return send(res, 200, {
        symbols: pairs.map(pair => ({
          symbol: symbolFromPair(pair),
          pair,
          status: 'TRADING',
          contractType: 'PERPETUAL',
          quoteAsset: 'USDT'
        }))
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/ticker-24hr') {
      return send(res, 200, await getTickers());
    }

    if (req.method === 'GET' && url.pathname === '/api/klines') {
      const symbol = url.searchParams.get('symbol');
      const interval = url.searchParams.get('interval');
      const limit = url.searchParams.get('limit');

      const pair = pairFromSymbol(symbol, await getInstruments());

      if (!pair) {
        throw new Error('Unknown CoinDCX USDT futures symbol: ' + symbol);
      }

      return send(res, 200, await getCandles(pair, interval, limit));
    }

    if (req.method === 'GET' && url.pathname === '/api/account') {
      const [wallet, positions] = await Promise.all([
        getWallet(),
        getPositions()
      ]);

      return send(res, 200, { wallet, positions });
    }

    if (req.method === 'GET' && url.pathname === '/api/positions') {
      return send(res, 200, await getPositions());
    }

    if (req.method === 'POST' && url.pathname === '/api/order/open') {
      return send(res, 200, await openMarketOrder(req.body || {}));
    }

    if (req.method === 'POST' && url.pathname === '/api/order/tpsl') {
      return send(res, 200, await setPositionTPSL(req.body || {}));
    }

    if (req.method === 'POST' && url.pathname === '/api/order/close') {
      return send(
        res,
        200,
        await exitPosition(req.body && req.body.id)
      );
    }

    return send(res, 404, { error: 'API route not found' });

  } catch (e) {
    console.error('API error:', e.message);
    return send(res, 400, { error: e.message });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  if (url.pathname.startsWith('/api/')) {
    let raw = '';

    try {
      for await (const c of req) raw += c;
    } catch {
      return send(res, 400, { error: 'Request read failed' });
    }

    if (raw) {
      try {
        req.body = JSON.parse(raw);
      } catch {
        return send(res, 400, { error: 'Invalid JSON body' });
      }
    } else {
      req.body = {};
    }

    return handleAPI(req, res, url);
  }

  if (!['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(405);
    return res.end('Method not allowed');
  }

  let requested;

  try {
    requested = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad path');
  }

  if (requested === '/') requested = '/index.html';

  const file = path.resolve(ROOT, '.' + requested);

  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(file, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('File not found');
    }

    const ext = path.extname(file);
    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8'
    };

    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });

    res.end(req.method === 'HEAD' ? undefined : content);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `CoinDCX V230 server listening on ${PORT}; credentials configured: ${Boolean(KEY && SECRET)}`
  );
});
