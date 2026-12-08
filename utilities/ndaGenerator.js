const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const PDFDocument = require(path.join(path.dirname(require.resolve('pdfkit')), 'pdfkit.standalone.js'));
const pdfParse = require('pdf-parse');
const {
  CURRENT_NDA_VERSION,
  CANONICAL_NDA_V2,
  getCanonicalV2VerificationLines,
} = require('./ndaContent');
const { buildNdaValidityMetadata } = require('./ndaValidityUtils');

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function renderSegmentsHtml(segments) {
  return (segments || [])
    .map((seg) => (seg.bold ? `<strong>${escapeHtml(seg.text)}</strong>` : escapeHtml(seg.text)))
    .join('');
}

function resolveSignatureMeta(data) {
  const {
    signerName = '',
    email = '',
    contactNo = '',
    address = '',
    signedAt,
    signedTime,
    signedAtTimestamp,
    validUntil,
    validUntilTimestamp,
    ipAddress,
    ipVerified = true,
    signatureMethod = 'draw',
    signatureImage = '',
  } = data;

  if (!ipAddress || typeof ipAddress !== 'string' || !ipAddress.trim()) {
    throw new Error('Authoritative client IP address is required to generate the signed NDA PDF.');
  }
  const hasExplicitTimestamp = signedAtTimestamp !== undefined && signedAtTimestamp !== null && signedAtTimestamp !== '';
  if (!hasExplicitTimestamp && (!signedAt || !signedTime)) {
    throw new Error('Authoritative server-side signing timestamp is required to generate the signed NDA PDF.');
  }

  const validityMeta = buildNdaValidityMetadata(
    hasExplicitTimestamp ? signedAtTimestamp : signedAt,
    validUntilTimestamp ?? validUntil ?? null
  );

  const safeSignatureSrc = typeof signatureImage === 'string' && signatureImage.startsWith('data:image/')
    ? signatureImage
    : (signatureImage ? `data:image/png;base64,${signatureImage.replace(/[^A-Za-z0-9+/=]/g, '')}` : '');

  const formattedMethod = ['draw', 'upload', 'typed'].includes(String(signatureMethod).toLowerCase())
    ? String(signatureMethod).toUpperCase()
    : 'DRAW';

  return {
    signerName,
    email,
    contactNo,
    address,
    signedAt: signedAt || validityMeta.signedDateIso,
    signedTime: signedTime || validityMeta.signedTimeUtc,
    signedDisplayDate: validityMeta.signedDisplayDate,
    validUntilDateIso: validityMeta.validUntilDateIso,
    validUntilDisplayDate: validityMeta.validUntilDisplayDate,
    ipAddress,
    ipVerified: ipVerified !== false,
    safeSignatureSrc,
    formattedMethod,
  };
}

function getBaseStyles() {
  return `
    @page {
      size: A4;
      margin: 20mm 15mm 20mm 15mm;
      @bottom-right {
        content: counter(page) " of " counter(pages);
        font-family: Arial, sans-serif;
        font-size: 8.5pt;
        color: #777;
      }
    }
    body {
      font-family: 'Times New Roman', Times, serif;
      font-size: 11pt;
      line-height: 1.5;
      color: #111;
      margin: 0;
      padding: 0;
    }
    h1 {
      text-align: center;
      font-size: 14pt;
      font-weight: bold;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin: 0 0 18px 0;
      color: #000;
    }
    .preamble {
      margin-bottom: 14px;
      text-align: justify;
    }
    .party-block {
      margin-bottom: 14px;
      text-align: justify;
    }
    .parties-joint {
      margin-top: 14px;
      margin-bottom: 16px;
    }
    .section-title {
      font-size: 11pt;
      font-weight: bold;
      margin-top: 15px;
      margin-bottom: 5px;
      color: #000;
      page-break-after: avoid;
    }
    p {
      margin-top: 4px;
      margin-bottom: 7px;
      text-align: justify;
    }
    ul {
      margin-top: 4px;
      margin-bottom: 7px;
      padding-left: 26px;
    }
    .marker-list {
      list-style: none;
      margin-top: 4px;
      margin-bottom: 7px;
      padding-left: 16px;
    }
    .marker-list li {
      margin-bottom: 4px;
      text-align: justify;
    }
    .marker-label {
      display: inline-block;
      min-width: 24px;
      font-weight: normal;
    }
    li {
      margin-bottom: 4px;
      text-align: justify;
    }
    .signature-container {
      margin-top: 22px;
      page-break-inside: avoid;
    }
    .sig-card {
      border: 1px solid #999;
      padding: 10px 12px;
      background: #fafafa;
      min-height: 150px;
    }
    .sig-line {
      border-bottom: 1px solid #333;
      margin: 6px 0;
    }
    .sig-meta {
      font-size: 9.5pt;
      line-height: 1.4;
    }
    .audit-box {
      margin-top: 16px;
      border: 1px solid #0284c7;
      background-color: #f0f9ff;
      padding: 10px 14px;
      border-radius: 4px;
      page-break-inside: avoid;
      font-size: 8.5pt;
      color: #0369a1;
      line-height: 1.4;
    }
    .audit-title {
      font-weight: bold;
      font-size: 9pt;
      margin-bottom: 4px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: #075985;
    }
    .audit-grid {
      width: 100%;
      border-collapse: collapse;
    }
    .audit-grid td {
      padding: 2px 4px;
      vertical-align: top;
    }
    .audit-label {
      font-weight: bold;
      width: 25%;
      color: #0c4a6e;
    }
    .validity-section {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px solid #bae6fd;
    }
  `;
}

