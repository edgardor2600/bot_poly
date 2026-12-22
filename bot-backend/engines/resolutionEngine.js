/**
 * MOTOR 3 (v5.0.0-multi-alpha): OFFICIAL RESOLUTION, CONVERGENCE EXIT & BRIER CALIBRATION ENGINE
 *
 * Resuelve los 3 defectos estructurales de fastSyncTrades en v3.x:
 * 1. Detecta resolución oficial en Gamma API (`closed === true` + `outcomePrices` en 1/0)
 *    y liquida exactamente a $1.00 (ganador) o $0.00 (perdedor) con $0.00 de comisión CLOB.
 * 2. Cosecha de cuasi-certeza (`NEAR_RESOLUTION_HARVEST` cuando `bestBid >= 0.965`):
 *    permite cobrar en USDC vía CLOB tanto en simulación como en modo real (`OrderType.FAK`)
 *    sin depender de `redeemPositions` on-chain ni quedar bloqueado durante disputas UMA.
 * 3. Elimina la compresión `TP(tau)` de 8.4h, el `MAX_HOLD` de 24h y los stop-loss de scalping (-4¢):
 *    - En Deportes Pre-Match: `stopLoss = 0` (no se liquida en ruido in-play; resuelve con el partido).
 *    - En Noticias/Política/Macro: TP de convergencia amplia (>= +14¢) y SL solo catastrófico (-28¢).
 * 4. Calcula el Brier Score real del bot vs el Brier Score implícito del precio de entrada del mercado.
 */

const GAMMA_MARKETS_URL = "https://gamma-api.polymarket.com/markets";
const RESOLUTION_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos por mercado
const resolutionCache = new Map();

export function clearResolutionCache() {
  resolutionCache.clear();
}

export function isV5StrategyVersion(version = "") {
  return /^v5\./i.test(String(version || "").trim());
}

export function computeV5ExitTargets({
  entryPrice = 0.5,
  fairProb = null,
  category = "POLITICS",
  daysLeft = 7,
  openedAtIso = new Date().toISOString(),
} = {}) {
  const ep = Math.max(0.05, Math.min(0.95, Number(entryPrice) || 0.5));
  const cat = String(category || "").toUpperCase();
  const isSports = cat === "SPORTS";

  // Take-Profit de convergencia amplia (mínimo +16¢ en noticias / +14¢ en deportes, tope 96.5¢)
  let takeProfit;
  if (isSports) {
    const sportsRef = Number.isFinite(Number(fairProb)) ? Number(fairProb) + 0.02 : ep + 0.16;
    takeProfit = Math.min(0.965, Math.max(ep + 0.14, sportsRef));
  } else {
    const newsRef = Number.isFinite(Number(fairProb)) ? Number(fairProb) - 0.01 : ep + 0.16;
    takeProfit = Math.min(0.965, Math.max(ep + 0.16, newsRef));
  }

  // Stop-Loss (v5.1.0 — evita pérdidas del 83%-96% del ticket vistas en v5.0.0):
  // - SPORTS Pre-Match: 0 (desactivado — las apuestas +EV pre-partido resuelven al final del juego).
  // - NEWS / POLITICS / FINANCE: acotado al menor entre 16¢ de caída o 35% del valor del ticket
  //   (ej. entry 0.40 -> drop 0.14 -> SL 0.26, máx pérdida ~35% en vez de 70%-96%).
  const maxNewsSlDrop = Math.min(0.16, ep * 0.35);
  const stopLoss = isSports
    ? 0
    : Number(Math.max(0.05, ep - maxNewsSlDrop).toFixed(4));

  // Horizonte máximo: hasta 3 días después de la fecha estimada del evento (mínimo 72h, máximo 48 días)
  const dLeft = Number.isFinite(Number(daysLeft)) && Number(daysLeft) > 0 ? Number(daysLeft) : 7;
  const holdHours = Math.min(48 * 24, Math.max(72, Math.ceil((dLeft + 3) * 24)));
  const openMs = new Date(openedAtIso).getTime();
  const maxHoldAt = Number.isFinite(openMs)
    ? new Date(openMs + holdHours * 3_600_000).toISOString()
    : null;

  return {
    takeProfit: Number(takeProfit.toFixed(4)),
    stopLoss,
    maxHoldAt,
  };
}

