import { registerEphemeralLifecycle } from "./security.js";
import { applyStaticTranslations, getCurrentLocale, initI18n, t } from "./i18n.js";
import {
  MAX_FILE_BYTES,
  ValidationError,
  parseAndValidateDialogueBytes,
  validateDialogueObject,
} from "./validator.js";
import { matchTranscriptToTurn } from "./matcher.js";
import {
  DEFAULT_TTS_RATE,
  checkOnDeviceSttAvailability,
  clampTtsRate,
  getChromeGoogleJapaneseVoice,
  speakJapanese,
  startOnDeviceRecognition,
  stopSpeaking,
} from "./speech.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const VOICES_GRACE_MS = 150;
const GUIDED_MATCH_THRESHOLD_PCT = 90;
const GUIDED_NEXT_DELAY_MS = 1000;
const UPLOAD_OPTION_VALUE = "__upload__";
const UPLOADED_OPTION_VALUE = "__uploaded__";

const BUILT_IN_DIALOGUES = Object.freeze([
  Object.freeze({ title: "Asking for directions to the train station", file: "train-station-directions-dialogue.json" }),
  Object.freeze({ title: "First day workplace introduction", file: "workplace-intro.json" }),
  Object.freeze({ title: "Ordering food and drinks at a cafe", file: "cafe-order-dialogue.json" }),
  Object.freeze({ title: "Shopping for clothes at a department store", file: "department-store-shopping-dialogue.json" }),
]);

const SORTED_DIALOGUES = Object.freeze(
  [...BUILT_IN_DIALOGUES].sort((a, b) =>
    a.title.localeCompare(b.title, "en", { sensitivity: "base" })
  )
);

const dom = {
  ttsUnavailableNotice: document.getElementById("tts-unavailable-notice"),
  sttUnavailableNotice: document.getElementById("stt-unavailable-notice"),
  dialogueSelect: document.getElementById("dialogue-select"),
  dialogueFileInput: document.getElementById("dialogue-file-input"),
  roleSelect: document.getElementById("role-select"),
  playDialogueBtn: document.getElementById("play-dialogue-btn"),
  errorBanner: document.getElementById("error-banner"),
  uploadErrorNotice: document.getElementById("upload-error-notice"),
  toggleFurigana: document.getElementById("toggle-furigana"),
  toggleAutoSpeak: document.getElementById("toggle-auto-speak"),
  speechRate: document.getElementById("speech-rate"),
  dialogueSection: document.getElementById("dialogue-section"),
  dialogueTopic: document.getElementById("dialogue-topic"),
  dialogueMeta: document.getElementById("dialogue-meta"),
  dialogueList: document.getElementById("dialogue-list"),
};

const state = {
  dialogue: null,
  uploadedDialogue: null,
  lastDialogueSelection: SORTED_DIALOGUES[0]?.file ?? "",
  availableRoles: [],
  selectedRole: "",
  displayMode: "ruby",
  autoSpeakEnabled: false,
  autoSpeakPending: false,
  micPermission: "unknown", // "granted" | "prompt" | "denied" | "unknown"
  micPermissionStatus: null,
  loadSeq: 0,
  sttAvailability: { supported: false, status: "checking", canInstall: false, detail: "" },
  ttsVoice: null,
  ttsRate: DEFAULT_TTS_RATE,
  ttsGraceTimer: null,
  ttsSeq: 0,
  sttSeq: 0,
  activeStt: null, // { turnId, reqId, session }
  activeTtsTurnId: null,
  activeTtsSource: null, // "guided" | "manual" | null
  guidedSeq: 0,
  guided: {
    active: false,
    turnIndex: -1,
    pendingNextIndex: -1,
    phase: "idle", // "idle" | "playing_ai" | "waiting_user" | "delay_next"
    timerId: null,
    runId: 0,
    interruptedByManual: null,
  },
  turnState: new Map(), // turnId -> { transcript, matchResult, translationVisible, ttsHighlighted }
  turnViews: new Map(), // turnId -> DOM element handles
};

function createIcon(symbolId) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "1em");
  svg.setAttribute("height", "1em");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `./icons/material-symbols.svg#${symbolId}`);
  svg.appendChild(use);
  return svg;
}

function setButtonLabel(button, label) {
  button.setAttribute("aria-label", label);
  button.setAttribute("title", label);
}

function showError(message) {
  dom.uploadErrorNotice.hidden = true;
  dom.errorBanner.textContent = message;
  dom.errorBanner.hidden = false;
}

function showUploadError(err) {
  console.error("Failed to load uploaded dialogue:", err);
  dom.errorBanner.textContent = "";
  dom.errorBanner.hidden = true;
  dom.uploadErrorNotice.hidden = false;
}

function clearError() {
  dom.errorBanner.textContent = "";
  dom.errorBanner.hidden = true;
  dom.uploadErrorNotice.hidden = true;
}

function stopActiveStt() {
  state.sttSeq += 1;
  if (!state.activeStt) {
    return;
  }
  const { turnId, session } = state.activeStt;
  state.activeStt = null;
  session.abort();
  updateSpeakButtonView(turnId, false);
}

