import { getEnv, getNumberEnv } from "../env.js";

/**
 * MÓDULO DE FILTRADO, CLASIFICACIÓN Y POLÍTICA DE COMISIONES (v5.1.0-multi-alpha)
 *
 * Fuente única de verdad para:
 * 1. Exclusión 100% determinista de Cripto (sin falsos positivos por mención de colateral USDC).
 * 2. Lista negra escalable de mercados donde RSS + LLM NO tienen ventaja real
 *    (clima exacto, conteo de tweets/posts, alquiler de GPUs, farándula/rumores,
 *    rankings/lanzamientos de modelos IA, y apuestas deportivas no verificadas).
 * 3. Clasificación de categoría consistente (prioriza LEGISLACIÓN/GEOPOLÍTICA real
 *    aunque mencione tecnología/IA, y evita que partidos como "Will New Zealand win?"
 *    o "Spread: Texans (-7.5)" se filtren como OTHER).
 * 4. Política dura de comisiones por categoría (POLITICS/FINANCE <= 100 bps sin excepciones).
 */

export const STRATEGY_ALLOWED_CATEGORIES = ["POLITICS", "FINANCE", "SPORTS"];
export const DEFAULT_MAX_NEWS_FEE_RATE_BPS = 100; // 1.0% máximo para Motor 2 (0% Geopolítica, 1% Política/Macro)
export const DEFAULT_MAX_SPORTS_FEE_RATE_BPS = 500; // 5.0% máximo para Motor 1 (solo con cuotas Sharp No-Vig)

const CRYPTO_EXCLUSION_REGEX =
  /\b(bitcoin|btc|ethereum|eth|ether\b|solana|\bsol\b|xrp|ripple|dogecoin|doge|cardano|\bada\b|\bbnb\b|avalanche|avax|polkadot|chainlink|litecoin|toncoin|sui\b|aptos|pepe\b|shiba|bonk|memecoin|altcoin|cryptocurrency|crypto\b|token\b|defi|nft\b|blockchain|hyperliquid|binance|coinbase|airdrop|\bfdv\b|tether|usdc|usdt|stablecoin|halving|satoshi|vitalik|microstrategy|mstr\b)\b/i;

const JUNK_MARKET_RULES = [
  {
    code: "VETO_WEATHER_MARKET",
    label: "Apuesta meteorológica / temperatura exacta (sin oráculo meteorológico)",
    regex: /\b(highest temperature|lowest temperature|temperature in|rainfall|snowfall|precipitation|weather in|fahrenheit|celsius|hurricane category|wind speed)\b|°\s*[cf]\b/i,
  },
  {
    code: "VETO_SOCIAL_POST_COUNT",
    label: "Conteo de tweets/posts en redes sociales (ruido de alta frecuencia)",
    regex: /\b(tweets?|truth social|x posts?|how many posts?|followers? on)\b|\bpost\s+\d+\s*[-–to]+\s*\d+\b/i,
  },
  {
    code: "VETO_GPU_RENTAL_INDEX",
    label: "Índice de alquiler de GPUs / compute (sin fuente oficial en RSS)",
    regex: /\b(ornn|h100|h200|b200|b300|a100|rental price|gpu rental|compute price)\b/i,
  },
  {
    code: "VETO_GOSSIP_ENTERTAINMENT",
    label: "Farándula, rumores personales o taquilla de entretenimiento",
    regex: /\b(?:(?:love|romantic|extramarital|sex|cheating)\s+affairs?|affairs?\s+(?:be\s+)?reported|\d+\s+(?:[a-z]+\s+){1,3}affairs?|divorce[sd]?|pregnant|engaged to|marry|dating|cheating|box office|opening week(?:end)?|rotten tomatoes|oscars?|grammys?|emmys?|billboard|spotify|netflix|album|gta\s*6|avengers|spider-man|taylor swift|celebrity)\b/i,
  },
  {
    code: "VETO_AI_MODEL_BENCHMARK_OR_RELEASE",
    label: "Ranking o fecha de lanzamiento de modelo IA (noticias obsoletas / rumor interno)",
    regex: /\b(best ai model|chatbot arena|lmarena|lmsys|next claude|claude opus|claude sonnet|gpt-\d|gemini\s*\d|grok\s*\d|deepseek\s*v\d|model hit \d{3,4}|(?:ai model|claude|gpt|gemini|grok|llama|openai|anthropic|deepseek).{0,35}released by)\b/i,
  },
  {
    code: "VETO_SPORTS_SPREAD_OR_PROP",
    label: "Spread, total o prop deportivo (solo se opera 1X2/Moneyline verificado)",
    regex: /\bspread:\s*|\bover\/under\b|\bo\/u\b|\bmoneyline\b|\bhandicap\b|\btotal (?:goals|points|runs|corners|games)\b|\bbtts\b|\bboth teams to score\b|\bplayer props?\b|\banytime scorer\b|\(-?\d+\.5\)|\(\+\d+\.5\)/i,
  },
];

