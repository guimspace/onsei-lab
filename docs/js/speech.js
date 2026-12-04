import { t } from "./i18n.js";

export const TARGET_LANG = "ja-JP";
export const REQUIRED_TTS_VOICE_NAME = "Google 日本語";
export const MIN_TTS_RATE = 0.7;
export const MAX_TTS_RATE = 1.2;
export const DEFAULT_TTS_RATE = 0.9;

const PHRASE_BOOST_PRIMARY = 5.0;
const PHRASE_BOOST_SEGMENT = 3.0;
const STT_POST_SPEECH_SILENCE_TIMEOUT_MS = 3000;

let activeUtterance = null;

function clampBoost(value) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return 1.0;
  }
  return Math.min(10.0, Math.max(0.0, value));
}

export function clampTtsRate(value) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return DEFAULT_TTS_RATE;
  }
  return Math.min(MAX_TTS_RATE, Math.max(MIN_TTS_RATE, value));
}

/**
 * Returns Chrome's built-in Google Japanese voice (localService === false) exclusively.
 * Does not fall back to OS local voices so behavior is zero-config and Chrome-only.
 */
export function getChromeGoogleJapaneseVoice() {
  if (!("speechSynthesis" in window) || typeof window.speechSynthesis.getVoices !== "function") {
    return null;
  }
  const voices = window.speechSynthesis.getVoices();
  return (
    voices.find(
      (voice) =>
        voice.localService === false &&
        typeof voice.lang === "string" &&
        voice.lang.toLowerCase().startsWith("ja") &&
        voice.name === REQUIRED_TTS_VOICE_NAME
    ) ||
    voices.find(
      (voice) =>
        voice.localService === false &&
        typeof voice.lang === "string" &&
        voice.lang.toLowerCase().startsWith("ja") &&
        typeof voice.name === "string" &&
        voice.name.includes("Google")
    ) ||
    null
  );
}

export function stopSpeaking() {
  activeUtterance = null;
  if ("speechSynthesis" in window && typeof window.speechSynthesis.cancel === "function") {
    window.speechSynthesis.cancel();
  }
}

/**
 * Speaks strictly turn.text using Chrome's built-in "Google 日本語" voice (localService === false).
 * TTS reads only pre-generated JSON dialogue text and never transmits user audio or translations.
 */
export function speakJapanese(text, callbacks = {}) {
  const { rate = DEFAULT_TTS_RATE, onStart, onEnd, onError } = callbacks;

  if (!("speechSynthesis" in window) || typeof window.SpeechSynthesisUtterance !== "function") {
    onError?.(t("errors.ttsUnavailable"));
    return false;
  }

  const voice = getChromeGoogleJapaneseVoice();
  if (!voice) {
    onError?.(t("errors.ttsUnavailable"));
    return false;
  }

  activeUtterance = null;
  window.speechSynthesis.cancel();
  if (typeof window.speechSynthesis.resume === "function") {
    window.speechSynthesis.resume();
  }

  const utterance = new window.SpeechSynthesisUtterance(text);
  utterance.lang = TARGET_LANG;
  utterance.voice = voice;
  utterance.rate = clampTtsRate(rate);
  activeUtterance = utterance;

  utterance.onstart = () => {
    onStart?.(voice);
  };
  utterance.onend = () => {
    if (activeUtterance === utterance) {
      activeUtterance = null;
    }
    onEnd?.();
  };
  utterance.onerror = (event) => {
    if (activeUtterance === utterance) {
      activeUtterance = null;
    }
    if (event.error === "interrupted" || event.error === "canceled") {
      onEnd?.();
      return;
    }
    onError?.(t("errors.ttsError", { error: event.error || t("errors.unknown") }));
  };

  window.speechSynthesis.speak(utterance);
  return true;
}

function getSpeechRecognitionCtor() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

/**
 * Checks strictly for Chrome on-device speech recognition support (available() + processLocally).
 * Fails closed when absent so cloud STT is never invoked.
 */
export async function checkOnDeviceSttAvailability() {
  const SR = getSpeechRecognitionCtor();
  if (!SR || typeof SR !== "function") {
    return {
      supported: false,
      status: "unsupported",
      canInstall: false,
      detail: t("errors.sttUnavailable"),
    };
  }

  const hasAvailable = typeof SR.available === "function";
  const hasProcessLocally = "processLocally" in SR.prototype;

  if (!hasAvailable || !hasProcessLocally) {
    return {
      supported: false,
      status: "unsupported",
      canInstall: false,
      detail: t("errors.sttUnavailable"),
    };
  }

  try {
    const status = await SR.available({
      langs: [TARGET_LANG],
      processLocally: true,
    });
    const canInstall = typeof SR.install === "function";
    return {
      supported: true,
      status,
      canInstall,
      detail: status === "available" ? t("howTo.available") : t("errors.sttUnavailable"),
    };
  } catch (err) {
    return {
      supported: false,
      status: "error",
      canInstall: false,
      detail: t("errors.sttCheckFailed", { message: err.message }),
    };
  }
}

