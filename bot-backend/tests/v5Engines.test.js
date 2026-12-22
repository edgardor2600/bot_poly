import test from "node:test";
import assert from "node:assert/strict";

import {
  STRATEGY_ALLOWED_CATEGORIES,
  getJunkMarketReason,
  detectMarketCategory,
  isFeeAllowedForCategory,
  isExcludedCryptoMarket,
} from "../engines/marketFilters.js";

import {
  computeNoVigProbabilities,
  matchPolymarketToSportsFixture,
  hasSoccerResolutionRuleMismatch,
  fetchLeagueOddsCached,
  clearSportsOddsCache,
} from "../engines/sportsOracle.js";

import {
  gatherVerifiedMarketNews,
  evaluatePreLlmGate,
  detectQuestionPolarityType,
  checkPolarityConsistency,
  buildBlindSuperforecasterMessages,
  evaluateBlindForecastEdge,
} from "../engines/newsSuperforecaster.js";

import {
  isV5StrategyVersion,
  computeV5ExitTargets,
  parseGammaMarketResolution,
  evaluateV5OpenTradeExit,
  computeBrierCalibrationStats,
} from "../engines/resolutionEngine.js";

import { computePolymarketTakerFeeUsd } from "../polymarketClient.js";

// Garantizar variables mínimas si el entorno de test se ejecuta aislado sin .env
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://example.supabase.co";
process.env.SUPABASE_KEY = process.env.SUPABASE_KEY || "test_anon_key";

const botCore = await import("../botCore.js");

test("v5.1.0 Strategy Config: solo POLITICS, FINANCE y SPORTS (sin CRYPTO, OTHER, SCIENCE ni ENTERTAINMENT)", () => {
  assert.equal(botCore.STRATEGY_VERSION, "v5.1.0-multi-alpha");
  assert.deepEqual(STRATEGY_ALLOWED_CATEGORIES, ["POLITICS", "FINANCE", "SPORTS"]);
  assert.deepEqual(botCore.ALLOWED_TRADING_CATEGORIES, ["POLITICS", "FINANCE", "SPORTS"]);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("CRYPTO"), false);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("OTHER"), false);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("SCIENCE"), false);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("ENTERTAINMENT"), false);
});

test("Lista Negra v5.1.0: bloquea basura real de la auditoría Dic 20-22 y NO produce falsos positivos en geopolítica", () => {
  // Casos reales que causaron pérdidas / spam en v5.0.0:
  assert.equal(getJunkMarketReason("Will the highest temperature in Tokyo be 9°C on December 22?")?.code, "VETO_WEATHER_MARKET");
  assert.equal(getJunkMarketReason("Will the highest temperature in Los Angeles be between 60°F and 61°F on December 23?")?.code, "VETO_WEATHER_MARKET");
  assert.equal(getJunkMarketReason("Will Elon Musk post 90-114 tweets from December 21 to December 23, 2026?")?.code, "VETO_SOCIAL_POST_COUNT");
  assert.equal(getJunkMarketReason("Will Donald Trump post 60-79 Truth Social posts from December 18 to December 25?")?.code, "VETO_SOCIAL_POST_COUNT");
  assert.equal(getJunkMarketReason("Will the average Ornn B300 rental price in December 2026 be above $10.50?")?.code, "VETO_GPU_RENTAL_INDEX");
  assert.equal(getJunkMarketReason("Will 4 Jensen Huang affairs be reported by December 31?")?.code, "VETO_GOSSIP_ENTERTAINMENT");
  assert.equal(getJunkMarketReason("Next Claude Opus (5.6+) released by December 23, 2026?")?.code, "VETO_AI_MODEL_BENCHMARK_OR_RELEASE");
  assert.equal(getJunkMarketReason("Will OpenAI have the best AI model at the end of December 2026?")?.code, "VETO_AI_MODEL_BENCHMARK_OR_RELEASE");
  assert.equal(getJunkMarketReason("Spread: Texans (-7.5)")?.code, "VETO_SPORTS_SPREAD_OR_PROP");
  assert.equal(getJunkMarketReason("Will New Zealand win?")?.code, "VETO_UNVERIFIED_SPORTS_MATCH");
  assert.equal(getJunkMarketReason("Will Ethereum dip to $1,500 December 14-20?")?.code, "VETO_CRYPTO_EXCLUDED");

  // Clasificación correcta de fugas anteriores:
  assert.equal(detectMarketCategory("Will New Zealand win?"), "SPORTS");
  assert.equal(detectMarketCategory("Spread: Texans (-7.5)"), "SPORTS");
  assert.equal(detectMarketCategory("Will AI-chip export licensing become law this year?"), "POLITICS");
  assert.equal(detectMarketCategory("Will the US Senate pass the border bill?", "Pays $1 USDC."), "POLITICS");
  assert.equal(isExcludedCryptoMarket("Will the US Senate pass the border bill?", "Pays $1 USDC."), false);

  // CERO falsos positivos en mercados geopolíticos/macro reales:
  assert.equal(getJunkMarketReason("Will foreign affairs minister resign before January 31?"), null);
  assert.equal(getJunkMarketReason("Will hostages be released by December 31?"), null);
  assert.equal(getJunkMarketReason("NATO downs another Russian drone by December 31?"), null);
  assert.equal(getJunkMarketReason("Russia x Ukraine major prisoner exchange by December 31, 2026?"), null);
  assert.equal(getJunkMarketReason("Will Russia announce a new forced mobilization by December 31, 2026?"), null);
  assert.equal(getJunkMarketReason("Will the ECB cut interest rates at the January meeting?"), null);
});