function stopActiveTts() {
  state.ttsSeq += 1;
  stopSpeaking();
  state.activeTtsSource = null;
  if (state.activeTtsTurnId !== null) {
    const prevId = state.activeTtsTurnId;
    state.activeTtsTurnId = null;
    updatePlayButtonView(prevId, false);
  }
}

function appendHighlightedRuns(fragment, text, charFlags) {
  const chars = [...text];
  if (!charFlags || charFlags.length !== chars.length) {
    fragment.appendChild(document.createTextNode(text));
    return;
  }

  let runStart = 0;
  while (runStart < chars.length) {
    const isMatched = Boolean(charFlags[runStart]);
    let runEnd = runStart + 1;
    while (runEnd < chars.length && Boolean(charFlags[runEnd]) === isMatched) {
      runEnd += 1;
    }
    const slice = chars.slice(runStart, runEnd).join("");
    if (isMatched) {
      const mark = document.createElement("mark");
      mark.textContent = slice;
      fragment.appendChild(mark);
    } else {
      fragment.appendChild(document.createTextNode(slice));
    }
    runStart = runEnd;
  }
}

/**
 * Renders a single turn utterance strictly through textContent / createTextNode / createElement.
 * Supports "ruby" (default) and "plain" modes.
 */
function renderUtterance(container, turn, mode, matchResult, fullHighlight = false) {
  const fragment = document.createDocumentFragment();
  const segMatches = matchResult ? matchResult.segmentMatches : null;

  if (mode === "plain") {
    if (fullHighlight) {
      const mark = document.createElement("mark");
      mark.textContent = turn.text;
      container.replaceChildren(mark);
      return;
    }
    if (!segMatches) {
      container.textContent = turn.text;
      return;
    }
    for (let i = 0; i < turn.segments.length; i += 1) {
      appendHighlightedRuns(
        fragment,
        turn.segments[i].surface,
        segMatches[i]?.charFlags
      );
    }
    container.replaceChildren(fragment);
    return;
  }

  // Default mode: "ruby" (native HTML5 <ruby>/<rt> with CSS ruby-position: under)
  for (let i = 0; i < turn.segments.length; i += 1) {
    const seg = turn.segments[i];
    const segMatch = segMatches ? segMatches[i] : null;

    if (seg.reading) {
      const ruby = document.createElement("ruby");
      ruby.appendChild(document.createTextNode(seg.surface));
      const rt = document.createElement("rt");
      rt.textContent = seg.reading;
      ruby.appendChild(rt);

      if (fullHighlight || segMatch?.full) {
        const mark = document.createElement("mark");
        mark.appendChild(ruby);
        fragment.appendChild(mark);
      } else {
        fragment.appendChild(ruby);
      }
    } else if (fullHighlight) {
      const mark = document.createElement("mark");
      mark.textContent = seg.surface;
      fragment.appendChild(mark);
    } else {
      appendHighlightedRuns(fragment, seg.surface, segMatch?.charFlags);
    }
  }
  container.replaceChildren(fragment);
}

function highlightTurnForTts(turn) {
  const tState = state.turnState.get(turn.id);
  const view = state.turnViews.get(turn.id);
  if (!tState || !view) {
    return;
  }
  tState.ttsHighlighted = true;
  renderUtterance(view.utteranceEl, turn, state.displayMode, tState.matchResult, true);
}

function updatePlayButtonView(turnId, isPlaying) {
  const view = state.turnViews.get(turnId);
  if (!view) {
    return;
  }
  view.playBtn.setAttribute("aria-pressed", String(isPlaying));
  setButtonLabel(
    view.playBtn,
    t(isPlaying ? "practice.stopTurnAria" : "practice.playTurnAria", { id: turnId })
  );
}

function updateSpeakButtonView(turnId, isListening) {
  const view = state.turnViews.get(turnId);
  if (!view || !view.speakBtn) {
    return;
  }
  view.speakBtn.setAttribute("aria-pressed", String(isListening));
  setButtonLabel(
    view.speakBtn,
    t(isListening ? "practice.stopSpeakTurnAria" : "practice.speakTurnAria", { id: turnId })
  );
  if (view.micLiveEl) {
    view.micLiveEl.dataset.active = String(isListening);
  }
}

function updateTranslationView(turnId) {
  const view = state.turnViews.get(turnId);
  const tState = state.turnState.get(turnId);
  if (!view || !tState) {
    return;
  }
  const visible = tState.translationVisible;
  view.translationEl.dataset.visible = String(visible);
  view.translationEl.setAttribute("aria-hidden", String(!visible));
  view.translateBtn.setAttribute("aria-expanded", String(visible));
  view.translateBtn.setAttribute("aria-pressed", String(visible));
  setButtonLabel(
    view.translateBtn,
    t(visible ? "practice.hideTranslationAria" : "practice.showTranslationAria", { id: turnId })
  );
}

function updateMatchPctView(turnId) {
  const view = state.turnViews.get(turnId);
  const tState = state.turnState.get(turnId);
  if (!view || !view.matchPctEl || !tState) {
    return;
  }
  if (!tState.matchResult) {
    view.matchPctEl.textContent = "";
    return;
  }
  const pct = Math.round(tState.matchResult.matchedRatio * 100);
  view.matchPctEl.textContent = `${pct}%`;
}

