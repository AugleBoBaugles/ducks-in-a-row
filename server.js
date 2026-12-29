// =============================================================================
// server.js
// =============================================================================
// Express web server. Its jobs:
//   1. Serve the React frontend build (or proxy in dev — see client/vite.config.js)
//   2. POST /transcribe — receives audio, runs Whisper + LLM, returns response
//   3. POST /tts       — takes text, returns Google TTS audio as base64
//   4. POST /advice    — returns Mortimer's tips for every task in one call
//   5. POST /chat      — typed message instead of audio; same reply as /transcribe
//
// Every API route is rate limited and counted against a daily budget
// (middleware/usageLimits.js) so a public deployment can't drain the host's keys.
//
// Services do the actual API work; this file just wires them together.
// =============================================================================

import express from "express";
import multer from "multer";
import path from "path";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import "dotenv/config";

import { transcribeAudio } from "./services/transcription.js";
import { askRubberDucky, getTaskAdvice } from "./services/rubberDucky.js";
import { synthesizeSpeech } from "./services/tts.js";
import {
  perIpLimiter,
  groqBudget,
  ttsCharBudget,
  requireBudget,
  RESTING_MESSAGE,
} from "./middleware/usageLimits.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Hosts like Render assign the port through the PORT env var.
const PORT = process.env.PORT || 3000;
const app = express();

// Behind a host's load balancer, the visitor's real IP is in X-Forwarded-For.
// Trusting one proxy hop lets the per-IP rate limiter see real IPs instead of
// lumping every visitor together under the load balancer's IP.
app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1));

// -----------------------------------------------------------------------------
// INPUT LIMITS
// Keep every request small so no single call can burn much of the budget.
// -----------------------------------------------------------------------------
const MAX_AUDIO_BYTES    = 2 * 1024 * 1024; // ~several minutes of webm/opus speech
const MAX_TTS_CHARS      = 600;             // duck replies are short by design
const MAX_HISTORY_TURNS  = 15;              // user+duck exchanges per session
const MAX_SESSIONS       = 500;             // oldest sessions are dropped first
const SESSION_TTL_MS     = 60 * 60 * 1000;  // idle sessions expire after 1 hour
const MAX_CHAT_CHARS     = 500;             // typed messages to the duck
const MAX_ADVICE_TASKS   = 12;
const MAX_TASK_NAME_CHARS = 100;

// Sent to the client on unexpected failures. Real details go to the server log.
const GENERIC_ERROR = "The duck is having trouble right now. Try again in a moment.";

// Multer stores the uploaded audio file in memory as a Buffer.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES },
});


// -----------------------------------------------------------------------------
// SESSION STORE
// Maps a session ID (UUID) to that session's conversation history.
// History is an array of { role: 'user'|'assistant', content: string } objects —
// the same format the LLM API expects, so we can pass it directly.
//
// Note: this is in-memory, so sessions are lost on server restart.
// Fine for a demo; a real app would use Redis or a database.
// Sessions are capped in number and expire when idle so memory stays bounded.
// -----------------------------------------------------------------------------
const sessions = new Map(); // sessionId → { history: message[], lastSeen: ms }

function saveSession(sessionId, history) {
  // Delete first so re-inserting moves this session to the end (newest).
  sessions.delete(sessionId);
  sessions.set(sessionId, { history, lastSeen: Date.now() });

  // Map iterates in insertion order, so the first key is the oldest session.
  while (sessions.size > MAX_SESSIONS) {
    sessions.delete(sessions.keys().next().value);
  }
}

function pruneIdleSessions() {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [id, session] of sessions) {
    if (session.lastSeen < cutoff) sessions.delete(id);
  }
}

// unref() so this timer never keeps the process (or a test run) alive.
setInterval(pruneIdleSessions, 10 * 60 * 1000).unref();


// -----------------------------------------------------------------------------
// MIDDLEWARE
// -----------------------------------------------------------------------------

// Parse JSON request bodies (used by /tts and /advice). Small cap — no
// legitimate request needs more than a few KB.
app.use(express.json({ limit: "16kb" }));

// Rate limit every API route per visitor IP.
app.use(["/transcribe", "/chat", "/tts", "/advice"], perIpLimiter);

// Serve the built React app from client/dist in production.
// In dev, Vite runs on its own port and proxies API requests here.
app.use(express.static(path.join(__dirname, "client", "dist")));