test("Política de Comisiones v5.1.0: POLITICS/FINANCE <= 100 bps SIN excepciones (ni con ballenas u OBI alto)", () => {
  assert.equal(isFeeAllowedForCategory("POLITICS", 0), true);
  assert.equal(isFeeAllowedForCategory("POLITICS", 100), true);
  assert.equal(isFeeAllowedForCategory("POLITICS", 1000), false);
  assert.equal(isFeeAllowedForCategory("FINANCE", 1000), false);
  assert.equal(isFeeAllowedForCategory("OTHER", 0), false);
  assert.equal(isFeeAllowedForCategory("SPORTS", 500), true);

  const gateHighFee = evaluatePreLlmGate({
    market: { question: "Will AI-chip export licensing become law this year?", takerBaseFee: 1000 },
    prelim: {
      yesTradable: true,
      noTradable: true,
      yesBook: { isValid: true, feeRateBps: 1000, wObi: 0.65 },
      noBook: { isValid: true, feeRateBps: 1000, wObi: -0.65 },
      tradeFlow: { whaleYesCount: 5, whaleNoCount: 0 },
      change1h: 0.01,
      change24h: 0.02,
    },
    newsBundle: { articleCount: 5, minAgeHours: 1.5 },
    maxFeeRateBps: 100,
  });
  assert.equal(gateHighFee.skip, true);
  assert.match(gateHighFee.reason, /VETO_FEE_TOO_HIGH_V51/);
});

test("preliminaryScore v5.1.0: rechaza basura/cripto y omite SPORTS cuando ODDS_API_KEY no está configurada", () => {
  const prevOdds = process.env.ODDS_API_KEY;
  delete process.env.ODDS_API_KEY;

  const now = Date.now();
  const baseMarket = {
    enableOrderBook: true,
    acceptingOrders: true,
    outcomePrices: JSON.stringify(["0.48", "0.52"]),
    clobTokenIds: JSON.stringify(["111111", "222222"]),
    outcomes: JSON.stringify(["Yes", "No"]),
    volume: "50000",
    volume24hr: "12000",
    liquidityNum: 8000,
    spread: 0.01,
  };

  assert.equal(botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Bitcoin reach $50,000 on December 25?",
    endDate: new Date(now + 3 * 86400_000).toISOString(),
  }).skip, true);

  // Sin ODDS_API_KEY, salta SPORTS inmediatamente antes de consultar CLOB
  const soccerNoKey = botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Arsenal beat Chelsea in the Premier League?",
    endDate: new Date(now + 24 * 3600_000).toISOString(),
  });
  assert.equal(soccerNoKey.skip, true);
  assert.equal(soccerNoKey.skipReason, "SPORTS_ORACLE_NOT_CONFIGURED");

  // Con ODDS_API_KEY configurada, sí acepta partido pre-match >= 2h y sigue bloqueando < 2h
  process.env.ODDS_API_KEY = "dummy_key";
  assert.equal(botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Arsenal beat Chelsea in the Premier League?",
    endDate: new Date(now + 45 * 60_000).toISOString(),
  }).skip, true);
  assert.equal(botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Arsenal beat Chelsea in the Premier League?",
    endDate: new Date(now + 24 * 3600_000).toISOString(),
  }).skip, false);

  // Geopolítica 0-fee aceptada con bonus
  const geoPre = botCore.preliminaryScore({
    ...baseMarket,
    takerBaseFee: 0,
    question: "Will Israel and Hamas sign an official ceasefire before January 15?",
    endDate: new Date(now + 20 * 86400_000).toISOString(),
  });
  assert.equal(geoPre.skip, false);
  assert.ok(geoPre.signals.includes("ZERO_FEE_HINT"));

  if (prevOdds === undefined) delete process.env.ODDS_API_KEY;
  else process.env.ODDS_API_KEY = prevOdds;
});