function updateGuidedButtonView() {
  const active = state.guided.active;
  dom.playDialogueBtn.textContent = t(active ? "practice.stopScript" : "practice.playScript");
  dom.playDialogueBtn.setAttribute("aria-pressed", String(active));
  setButtonLabel(
    dom.playDialogueBtn,
    t(active ? "practice.stopScriptAria" : "practice.playScript")
  );
}

function clearGuidedTimer() {
  if (state.guided.timerId !== null) {
    window.clearTimeout(state.guided.timerId);
    state.guided.timerId = null;
  }
}

function stopGuidedPlayback({ stopMedia = true } = {}) {
  state.guidedSeq += 1;
  clearGuidedTimer();
  state.guided.active = false;
  state.guided.turnIndex = -1;
  state.guided.pendingNextIndex = -1;
  state.guided.phase = "idle";
  state.guided.runId = state.guidedSeq;
  state.guided.interruptedByManual = null;
  if (stopMedia) {
    stopActiveStt();
    stopActiveTts();
  }
  updateGuidedButtonView();
  refreshButtonCapabilities();
}

function resetAllTurnProgress() {
  if (!state.dialogue) {
    return;
  }
  for (const turn of state.dialogue.turns) {
    const tState = state.turnState.get(turn.id);
    const view = state.turnViews.get(turn.id);
    if (tState && view) {
      tState.transcript = "";
      tState.matchResult = null;
      tState.ttsHighlighted = false;
      renderUtterance(view.utteranceEl, turn, state.displayMode, null, false);
      updateMatchPctView(turn.id);
    }
  }
}

function refreshButtonCapabilities() {
  const canSpeakTts = state.ttsVoice !== null;
  const canUseStt = state.sttAvailability.supported && state.sttAvailability.status === "available";

  const hasNpcTurn = Boolean(
    state.dialogue?.turns.some((turn) => turn.role !== state.selectedRole)
  );
  dom.speechRate.disabled = !canSpeakTts;
  dom.playDialogueBtn.disabled =
    !state.dialogue || !canUseStt || (hasNpcTurn && !canSpeakTts);
  if (!canUseStt) {
    state.autoSpeakEnabled = false;
    dom.toggleAutoSpeak.checked = false;
  }
  dom.toggleAutoSpeak.disabled = !canUseStt || state.autoSpeakPending;

  const turnsById = new Map((state.dialogue?.turns ?? []).map((t) => [t.id, t]));

  for (const [turnId, view] of state.turnViews.entries()) {
    view.playBtn.disabled = !canSpeakTts;
    if (view.speakBtn) {
      if (state.guided.active) {
        const turn = turnsById.get(turnId);
        const isUserRoleTurn = Boolean(turn && turn.role === state.selectedRole);
        view.speakBtn.disabled = !canUseStt || !isUserRoleTurn;
      } else {
        view.speakBtn.disabled = !canUseStt;
      }
    }
  }
}

function scheduleGuidedNextTurn(nextIndex, runId) {
  if (!state.guided.active || state.guided.runId !== runId || !state.dialogue) {
    return;
  }
  if (nextIndex >= state.dialogue.turns.length) {
    stopGuidedPlayback({ stopMedia: false });
    return;
  }
  state.guided.phase = "delay_next";
  state.guided.pendingNextIndex = nextIndex;
  refreshButtonCapabilities();

  clearGuidedTimer();
  state.guided.timerId = window.setTimeout(() => {
    state.guided.timerId = null;
    if (!state.guided.active || state.guided.runId !== runId) {
      return;
    }
    state.guided.pendingNextIndex = -1;
    runGuidedTurn(nextIndex, runId);
  }, GUIDED_NEXT_DELAY_MS);
}

function runGuidedTurn(turnIndex, runId) {
  if (!state.guided.active || state.guided.runId !== runId || !state.dialogue) {
    return;
  }
  if (turnIndex >= state.dialogue.turns.length) {
    stopGuidedPlayback({ stopMedia: false });
    return;
  }

  const turn = state.dialogue.turns[turnIndex];
  state.guided.turnIndex = turnIndex;
  state.guided.pendingNextIndex = -1;

  if (turn.role !== state.selectedRole) {
    state.guided.phase = "playing_ai";
    stopActiveStt();
    stopActiveTts();
    refreshButtonCapabilities();

    const ttsId = ++state.ttsSeq;
    state.activeTtsSource = "guided";

    const started = speakJapanese(turn.text, {
      rate: state.ttsRate,
      onStart: () => {
        if (ttsId !== state.ttsSeq || !state.guided.active || state.guided.runId !== runId) {
          return;
        }
        state.activeTtsTurnId = turn.id;
        state.activeTtsSource = "guided";
        updatePlayButtonView(turn.id, true);
        highlightTurnForTts(turn);
      },
      onEnd: () => {
        if (ttsId !== state.ttsSeq) {
          return;
        }
        if (state.activeTtsTurnId === turn.id) {
          state.activeTtsTurnId = null;
          state.activeTtsSource = null;
          updatePlayButtonView(turn.id, false);
        }
        if (
          !state.guided.active ||
          state.guided.runId !== runId ||
          state.guided.phase !== "playing_ai"
        ) {
          return;
        }
        const nextIndex = turnIndex + 1;
        if (nextIndex >= state.dialogue.turns.length) {
          stopGuidedPlayback({ stopMedia: false });
          return;
        }
        if (state.dialogue.turns[nextIndex].role !== state.selectedRole) {
          scheduleGuidedNextTurn(nextIndex, runId);
        } else {
          runGuidedTurn(nextIndex, runId);
        }
      },
      onError: (msg) => {
        if (ttsId !== state.ttsSeq) {
          return;
        }
        if (state.activeTtsTurnId === turn.id) {
          state.activeTtsTurnId = null;
          state.activeTtsSource = null;
          updatePlayButtonView(turn.id, false);
        }
        if (state.guided.active && state.guided.runId === runId) {
          stopGuidedPlayback({ stopMedia: false });
        }
        showError(msg);
      },
    });

    if (!started) {
      state.activeTtsSource = null;
      stopGuidedPlayback({ stopMedia: false });
    }
    return;
  }

  state.guided.phase = "waiting_user";
  refreshButtonCapabilities();
  if (state.autoSpeakEnabled && state.micPermission === "granted") {
    void handleSpeakTurn(turn, { fromGuided: true });
  }
}

