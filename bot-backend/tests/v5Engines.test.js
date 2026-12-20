import test from "node:test";
import assert from "node:assert/strict";

import {
  computeNoVigProbabilities,
  aggregateFixtureSharpConsensus,
  matchPolymarketToSportsFixture,
  hasSoccerResolutionRuleMismatch,
  fetchLeagueOddsCached,
  clearSportsOddsCache,
} from "../engines/sportsOracle.js";

import {
  isExcludedCryptoMarket,
  gatherVerifiedMarketNews,
  evaluatePreLlmGate,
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

test("v5.0.0 Strategy Config: CRYPTO 100% excluido de categorías permitidas", () => {
  assert.equal(botCore.STRATEGY_VERSION, "v5.0.0-multi-alpha");
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("CRYPTO"), false);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("POLITICS"), true);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("SPORTS"), true);
  assert.equal(botCore.ALLOWED_TRADING_CATEGORIES.includes("FINANCE"), true);
});

test("Exclusión Cripto: bloquea BTC/ETH/SOL/tokens pero NO bloquea política que menciona liquidación USDC", () => {
  assert.equal(isExcludedCryptoMarket("Will the price of Bitcoin be above $48,000 on December 24?"), true);
  assert.equal(isExcludedCryptoMarket("Will Ethereum dip to $1,500 December 14-20?"), true);
  assert.equal(isExcludedCryptoMarket("Will Solana hit $250 before 2027?"), true);
  assert.equal(isExcludedCryptoMarket("Hyperliquid airdrop FDV above $5B?"), true);

  // Mercado político cuya descripción estándar de Polymarket menciona colateral USDC NO debe bloquearse
  assert.equal(
    isExcludedCryptoMarket(
      "Will the US Senate pass the border bill before January 31?",
      "This market resolves to YES if passed by Senate. Winning shares pay $1 USDC."
    ),
    false
  );
  assert.equal(botCore.detectCategory("Will Ethereum reach $2,000?"), "CRYPTO");
  assert.equal(botCore.detectCategory("Will Arsenal beat Chelsea in the Premier League?"), "SPORTS");
});

test("preliminaryScore v5: rechaza cripto y partidos en vivo (<2h), acepta geopolítica y fútbol pre-match", () => {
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

  // 1. Cripto rechazado
  const btcPre = botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Bitcoin reach $50,000 on December 25?",
    endDate: new Date(now + 3 * 86400_000).toISOString(),
  });
  assert.equal(btcPre.skip, true);

  // 2. Partido de fútbol en vivo (cierra en 45 minutos < 2h) rechazado por latencia
  const inPlaySoccer = botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Arsenal beat Chelsea?",
    endDate: new Date(now + 45 * 60_000).toISOString(),
  });
  assert.equal(inPlaySoccer.skip, true);

  // 3. Partido de fútbol pre-match (24h antes) aceptado
  const preMatchSoccer = botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Arsenal beat Chelsea in the Premier League?",
    endDate: new Date(now + 24 * 3600_000).toISOString(),
  });
  assert.equal(preMatchSoccer.skip, false);
  assert.ok(preMatchSoccer.score >= 40);

  // 4. Geopolítica a 20 días aceptada (antes v3 bloqueaba > 7.5 días)
  const geoPre = botCore.preliminaryScore({
    ...baseMarket,
    question: "Will Israel and Hamas sign an official ceasefire before January 15?",
    endDate: new Date(now + 20 * 86400_000).toISOString(),
  });
  assert.equal(geoPre.skip, false);
  assert.ok(geoPre.score >= 40);
});

test("Motor Deportivo: Power Method De-Vig elimina margen 1X2 (3-way) y Moneyline (2-way) sumando 1.0000", () => {
  // Fútbol 1X2 con margen ~5.4%
  const soccer = computeNoVigProbabilities({ home: 1.90, draw: 3.60, away: 4.20 });
  assert.ok(soccer);
  assert.ok(soccer.overround > 1.04 && soccer.overround < 1.06);
  const sum3 = soccer.probabilities.home + soccer.probabilities.draw + soccer.probabilities.away;
  assert.ok(Math.abs(sum3 - 1.0) < 0.0005);
  // Power method penaliza más al longshot (away 4.20) que la división ingenua
  const naiveAway = (1 / 4.20) / soccer.overround;
  assert.ok(soccer.probabilities.away < naiveAway);

  // NBA 2-way
  const nba = computeNoVigProbabilities({ home: 1.80, away: 2.10 });
  assert.ok(nba);
  const sum2 = nba.probabilities.home + nba.probabilities.away;
  assert.ok(Math.abs(sum2 - 1.0) < 0.0005);
});

