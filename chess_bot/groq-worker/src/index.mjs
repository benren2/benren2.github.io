const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_BODY_BYTES = 8000;
const MAX_PREFERENCE_LENGTH = 1600;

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
  sacrifice: [-2, 2]
};

const SYSTEM_PROMPT = `Generate opening and endgame chess-bot weight profiles that fit the user's style request. Always return a complete JSON object with exactly "start" and "end" keys; each profile must contain every listed weight as a number. Do not ask follow-up questions. If the style request is vague or conflicting, choose the closest reasonable chess style and still return valid weights.

Weights:
- accuracy: preference for preserving Stockfish's estimated win chance.
- accuracy_variation: randomness added to accuracy scoring.
- desired_accuracy: target accuracy for moves.
- forcedness: preference for moves with a clear estimated win-chance lead over the next alternative.
- capture and check: direct preferences for captures and checks.
- aggressiveness: blend of captures, checks, advances into enemy territory, and rooks moving onto open or semi-open files.
- move_left and move_right: preference for horizontal movement toward the user's left or right side of the board.
- brilliant: preference for moves meeting the bot's brilliant-move heuristic.
- center_control: preference for increasing attacks on the four center squares.
- castling: preference for castling.
- piece_pawn, piece_knight, piece_bishop, piece_rook, piece_queen, piece_king: preferences for moving each piece type.
- king_pressure: preference for increasing attacks around the opponent's king.
- opponent_replies: preference for leaving the opponent fewer legal replies.
- sacrifice: preference for moves that sacrifice material.

Keep accuracy between 10 and 20, accuracy_variation between 0 and 0.05, desired_accuracy between 0.85 and 1, brilliant between -2 and 5, and every other weight between -2 and 2. Positive values encourage a feature; negative values discourage it. Output JSON only, with no markdown or extra text.`;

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

function validateProfiles(weights) {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) {
    throw new Error("The model response must be a JSON object.");
  }
  const profileNames = Object.keys(weights);
  if (profileNames.length !== 2 || !profileNames.includes("start") || !profileNames.includes("end")) {
    throw new Error('The model response must contain exactly "start" and "end" profiles.');
  }

  for (const profileName of profileNames) {
    const profile = weights[profileName];
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      throw new Error(`The ${profileName} profile must be an object.`);
    }
    const keys = Object.keys(profile);
    const expectedKeys = Object.keys(WEIGHT_RANGES);
    if (keys.length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(profile, key))) {
      throw new Error(`The ${profileName} profile must include every supported weight and no extra keys.`);
    }
    for (const [key, [minimum, maximum]] of Object.entries(WEIGHT_RANGES)) {
      const value = profile[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
        throw new Error(`${profileName}.${key} must be a number from ${minimum} to ${maximum}.`);
      }
    }
  }
  return weights;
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
            { role: "user", content: preference }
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

    let weights;
    try {
      weights = validateProfiles(JSON.parse(content));
    } catch (error) {
      return response({
        error: error instanceof Error ? `Groq returned invalid weights: ${error.message}` : "Groq returned invalid weights."
      }, 502, corsHeaders);
    }
    return response({ weights }, 200, corsHeaders);
  }
};