function handlePlayDialogue() {
  clearError();
  if (state.guided.active) {
    stopGuidedPlayback();
    return;
  }
  if (!state.dialogue || state.dialogue.turns.length === 0) {
    return;
  }

  stopActiveStt();
  stopActiveTts();
  resetAllTurnProgress();

  const runId = ++state.guidedSeq;
  state.guided.active = true;
  state.guided.runId = runId;
  state.guided.turnIndex = 0;
  state.guided.pendingNextIndex = -1;
  state.guided.phase = "playing_ai";
  updateGuidedButtonView();
  refreshButtonCapabilities();

  runGuidedTurn(0, runId);
}

function resumeInterruptedGuidedIfNeeded() {
  const interrupted = state.guided.interruptedByManual;
  state.guided.interruptedByManual = null;
  if (!interrupted || !state.guided.active || state.guided.runId !== interrupted.runId) {
    return;
  }
  if (interrupted.phase === "playing_ai" && state.guided.phase === "playing_ai") {
    runGuidedTurn(interrupted.turnIndex, interrupted.runId);
  } else if (interrupted.phase === "delay_next" && state.guided.phase === "delay_next") {
    scheduleGuidedNextTurn(interrupted.nextIndex, interrupted.runId);
  }
}

function handlePlayTurn(turn) {
  clearError();

  const wasManualSameTurn =
    state.activeTtsTurnId === turn.id && state.activeTtsSource === "manual";
  if (wasManualSameTurn) {
    stopActiveTts();
    resumeInterruptedGuidedIfNeeded();
    return;
  }

  // Do not stop play-script mode on manual pronunciation playback.
  // Capture guided state so interrupted guided TTS or 1s delay resumes cleanly afterward.
  if (state.guided.active && !state.guided.interruptedByManual) {
    if (state.guided.phase === "playing_ai") {
      state.guided.interruptedByManual = {
        phase: "playing_ai",
        turnIndex: state.guided.turnIndex,
        runId: state.guided.runId,
      };
    } else if (state.guided.phase === "delay_next" && state.guided.pendingNextIndex >= 0) {
      clearGuidedTimer();
      state.guided.interruptedByManual = {
        phase: "delay_next",
        nextIndex: state.guided.pendingNextIndex,
        runId: state.guided.runId,
      };
    }
  }

  // Mutual exclusion: never let TTS play while STT microphone is capturing.
  stopActiveStt();
  stopActiveTts();

  const ttsId = ++state.ttsSeq;
  state.activeTtsSource = "manual";

  // Pass strictly turn.text (never furigana or translation strings) and never highlight on demand.
  const started = speakJapanese(turn.text, {
    rate: state.ttsRate,
    onStart: () => {
      if (ttsId !== state.ttsSeq) {
        return;
      }
      state.activeTtsTurnId = turn.id;
      state.activeTtsSource = "manual";
      updatePlayButtonView(turn.id, true);
    },
    onEnd: () => {
      if (ttsId !== state.ttsSeq) {
        return;
      }
      if (state.activeTtsTurnId === turn.id) {
        state.activeTtsTurnId = null;
        state.activeTtsSource = null;
        updatePlayButtonView(turn.id, false);
      }
      resumeInterruptedGuidedIfNeeded();
    },
    onError: (msg) => {
      if (ttsId !== state.ttsSeq) {
        return;
      }
      if (state.activeTtsTurnId === turn.id) {
        state.activeTtsTurnId = null;
        state.activeTtsSource = null;
        updatePlayButtonView(turn.id, false);
      }
      showError(msg);
      resumeInterruptedGuidedIfNeeded();
    },
  });

  if (!started) {
    state.activeTtsTurnId = null;
    state.activeTtsSource = null;
    updatePlayButtonView(turn.id, false);
    resumeInterruptedGuidedIfNeeded();
  }
}

