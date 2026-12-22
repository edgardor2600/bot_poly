import { computeExecutableBookWalk } from "../polymarketClient.js";
import {
  DEFAULT_MAX_NEWS_FEE_RATE_BPS,
  getJunkMarketReason,
  getMaxNewsFeeRateBps,
  isExcludedCryptoMarket,
} from "./marketFilters.js";
export { isExcludedCryptoMarket };

/**
 * MOTOR 2 (v5.1.0-multi-alpha): BLIND ANTI-ANCHORING NEWS SUPERFORECASTER
 *
 * Cambios estructurales v5.1.0 tras auditoría real (Dic 20-22):
 * 1. Lista negra dura (clima, conteo de tweets, GPU rental, farándula, modelos IA, deportes sin liga).
 * 2. Tope estricto de comisiones <= 100 bps (0%-1% ONLY, CERO excepciones por ballenas u OBI).
 *    En v5.0.0, 94.7% de evaluaciones tenían fee=1000 bps (5/6 trades pagaron hasta 7.6% solo al entrar).
 * 3. Escudo Anti-Inversión de Polaridad (STATUS_QUO_CONTINUES / NEGATED_EVENT):
 *    evita el bug real de T-MXVY08T31G0S ("ceasefire continues through Jan 8?") donde el LLM
 *    estimó 7% de probabilidad de ataque y lo devolvió como blind_yes_prob=0.07 en lugar de 0.93.
 * 4. Confianza mínima elevada (BUY_NO >= 76%, BUY_YES >= 78%) y techo de edge implausible
 *    (<= 28% sin catalizador STRONG_CONFIRMED, <= 38% absoluto).
 * 5. Banda operativa ajustada [0.25, 0.78] y verificación de fee por lado dentro de evaluateSide.
 */

const GDELT_DOC_API = "https://api.gdeltproject.org/api/v2/doc/doc";
const TAVILY_API = "https://api.tavily.com/search";
let lastGdeltCallMs = 0;

export const MAX_BLIND_EDGE_NO_STRONG_PCT = 28.0;
export const MAX_BLIND_EDGE_ABSOLUTE_PCT = 38.0;
export const MIN_BLIND_CONF_YES = 78;
export const MIN_BLIND_CONF_NO = 76;