function renderSignatureAndAuditHtml(meta) {
  const displayedIpAddress = meta.ipVerified
    ? escapeHtml(meta.ipAddress)
    : `Local development (${escapeHtml(meta.ipAddress)} &mdash; public IP unavailable)`;

  return `
  <!-- Execution & Signature (Disclosing Party Only) -->
  <div class="signature-container">
    <div class="sig-card" style="min-height: 150px;">
      <p style="margin: 0 0 8px 0; font-weight: bold; font-size: 10.5pt;">User (Disclosing Party) Signature</p>
      <div style="height: 55px; display: flex; align-items: center;">
        ${meta.safeSignatureSrc ? `<img src="${meta.safeSignatureSrc}" alt="Digital Signature" style="max-height: 50px; max-width: 240px; object-fit: contain;" />` : `<span style="font-style: italic; color: #555;">[Digitally Signed: ${escapeHtml(meta.signerName)}]</span>`}
      </div>
      <div class="sig-line"></div>
      <div class="sig-meta">
        <div><strong>Signature:</strong> Digital Signature (${escapeHtml(meta.formattedMethod)})</div>
        <div><strong>Name:</strong> ${escapeHtml(meta.signerName)}</div>
        <div><strong>Email:</strong> ${escapeHtml(meta.email)}</div>
        <div><strong>Contact No.:</strong> ${escapeHtml(meta.contactNo)}</div>
        <div><strong>Date:</strong> ${escapeHtml(meta.signedAt)} ${escapeHtml(meta.signedTime)}</div>
      </div>
    </div>

    <div class="audit-box">
      <div class="audit-title">&#128279; Digital Execution Verification &amp; Security Certificate</div>
      <table class="audit-grid">
        <tr>
          <td class="audit-label">Signed by:</td>
          <td>${escapeHtml(meta.signerName)}</td>
          <td class="audit-label">Signing Method:</td>
          <td>${escapeHtml(meta.formattedMethod)}</td>
        </tr>
        <tr>
          <td class="audit-label">Email:</td>
          <td>${escapeHtml(meta.email)}</td>
          <td class="audit-label">IP Address:</td>
          <td>${displayedIpAddress}</td>
        </tr>
        <tr>
          <td class="audit-label">Date &amp; Time:</td>
          <td colspan="3">${escapeHtml(meta.signedAt)} ${escapeHtml(meta.signedTime)}</td>
        </tr>
      </table>
      <div class="validity-section">
        <div class="audit-title">NDA VALIDITY</div>
        <table class="audit-grid">
          <tr>
            <td class="audit-label">Agreement Signed On:</td>
            <td>${escapeHtml(meta.signedDisplayDate)}</td>
            <td class="audit-label">Valid Until:</td>
            <td>${escapeHtml(meta.validUntilDisplayDate)}</td>
          </tr>
        </table>
      </div>
    </div>
  </div>`;
}

