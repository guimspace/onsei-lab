/**
 * Offline, self-contained UI localization for Onsei.
 * Resolves strictly against bundled docs/i18n/*.json locales with zero external calls
 * and zero browser translation libraries.
 */

export const DEFAULT_LOCALE = "en";

export const SUPPORTED_LOCALES = Object.freeze([
  Object.freeze({ code: "en", label: "English", file: "en.json" }),
  Object.freeze({ code: "pt-BR", label: "Português (Brasil)", file: "pt-BR.json" }),
]);

const PLACEHOLDER_SPLIT_RE = /(\{[a-zA-Z0-9_]+\})/g;
const PLACEHOLDER_NAME_RE = /^\{([a-zA-Z0-9_]+)\}$/;

let activeLocale = DEFAULT_LOCALE;
let activeMessages = Object.create(null);
let hasExplicitQueryLocale = false;

export function matchSupportedLocale(rawTag) {
  if (typeof rawTag !== "string") {
    return null;
  }
  const normalized = rawTag.trim().replace(/_/g, "-").toLowerCase();
  if (!normalized) {
    return null;
  }

  for (const entry of SUPPORTED_LOCALES) {
    if (entry.code.toLowerCase() === normalized) {
      return entry.code;
    }
  }

  const primarySubtag = normalized.split("-")[0];
  for (const entry of SUPPORTED_LOCALES) {
    if (entry.code.toLowerCase().split("-")[0] === primarySubtag) {
      return entry.code;
    }
  }

  return null;
}

export function resolveLocale({
  search = window.location.search,
  languages = navigator.languages,
  fallbackLanguage = navigator.language,
} = {}) {
  const params = new URLSearchParams(search);
  const queryLang = params.get("ln");
  const matchedQuery = matchSupportedLocale(queryLang);
  if (matchedQuery) {
    return { locale: matchedQuery, fromQuery: true };
  }

  const candidates = [];
  if (Array.isArray(languages)) {
    candidates.push(...languages);
  }
  if (typeof fallbackLanguage === "string") {
    candidates.push(fallbackLanguage);
  }

  for (const candidate of candidates) {
    const matched = matchSupportedLocale(candidate);
    if (matched) {
      return { locale: matched, fromQuery: false };
    }
  }

  return { locale: DEFAULT_LOCALE, fromQuery: false };
}

export function getCurrentLocale() {
  return activeLocale;
}

function lookupMessage(key) {
  if (typeof key !== "string" || !key) {
    return null;
  }
  const parts = key.split(".");
  let current = activeMessages;
  for (const part of parts) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, part)) {
      return null;
    }
    current = current[part];
  }
  return typeof current === "string" ? current : null;
}

export function hasMessage(key) {
  return lookupMessage(key) !== null;
}

export function t(key, vars = {}) {
  const template = lookupMessage(key);
  if (template === null) {
    return key;
  }
  const safeVars = vars && typeof vars === "object" ? vars : null;
  return template.replace(PLACEHOLDER_SPLIT_RE, (token) => {
    const match = PLACEHOLDER_NAME_RE.exec(token);
    if (!match) {
      return token;
    }
    const name = match[1];
    return safeVars && Object.hasOwn(safeVars, name) ? String(safeVars[name]) : token;
  });
}

export function formatRichMessage(key, slotNodes = {}) {
  const template = lookupMessage(key) ?? key;
  const safeSlots = slotNodes && typeof slotNodes === "object" ? slotNodes : null;
  const fragment = document.createDocumentFragment();
  const parts = template.split(PLACEHOLDER_SPLIT_RE);

  for (const part of parts) {
    if (!part) {
      continue;
    }
    const match = PLACEHOLDER_NAME_RE.exec(part);
    if (match) {
      const slotName = match[1];
      if (safeSlots && Object.hasOwn(safeSlots, slotName) && safeSlots[slotName] instanceof Node) {
        fragment.appendChild(safeSlots[slotName]);
        continue;
      }
    }
    fragment.appendChild(document.createTextNode(part));
  }

  return fragment;
}

export function buildLocaleHref(rawHref, locale = activeLocale) {
  if (typeof rawHref !== "string" || !rawHref) {
    return rawHref;
  }
  try {
    const base = new URL(window.location.href);
    const url = new URL(rawHref, base);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.origin !== base.origin
    ) {
      return rawHref;
    }
    const safeLocale = matchSupportedLocale(locale) ?? DEFAULT_LOCALE;
    url.searchParams.set("ln", safeLocale);
    const safePath = `/${url.pathname.replace(/^\/+/, "")}`;
    return `${safePath}${url.search}${url.hash}`;
  } catch {
    return rawHref;
  }
}

