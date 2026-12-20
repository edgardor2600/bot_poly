import { computeExecutableBookWalk } from "../polymarketClient.js";

/**
 * MOTOR 2 (v5.0.0-multi-alpha): BLIND ANTI-ANCHORING NEWS SUPERFORECASTER
 *
 * Principios de ingeniería:
 * 1. Exclusión 100% determinista de Cripto (BTC, ETH, SOL, tokens, DeFi, FDV, airdrops).
 * 2. Ingesta multi-fuente real: Google News RSS + GDELT DOC 2.0 API (gratis, global) + Tavily (caché 6h).
 * 3. Pronóstico CIEGO (Anti-Anchoring): el LLM JAMÁS recibe precios del mercado, bestBid/bestAsk
 *    ni porcentajes de cambio de precio. Estima la probabilidad exclusivamente desde tasas base
 *    históricas (Tetlock Reference Class), reglas literales de resolución y noticias verificadas.
 * 4. Explotación del Sesgo de Optimismo Retail + Microestructura:
 *    - Prioriza mercados con feeRateBps <= 100 (Geopolítica 0% fee, Política/Macro 1% fee).
 *    - Umbral asimétrico: exige mayor evidencia y ventaja para BUY_YES (>= 7.5% neto + catalizador confirmado)
 *      que para BUY_NO (>= 5.5% neto, o >= 4.8% en mercados 0% fee con flujo de ballenas a favor).
 *    - Bloquea entradas contra flujo institucional/ballenas en el libro L2.
 */

const GDELT_DOC_API = "https://api.gdeltproject.org/api/v2/doc/doc";
const TAVILY_API = "https://api.tavily.com/search";
let lastGdeltCallMs = 0;

const CRYPTO_EXCLUSION_REGEX =
  /\b(bitcoin|btc|ethereum|eth|ether\b|solana|\bsol\b|xrp|ripple|dogecoin|doge|cardano|\bada\b|\bbnb\b|avalanche|avax|polkadot|chainlink|litecoin|toncoin|sui\b|aptos|pepe\b|shiba|bonk|memecoin|altcoin|cryptocurrency|crypto\b|token\b|defi|nft\b|blockchain|hyperliquid|binance|coinbase|airdrop|\bfdv\b|tether|usdc|usdt|stablecoin|halving|satoshi|vitalik|microstrategy|mstr\b)\b/i;

export function isExcludedCryptoMarket(question = "", description = "") {
  const q = String(question || "");
  if (CRYPTO_EXCLUSION_REGEX.test(q)) return true;
  // Revisar título/tema cripto explícito en descripción corta sin bloquear mercados políticos que solo mencionen pago en USDC de Polymarket
  const cleanDesc = String(description || "").replace(/\busdc\b/gi, "");
  return /\b(bitcoin|ethereum|solana|cryptocurrency price|binance|coinbase|token launch|airdrop)\b/i.test(cleanDesc);
}

export function buildCleanSearchKeywords(question = "") {
  return String(question || "")
    .replace(/[?"'’“”()[\]:]/g, " ")
    .replace(/\b(Will|the|be|in|on|at|by|before|after|of|to|a|an|for|from|with|or|and|does|do|is|are|reach|hit|win|lose|happen|end|between)\b/gi, " ")
    .replace(/\b202[4-9]\b/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 85);
}

export async function fetchGoogleNewsRssArticles(question = "", { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  try {
    const cleanQuery = buildCleanSearchKeywords(question);
    if (!cleanQuery || cleanQuery.length < 4) return [];

    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(cleanQuery + " when:4d")}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetchImpl(rssUrl, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "application/rss+xml, application/xml, text/xml",
      },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    const articles = [];
    let match;

    while ((match = itemRegex.exec(xml)) !== null && articles.length < 5) {
      const block = match[1];
      const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
      const pubDateMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
      const sourceMatch = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);

      const rawTitle = (titleMatch?.[1] || "")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/\s+/g, " ")
        .trim();
      if (!rawTitle) continue;

      const pubMs = pubDateMatch?.[1] ? new Date(pubDateMatch[1]).getTime() : NaN;
      const ageHours = Number.isFinite(pubMs) && pubMs > 0
        ? Math.max(0.1, (nowMs - pubMs) / 3_600_000)
        : 36.0;

      articles.push({
        provider: "RSS",
        title: rawTitle,
        source: (sourceMatch?.[1] || "GoogleNews").trim(),
        url: (linkMatch?.[1] || "").trim(),
        ageHours: Number(ageHours.toFixed(2)),
      });
    }
    return articles;
  } catch {
    return [];
  }
}