async function handleSpeakTurn(turn, { fromGuided = false } = {}) {
  clearError();

  // Script-level enforcement: during play-script mode, block NPC lines; allow all user-role lines.
  if (state.guided.active && turn.role !== state.selectedRole) {
    return;
  }

  if (!fromGuided && state.activeStt && state.activeStt.turnId === turn.id) {
    stopActiveStt();
    return;
  }

  // Re-anchor play-script mode when user jumps forward or returns to any user-role line.
  if (!fromGuided && state.guided.active) {
    const clickedIndex = state.dialogue?.turns.findIndex((t) => t.id === turn.id) ?? -1;
    if (clickedIndex >= 0) {
      clearGuidedTimer();
      state.guided.interruptedByManual = null;
      state.guided.turnIndex = clickedIndex;
      state.guided.pendingNextIndex = -1;
      state.guided.phase = "waiting_user";
    }
  }

  stopActiveTts();
  stopActiveStt();

  const tState = state.turnState.get(turn.id);
  const view = state.turnViews.get(turn.id);
  if (!tState || !view) {
    return;
  }

  // Clear only this turn's prior highlight and match % before starting its new speaking attempt.
  tState.transcript = "";
  tState.matchResult = null;
  tState.ttsHighlighted = false;
  renderUtterance(view.utteranceEl, turn, state.displayMode, null, false);
  updateMatchPctView(turn.id);

  const reqId = ++state.sttSeq;

  const session = await startOnDeviceRecognition(turn, {
    onStart: () => {
      if (reqId !== state.sttSeq) {
        return;
      }
      updateSpeakButtonView(turn.id, true);
    },
    onTranscript: (transcript) => {
      if (reqId !== state.sttSeq) {
        return;
      }
      tState.transcript = transcript;
      tState.matchResult = matchTranscriptToTurn(turn, transcript);
      renderUtterance(view.utteranceEl, turn, state.displayMode, tState.matchResult);
      updateMatchPctView(turn.id);

      const awaitedTurn = state.dialogue?.turns[state.guided.turnIndex];
      const pct = Math.round(tState.matchResult.matchedRatio * 100);
      if (
        state.guided.active &&
        state.guided.phase === "waiting_user" &&
        awaitedTurn &&
        awaitedTurn.id === turn.id &&
        turn.role === state.selectedRole &&
        pct >= GUIDED_MATCH_THRESHOLD_PCT
      ) {
        const runId = state.guided.runId;
        const nextIndex = state.guided.turnIndex + 1;
        stopActiveStt();
        scheduleGuidedNextTurn(nextIndex, runId);
      }
    },
    onError: (msg) => {
      if (reqId !== state.sttSeq) {
        return;
      }
      if (state.activeStt && state.activeStt.reqId === reqId) {
        state.activeStt = null;
      }
      updateSpeakButtonView(turn.id, false);
      updateMatchPctView(turn.id);
      console.warn(msg);
    },
    onEnd: () => {
      if (reqId !== state.sttSeq) {
        return;
      }
      if (state.activeStt && state.activeStt.reqId === reqId) {
        state.activeStt = null;
      }
      updateSpeakButtonView(turn.id, false);
      updateMatchPctView(turn.id);
    },
  });

  if (!session) {
    return;
  }
  if (reqId !== state.sttSeq) {
    session.abort();
    return;
  }
  state.activeStt = { turnId: turn.id, reqId, session };
}

function handleToggleTranslation(turnId) {
  const tState = state.turnState.get(turnId);
  if (!tState) {
    return;
  }
  tState.translationVisible = !tState.translationVisible;
  updateTranslationView(turnId);
}

function detectDialogueRoles(dialogue) {
  const roleSpeakers = new Map();
  for (const turn of dialogue.turns) {
    if (!roleSpeakers.has(turn.role)) {
      roleSpeakers.set(turn.role, new Set());
    }
    roleSpeakers.get(turn.role).add(turn.speaker);
  }
  return [...roleSpeakers.entries()].map(([role, speakers]) => ({
    role,
    label: [...speakers].join(" / "),
  }));
}

function populateRoleDropdown(dialogue) {
  const roles = detectDialogueRoles(dialogue);
  state.availableRoles = roles;

  const fragment = document.createDocumentFragment();
  for (const entry of roles) {
    const option = document.createElement("option");
    option.value = entry.role;
    option.textContent = entry.label;
    fragment.appendChild(option);
  }
  dom.roleSelect.replaceChildren(fragment);

  const defaultRole = dialogue.turns[1]?.role ?? roles[0]?.role ?? "";
  state.selectedRole = defaultRole;
  if (defaultRole) {
    dom.roleSelect.value = defaultRole;
  }
}

function handleRoleChange() {
  clearError();
  stopGuidedPlayback();
  resetAllTurnProgress();
  state.selectedRole = dom.roleSelect.value;
  refreshButtonCapabilities();
}

function formatTranslationLanguage(tag) {
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
      const displayNames = new Intl.DisplayNames([getCurrentLocale()], {
        type: "language",
        languageDisplay: "standard",
        style: "short",
      });
      const formatted = displayNames.of(tag);
      if (typeof formatted === "string" && formatted.length > 0) {
        return formatted;
      }
    }
  } catch {
    // Fall back to the raw RFC 5646 tag if DisplayNames rejects or is unsupported.
  }
  return tag;
}

