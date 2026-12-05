const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const API = "https://api.coindcx.com";
const PUBLIC = "https://public.coindcx.com";

const KEY = process.env.COINDCX_API_KEY;
const SECRET = process.env.COINDCX_API_SECRET;

let instrumentsCache = [];
let instrumentsTime = 0;

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

async function fetchJSON(url, options = {}) {
  const r = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(15000)
  });

  const data = await r.json();

  if (!r.ok) {
    throw new Error(
      data.message || data.error || `CoinDCX HTTP ${r.status}`
    );
  }

  return data;
}

function signedHeaders(body) {
  if (!KEY || !SECRET) {
    throw new Error("CoinDCX API credentials are not configured on server");
  }

  const payload = JSON.stringify(body);
  const signature = crypto
    .createHmac("sha256", SECRET)
    .update(payload)
    .digest("hex");

  return {
    "Content-Type": "application/json",
    "X-AUTH-APIKEY": KEY,
    "X-AUTH-SIGNATURE": signature
  };
}

async function privatePost(endpoint, body) {
  const headers = signedHeaders(body);

  return fetchJSON(API + endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

async function privateGet(endpoint, body) {
  const headers = signedHeaders(body);

  return fetchJSON(API + endpoint, {
    method: "GET",
    headers,
    body: JSON.stringify(body)
  });
}

async function getInstruments() {
  if (
    instrumentsCache.length &&
    Date.now() - instrumentsTime < 30000
  ) {
    return instrumentsCache;
  }

  const url =
    API +
    "/exchange/v1/derivatives/futures/data/active_instruments" +
    "?margin_currency_short_name%5B%5D=USDT";

  const data = await fetchJSON(url);

  if (!Array.isArray(data)) {
    throw new Error("Invalid instruments response");
  }

  instrumentsCache = data.filter(
    p => typeof p === "string" && p.endsWith("_USDT")
  );

  instrumentsTime = Date.now();
  return instrumentsCache;
}

function pairFromSymbol(symbol, pairs) {
  const wanted = String(symbol).toUpperCase().replace(/_/g, "");

  return pairs.find(
    p => p.replace(/^B-/, "").replace(/_/g, "").toUpperCase() === wanted
  );
}

async function getWallet() {
  const body = { timestamp: Date.now() };

  const data = await privateGet(
    "/exchange/v1/derivatives/futures/wallets",
    body
  );

  const wallet = Array.isArray(data)
    ? data.find(x => x.currency_short_name === "USDT")
    : null;

  if (!wallet) throw new Error("USDT futures wallet not found");

  return {
    currency: "USDT",
    balance: Number(wallet.balance || 0),
    locked: Number(wallet.locked_balance || 0),
    crossOrderMargin: Number(wallet.cross_order_margin || 0),
    crossPositionMargin: Number(wallet.cross_user_margin || 0)
  };
}

async function getPositions() {
  const body = {
    timestamp: Date.now(),
    page: "1",
    size: "100",
    margin_currency_short_name: ["USDT"]
  };

  const data = await privatePost(
    "/exchange/v1/derivatives/futures/positions",
    body
  );

  return Array.isArray(data) ? data : [];
}

async function openMarketOrder(input) {
  const pairs = await getInstruments();
  const pair = pairFromSymbol(input.symbol, pairs);

  if (!pair) throw new Error("USDT perpetual pair not found");

  const side = String(input.side || "").toLowerCase();

  if (!["buy", "sell"].includes(side)) {
    throw new Error("Invalid order side");
  }

  const quantity = Number(input.quantity);
  const leverage = Number(input.leverage || 10);

  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error("Invalid order quantity");
  }

  if (!Number.isFinite(leverage) || leverage < 1 || leverage > 10) {
    throw new Error("Leverage must be between 1x and 10x");
  }

  const currentPositions = await getPositions();
  const active = currentPositions.filter(
    p => Number(p.active_pos || 0) !== 0
  );

  if (active.length >= 2) {
    throw new Error("Maximum 2 active positions reached");
  }

  if (
    active.some(
      p => String(p.pair).toUpperCase() === pair.toUpperCase()
    )
  ) {
    throw new Error("Position already exists for this pair");
  }

  await privatePost(
    "/exchange/v1/derivatives/futures/positions/update_leverage",
    {
      timestamp: Date.now(),
      leverage: String(leverage),
      pair,
      margin_currency_short_name: "USDT"
    }
  );

  const body = {
    timestamp: Date.now(),
    order: {
      side,
      pair,
      order_type: "market_order",
      price: 0,
      total_quantity: quantity,
      leverage,
      notification: "no",
      hidden: false,
      post_only: false
    }
  };

  return privatePost(
    "/exchange/v1/derivatives/futures/orders/create",
    body
  );
}

async function setPositionTPSL(input) {
  if (!input.id) throw new Error("Position ID required");

  const takeProfit = Number(input.takeProfit);
  const stopLoss = Number(input.stopLoss);

  if (
    !Number.isFinite(takeProfit) ||
    !Number.isFinite(stopLoss) ||
    takeProfit <= 0 ||
    stopLoss <= 0
  ) {
    throw new Error("Valid TP and SL prices required");
  }

  return privatePost(
    "/exchange/v1/derivatives/futures/positions/create_tpsl",
    {
      timestamp: Date.now(),
      id: input.id,
      take_profit: {
        stop_price: takeProfit,
        order_type: "take_profit_market"
      },
      stop_loss: {
        stop_price: stopLoss,
        order_type: "stop_market"
      }
    }
  );
}

async function exitPosition(id) {
  if (!id) throw new Error("Position ID required");

  return privatePost(
    "/exchange/v1/derivatives/futures/positions/exit",
    {
      timestamp: Date.now(),
      id
    }
  );
}

async function handleAPI(req, res, url) {
  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      return send(res, 200, {
        status: "online",
        liveTradingConfigured: Boolean(KEY && SECRET)
      });
    }

    if (req.method === "GET" && url.pathname === "/api/account") {
      const [wallet, positions] = await Promise.all([
        getWallet(),
        getPositions()
      ]);

      return send(res, 200, { wallet, positions });
    }

    if (req.method === "GET" && url.pathname === "/api/positions") {
      return send(res, 200, await getPositions());
    }

    if (req.method === "POST" && url.pathname === "/api/order/open") {
      const result = await openMarketOrder(req.body);
      return send(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/api/order/tpsl") {
      const result = await setPositionTPSL(req.body);
      return send(res, 200, result);
    }

    if (req.method === "POST" && url.pathname === "/api/order/close") {
      const result = await exitPosition(req.body.id);
      return send(res, 200, result);
    }

    return send(res, 404, { error: "API route not found" });

  } catch (error) {
    console.error("API error:", error.message);
    return send(res, 400, { error: error.message });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname.startsWith("/api/")) {
    let raw = "";

    for await (const chunk of req) raw += chunk;

    try {
      req.body = raw ? JSON.parse(raw) : {};
    } catch {
      return send(res, 400, { error: "Invalid JSON body" });
    }

    return handleAPI(req, res, url);
  }

  if (!["GET", "HEAD"].includes(req.method)) {
    res.writeHead(405);
    return res.end("Method not allowed");
  }

  let requested = decodeURIComponent(url.pathname);
  if (requested === "/") requested = "/index.html";

  const file = path.join(
    __dirname,
    requested.replace(/^\/+/, "")
  );

  if (!file.startsWith(__dirname + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(file, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end("File not found");
    }

    res.writeHead(200, {
      "Content-Type": file.endsWith(".html")
        ? "text/html; charset=utf-8"
        : "text/plain; charset=utf-8"
    });

    res.end(req.method === "HEAD" ? undefined : content);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`CoinDCX V230 server listening on ${PORT}`);
});