test("Escudo Anti-Inversión de Polaridad: atrapa el bug real T-MXVY08T31G0S (US x Iran ceasefire continues)", () => {
  const q = "US x Iran effective ceasefire continues through January 8, 2027?";
  assert.equal(detectQuestionPolarityType(q), "STATUS_QUO_CONTINUES");

  // Caso A: Exactamente la salida defectuosa del LLM en T-MXVY08T31G0S
  const realBugOutput = {
    outside_view_base_rate: 0.08,
    blind_yes_prob: 0.07,
    catalyst_direction: "NEUTRAL",
    catalyst_strength: "NONE",
    confidence: 70,
    ambiguity_risk: "LOW",
    news_found: "No verified reports of US qualifying military action against Iran.",
    reasoning: "Historically, US direct strikes against Iran are rare, giving a base rate ~8% for a qualifying action within a ~20-day window. No confirmed attack.",
  };
  const checkA = checkPolarityConsistency(q, realBugOutput);
  assert.equal(checkA.ok, false);
  assert.match(checkA.reason, /VETO_POLARITY_INVERSION_SUSPECTED/);

  // Caso B: `yes_means` invertido explícitamente
  const checkB = checkPolarityConsistency(q, {
    yes_means: "US launches a military strike against Iran",
    blind_yes_prob: 0.12,
    outside_view_base_rate: 0.12,
  });
  assert.equal(checkB.ok, false);

  // Caso C: `disruption_or_opposite_prob` inconsistente con `blind_yes_prob`
  const checkC = checkPolarityConsistency(q, {
    yes_means: "The ceasefire continues without disruption",
    polarity_self_check: "YES_IS_CONTINUATION",
    disruption_or_opposite_prob: 0.10,
    blind_yes_prob: 0.10,
    outside_view_base_rate: 0.10,
  });
  assert.equal(checkC.ok, false);

  // Caso D: Respuesta correcta y coherente pasa sin problemas
  const checkD = checkPolarityConsistency(q, {
    yes_means: "The ceasefire continues through January 8 with no qualifying US attack",
    no_means: "US takes qualifying military action breaking the ceasefire",
    polarity_self_check: "YES_IS_CONTINUATION",
    disruption_or_opposite_prob: 0.12,
    outside_view_base_rate: 0.88,
    blind_yes_prob: 0.90,
    news_found: "No verified reports of US qualifying military action against Iran.",
    reasoning: "Direct strikes are rare (~12%), so the ceasefire continuing has ~88%-90% probability.",
  });
  assert.equal(checkD.ok, true);
});