export function parseGammaMarketResolution(marketPayload = {}) {
  if (!marketPayload || typeof marketPayload !== "object") {
    return { resolved: false, closed: false, winningSide: null };
  }

  const isClosed = Boolean(marketPayload.closed === true || String(marketPayload.closed).toLowerCase() === "true");
  let prices = marketPayload.outcomePrices;
  if (typeof prices === "string") {
    try {
      prices = JSON.parse(prices);
    } catch {
      prices = null;
    }
  }

  if (!isClosed || !Array.isArray(prices) || prices.length < 2) {
    return { resolved: false, closed: isClosed, winningSide: null };
  }

  const yesFinal = Number(prices[0]);
  const noFinal = Number(prices[1]);
  if (!Number.isFinite(yesFinal) || !Number.isFinite(noFinal)) {
    return { resolved: false, closed: isClosed, winningSide: null };
  }

  if (yesFinal >= 0.99 && noFinal <= 0.01) {
    return { resolved: true, closed: true, winningSide: "YES", yesFinal, noFinal };
  }
  if (noFinal >= 0.99 && yesFinal <= 0.01) {
    return { resolved: true, closed: true, winningSide: "NO", yesFinal, noFinal };
  }

  return { resolved: false, closed: isClosed, winningSide: null };
}

export async function checkOfficialMarketResolution(
  marketId,
  { fetchImpl = fetch, nowMs = Date.now() } = {}
) {
  const id = String(marketId || "").trim();
  if (!id || !/^\d+$/.test(id)) {
    return { resolved: false, closed: false, winningSide: null };
  }

  const cached = resolutionCache.get(id);
  if (cached && (nowMs - cached.ts) < RESOLUTION_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const res = await fetchImpl(`${GAMMA_MARKETS_URL}/${encodeURIComponent(id)}`, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0 (PolyBot v5 Resolution Monitor)",
      },
    });
    if (!res.ok) {
      return cached ? cached.data : { resolved: false, closed: false, winningSide: null };
    }
    const payload = await res.json();
    const parsed = parseGammaMarketResolution(payload);
    resolutionCache.set(id, { ts: nowMs, data: parsed });
    return parsed;
  } catch {
    return cached ? cached.data : { resolved: false, closed: false, winningSide: null };
  }
}