// -----------------------------------------------------------------------------
// CONVERSATION HELPERS
// Shared by /transcribe (spoken) and /chat (typed) so both behave the same.
// -----------------------------------------------------------------------------

// Retrieve or create a session ID. The client sends X-Session-Id after the
// first request; on first contact the header won't be present so we create one.
// Ignore anything that isn't a reasonable ID so headers can't bloat memory.
function resolveSession(req) {
  const headerId = req.headers["x-session-id"];
  const sessionId = typeof headerId === "string" && /^[\w-]{8,64}$/.test(headerId)
    ? headerId
    : randomUUID();
  return { sessionId, history: sessions.get(sessionId)?.history || [] };
}

// Checks run before any API call, so a refused request costs nothing.
// Sends the response and returns true if the request should stop here.
function refuseIfOverLimits(res, sessionId, history) {
  // Long conversations cost more per turn (the whole history is resent).
  if (history.length >= MAX_HISTORY_TURNS * 2) {
    res.json({
      text: "",
      ducky: "We have talked a long while. Start over, and we will begin fresh.",
      schedule: null,
      sessionId,
    });
    return true;
  }
  // Count this request against today's budget for the host's Groq key.
  if (!groqBudget.tryConsume()) {
    res.status(429).json({ error: RESTING_MESSAGE });
    return true;
  }
  return false;
}

// Text + history → duck reply + optional schedule. Saves the turn to the
// session and returns the response body for the client.
async function converse(sessionId, history, text) {
  console.log(`[${sessionId.slice(0, 8)}] Consulting the duck...`);
  const { reply, schedule } = await askRubberDucky(text, history);
  console.log(`[${sessionId.slice(0, 8)}] Duck says: "${reply}"`);
  if (schedule) console.log(`[${sessionId.slice(0, 8)}] Schedule ready!`);

  // Append this turn so the next request has full context of what was said.
  saveSession(sessionId, [
    ...history,
    { role: "user",      content: text  },
    { role: "assistant", content: reply },
  ]);

  return { text, ducky: reply, schedule, sessionId };
}


// -----------------------------------------------------------------------------
// POST /transcribe
// Receives an audio blob, transcribes it, gets a duck response, returns both.
//
// Request:  multipart/form-data with an "audio" file field
//           Header X-Session-Id: <uuid>  (client sends this to maintain conversation)
//
// Response: { text, ducky, schedule, sessionId }
//   text      — what the user said (from Whisper)
//   ducky     — the duck's reply text
//   schedule  — parsed schedule object, or null if the duck isn't ready yet
//   sessionId — echo back so the client can store it on first contact
// -----------------------------------------------------------------------------
// Multer throws when the upload is over MAX_AUDIO_BYTES; turn that into a
// friendly 413 instead of Express's default HTML error page.
function uploadAudio(req, res, next) {
  upload.single("audio")(req, res, (err) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "That recording is too long. Keep it brief." });
    }
    next(err);
  });
}

app.post("/transcribe", uploadAudio, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No audio file uploaded." });
  }

  const { sessionId, history } = resolveSession(req);
  if (refuseIfOverLimits(res, sessionId, history)) return;

  try {
    // Step 1: Speech → Text
    console.log(`[${sessionId.slice(0, 8)}] Transcribing audio...`);
    const text = await transcribeAudio(
      req.file.buffer,
      req.file.originalname,
      req.file.mimetype
    );
    console.log(`[${sessionId.slice(0, 8)}] User said: "${text}"`);

    // If Whisper got silence or noise it returns an empty string.
    // Skip the LLM and send a canned response so the duck doesn't hallucinate.
    if (!text || text.trim().length < 3) {
      return res.json({
        text: "",
        ducky: "I didn't catch that. Try again?",
        schedule: null,
        sessionId,
      });
    }

    // Step 2: Text + history → Duck response + optional schedule
    res.json(await converse(sessionId, history, text));

  } catch (err) {
    // Log the real error, but don't send provider error details to the public.
    console.error(`[${sessionId.slice(0, 8)}] Error:`, err.message);
    res.status(500).json({ error: GENERIC_ERROR });
  }
});