test("Motor Deportivo: Power Method De-Vig elimina margen 1X2 (3-way) y Moneyline (2-way) sumando 1.0000", () => {
  const soccer = computeNoVigProbabilities({ home: 1.90, draw: 3.60, away: 4.20 });
  assert.ok(soccer);
  assert.ok(soccer.overround > 1.04 && soccer.overround < 1.06);
  const sum3 = soccer.probabilities.home + soccer.probabilities.draw + soccer.probabilities.away;
  assert.ok(Math.abs(sum3 - 1.0) < 0.0005);
  const naiveAway = (1 / 4.20) / soccer.overround;
  assert.ok(soccer.probabilities.away < naiveAway);

  const nba = computeNoVigProbabilities({ home: 1.80, away: 2.10 });
  assert.ok(nba);
  const sum2 = nba.probabilities.home + nba.probabilities.away;
  assert.ok(Math.abs(sum2 - 1.0) < 0.0005);
});

test("Motor Deportivo: pondera 3x Pinnacle/Betfair, empareja pre-match y veta reglas de clasificación/prórroga", () => {
  const nowMs = Date.parse("2026-12-20T12:00:00Z");
  const kickoffIso = "2026-12-21T16:30:00Z";

  const mockFixtures = [
    {
      id: "fix_1",
      commence_time: kickoffIso,
      home_team: "Arsenal",
      away_team: "Chelsea",
      bookmakers: [
        {
          key: "pinnacle",
          markets: [
            {
              key: "h2h",
              outcomes: [
                { name: "Arsenal", price: 1.75 },
                { name: "Draw", price: 3.85 },
                { name: "Chelsea", price: 4.90 },
              ],
            },
          ],
        },
        {
          key: "betfair_ex_eu",
          markets: [
            {
              key: "h2h",
              outcomes: [
                { name: "Arsenal", price: 1.76 },
                { name: "Draw", price: 3.90 },
                { name: "Chelsea", price: 5.00 },
              ],
            },
          ],
        },
      ],
    },
  ];

  assert.equal(hasSoccerResolutionRuleMismatch("Will Arsenal qualify for the Champions League final?").mismatch, true);

  const matchWin = matchPolymarketToSportsFixture({
    question: "Will Arsenal beat Chelsea on December 21?",
    description: "Premier League regular time match (90 minutes plus stoppage time). Arsenal vs Chelsea.",
    endDate: "2026-12-21T18:30:00Z",
    fixtures: mockFixtures,
    isSoccer: true,
    nowMs,
  });
  assert.equal(matchWin.matched, true);
  assert.equal(matchWin.targetOutcome, "HOME_WIN");
  assert.equal(matchWin.consensus.hasPinnacle, true);
  assert.equal(matchWin.consensus.sharpCount, 2);
  assert.ok(matchWin.mathYesProb > 0.54 && matchWin.mathYesProb < 0.58);
});

test("Motor Deportivo: caché de 6h evita agotar créditos gratuitos y sin API key hace SKIP sin inventar datos", async () => {
  clearSportsOddsCache();
  const prevKey = process.env.ODDS_API_KEY;
  delete process.env.ODDS_API_KEY;

  const noKeyRes = await fetchLeagueOddsCached("soccer_epl");
  assert.equal(noKeyRes.ok, false);
  assert.match(noKeyRes.reason, /VETO_SPORTS_ODDS_API_NOT_CONFIGURED/);

  process.env.ODDS_API_KEY = "test_free_key";
  let httpCalls = 0;
  const fakeFetch = async () => {
    httpCalls += 1;
    return { ok: true, json: async () => [{ id: "1", home_team: "Liverpool", away_team: "Everton" }] };
  };

  const t0 = 1_700_000_000_000;
  const first = await fetchLeagueOddsCached("soccer_epl", { fetchImpl: fakeFetch, nowMs: t0 });
  const second = await fetchLeagueOddsCached("soccer_epl", { fetchImpl: fakeFetch, nowMs: t0 + 2 * 3600_000 });
  assert.equal(first.ok, true);
  assert.equal(second.fromCache, true);
  assert.equal(httpCalls, 1);

  if (prevKey === undefined) delete process.env.ODDS_API_KEY;
  else process.env.ODDS_API_KEY = prevKey;
  clearSportsOddsCache();
});

