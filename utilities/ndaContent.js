const CURRENT_NDA_VERSION = 'v2.0';
const SUPPORTED_NDA_VERSIONS = ['v1.0', 'v2.0'];

const CANONICAL_NDA_V2 = {
  version: 'v2.0',
  title: 'NON-DISCLOSURE AGREEMENT FOR USERS',
  effectiveDateText: '',
  preamble: [],
  receivingParty: [
    {
      segments: [{ text: 'VentureFlock', bold: true }, { text: ',' }],
    },
    {
      segments: [
        {
          text: 'a company established under the laws of India, having its principal office at Nagpur, Maharashtra - 440017, represented by its authorized representative, hereinafter referred to as the ',
        },
        { text: '"Receiving Party"', bold: true },
        { text: ' or ' },
        { text: '"VentureFlock"', bold: true },
        { text: ',' },
      ],
    },
    {
      segments: [
        {
          text: '(which expression shall, unless repugnant to the context or meaning thereof, include its successors and assigns),',
        },
      ],
    },
  ],
  disclosingPartyTemplate: {
    namePlaceholder: "[User's Full Name]",
    addressPlaceholder: "[User's Address]",
    prefix: '2. ',
    line1Suffix: ',',
    line2Prefix: 'residing at ',
    line2Suffix: ',',
    line3: [
      { text: 'hereinafter referred to as the ' },
      { text: '"Disclosing Party"', bold: true },
      { text: ' or ' },
      { text: '"User"', bold: true },
      { text: ',' },
    ],
    line4:
      '(which expression shall, unless repugnant to the context or meaning thereof, include his/her heirs, successors, and assigns).',
  },
  partiesCollective: [
    { text: 'VentureFlock and the User are hereinafter collectively referred to as the ' },
    { text: '"Parties"', bold: true },
    { text: ' and individually as a ' },
    { text: '"Party."', bold: true },
  ],
  clauses: [
    {
      number: '1',
      heading: '1. PURPOSE',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'The Disclosing Party intends to share certain confidential, proprietary, or business-related information ("Confidential Information") with VentureFlock for the purpose of:',
            },
          ],
        },
        {
          type: 'bullets',
          items: [
            [
              {
                text: 'Evaluating business potential, seeking feedback, networking, mentorship, or investment facilitation through the VentureFlock platform.',
              },
            ],
          ],
        },
        {
          type: 'paragraph',
          segments: [
            {
              text: 'VentureFlock agrees to receive and treat such information as confidential in accordance with the terms of this Agreement.',
            },
          ],
        },
      ],
    },
    {
      number: '2',
      heading: '2. Definition of Confidential Information',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: '"Confidential Information" means any data, document, presentation, business plan, concept, idea, design, intellectual property, or any other information disclosed by the User to VentureFlock — whether in ',
            },
            { text: 'oral, written, visual, electronic, or other form', bold: true },
            { text: ' — that is:' },
          ],
        },
        {
          type: 'bullets',
          items: [
            [{ text: 'Marked as confidential, or' }],
            [{ text: 'Understood by its nature to be confidential or proprietary.' }],
          ],
        },
        {
          type: 'paragraph',
          segments: [{ text: 'This includes, but is not limited to:' }],
        },
        {
          type: 'bullets',
          items: [
            [{ text: 'Startup ideas, business models, and pitch decks.' }],
            [{ text: 'Product designs, prototypes, source code, or algorithms.' }],
            [{ text: 'Marketing strategies, client details, or financial projections.' }],
            [{ text: 'Any correspondence or communication related thereto.' }],
          ],
        },
      ],
    },
    {
      number: '3',
      heading: '3. Obligations of VentureFlock',
      blocks: [
        {
          type: 'paragraph',
          segments: [{ text: 'VentureFlock agrees that it shall:' }],
        },
        {
          type: 'roman',
          items: [
            {
              marker: 'i.',
              segments: [
                { text: 'Keep all Confidential Information strictly confidential', bold: true },
                { text: ' and use it solely for the Purpose stated above.' },
              ],
            },
            {
              marker: 'ii.',
              segments: [
                { text: 'Not disclose', bold: true },
                { text: ' any Confidential Information to any third party without prior written consent from the User.' },
              ],
            },
            {
              marker: 'iii.',
              segments: [
                { text: 'Limit access', bold: true },
                {
                  text: ' to Confidential Information only to employees, consultants, or partners of VentureFlock who have a legitimate "need to know" for the Purpose, and ensure they are bound by equivalent confidentiality obligations.',
                },
              ],
            },
            {
              marker: 'iv.',
              segments: [
                { text: 'Exercise the same degree of care', bold: true },
                {
                  text: " in protecting the User's information as it uses to protect its own confidential data, but not less than reasonable care.",
                },
              ],
            },
          ],
        },
      ],
    },
    {
      number: '5',
      heading: '5. Ownership of Information',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            { text: 'All Confidential Information remains the ' },
            { text: 'exclusive property of the User (Disclosing Party)', bold: true },
            { text: '.' },
          ],
        },
        {
          type: 'paragraph',
          segments: [
            {
              text: 'Nothing in this Agreement shall be construed as granting any right, title, license, or interest in or to the Confidential Information to VentureFlock.',
            },
          ],
        },
      ],
    },
    {
      number: '6',
      heading: '6. Duration & Survival',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            { text: 'This Agreement shall remain in force for a period of ' },
            { text: 'two (2) years', bold: true },
            { text: ' from the date of execution.' },
          ],
        },
        {
          type: 'paragraph',
          segments: [
            { text: "However, VentureFlock's obligations of confidentiality and non-use shall " },
            { text: 'survive for an additional three (3) years', bold: true },
            { text: ' after the expiry or termination of this Agreement.' },
          ],
        },
      ],
    },
    {
      number: '7',
      heading: '7. Platform-Only Role',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'The User expressly acknowledges and agrees that VentureFlock operates solely as a technology platform facilitating interaction and communication between Users and mentors. VentureFlock does not act as an agent, partner, joint venturer, employer, representative, fiduciary, or guarantor of any mentor or User.',
            },
          ],
        },
      ],
    },
    {
      number: '8',
      heading: '8. No Involvement in Transactions',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'VentureFlock shall not be a party to, nor shall it be responsible for, any discussions, negotiations, agreements, engagements, payments, services, representations, advice, or other transactions entered into between the User and any mentor. All such dealings are undertaken at the sole discretion and risk of the User and the mentor.',
            },
          ],
        },
      ],
    },
    {
      number: '9',
      heading: '9. No Professional Responsibility',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'VentureFlock does not endorse, verify, warrant, or guarantee the accuracy, quality, legality, suitability, or outcomes of any advice, services, or representations provided by mentors. VentureFlock shall have no responsibility for the performance, conduct, omissions, or actions of any mentor or User.',
            },
          ],
        },
      ],
    },
    {
      number: '10',
      heading: '10. Exclusion of Liability',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'To the fullest extent permitted under applicable law, VentureFlock shall not be liable for any direct, indirect, incidental, consequential, special, exemplary, or punitive damages arising out of or in connection with:',
            },
          ],
        },
        {
          type: 'alpha',
          items: [
            { marker: '(a)', segments: [{ text: 'Any interaction or transaction between the User and a mentor;' }] },
            { marker: '(b)', segments: [{ text: 'Reliance upon any advice or information provided by a mentor;' }] },
            { marker: '(c)', segments: [{ text: 'Any loss of data, profits, opportunity, goodwill, or business; or' }] },
            { marker: '(d)', segments: [{ text: 'Any dispute between the User and a mentor.' }] },
          ],
        },
      ],
    },
    {
      number: '11',
      heading: '11. Independent Relationship',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'The relationship between the User and any mentor shall be strictly independent. VentureFlock shall have no control over and shall not be responsible for the manner or method in which any mentor provides services.',
            },
          ],
        },
      ],
    },
    {
      number: '12',
      heading: '12. Return or Destruction of Information',
      blocks: [
        {
          type: 'paragraph',
          segments: [{ text: 'Upon written request from the User, VentureFlock shall promptly:' }],
        },
        {
          type: 'bullets',
          items: [
            [{ text: 'Return all physical materials containing Confidential Information, or' }],
            [{ text: 'Permanently delete all electronic records containing such information,' }],
          ],
        },
        {
          type: 'paragraph',
          segments: [{ text: 'and confirm such deletion or return in writing.' }],
        },
      ],
    },
    {
      number: '13',
      heading: '13. No Obligation to Proceed',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'This Agreement does not oblige either Party to enter into any business transaction, partnership, or investment.',
            },
          ],
        },
        {
          type: 'paragraph',
          segments: [{ text: 'It is solely for the purpose of preliminary evaluation or discussion.' }],
        },
      ],
    },
    {
      number: '14',
      heading: '14. Limitation of Liability',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'VentureFlock shall not be liable for any indirect, incidental, or consequential loss arising out of this Agreement, except for breaches involving unauthorized disclosure or misuse of Confidential Information.',
            },
          ],
        },
      ],
    },
    {
      number: '15',
      heading: '15. Governing Law and Jurisdiction',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            { text: 'This Agreement shall be governed by and construed in accordance with the ' },
            { text: 'laws of India', bold: true },
            { text: '.' },
          ],
        },
        {
          type: 'paragraph',
          segments: [
            { text: 'The courts at ' },
            { text: 'Nagpur, Maharashtra', bold: true },
            { text: ' shall have exclusive jurisdiction over any disputes arising under or in connection with this Agreement.' },
          ],
        },
      ],
    },
    {
      number: '16',
      heading: '16. Entire Agreement',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'This Agreement constitutes the entire understanding between the Parties with respect to the subject matter hereof and supersedes all prior communications, understandings, or agreements, whether written or oral.',
            },
          ],
        },
      ],
    },
    {
      number: '17',
      heading: '17. Amendments',
      blocks: [
        {
          type: 'paragraph',
          segments: [
            {
              text: 'No amendment or modification of this Agreement shall be valid unless made in writing and signed by both Parties.',
            },
          ],
        },
      ],
    },
  ],
};