// -----------------------------------------------------------------------------
// POST /chat
// Typed alternative to /transcribe: same session, same duck, no Whisper.
//
// Request:  JSON body { text: string }, header X-Session-Id: <uuid>
// Response: { text, ducky, schedule, sessionId }  — same shape as /transcribe
// -----------------------------------------------------------------------------
app.post("/chat", async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) {
    return res.status(400).json({ error: "Say something first." });
  }
  if (text.length > MAX_CHAT_CHARS) {
    return res.status(413).json({ error: `Keep it under ${MAX_CHAT_CHARS} characters.` });
  }

  const { sessionId, history } = resolveSession(req);
  if (refuseIfOverLimits(res, sessionId, history)) return;

  try {
    console.log(`[${sessionId.slice(0, 8)}] User typed: "${text}"`);
    res.json(await converse(sessionId, history, text));
  } catch (err) {
    console.error(`[${sessionId.slice(0, 8)}] Error:`, err.message);
    res.status(500).json({ error: GENERIC_ERROR });
  }
});


// -----------------------------------------------------------------------------
// POST /advice
// Returns Mortimer's advice for every task in the plan with ONE LLM call.
// The client calls this once per schedule, the first time a task is opened.
//
// Request:  JSON body { tasks: [{ id, name, priority, duration }, ...] }
// Response: { advice: { [taskId]: string[] } }  — 3 short bullets per task
// -----------------------------------------------------------------------------
app.post("/advice", async (req, res) => {
  const { tasks } = req.body || {};
  if (!Array.isArray(tasks) || tasks.length === 0) {
    return res.status(400).json({ error: "tasks must be a non-empty array." });
  }

  // Keep the prompt small: cap the number of tasks and the length of each name.
  const cleanTasks = tasks
    .slice(0, MAX_ADVICE_TASKS)
    .filter((t) => t && typeof t.name === "string" && t.name.trim())
    .map((t) => ({
      id: String(t.id),
      name: t.name.trim().slice(0, MAX_TASK_NAME_CHARS),
      priority: ["high", "medium", "low"].includes(t.priority) ? t.priority : "medium",
      duration: Number.isFinite(Number(t.duration)) ? Math.round(Number(t.duration)) : 30,
    }));

  if (cleanTasks.length === 0) {
    return res.status(400).json({ error: "No valid tasks provided." });
  }

  if (!groqBudget.tryConsume()) {
    return res.status(429).json({ error: RESTING_MESSAGE });
  }

  try {
    const advice = await getTaskAdvice(cleanTasks);
    res.json({ advice });
  } catch (err) {
    console.error("Advice error:", err.message);
    res.status(500).json({ error: GENERIC_ERROR });
  }
});


// -----------------------------------------------------------------------------
// POST /tts
// Converts the duck's text reply to speech using Google Cloud TTS.
//
// Request:  JSON body { text: string }
// Response: { audioContent: string }  — base64-encoded MP3 audio
//
// The client decodes this and plays it back through an <audio> element.
// -----------------------------------------------------------------------------
// Google bills TTS per character, so validate length before spending any.
function validateTtsText(req, res, next) {
  const text = req.body?.text;
  if (typeof text !== "string" || !text.trim()) {
    return res.status(400).json({ error: "No text provided." });
  }
  if (text.length > MAX_TTS_CHARS) {
    return res.status(413).json({ error: `Text is limited to ${MAX_TTS_CHARS} characters.` });
  }
  next();
}

app.post(
  "/tts",
  validateTtsText,
  requireBudget(ttsCharBudget, (req) => req.body.text.length),
  async (req, res) => {
    try {
      const audioContent = await synthesizeSpeech(req.body.text);
      res.json({ audioContent });
    } catch (err) {
      console.error("TTS error:", err.message);
      res.status(500).json({ error: GENERIC_ERROR });
    }
  }
);


// -----------------------------------------------------------------------------
// Catch-all: serve the React app for any non-API route (client-side routing).
// Express 5 + path-to-regexp v8 requires a named wildcard — bare "*" is invalid.
// -----------------------------------------------------------------------------
app.get("/*path", (req, res) => {
  res.sendFile(path.join(__dirname, "client", "dist", "index.html"));
});


// -----------------------------------------------------------------------------
// START
// Export the app so integration tests can import it without starting a server.
// When this file is run directly (not imported by tests), start listening.
// -----------------------------------------------------------------------------
export default app;

if (process.env.NODE_ENV !== "test") {
  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
    console.log("Press Ctrl+C to stop.");
  });
}