test("Superforecaster Ciego v5.1.0: CERO fuga de precios, alerta de polaridad y RSS+GDELT verificados", async () => {
  const messages = buildBlindSuperforecasterMessages({
    market: {
      question: "US x Iran effective ceasefire continues through January 8, 2027?",
      description: "Resolves YES if no qualifying US military action breaks the ceasefire.",
      outcomePrices: '["0.635", "0.365"]',
    },
    daysLeft: 18.4,
    newsContext: "[RSS 1.5h ago | Reuters] Ceasefire continues to hold.",
    todayIso: "2026-12-22",
  });

  const combinedPrompt = messages.map(m => m.content).join("\n");
  assert.equal(combinedPrompt.includes("0.635"), false);
  assert.equal(combinedPrompt.includes("63.5"), false);
  assert.equal(combinedPrompt.includes("BestAsk"), false);
  assert.equal(combinedPrompt.includes("WOBI"), false);
  assert.equal(combinedPrompt.includes("POLARITY_CHECK_REQUIRED"), true);
  assert.equal(combinedPrompt.includes("disruption_or_opposite_prob"), true);

  const nowMs = Date.parse("2026-12-20T12:00:00Z");
  const mockFetch = async (url) => {
    if (String(url).includes("news.google.com")) {
      return {
        ok: true,
        text: async () => `
          <rss><channel><item>
            <title>ECB officials push back against January cut</title>
            <link>https://example.com/ecb1</link>
            <pubDate>Sat, 20 Dec 2026 10:00:00 GMT</pubDate>
            <source>Reuters</source>
          </item></channel></rss>`,
      };
    }
    if (String(url).includes("gdeltproject.org")) {
      return {
        ok: true,
        json: async () => ({
          articles: [
            { title: "Eurozone inflation rebound complicates ECB path", domain: "ft.com", url: "https://ft.com/ecb2", seendate: "20261220T090000Z" },
          ],
        }),
      };
    }
    return { ok: false };
  };

  const news = await gatherVerifiedMarketNews({
    market: { id: "991", question: "Will the ECB cut interest rates in January?" },
    newsCache: {},
    allowTavily: false,
    fetchImpl: mockFetch,
    nowMs,
  });
  assert.equal(news.hasFreshNews, true);
  assert.equal(news.articleCount, 2);
});

test("Superforecaster Ciego v5.1.0: confianza elevada (78/76), techo de edge (<=28%/38%), fee cap por lado y ballenas", () => {
  const makeBook = (ask, feeRateBps = 0, wObi = 0.12) => ({
    isValid: true,
    bestBid: Number((ask - 0.01).toFixed(4)),
    bestAsk: ask,
    spreadPct: 1.8,
    feeRateBps,
    wObi,
    obi: wObi,
    bids: [{ price: String(ask - 0.01), size: "150" }],
    asks: [{ price: String(ask), size: "150" }],
  });

  const geoPrelim = {
    yesTradable: true,
    noTradable: true,
    yesBook: makeBook(0.42, 0, -0.05),
    noBook: makeBook(0.59, 0, 0.18),
    tradeFlow: { tapeImbalance: -0.20, whaleYesCount: 0, whaleNoCount: 1 },
  };

  // 1. Confianza 70% ahora es RECHAZADA en BUY_NO (requiere >= 76%)
  const lowConfNo = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.25,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "MODERATE",
      blind_yes_prob: 0.22,
      confidence: 70,
      ambiguity_risk: "LOW",
    },
    prelim: geoPrelim,
    market: { question: "Will Russia announce a new forced mobilization by December 31?" },
    refTradeUsdc: 1.5,
  });
  assert.equal(lowConfNo.action, "SKIP");
  assert.match(lowConfNo.skipReason, /76%/);

  // 2. Con confianza 80% y fee 0 bps sí aprueba BUY_NO limpio
  const okNo = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.25,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "MODERATE",
      blind_yes_prob: 0.22,
      confidence: 80,
      ambiguity_risk: "LOW",
    },
    prelim: geoPrelim,
    market: { question: "Will Russia announce a new forced mobilization by December 31?" },
    refTradeUsdc: 1.5,
  });
  assert.equal(okNo.action, "BUY_NO");
  assert.ok(okNo.chosen.netEdgePct > 12 && okNo.chosen.netEdgePct <= 28);

  // 3. Edge implausible (> 28% sin STRONG_CONFIRMED) es vetado
  const implausible = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.10,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "NONE",
      blind_yes_prob: 0.08,
      confidence: 82,
      ambiguity_risk: "LOW",
    },
    prelim: {
      yesTradable: true,
      noTradable: true,
      yesBook: makeBook(0.55, 0, 0.0),
      noBook: makeBook(0.46, 0, 0.10),
      tradeFlow: { tapeImbalance: -0.1, whaleYesCount: 0, whaleNoCount: 0 },
    },
    market: { question: "Will Country X impose new tariffs by January 10?" },
  });
  assert.equal(implausible.action, "SKIP");
  assert.match(implausible.skipReason, /VETO_IMPLAUSIBLE_BLIND_EDGE/);

  // 4. Defensa en profundidad: lado con feeRateBps=1000 nunca es elegible
  const blockedFeeSide = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.25,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "MODERATE",
      blind_yes_prob: 0.22,
      confidence: 82,
      ambiguity_risk: "LOW",
    },
    prelim: {
      yesTradable: true,
      noTradable: true,
      yesBook: makeBook(0.42, 1000, -0.05),
      noBook: makeBook(0.59, 1000, 0.18),
      tradeFlow: { tapeImbalance: -0.2, whaleYesCount: 0, whaleNoCount: 1 },
    },
    market: { question: "Will AI-chip export licensing become law this year?" },
    maxFeeRateBps: 100,
  });
  assert.equal(blockedFeeSide.action, "SKIP");
  assert.match(blockedFeeSide.skipReason, /VETO_FEE_BAND_OR_LIQUIDITY/);

  // 5. Bloqueo contra ballenas opuestas
  const whaleVeto = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.25,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "MODERATE",
      blind_yes_prob: 0.22,
      confidence: 85,
      ambiguity_risk: "LOW",
    },
    prelim: { ...geoPrelim, tradeFlow: { tapeImbalance: 0.35, whaleYesCount: 3, whaleNoCount: 0 } },
    market: { question: "Will Russia announce a new forced mobilization by December 31?" },
  });
  assert.equal(whaleVeto.action, "SKIP");
  assert.match(whaleVeto.skipReason, /VETO_OPPOSING_WHALES/);
});

