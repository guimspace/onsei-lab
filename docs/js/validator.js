export const MAX_FILE_BYTES = 102400; // 100 KiB hard limit before decoding/parsing
export const MAX_JSON_DEPTH = 16; // Valid Schema v3 max depth is 5
export const EXPECTED_SCHEMA_VERSION = 3;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ROOT_REQUIRED_KEYS = [
  "schema_version",
  "topic",
  "translation_language",
  "turns",
];
const ROOT_OPTIONAL_KEYS = ["register"];

const TURN_REQUIRED_KEYS = [
  "id",
  "role",
  "speaker",
  "text",
  "translation",
  "segments",
  "accepted_variants",
];

const SEGMENT_REQUIRED_KEYS = ["surface"];
const SEGMENT_OPTIONAL_KEYS = ["reading"];

// Kanji detection covering standard CJK, compatibility ideographs, 々 (U+3005), and 〇 (U+3007).
export const HAS_HAN_RE = /\p{Script=Han}/u;

// Strict safe ASCII identifier for turns[].role and reserved root.register (1 to 32 chars).
const SAFE_ASCII_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

// Strict hiragana reading pattern per Schema v3 Specification.
const READING_RE = /^[\u3041-\u3096ー]+$/u;

// Strict RFC 5646 Section 2.1 langtag pattern per Schema v3 Specification.
const RFC5646_LANGTAG_RE =
  /^([A-Za-z]{2,3}(-[A-Za-z]{3}){0,3}|[A-Za-z]{4}|[A-Za-z]{5,8})(-[A-Za-z]{4})?(-([A-Za-z]{2}|[0-9]{3}))?(-([A-Za-z0-9]{5,8}|[0-9][A-Za-z0-9]{3}))*(-[0-9A-WY-Za-wy-z](-[A-Za-z0-9]{2,8})+)*(-x(-[A-Za-z0-9]{1,8})+)?$/;

// Defense-in-depth denylist: markup/brackets, control chars, and UTF-16 surrogates.
const FORBIDDEN_BASE_RE = /[<>/\\`{}\[\]\p{Cc}\p{Cs}]/u;
const FORBIDDEN_CF_ALL_RE = /\p{Cf}/u;
const FORBIDDEN_CF_EXCEPT_ZWNJ_RE = /(?!\u200C)\p{Cf}/u;
const LONE_SURROGATE_RE = /\p{Cs}/u;
const ERROR_KEY_ESCAPE_RE = /[\p{Cc}\p{Cf}\p{Cs}]/u;
const MAX_ERROR_KEY_CHARS = 64;

// Cap consecutive combining marks to at most 3 per base character (prevents combining-mark flooding).
const EXCESSIVE_COMBINING_MARKS_RE = /\p{M}{4}/u;

// Strict allowlist for Japanese dialogue text, surfaces, variants, and topic.
const SAFE_JAPANESE_TEXT_RE =
  /^[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ーA-Za-z0-9Ａ-Ｚａ-ｚ０-９ 。、．，！？!?.,:;'"’‘“”\-–—～〜・…「」『』（）()¥￥$€£%％°℃&]+$/u;

// Strict allowlist for natural translations and speaker names in any RFC 5646 human language.
const SAFE_TRANSLATION_TEXT_RE =
  /^[\p{L}\p{M}\p{N} 。、．，！？!?.,:;'"’‘“”\-–—～〜・…「」『』（）()¥￥$€£%％°℃&¡¿«»„؟،؛״־\u200C]+$/u;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
  }
}

function codePointLength(str) {
  return [...str].length;
}

function formatKeyForError(key) {
  const chars = [...String(key)];
  const truncated = chars.length > MAX_ERROR_KEY_CHARS;
  const slice = truncated ? chars.slice(0, MAX_ERROR_KEY_CHARS) : chars;
  const escaped = slice
    .map((ch) => {
      if (ch === "\\" || ch === '"') {
        return `\\${ch}`;
      }
      if (ERROR_KEY_ESCAPE_RE.test(ch)) {
        return `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
      }
      return ch;
    })
    .join("");
  return truncated ? `${escaped}…` : escaped;
}

