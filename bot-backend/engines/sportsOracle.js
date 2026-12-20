import { getEnv, getNumberEnv } from "../env.js";

/**
 * MOTOR 1 (v5.0.0-multi-alpha): SHARP / CONSENSUS NO-VIG SPORTS ORACLE
 *
 * Principios de ingeniería:
 * 1. CERO datos inventados: si no existe API key configurada o no hay match exacto
 *    con un partido pre-match real (>= 2h antes del inicio), retorna SKIP determinista.
 *    Jamás se permite que un LLM "adivine" un resultado deportivo sin cuotas reales.
 * 2. Eliminación matemática del margen de la casa (Power Method De-Vig con respaldo
 *    proporcional) tanto para mercados 2-way (NBA/NFL/NHL/MMA/Tenis) como 3-way 1X2 (Fútbol).
 * 3. Ponderación por calidad de libro: casas sharp / exchanges (Pinnacle, Betfair Exchange,
 *    Matchbook, Marathonbet) pesan 3.0x frente a 1.0x de casas comerciales europeas/UK.
 * 4. Protección estricta de cuota gratuita (500 créditos/mes en The Odds API):
 *    caché perezoso (lazy) de 6 horas por liga — solo consulta la liga que realmente
 *    aparece entre los candidatos filtrados del CLOB.
 * 5. Guardia de reglas de fútbol: las cuotas h2h 1X2 aplican a 90 minutos reglamentarios.
 *    Si el contrato de Polymarket pregunta por "advance / qualify / win the trophy / lift the cup"
 *    (incluye prórroga o penales), veta automáticamente para evitar desajuste estructural.
 */

const ODDS_API_BASE = "https://api.the-odds-api.com/v4/sports";
const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 horas por liga (~90-120 créditos/mes)
const MIN_PREMATCH_HOURS = 2.0;
const MAX_PREMATCH_HOURS = 168.0; // 7 días

const SHARP_BOOK_KEYS = new Set([
  "pinnacle",
  "betfair_ex_eu",
  "betfair_ex_uk",
  "matchbook",
  "marathonbet",
  "smarkets",
  "lowvig",
]);

const TEAM_ALIASES = new Map([
  ["man city", "manchester city"],
  ["man utd", "manchester united"],
  ["man united", "manchester united"],
  ["spurs", "tottenham hotspur"],
  ["tottenham", "tottenham hotspur"],
  ["wolves", "wolverhampton wanderers"],
  ["wolverhampton", "wolverhampton wanderers"],
  ["brighton", "brighton and hove albion"],
  ["newcastle", "newcastle united"],
  ["west ham", "west ham united"],
  ["nottm forest", "nottingham forest"],
  ["psg", "paris saint germain"],
  ["paris sg", "paris saint germain"],
  ["inter", "inter milan"],
  ["internazionale", "inter milan"],
  ["ac milan", "milan"],
  ["atletico", "atletico madrid"],
  ["atletico de madrid", "atletico madrid"],
  ["athletic bilbao", "athletic club"],
  ["barca", "barcelona"],
  ["fc barcelona", "barcelona"],
  ["real sociedad", "real sociedad"],
  ["bayern", "bayern munich"],
  ["bayern munchen", "bayern munich"],
  ["dortmund", "borussia dortmund"],
  ["bvb", "borussia dortmund"],
  ["leverkusen", "bayer leverkusen"],
  ["rb leipzig", "leipzig"],
  ["ny knicks", "new york knicks"],
  ["knicks", "new york knicks"],
  ["lakers", "los angeles lakers"],
  ["la lakers", "los angeles lakers"],
  ["clippers", "los angeles clippers"],
  ["warriors", "golden state warriors"],
  ["celtics", "boston celtics"],
  ["76ers", "philadelphia 76ers"],
  ["sixers", "philadelphia 76ers"],
]);