function renderDialogue(dialogue) {
  stopGuidedPlayback();

  state.dialogue = dialogue;
  state.turnState.clear();
  state.turnViews.clear();
  populateRoleDropdown(dialogue);

  dom.dialogueTopic.textContent = dialogue.topic;
  dom.dialogueMeta.textContent = t("practice.dialogueMeta", {
    language: formatTranslationLanguage(dialogue.translation_language),
    count: dialogue.turns.length,
  });

  const scriptArticle = document.createElement("article");
  scriptArticle.className = "dialogue-script";

  for (const turn of dialogue.turns) {
    const tState = {
      transcript: "",
      matchResult: null,
      translationVisible: false,
      ttsHighlighted: false,
    };
    state.turnState.set(turn.id, tState);

    const numSpan = document.createElement("span");
    numSpan.className = "turn-num";
    numSpan.textContent = String(turn.id);
    scriptArticle.appendChild(numSpan);

    const speakerStrong = document.createElement("strong");
    speakerStrong.className = "speaker";
    speakerStrong.textContent = `${turn.speaker}:`;
    scriptArticle.appendChild(speakerStrong);

    const textP = document.createElement("p");
    textP.className = "turn-text";

    const utteranceEl = document.createElement("span");
    utteranceEl.className = "utterance";
    utteranceEl.setAttribute("lang", "ja");
    renderUtterance(utteranceEl, turn, state.displayMode, null);
    textP.appendChild(utteranceEl);

    const translationEl = document.createElement("span");
    translationEl.className = "translation-line";
    translationEl.setAttribute("lang", dialogue.translation_language);
    translationEl.setAttribute("dir", "auto");
    translationEl.dataset.visible = "false";
    translationEl.setAttribute("aria-hidden", "true");
    translationEl.textContent = turn.translation;
    textP.appendChild(translationEl);

    scriptArticle.appendChild(textP);

    const actions = document.createElement("div");
    actions.className = "turn-actions";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.setAttribute("aria-pressed", "false");
    playBtn.appendChild(createIcon("volume_up"));
    setButtonLabel(playBtn, t("practice.playTurnAria", { id: turn.id }));
    playBtn.addEventListener("click", () => handlePlayTurn(turn));
    actions.appendChild(playBtn);

    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.setAttribute("aria-pressed", "false");
    speakBtn.appendChild(createIcon("mic"));
    setButtonLabel(speakBtn, t("practice.speakTurnAria", { id: turn.id }));
    speakBtn.addEventListener("click", () => {
      void handleSpeakTurn(turn);
    });
    actions.appendChild(speakBtn);

    const translateBtn = document.createElement("button");
    translateBtn.type = "button";
    translateBtn.setAttribute("aria-expanded", "false");
    translateBtn.setAttribute("aria-pressed", "false");
    translateBtn.appendChild(createIcon("translate"));
    setButtonLabel(translateBtn, t("practice.showTranslationAria", { id: turn.id }));
    translateBtn.addEventListener("click", () => handleToggleTranslation(turn.id));
    actions.appendChild(translateBtn);

    scriptArticle.appendChild(actions);

    const statusCol = document.createElement("div");
    statusCol.className = "turn-status";

    const micLiveEl = document.createElement("span");
    micLiveEl.className = "mic-live-indicator";
    micLiveEl.dataset.active = "false";
    micLiveEl.setAttribute("aria-hidden", "true");
    micLiveEl.appendChild(createIcon("graphic_eq"));
    statusCol.appendChild(micLiveEl);

    const matchPctEl = document.createElement("span");
    matchPctEl.className = "match-pct";
    matchPctEl.setAttribute("aria-live", "polite");
    statusCol.appendChild(matchPctEl);

    scriptArticle.appendChild(statusCol);

    state.turnViews.set(turn.id, {
      utteranceEl,
      translationEl,
      playBtn,
      speakBtn,
      translateBtn,
      micLiveEl,
      matchPctEl,
    });
  }

  dom.dialogueList.replaceChildren(scriptArticle);
  dom.dialogueSection.hidden = false;
  refreshButtonCapabilities();
}

function rerenderAllUtterances() {
  if (!state.dialogue) {
    return;
  }
  for (const turn of state.dialogue.turns) {
    const view = state.turnViews.get(turn.id);
    const tState = state.turnState.get(turn.id);
    if (view && tState) {
      renderUtterance(
        view.utteranceEl,
        turn,
        state.displayMode,
        tState.matchResult,
        tState.ttsHighlighted
      );
    }
  }
}

function setDisplayMode(mode) {
  state.displayMode = mode === "plain" ? "plain" : "ruby";
  rerenderAllUtterances();
}

function refreshTtsVoice({ deferIfEmpty = false } = {}) {
  if (state.ttsGraceTimer !== null) {
    window.clearTimeout(state.ttsGraceTimer);
    state.ttsGraceTimer = null;
  }

  const voice = getChromeGoogleJapaneseVoice();
  state.ttsVoice = voice;

  if (voice !== null) {
    dom.ttsUnavailableNotice.hidden = true;
    refreshButtonCapabilities();
    return;
  }

  const voicesLoading =
    deferIfEmpty &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis.getVoices === "function" &&
    window.speechSynthesis.getVoices().length === 0;

  if (voicesLoading) {
    state.ttsGraceTimer = window.setTimeout(() => {
      state.ttsGraceTimer = null;
      refreshTtsVoice({ deferIfEmpty: false });
    }, VOICES_GRACE_MS);
  } else {
    dom.ttsUnavailableNotice.hidden = false;
  }

  refreshButtonCapabilities();
}

