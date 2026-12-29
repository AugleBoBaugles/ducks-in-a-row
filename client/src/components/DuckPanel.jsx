// DuckPanel.jsx
// A compact version of the duck interaction used on the Schedule page.
// Lets the user keep talking to the duck to refine their plan after the
// initial schedule has been generated.
//
// The user can speak (default) or type. When the server returns an updated
// schedule, onScheduleUpdate() is called so SchedulePage can re-render the
// calendar and todo list.
//
// Props:
//   onScheduleUpdate(schedule) — called when the duck returns an updated plan

import { useState } from "react";
import { useSession } from "../hooks/useSession.js";
import { useRecorder } from "../hooks/useRecorder.js";
import { useAudioPlayback } from "../hooks/useAudioPlayback.js";
import DuckButton from "./DuckButton.jsx";
import TextInput from "./TextInput.jsx";
import { sendToDuck } from "../utils/duckApi.js";
import styles from "./DuckPanel.module.css";

export default function DuckPanel({ onScheduleUpdate }) {
  const sessionId = useSession();
  const { isRecording, start, stop } = useRecorder({ maxSeconds: 60 });
  const { isPlaying, play } = useAudioPlayback();

  const [phase, setPhase] = useState("idle"); // 'idle'|'recording'|'processing'|'speaking'|'error'
  const [statusText, setStatusText] = useState("Talk to update your plan.");
  const [duckyReply, setDuckyReply] = useState("");

  async function handleDuckClick() {
    if (phase === "processing" || phase === "speaking") return;

    if (!isRecording) {
      // Start recording
      try {
        await start();
        setPhase("recording");
        setStatusText("Listening...");
        setDuckyReply("");
      } catch {
        setPhase("error");
        setStatusText("Microphone access denied.");
      }
    } else {
      // Stop and send
      setPhase("processing");
      setStatusText("Updating your plan...");
      const blob = await stop();
      if (blob) await sendTurn({ audio: blob });
    }
  }

  // Typed alternative to recording — same conversation, no microphone.
  async function handleTypedMessage(text) {
    if (phase !== "idle" && phase !== "error") return;
    setDuckyReply("");
    setPhase("processing");
    setStatusText("Updating your plan...");
    await sendTurn({ text });
  }

  // Sends one turn ({ audio } or { text }) to the server.
  async function sendTurn(payload) {
    try {
      const data = await sendToDuck(sessionId, payload);

      setDuckyReply(data.ducky);

      // If the duck produced a fresh schedule, update the parent
      if (data.schedule) {
        onScheduleUpdate(data.schedule);
      }

      // Speak the reply
      await playReply(data.ducky);
      setPhase("idle");
      setStatusText("Talk to update your plan.");

    } catch (err) {
      setPhase("error");
      setStatusText(err.message);
    }
  }

  async function playReply(text) {
    setPhase("speaking");
    try {
      const res = await fetch("/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) return;
      const { audioContent } = await res.json();
      await play(audioContent);
    } catch { /* TTS failure is non-fatal */ }
  }

  return (
    <div className={styles.panel}>
      <DuckButton
        onClick={handleDuckClick}
        phase={phase}
        isRecording={isRecording}
        isPlaying={isPlaying}
        size="small"
        ariaLabel={isRecording ? "Stop recording" : "Speak to the duck"}
      />

      <TextInput
        onSubmit={handleTypedMessage}
        disabled={phase === "recording" || phase === "processing" || phase === "speaking"}
        placeholder="Change the plan..."
      />

      <p className={`${styles.status} ${phase === "error" ? styles.error : ""}`}>
        {statusText}
      </p>

      {duckyReply && (
        <blockquote className={styles.reply}>{duckyReply}</blockquote>
      )}
    </div>
  );
}
