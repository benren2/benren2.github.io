const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_BODY_BYTES = 8000;
const MAX_PREFERENCE_LENGTH = 4000;

const WEIGHT_RANGES = {
  accuracy: [10, 20],
  accuracy_variation: [0, 0.05],
  desired_accuracy: [0.85, 1],
  forcedness: [-2, 2],
  capture: [-2, 2],
  check: [-2, 2],
  aggressiveness: [-2, 2],
  move_left: [-2, 2],
  move_right: [-2, 2],
  brilliant: [-2, 5],
  center_control: [-2, 2],
  castling: [-2, 2],
  piece_pawn: [-2, 2],
  piece_knight: [-2, 2],
  piece_bishop: [-2, 2],
  piece_rook: [-2, 2],
  piece_queen: [-2, 2],
  piece_king: [-2, 2],
  king_pressure: [-2, 2],
  opponent_replies: [-2, 2],
  sacrifice: [-2, 2],
  ...Object.fromEntries("abcdefgh".split("").map(file => [`file_${file}`, [-2, 2]])),
  ...Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`rank_${index + 1}`, [-2, 2]]))
};

const DEFAULT_WEIGHTS = Object.fromEntries(Object.keys(WEIGHT_RANGES).map(key => [
  key,
  { accuracy: 20, accuracy_variation: 0.025, desired_accuracy: 0.98 }[key] ?? 0
]));

const SYSTEM_PROMPT = `Generate chess-bot weight changes that match the user's style request. The user message includes the current opening and endgame profiles; treat them as defaults. Change only weights that the requested style calls for. Omitted weights keep their current values.

Return exactly one JSON object. It must include an "opening" string. Include "start" and/or "end" objects only when changing weights; each may contain only the weights to change, and omitted profiles or weights stay unchanged. "opening" must be exactly one name from the known opening list in the user message when the user asks for an opening; otherwise use the current opening name unchanged. Use only supported keys and finite numeric values within their ranges. Unknown keys will be ignored. Do not ask follow-up questions. If the style request is vague or conflicting, make only relevant, reasonable adjustments. Output JSON only, with no markdown or extra text.

Weight meanings: accuracy favors preserving Stockfish's estimated win chance; accuracy_variation adds randomness; desired_accuracy sets a target; forcedness favors moves with a clear lead over the next alternative; capture and check favor those actions; aggressiveness combines captures, checks, advances, and rook activity; move_left and move_right refer to the user's board view; brilliant favors moves matching the bot's heuristic; center_control favors attacks on the four center squares; castling favors castling; piece_pawn, piece_knight, piece_bishop, piece_rook, piece_queen, and piece_king favor moving those piece types; king_pressure favors attacks near the opposing king; opponent_replies favors leaving fewer legal replies; sacrifice favors material sacrifices.

Weight ranges:
${Object.entries(WEIGHT_RANGES).map(([key, [minimum, maximum]]) => `- ${key}: ${minimum} to ${maximum}`).join("\n")}

Positional weights affect the destination square: file_a through file_h are columns a-h; rank_1 through rank_8 are rows 1-8. A positive value favors a move to that file or rank; a negative value discourages it. For compatibility, "rank a" through "rank h" are aliases for file_a through file_h.`;

const jsonHeaders = { "Content-Type": "application/json; charset=utf-8" };

function response(body, status, corsHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...jsonHeaders, ...corsHeaders }
  });
}