export function evaluateV5OpenTradeExit({
  trade = {},
  liveBid = null,
  resolutionInfo = null,
  nowMs = Date.now(),
} = {}) {
  const side = String(trade.side || "YES").toUpperCase();

  // 1. Liquidación oficial por resolución de mercado ($1.00 ganador / $0.00 perdedor, $0 comisión CLOB)
  if (resolutionInfo?.resolved && (resolutionInfo.winningSide === "YES" || resolutionInfo.winningSide === "NO")) {
    const won = side === resolutionInfo.winningSide;
    return {
      shouldClose: true,
      closeReason: won ? "MARKET_RESOLVED_WIN" : "MARKET_RESOLVED_LOSS",
      isOfficialResolution: true,
      settlementPrice: won ? 1.0 : 0.0,
    };
  }

  const hasValidBid = Number.isFinite(Number(liveBid)) && Number(liveBid) > 0.001 && Number(liveBid) < 0.999;
  const bid = hasValidBid ? Number(liveBid) : null;

  // 2. Cosecha limpia en CLOB al llegar a >= 96.5¢ (libera capital inmediato sin esperar UMA)
  if (bid !== null && bid >= 0.965) {
    return {
      shouldClose: true,
      closeReason: "NEAR_RESOLUTION_HARVEST",
      isOfficialResolution: false,
      settlementPrice: null,
    };
  }

  // 3. Take-Profit de convergencia amplia
  const tp = Number(trade.takeProfit || 0);
  if (bid !== null && tp > 0 && bid >= tp) {
    return {
      shouldClose: true,
      closeReason: "TAKE_PROFIT",
      isOfficialResolution: false,
      settlementPrice: null,
    };
  }

  // 4. Stop-Loss catastrófico (solo si stopLoss > 0; en SPORTS es 0)
  const sl = Number(trade.stopLoss || 0);
  if (bid !== null && sl > 0 && bid <= sl) {
    return {
      shouldClose: true,
      closeReason: "STOP_LOSS",
      isOfficialResolution: false,
      settlementPrice: null,
    };
  }

  // 5. Respaldo de horizonte máximo extendido (varios días después de la fecha del evento)
  const maxHoldMs = trade.maxHoldAt ? new Date(trade.maxHoldAt).getTime() : NaN;
  if (bid !== null && Number.isFinite(maxHoldMs) && nowMs >= maxHoldMs) {
    return {
      shouldClose: true,
      closeReason: "MAX_HOLD",
      isOfficialResolution: false,
      settlementPrice: null,
    };
  }

  return {
    shouldClose: false,
    closeReason: null,
    isOfficialResolution: false,
    settlementPrice: null,
  };
}

/**
 * Calcula el Brier Score real sobre operaciones con desenlace definitivo
 * (MARKET_RESOLVED_WIN, MARKET_RESOLVED_LOSS, NEAR_RESOLUTION_HARVEST).
 * Brier más bajo = mejor calibración. brierSkillScore > 0 demuestra ventaja estadística real sobre el mercado.
 */
export function computeBrierCalibrationStats(trades = []) {
  const definitive = (Array.isArray(trades) ? trades : []).filter(t => {
    if (String(t?.status || "").toUpperCase() !== "CLOSED") return false;
    const r = String(t?.closeReason || t?.close_reason || "").toUpperCase();
    const p = Number(t?.predictedProb ?? t?.predicted_prob);
    const ep = Number(t?.entryPrice ?? t?.entry_price);
    return (
      Number.isFinite(p) &&
      p > 0 &&
      p < 1 &&
      Number.isFinite(ep) &&
      ep > 0 &&
      ep < 1 &&
      (r === "MARKET_RESOLVED_WIN" || r === "MARKET_RESOLVED_LOSS" || r === "NEAR_RESOLUTION_HARVEST")
    );
  });

  if (definitive.length === 0) {
    return {
      resolvedSampleSize: 0,
      botBrierScore: null,
      marketBrierScore: null,
      brierSkillScore: null,
      beatsMarket: null,
    };
  }

  let botErrSum = 0;
  let mktErrSum = 0;

  for (const t of definitive) {
    const r = String(t.closeReason || t.close_reason || "").toUpperCase();
    const outcome = (r === "MARKET_RESOLVED_WIN" || r === "NEAR_RESOLUTION_HARVEST") ? 1.0 : 0.0;
    const pred = Number(t.predictedProb ?? t.predicted_prob);
    const entry = Number(t.entryPrice ?? t.entry_price);

    botErrSum += Math.pow(pred - outcome, 2);
    mktErrSum += Math.pow(entry - outcome, 2);
  }

  const botBrier = botErrSum / definitive.length;
  const mktBrier = mktErrSum / definitive.length;
  const skill = mktBrier > 0 ? 1 - (botBrier / mktBrier) : 0;

  return {
    resolvedSampleSize: definitive.length,
    botBrierScore: Number(botBrier.toFixed(4)),
    marketBrierScore: Number(mktBrier.toFixed(4)),
    brierSkillScore: Number(skill.toFixed(4)),
    beatsMarket: botBrier < mktBrier,
  };
}