function generateCanonicalV2NdaHtml(data, meta) {
  const doc = CANONICAL_NDA_V2;
  const resolvedName = meta.signerName && meta.signerName.trim()
    ? meta.signerName.trim()
    : doc.disclosingPartyTemplate.namePlaceholder;
  const resolvedAddress = meta.address && meta.address.trim()
    ? meta.address.trim()
    : doc.disclosingPartyTemplate.addressPlaceholder;

  const clausesHtml = doc.clauses
    .map((clause) => {
      const blocksHtml = clause.blocks
        .map((block) => {
          if (block.type === 'paragraph') {
            return `<p>${renderSegmentsHtml(block.segments)}</p>`;
          }
          if (block.type === 'bullets') {
            const items = block.items
              .map((segments) => `<li>${renderSegmentsHtml(segments)}</li>`)
              .join('\n    ');
            return `<ul>\n    ${items}\n  </ul>`;
          }
          if (block.type === 'roman' || block.type === 'alpha') {
            const items = block.items
              .map(
                (item) =>
                  `<li><span class="marker-label">${escapeHtml(item.marker)}</span> ${renderSegmentsHtml(item.segments)}</li>`
              )
              .join('\n    ');
            return `<ul class="marker-list">\n    ${items}\n  </ul>`;
          }
          return '';
        })
        .join('\n  ');

      return `<div class="section-title">${escapeHtml(clause.heading)}</div>\n  ${blocksHtml}`;
    })
    .join('\n\n  ');

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Non-Disclosure Agreement - VentureFlock</title>
  <style>${getBaseStyles()}</style>
</head>
<body>

  <h1>${escapeHtml(doc.title)}</h1>

  ${doc.preamble && doc.preamble.length > 0 ? `<div class="preamble">
    <p>${renderSegmentsHtml(doc.preamble)}</p>
  </div>` : ''}

  <div class="party-block">
    <p>${doc.receivingParty.map((line) => renderSegmentsHtml(line.segments)).join('<br />\n    ')}</p>
    <p><strong>AND</strong></p>
    <p>
      <strong>${escapeHtml(doc.disclosingPartyTemplate.prefix)}${escapeHtml(resolvedName)}</strong>${escapeHtml(doc.disclosingPartyTemplate.line1Suffix)}<br />
      ${escapeHtml(doc.disclosingPartyTemplate.line2Prefix)}${escapeHtml(resolvedAddress)}${escapeHtml(doc.disclosingPartyTemplate.line2Suffix)}<br />
      ${renderSegmentsHtml(doc.disclosingPartyTemplate.line3)}<br />
      ${escapeHtml(doc.disclosingPartyTemplate.line4)}
    </p>
    <p class="parties-joint">${renderSegmentsHtml(doc.partiesCollective)}</p>
  </div>

  ${clausesHtml}

  ${renderSignatureAndAuditHtml(meta)}

</body>
</html>`;
}

/**
 * Legacy v1.0 HTML generator preserved strictly so previously signed v1.0 NDA records
 * remain reproducible without silently altering historical legal content.
 */
function generateLegacyV1NdaHtml(data, meta) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Non-Disclosure Agreement - VentureFlock</title>
  <style>${getBaseStyles()}</style>
</head>
<body>

  <h1>NON- DISCLOUSURE AGREEMENT FOR USERS</h1>

  <div class="party-block">
    <p><strong>VentureFlock</strong>, a company established under the laws of India, having its principal office at [Insert Address], represented by its authorized representative, hereinafter referred to as the <strong>“Receiving Party”</strong> or <strong>“VentureFlock”</strong>, (which expression shall, unless repugnant to the context or meaning thereof, include its successors and assigns),</p>
    <p><strong>AND</strong></p>
    <p>2. <strong>${escapeHtml(meta.signerName)}</strong>, residing at ${escapeHtml(meta.address || 'N/A')}, hereinafter referred to as the <strong>“Disclosing Party”</strong> or <strong>“User”</strong>, (which expression shall, unless repugnant to the context or meaning thereof, include his/her heirs, successors, and assigns).</p>
    <p class="parties-joint">VentureFlock and the User are hereinafter collectively referred to as the <strong>“Parties”</strong> and individually as a <strong>“Party.”</strong></p>
  </div>

  <div class="section-title">PURPOSE</div>
  <p>The Disclosing Party intends to share certain confidential, proprietary, or business-related information (“Confidential Information”) with VentureFlock for the purpose of:</p>
  <p style="margin-left: 20px;">evaluating business potential, seeking feedback, networking, mentorship, or investment facilitation through the VentureFlock platform.</p>
  <p>VentureFlock agrees to receive and treat such information as confidential in accordance with the terms of this Agreement</p>

  <div class="section-title">Definition of Confidential Information</div>
  <p>“Confidential Information” means any data, document, presentation, business plan, concept, idea, design, intellectual property, or any other information disclosed by the User to VentureFlock — whether in oral, written, visual, electronic, or other form — that is:</p>
  <ul>
    <li>Marked as confidential, or</li>
    <li>Understood by its nature to be confidential or proprietary.</li>
  </ul>
  <p>This includes, but is not limited to:</p>
  <ul>
    <li>Startup ideas, business models, and pitch decks.</li>
    <li>Product designs, prototypes, source code, or algorithms.</li>
    <li>Marketing strategies, client details, or financial projections.</li>
    <li>Any correspondence or communication related thereto.</li>
  </ul>

  <div class="section-title">Obligations of VentureFlock</div>
  <p>VentureFlock agrees that it shall:</p>
  <ul>
    <li>Keep all Confidential Information strictly confidential and use it solely for the Purpose stated above.</li>
    <li>Not disclose any Confidential Information to any third party without prior written consent from the User.</li>
    <li>Limit access to Confidential Information only to employees, consultants, or partners of VentureFlock who have a legitimate “need to know” for the Purpose, and ensure they are bound by equivalent confidentiality obligations.</li>
    <li>Exercise the same degree of care in protecting the User’s information as it uses to protect its own confidential data, but not less than reasonable care.</li>
  </ul>

  <div class="section-title">5. Ownership of Information</div>
  <p>All Confidential Information remains the exclusive property of the User (Disclosing Party).</p>
  <p>Nothing in this Agreement shall be construed as granting any right, title, license, or interest in or to the Confidential Information to VentureFlock.</p>

  <div class="section-title">6. Duration &amp; Survival</div>
  <p>This Agreement shall remain in force for a period of two (2) years from the date of execution.</p>
  <p>However, VentureFlock’s obligations of confidentiality and non-use shall survive for an additional three (3) years after the expiry or termination of this Agreement</p>

  <div class="section-title">7.Platform-OnlyRole:</div>
  <p>The User expressly acknowledges and agrees that VentureFlock operates solely as a technology platform facilitating interaction and communication between Users and mentors. VentureFlock does not act as an agent, partner, joint venturer, employer, representative, fiduciary, or guarantor of any mentor or User.</p>

  <div class="section-title">8. No Involvement in Transactions</div>
  <p>VentureFlock shall not be a party to, nor shall it be responsible for, any discussions, negotiations, agreements, engagements, payments, services, representations, advice, or other transactions entered into between the User and any mentor. All such dealings are undertaken at the sole discretion and risk of the User and the mentor.</p>

  <div class="section-title">9. No Professional Responsibility</div>
  <p>VentureFlock does not endorse, verify, warrant, or guarantee the accuracy, quality, legality, suitability, or outcomes of any advice, services, or representations provided by mentors. VentureFlock shall have no responsibility for the performance, conduct, omissions, or actions of any mentor or User.</p>

  <div class="section-title">10. Exclusion of Liability</div>
  <p>To the fullest extent permitted under applicable law, VentureFlock shall not be liable for any direct, indirect, incidental, consequential, special, exemplary, or punitive damages arising out of or in connection with:</p>
  <p style="margin-left: 20px;">(a) Any interaction or transaction between the User and a mentor;</p>
  <p style="margin-left: 20px;">(b) Reliance upon any advice or information provided by a mentor;</p>
  <p style="margin-left: 20px;">(c) Any loss of data, profits, opportunity, goodwill, or business; or</p>
  <p style="margin-left: 20px;">(d) Any dispute between the User and a mentor.</p>

  <div class="section-title">11. Independent Relationship</div>
  <p>The relationship between the User and any mentor shall be strictly independent. VentureFlock shall have no control over and shall not be responsible for the manner or method in which any mentor provides services.</p>

  <div class="section-title">12. Return or Destruction of Information</div>
  <p>Upon written request from the User, VentureFlock shall promptly:</p>
  <p style="margin-left: 20px;">Return all physical materials containing Confidential Information, or Permanently delete all electronic records containing such information, and confirm such deletion or return in writing.</p>

  <div class="section-title">13. No Obligation to Proceed</div>
  <p>This Agreement does not oblige either Party to enter into any business transaction, partnership, or investment. It is solely for the purpose of preliminary evaluation or discussion.</p>

  <div class="section-title">14. Limitation of Liability</div>
  <p>VentureFlock shall not be liable for any indirect, incidental, or consequential loss arising out of this Agreement, except for breaches involving unauthorized disclosure or misuse of Confidential Information</p>

  <div class="section-title">15. Governing Law and Jurisdiction</div>
  <p>This Agreement shall be governed by and construed in accordance with the laws of India. The courts at Nagpur, Maharashtra shall have exclusive jurisdiction over any disputes arising under or in connection with this Agreement.</p>

  <div class="section-title">16. Entire Agreement</div>
  <p>This Agreement constitutes the entire understanding between the Parties with respect to the subject matter hereof and supersedes all prior communications, understandings, or agreements, whether written or oral.</p>

  <div class="section-title">17. Amendments</div>
  <p>No amendment or modification of this Agreement shall be valid unless made in writing and signed by both Parties.</p>

  ${renderSignatureAndAuditHtml(meta)}

</body>
</html>`;
}

