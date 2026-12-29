// duckApi.js
// Sends one conversation turn to the server, spoken or typed.
//
//   sendToDuck(sessionId, { audio: Blob })  → POST /transcribe (Whisper first)
//   sendToDuck(sessionId, { text: string }) → POST /chat       (straight to the duck)
//
// Both resolve with the same shape: { text, ducky, schedule, sessionId }.
// On failure they throw an Error whose message is written for the user
// (rate limits, daily cap, etc. come back from the server as { error }).

export async function sendToDuck(sessionId, { audio, text }) {
  let res;

  if (audio) {
    const form = new FormData();
    const ext = audio.type.includes("ogg") ? "ogg" : "webm";
    form.append("audio", audio, `recording.${ext}`);
    res = await fetch("/transcribe", {
      method: "POST",
      headers: { "X-Session-Id": sessionId },
      body: form,
    });
  } else {
    res = await fetch("/chat", {
      method: "POST",
      headers: { "X-Session-Id": sessionId, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Server error ${res.status}`);
  }
  return res.json();
}