const LEAGUE_RULES = [
  { key: "soccer_uefa_champs_league", isSoccer: true, regex: /\b(champions league|ucl)\b/i },
  { key: "soccer_uefa_europa_league", isSoccer: true, regex: /\b(europa league|uel)\b/i },
  { key: "soccer_epl", isSoccer: true, regex: /\b(premier league|epl|arsenal|chelsea|liverpool|manchester city|man city|manchester united|man utd|tottenham|aston villa|newcastle|everton|fulham|brighton|west ham|bournemouth|brentford|crystal palace|nottingham forest|wolves)\b/i },
  { key: "soccer_spain_la_liga", isSoccer: true, regex: /\b(la liga|laliga|real madrid|barcelona|atletico madrid|sevilla|villarreal|real betis|real sociedad|athletic club|athletic bilbao|valencia|girona|celta|osasuna)\b/i },
  { key: "soccer_italy_serie_a", isSoccer: true, regex: /\b(serie a|juventus|inter milan|internazionale|ac milan|napoli|roma|as roma|lazio|atalanta|fiorentina|bologna|torino)\b/i },
  { key: "soccer_germany_bundesliga", isSoccer: true, regex: /\b(bundesliga|bayern munich|borussia dortmund|dortmund|bayer leverkusen|leverkusen|rb leipzig|stuttgart|eintracht frankfurt|wolfsburg)\b/i },
  { key: "soccer_france_ligue_one", isSoccer: true, regex: /\b(ligue 1|paris saint[- ]germain|psg|marseille|lyon|monaco|lille|nice|lens)\b/i },
  { key: "soccer_usa_mls", isSoccer: true, regex: /\b(mls|inter miami|la galaxy|lafc|seattle sounders|columbus crew|fc cincinnati)\b/i },
  { key: "soccer_conmebol_copa_libertadores", isSoccer: true, regex: /\b(libertadores|flamengo|palmeiras|boca juniors|river plate)\b/i },
  { key: "basketball_nba", isSoccer: false, regex: /\b(nba|lakers|warriors|celtics|knicks|76ers|bucks|nuggets|suns|mavericks|thunder|cavaliers|timberwolves|heat|bulls|nets|clippers|rockets|spurs|grizzlies|pacers|magic|hawks|kings|pelicans|raptors)\b/i },
  { key: "americanfootball_nfl", isSoccer: false, regex: /\b(nfl|chiefs|eagles|bills|ravens|49ers|lions|cowboys|packers|bengals|texans|dolphins|jets|steelers|chargers|rams|seahawks|vikings|commanders|broncos|falcons|bears|saints|buccaneers)\b/i },
  { key: "icehockey_nhl", isSoccer: false, regex: /\b(nhl|oilers|panthers|rangers|maple leafs|bruins|avalanche|stars|hurricanes|golden knights|devils|penguins|capitals|canucks|jets|flames|lightning)\b/i },
  { key: "mma_mixed_martial_arts", isSoccer: false, regex: /\b(ufc|mma|bellator)\b/i },
];

const leagueOddsCache = new Map();

export function clearSportsOddsCache() {
  leagueOddsCache.clear();
}