async function refreshSttStatus() {
  const availability = await checkOnDeviceSttAvailability();
  state.sttAvailability = availability;

  const sttReady = availability.supported && availability.status === "available";
  dom.sttUnavailableNotice.hidden = sttReady;
  refreshButtonCapabilities();
}

async function queryMicrophonePermission() {
  if (!navigator.permissions || typeof navigator.permissions.query !== "function") {
    state.micPermission = "unknown";
    return "unknown";
  }
  try {
    if (!state.micPermissionStatus) {
      const status = await navigator.permissions.query({ name: "microphone" });
      state.micPermissionStatus = status;
      status.addEventListener("change", () => {
        state.micPermission = status.state;
        if (status.state !== "granted" && state.autoSpeakEnabled) {
          state.autoSpeakEnabled = false;
          dom.toggleAutoSpeak.checked = false;
        }
        refreshButtonCapabilities();
      });
    }
    state.micPermission = state.micPermissionStatus.state;
    return state.micPermission;
  } catch {
    state.micPermission = "unknown";
    return "unknown";
  }
}

async function requestMicrophonePermission() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
    return false;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }
    await queryMicrophonePermission();
    if (state.micPermission === "unknown") {
      state.micPermission = "granted";
    }
    return state.micPermission === "granted";
  } catch {
    await queryMicrophonePermission();
    return false;
  }
}

async function handleToggleAutoSpeak() {
  clearError();
  if (!dom.toggleAutoSpeak.checked) {
    state.autoSpeakEnabled = false;
    return;
  }

  const canUseStt = state.sttAvailability.supported && state.sttAvailability.status === "available";
  if (!canUseStt) {
    state.autoSpeakEnabled = false;
    dom.toggleAutoSpeak.checked = false;
    return;
  }

  if (state.autoSpeakPending) {
    return;
  }
  state.autoSpeakPending = true;
  refreshButtonCapabilities();

  try {
    const perm = await queryMicrophonePermission();
    if (perm === "granted") {
      state.autoSpeakEnabled = true;
      dom.toggleAutoSpeak.checked = true;
      return;
    }
    if (perm === "denied") {
      state.autoSpeakEnabled = false;
      dom.toggleAutoSpeak.checked = false;
      showError(t("errors.micBlocked"));
      return;
    }

    const granted = await requestMicrophonePermission();
    if (granted) {
      state.autoSpeakEnabled = true;
      dom.toggleAutoSpeak.checked = true;
    } else {
      state.autoSpeakEnabled = false;
      dom.toggleAutoSpeak.checked = false;
      showError(t("errors.micRequired"));
    }
  } finally {
    state.autoSpeakPending = false;
    refreshButtonCapabilities();
  }
}

function populateDialogueDropdown() {
  const fragment = document.createDocumentFragment();
  for (const entry of SORTED_DIALOGUES) {
    const option = document.createElement("option");
    option.value = entry.file;
    option.textContent = entry.title;
    fragment.appendChild(option);
  }
  if (state.uploadedDialogue) {
    const uploadedOption = document.createElement("option");
    uploadedOption.value = UPLOADED_OPTION_VALUE;
    uploadedOption.textContent = t("practice.uploadedDialogueLabel", {
      topic: state.uploadedDialogue.topic,
    });
    fragment.appendChild(uploadedOption);
  }
  const uploadOption = document.createElement("option");
  uploadOption.value = UPLOAD_OPTION_VALUE;
  uploadOption.textContent = t("practice.uploadDialogueOption");
  fragment.appendChild(uploadOption);

  dom.dialogueSelect.replaceChildren(fragment);

  const defaultSelection = SORTED_DIALOGUES[0]?.file ?? "";
  const targetSelection = state.lastDialogueSelection || defaultSelection;
  if (targetSelection) {
    dom.dialogueSelect.value = targetSelection;
  }
}

async function handleDialogueFileUpload(file) {
  if (!file) {
    dom.dialogueSelect.value = state.lastDialogueSelection;
    return;
  }

  clearError();
  stopGuidedPlayback();

  const reqId = ++state.loadSeq;
  try {
    if (file.size === 0) {
      throw new ValidationError("Dialogue payload is empty.");
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new ValidationError(
        `File size (${file.size} bytes) exceeds the ${MAX_FILE_BYTES}-byte (100 KiB) limit.`
      );
    }

    const buffer = await file.slice(0, MAX_FILE_BYTES + 1).arrayBuffer();
    if (reqId !== state.loadSeq) {
      return;
    }

    const dialogue = parseAndValidateDialogueBytes(buffer);
    state.uploadedDialogue = dialogue;
    state.lastDialogueSelection = UPLOADED_OPTION_VALUE;
    populateDialogueDropdown();
    dom.dialogueSelect.value = UPLOADED_OPTION_VALUE;
    renderDialogue(dialogue);
  } catch (err) {
    if (reqId !== state.loadSeq) {
      return;
    }
    dom.dialogueSelect.value = state.lastDialogueSelection;
    showUploadError(err);
  } finally {
    dom.dialogueFileInput.value = "";
  }
}