function corsHeadersFor(origin, env) {
  const allowedOrigins = (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  if (!origin || !allowedOrigins.includes(origin)) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function defaultProfiles() {
  return {
    start: { ...DEFAULT_WEIGHTS },
    end: { ...DEFAULT_WEIGHTS }
  };
}

function validateCurrentProfiles(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Current weights must contain start and end profiles.");
  }
  const profileNames = Object.keys(value);
  if (profileNames.length !== 2 || !profileNames.includes("start") || !profileNames.includes("end")) {
    throw new Error('Current weights must contain exactly "start" and "end" profiles.');
  }

  const profiles = {};
  for (const profileName of profileNames) {
    const profile = value[profileName];
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      throw new Error(`Current ${profileName} weights must be an object.`);
    }
    const profileKeys = Object.keys(profile);
    const expectedKeys = Object.keys(WEIGHT_RANGES);
    if (profileKeys.length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(profile, key))) {
      throw new Error(`Current ${profileName} weights must include every supported key.`);
    }
    profiles[profileName] = {};
    for (const [key, [minimum, maximum]] of Object.entries(WEIGHT_RANGES)) {
      const weight = profile[key];
      if (typeof weight !== "number" || !Number.isFinite(weight) || weight < minimum || weight > maximum) {
        throw new Error(`Current ${profileName}.${key} must be a number from ${minimum} to ${maximum}.`);
      }
      profiles[profileName][key] = weight;
    }
  }
  return profiles;
}

function normalizeWeightKey(key) {
  if (Object.hasOwn(WEIGHT_RANGES, key)) return key;
  const match = /^(file|rank)[ _-]+([a-h1-8])$/i.exec(key.trim());
  if (!match) return null;
  const [, axis, coordinate] = match;
  if (/^[a-h]$/i.test(coordinate)) return `file_${coordinate.toLowerCase()}`;
  return axis.toLowerCase() === "rank" ? `rank_${coordinate}` : null;
}

function validateProfiles(weights, currentWeights) {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) {
    throw new Error("The model response must be a JSON object.");
  }

  const profiles = {
    start: { ...currentWeights.start },
    end: { ...currentWeights.end }
  };
  let ignoredCount = 0;
  let changedCount = 0;

  for (const [profileName, profile] of Object.entries(weights)) {
    if (profileName === "opening") continue;
    if (profileName !== "start" && profileName !== "end") {
      ignoredCount++;
      continue;
    }
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      ignoredCount++;
      continue;
    }
    const seenKeys = new Set();
    for (const [rawKey, value] of Object.entries(profile)) {
      const key = normalizeWeightKey(rawKey);
      if (!key || seenKeys.has(key)) {
        ignoredCount++;
        continue;
      }
      seenKeys.add(key);
      const [minimum, maximum] = WEIGHT_RANGES[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
        ignoredCount++;
        continue;
      }
      if (profiles[profileName][key] !== value) changedCount++;
      profiles[profileName][key] = value;
    }
  }

  return { weights: profiles, ignoredCount, changedCount };
}

function normalizeOpening(value, currentOpening) {
  if (typeof value !== "string") {
    return { opening: currentOpening, ignoredCount: value === undefined ? 0 : 1 };
  }
  const opening = value.trim();
  if (!opening) return { opening: "", ignoredCount: 0 };
  if (/^(none|no opening|none selected)$/i.test(opening)) return { opening: "", ignoredCount: 0 };
  if (opening.length > 80) return { opening: currentOpening, ignoredCount: 1 };
  return { opening, ignoredCount: 0 };
}

