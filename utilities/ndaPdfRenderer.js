/**
 * Draws the signed NDA as a PDF with PDFKit.
 *
 * Pure JavaScript on purpose. The NDA used to be printed by html-pdf, which starts
 * the PhantomJS browser: abandoned since 2018, without any build for ARM Linux, and
 * dependent on system libraries on x86 Linux. This runs the same wherever Node does,
 * and needs no font files: it prints with the Times font built into every PDF reader.
 *
 * The agreement text is read from the HTML that ndaGenerator.js builds, so there is
 * a single source for the wording. This file only decides how it looks on paper.
 */
const PDFDocument = require('pdfkit');
const { toPrintableText } = require('./printableText');

// The stylesheet's units as the previous renderer printed them: at 80%.
const pt = (value) => value * 0.8;
const px = (value) => value * 0.6;

const PAGE_MARGIN = 42.52; // 15mm
const TEXT_COLOR = '#111111';
const MAX_IMAGE_PIXELS = 40e6;

// --- Fonts -----------------------------------------------------------------

const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** A piece of text with the built-in font that prints it. */
function toRun(text, bold) {
  const printable = toPrintableText(text);
  if (printable.includes('?') && !text.includes('?')) {
    console.warn('NDA PDF: characters outside the built-in font are printed as "?".');
  }
  return { text: printable, font: bold ? 'Times-Bold' : 'Times-Roman' };
}