function handleDialogueSelectChange() {
  const value = dom.dialogueSelect.value;
  if (value === UPLOAD_OPTION_VALUE) {
    dom.dialogueFileInput.value = "";
    dom.dialogueFileInput.click();
    return;
  }

  if (value === UPLOADED_OPTION_VALUE) {
    if (state.uploadedDialogue) {
      state.loadSeq += 1;
      clearError();
      stopGuidedPlayback();
      state.lastDialogueSelection = UPLOADED_OPTION_VALUE;
      renderDialogue(state.uploadedDialogue);
    } else {
      dom.dialogueSelect.value = state.lastDialogueSelection;
    }
    return;
  }

  void loadSelectedDialogue(value);
}

async function loadSelectedDialogue(fileName) {
  clearError();
  stopGuidedPlayback();

  const entry = SORTED_DIALOGUES.find((item) => item.file === fileName);
  if (!entry) {
    dom.dialogueSelect.value = state.lastDialogueSelection;
    showError(t("errors.dialogueNotFound"));
    return;
  }

  const reqId = ++state.loadSeq;
  try {
    const mod = await import(`../dialogues/${entry.file}`, { with: { type: "json" } });
    if (reqId !== state.loadSeq) {
      return;
    }
    const dialogue = validateDialogueObject(mod.default);
    state.lastDialogueSelection = entry.file;
    renderDialogue(dialogue);
  } catch (err) {
    if (reqId !== state.loadSeq) {
      return;
    }
    dom.dialogueSelect.value = state.lastDialogueSelection;
    const msg =
      err instanceof ValidationError
        ? t("errors.validationFailed", { message: err.message })
        : t("errors.loadFailed", { message: err.message });
    showError(msg);
  }
}

function clearSession() {
  state.loadSeq += 1;
  stopGuidedPlayback();

  state.dialogue = null;
  state.uploadedDialogue = null;
  state.lastDialogueSelection = SORTED_DIALOGUES[0]?.file ?? "";
  state.availableRoles = [];
  state.selectedRole = "";
  state.displayMode = "ruby";
  state.ttsRate = DEFAULT_TTS_RATE;
  state.autoSpeakEnabled = false;
  state.autoSpeakPending = false;
  state.turnState.clear();
  state.turnViews.clear();

  clearError();
  dom.dialogueFileInput.value = "";
  dom.dialogueTopic.textContent = "";
  dom.dialogueMeta.textContent = "";
  dom.dialogueList.replaceChildren();
  dom.roleSelect.replaceChildren();
  dom.dialogueSection.hidden = true;
  dom.toggleFurigana.checked = true;
  dom.toggleAutoSpeak.checked = false;
  dom.speechRate.value = String(DEFAULT_TTS_RATE);
  populateDialogueDropdown();
  refreshButtonCapabilities();
}

async function init() {
  try {
    await initI18n();
    applyStaticTranslations({ titleKey: "meta.homeTitle" });
  } catch (err) {
    console.warn("Failed to initialize localization:", err);
  }

  populateDialogueDropdown();
  dom.toggleFurigana.checked = true;
  dom.toggleAutoSpeak.checked = false;
  state.ttsRate = DEFAULT_TTS_RATE;
  dom.speechRate.value = String(DEFAULT_TTS_RATE);
  updateGuidedButtonView();

  dom.dialogueSelect.addEventListener("change", () => {
    handleDialogueSelectChange();
  });

  dom.dialogueFileInput.addEventListener("change", () => {
    const file = dom.dialogueFileInput.files?.[0] ?? null;
    void handleDialogueFileUpload(file);
  });

  dom.dialogueFileInput.addEventListener("cancel", () => {
    dom.dialogueSelect.value = state.lastDialogueSelection;
  });

  dom.roleSelect.addEventListener("change", () => {
    handleRoleChange();
  });

  dom.playDialogueBtn.addEventListener("click", () => {
    handlePlayDialogue();
  });

  dom.toggleFurigana.addEventListener("change", () => {
    setDisplayMode(dom.toggleFurigana.checked ? "ruby" : "plain");
  });

  dom.toggleAutoSpeak.addEventListener("change", () => {
    void handleToggleAutoSpeak();
  });

  dom.speechRate.addEventListener("input", () => {
    state.ttsRate = clampTtsRate(Number(dom.speechRate.value));
  });

  if ("speechSynthesis" in window && typeof window.speechSynthesis.addEventListener === "function") {
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      refreshTtsVoice({ deferIfEmpty: false });
    });
  }

  registerEphemeralLifecycle({
    onHide: clearSession,
    onRestore: () => {
      clearSession();
      refreshTtsVoice({ deferIfEmpty: true });
      void refreshSttStatus();
      void queryMicrophonePermission();
      if (SORTED_DIALOGUES.length > 0) {
        void loadSelectedDialogue(SORTED_DIALOGUES[0].file);
      }
    },
  });

  refreshTtsVoice({ deferIfEmpty: true });
  void refreshSttStatus();
  void queryMicrophonePermission();
  if (SORTED_DIALOGUES.length > 0) {
    void loadSelectedDialogue(SORTED_DIALOGUES[0].file);
  }
}

void init();