test("Motor Deportivo: pondera 3x Pinnacle/Betfair, empareja pre-match y veta reglas de clasificación/prórroga", () => {
  const nowMs = Date.parse("2026-12-20T12:00:00Z");
  const kickoffIso = "2026-12-21T16:30:00Z"; // +28.5h pre-match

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

  // 1. Veto de clasificación / trofeo contra línea 1X2 de 90m
  const ruleMismatch = hasSoccerResolutionRuleMismatch("Will Arsenal qualify for the Champions League final?");
  assert.equal(ruleMismatch.mismatch, true);

  // 2. Match exacto para victoria de Arsenal en 90 minutos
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

  // 3. Match exacto para empate (Draw)
  const matchDraw = matchPolymarketToSportsFixture({
    question: "Will Arsenal vs Chelsea end in a draw?",
    description: "Premier League match.",
    endDate: "2026-12-21T18:30:00Z",
    fixtures: mockFixtures,
    isSoccer: true,
    nowMs,
  });
  assert.equal(matchDraw.matched, true);
  assert.equal(matchDraw.targetOutcome, "DRAW");
  assert.ok(matchDraw.mathYesProb > 0.23 && matchDraw.mathYesProb < 0.27);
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
    return {
      ok: true,
      json: async () => [{ id: "1", home_team: "Liverpool", away_team: "Everton" }],
    };
  };

  const t0 = 1_700_000_000_000;
  const first = await fetchLeagueOddsCached("soccer_epl", { fetchImpl: fakeFetch, nowMs: t0 });
  const second = await fetchLeagueOddsCached("soccer_epl", { fetchImpl: fakeFetch, nowMs: t0 + 2 * 3600_000 });
  assert.equal(first.ok, true);
  assert.equal(second.fromCache, true);
  assert.equal(httpCalls, 1); // 0 llamadas extra durante 6 horas

  if (prevKey === undefined) delete process.env.ODDS_API_KEY;
  else process.env.ODDS_API_KEY = prevKey;
  clearSportsOddsCache();
});

test("Superforecaster Ciego: CERO fuga de precios al prompt del LLM y ingesta RSS+GDELT verificada", async () => {
  const messages = buildBlindSuperforecasterMessages({
    market: {
      question: "Will the ECB cut interest rates at the January meeting?",
      description: "Resolves YES if the European Central Bank lowers its deposit facility rate by at least 25 bps.",
      outcomePrices: '["0.635", "0.365"]',
    },
    daysLeft: 18.4,
    newsContext: "[RSS 1.5h ago | Reuters] ECB policymakers signal caution on January rate cut after sticky services inflation.",
    todayIso: "2026-12-20",
  });

  const combinedPrompt = messages.map(m => m.content).join("\n");
  assert.equal(combinedPrompt.includes("0.635"), false);
  assert.equal(combinedPrompt.includes("63.5"), false);
  assert.equal(combinedPrompt.includes("BestAsk"), false);
  assert.equal(combinedPrompt.includes("WOBI"), false);
  assert.equal(combinedPrompt.includes("Outside View") || combinedPrompt.includes("OUTSIDE VIEW"), true);

  // Mock RSS + GDELT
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
            {
              title: "Eurozone inflation rebound complicates ECB path",
              domain: "ft.com",
              url: "https://ft.com/ecb2",
              seendate: "20261220T090000Z",
            },
          ],
        }),
      };
    }
    return { ok: false };
  };

  const cache = {};
  const news = await gatherVerifiedMarketNews({
    market: { id: "991", question: "Will the ECB cut interest rates in January?" },
    newsCache: cache,
    allowTavily: false,
    fetchImpl: mockFetch,
    nowMs,
  });
  assert.equal(news.hasFreshNews, true);
  assert.equal(news.articleCount, 2);
  assert.ok(news.minAgeHours <= 3.1);
});