export async function fetchGdeltArticles(question = "", { fetchImpl = fetch, nowMs = Date.now(), skipRateLimit = false } = {}) {
  try {
    if (!skipRateLimit && (nowMs - lastGdeltCallMs) < 5500) {
      return [];
    }
    const keywords = buildCleanSearchKeywords(question)
      .split(" ")
      .filter(w => w.length >= 4)
      .slice(0, 5);
    if (keywords.length < 2) return [];

    lastGdeltCallMs = nowMs;
    const query = keywords.join(" ");
    const url = `${GDELT_DOC_API}?query=${encodeURIComponent(query)}&mode=artlist&maxrecords=4&format=json&timespan=48h&sort=DateDesc`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let res;
    try {
      res = await fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res || !res.ok) return [];
    const data = await res.json();
    if (!Array.isArray(data?.articles)) return [];

    const out = [];
    for (const art of data.articles.slice(0, 4)) {
      const title = String(art?.title || "").replace(/\s+/g, " ").trim();
      if (!title) continue;
      // seendate GDELT formato "20261220T123000Z"
      let ageHours = 24.0;
      const sd = String(art?.seendate || "");
      const m = sd.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
      if (m) {
        const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
        const ts = new Date(iso).getTime();
        if (Number.isFinite(ts)) {
          ageHours = Math.max(0.1, (nowMs - ts) / 3_600_000);
        }
      }
      out.push({
        provider: "GDELT",
        title,
        source: String(art?.domain || "GDELT").trim(),
        url: String(art?.url || "").trim(),
        ageHours: Number(ageHours.toFixed(2)),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export async function gatherVerifiedMarketNews({
  market,
  newsCache = {},
  tavilyApiKey = "",
  allowTavily = true,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  const marketId = String(market?.id || market?.conditionId || "");
  const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 horas

  const cached = marketId ? newsCache[marketId] : null;
  if (cached && (nowMs - cached.ts) < CACHE_TTL_MS) {
    return {
      context: cached.context,
      source: cached.source,
      snippet: cached.snippet,
      hasFreshNews: Boolean(cached.hasFreshNews),
      minAgeHours: Number(cached.minAgeHours ?? 24),
      articleCount: Number(cached.articleCount ?? 0),
      usedCache: true,
    };
  }

  const question = market?.question || "";
  const [rssList, gdeltList] = await Promise.all([
    fetchGoogleNewsRssArticles(question, { fetchImpl, nowMs }),
    fetchGdeltArticles(question, { fetchImpl, nowMs }),
  ]);

  const seenTitles = new Set();
  const merged = [];
  for (const item of [...rssList, ...gdeltList]) {
    const key = item.title.toLowerCase().slice(0, 65);
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    merged.push(item);
  }

  // Solo llamar a Tavily si está habilitado, hay API key y RSS/GDELT encontraron al menos 1 pista o se solicita explícitamente
  if (allowTavily && tavilyApiKey && merged.length > 0) {
    try {
      const tRes = await fetchImpl(TAVILY_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: tavilyApiKey,
          query: `${question} latest official news`,
          search_depth: "basic",
          days: 5,
          include_answers: false,
          max_results: 2,
        }),
      });
      if (tRes.ok) {
        const tData = await tRes.json();
        for (const r of (tData?.results || []).slice(0, 2)) {
          let ageHours = 18.0;
          if (r?.published_date) {
            const pubMs = new Date(r.published_date).getTime();
            if (Number.isFinite(pubMs) && pubMs > 0) {
              ageHours = Math.max(0.1, (nowMs - pubMs) / 3_600_000);
            }
          }
          const snippetText = String(r?.content || r?.title || "").replace(/\s+/g, " ").trim().slice(0, 220);
          if (snippetText) {
            merged.push({
              provider: "WEB",
              title: snippetText,
              source: r?.url || "Web",
              url: r?.url || "",
              ageHours: Number(ageHours.toFixed(2)),
            });
          }
        }
      }
    } catch {
      // Fallback silencioso a RSS + GDELT
    }
  }

  merged.sort((a, b) => a.ageHours - b.ageHours);
  const topItems = merged.slice(0, 7);
  const minAgeHours = topItems.length > 0 ? topItems[0].ageHours : 72.0;
  const hasFreshNews = topItems.length > 0 && minAgeHours <= 24.0;
  const topSource = topItems.find(x => x.url)?.url || "none";
  const topSnippet = topItems.length > 0
    ? `[${topItems[0].source}] ${topItems[0].title.slice(0, 150)}`
    : "none";
  const context = topItems.length > 0
    ? topItems.map(x => `[${x.provider} ${x.ageHours.toFixed(1)}h ago | ${x.source}] ${x.title}`).join("\n")
    : "No verified news articles found in the last 96 hours.";

  if (marketId && topItems.length > 0) {
    newsCache[marketId] = {
      ts: nowMs,
      context,
      source: topSource,
      snippet: topSnippet,
      hasFreshNews,
      minAgeHours,
      articleCount: topItems.length,
      news: context,
      question,
    };
  }

  return {
    context,
    source: topSource,
    snippet: topSnippet,
    hasFreshNews,
    minAgeHours,
    articleCount: topItems.length,
    usedCache: false,
  };
}

/**
 * Gate determinista previo al LLM para ahorrar 85%+ de tokens diarios:
 * No gasta llamadas a Groq/Cerebras si el mercado ya descontó un salto violento,
 * no tiene ni noticias ni flujo de ballenas, o tiene comisiones altas sin flujo institucional.
 */
export function evaluatePreLlmGate({
  market,
  prelim,
  newsBundle,
} = {}) {
  const q = market?.question || "";
  const desc = market?.description || "";
  if (isExcludedCryptoMarket(q, desc)) {
    return { skip: true, reason: "VETO_CRYPTO_EXCLUDED_V5 (Criptomonedas desactivadas al 100% en v5.0.0)" };
  }

  if (!prelim?.yesTradable && !prelim?.noTradable) {
    return { skip: true, reason: "VETO_CLOB_NOT_TRADABLE (Ningún lado cumple spread y liquidez L2 ejecutable)" };
  }

  const yesFeeBps = Number(prelim?.yesBook?.feeRateBps ?? market?.takerBaseFee ?? 0);
  const noFeeBps = Number(prelim?.noBook?.feeRateBps ?? market?.takerBaseFee ?? 0);
  const minFeeBps = Math.min(
    prelim?.yesTradable ? yesFeeBps : 9999,
    prelim?.noTradable ? noFeeBps : 9999
  );

  const whaleTotal =
    Number(prelim?.tradeFlow?.whaleYesCount || 0) +
    Number(prelim?.tradeFlow?.whaleNoCount || 0);
  const maxAbsObi = Math.max(
    prelim?.yesTradable ? Math.abs(Number(prelim?.yesBook?.wObi ?? prelim?.yesBook?.obi ?? 0)) : 0,
    prelim?.noTradable ? Math.abs(Number(prelim?.noBook?.wObi ?? prelim?.noBook?.obi ?? 0)) : 0
  );

  // Priorizar mercados 0% - 1% fee (<= 100 bps). Si el mercado cobra > 200 bps (ej. elecciones con 500 bps),
  // solo permitir gastar LLM si hay actividad clara de ballenas o fuerte acumulación en el libro.
  if (minFeeBps > 200 && whaleTotal === 0 && maxAbsObi < 0.22) {
    return {
      skip: true,
      reason: `VETO_HIGH_FEE_WITHOUT_SMART_FLOW (Fee=${minFeeBps}bps > 200bps sin ballenas ni desequilibrio L2 >= 0.22)`,
    };
  }

  // Anti-Chasing / Ya Descontado antes de gastar tokens LLM:
  const absChange1h = Math.abs(Number(prelim?.change1h || 0));
  const absChange24h = Math.abs(Number(prelim?.change24h || 0));
  const minNewsAge = Number(newsBundle?.minAgeHours ?? 72);
  if ((absChange1h >= 0.10 || absChange24h >= 0.22) && minNewsAge > 2.0) {
    return {
      skip: true,
      reason: `VETO_MOVE_ALREADY_PRICED_IN (Salto 1h=${(absChange1h * 100).toFixed(1)}¢ / 24h=${(absChange24h * 100).toFixed(1)}¢ sin catalizador <2h)`,
    };
  }

  // Sin noticias frescas (<= 36h) y sin ballenas: no pedir al LLM que invente
  const articleCount = Number(newsBundle?.articleCount || 0);
  if ((articleCount === 0 || minNewsAge > 36.0) && whaleTotal === 0) {
    return {
      skip: true,
      reason: "VETO_NO_CATALYST_OR_WHALE_FLOW (Sin noticias <=36h ni ballenas en cinta: ahorro de tokens LLM)",
    };
  }

  return { skip: false, reason: null, minFeeBps, whaleTotal };
}

/**
 * Construye los mensajes del LLM de Pronóstico Ciego (Anti-Anchoring).
 * REGLA ESTRICTA DE AUDITORÍA: Ningún precio de mercado (yesP, noP, bestBid, bestAsk, momentum)
 * puede aparecer en este prompt para impedir que el modelo se ancle al consenso actual.
 */
export function buildBlindSuperforecasterMessages({
  market,
  daysLeft,
  newsContext = "",
  todayIso = new Date().toISOString().slice(0, 10),
  strategyVersion = "v5.0.0-multi-alpha",
} = {}) {
  const question = String(market?.question || "").trim();
  const rules = String(market?.description || "Standard Polymarket resolution rules.")
    .replace(/\s+/g, " ")
    .slice(0, 600);
  const daysStr = Number.isFinite(Number(daysLeft)) ? Number(daysLeft).toFixed(1) : "unknown";

  return [
    {
      role: "system",
      content: `You are an elite calibrated Superforecaster (${strategyVersion}) applying Philip Tetlock's Reference Class Forecasting.
You are deliberately BLIND to current market prices so you cannot anchor to crowd consensus.
Follow this strict 3-step procedure:
1. OUTSIDE VIEW (outside_view_base_rate): Estimate the historical base rate (0.02 to 0.98) for events of this exact class and timeframe. Remember that dramatic headlines, sudden regime changes, or strict deadline promises historically happen LESS often than media hype suggests.
2. INSIDE VIEW (catalyst_direction & catalyst_strength): Evaluate ONLY the verified timestamped news provided and the literal RESOLUTION_RULES. Distinguish confirmed official actions ("STRONG_CONFIRMED") from rumors/commentary ("WEAK" or "NONE").
3. BLIND CALIBRATED PROBABILITY (blind_yes_prob): Update from the base rate carefully to produce your true probability (0.02 to 0.98) that this market resolves YES strictly under RESOLUTION_RULES.
If resolution rules are vague, contradictory, or unverified, set ambiguity_risk="HIGH".
Return ONLY raw valid JSON.`,
    },
    {
      role: "user",
      content: `TODAY: ${todayIso} | TIME_TO_DEADLINE_DAYS: ${daysStr}
QUESTION: "${question}"
RESOLUTION_RULES: "${rules}"
VERIFIED_NEWS_CHRONOLOGY:
${String(newsContext || "No verified news.").slice(0, 1500)}

Return JSON with this exact schema:
{"outside_view_base_rate":0.02-0.98,"catalyst_direction":"FAVORS_YES"|"FAVORS_NO"|"NEUTRAL","catalyst_strength":"NONE"|"WEAK"|"MODERATE"|"STRONG_CONFIRMED","blind_yes_prob":0.02-0.98,"confidence":0-100,"ambiguity_risk":"LOW"|"MEDIUM"|"HIGH","news_found":"concise summary of verified catalyst or 'none'","reasoning":"concise superforecasting rationale citing base rate + specific rule/news evidence"}`,
    },
  ];
}

function clampProb(v, fallback = 0.5) {
  let n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  if (n > 1 && n <= 100) n = n / 100;
  return Math.max(0.02, Math.min(0.98, n));
}

/**
 * Compara determinísticamente la probabilidad ciega del Superforecaster contra el Order Book L2 real,
 * descontando slippage L2 + comisión Taker exacta del token + filtro asimétrico contra sesgo retail.
 */
export function evaluateBlindForecastEdge({
  llmResult = {},
  prelim = {},
  market = {},
  refTradeUsdc = 1.5,
  calibrationPsi = 1.0,
} = {}) {
  const baseRate = clampProb(llmResult.outside_view_base_rate, 0.5);
  const rawBlindYes = clampProb(llmResult.blind_yes_prob, baseRate);
  const strength = String(llmResult.catalyst_strength || "NONE").toUpperCase();
  const direction = String(llmResult.catalyst_direction || "NEUTRAL").toUpperCase();
  const ambiguity = String(llmResult.ambiguity_risk || "MEDIUM").toUpperCase();
  const conf = Math.max(0, Math.min(100, Number(llmResult.confidence) || 0));

  // Contracción Bayesiana hacia la tasa base histórica según calidad de evidencia (evita alucinaciones del LLM)
  const insideWeight =
    strength === "STRONG_CONFIRMED" ? 0.85 :
    strength === "MODERATE" ? 0.70 :
    strength === "WEAK" ? 0.50 : 0.30;

  let shrunkYesProb = insideWeight * rawBlindYes + (1 - insideWeight) * baseRate;

  // Ajuste suave de calibración empírica (psi alrededor de 0.82-1.0: modera extremos si el historial mostró exceso de confianza)
  const psi = Number.isFinite(Number(calibrationPsi)) ? Math.max(0.72, Math.min(1.05, Number(calibrationPsi) / 0.85)) : 1.0;
  const centered = shrunkYesProb - 0.5;
  const calibratedYesProb = Math.max(0.03, Math.min(0.97, 0.5 + centered * Math.min(1.0, psi)));
  const calibratedNoProb = 1 - calibratedYesProb;

  const evaluateSide = (side) => {
    const isYes = side === "YES";
    const tradable = isYes ? prelim?.yesTradable : prelim?.noTradable;
    const book = isYes ? prelim?.yesBook : prelim?.noBook;
    if (!tradable || !book?.isValid) return null;

    const fairProb = isYes ? calibratedYesProb : calibratedNoProb;
    const walk = (Array.isArray(book.asks) && book.asks.length > 0)
      ? computeExecutableBookWalk({
          bids: book.bids || [],
          asks: book.asks,
          targetBuyUsdc: refTradeUsdc,
          targetSellShares: refTradeUsdc / Math.max(0.15, book.bestAsk),
        })
      : {
          bestAsk: book.bestAsk,
          vwapAsk: book.bestAsk,
          realBuySlippage: 0,
          depthWithin1CentUsdc: Number(book.askDepthUsd || 0),
          isBuyFullyExecutable: true,
          bestBid: book.bestBid,
        };

    if (!walk.isBuyFullyExecutable) return null;

    const execAsk = Number(walk.vwapAsk || book.bestAsk);
    if (execAsk < 0.20 || execAsk > 0.78) return null; // Banda de valor: evita longshots <20¢ y techos >78¢ con riesgo de cola

    const feeRateBps = Math.max(0, Number(book.feeRateBps ?? market?.takerBaseFee ?? 0));
    const entryTakerFeePerShare = (feeRateBps / 10000) * execAsk * (1 - execAsk);
    const estShares = Math.max(1, refTradeUsdc / execAsk);
    const gasPerShare = 0.004 / estShares;
    const safetyBuffer = 0.005; // 0.5¢ margen de seguridad adicional

    const netEdgeProb = fairProb - execAsk - entryTakerFeePerShare - gasPerShare - safetyBuffer;
    const netEdgePct = netEdgeProb * 100;
    const rawEdgePct = (fairProb - execAsk) * 100;

    const obi = Number(book.wObi ?? book.obi ?? 0);
    const rawTape = Number(prelim?.tradeFlow?.tapeImbalance ?? 0);
    const sideTape = isYes ? rawTape : -rawTape;
    const sideWhales = isYes
      ? Number(prelim?.tradeFlow?.whaleYesCount || 0)
      : Number(prelim?.tradeFlow?.whaleNoCount || 0);
    const opposingWhales = isYes
      ? Number(prelim?.tradeFlow?.whaleNoCount || 0)
      : Number(prelim?.tradeFlow?.whaleYesCount || 0);

    return {
      side,
      action: isYes ? "BUY_YES" : "BUY_NO",
      fairProb: Number(fairProb.toFixed(4)),
      execAsk: Number(execAsk.toFixed(4)),
      bestBid: Number(book.bestBid.toFixed(4)),
      spreadPct: Number(book.spreadPct.toFixed(2)),
      feeRateBps,
      rawEdgePct: Number(rawEdgePct.toFixed(2)),
      netEdgePct: Number(netEdgePct.toFixed(2)),
      obi: Number(obi.toFixed(3)),
      sideTape: Number(sideTape.toFixed(3)),
      sideWhales,
      opposingWhales,
      walk,
    };
  };

  const yesEval = evaluateSide("YES");
  const noEval = evaluateSide("NO");
  const candidates = [yesEval, noEval].filter(Boolean).sort((a, b) => b.netEdgePct - a.netEdgePct);

  if (candidates.length === 0) {
    return {
      action: "SKIP",
      consideredSide: calibratedYesProb >= 0.5 ? "YES" : "NO",
      skipReason: "VETO_BAND_OR_LIQUIDITY (Fuera de banda operativa [20¢-78¢] o profundidad L2 insuficiente)",
      calibratedYesProb: Number(calibratedYesProb.toFixed(4)),
      baseRate,
      conf,
      ambiguity,
      chosen: null,
    };
  }

  const best = candidates[0];
  const vetoes = [];

  if (ambiguity === "HIGH") {
    vetoes.push("VETO_AMBIGUOUS_RESOLUTION_RULES (Reglas ambiguas o alto riesgo de disputa UMA)");
  }

  // Bloqueo contra Smart Money / Ballenas opuestas
  if (best.opposingWhales >= 2 && best.sideWhales === 0) {
    vetoes.push(`VETO_OPPOSING_WHALES (${best.opposingWhales} ballenas institucionales operando en contra)`);
  }
  if (best.obi <= -0.22 && best.sideTape <= -0.10) {
    vetoes.push(`VETO_ADVERSE_ORDERFLOW (WOBI=${best.obi.toFixed(2)}, Cinta=${best.sideTape.toFixed(2)})`);
  }

  // Umbral Asimétrico (Sesgo de Optimismo Retail en Polymarket):
  if (best.side === "YES") {
    if (conf < 74) {
      vetoes.push(`Confianza ${conf}% < 74% mínima para BUY_YES`);
    }
    if (strength !== "MODERATE" && strength !== "STRONG_CONFIRMED") {
      vetoes.push(`BUY_YES requiere catalizador MODERATE/STRONG_CONFIRMED (actual=${strength})`);
    }
    if (direction === "FAVORS_NO") {
      vetoes.push("Catalizador contradice BUY_YES (FAVORS_NO)");
    }
    if (best.netEdgePct < 7.5) {
      vetoes.push(`Edge neto BUY_YES ${best.netEdgePct.toFixed(1)}% < 7.5% mínimo anti-optimismo`);
    }
  } else {
    // BUY_NO: fade de sobreprecio retail
    const minNoEdge = (best.feeRateBps === 0 && best.sideWhales >= 1) ? 4.8 : 5.5;
    if (conf < 70) {
      vetoes.push(`Confianza ${conf}% < 70% mínima para BUY_NO`);
    }
    if (direction === "FAVORS_YES" && strength === "STRONG_CONFIRMED") {
      vetoes.push("Catalizador confirmado contradice BUY_NO (STRONG_CONFIRMED FAVORS_YES)");
    }
    if (best.netEdgePct < minNoEdge) {
      vetoes.push(`Edge neto BUY_NO ${best.netEdgePct.toFixed(1)}% < ${minNoEdge.toFixed(1)}% mínimo`);
    }
  }

  if (vetoes.length > 0) {
    return {
      action: "SKIP",
      consideredSide: best.side,
      skipReason: vetoes.join(" · "),
      calibratedYesProb: Number(calibratedYesProb.toFixed(4)),
      baseRate,
      conf,
      ambiguity,
      chosen: best,
    };
  }

  return {
    action: best.action,
    consideredSide: best.side,
    skipReason: null,
    calibratedYesProb: Number(calibratedYesProb.toFixed(4)),
    baseRate,
    conf,
    ambiguity,
    chosen: best,
  };
}