export function renderLanguageSwitcher(container) {
  if (!container) {
    return;
  }
  if (hasMessage("meta.switcherLabel")) {
    container.setAttribute("aria-label", t("meta.switcherLabel"));
  } else if (!container.hasAttribute("aria-label")) {
    container.setAttribute("aria-label", "Language");
  }

  const list = document.createElement("ul");
  list.className = "lang-list";

  SUPPORTED_LOCALES.forEach((entry, index) => {
    if (index > 0) {
      list.appendChild(document.createTextNode(" "));
    }
    const item = document.createElement("li");
    const link = document.createElement("a");
    link.setAttribute("href", `?ln=${encodeURIComponent(entry.code)}`);
    link.setAttribute("hreflang", entry.code);
    link.setAttribute("lang", entry.code);
    link.textContent = entry.label;
    if (entry.code === activeLocale) {
      link.setAttribute("aria-current", "page");
    }
    item.appendChild(link);
    list.appendChild(item);
  });

  container.replaceChildren(list);
}

export function applyStaticTranslations({ titleKey } = {}) {
  document.documentElement.lang = activeLocale;
  if (titleKey && hasMessage(titleKey)) {
    document.title = t(titleKey);
  }

  for (const el of document.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    if (key && hasMessage(key)) {
      el.textContent = t(key);
    }
  }

  for (const el of document.querySelectorAll("[data-i18n-rich]")) {
    const key = el.getAttribute("data-i18n-rich");
    if (!key || !hasMessage(key)) {
      continue;
    }
    const slotNodes = Object.create(null);
    for (const child of el.querySelectorAll("[data-i18n-slot]")) {
      const slotName = child.getAttribute("data-i18n-slot");
      if (slotName) {
        slotNodes[slotName] = child;
      }
    }
    el.replaceChildren(formatRichMessage(key, slotNodes));
  }

  if (hasExplicitQueryLocale) {
    for (const anchor of document.querySelectorAll("a[data-preserve-ln]")) {
      const href = anchor.getAttribute("href");
      if (href) {
        anchor.setAttribute("href", buildLocaleHref(href, activeLocale));
      }
    }
  }

  const switcher = document.getElementById("lang-switcher");
  if (switcher) {
    renderLanguageSwitcher(switcher);
  }
}

async function loadLocaleMessages(entry) {
  const mod = await import(`../i18n/${entry.file}`, { with: { type: "json" } });
  if (!mod || !mod.default || typeof mod.default !== "object" || Array.isArray(mod.default)) {
    throw new Error(`Invalid locale bundle for ${entry.code}`);
  }
  return mod.default;
}

export async function initI18n() {
  const resolved = resolveLocale();
  activeLocale = resolved.locale;
  hasExplicitQueryLocale = resolved.fromQuery;

  const defaultEntry = SUPPORTED_LOCALES.find((item) => item.code === DEFAULT_LOCALE);
  const entry =
    SUPPORTED_LOCALES.find((item) => item.code === activeLocale) ?? defaultEntry;

  if (!entry) {
    activeLocale = DEFAULT_LOCALE;
    activeMessages = Object.create(null);
    console.warn("No supported locale configuration found.");
    return activeLocale;
  }

  try {
    activeMessages = await loadLocaleMessages(entry);
    return activeLocale;
  } catch (err) {
    if (entry.code !== DEFAULT_LOCALE && defaultEntry) {
      console.warn(
        `Failed to load locale "${entry.code}"; falling back to "${DEFAULT_LOCALE}".`,
        err
      );
      activeLocale = DEFAULT_LOCALE;
      try {
        activeMessages = await loadLocaleMessages(defaultEntry);
        return activeLocale;
      } catch (fallbackErr) {
        activeMessages = Object.create(null);
        console.warn(
          `Failed to load fallback locale "${DEFAULT_LOCALE}".`,
          fallbackErr
        );
        return activeLocale;
      }
    }
    activeLocale = DEFAULT_LOCALE;
    activeMessages = Object.create(null);
    console.warn(`Failed to load locale "${entry.code}".`, err);
    return activeLocale;
  }
}