test("Motor de Resolución, Salidas v5.1.0 y Brier Score: SL acotado en noticias (-16¢ / 35%), SL=0 en deportes y liquidación Gamma", () => {
  assert.equal(isV5StrategyVersion("v5.1.0-multi-alpha"), true);
  assert.equal(isV5StrategyVersion("v5.0.0-multi-alpha"), true);
  assert.equal(isV5StrategyVersion("v4.0.0-btc-swing"), false);

  // Deportes Pre-Match: stopLoss = 0 y TP amplio >= +14¢
  const sportsTargets = computeV5ExitTargets({ entryPrice: 0.50, fairProb: 0.60, category: "SPORTS", daysLeft: 1.5 });
  assert.equal(sportsTargets.stopLoss, 0);
  assert.ok(sportsTargets.takeProfit >= 0.64);

  // Noticias entry=0.40: SL = 0.40 - (0.40 * 0.35 = 0.14) = 0.26 (máx ~35% en vez de 70%-96%)
  const newsLow = computeV5ExitTargets({ entryPrice: 0.40, fairProb: 0.60, category: "POLITICS", daysLeft: 10 });
  assert.equal(newsLow.stopLoss, 0.26);
  assert.equal(newsLow.takeProfit, 0.59);

  // Noticias entry=0.55: SL = 0.55 - 0.16 = 0.39, TP = 0.73
  const newsMid = computeV5ExitTargets({ entryPrice: 0.55, fairProb: 0.74, category: "POLITICS", daysLeft: 10 });
  assert.equal(newsMid.stopLoss, 0.39);
  assert.equal(newsMid.takeProfit, 0.73);

  // Cosecha limpia en CLOB >= 96.5¢
  const harvestExit = evaluateV5OpenTradeExit({
    trade: { side: "NO", takeProfit: 0.98, stopLoss: 0.25 },
    liveBid: 0.97,
    resolutionInfo: { resolved: false, closed: false },
  });
  assert.equal(harvestExit.closeReason, "NEAR_RESOLUTION_HARVEST");

  // Liquidación oficial Gamma a $1.00 / $0.00
  const gammaWin = parseGammaMarketResolution({ closed: true, outcomePrices: JSON.stringify(["0", "1"]) });
  assert.equal(gammaWin.winningSide, "NO");
  const resolvedExit = evaluateV5OpenTradeExit({
    trade: { side: "NO", takeProfit: 0.80, stopLoss: 0 },
    liveBid: null,
    resolutionInfo: gammaWin,
  });
  assert.equal(resolvedExit.closeReason, "MARKET_RESOLVED_WIN");
  assert.equal(resolvedExit.settlementPrice, 1.0);

  // Fee 0 bps exacto = $0.004 gas
  assert.equal(computePolymarketTakerFeeUsd({ shares: 4, price: 0.50, feeRateBps: 0, minSimRate: 0, gasUsd: 0.004 }), 0.004);

  // Brier Score
  const brier = computeBrierCalibrationStats([
    { status: "CLOSED", closeReason: "MARKET_RESOLVED_WIN", entryPrice: 0.55, predictedProb: 0.75 },
    { status: "CLOSED", closeReason: "MARKET_RESOLVED_WIN", entryPrice: 0.60, predictedProb: 0.80 },
    { status: "CLOSED", closeReason: "MARKET_RESOLVED_LOSS", entryPrice: 0.45, predictedProb: 0.35 },
  ]);
  assert.equal(brier.beatsMarket, true);
  assert.ok(brier.brierSkillScore > 0.35);
});

