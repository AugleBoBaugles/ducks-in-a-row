// TextInput.jsx
// Lets the user type to the duck instead of speaking. Speaking stays the
// default: this starts collapsed as a quiet "or type instead" link and only
// shows the text box once clicked.
//
// Props:
//   onSubmit(text) — called with the trimmed message when the user sends it
//   disabled       — true while the duck is listening, thinking, or speaking
//   placeholder    — hint text inside the box

import { useState } from "react";
import styles from "./TextInput.module.css";

const MAX_CHARS = 500; // matches the server's /chat limit

export default function TextInput({ onSubmit, disabled = false, placeholder = "Tell the duck..." }) {
  const [isOpen, setIsOpen] = useState(false);
  const [value, setValue] = useState("");

  function handleSubmit(e) {
    e.preventDefault();
    const text = value.trim();
    if (!text || disabled) return;
    setValue("");
    onSubmit(text);
  }

  if (!isOpen) {
    return (
      <button type="button" className={styles.toggle} onClick={() => setIsOpen(true)}>
        or type instead
      </button>
    );
  }

  return (
    <form className={styles.form} onSubmit={handleSubmit}>
      <input
        className={styles.input}
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        maxLength={MAX_CHARS}
        aria-label="Type a message to the duck"
        autoFocus
      />
      <button type="submit" className={styles.send} disabled={disabled || !value.trim()}>
        send
      </button>
    </form>
  );
}
