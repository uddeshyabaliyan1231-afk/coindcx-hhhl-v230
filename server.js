
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;

const API = "https://api.coindcx.com";
const PUBLIC_API = "https://public.coindcx.com";

let instrumentsCache = [];
let instrumentsCacheTime = 0;

let priceCache = {};
let priceCacheTime = 0;

const CACHE_MS = 5000;

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

async function fetchJSON(url) {
  const response = await fetch(url, {
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error("CoinDCX API HTTP " + response.status);
  }

  return response.json();
}

function symbolFromPair(pair) {
  return String(pair)
    .replace(/^B-/, "")
    .replace(/_/g, "");
}

function pairFromSymbol(symbol) {
  const s = String(symbol).toUpperCase();

  const found = instrumentsCache.find(
    pair => symbolFromPair(pair).toUpperCase() === s
  );

  return found || null;
}

async function getInstruments() {
  if (
    instrumentsCache.length &&
    Date.now() - instrumentsCacheTime < CACHE_MS
  ) {
    return instrumentsCache;
  }

  const url =
    API +
    "/exchange/v1/derivatives/futures/data/active_instruments" +
    "?margin_currency_short_name%5B%5D=USDT";

  const data = await fetchJSON(url);

  if (!Array.isArray(data)) {
    throw new Error("Invalid CoinDCX instruments response");
  }

  instrumentsCache = data.filter(
    x => typeof x === "string" && x.endsWith("_USDT")
  );

  instrumentsCacheTime = Date.now();

  return instrumentsCache;
}

async function getPrices() {
  if (
    Object.keys(priceCache).length &&
    Date.now() - priceCacheTime < CACHE_MS
  ) {
    return priceCache;
  }

  const url =
    PUBLIC_API +
    "/market_data/v3/current_prices/futures/rt";

  const data = await fetchJSON(url);

  if (!data || !data.prices) {
    throw new Error("Invalid CoinDCX prices response");
  }

  priceCache = data.prices;
  priceCacheTime = Date.now();

  return priceCache;
}

async function getCandles(pair, interval, limit) {
  const resolution = interval === "5m" ? "5" : "1";

  const now = Math.floor(Date.now() / 1000);
  const seconds = interval === "5m" ? 300 : 60;

  const from = now - seconds * (limit + 5);
  const to = now;

  const params = new URLSearchParams({
    pair,
    from: String(from),
    to: String(to),
    resolution,
    pcode: "f"
  });

  const url =
    PUBLIC_API +
    "/market_data/candlesticks?" +
    params.toString();

  const response = await fetchJSON(url);

  if (response.s && response.s !== "ok") {
    throw new Error("CoinDCX candle API returned: " + response.s);
  }

  const data = Array.isArray(response)
    ? response
    : response.data;

  if (!Array.isArray(data)) {
    throw new Error("Invalid candle response for " + pair);
  }

  // Convert CoinDCX candles into the array format
  // expected by the existing index.html.
  return data
    .map(c => [
      Number(c.time),
      Number(c.open),
      Number(c.high),
      Number(c.low),
      Number(c.close),
      Number(c.volume),
      0,
      0,
      0,
      Number(c.quote_volume || 0)
    ])
    .filter(c =>
      c.every(Number.isFinite) &&
      c[1] > 0 &&
      c[2] > 0 &&
      c[3] > 0 &&
      c[4] > 0
    )
    .sort((a, b) => a[0] - b[0])
    .slice(-limit);
}

async function handleAPI(req, res, url) {
  try {
    if (url.pathname === "/api/exchange-info") {
      const pairs = await getInstruments();

      const symbols = pairs.map(pair => ({
        symbol: symbolFromPair(pair),
        status: "TRADING",
        contractType: "PERPETUAL",
        quoteAsset: "USDT"
      }));

      return send(res, 200, { symbols });
    }

    if (url.pathname === "/api/ticker-24hr") {
      const prices = await getPrices();

      const tickers = Object.entries(prices).map(
        ([pair, p]) => ({
          symbol: symbolFromPair(pair),
          lastPrice: Number(p.ls || 0),
          priceChangePercent: Number(p.pc || 0),
          volume: Number(p.v || 0),
          quoteVolume: Number(p.v || 0)
        })
      );

      return send(res, 200, tickers);
    }

    if (url.pathname === "/api/klines") {
      const symbol = url.searchParams.get("symbol");
      const interval = url.searchParams.get("interval");
      const limit = Math.min(
        500,
        Math.max(20, Number(url.searchParams.get("limit") || 100))
      );

      if (!symbol || !["1m", "5m"].includes(interval)) {
        return send(res, 400, {
          error: "Valid symbol and interval (1m or 5m) required"
        });
      }

      const pairs = await getInstruments();
      const pair = pairFromSymbol(symbol);

      if (!pair || !pairs.includes(pair)) {
        return send(res, 404, {
          error: "CoinDCX Futures pair not found: " + symbol
        });
      }

      const candles = await getCandles(pair, interval, limit);

      return send(res, 200, candles);
    }

    return send(res, 404, { error: "API route not found" });

  } catch (error) {
    console.error("API error:", error.message);

    return send(res, 502, {
      error: error.message || "CoinDCX API request failed"
    });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname.startsWith("/api/")) {
    return handleAPI(req, res, url);
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    return res.end("Method not allowed");
  }

  let requestedPath = decodeURIComponent(url.pathname);

  if (requestedPath === "/") {
    requestedPath = "/index.html";
  }

  const filePath = path.join(
    __dirname,
    requestedPath.replace(/^\/+/, "")
  );

  if (!filePath.startsWith(__dirname + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404);
      return res.end("File not found");
    }

    const ext = path.extname(filePath).toLowerCase();

    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json"
    };

    res.writeHead(200, {
      "Content-Type": types[ext] || "text/plain; charset=utf-8"
    });

    if (req.method === "HEAD") {
      return res.end();
    }

    res.end(content);
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("CoinDCX V230 server running on port " + PORT);
});