// --- Reading the agreement ---------------------------------------------------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#039': "'", mdash: '—' };
const decodeEntities = (text) => text.replace(/&(amp|lt|gt|quot|#039|mdash);/g, (_, name) => ENTITIES[name]);

/** Turns inline HTML into lines (split at <br>) of { text, bold } segments. */
function parseInline(html) {
  let bold = false;
  const lines = [[]];
  for (const part of html.split(/(<[^>]+>)/)) {
    if (/^<strong/.test(part)) bold = true;
    else if (part === '</strong>') bold = false;
    else if (/^<br/.test(part)) lines.push([]);
    else if (part && !part.startsWith('<')) lines[lines.length - 1].push({ text: decodeEntities(part), bold });
  }
  return lines;
}

/** Lists the agreement's blocks, with margins in stylesheet pixels. */
function parseAgreement(html) {
  const body = html.slice(html.indexOf('<body>'), html.indexOf('<!-- Execution & Signature'));
  const blocks = [];
  let list = null;
  const tokens = /<ul(?: class="(marker-list)")?>|(<\/ul>)|<(h1|p|li)([^>]*)>([\s\S]*?)<\/\3>|<div class="section-title">([\s\S]*?)<\/div>/g;
  for (const [tag, marker, listEnd, name, attributes, content, heading] of body.matchAll(tokens)) {
    if (listEnd) {
      blocks[blocks.length - 1].after = 7;
      list = null;
    } else if (tag.startsWith('<ul')) {
      list = { marker: Boolean(marker), first: true };
    } else if (heading !== undefined) {
      blocks.push({ lines: parseInline(`<strong>${heading}</strong>`), before: 15, after: 5, keepWithNext: true });
    } else if (name === 'h1') {
      blocks.push({ lines: parseInline(`<strong>${content}</strong>`), size: pt(14), align: 'center', letterSpacing: px(0.5), upperCase: true, before: 0, after: 18 });
    } else if (name === 'li') {
      const [, label, rest] = content.match(/<span class="marker-label">([^<]*)<\/span>([\s\S]*)/) || [null, null, content];
      blocks.push({
        lines: parseInline(rest), label: label && decodeEntities(label), bullet: !label, align: 'justify',
        indent: list.marker ? 16 : 26, before: list.first ? 4 : 0, after: 4,
      });
      list.first = false;
    } else {
      const joint = attributes.includes('parties-joint');
      blocks.push({
        lines: parseInline(content), align: 'justify',
        indent: Number(attributes.match(/margin-left: (\d+)px/)?.[1] || 0), before: joint ? 14 : 4, after: joint ? 16 : 7,
      });
    }
  }
  return blocks;
}

// --- Line layout ---------------------------------------------------------------

/** PDFKit cannot justify lines that mix fonts, so lines are broken and placed here. */
class Typesetter {
  constructor(doc) {
    this.doc = doc;
  }

  width({ text, font }, style) {
    return this.doc.font(font).fontSize(style.size).widthOfString(text, { characterSpacing: style.letterSpacing || 0 });
  }

  /** Words are lists of runs; a word may change font half way, as in **"User"**, */
  words(segments, style) {
    const words = [];
    let glue = false; // whether the next text continues the previous word
    for (const { text, bold } of segments) {
      for (const part of text.split(/(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part)) {
          glue = false;
          continue;
        }
        const run = toRun(style.upperCase ? part.toUpperCase() : part, bold);
        if (glue) words[words.length - 1].push(run);
        else words.push([run]);
        glue = true;
      }
    }
    return words.flatMap((runs) => this.breakLongWord(runs, style));
  }

  /** Cuts a word that is wider than the whole line, e.g. an address without spaces. */
  breakLongWord(runs, style) {
    if (runs.reduce((sum, run) => sum + this.width(run, style), 0) <= style.width) return [runs];
    const pieces = [[]];
    let used = 0;
    for (const { text, font } of runs) {
      for (const { segment } of graphemes.segment(text)) {
        const width = this.width({ text: segment, font }, style);
        if (used + width > style.width && pieces[pieces.length - 1].length) {
          pieces.push([]);
          used = 0;
        }
        const piece = pieces[pieces.length - 1];
        const last = piece[piece.length - 1];
        if (last && last.font === font) last.text += segment;
        else piece.push({ text: segment, font });
        used += width;
      }
    }
    return pieces;
  }

  /** Breaks segments into lines that fit style.width. */
  layout(segments, style) {
    const lines = [];
    let line = null;
    for (const runs of this.words(segments, style)) {
      const wordWidth = runs.reduce((sum, run) => sum + this.width(run, style), 0);
      // A space belongs to the text before it
      const spaceFont = line?.runs[line.runs.length - 1].font ?? 'Times-Roman';
      const space = this.width({ text: ' ', font: spaceFont }, style);
      if (line && line.width + space + wordWidth <= style.width - (lines.length ? 0 : style.firstLineIndent || 0)) {
        line.runs.push({ text: ' ', font: spaceFont }, ...runs.map((run) => ({ ...run })));
        line.width += space + wordWidth;
        line.spaces++;
      } else {
        if (line) lines.push(line);
        line = { runs: runs.map((run) => ({ ...run })), width: wordWidth, spaces: 0 };
      }
    }
    if (line) lines.push(line);
    lines.forEach((item, index) => { item.last = index === lines.length - 1; });
    return lines;
  }

  /** Draws one line with its top at y. Text stays in reading order and keeps its spaces. */
  draw(line, x, y, style) {
    const free = style.width - line.width;
    const wordSpacing = style.align === 'justify' && !line.last && line.spaces ? free / line.spaces : 0;
    let cursor = x + (style.align === 'center' ? free / 2 : 0);
    // centre the glyphs in the line height, as browsers do
    const baseline = y + style.lineHeight / 2 + style.size * 0.34;

    const merged = [];
    for (const run of line.runs) {
      const last = merged[merged.length - 1];
      if (last && last.font === run.font) last.text += run.text;
      else merged.push({ ...run });
    }
    for (const { text, font } of merged) {
      // Justified words are placed one by one: PDFKit's own word spacing drops or adds spaces at run ends
      for (const piece of wordSpacing ? text.split(/(?<= )/) : [text]) {
        this.doc.font(font).fontSize(style.size).fillColor(style.color || TEXT_COLOR)
          .text(piece, cursor, baseline, { lineBreak: false, baseline: 'alphabetic', characterSpacing: style.letterSpacing || 0 });
        cursor += this.width({ text: piece, font }, style) + (piece.endsWith(' ') ? wordSpacing : 0);
      }
    }
  }
}

// --- Pages ---------------------------------------------------------------------

function drawAgreement(doc, typesetter, blocks) {
  const contentWidth = doc.page.width - 2 * PAGE_MARGIN;
  const bottom = doc.page.height - PAGE_MARGIN;
  let y = PAGE_MARGIN;
  let previousAfter = 0;

  const prepared = blocks.map((block) => {
    const size = block.size || pt(11);
    const indent = px(block.indent || 0);
    const style = {
      size, lineHeight: size * 1.5, width: contentWidth - indent, align: block.align, letterSpacing: block.letterSpacing,
      upperCase: block.upperCase, color: block.keepWithNext || block.size ? '#000000' : TEXT_COLOR,
    };
    // A label such as "(a)" starts the first line; following lines begin underneath it
    style.firstLineIndent = block.label ? px(24) + size * 0.25 : 0;
    const lines = block.lines.flatMap((segments, index) => typesetter.layout(segments, index ? { ...style, firstLineIndent: 0 } : style));
    return { ...block, style, indent, lines };
  });

  prepared.forEach((block, index) => {
    const { style, lines } = block;
    y += px(Math.max(previousAfter, block.before)); // adjoining margins collapse
    previousAfter = block.after;

    const next = prepared[index + 1];
    const needed = block.keepWithNext && next
      ? lines.length * style.lineHeight + px(Math.max(block.after, next.before)) + next.style.lineHeight
      : style.lineHeight;
    if (y + needed > bottom) {
      doc.addPage();
      y = PAGE_MARGIN;
    }

    lines.forEach((line, lineIndex) => {
      if (y + style.lineHeight > bottom) {
        doc.addPage();
        y = PAGE_MARGIN;
      }
      const x = PAGE_MARGIN + block.indent;
      const shift = lineIndex === 0 ? style.firstLineIndent : 0;
      if (lineIndex === 0 && block.label) {
        const [label] = typesetter.layout([{ text: block.label }], { ...style, width: contentWidth });
        label.runs.push({ text: ' ', font: 'Times-Roman' });
        typesetter.draw(label, x, y, { ...style, align: 'left' });
      }
      if (lineIndex === 0 && block.bullet) {
        doc.circle(x - px(13), y + style.lineHeight / 2 + style.size * 0.07, style.size * 0.19).fill(TEXT_COLOR);
      }
      typesetter.draw(line, x + shift, y, { ...style, width: style.width - shift });
      y += style.lineHeight;
    });
  });
  return y;
}

/**
 * Reads the signature image, or returns null when it cannot be decoded. Everything is
 * decoded up front: PDFKit never finishes a document if an image fails half way.
 */
function readSignature(doc, dataUrl) {
  try {
    const image = doc.openImage(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
    if (!(image.width > 0 && image.height > 0 && image.width * image.height <= MAX_IMAGE_PIXELS)) {
      throw new Error(`unusable dimensions ${image.width}x${image.height}`);
    }
    if (image.image?.decodePixelsSync) image.image.decodePixelsSync(); // PNG
    return image;
  } catch (err) {
    console.warn('NDA PDF: the signature image could not be read, printing the signer name instead:', err.message);
    return null;
  }
}

function drawLinkIcon(doc, x, y, color) {
  doc.save().lineWidth(0.9).strokeColor(color);
  doc.translate(x, y).rotate(-40, { origin: [3.4, 2.4] });
  doc.roundedRect(-0.4, 1, 4.6, 2.8, 1.4).stroke();
  doc.roundedRect(2.8, 1, 4.6, 2.8, 1.4).stroke();
  doc.restore();
}

function drawSignatureAndCertificate(doc, typesetter, meta, y) {
  const left = PAGE_MARGIN;
  const width = doc.page.width - 2 * PAGE_MARGIN;

  // Signature card
  const cardStyle = { size: pt(9.5), lineHeight: pt(9.5) * 1.4, width: width - px(26) };
  const details = [
    ['Signature:', `Digital Signature (${meta.formattedMethod})`],
    ['Name:', meta.signerName],
    ['Email:', meta.email],
    ['Contact No.:', meta.contactNo],
    ['Date:', `${meta.signedAt} ${meta.signedTime}`],
  ].flatMap(([label, value]) => typesetter.layout([{ text: label, bold: true }, { text: ` ${value}` }], cardStyle));
  const titleStyle = { size: pt(10.5), lineHeight: pt(10.5) * 1.5, width: cardStyle.width };
  const cardHeight = px(10) + titleStyle.lineHeight + px(8 + 55 + 13) + details.length * cardStyle.lineHeight + px(10);

  // Certificate
  const ipAddress = meta.ipVerified ? meta.ipAddress : `Local development (${meta.ipAddress} — public IP unavailable)`;
  const columnsWide = [0.0215, 0.262, 0.552, 0.7925, 0.985].map((share) => share * width);
  const columnsEven = [0.0215, 0.262, 0.504, 0.7445, 0.985].map((share) => share * width);
  const cellStyle = { size: pt(8.5), lineHeight: pt(8.5) * 1.4 };
  const row = (columns, ...cells) => {
    const laidOut = cells.map((text, i) => {
      const end = cells.length === 2 && i === 1 ? columns[4] : columns[i + 1];
      const style = { ...cellStyle, width: end - columns[i] - px(8), color: i % 2 ? '#0369a1' : '#0c4a6e' };
      const lines = typesetter.layout([{ text, bold: i % 2 === 0 }], style);
      lines[lines.length - 1]?.runs.push({ text: ' ', font: 'Times-Roman' }); // keeps cells apart when text is copied
      return { x: left + columns[i], style, lines };
    });
    return { cells: laidOut, height: Math.max(...laidOut.map((cell) => cell.lines.length)) * cellStyle.lineHeight + px(4) };
  };
  const certificate = [
    row(columnsWide, 'Signed by:', meta.signerName, 'Signing Method:', meta.formattedMethod),
    row(columnsWide, 'Email:', meta.email, 'IP Address:', ipAddress),
    row(columnsWide, 'Date & Time:', `${meta.signedAt} ${meta.signedTime}`),
  ];
  const validity = row(columnsEven, 'Agreement Signed On:', meta.signedDisplayDate, 'Valid Until:', meta.validUntilDisplayDate);
  const headingStyle = { size: pt(9), lineHeight: pt(9) * 1.4, width: width - px(40), color: '#075985', letterSpacing: px(0.5), upperCase: true };
  const certificateHeight = px(10) * 2 + (headingStyle.lineHeight + px(4)) * 2 + px(17)
    + certificate.reduce((sum, item) => sum + item.height, 0) + validity.height;

  // Never separated from each other, nor split over two pages
  y += px(22);
  if (y + cardHeight + px(16) + certificateHeight > doc.page.height - PAGE_MARGIN) {
    doc.addPage();
    y = PAGE_MARGIN;
  }

  doc.rect(left, y, width, cardHeight).lineWidth(px(1)).fillAndStroke('#fafafa', '#999999');
  const inner = left + px(13);
  let cursor = y + px(10);
  typesetter.draw(typesetter.layout([{ text: 'User (Disclosing Party) Signature', bold: true }], titleStyle)[0], inner, cursor, titleStyle);
  cursor += titleStyle.lineHeight + px(8);

  const image = meta.safeSignatureSrc ? readSignature(doc, meta.safeSignatureSrc) : null;
  if (image) {
    const scale = px(Math.min(1, 240 / image.width, 50 / image.height));
    const height = image.height * scale;
    doc.image(image, inner, cursor + (px(55) - height) / 2, { width: image.width * scale, height });
  } else {
    const style = { size: pt(11), lineHeight: px(55), width: cardStyle.width, color: '#555555' };
    typesetter.draw(typesetter.layout([{ text: `[Digitally Signed: ${meta.signerName}]` }], style)[0], inner, cursor, style);
  }
  cursor += px(55 + 6);
  doc.moveTo(inner, cursor).lineTo(left + width - px(13), cursor).lineWidth(px(1)).stroke('#333333');
  cursor += px(7);
  for (const line of details) {
    typesetter.draw(line, inner, cursor, cardStyle);
    cursor += cardStyle.lineHeight;
  }

  y += cardHeight + px(16);
  doc.roundedRect(left, y, width, certificateHeight, px(4)).lineWidth(px(1)).fillAndStroke('#f0f9ff', '#0284c7');
  const drawHeading = (text, indent) => {
    typesetter.draw(typesetter.layout([{ text, bold: true }], headingStyle)[0], left + px(15) + indent, cursor, headingStyle);
    cursor += headingStyle.lineHeight + px(4);
  };
  const drawRow = (item) => {
    for (const cell of item.cells) {
      cell.lines.forEach((line, i) => typesetter.draw(line, cell.x, cursor + px(2) + i * cellStyle.lineHeight, cell.style));
    }
    cursor += item.height;
  };
  cursor = y + px(10);
  drawLinkIcon(doc, left + px(16), cursor + headingStyle.lineHeight / 2 - 2.4, headingStyle.color);
  drawHeading('Digital Execution Verification & Security Certificate', px(20));
  certificate.forEach(drawRow);
  cursor += px(8);
  doc.moveTo(left + px(15), cursor).lineTo(left + width - px(15), cursor).lineWidth(px(1)).stroke('#bae6fd');
  cursor += px(9);
  drawHeading('NDA VALIDITY', 0);
  drawRow(validity);
}

/**
 * @param {string} html  the document from generateNdaDocumentHtml
 * @param {object} meta  the signing details from resolveSignatureMeta
 * @returns {Promise<Buffer>} the finished PDF
 */
function renderNdaPdf(html, meta) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 0, // positions are absolute; PDFKit must not break pages by itself
      // Document properties need no font, so the name is always there exactly as it was signed
      info: { Title: 'Non-Disclosure Agreement - VentureFlock', Subject: `Signed by ${meta.signerName}` },
    });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const typesetter = new Typesetter(doc);
    const end = drawAgreement(doc, typesetter, parseAgreement(html));
    drawSignatureAndCertificate(doc, typesetter, meta, end);
    doc.end();
  });
}

module.exports = { renderNdaPdf };