test("Superforecaster Ciego: umbral asimétrico anti-optimismo retail, fees reales 0% vs 500bps y guardia de ballenas", () => {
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

  // Caso 1: Mercado Geopolítica 0% fee (feeRateBps=0). Retail infla YES a 42¢ (NO Ask = 59¢).
  // El pronóstico ciego estima tasa base baja (22% YES -> 78% NO). Debe aprobar BUY_NO con alta ventaja.
  const geoPrelim = {
    yesTradable: true,
    noTradable: true,
    yesBook: makeBook(0.42, 0, -0.05),
    noBook: makeBook(0.59, 0, 0.18),
    tradeFlow: { tapeImbalance: -0.20, whaleYesCount: 0, whaleNoCount: 1 },
  };
  const buyNoVerdict = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.25,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "MODERATE",
      blind_yes_prob: 0.22,
      confidence: 80,
      ambiguity_risk: "LOW",
    },
    prelim: geoPrelim,
    market: { takerBaseFee: 0 },
    refTradeUsdc: 1.5,
  });
  assert.equal(buyNoVerdict.action, "BUY_NO");
  assert.ok(buyNoVerdict.chosen.netEdgePct > 12);

  // Caso 2: BUY_YES con rumor débil ("WEAK") es vetado aunque el LLM diga 70% YES contra Ask 52¢
  const weakYesVerdict = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.55,
      catalyst_direction: "FAVORS_YES",
      catalyst_strength: "WEAK",
      blind_yes_prob: 0.72,
      confidence: 78,
      ambiguity_risk: "LOW",
    },
    prelim: {
      yesTradable: true,
      noTradable: true,
      yesBook: makeBook(0.52, 0, 0.10),
      noBook: makeBook(0.49, 0, 0.0),
      tradeFlow: { tapeImbalance: 0.05, whaleYesCount: 0, whaleNoCount: 0 },
    },
  });
  assert.equal(weakYesVerdict.action, "SKIP");
  assert.match(weakYesVerdict.skipReason, /MODERATE\/STRONG_CONFIRMED/);

  // Caso 3: Bloqueo cuando hay >=2 ballenas operando en contra
  const whaleVetoVerdict = evaluateBlindForecastEdge({
    llmResult: {
      outside_view_base_rate: 0.20,
      catalyst_direction: "FAVORS_NO",
      catalyst_strength: "STRONG_CONFIRMED",
      blind_yes_prob: 0.18,
      confidence: 85,
      ambiguity_risk: "LOW",
    },
    prelim: {
      ...geoPrelim,
      tradeFlow: { tapeImbalance: 0.35, whaleYesCount: 3, whaleNoCount: 0 }, // 3 ballenas comprando YES contra nuestro BUY_NO
    },
  });
  assert.equal(whaleVetoVerdict.action, "SKIP");
  assert.match(whaleVetoVerdict.skipReason, /VETO_OPPOSING_WHALES/);
});

test("Motor de Resolución, Salidas v5 y Brier Score: sin SL en deportes, cosecha a 96.5¢ y liquidación exacta Gamma", () => {
  assert.equal(isV5StrategyVersion("v5.0.0-multi-alpha"), true);
  assert.equal(isV5StrategyVersion("v4.0.0-btc-swing"), false);

  // Deportes Pre-Match: stopLoss = 0 (sin barrida por ruido in-play) y TP amplio >= +14¢
  const sportsTargets = computeV5ExitTargets({
    entryPrice: 0.50,
    fairProb: 0.60,
    category: "SPORTS",
    daysLeft: 1.5,
  });
  assert.equal(sportsTargets.stopLoss, 0);
  assert.ok(sportsTargets.takeProfit >= 0.64);

  // Geopolítica: TP amplio >= +14¢ y SL solo catastrófico (-28¢)
  const politicsTargets = computeV5ExitTargets({
    entryPrice: 0.55,
    fairProb: 0.74,
    category: "POLITICS",
    daysLeft: 10,
  });
  assert.equal(politicsTargets.stopLoss, 0.27);
  assert.equal(politicsTargets.takeProfit, 0.73);

  // Cosecha limpia en CLOB cuando Bid >= 96.5¢ aunque Gamma aún no haya cerrado oficialmente
  const harvestExit = evaluateV5OpenTradeExit({
    trade: { side: "NO", takeProfit: 0.98, stopLoss: 0.25 },
    liveBid: 0.97,
    resolutionInfo: { resolved: false, closed: false },
  });
  assert.equal(harvestExit.shouldClose, true);
  assert.equal(harvestExit.closeReason, "NEAR_RESOLUTION_HARVEST");

  // Liquidación oficial Gamma a $1.00 / $0.00
  const gammaWin = parseGammaMarketResolution({
    closed: true,
    outcomePrices: JSON.stringify(["0", "1"]),
  });
  assert.equal(gammaWin.resolved, true);
  assert.equal(gammaWin.winningSide, "NO");

  const resolvedExit = evaluateV5OpenTradeExit({
    trade: { side: "NO", takeProfit: 0.80, stopLoss: 0 },
    liveBid: null, // Libro ya vacío tras cierre
    resolutionInfo: gammaWin,
  });
  assert.equal(resolvedExit.shouldClose, true);
  assert.equal(resolvedExit.closeReason, "MARKET_RESOLVED_WIN");
  assert.equal(resolvedExit.settlementPrice, 1.0);

  // Verificación de fees 1:1 en mercados 0% fee (Geopolítica = solo $0.004 gas, $0 CLOB fee)
  const zeroFeeMarket = computePolymarketTakerFeeUsd({
    shares: 4,
    price: 0.50,
    feeRateBps: 0,
    minSimRate: 0,
    gasUsd: 0.004,
  });
  assert.equal(zeroFeeMarket, 0.004);

  // Verificación de Brier Score (bot mejor calibrado que el precio de entrada del mercado)
  const brier = computeBrierCalibrationStats([
    { status: "CLOSED", closeReason: "MARKET_RESOLVED_WIN", entryPrice: 0.55, predictedProb: 0.75 },
    { status: "CLOSED", closeReason: "MARKET_RESOLVED_WIN", entryPrice: 0.60, predictedProb: 0.80 },
    { status: "CLOSED", closeReason: "MARKET_RESOLVED_LOSS", entryPrice: 0.45, predictedProb: 0.35 },
  ]);
  assert.equal(brier.resolvedSampleSize, 3);
  assert.equal(brier.beatsMarket, true);
  assert.ok(brier.brierSkillScore > 0.35);
});

