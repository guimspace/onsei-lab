const PUNCT_AND_SPACE_RE =
  /[。、．，！？!?.,:;'"’‘“”\-–—～〜・…「」『』（）()\s]/gu;

export function normalizeForMatching(str) {
  return str.normalize("NFKC").replace(PUNCT_AND_SPACE_RE, "").toLowerCase();
}

export function katakanaToHiragana(str) {
  let out = "";
  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code >= 0x30a1 && code <= 0x30f6) {
      out += String.fromCodePoint(code - 0x60);
    } else {
      out += ch;
    }
  }
  return out;
}

function isNoiseChar(ch) {
  return normalizeForMatching(ch).length === 0;
}

/**
 * Matches spoken Japanese STT transcript against a user turn.
 * Strictly ignores turn.translation (visual-only).
 *
 * Returns:
 * {
 *   fullMatch: boolean,
 *   matchedRatio: number (0..1),
 *   segmentMatches: Array<{ full: boolean, charFlags: boolean[] }>
 * }
 */
export function matchTranscriptToTurn(turn, rawTranscript) {
  const normTranscript = normalizeForMatching(rawTranscript || "");
  const hiraTranscript = katakanaToHiragana(normTranscript);

  if (normTranscript.length === 0) {
    return {
      fullMatch: false,
      matchedRatio: 0,
      segmentMatches: turn.segments.map((seg) => {
        const chars = [...seg.surface];
        return { full: false, charFlags: chars.map(() => false) };
      }),
    };
  }

  // Fast path: full match against canonical text, accepted_variants, or full hiragana reading.
  const fullReading = turn.segments
    .map((seg) => seg.reading ?? seg.surface)
    .join("");
  const normCandidates = [
    normalizeForMatching(turn.text),
    ...turn.accepted_variants.map((v) => normalizeForMatching(v)),
  ].filter(Boolean);
  const hiraCandidates = [
    katakanaToHiragana(normalizeForMatching(fullReading)),
    ...normCandidates.map((c) => katakanaToHiragana(c)),
  ].filter(Boolean);

  const isExactFull =
    normCandidates.includes(normTranscript) ||
    hiraCandidates.includes(hiraTranscript);

  if (isExactFull) {
    return {
      fullMatch: true,
      matchedRatio: 1,
      segmentMatches: turn.segments.map((seg) => {
        const chars = [...seg.surface];
        return { full: true, charFlags: chars.map(() => true) };
      }),
    };
  }

  // Incremental sequential alignment over segments for live partial highlighting.
  const normChars = [...normTranscript];
  const hiraChars = [...hiraTranscript];
  let cursor = 0;

  let totalMeaningful = 0;
  let matchedMeaningful = 0;

  const segmentMatches = turn.segments.map((seg) => {
    const surfaceChars = [...seg.surface];

    if (seg.reading) {
      const surfNorm = [...normalizeForMatching(seg.surface)];
      const readHira = [...katakanaToHiragana(normalizeForMatching(seg.reading))];
      const weight = Math.max(1, surfNorm.length);
      totalMeaningful += weight;

      const remainingNorm = normChars.slice(cursor).join("");
      const remainingHira = hiraChars.slice(cursor).join("");

      const surfStr = surfNorm.join("");
      const readStr = readHira.join("");

      const surfIdx = surfStr ? remainingNorm.indexOf(surfStr) : -1;
      const readIdx = readStr ? remainingHira.indexOf(readStr) : -1;

      let matched = false;
      if (surfIdx !== -1 && (readIdx === -1 || surfIdx <= readIdx)) {
        cursor += [...remainingNorm.slice(0, surfIdx)].length + surfNorm.length;
        matched = true;
      } else if (readIdx !== -1) {
        cursor += [...remainingHira.slice(0, readIdx)].length + readHira.length;
        matched = true;
      }

      if (matched) {
        matchedMeaningful += weight;
        return { full: true, charFlags: surfaceChars.map(() => true) };
      }
      return { full: false, charFlags: surfaceChars.map(() => false) };
    }

    // Non-kanji segment: match character-by-character against phonetic transcript stream.
    const charFlags = surfaceChars.map(() => false);
    for (let i = 0; i < surfaceChars.length; i += 1) {
      const ch = surfaceChars[i];
      if (isNoiseChar(ch)) {
        continue;
      }
      totalMeaningful += 1;
      const targetHira = katakanaToHiragana(normalizeForMatching(ch));
      if (!targetHira) {
        continue;
      }

      // Allow small lookahead (up to 3 chars) to recover from minor STT insertions.
      const maxProbe = Math.min(hiraChars.length, cursor + 4);
      for (let p = cursor; p < maxProbe; p += 1) {
        if (hiraChars[p] === targetHira) {
          charFlags[i] = true;
          matchedMeaningful += 1;
          cursor = p + 1;
          break;
        }
      }
    }

    // Bridge punctuation characters adjacent to matched text so <mark> stays contiguous.
    for (let i = 0; i < surfaceChars.length; i += 1) {
      if (!isNoiseChar(surfaceChars[i])) {
        continue;
      }
      const prevMatched = i > 0 && charFlags[i - 1];
      const nextMatched = i + 1 < surfaceChars.length && charFlags[i + 1];
      if (prevMatched && (nextMatched || i === surfaceChars.length - 1)) {
        charFlags[i] = true;
      }
    }

    const full = surfaceChars.every((ch, idx) => isNoiseChar(ch) || charFlags[idx]);
    return { full, charFlags };
  });

  const matchedRatio =
    totalMeaningful > 0 ? matchedMeaningful / totalMeaningful : 0;

  // If every meaningful character matched, also mark trailing punctuation cleanly.
  const fullMatch = totalMeaningful > 0 && matchedMeaningful === totalMeaningful;
  if (fullMatch) {
    return {
      fullMatch: true,
      matchedRatio: 1,
      segmentMatches: turn.segments.map((seg) => {
        const chars = [...seg.surface];
        return { full: true, charFlags: chars.map(() => true) };
      }),
    };
  }

  return {
    fullMatch,
    matchedRatio,
    segmentMatches,
  };
}