function parseModelJson(content) {
  try {
    const parsed = JSON.parse(content.trim());
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    // The model may wrap its JSON in a sentence or a code fence.
  }

  for (let start = 0; start < content.length; start++) {
    if (content[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < content.length; index++) {
      const character = content[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === "{") depth++;
      else if (character === "}" && --depth === 0) {
        try {
          const parsed = JSON.parse(content.slice(start, index + 1));
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
        } catch {
          break;
        }
      }
    }
  }
  throw new Error("The model response did not contain a valid JSON object.");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = corsHeadersFor(request.headers.get("Origin"), env);
    if (!corsHeaders) return response({ error: "Origin is not allowed." }, 403);
    if (url.pathname !== "/generate-weights") return response({ error: "Not found." }, 404, corsHeaders);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== "POST") {
      return response({ error: "Use POST to generate weights." }, 405, {
        ...corsHeaders,
        "Allow": "POST, OPTIONS"
      });
    }
    if (!env.AI_RATE_LIMITER) {
      return response({ error: "The Worker rate limiter is not configured." }, 503, corsHeaders);
    }
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const { success } = await env.AI_RATE_LIMITER.limit({ key: ip });
    if (!success) return response({ error: "Rate limit reached. Try again in a minute." }, 429, corsHeaders);
    if (!env.GROQ_API_KEY) return response({ error: "The Groq API key is not configured in Cloudflare." }, 503, corsHeaders);
    if (!env.GROQ_MODEL) return response({ error: "Set GROQ_MODEL to a model available in your Groq account." }, 503, corsHeaders);

    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > MAX_BODY_BYTES) return response({ error: "Request is too large." }, 413, corsHeaders);
    const rawBody = await request.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
      return response({ error: "Request is too large." }, 413, corsHeaders);
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return response({ error: "Request body must be valid JSON." }, 400, corsHeaders);
    }
    const preference = payload && typeof payload.preference === "string"
      ? payload.preference.trim()
      : "";
    if (!preference || preference.length > MAX_PREFERENCE_LENGTH) {
      return response({ error: `Provide a preference between 1 and ${MAX_PREFERENCE_LENGTH} characters.` }, 400, corsHeaders);
    }
    let currentWeights;
    try {
      currentWeights = payload.currentWeights === undefined
        ? defaultProfiles()
        : validateCurrentProfiles(payload.currentWeights);
    } catch (error) {
      return response({
        error: error instanceof Error ? error.message : "Current weights are invalid."
      }, 400, corsHeaders);
    }
    const openingNames = Array.isArray(payload.openingNames)
      ? [...new Set(payload.openingNames.filter(name => typeof name === "string" && name.trim()).map(name => name.trim()).slice(0, 100))]
      : [];
    if (openingNames.some(name => name.length > 80)) {
      return response({ error: "Opening names must be 80 characters or fewer." }, 400, corsHeaders);
    }
    const currentOpening = typeof payload.currentOpening === "string"
      ? payload.currentOpening.trim().slice(0, 80)
      : "";

    let groqResponse;
    try {
      groqResponse = await fetch(GROQ_API_URL, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: env.GROQ_MODEL,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            {
              role: "user",
              content: `Playing-style request:\n${preference}\n\nKnown opening names:\n${openingNames.join(", ")}\n\nCurrent opening preference (keep this if the user did not ask to change openings):\n${currentOpening || "(none)"}\n\nCurrent opening and endgame weights (use as defaults):\n${JSON.stringify(currentWeights, null, 2)}\n\nOnly change weights relevant to the request. Omitted values must remain unchanged.`
            }
          ],
          temperature: 0.2,
          max_completion_tokens: 1800
        })
      });
    } catch {
      return response({ error: "Could not connect to Groq. Check the Worker network and try again." }, 502, corsHeaders);
    }

    const groqBody = await groqResponse.json().catch(() => null);
    if (!groqResponse.ok) {
      return response({
        error: `Groq returned HTTP ${groqResponse.status}. Check the configured model, API key, and account quota.`
      }, 502, corsHeaders);
    }
    const content = groqBody?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      return response({ error: "Groq returned no text content." }, 502, corsHeaders);
    }

    let generated;
    try {
      generated = parseModelJson(content);
    } catch (error) {
      return response({
        error: error instanceof Error ? `Groq returned invalid weights: ${error.message}` : "Groq returned invalid weights."
      }, 502, corsHeaders);
    }
    const { opening, ignoredCount: ignoredOpening } = normalizeOpening(generated.opening, currentOpening);
    const normalized = validateProfiles(generated, currentWeights);
    return response({
      weights: normalized.weights,
      opening,
      ignoredCount: normalized.ignoredCount + ignoredOpening,
      changedCount: normalized.changedCount
    }, 200, corsHeaders);
  }
};