function segmentsToPlainText(segments) {
  return (segments || []).map((seg) => seg.text).join('');
}

/**
 * Returns every canonical plain-text line expected inside a v2.0 NDA PDF/document.
 */
function getCanonicalV2VerificationLines({ signerName, address } = {}) {
  const d = CANONICAL_NDA_V2;
  const resolvedName = signerName && String(signerName).trim()
    ? String(signerName).trim()
    : d.disclosingPartyTemplate.namePlaceholder;
  const resolvedAddress = address && String(address).trim()
    ? String(address).trim()
    : d.disclosingPartyTemplate.addressPlaceholder;

  const lines = [
    d.title,
    ...(d.preamble && d.preamble.length > 0 ? [segmentsToPlainText(d.preamble)] : []),
    ...d.receivingParty.map((line) => segmentsToPlainText(line.segments)),
    'AND',
    `${d.disclosingPartyTemplate.prefix}${resolvedName}${d.disclosingPartyTemplate.line1Suffix}`,
    `${d.disclosingPartyTemplate.line2Prefix}${resolvedAddress}${d.disclosingPartyTemplate.line2Suffix}`,
    segmentsToPlainText(d.disclosingPartyTemplate.line3),
    d.disclosingPartyTemplate.line4,
    segmentsToPlainText(d.partiesCollective),
  ];

  for (const clause of d.clauses) {
    lines.push(clause.heading);
    for (const block of clause.blocks) {
      if (block.type === 'paragraph') {
        lines.push(segmentsToPlainText(block.segments));
      } else if (block.type === 'bullets') {
        for (const item of block.items) {
          lines.push(segmentsToPlainText(item));
        }
      } else if (block.type === 'roman' || block.type === 'alpha') {
        for (const item of block.items) {
          lines.push(`${item.marker} ${segmentsToPlainText(item.segments)}`);
        }
      }
    }
  }

  return lines;
}

function getCanonicalNdaDocument(version = CURRENT_NDA_VERSION) {
  if (version === 'v2.0') {
    return CANONICAL_NDA_V2;
  }
  return null;
}

module.exports = {
  CURRENT_NDA_VERSION,
  SUPPORTED_NDA_VERSIONS,
  CANONICAL_NDA_V2,
  getCanonicalNdaDocument,
  getCanonicalV2VerificationLines,
  segmentsToPlainText,
};