export function detectQuestionPolarityType(question = "") {
  const q = String(question || "").trim();
  if (/\b(continues?|remains?|stays?|maintains?|survives?|holds?|still in|still holds|lasts? through|in effect through|without)\b/i.test(q)) {
    return "STATUS_QUO_CONTINUES";
  }
  if (/\b(no new|no company|does not|do not|won't|will not|fails? to|never|avoid|prevent|neither)\b/i.test(q)) {
    return "NEGATED_EVENT";
  }
  return "EVENT_OCCURS";
}

/**
 * Guardia determinista anti-inversión de polaridad.
 * Detecta cuando el LLM reporta la probabilidad de la RUPTURA/ATAQUE/ACCIÓN en vez de la
 * probabilidad de que el status quo CONTINÚE o de que NO ocurra (caso real T-MXVY08T31G0S).
 */
export function checkPolarityConsistency(question = "", llmResult = {}) {
  const polarityType = detectQuestionPolarityType(question);
  if (polarityType === "EVENT_OCCURS") {
    return { ok: true, polarityType, reason: null };
  }

  const baseRate = Number(llmResult.outside_view_base_rate);
  const blindYes = Number(llmResult.blind_yes_prob);
  const yesMeans = String(llmResult.yes_means || "").toLowerCase();
  const reasoning = String(llmResult.reasoning || "").toLowerCase();
  const newsFound = String(llmResult.news_found || "").toLowerCase();
  const selfCheck = String(llmResult.polarity_self_check || "").toUpperCase();
  const text = `${reasoning} ${newsFound}`;

  // 1. Chequeo directo de `yes_means`: si pregunta "continues" pero `yes_means` describe un ataque/ruptura/fin
  if (polarityType === "STATUS_QUO_CONTINUES" && yesMeans) {
    const yesMeansDescribesBreak = /\b(attack\w*|strike\w*|military action|violat\w*|break\w*|collaps\w*|end(?:s|ing)?|fail\w*|breach\w*|war starts|resign\w*|default\w*)\b/i.test(yesMeans);
    const yesMeansDescribesContinuation = /\b(continu\w*|remain\w*|stay\w*|hold\w*|maintain\w*|still|surviv\w*|last\w*|in effect|no\s+(?:\w+\s+){0,2}(?:attack|strike|military|violat|break|disrupt|escalat))\b/i.test(yesMeans);
    if (yesMeansDescribesBreak && !yesMeansDescribesContinuation) {
      return {
        ok: false,
        polarityType,
        reason: `VETO_POLARITY_INVERSION_SUSPECTED (yes_means="${yesMeans.slice(0, 70)}" describe ruptura en pregunta de continuidad)`,
      };
    }
  }

  // 2. Chequeo de discrepancia entre selfCheck explícito y la polaridad de la pregunta
  if (polarityType === "STATUS_QUO_CONTINUES" && selfCheck === "YES_IS_EVENT") {
    return {
      ok: false,
      polarityType,
      reason: "VETO_POLARITY_INVERSION_SUSPECTED (polarity_self_check=YES_IS_EVENT en pregunta STATUS_QUO_CONTINUES)",
    };
  }

  // 3. Heurística forense del bug T-MXVY08T31G0S:
  // Si es continuidad ("ceasefire continues") o negación ("no new mobilization"), pero el LLM pone
  // baseRate <= 0.30 y blindYes <= 0.30 mientras razona que el ataque/evento disruptivo es raro o sin reportes.
  const lowProbAssigned = Number.isFinite(baseRate) && Number.isFinite(blindYes) && baseRate <= 0.32 && blindYes <= 0.32;
  const describesRareDisruption = /\b(rare|unlikely|low (?:base )?rate|no (?:verified|confirmed) reports?|no (?:confirmed )?(?:attack|strike|action|violation)|remains? in effect|holding)\b/i.test(text);
  const mentionsDisruptiveAction = /\b(strike|strikes|attack|attacks|military action|escalation|violation|breach|collapse|break|mobilization|default|shutdown|resign)\b/i.test(text);
  const explicitlyMentionsContinuationRate = /\b(continu\w*\s+(?:rate|prob\w*|odds|chance)\s*(?:is|of|~|around)?\s*(?:[0-2]?\d%|0\.[0-2]))\b/i.test(text);

  if (lowProbAssigned && describesRareDisruption && mentionsDisruptiveAction && !explicitlyMentionsContinuationRate) {
    return {
      ok: false,
      polarityType,
      reason: `VETO_POLARITY_INVERSION_SUSPECTED (Pregunta ${polarityType}: LLM asignó BaseRate=${(baseRate * 100).toFixed(0)}%/BlindYES=${(blindYes * 100).toFixed(0)}% describiendo ruptura rara o sin reportes)`,
    };
  }

  // 4. Si reporta `disruption_or_opposite_prob`, validar que blind_yes_prob sea coherente con (1 - opposite_prob)
  const oppositeProbRaw = llmResult.disruption_or_opposite_prob;
  if (oppositeProbRaw !== null && oppositeProbRaw !== undefined && Number.isFinite(Number(oppositeProbRaw))) {
    let opp = Number(oppositeProbRaw);
    if (opp > 1 && opp <= 100) opp = opp / 100;
    if (opp >= 0 && opp <= 1 && Number.isFinite(blindYes)) {
      const expectedYes = 1 - opp;
      if (Math.abs(blindYes - expectedYes) > 0.20) {
        return {
          ok: false,
          polarityType,
          reason: `VETO_POLARITY_INVERSION_SUSPECTED (blind_yes_prob=${(blindYes * 100).toFixed(0)}% incompatible con 1 - disruption_prob=${(expectedYes * 100).toFixed(0)}%)`,
        };
      }
    }
  }

  return { ok: true, polarityType, reason: null };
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
 * Gate determinista previo al LLM (v5.1.0 — CERO excepciones de comisión alta):
 * - Bloquea mercados de lista negra (cripto, clima, tweets, GPU rental, farándula, modelos IA, deportes sin liga).
 * - Bloquea TODO mercado con comisión > maxFeeRateBps (100 bps = 1% por defecto), aunque haya ballenas u OBI.
 * - Bloquea saltos ya descontados y mercados sin noticias ni flujo de ballenas.
 */
export function evaluatePreLlmGate({
  market,
  prelim,
  newsBundle,
  maxFeeRateBps = getMaxNewsFeeRateBps(),
} = {}) {
  const q = market?.question || "";
  const desc = market?.description || "";
  const junk = getJunkMarketReason(q, desc);
  if (junk) {
    return { skip: true, reason: junk.reason };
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

  if (minFeeBps > maxFeeRateBps) {
    return {
      skip: true,
      reason: `VETO_FEE_TOO_HIGH_V51 (Fee=${minFeeBps}bps > ${maxFeeRateBps}bps máximo para Motor de Noticias — sin excepciones)`,
    };
  }

  const whaleTotal =
    Number(prelim?.tradeFlow?.whaleYesCount || 0) +
    Number(prelim?.tradeFlow?.whaleNoCount || 0);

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
 * Construye los mensajes del LLM de Pronóstico Ciego (Anti-Anchoring + Anti-Inversión de Polaridad).
 * REGLA ESTRICTA DE AUDITORÍA: Ningún precio de mercado (yesP, noP, bestBid, bestAsk, momentum)
 * puede aparecer en este prompt para impedir que el modelo se ancle al consenso actual.
 */
export function buildBlindSuperforecasterMessages({
  market,
  daysLeft,
  newsContext = "",
  todayIso = new Date().toISOString().slice(0, 10),
  strategyVersion = "v5.1.0-multi-alpha",
} = {}) {
  const question = String(market?.question || "").trim();
  const rules = String(market?.description || "Standard Polymarket resolution rules.")
    .replace(/\s+/g, " ")
    .slice(0, 700);
  const daysStr = Number.isFinite(Number(daysLeft)) ? Number(daysLeft).toFixed(1) : "unknown";
  const polarityType = detectQuestionPolarityType(question);

  const polarityAlert =
    polarityType === "STATUS_QUO_CONTINUES"
      ? `\nPOLARITY_CHECK_REQUIRED (STATUS_QUO_CONTINUES): YES means the status quo / ceasefire / arrangement CONTINUES or HOLDS (NO disruption occurs). If a strike/violation/breakdown has probability X (e.g. 10%), then blind_yes_prob MUST be 1 - X (e.g. 0.90), NOT X!`
      : (polarityType === "NEGATED_EVENT"
          ? `\nPOLARITY_CHECK_REQUIRED (NEGATED_EVENT): YES means the event does NOT happen. If the event occurring has probability X (e.g. 15%), then blind_yes_prob MUST be 1 - X (e.g. 0.85), NOT X!`
          : `\nPOLARITY_CHECK: Confirm explicitly what YES and NO resolve to under RESOLUTION_RULES before outputting blind_yes_prob.`);

  return [
    {
      role: "system",
      content: `You are an elite calibrated Superforecaster (${strategyVersion}) applying Philip Tetlock's Reference Class Forecasting.
You are deliberately BLIND to current market prices so you cannot anchor to crowd consensus.
Follow this strict 4-step procedure:
1. POLARITY FIRST: State literally what resolves YES ("yes_means") and what resolves NO ("no_means"). Set polarity_self_check to "YES_IS_CONTINUATION", "YES_IS_NEGATION", or "YES_IS_EVENT". If YES is a continuation/negation, estimate disruption_or_opposite_prob first and verify blind_yes_prob ≈ 1 - disruption_or_opposite_prob.
2. OUTSIDE VIEW (outside_view_base_rate): Estimate the historical base rate (0.02 to 0.98) that YES resolves TRUE for events of this exact class and timeframe.
3. INSIDE VIEW (catalyst_direction & catalyst_strength): Evaluate ONLY the verified timestamped news provided and the literal RESOLUTION_RULES. Distinguish confirmed official actions ("STRONG_CONFIRMED") from rumors/commentary ("WEAK" or "NONE").
4. BLIND CALIBRATED PROBABILITY (blind_yes_prob): Update carefully from the base rate to produce your true probability (0.02 to 0.98) that YES resolves TRUE.
If resolution rules are vague, contradictory, stale, or lack verifiable criteria, set ambiguity_risk="HIGH".
Return ONLY raw valid JSON.`,
    },
    {
      role: "user",
      content: `TODAY: ${todayIso} | TIME_TO_DEADLINE_DAYS: ${daysStr}
QUESTION: "${question}"
RESOLUTION_RULES: "${rules}"${polarityAlert}
VERIFIED_NEWS_CHRONOLOGY:
${String(newsContext || "No verified news.").slice(0, 1500)}

Return JSON with this exact schema:
{"yes_means":"literal YES condition","no_means":"literal NO condition","polarity_self_check":"YES_IS_CONTINUATION"|"YES_IS_NEGATION"|"YES_IS_EVENT","disruption_or_opposite_prob":null|0.00-1.00,"outside_view_base_rate":0.02-0.98,"catalyst_direction":"FAVORS_YES"|"FAVORS_NO"|"NEUTRAL","catalyst_strength":"NONE"|"WEAK"|"MODERATE"|"STRONG_CONFIRMED","blind_yes_prob":0.02-0.98,"confidence":0-100,"ambiguity_risk":"LOW"|"MEDIUM"|"HIGH","news_found":"concise summary of verified catalyst or 'none'","reasoning":"concise superforecasting rationale citing base rate + specific rule/news evidence"}`,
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
 * con defensa en profundidad: fee cap por lado, anti-inversión de polaridad, techo de edge y confianza elevada.
 */
export function evaluateBlindForecastEdge({
  llmResult = {},
  prelim = {},
  market = {},
  refTradeUsdc = 1.5,
  calibrationPsi = 1.0,
  maxFeeRateBps = DEFAULT_MAX_NEWS_FEE_RATE_BPS,
} = {}) {
  const polarityCheck = checkPolarityConsistency(market?.question || "", llmResult);
  const baseRate = clampProb(llmResult.outside_view_base_rate, 0.5);
  const rawBlindYes = clampProb(llmResult.blind_yes_prob, baseRate);
  const strength = String(llmResult.catalyst_strength || "NONE").toUpperCase();
  const direction = String(llmResult.catalyst_direction || "NEUTRAL").toUpperCase();
  const ambiguity = String(llmResult.ambiguity_risk || "MEDIUM").toUpperCase();
  const conf = Math.max(0, Math.min(100, Number(llmResult.confidence) || 0));

  if (!polarityCheck.ok) {
    return {
      action: "SKIP",
      consideredSide: null,
      skipReason: polarityCheck.reason,
      polarityType: polarityCheck.polarityType,
      calibratedYesProb: Number(rawBlindYes.toFixed(4)),
      baseRate,
      conf,
      ambiguity,
      chosen: null,
    };
  }

  // Contracción Bayesiana hacia la tasa base histórica según calidad de evidencia (evita alucinaciones del LLM)
  const insideWeight =
    strength === "STRONG_CONFIRMED" ? 0.85 :
    strength === "MODERATE" ? 0.70 :
    strength === "WEAK" ? 0.50 : 0.30;

  const shrunkYesProb = insideWeight * rawBlindYes + (1 - insideWeight) * baseRate;

  // Ajuste suave de calibración empírica (psi modera extremos; nunca infla por encima de 1.0)
  const psi = Number.isFinite(Number(calibrationPsi)) ? Math.max(0.72, Math.min(1.0, Number(calibrationPsi) / 0.85)) : 1.0;
  const centered = shrunkYesProb - 0.5;
  const calibratedYesProb = Math.max(0.03, Math.min(0.97, 0.5 + centered * psi));
  const calibratedNoProb = 1 - calibratedYesProb;

  const evaluateSide = (side) => {
    const isYes = side === "YES";
    const tradable = isYes ? prelim?.yesTradable : prelim?.noTradable;
    const book = isYes ? prelim?.yesBook : prelim?.noBook;
    if (!tradable || !book?.isValid) return null;

    const feeRateBps = Math.max(0, Number(book.feeRateBps ?? market?.takerBaseFee ?? 0));
    if (feeRateBps > maxFeeRateBps) return null; // Defensa en profundidad: jamás operar lados > maxFeeRateBps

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
    if (execAsk < 0.25 || execAsk > 0.78) return null; // Banda de valor v5.1.0: evita loterías <25¢ y techos >78¢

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
      skipReason: `VETO_FEE_BAND_OR_LIQUIDITY (Fuera de banda [25¢-78¢], fee > ${maxFeeRateBps}bps o profundidad L2 insuficiente)`,
      polarityType: polarityCheck.polarityType,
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

  // Techo de divergencia implausible (detecta errores del modelo, noticias faltantes o polaridad invertida)
  const maxAllowedEdge = strength === "STRONG_CONFIRMED"
    ? MAX_BLIND_EDGE_ABSOLUTE_PCT
    : MAX_BLIND_EDGE_NO_STRONG_PCT;
  if (best.netEdgePct > maxAllowedEdge) {
    vetoes.push(`VETO_IMPLAUSIBLE_BLIND_EDGE (Edge ${best.netEdgePct.toFixed(1)}% > ${maxAllowedEdge.toFixed(1)}% máx con catalizador=${strength}: posible dato faltante o error de lectura)`);
  }

  // Bloqueo contra Smart Money / Ballenas opuestas
  if (best.opposingWhales >= 2 && best.sideWhales === 0) {
    vetoes.push(`VETO_OPPOSING_WHALES (${best.opposingWhales} ballenas institucionales operando en contra)`);
  }
  if (best.obi <= -0.22 && best.sideTape <= -0.10) {
    vetoes.push(`VETO_ADVERSE_ORDERFLOW (WOBI=${best.obi.toFixed(2)}, Cinta=${best.sideTape.toFixed(2)})`);
  }

  // Umbral Asimétrico (Sesgo de Optimismo Retail en Polymarket + confianza elevada v5.1.0):
  if (best.side === "YES") {
    if (conf < MIN_BLIND_CONF_YES) {
      vetoes.push(`Confianza ${conf}% < ${MIN_BLIND_CONF_YES}% mínima para BUY_YES`);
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
    if (conf < MIN_BLIND_CONF_NO) {
      vetoes.push(`Confianza ${conf}% < ${MIN_BLIND_CONF_NO}% mínima para BUY_NO`);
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
      polarityType: polarityCheck.polarityType,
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
    polarityType: polarityCheck.polarityType,
    calibratedYesProb: Number(calibratedYesProb.toFixed(4)),
    baseRate,
    conf,
    ambiguity,
    chosen: best,
  };
}