export async function installOnDeviceJapanesePack() {
  const SR = getSpeechRecognitionCtor();
  if (!SR || typeof SR.install !== "function") {
    return {
      ok: false,
      detail: t("errors.sttAutoInstallUnavailable"),
    };
  }
  try {
    const ok = await SR.install({
      langs: [TARGET_LANG],
      processLocally: true,
    });
    const availability = await checkOnDeviceSttAvailability();
    const ready = Boolean(ok) && availability.status === "available";
    return {
      ok: ready,
      availability,
      detail: ready
        ? t("howTo.sttReady")
        : t("errors.sttInstallIncomplete"),
    };
  } catch (err) {
    return {
      ok: false,
      detail: t("errors.sttInstallFailed", { message: err.message }),
    };
  }
}

/**
 * Collects contextual biasing hints strictly from turn.text, accepted_variants,
 * and kanji segment surfaces. Never includes turn.translation.
 */
export function buildPhraseHints(turn) {
  const seen = new Set();
  const hints = [];

  function addHint(phrase, boost) {
    if (typeof phrase !== "string") {
      return;
    }
    const trimmed = phrase.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    hints.push({ phrase: trimmed, boost: clampBoost(boost) });
  }

  addHint(turn.text, PHRASE_BOOST_PRIMARY);
  for (const variant of turn.accepted_variants) {
    addHint(variant, PHRASE_BOOST_PRIMARY);
  }
  for (const seg of turn.segments) {
    if (seg.reading) {
      addHint(seg.surface, PHRASE_BOOST_SEGMENT);
    }
  }

  return hints;
}

/**
 * Starts a strictly on-device SpeechRecognition session for a single turn.
 * Verifies available() === "available" and enforces processLocally = true before start().
 */
export async function startOnDeviceRecognition(turn, callbacks = {}) {
  const { onStart, onTranscript, onError, onEnd } = callbacks;

  const availability = await checkOnDeviceSttAvailability();
  if (!availability.supported || availability.status !== "available") {
    onError?.(t("errors.sttUnavailable"));
    return null;
  }

  const SR = getSpeechRecognitionCtor();
  let rec;
  try {
    rec = new SR();
    rec.lang = TARGET_LANG;
    rec.interimResults = true;
    rec.continuous = true;
    rec.processLocally = true;
  } catch (err) {
    onError?.(t("errors.sttInitFailed", { message: err.message }));
    return null;
  }

  // Permanent privacy precondition: refuse to capture unless processLocally is confirmed true.
  if (rec.processLocally !== true) {
    onError?.(t("errors.sttLocalRequired"));
    return null;
  }

  // Inject SpeechRecognition.phrases hints for on-device contextual biasing.
  if (typeof window.SpeechRecognitionPhrase === "function" && "phrases" in rec) {
    const hints = buildPhraseHints(turn);
    try {
      rec.phrases = hints.map(
        (h) => new window.SpeechRecognitionPhrase(h.phrase, h.boost)
      );
    } catch {
      // If a Chrome build rejects phrase list sizing, continue strictly locally without phrases.
    }
  }

  let aborted = false;
  let silenceTimer = null;

  function clearSilenceTimer() {
    if (silenceTimer !== null) {
      window.clearTimeout(silenceTimer);
      silenceTimer = null;
    }
  }

  function resetPostSpeechTimer() {
    clearSilenceTimer();
    silenceTimer = window.setTimeout(() => {
      silenceTimer = null;
      if (aborted) {
        return;
      }
      try {
        rec.stop();
      } catch {
        try {
          rec.abort();
        } catch {
          // Ignore stop/abort errors if recognition already ended.
        }
      }
    }, STT_POST_SPEECH_SILENCE_TIMEOUT_MS);
  }

  rec.onstart = () => {
    if (aborted) {
      return;
    }
    onStart?.();
  };

  rec.onresult = (event) => {
    if (aborted) {
      return;
    }
    let combined = "";
    for (let i = 0; i < event.results.length; i += 1) {
      const alt = event.results[i]?.[0];
      if (alt && typeof alt.transcript === "string") {
        combined += alt.transcript;
      }
    }
    if (combined.trim().length > 0) {
      resetPostSpeechTimer();
    }
    const lastResult = event.results[event.results.length - 1];
    const isFinal = Boolean(lastResult && lastResult.isFinal);
    onTranscript?.(combined, isFinal);
  };

  rec.onerror = (event) => {
    if (aborted) {
      return;
    }
    clearSilenceTimer();
    const detail = event.message
      ? `${event.error} (${event.message})`
      : String(event.error || t("errors.unknown"));
    onError?.(t("errors.sttError", { detail }));
  };

  rec.onend = () => {
    clearSilenceTimer();
    onEnd?.();
  };

  try {
    rec.start();
  } catch (err) {
    clearSilenceTimer();
    onError?.(t("errors.sttMicStartFailed", { message: err.message }));
    return null;
  }

  return {
    abort() {
      aborted = true;
      clearSilenceTimer();
      try {
        rec.abort();
      } catch {
        // Ignore abort errors if recognition already ended.
      }
    },
  };
}
