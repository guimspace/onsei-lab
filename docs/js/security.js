/**
 * Runtime defense-in-depth lockdown loaded first on every Onsei page.
 * Supplements CSP by disabling raw HTML XSS sinks, JS network exfiltration APIs,
 * and persistent browser storage/cookie APIs without affecting native Chrome Speech APIs.
 */

function blockedError(apiName) {
  return new DOMException(`${apiName} is disabled by Onsei security policy.`, "SecurityError");
}

function lockMethod(target, prop, label) {
  if (!target || !(prop in target)) {
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(target, prop);
  if (desc && desc.configurable === false) {
    return;
  }
  try {
    Object.defineProperty(target, prop, {
      configurable: false,
      writable: false,
      value() {
        throw blockedError(label);
      },
    });
  } catch {
    // Ignore properties locked non-configurable by browser/host policy.
  }
}

function lockAccessor(target, prop, label) {
  if (!target || !(prop in target)) {
    return;
  }
  const desc = Object.getOwnPropertyDescriptor(target, prop);
  if (desc && desc.configurable === false) {
    return;
  }
  try {
    Object.defineProperty(target, prop, {
      configurable: false,
      get() {
        throw blockedError(label);
      },
      set() {
        throw blockedError(label);
      },
    });
  } catch {
    // Ignore properties locked non-configurable by browser/host policy.
  }
}

function enforceRuntimeSecurity() {
  const navigatorProto = globalThis.Navigator?.prototype;
  const elementProto = globalThis.Element?.prototype;
  const documentProto = globalThis.Document?.prototype;
  const shadowRootProto = globalThis.ShadowRoot?.prototype;
  const rangeProto = globalThis.Range?.prototype;
  const domParserProto = globalThis.DOMParser?.prototype;
  const historyProto = globalThis.History?.prototype;

  // 1. Anti-network lockdown (supplements CSP connect-src 'self' to block JS network APIs)
  for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"]) {
    lockMethod(globalThis, name, name);
  }
  lockMethod(navigatorProto, "sendBeacon", "navigator.sendBeacon");

  // 2. Anti-XSS & dynamic execution lockdown (supplements CSP script-src 'self')
  for (const sink of ["innerHTML", "outerHTML"]) {
    lockAccessor(elementProto, sink, `Element.prototype.${sink}`);
  }
  lockMethod(elementProto, "insertAdjacentHTML", "Element.prototype.insertAdjacentHTML");
  lockMethod(elementProto, "setHTMLUnsafe", "Element.prototype.setHTMLUnsafe");
  for (const method of ["write", "writeln"]) {
    lockMethod(documentProto, method, `document.${method}`);
  }
  lockMethod(globalThis.Document, "parseHTMLUnsafe", "Document.parseHTMLUnsafe");
  lockAccessor(shadowRootProto, "innerHTML", "ShadowRoot.prototype.innerHTML");
  lockMethod(shadowRootProto, "setHTMLUnsafe", "ShadowRoot.prototype.setHTMLUnsafe");
  lockMethod(
    rangeProto,
    "createContextualFragment",
    "Range.prototype.createContextualFragment"
  );
  lockMethod(domParserProto, "parseFromString", "DOMParser.prototype.parseFromString");
  lockMethod(globalThis, "eval", "eval");

  // 3. Anti-persistence / ephemeral session lockdown
  lockAccessor(documentProto, "cookie", "document.cookie");
  for (const store of ["cookieStore", "localStorage", "sessionStorage", "indexedDB", "caches"]) {
    lockAccessor(globalThis, store, store);
  }
  lockMethod(globalThis, "BroadcastChannel", "BroadcastChannel");
  lockAccessor(navigatorProto, "serviceWorker", "navigator.serviceWorker");
  lockAccessor(navigatorProto, "storage", "navigator.storage");
  for (const method of ["pushState", "replaceState"]) {
    lockMethod(historyProto, method, `history.${method}`);
  }
}

/**
 * Registers cleanup hooks so leaving a page or returning via bfcache
 * never retains previous session data in memory or DOM.
 */
export function registerEphemeralLifecycle({ onHide, onRestore } = {}) {
  window.addEventListener("pagehide", () => {
    onHide?.();
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      onRestore?.();
    }
  });
}

enforceRuntimeSecurity();
