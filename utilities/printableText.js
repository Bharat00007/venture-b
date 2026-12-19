/**
 * Text as the signed NDA can print it. The PDF uses only the Times font that every PDF
 * reader has built in, so that no font files are needed. It covers Western European
 * languages (the WinAnsi character set).
 */
const BUILT_IN = /^[\x20-\x7e\u00a0-\u00ff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]+$/;

// Letters and marks with a usual plain form that Unicode does not derive by itself
const PLAIN = {
  Ł: 'L', ł: 'l', Đ: 'D', đ: 'd', Ħ: 'H', ħ: 'h', Ŧ: 'T', ŧ: 't', Ŋ: 'N', ŋ: 'n', ı: 'i',
  '‐': '-', '‑': '-', '−': '-', ʼ: "'", '′': "'",
};
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/**
 * Other accented Latin letters lose their accent (Şahin -> Sahin). Characters of other
 * scripts become "?", one for each visible character.
 */
function toPrintableText(text) {
  const normalized = String(text ?? '').normalize('NFC');
  if (BUILT_IN.test(normalized)) return normalized;
  return Array.from(graphemes.segment(normalized), ({ segment }) => {
    if (BUILT_IN.test(segment) || /^\s+$/.test(segment)) return segment;
    const plain = segment.normalize('NFD').replace(/[\p{M}\p{Default_Ignorable_Code_Point}]/gu, '')
      .replace(/./gu, (char) => PLAIN[char] ?? char);
    return plain === '' || BUILT_IN.test(plain) ? plain : '?';
  }).join('');
}

module.exports = { toPrintableText };
