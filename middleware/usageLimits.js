// =============================================================================
// middleware/usageLimits.js
// =============================================================================
// Protects the host's API keys (and wallet) once the app is public.
//
// Two layers:
//   1. perIpLimiter  — caps how many API requests one visitor can make in a
//                      short window, so a single person (or script) can't
//                      hammer the server.
//   2. Daily budgets — caps the TOTAL usage of the host's keys per UTC day,
//                      across all visitors. Once spent, the duck rests until
//                      tomorrow.
//
// All limits are configurable with environment variables (see example.env).
// Counters live in memory, so they reset if the server restarts — acceptable
// here because the provider-side quotas (Google Cloud, Groq) are the hard stop.
// =============================================================================

import { rateLimit } from "express-rate-limit";

function envInt(name, fallback) {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const LIMITS = {
  // Requests per IP per 10 minutes, across /transcribe, /tts and /advice
  perIpPer10Min:     envInt("RATE_LIMIT_PER_10_MIN", 40),
  // Groq calls per day (each /transcribe or /advice request counts as one)
  dailyGroqRequests: envInt("DAILY_GROQ_REQUEST_LIMIT", 300),
  // Characters sent to Google TTS per day (WaveNet free tier ≈ 33k/day)
  dailyTtsChars:     envInt("DAILY_TTS_CHAR_LIMIT", 25000),
};

export const RESTING_MESSAGE =
  "I have spoken a great deal today. Rest, and return tomorrow.";


// -----------------------------------------------------------------------------
// perIpLimiter
// Short-window limit per visitor. Responds 429 with a JSON { error } body so
// the client can show the message the same way as any other server error.
// -----------------------------------------------------------------------------
export const perIpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: LIMITS.perIpPer10Min,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Slow down. Even a duck needs a moment. Try again in a few minutes." },
});


// -----------------------------------------------------------------------------
// createDailyBudget(limit)
// A counter that resets at the start of each UTC day.
//
// Returns:
//   tryConsume(amount) → true if the amount fit in today's budget (and was
//                        counted), false if it would exceed the limit
//   remaining()        → how much is left today
//   reset()            → clears the counter (used by tests)
// -----------------------------------------------------------------------------
export function createDailyBudget(limit, now = () => new Date()) {
  let day = null;
  let used = 0;

  function rollover() {
    const today = now().toISOString().slice(0, 10); // YYYY-MM-DD in UTC
    if (today !== day) {
      day = today;
      used = 0;
    }
  }

  return {
    tryConsume(amount = 1) {
      rollover();
      if (used + amount > limit) return false;
      used += amount;
      return true;
    },
    remaining() {
      rollover();
      return limit - used;
    },
    reset() {
      day = null;
      used = 0;
    },
  };
}

export const groqBudget    = createDailyBudget(LIMITS.dailyGroqRequests);
export const ttsCharBudget = createDailyBudget(LIMITS.dailyTtsChars);


// -----------------------------------------------------------------------------
// requireBudget(budget, cost)
// Express middleware: rejects the request with 429 once the daily budget is
// spent. `cost` is a number or a function (req) → number.
// -----------------------------------------------------------------------------
export function requireBudget(budget, cost = 1) {
  return (req, res, next) => {
    const amount = typeof cost === "function" ? cost(req) : cost;
    if (!budget.tryConsume(amount)) {
      return res.status(429).json({ error: RESTING_MESSAGE });
    }
    next();
  };
}