test("Integración deepAnalyze v5.1.0: bloquea basura/cripto/1000bps al instante y aprueba valor deportivo No-Vig sin LLM", async () => {
  const cryptoRes = await botCore.deepAnalyze({ id: "1001", question: "Will Ethereum reach $2,000 on December 28?" }, {});
  assert.equal(cryptoRes.action, "SKIP");
  assert.match(cryptoRes.skip_reason, /VETO_CRYPTO_EXCLUDED/);

  const weatherRes = await botCore.deepAnalyze({ id: "1002", question: "Will the highest temperature in Tokyo be 9°C on December 22?" }, {});
  assert.equal(weatherRes.action, "SKIP");
  assert.match(weatherRes.skip_reason, /VETO_WEATHER_MARKET/);

  const cricketRes = await botCore.deepAnalyze({ id: "1003", question: "Will New Zealand win?" }, {});
  assert.equal(cricketRes.action, "SKIP");
  assert.match(cricketRes.skip_reason, /VETO_UNVERIFIED_SPORTS_MATCH/);

  const sportsRes = await botCore.deepAnalyze(
    { id: "1004", question: "Will Arsenal beat Chelsea on December 21?", _cat: "SPORTS", takerBaseFee: 500 },
    {
      score: 72,
      yesTradable: true,
      noTradable: true,
      yesBook: {
        isValid: true, bestBid: 0.47, bestAsk: 0.48, spreadPct: 2.08, feeRateBps: 500, wObi: 0.15,
        bids: [{ price: "0.47", size: "200" }], asks: [{ price: "0.48", size: "200" }],
      },
      noBook: {
        isValid: true, bestBid: 0.51, bestAsk: 0.52, spreadPct: 1.92, feeRateBps: 500, wObi: -0.10,
        bids: [{ price: "0.51", size: "200" }], asks: [{ price: "0.52", size: "200" }],
      },
      tradeFlow: { whaleYesCount: 1, whaleNoCount: 0, tapeImbalance: 0.18 },
      sportsOracle: {
        matched: true, targetOutcome: "HOME_WIN", mathYesProb: 0.58, mathNoProb: 0.42, hoursToKickoff: 22.5,
        consensus: { bookCount: 6, sharpCount: 2, hasPinnacle: true },
        summary: "Arsenal vs Chelsea (inicia en 22.5h) | SharpNoVig(HOME_WIN)=58.0%",
      },
    }
  );
  assert.equal(sportsRes.action, "BUY_YES");
  assert.equal(sportsRes.strategy_version, "v5.1.0-multi-alpha");
  assert.ok(sportsRes.edge_pct > 7.0 && sportsRes.edge_pct < 8.6);
});