test("Integración deepAnalyze v5.0.0: bloquea cripto al instante y aprueba valor deportivo No-Vig sin llamar al LLM", async () => {
  // 1. Cripto bloqueado en deepAnalyze
  const cryptoRes = await botCore.deepAnalyze(
    { id: "1001", question: "Will Ethereum reach $2,000 on December 28?", _cat: "CRYPTO" },
    { yesTradable: true, noTradable: true }
  );
  assert.equal(cryptoRes.action, "SKIP");
  assert.match(cryptoRes.skip_reason, /VETO_CRYPTO_EXCLUDED_V5/);

  // 2. Partido pre-match con probabilidad No-Vig de Pinnacle = 58% contra Ask CLOB = 48¢ (500 bps sports fee)
  const sportsRes = await botCore.deepAnalyze(
    {
      id: "1002",
      question: "Will Arsenal beat Chelsea on December 21?",
      _cat: "SPORTS",
      takerBaseFee: 500,
    },
    {
      score: 72,
      yesTradable: true,
      noTradable: true,
      yesBook: {
        isValid: true,
        bestBid: 0.47,
        bestAsk: 0.48,
        spreadPct: 2.08,
        feeRateBps: 500,
        wObi: 0.15,
        bids: [{ price: "0.47", size: "200" }],
        asks: [{ price: "0.48", size: "200" }],
      },
      noBook: {
        isValid: true,
        bestBid: 0.51,
        bestAsk: 0.52,
        spreadPct: 1.92,
        feeRateBps: 500,
        wObi: -0.10,
        bids: [{ price: "0.51", size: "200" }],
        asks: [{ price: "0.52", size: "200" }],
      },
      tradeFlow: { whaleYesCount: 1, whaleNoCount: 0, tapeImbalance: 0.18 },
      sportsOracle: {
        matched: true,
        targetOutcome: "HOME_WIN",
        mathYesProb: 0.58,
        mathNoProb: 0.42,
        hoursToKickoff: 22.5,
        consensus: { bookCount: 6, sharpCount: 2, hasPinnacle: true },
        summary: "Arsenal vs Chelsea (inicia en 22.5h) | SharpNoVig(HOME_WIN)=58.0%",
      },
    }
  );
  assert.equal(sportsRes.action, "BUY_YES");
  assert.equal(sportsRes.strategy_version, "v5.0.0-multi-alpha");
  // 58% - 48% = 10% bruto; menos fee 500bps (~1.25¢) - gas - 0.5¢ buffer => ~7.9% neto >= 4.5%
  assert.ok(sportsRes.edge_pct > 7.0 && sportsRes.edge_pct < 8.6);
});