function parseHex4(text, pos) {
  if (pos + 4 > text.length) {
    return -1;
  }
  let code = 0;
  for (let i = 0; i < 4; i += 1) {
    const ch = text.charCodeAt(pos + i);
    let digit = -1;
    if (ch >= 0x30 && ch <= 0x39) {
      digit = ch - 0x30;
    } else if (ch >= 0x41 && ch <= 0x46) {
      digit = ch - 0x41 + 10;
    } else if (ch >= 0x61 && ch <= 0x66) {
      digit = ch - 0x61 + 10;
    } else {
      return -1;
    }
    code = (code << 4) | digit;
  }
  return code;
}

/**
 * Lightweight linear-time RFC 8259 / I-JSON pre-scanner executed before JSON.parse().
 * Rejects excessive nesting depth (> 16), unpaired \uD800-\uDFFF surrogate escapes,
 * and duplicate object member names (after JSON string unescaping).
 */
export function scanJsonTextSafety(text) {
  if (typeof text !== "string") {
    throw new ValidationError("JSON input must be a string.");
  }
  if (LONE_SURROGATE_RE.test(text)) {
    throw new ValidationError("JSON text contains an unpaired UTF-16 surrogate.");
  }

  const stack = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i];

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "{") {
      if (stack.length >= MAX_JSON_DEPTH) {
        throw new ValidationError(
          `JSON nesting depth exceeds maximum allowed depth of ${MAX_JSON_DEPTH}.`
        );
      }
      stack.push({ type: "object", expectKey: true, keys: new Set() });
      i += 1;
      continue;
    }

    if (ch === "[") {
      if (stack.length >= MAX_JSON_DEPTH) {
        throw new ValidationError(
          `JSON nesting depth exceeds maximum allowed depth of ${MAX_JSON_DEPTH}.`
        );
      }
      stack.push({ type: "array", expectKey: false, keys: null });
      i += 1;
      continue;
    }

    if (ch === "}" || ch === "]") {
      if (stack.length > 0) {
        stack.pop();
      }
      i += 1;
      continue;
    }

    if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top && top.type === "object") {
        top.expectKey = true;
      }
      i += 1;
      continue;
    }

    if (ch === ":") {
      const top = stack[stack.length - 1];
      if (top && top.type === "object") {
        top.expectKey = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      const top = stack[stack.length - 1];
      const isObjectKey = Boolean(top && top.type === "object" && top.expectKey);
      let decoded = isObjectKey ? "" : null;
      i += 1;

      while (i < len) {
        const c = text[i];
        if (c === '"') {
          i += 1;
          break;
        }
        if (c === "\\") {
          i += 1;
          if (i >= len) {
            throw new ValidationError("Invalid JSON escape sequence.");
          }
          const esc = text[i];
          if (esc === "u") {
            const unit = parseHex4(text, i + 1);
            if (unit < 0) {
              throw new ValidationError("Invalid JSON \\uXXXX escape sequence.");
            }
            if (unit >= 0xd800 && unit <= 0xdbff) {
              // High surrogate MUST be followed immediately by a valid low surrogate escape.
              if (text[i + 5] !== "\\" || text[i + 6] !== "u") {
                throw new ValidationError(
                  "JSON string contains an unpaired UTF-16 high surrogate escape."
                );
              }
              const low = parseHex4(text, i + 7);
              if (low < 0xdc00 || low > 0xdfff) {
                throw new ValidationError(
                  "JSON string contains an unpaired UTF-16 high surrogate escape."
                );
              }
              if (isObjectKey) {
                const cp = 0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00);
                decoded += String.fromCodePoint(cp);
              }
              i += 11;
              continue;
            }
            if (unit >= 0xdc00 && unit <= 0xdfff) {
              throw new ValidationError(
                "JSON string contains an unpaired UTF-16 low surrogate escape."
              );
            }
            if (isObjectKey) {
              decoded += String.fromCharCode(unit);
            }
            i += 5;
            continue;
          }
          if (isObjectKey) {
            if (esc === '"' || esc === "\\" || esc === "/") {
              decoded += esc;
            } else if (esc === "b") {
              decoded += "\b";
            } else if (esc === "f") {
              decoded += "\f";
            } else if (esc === "n") {
              decoded += "\n";
            } else if (esc === "r") {
              decoded += "\r";
            } else if (esc === "t") {
              decoded += "\t";
            } else {
              decoded += esc;
            }
          }
          i += 1;
          continue;
        }
        if (isObjectKey) {
          decoded += c;
        }
        i += 1;
      }

      if (isObjectKey) {
        if (top.keys.has(decoded)) {
          throw new ValidationError(`Duplicate JSON object key "${formatKeyForError(decoded)}".`);
        }
        top.keys.add(decoded);
        top.expectKey = false;
      }
      continue;
    }

    i += 1;
  }
}