export function normalizeTeamName(raw = "") {
  let s = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[.'’"`]/g, "")
    .replace(/[-_/]/g, " ")
    .replace(/\b(fc|cf|afc|sc|ac|as|ssc|cd|ud|rcd|fk|sk|sv|vfb|tsg|1)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (TEAM_ALIASES.has(s)) {
    s = TEAM_ALIASES.get(s);
  }
  return s;
}

export function inferSportLeagueFromQuestion(question = "", description = "") {
  const combined = `${question || ""} ${description || ""}`;
  for (const rule of LEAGUE_RULES) {
    if (rule.regex.test(combined)) {
      return { sportKey: rule.key, isSoccer: rule.isSoccer };
    }
  }
  if (/\b(draw|nil|clean sheet|90 minutes|stoppage time|soccer|football match|fc\b|cf\b)\b/i.test(combined)) {
    return { sportKey: "soccer_epl", isSoccer: true };
  }
  return null;
}

/**
 * Power Method De-Vig: encuentra el exponente k >= 1 tal que sum((1 / odds_i)^k) = 1.
 * Corrige matemáticamente el sesgo favorito-longshot del margen de las casas de apuestas.
 * Si no converge o alguna cuota es inválida, cae de forma segura a normalización proporcional.
 */
export function computeNoVigProbabilities(decimalOddsMap = {}) {
  const entries = Object.entries(decimalOddsMap).filter(
    ([, odd]) => Number.isFinite(Number(odd)) && Number(odd) > 1.001
  );
  if (entries.length < 2) return null;

  const implied = entries.map(([key, odd]) => [key, 1 / Number(odd)]);
  const overround = implied.reduce((acc, [, p]) => acc + p, 0);
  if (!Number.isFinite(overround) || overround <= 0.96 || overround > 1.30) {
    return null; // Libro corrupto o incompleto
  }

  // Bisección para Power Method: f(k) = sum(p_i^k) - 1 = 0
  let lo = 0.5;
  let hi = 4.0;
  let k = 1.0;
  for (let iter = 0; iter < 40; iter++) {
    const mid = (lo + hi) / 2;
    const sumPow = implied.reduce((acc, [, p]) => acc + Math.pow(p, mid), 0);
    if (Math.abs(sumPow - 1.0) < 1e-7) {
      k = mid;
      break;
    }
    if (sumPow > 1.0) {
      lo = mid; // Como 0 < p < 1, subir exponente reduce p^k
    } else {
      hi = mid;
    }
    k = mid;
  }

  const rawFair = implied.map(([key, p]) => [key, Math.pow(p, k)]);
  const fairSum = rawFair.reduce((acc, [, p]) => acc + p, 0);

  const probabilities = {};
  for (const [key, p] of rawFair) {
    const normP = fairSum > 0 ? p / fairSum : (1 / entries.length);
    probabilities[key] = Number(normP.toFixed(6));
  }

  return {
    probabilities,
    overround: Number(overround.toFixed(4)),
    vigPct: Number(((overround - 1) * 100).toFixed(2)),
    powerExponent: Number(k.toFixed(4)),
  };
}

/**
 * Agrega múltiples bookmakers de un partido h2h, eliminando el vig libro por libro
 * y ponderando 3.0x a casas sharp (Pinnacle, Betfair Exchange, Matchbook).
 */
export function aggregateFixtureSharpConsensus(fixture, isSoccer = false) {
  if (!fixture || !Array.isArray(fixture.bookmakers) || fixture.bookmakers.length === 0) {
    return null;
  }

  const homeNorm = normalizeTeamName(fixture.home_team);
  const awayNorm = normalizeTeamName(fixture.away_team);
  if (!homeNorm || !awayNorm) return null;

  let totalWeight = 0;
  let weightedHome = 0;
  let weightedAway = 0;
  let weightedDraw = 0;
  let sharpCount = 0;
  let bookCount = 0;
  const usedBooks = [];

  for (const bm of fixture.bookmakers) {
    const bmKey = String(bm?.key || "").toLowerCase();
    const h2h = Array.isArray(bm?.markets)
      ? bm.markets.find(mkt => mkt?.key === "h2h" && Array.isArray(mkt.outcomes))
      : null;
    if (!h2h) continue;

    let homeOdd = null;
    let awayOdd = null;
    let drawOdd = null;

    for (const out of h2h.outcomes) {
      const outName = String(out?.name || "").trim();
      const price = Number(out?.price);
      if (!Number.isFinite(price) || price <= 1.001) continue;

      if (/^draw$|^tie$|^empate$/i.test(outName)) {
        drawOdd = price;
      } else {
        const outNorm = normalizeTeamName(outName);
        if (outNorm === homeNorm) homeOdd = price;
        else if (outNorm === awayNorm) awayOdd = price;
      }
    }

    if (!homeOdd || !awayOdd) continue;
    if (isSoccer && !drawOdd) continue; // En fútbol 1X2 es obligatorio el empate para no inflar probabilidades

    const oddsMap = isSoccer
      ? { home: homeOdd, draw: drawOdd, away: awayOdd }
      : { home: homeOdd, away: awayOdd };

    const deVigged = computeNoVigProbabilities(oddsMap);
    if (!deVigged) continue;

    const isSharp = SHARP_BOOK_KEYS.has(bmKey);
    const weight = isSharp ? 3.0 : 1.0;

    weightedHome += deVigged.probabilities.home * weight;
    weightedAway += deVigged.probabilities.away * weight;
    if (isSoccer) {
      weightedDraw += (deVigged.probabilities.draw || 0) * weight;
    }
    totalWeight += weight;
    bookCount += 1;
    if (isSharp) sharpCount += 1;
    usedBooks.push(bmKey);
  }

  if (bookCount === 0 || totalWeight <= 0) return null;
  // Si no hay ninguna casa sharp, exigir al menos 3 casas comerciales para consenso confiable
  if (sharpCount === 0 && bookCount < 3) return null;

  const fairHome = weightedHome / totalWeight;
  const fairAway = weightedAway / totalWeight;
  const fairDraw = isSoccer ? (weightedDraw / totalWeight) : 0;
  const normSum = fairHome + fairAway + fairDraw;

  return {
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    homeNorm,
    awayNorm,
    commenceTime: fixture.commence_time,
    fairHomeProb: Number((fairHome / normSum).toFixed(4)),
    fairAwayProb: Number((fairAway / normSum).toFixed(4)),
    fairDrawProb: isSoccer ? Number((fairDraw / normSum).toFixed(4)) : null,
    bookCount,
    sharpCount,
    hasPinnacle: usedBooks.includes("pinnacle"),
    usedBooks,
  };
}

/**
 * Detecta si la pregunta de fútbol en Polymarket tiene riesgo de prórroga/penales/clasificación
 * incompatible con cuotas 1X2 de 90 minutos.
 */
export function hasSoccerResolutionRuleMismatch(question = "", description = "") {
  const q = String(question || "");
  const d = String(description || "");
  if (/\b(advance|qualify|win the trophy|lift the trophy|win the cup|win the title|win the tournament|win the champions league|win the premier league|win la liga|champion\b|relegated|top 4)\b/i.test(q)) {
    return {
      mismatch: true,
      reason: "VETO_SOCCER_OUTRIGHT_OR_ADVANCE (Contrato de clasificación/campeón no comparable con cuota 1X2 de 90 min)",
    };
  }
  if (/\b(including extra time|extra time and penalties count|includes overtime and penalty)\b/i.test(d)) {
    return {
      mismatch: true,
      reason: "VETO_SOCCER_90M_RULE_MISMATCH (Reglas incluyen prórroga/penales contra cuota 1X2 de 90 min)",
    };
  }
  return { mismatch: false, reason: null };
}

function teamMatchesText(teamNorm, textNorm) {
  if (!teamNorm || teamNorm.length < 3) return false;
  const escaped = teamNorm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b${escaped}\\b`, "i").test(textNorm)) return true;
  // Permitir match por token distintivo largo (>= 6 letras, ej. "arsenal", "liverpool", "juventus")
  const genericTokens = new Set(["united", "city", "real", "athletic", "atletico", "sporting", "dynamo", "olympique", "borussia", "los", "angeles", "new", "york"]);
  const tokens = teamNorm.split(" ").filter(t => t.length >= 6 && !genericTokens.has(t));
  if (tokens.length === 1 && new RegExp(`\\b${tokens[0]}\\b`, "i").test(textNorm)) {
    return true;
  }
  return false;
}

/**
 * Empareja un contrato binario de Polymarket ("Will Arsenal win on...?", "Will Arsenal vs Chelsea end in a draw?")
 * con la lista de partidos de la liga y devuelve la probabilidad justa de YES (`mathYesProb`).
 */
export function matchPolymarketToSportsFixture({
  question = "",
  description = "",
  endDate = null,
  fixtures = [],
  isSoccer = false,
  nowMs = Date.now(),
} = {}) {
  if (!question || !Array.isArray(fixtures) || fixtures.length === 0) {
    return { matched: false, skipReason: "VETO_SPORTS_NO_SHARP_ODDS_MATCH (Sin partidos disponibles en caché de cuotas)" };
  }

  if (isSoccer) {
    const ruleCheck = hasSoccerResolutionRuleMismatch(question, description);
    if (ruleCheck.mismatch) {
      return { matched: false, skipReason: ruleCheck.reason };
    }
  }

  const qNorm = normalizeTeamName(question);
  const fullNorm = normalizeTeamName(`${question} ${description}`);
  const isDrawQuestion = /\b(draw|tie|end in a draw)\b/i.test(question);

  // Rechazar mercados de props/totales/handicap ("over 2.5 goals", "both teams to score", "spread", "scorer")
  if (/\b(over|under|total goals|btts|both teams to score|handicap|spread|score a goal|hat[- ]trick|yellow card|red card|corners)\b/i.test(question)) {
    return { matched: false, skipReason: "VETO_SPORTS_UNSUPPORTED_PROP (Solo se opera resultado directo 1X2 / Moneyline verificado)" };
  }

  const marketEndMs = endDate ? new Date(endDate).getTime() : NaN;

  for (const rawFix of fixtures) {
    const commenceMs = rawFix?.commence_time ? new Date(rawFix.commence_time).getTime() : NaN;
    if (!Number.isFinite(commenceMs)) continue;

    const hoursToKickoff = (commenceMs - nowMs) / 3_600_000;
    // Regla dura: PROHIBIDO in-play (< 2.0h antes del inicio) o partidos lejanos (> 7d)
    if (hoursToKickoff < MIN_PREMATCH_HOURS) continue;
    if (hoursToKickoff > MAX_PREMATCH_HOURS) continue;

    // Si Polymarket reporta fecha de cierre, el inicio del partido no puede diferir más de 48h
    if (Number.isFinite(marketEndMs) && Math.abs(marketEndMs - commenceMs) > 48 * 3_600_000) {
      continue;
    }

    const consensus = aggregateFixtureSharpConsensus(rawFix, isSoccer);
    if (!consensus) continue;

    const homeInFull = teamMatchesText(consensus.homeNorm, fullNorm);
    const awayInFull = teamMatchesText(consensus.awayNorm, fullNorm);
    const homeInQ = teamMatchesText(consensus.homeNorm, qNorm);
    const awayInQ = teamMatchesText(consensus.awayNorm, qNorm);

    // Exigimos que AMBOS equipos aparezcan en pregunta+descripción para evitar falsos positivos con otro partido futuro del mismo club
    if (!homeInFull || !awayInFull) continue;

    let targetOutcome = null;
    let fairYesProb = null;

    if (isDrawQuestion) {
      if (!isSoccer || !Number.isFinite(consensus.fairDrawProb)) {
        return { matched: false, skipReason: "VETO_SPORTS_DRAW_WITHOUT_3WAY_ODDS" };
      }
      targetOutcome = "DRAW";
      fairYesProb = consensus.fairDrawProb;
    } else if (homeInQ && !awayInQ) {
      targetOutcome = "HOME_WIN";
      fairYesProb = consensus.fairHomeProb;
    } else if (awayInQ && !homeInQ) {
      targetOutcome = "AWAY_WIN";
      fairYesProb = consensus.fairAwayProb;
    } else {
      // Ambos equipos están en la pregunta (ej. "Will Arsenal beat Chelsea?" o "Arsenal vs Chelsea: Will Arsenal win?")
      const beatMatch = qNorm.match(/will\s+([a-z0-9\s]+?)\s+(?:win|beat|defeat)\b/i);
      if (beatMatch && beatMatch[1]) {
        const subj = normalizeTeamName(beatMatch[1]);
        if (teamMatchesText(consensus.homeNorm, subj)) {
          targetOutcome = "HOME_WIN";
          fairYesProb = consensus.fairHomeProb;
        } else if (teamMatchesText(consensus.awayNorm, subj)) {
          targetOutcome = "AWAY_WIN";
          fairYesProb = consensus.fairAwayProb;
        }
      }
    }

    if (!targetOutcome || !Number.isFinite(fairYesProb)) continue;

    return {
      matched: true,
      targetOutcome,
      mathYesProb: fairYesProb,
      mathNoProb: Number((1 - fairYesProb).toFixed(4)),
      hoursToKickoff: Number(hoursToKickoff.toFixed(2)),
      consensus,
      summary: `${consensus.homeTeam} vs ${consensus.awayTeam} (inicia en ${hoursToKickoff.toFixed(1)}h) | SharpNoVig(${targetOutcome})=${(fairYesProb * 100).toFixed(1)}% [Books=${consensus.bookCount}, Sharp=${consensus.sharpCount}${consensus.hasPinnacle ? ", Pinnacle=YES" : ""}]`,
    };
  }

  return {
    matched: false,
    skipReason: "VETO_SPORTS_NO_PREMATCH_FIXTURE_MATCH (Sin partido pre-match >=2h con ambos equipos verificados)",
  };
}

export async function fetchLeagueOddsCached(sportKey, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const apiKey = getEnv("ODDS_API_KEY", "").trim();
  if (!apiKey) {
    return {
      ok: false,
      fixtures: [],
      reason: "VETO_SPORTS_ODDS_API_NOT_CONFIGURED (Configura ODDS_API_KEY gratuita para activar el oráculo deportivo No-Vig)",
    };
  }

  const ttlMs = Math.max(30 * 60_000, getNumberEnv("SPORTS_ODDS_CACHE_TTL_MS", DEFAULT_CACHE_TTL_MS));
  const cached = leagueOddsCache.get(sportKey);
  if (cached && (nowMs - cached.ts) < ttlMs) {
    return { ok: true, fixtures: cached.fixtures, fromCache: true };
  }

  const url = `${ODDS_API_BASE}/${encodeURIComponent(sportKey)}/odds?apiKey=${encodeURIComponent(apiKey)}&regions=eu,uk&markets=h2h&oddsFormat=decimal`;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return {
        ok: false,
        fixtures: cached ? cached.fixtures : [],
        reason: `VETO_SPORTS_ODDS_API_HTTP_${res.status}`,
      };
    }
    const data = await res.json();
    const fixtures = Array.isArray(data) ? data : [];
    leagueOddsCache.set(sportKey, { ts: nowMs, fixtures });
    return { ok: true, fixtures, fromCache: false };
  } catch (err) {
    return {
      ok: false,
      fixtures: cached ? cached.fixtures : [],
      reason: `VETO_SPORTS_ODDS_API_ERROR (${err.message})`,
    };
  }
}

export async function evaluateSportsMarket({
  market,
  prelim,
  fetchImpl = fetch,
  nowMs = Date.now(),
} = {}) {
  const question = market?.question || "";
  const description = market?.description || "";
  const leagueInfo = inferSportLeagueFromQuestion(question, description);

  if (!leagueInfo) {
    return {
      matched: false,
      skipReason: "VETO_SPORTS_LEAGUE_NOT_SUPPORTED (Liga o deporte fuera del universo líquido verificado)",
    };
  }

  const feed = await fetchLeagueOddsCached(leagueInfo.sportKey, { fetchImpl, nowMs });
  if (!feed.ok && (!feed.fixtures || feed.fixtures.length === 0)) {
    return {
      matched: false,
      skipReason: feed.reason,
    };
  }

  return matchPolymarketToSportsFixture({
    question,
    description,
    endDate: market?.endDate || market?.endDateIso || null,
    fixtures: feed.fixtures,
    isSoccer: leagueInfo.isSoccer,
    nowMs,
  });
}