const SPORTS_CATEGORY_REGEX =
  /\b(vs\.?|handicap|spread:|moneyline|o\/u|over\/under|esports|hle|g2|t1|gen\.g|fnatic|nba|nfl|mlb|nhl|ufc|mma|bellator|fifa|uefa|premier league|epl|la liga|laliga|serie a|bundesliga|ligue 1|mls|libertadores|champions league|europa league|real madrid|barcelona|atletico madrid|arsenal|chelsea|liverpool|manchester city|man city|manchester united|man utd|tottenham|aston villa|newcastle|juventus|inter milan|ac milan|napoli|bayern munich|borussia dortmund|dortmund|bayer leverkusen|psg|paris saint[- ]germain|inter miami|lakers|warriors|celtics|knicks|76ers|bucks|nuggets|chiefs|eagles|bills|ravens|49ers|texans|cowboys|packers|lions|bengals|steelers|seahawks|tennis|atp|wta|grand slam|cricket|test match|t20|odi|rugby|formula 1|f1|grand prix|boxing|playoffs|super bowl|world cup|end in a draw|soccer|football match|\bfc\b|\bcf\b)\b/i;

const GENERIC_TEAM_WIN_REGEX = /^will\s+(?:the\s+)?[a-z][a-z\s.'-]{2,32}\s+win(?:\s+on\s+[a-z0-9, ]+|\s+game\s*\d+|\s+match\s*\d+|\s+the\s+(?:match|game|series|test|bout|fight))?\??$/i;

const POLITICS_GEO_REGEX =
  /\b(become law|legislation|bill\b|congress|senate|house of representatives|capitol|white house|executive order|election|president|prime minister|parliament|governor|mayor|vote|ballot|party|democrat|republican|gop|biden|trump|harris|vance|newsom|minister|ceasefire|cease-fire|prisoner exchange|mobilization|ukraine|russia|russian|israel|iran|iranian|gaza|hamas|hezbollah|houthis?|lebanon|china|taiwan|tariff|sanction|nato|drone|missile|airstrike|invasion|military|treaty|embassy|diplomatic|supreme court|doj|department of justice|attorney general|government shutdown|debt ceiling|deport|border|asylum|regime|united nations|european union|\beu\b|politic|geopolitic|bangladesh|hasina|export[- ]control|export licensing)\b/i;

const FINANCE_MACRO_REGEX =
  /\b(fed\b|federal reserve|fomc|powell|ecb|european central bank|boj|bank of japan|bank of england|interest rate|rate cut|rate hike|bps|basis points|cpi|gdp|inflation|recession|s&p|nasdaq|dow jones|earnings|ipo|bond|treasury|yield|oil|wti|brent|gold|silver|forex|unemployment|payroll|central bank|deficit|fiscal)\b/i;

const ENTERTAINMENT_REGEX =
  /\b(oscars?|grammys?|emmys?|golden globe|box office|opening week|movie|film|netflix|disney|spotify|taylor swift|drake|beyonce|gta|album|billboard|celebrity|(?:romantic|extramarital)\s+affairs?|affairs?\s+(?:be\s+)?reported|divorce[sd]?|pregnant)\b/i;

const SCIENCE_TECH_REGEX =
  /\b(openai|anthropic|claude|gpt-\d|chatgpt|gemini|deepseek|llama|llm|agi|ornn|h100|h200|b200|b300|nasa|spacex|starship|fda|vaccine|clinical trial|fusion|quantum|semiconductor|nvidia|apple|microsoft|tesla|chatbot arena)\b/i;

export function getMaxNewsFeeRateBps() {
  return Math.max(0, getNumberEnv("MAX_NEWS_FEE_RATE_BPS", DEFAULT_MAX_NEWS_FEE_RATE_BPS));
}

export function getMaxSportsFeeRateBps() {
  return Math.max(0, getNumberEnv("MAX_SPORTS_FEE_RATE_BPS", DEFAULT_MAX_SPORTS_FEE_RATE_BPS));
}

export function isSportsOracleConfigured() {
  return Boolean(getEnv("ODDS_API_KEY", "").trim());
}

export function isExcludedCryptoMarket(question = "", description = "") {
  const q = String(question || "");
  if (CRYPTO_EXCLUSION_REGEX.test(q)) return true;
  // Permitir mercados políticos/macro cuya descripción estándar solo mencione pago en USDC de Polymarket
  const cleanDesc = String(description || "").replace(/\busdc\b/gi, "");
  return /\b(bitcoin|ethereum|solana|cryptocurrency price|binance|coinbase|token launch|airdrop)\b/i.test(cleanDesc);
}

/**
 * Devuelve null si el mercado pasa la lista negra de calidad, o `{ code, reason }` si debe ser bloqueado.
 */
export function getJunkMarketReason(question = "", description = "") {
  const q = String(question || "").trim();
  const d = String(description || "").trim();

  if (isExcludedCryptoMarket(q, d)) {
    return {
      code: "VETO_CRYPTO_EXCLUDED",
      reason: "VETO_CRYPTO_EXCLUDED (Criptomonedas desactivadas al 100% en v5.1.0)",
    };
  }

  for (const rule of JUNK_MARKET_RULES) {
    if (rule.regex.test(q)) {
      return {
        code: rule.code,
        reason: `${rule.code} (${rule.label})`,
      };
    }
  }

  // Capturar partidos sueltos sin nombre de rival en el título (ej. "Will New Zealand win?")
  if (GENERIC_TEAM_WIN_REGEX.test(q)) {
    return {
      code: "VETO_UNVERIFIED_SPORTS_MATCH",
      reason: "VETO_UNVERIFIED_SPORTS_MATCH (Pregunta deportiva genérica sin rival/liga explícita)",
    };
  }

  return null;
}

/**
 * Clasificador unificado v5.1.0:
 * - Cripto siempre -> CRYPTO
 * - Deportes (incluyendo cricket/spread/win? genérico) -> SPORTS
 * - Entretenimiento/farandula -> ENTERTAINMENT
 * - Legislación / geopolítica (aunque mencione AI/chips, ej. "AI-chip export licensing become law") -> POLITICS
 * - Macro / bancos centrales -> FINANCE
 * - Clima / tweets / GPUs / modelos IA -> OTHER o SCIENCE (ambos bloqueados en v5.1.0)
 */
export function detectMarketCategory(question = "", description = "") {
  const q = String(question || "");
  const d = String(description || "");
  const combined = `${q} ${d.slice(0, 260)}`;

  if (isExcludedCryptoMarket(q, d)) return "CRYPTO";
  if (SPORTS_CATEGORY_REGEX.test(q) || GENERIC_TEAM_WIN_REGEX.test(q)) return "SPORTS";
  if (/\b(cricket|test match|t20|odi|rugby|inning|wickets?|batsman|bowler|touchdown|quarterback|goalscorer|penalty shootout|extra time)\b/i.test(combined)) {
    return "SPORTS";
  }
  if (ENTERTAINMENT_REGEX.test(q)) return "ENTERTAINMENT";
  if (POLITICS_GEO_REGEX.test(q)) return "POLITICS";
  if (FINANCE_MACRO_REGEX.test(q)) return "FINANCE";
  if (SCIENCE_TECH_REGEX.test(q)) return "SCIENCE";
  return "OTHER";
}

/**
 * Política dura de comisiones por categoría (sin excepciones para ballenas u OBI en noticias).
 */
export function isFeeAllowedForCategory(category, feeRateBps, {
  maxNewsFeeRateBps = getMaxNewsFeeRateBps(),
  maxSportsFeeRateBps = getMaxSportsFeeRateBps(),
} = {}) {
  const fee = Math.max(0, Number(feeRateBps) || 0);
  const cat = String(category || "").toUpperCase();
  if (cat === "SPORTS") {
    return fee <= maxSportsFeeRateBps;
  }
  if (cat === "POLITICS" || cat === "FINANCE") {
    return fee <= maxNewsFeeRateBps;
  }
  return false;
}