function assertPlainObjectKeys(value, requiredKeys, optionalKeys, path) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${path} must be a JSON object.`);
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    throw new ValidationError(`${path} has an invalid prototype.`);
  }

  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const ownKeys = Object.getOwnPropertyNames(value);

  for (const key of ownKeys) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new ValidationError(`${path} contains forbidden key "${key}".`);
    }
    if (!allowed.has(key)) {
      throw new ValidationError(`${path} contains unknown key "${formatKeyForError(key)}".`);
    }
  }

  for (const key of requiredKeys) {
    if (!Object.hasOwn(value, key)) {
      throw new ValidationError(`${path} is missing required key "${key}".`);
    }
  }
}

function assertSanitizedString(
  value,
  minLen,
  maxLen,
  allowlistRe,
  path,
  { allowZwnj = false } = {}
) {
  if (typeof value !== "string") {
    throw new ValidationError(`${path} must be a string.`);
  }
  if (FORBIDDEN_BASE_RE.test(value)) {
    throw new ValidationError(
      `${path} contains disallowed markup, bracket, control, or surrogate characters.`
    );
  }
  const cfRe = allowZwnj ? FORBIDDEN_CF_EXCEPT_ZWNJ_RE : FORBIDDEN_CF_ALL_RE;
  if (cfRe.test(value)) {
    throw new ValidationError(`${path} contains disallowed format or directional characters.`);
  }
  if (value !== value.normalize("NFC")) {
    throw new ValidationError(`${path} must be in Unicode Normalization Form C (NFC).`);
  }
  if (EXCESSIVE_COMBINING_MARKS_RE.test(value)) {
    throw new ValidationError(`${path} contains too many consecutive combining marks.`);
  }
  const len = codePointLength(value);
  if (len < minLen || len > maxLen) {
    throw new ValidationError(
      `${path} length must be between ${minLen} and ${maxLen} characters (got ${len}).`
    );
  }
  if (value.trim().length === 0) {
    throw new ValidationError(`${path} must not be blank.`);
  }
  if (!allowlistRe.test(value)) {
    throw new ValidationError(
      `${path} contains characters outside the permitted allowlist.`
    );
  }
  return value;
}

function assertSafeAsciiId(value, path) {
  if (typeof value !== "string") {
    throw new ValidationError(`${path} must be a string.`);
  }
  if (FORBIDDEN_BASE_RE.test(value) || FORBIDDEN_CF_ALL_RE.test(value)) {
    throw new ValidationError(`${path} contains disallowed characters.`);
  }
  if (!SAFE_ASCII_ID_RE.test(value)) {
    throw new ValidationError(
      `${path} must be 1 to 32 safe ASCII identifier characters (letters, digits, _, -).`
    );
  }
  return value;
}

function validateSegment(rawSeg, turnIndex, segIndex) {
  const path = `turns[${turnIndex}].segments[${segIndex}]`;
  assertPlainObjectKeys(rawSeg, SEGMENT_REQUIRED_KEYS, SEGMENT_OPTIONAL_KEYS, path);

  const surface = assertSanitizedString(
    rawSeg.surface,
    1,
    100,
    SAFE_JAPANESE_TEXT_RE,
    `${path}.surface`
  );

  const hasKanji = HAS_HAN_RE.test(surface);
  const hasReading = Object.hasOwn(rawSeg, "reading");

  if (hasKanji && !hasReading) {
    throw new ValidationError(
      `${path}.reading is required because surface "${surface}" contains kanji.`
    );
  }
  if (!hasKanji && hasReading) {
    throw new ValidationError(
      `${path}.reading must not be present because surface "${surface}" contains no kanji.`
    );
  }

  if (hasReading) {
    const reading = rawSeg.reading;
    if (typeof reading !== "string") {
      throw new ValidationError(`${path}.reading must be a string.`);
    }
    if (FORBIDDEN_BASE_RE.test(reading) || FORBIDDEN_CF_ALL_RE.test(reading)) {
      throw new ValidationError(`${path}.reading contains disallowed characters.`);
    }
    if (reading !== reading.normalize("NFC")) {
      throw new ValidationError(`${path}.reading must be in Unicode Normalization Form C (NFC).`);
    }
    const len = codePointLength(reading);
    if (len < 1 || len > 100) {
      throw new ValidationError(
        `${path}.reading length must be between 1 and 100 characters.`
      );
    }
    if (!READING_RE.test(reading)) {
      throw new ValidationError(
        `${path}.reading must contain only hiragana or prolonged sound mark (ー).`
      );
    }
    return Object.freeze({ surface, reading });
  }

  return Object.freeze({ surface });
}

function validateTurn(rawTurn, index) {
  const path = `turns[${index}]`;
  assertPlainObjectKeys(rawTurn, TURN_REQUIRED_KEYS, [], path);

  const expectedId = index + 1;
  const turnId = rawTurn.id;
  if (!Number.isInteger(turnId) || turnId !== expectedId) {
    throw new ValidationError(
      `${path}.id must be a strictly sequential integer equal to ${expectedId}.`
    );
  }

  const role = assertSafeAsciiId(rawTurn.role, `${path}.role`);

  const speaker = assertSanitizedString(
    rawTurn.speaker,
    1,
    40,
    SAFE_TRANSLATION_TEXT_RE,
    `${path}.speaker`,
    { allowZwnj: true }
  );

  const text = assertSanitizedString(
    rawTurn.text,
    1,
    300,
    SAFE_JAPANESE_TEXT_RE,
    `${path}.text`
  );

  const translation = assertSanitizedString(
    rawTurn.translation,
    1,
    300,
    SAFE_TRANSLATION_TEXT_RE,
    `${path}.translation`,
    { allowZwnj: true }
  );

  const rawSegments = rawTurn.segments;
  if (!Array.isArray(rawSegments)) {
    throw new ValidationError(`${path}.segments must be an array.`);
  }
  if (rawSegments.length < 1 || rawSegments.length > 100) {
    throw new ValidationError(`${path}.segments must contain 1 to 100 items.`);
  }

  const segments = [];
  for (let segIdx = 0; segIdx < rawSegments.length; segIdx += 1) {
    if (!Object.hasOwn(rawSegments, segIdx)) {
      throw new ValidationError(`${path}.segments[${segIdx}] must not be empty.`);
    }
    segments.push(validateSegment(rawSegments[segIdx], index, segIdx));
  }

  const joinedSurface = segments.map((s) => s.surface).join("");
  if (joinedSurface !== text) {
    throw new ValidationError(
      `${path}.segments surface concatenation does not strictly equal ${path}.text.`
    );
  }

  const rawVariants = rawTurn.accepted_variants;
  if (!Array.isArray(rawVariants)) {
    throw new ValidationError(`${path}.accepted_variants must be an array.`);
  }
  if (rawVariants.length > 10) {
    throw new ValidationError(
      `${path}.accepted_variants must contain at most 10 items.`
    );
  }

  const acceptedVariants = [];
  for (let vIdx = 0; vIdx < rawVariants.length; vIdx += 1) {
    if (!Object.hasOwn(rawVariants, vIdx)) {
      throw new ValidationError(`${path}.accepted_variants[${vIdx}] must not be empty.`);
    }
    acceptedVariants.push(
      assertSanitizedString(
        rawVariants[vIdx],
        1,
        300,
        SAFE_JAPANESE_TEXT_RE,
        `${path}.accepted_variants[${vIdx}]`
      )
    );
  }

  return Object.freeze({
    id: turnId,
    role,
    speaker,
    text,
    translation,
    segments: Object.freeze(segments),
    accepted_variants: Object.freeze(acceptedVariants),
  });
}

export function validateDialogueObject(raw) {
  assertPlainObjectKeys(raw, ROOT_REQUIRED_KEYS, ROOT_OPTIONAL_KEYS, "root");

  const schemaVersion = raw.schema_version;
  if (!Number.isInteger(schemaVersion) || schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new ValidationError(
      `root.schema_version must be integer ${EXPECTED_SCHEMA_VERSION}.`
    );
  }

  const topic = assertSanitizedString(
    raw.topic,
    1,
    100,
    SAFE_JAPANESE_TEXT_RE,
    "root.topic"
  );

  const hasRegister = Object.hasOwn(raw, "register");
  const register = hasRegister ? assertSafeAsciiId(raw.register, "root.register") : undefined;

  const translationLanguage = raw.translation_language;
  if (
    typeof translationLanguage !== "string" ||
    translationLanguage.length < 2 ||
    translationLanguage.length > 35 ||
    FORBIDDEN_BASE_RE.test(translationLanguage) ||
    FORBIDDEN_CF_ALL_RE.test(translationLanguage) ||
    !RFC5646_LANGTAG_RE.test(translationLanguage)
  ) {
    throw new ValidationError(
      'root.translation_language must be a valid RFC 5646 (BCP 47) tag (for example, "en-US" or "pt-BR").'
    );
  }

  const rawTurns = raw.turns;
  if (!Array.isArray(rawTurns)) {
    throw new ValidationError("root.turns must be an array.");
  }
  if (rawTurns.length < 2 || rawTurns.length > 40) {
    throw new ValidationError("root.turns must contain 2 to 40 turn objects.");
  }

  const turns = [];
  for (let idx = 0; idx < rawTurns.length; idx += 1) {
    if (!Object.hasOwn(rawTurns, idx)) {
      throw new ValidationError(`root.turns[${idx}] must not be empty.`);
    }
    turns.push(validateTurn(rawTurns[idx], idx));
  }

  const validated = {
    schema_version: schemaVersion,
    topic,
    translation_language: translationLanguage,
    turns: Object.freeze(turns),
  };
  if (hasRegister) {
    validated.register = register;
  }

  return Object.freeze(validated);
}

export function parseAndValidateDialogueBytes(buffer) {
  if (!(buffer instanceof ArrayBuffer)) {
    throw new ValidationError("Input data must be an ArrayBuffer.");
  }
  if (buffer.byteLength === 0) {
    throw new ValidationError("Dialogue payload is empty.");
  }
  if (buffer.byteLength > MAX_FILE_BYTES) {
    throw new ValidationError(
      `File size (${buffer.byteLength} bytes) exceeds the ${MAX_FILE_BYTES}-byte (100 KiB) limit.`
    );
  }

  // Deterministic BOM rejection per Schema v3 §2.2.
  const bytes = new Uint8Array(buffer);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new ValidationError("File must not begin with a UTF-8 Byte Order Mark (BOM).");
  }

  let decoded;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new ValidationError(
      "File is not valid UTF-8. Save the JSON file as UTF-8 and try again."
    );
  }

  scanJsonTextSafety(decoded);

  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch (err) {
    throw new ValidationError(`Invalid JSON syntax: ${err.message}`);
  }

  return validateDialogueObject(parsed);
}
