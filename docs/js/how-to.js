import { registerEphemeralLifecycle } from "./security.js";
import { applyStaticTranslations, initI18n, t } from "./i18n.js";
import {
  checkOnDeviceSttAvailability,
  getChromeGoogleJapaneseVoice,
  installOnDeviceJapanesePack,
} from "./speech.js";

const VOICES_GRACE_MS = 150;

const dom = {
  ttsStatus: document.getElementById("tts-status"),
  ttsUnavailableHelp: document.getElementById("tts-unavailable-help"),
  sttStatus: document.getElementById("stt-status"),
  installSttBtn: document.getElementById("install-stt-btn"),
  sttInstallFeedback: document.getElementById("stt-install-feedback"),
  sttUnavailableHelp: document.getElementById("stt-unavailable-help"),
};

let ttsGraceTimer = null;
let sttSeq = 0;
let isInstallingStt = false;

function refreshTtsStatus({ deferIfEmpty = false } = {}) {
  if (ttsGraceTimer !== null) {
    window.clearTimeout(ttsGraceTimer);
    ttsGraceTimer = null;
  }

  const voice = getChromeGoogleJapaneseVoice();
  if (voice !== null) {
    dom.ttsStatus.textContent = t("howTo.available");
    dom.ttsUnavailableHelp.hidden = true;
    return;
  }

  const voicesLoading =
    deferIfEmpty &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis.getVoices === "function" &&
    window.speechSynthesis.getVoices().length === 0;

  if (voicesLoading) {
    ttsGraceTimer = window.setTimeout(() => {
      ttsGraceTimer = null;
      refreshTtsStatus({ deferIfEmpty: false });
    }, VOICES_GRACE_MS);
    return;
  }

  dom.ttsStatus.textContent = t("howTo.unavailable");
  dom.ttsUnavailableHelp.hidden = false;
}

function setSttCheckingView() {
  dom.sttStatus.textContent = t("howTo.checking");
  dom.installSttBtn.hidden = true;
  dom.installSttBtn.disabled = false;
  dom.installSttBtn.textContent = t("howTo.installBtn");
  dom.sttInstallFeedback.textContent = "";
  dom.sttInstallFeedback.hidden = true;
  dom.sttUnavailableHelp.hidden = true;
}

function showSttFeedback(message) {
  dom.sttInstallFeedback.textContent = message;
  dom.sttInstallFeedback.hidden = false;
  dom.sttUnavailableHelp.hidden = true;
}

function showSttUnavailableHelp() {
  dom.installSttBtn.hidden = true;
  dom.installSttBtn.disabled = false;
  dom.installSttBtn.textContent = t("howTo.installBtn");
  dom.sttInstallFeedback.textContent = "";
  dom.sttInstallFeedback.hidden = true;
  dom.sttUnavailableHelp.hidden = false;
}

function applySttAvailabilityView(availability) {
  const isAvailable = availability.supported && availability.status === "available";
  dom.sttStatus.textContent = isAvailable ? t("howTo.available") : t("howTo.unavailable");

  if (isAvailable) {
    dom.installSttBtn.hidden = true;
    dom.installSttBtn.disabled = false;
    dom.installSttBtn.textContent = t("howTo.installBtn");
    showSttFeedback(t("howTo.sttInstalled"));
    return;
  }

  const canAutoInstall =
    availability.supported &&
    availability.canInstall &&
    (availability.status === "downloadable" || availability.status === "downloading");

  if (canAutoInstall) {
    const isDownloading = availability.status === "downloading";
    dom.installSttBtn.hidden = false;
    dom.installSttBtn.disabled = isDownloading;
    dom.installSttBtn.textContent = isDownloading ? t("howTo.installingBtn") : t("howTo.installBtn");
    dom.sttInstallFeedback.textContent = "";
    dom.sttInstallFeedback.hidden = true;
    dom.sttUnavailableHelp.hidden = true;
    return;
  }

  showSttUnavailableHelp();
}

async function refreshSttStatus() {
  const reqId = ++sttSeq;
  setSttCheckingView();

  const availability = await checkOnDeviceSttAvailability();
  if (reqId !== sttSeq) {
    return;
  }
  applySttAvailabilityView(availability);
}

async function handleInstallStt() {
  if (isInstallingStt) {
    return;
  }
  isInstallingStt = true;
  const reqId = ++sttSeq;

  dom.installSttBtn.disabled = true;
  dom.installSttBtn.textContent = t("howTo.installingBtn");
  dom.sttInstallFeedback.textContent = "";
  dom.sttInstallFeedback.hidden = true;
  dom.sttUnavailableHelp.hidden = true;

  try {
    const result = await installOnDeviceJapanesePack();
    if (reqId !== sttSeq) {
      return;
    }

    if (result.ok) {
      dom.sttStatus.textContent = t("howTo.available");
      dom.installSttBtn.hidden = true;
      dom.installSttBtn.disabled = false;
      dom.installSttBtn.textContent = t("howTo.installBtn");
      showSttFeedback(t("howTo.sttReady"));
      return;
    }

    const availability = result.availability ?? (await checkOnDeviceSttAvailability());
    if (reqId !== sttSeq) {
      return;
    }
    const isAvailable = availability.supported && availability.status === "available";
    dom.sttStatus.textContent = isAvailable ? t("howTo.available") : t("howTo.unavailable");
    if (isAvailable) {
      dom.installSttBtn.hidden = true;
      dom.installSttBtn.disabled = false;
      dom.installSttBtn.textContent = t("howTo.installBtn");
      showSttFeedback(t("howTo.sttReady"));
      return;
    }

    showSttUnavailableHelp();
  } finally {
    isInstallingStt = false;
  }
}

async function init() {
  try {
    await initI18n();
    applyStaticTranslations({ titleKey: "meta.howToTitle" });
  } catch (err) {
    console.warn("Failed to initialize localization:", err);
  }

  dom.installSttBtn.addEventListener("click", () => {
    void handleInstallStt();
  });

  if ("speechSynthesis" in window && typeof window.speechSynthesis.addEventListener === "function") {
    window.speechSynthesis.addEventListener("voiceschanged", () => {
      refreshTtsStatus({ deferIfEmpty: false });
    });
  }

  registerEphemeralLifecycle({
    onHide: () => {
      sttSeq += 1;
      isInstallingStt = false;
      setSttCheckingView();
    },
    onRestore: () => {
      isInstallingStt = false;
      refreshTtsStatus({ deferIfEmpty: true });
      void refreshSttStatus();
    },
  });

  refreshTtsStatus({ deferIfEmpty: true });
  void refreshSttStatus();
}

void init();