/**
 * Generates HTML for the NDA matching the specified version ('v2.0' default, 'v1.0' legacy).
 */
function generateNdaDocumentHtml(data) {
  const meta = resolveSignatureMeta(data);
  const documentVersion = data.documentVersion || CURRENT_NDA_VERSION;

  if (documentVersion === 'v1.0') {
    return generateLegacyV1NdaHtml(data, meta);
  }
  if (documentVersion === 'v2.0') {
    return generateCanonicalV2NdaHtml(data, meta);
  }
  throw new Error(`Unsupported NDA document version: ${documentVersion}`);
}

/**
 * Decodes a data:image/*;base64,... string into a Buffer for PDF embedding.
 * Returns null if missing or invalid.
 */
function decodeSignatureBuffer(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/(?:png|jpe?g);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  try {
    const buf = Buffer.from(match[1].replace(/\s+/g, ''), 'base64');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function renderSegmentsPdf(doc, segments, options = {}) {
  const list = segments || [];
  if (list.length === 0) return;
  list.forEach((seg, idx) => {
    const isLast = idx === list.length - 1;
    doc.font(seg.bold ? 'Times-Bold' : 'Times-Roman');
    doc.text(seg.text || '', {
      align: options.align || 'justify',
      indent: idx === 0 ? (options.indent || 0) : 0,
      continued: !isLast,
      lineGap: 2,
    });
  });
  if (options.moveDown !== undefined) {
    doc.moveDown(options.moveDown);
  }
}

function renderV2BodyToPdf(doc, meta) {
  const nda = CANONICAL_NDA_V2;
  const resolvedName = meta.signerName && meta.signerName.trim()
    ? meta.signerName.trim()
    : nda.disclosingPartyTemplate.namePlaceholder;
  const resolvedAddress = meta.address && meta.address.trim()
    ? meta.address.trim()
    : nda.disclosingPartyTemplate.addressPlaceholder;

  doc.font('Times-Bold').fontSize(14).fillColor('#000000')
    .text(nda.title, { align: 'center' });
  doc.moveDown(0.8);

  doc.fontSize(11).fillColor('#111111');
  if (nda.preamble && nda.preamble.length > 0) {
    renderSegmentsPdf(doc, nda.preamble, { moveDown: 0.6 });
  }

  for (const line of nda.receivingParty) {
    renderSegmentsPdf(doc, line.segments, { moveDown: 0.15 });
  }
  doc.moveDown(0.35);

  doc.font('Times-Bold').text('AND', { align: 'left' });
  doc.moveDown(0.35);

  doc.font('Times-Bold').text(`${nda.disclosingPartyTemplate.prefix}${resolvedName}`, { continued: true });
  doc.font('Times-Roman').text(nda.disclosingPartyTemplate.line1Suffix);
  doc.font('Times-Roman').text(`${nda.disclosingPartyTemplate.line2Prefix}${resolvedAddress}${nda.disclosingPartyTemplate.line2Suffix}`);
  renderSegmentsPdf(doc, nda.disclosingPartyTemplate.line3);
  doc.font('Times-Roman').text(nda.disclosingPartyTemplate.line4);
  doc.moveDown(0.5);

  renderSegmentsPdf(doc, nda.partiesCollective, { moveDown: 0.7 });

  for (const clause of nda.clauses) {
    if (doc.y > doc.page.height - doc.page.margins.bottom - 70) {
      doc.addPage();
    }
    doc.font('Times-Bold').fontSize(11).fillColor('#000000')
      .text(clause.heading, { align: 'left' });
    doc.moveDown(0.2);
    doc.font('Times-Roman').fontSize(11).fillColor('#111111');

    for (const block of clause.blocks) {
      if (block.type === 'paragraph') {
        renderSegmentsPdf(doc, block.segments, { moveDown: 0.35 });
      } else if (block.type === 'bullets') {
        for (const itemSegments of block.items) {
          const itemWithBullet = [{ text: '•  ', bold: false }, ...itemSegments];
          const savedX = doc.x;
          doc.x = doc.page.margins.left + 16;
          renderSegmentsPdf(doc, itemWithBullet, { moveDown: 0.2 });
          doc.x = savedX;
        }
        doc.moveDown(0.2);
      } else if (block.type === 'roman' || block.type === 'alpha') {
        for (const item of block.items) {
          const itemWithMarker = [{ text: `${item.marker} `, bold: false }, ...item.segments];
          const savedX = doc.x;
          doc.x = doc.page.margins.left + 16;
          renderSegmentsPdf(doc, itemWithMarker, { moveDown: 0.2 });
          doc.x = savedX;
        }
        doc.moveDown(0.2);
      }
    }
    doc.moveDown(0.25);
  }
}

function renderLegacyV1BodyToPdf(doc, data, meta) {
  const html = generateLegacyV1NdaHtml(data, meta);
  const bodyMatch = html.match(/<body>([\s\S]*?)<!-- Execution & Signature/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : html;
  const plainText = bodyHtml
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '\n$1\n\n')
    .replace(/<div class="section-title"[^>]*>([\s\S]*?)<\/div>/gi, '\n$1\n')
    .replace(/<\/(p|li|div|br)\s*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&mdash;/g, '—')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  doc.font('Times-Roman').fontSize(11).fillColor('#111111')
    .text(plainText, { align: 'justify', lineGap: 2 });
  doc.moveDown(0.6);
}

function renderSignatureAndAuditToPdf(doc, meta) {
  const displayedIpAddress = meta.ipVerified
    ? meta.ipAddress
    : `Local development (${meta.ipAddress} — public IP unavailable)`;

  if (doc.y > doc.page.height - doc.page.margins.bottom - 260) {
    doc.addPage();
  }

  const left = doc.page.margins.left;
  const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

  doc.moveDown(0.5);
  const cardTop = doc.y;
  doc.font('Times-Bold').fontSize(10.5).fillColor('#000000')
    .text('User (Disclosing Party) Signature', left + 10, cardTop + 8);

  const sigBuf = decodeSignatureBuffer(meta.safeSignatureSrc);
  let afterSigY = doc.y + 8;
  if (sigBuf) {
    try {
      doc.image(sigBuf, left + 10, afterSigY, { fit: [220, 48] });
      afterSigY += 54;
    } catch {
      doc.font('Times-Italic').fontSize(10).fillColor('#555555')
        .text(`[Digitally Signed: ${meta.signerName}]`, left + 10, afterSigY);
      afterSigY = doc.y + 10;
    }
  } else {
    doc.font('Times-Italic').fontSize(10).fillColor('#555555')
      .text(`[Digitally Signed: ${meta.signerName}]`, left + 10, afterSigY);
    afterSigY = doc.y + 10;
  }

  doc.moveTo(left + 10, afterSigY).lineTo(left + contentWidth - 10, afterSigY)
    .strokeColor('#333333').lineWidth(0.75).stroke();

  doc.y = afterSigY + 6;
  doc.fontSize(9.5).fillColor('#111111');
  doc.font('Times-Bold').text('Signature: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(`Digital Signature (${meta.formattedMethod})`);
  doc.font('Times-Bold').text('Name: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(meta.signerName);
  doc.font('Times-Bold').text('Email: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(meta.email);
  doc.font('Times-Bold').text('Contact No.: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(meta.contactNo);
  doc.font('Times-Bold').text('Date: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(`${meta.signedAt} ${meta.signedTime}`);

  const cardBottom = doc.y + 10;
  doc.rect(left, cardTop, contentWidth, cardBottom - cardTop)
    .strokeColor('#999999').lineWidth(0.75).stroke();

  doc.y = cardBottom + 14;
  if (doc.y > doc.page.height - doc.page.margins.bottom - 140) {
    doc.addPage();
  }

  const auditTop = doc.y;
  doc.font('Times-Bold').fontSize(9).fillColor('#075985')
    .text('DIGITAL EXECUTION VERIFICATION & SECURITY CERTIFICATE', left + 10, auditTop + 8);
  doc.moveDown(0.25);

  doc.fontSize(8.5).fillColor('#0369a1');
  doc.font('Times-Bold').text('Signed by: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(`${meta.signerName}    `, { continued: true })
    .font('Times-Bold').text('Signing Method: ', { continued: true })
    .font('Times-Roman').text(meta.formattedMethod);
  doc.font('Times-Bold').text('Email: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(`${meta.email}    `, { continued: true })
    .font('Times-Bold').text('IP Address: ', { continued: true })
    .font('Times-Roman').text(displayedIpAddress);
  doc.font('Times-Bold').text('Date & Time: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(`${meta.signedAt} ${meta.signedTime}`);

  doc.moveDown(0.4);
  doc.font('Times-Bold').fontSize(9).fillColor('#075985')
    .text('NDA VALIDITY', left + 10, doc.y);
  doc.fontSize(8.5).fillColor('#0369a1');
  doc.font('Times-Bold').text('Agreement Signed On: ', left + 10, doc.y, { continued: true })
    .font('Times-Roman').text(`${meta.signedDisplayDate}    `, { continued: true })
    .font('Times-Bold').text('Valid Until: ', { continued: true })
    .font('Times-Roman').text(meta.validUntilDisplayDate);

  const auditBottom = doc.y + 10;
  doc.rect(left, auditTop, contentWidth, auditBottom - auditTop)
    .strokeColor('#0284c7').lineWidth(0.75).stroke();
  doc.x = left;
}

/**
 * Creates the signed NDA PDF file using pure-JS PDFKit (no PhantomJS / native browser binaries).
 */
function createSignedNdaPdf(data, localFilePath) {
  return new Promise((resolve, reject) => {
    let meta;
    let documentVersion;
    try {
      meta = resolveSignatureMeta(data);
      documentVersion = data.documentVersion || CURRENT_NDA_VERSION;
      if (documentVersion !== 'v1.0' && documentVersion !== 'v2.0') {
        throw new Error(`Unsupported NDA document version: ${documentVersion}`);
      }
    } catch (prepErr) {
      return reject(prepErr);
    }

    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 45, right: 45, bottom: 45, left: 45 },
      info: {
        Title: 'Non-Disclosure Agreement - VentureFlock',
        Author: 'VentureFlock',
      },
    });

    const outStream = fs.createWriteStream(localFilePath);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    outStream.on('error', (err) => fail(new Error(`PDF write failed: ${err.message || err}`)));
    doc.on('error', (err) => fail(new Error(`PDF rendering failed: ${err.message || err}`)));

    outStream.on('finish', () => {
      if (settled) return;
      try {
        if (!fs.existsSync(localFilePath)) {
          return fail(new Error('PDF rendering completed but output file was not created.'));
        }
        const stats = fs.statSync(localFilePath);
        if (stats.size < 5) {
          return fail(new Error('Generated PDF file is empty or truncated.'));
        }
        const header = Buffer.alloc(5);
        const fd = fs.openSync(localFilePath, 'r');
        try {
          fs.readSync(fd, header, 0, 5, 0);
        } finally {
          fs.closeSync(fd);
        }
        if (header.toString('ascii') !== '%PDF-') {
          return fail(new Error('Generated file is not a valid PDF document.'));
        }
        settled = true;
        resolve(localFilePath);
      } catch (verifyErr) {
        fail(verifyErr);
      }
    });

    doc.pipe(outStream);
    try {
      if (documentVersion === 'v1.0') {
        renderLegacyV1BodyToPdf(doc, data, meta);
      } else {
        renderV2BodyToPdf(doc, meta);
      }
      renderSignatureAndAuditToPdf(doc, meta);
      doc.end();
    } catch (renderErr) {
      outStream.destroy();
      fail(new Error(`PDF rendering failed: ${renderErr.message || renderErr}`));
    }
  });
}

function normalizeTextForIntegrity(text) {
  if (!text) return '';
  return String(text)
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[—–]/g, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function toCleanAlnum(text) {
  return normalizeTextForIntegrity(text).replace(/[^a-z0-9 ]/g, '');
}

async function extractPdfText(pdfFilePath) {
  if (!fs.existsSync(pdfFilePath)) {
    throw new Error(`PDF file not found: ${pdfFilePath}`);
  }
  const pdfBuffer = fs.readFileSync(pdfFilePath);
  const parsed = await pdfParse(pdfBuffer);
  return (parsed.text || '').replace(/[^\S\r\n]+/g, ' ');
}

function extractDocxParagraphs(docxPath) {
  const buf = fs.readFileSync(docxPath);
  let offset = 0;
  let documentXml = null;

  while (offset + 30 <= buf.length) {
    const signature = buf.readUInt32LE(offset);
    if (signature !== 0x04034b50) break;

    const compressionMethod = buf.readUInt16LE(offset + 8);
    const compressedSize = buf.readUInt32LE(offset + 18);
    const fileNameLen = buf.readUInt16LE(offset + 26);
    const extraFieldLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + fileNameLen + extraFieldLen;
    const fileName = buf.toString('utf8', nameStart, nameStart + fileNameLen);
    const fileData = buf.subarray(dataStart, dataStart + compressedSize);

    if (fileName === 'word/document.xml') {
      const xmlBuf = compressionMethod === 8 ? zlib.inflateRawSync(fileData) : fileData;
      documentXml = xmlBuf.toString('utf8');
      break;
    }

    offset = dataStart + compressedSize;
  }

  if (!documentXml) {
    throw new Error(`Invalid DOCX archive (missing word/document.xml): ${docxPath}`);
  }

  const paragraphs = [];
  const pMatches = documentXml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) || [];
  for (const pXml of pMatches) {
    const texts = [];
    const tMatches = pXml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g);
    for (const m of tMatches) {
      texts.push(
        m[1]
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
      );
    }
    const joined = texts.join('').trim();
    if (joined) paragraphs.push(joined);
  }
  return paragraphs;
}

/**
 * Verifies that the generated PDF contains every clause, heading, and paragraph
 * of the accepted canonical NDA version using pure Node.js PDF parsing.
 */
async function verifyNdaPdfIntegrity(pdfFilePath, optionsOrDocxPath) {
  const options = typeof optionsOrDocxPath === 'string'
    ? { customDocxPath: optionsOrDocxPath, documentVersion: 'v1.0' }
    : (optionsOrDocxPath || {});

  const documentVersion = options.documentVersion || CURRENT_NDA_VERSION;
  const pdfText = await extractPdfText(pdfFilePath);
  const cleanPdf = toCleanAlnum(pdfText);
  const compactPdf = cleanPdf.replace(/\s+/g, '');
  const containsIntegrityText = (value) => {
    const cleanTarget = toCleanAlnum(value);
    if (!cleanTarget) return true;
    return cleanPdf.includes(cleanTarget) || compactPdf.includes(cleanTarget.replace(/\s+/g, ''));
  };

  if (documentVersion === 'v1.0') {
    const candidatePaths = [
      options.customDocxPath,
      path.resolve(__dirname, '..', '..', 'NDA Ventureflock user .docx'),
    ].filter(Boolean);

    const docxPath = candidatePaths.find((p) => fs.existsSync(p));
    if (!docxPath) {
      throw new Error('DOCX template file not found for legacy v1.0 verification.');
    }

    const docxParas = extractDocxParagraphs(docxPath);
    const missing = [];

    docxParas.forEach((rawPara, idx) => {
      const normPara = normalizeTextForIntegrity(rawPara);
      let isPresent = false;
      if (normPara.includes('______') || normPara.includes('[user')) {
        const words = (normPara.match(/[a-z0-9]+/g) || []).filter((w) => w.length > 3);
        isPresent = words.every((w) => cleanPdf.includes(w));
      } else if (normPara.includes('[insert address]')) {
        const words = (normPara.match(/[a-z0-9]+/g) || []).filter(
          (w) => w.length > 4 && w !== 'insert' && w !== 'address'
        );
        isPresent = words.every((w) => cleanPdf.includes(w));
      } else if (normPara.includes('is made on this') && normPara.includes('by and between')) {
        isPresent = cleanPdf.includes('nondisclosure agreement') && cleanPdf.includes('by and between');
      } else {
        isPresent = cleanPdf.includes(toCleanAlnum(normPara));
      }

      if (!isPresent) {
        missing.push({ idx, text: rawPara });
      }
    });

    if (missing.length > 0) {
      const details = missing.map((m) => `  [${m.idx}] ${m.text.slice(0, 80)}...`).join('\n');
      throw new Error(
        `NDA Content Integrity Verification Failed:\nIntegrity check failed: ${missing.length} paragraphs missing out of ${docxParas.length}:\n${details}`
      );
    }

    return {
      isValid: true,
      message: `All ${docxParas.length} original NDA clauses and paragraphs verified present in PDF.`,
    };
  }

  const expectedLines = getCanonicalV2VerificationLines({
    signerName: options.signerName,
    address: options.address,
  });

  // If signer metadata wasn't supplied to verifier, skip lines holding the substituted party identity
  const linesToCheck = options.signerName || options.address
    ? expectedLines
    : expectedLines.filter(
        (line) =>
          !line.startsWith('2. ') &&
          !line.startsWith('residing at ')
      );

  const missing = [];
  linesToCheck.forEach((line, idx) => {
    const cleanLine = toCleanAlnum(line);
    if (cleanLine && !containsIntegrityText(line)) {
      missing.push({ idx, text: line });
    }
  });

  if (missing.length > 0) {
    const details = missing.map((m) => `  [${m.idx}] ${m.text.slice(0, 100)}...`).join('\n');
    throw new Error(
      `NDA Content Integrity Verification Failed:\nCanonical NDA integrity check failed: ${missing.length} segments missing out of ${linesToCheck.length}:\n${details}`
    );
  }

  if (/\bdocument\s*version\b/i.test(pdfText) || /\bv[12]\.0\b/i.test(pdfText)) {
    throw new Error('NDA Content Integrity Verification Failed: Internal version labels must not appear in signed NDA PDF.');
  }

  const requiredValidityLabels = ['NDA VALIDITY', 'Agreement Signed On:', 'Valid Until:'];
  for (const label of requiredValidityLabels) {
    if (!containsIntegrityText(label)) {
      throw new Error(`NDA Content Integrity Verification Failed: Missing required validity label "${label}" in signed NDA PDF.`);
    }
  }

  if (options.expectedSignedDisplayDate && !containsIntegrityText(options.expectedSignedDisplayDate)) {
    throw new Error(
      `NDA Content Integrity Verification Failed: Signed date "${options.expectedSignedDisplayDate}" missing from signed NDA PDF.`
    );
  }

  if (options.expectedValidUntilDisplayDate && !containsIntegrityText(options.expectedValidUntilDisplayDate)) {
    throw new Error(
      `NDA Content Integrity Verification Failed: Valid Until date "${options.expectedValidUntilDisplayDate}" missing from signed NDA PDF.`
    );
  }

  if (options.expectedIpAddress && !containsIntegrityText(options.expectedIpAddress)) {
    throw new Error(
      `NDA Content Integrity Verification Failed: Client IP "${options.expectedIpAddress}" missing from signed NDA PDF.`
    );
  }

  return {
    isValid: true,
    message: `All ${linesToCheck.length} canonical v2.0 NDA segments verified present in PDF.`,
  };
}

module.exports = {
  CURRENT_NDA_VERSION,
  generateNdaDocumentHtml,
  createSignedNdaPdf,
  verifyNdaPdfIntegrity,
  extractPdfText,
};
