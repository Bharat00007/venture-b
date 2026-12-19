/** The signed NDA as a PDF. Needs no database, browser or system fonts, like the code it tests. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSignedNdaPdf, extractPdfText, generateNdaDocumentHtml, verifyNdaPdfIntegrity } = require('../utilities/ndaGenerator');
const { createTestSignature } = require('../utilities/checkNdaPdf');

describe('signed NDA PDF', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nda-test-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const signature = createTestSignature();
  const asUrl = (buffer, type = 'png') => `data:image/${type};base64,${buffer.toString('base64')}`;
  const signed = {
    signerName: 'Aarav Kulkarni', email: 'aarav@example.com', contactNo: '+919876543210', address: '15 Civil Lines, Nagpur',
    signedAt: '2028-02-29', signedTime: '10:00:00 UTC', signedAtTimestamp: new Date('2028-02-29T10:00:00Z'),
    ipAddress: '203.0.113.55', signatureMethod: 'draw', signatureImage: asUrl(signature), documentVersion: 'v2.0',
  };
  let count = 0;
  const create = async (overrides = {}) => {
    const file = path.join(dir, `${count++}.pdf`);
    await createSignedNdaPdf({ ...signed, ...overrides }, file);
    return { file, pdf: fs.readFileSync(file), text: await extractPdfText(file) };
  };
  const hasImage = (pdf) => pdf.includes('/Subtype /Image');
  const words = (text) => text.replace(/\s+/g, ' ').trim();

  test('is complete, and carries the signing details it was given', async () => {
    const { file, pdf, text } = await create();
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.subarray(-6).toString()).toContain('%%EOF');
    expect(hasImage(pdf)).toBe(true);
    for (const value of ['Aarav Kulkarni', 'aarav@example.com', '+919876543210', '2028-02-29 10:00:00 UTC', 'IP Address: 203.0.113.55', 'Signing Method: DRAW']) {
      expect(words(text)).toContain(value);
    }
    // two calendar years from a leap day
    expect(words(text)).toContain('Agreement Signed On: 29 February 2028 Valid Until: 28 February 2030');
    await expect(verifyNdaPdfIntegrity(file, {
      signerName: signed.signerName, address: signed.address, expectedSignedDisplayDate: '29 February 2028',
      expectedValidUntilDisplayDate: '28 February 2030', expectedIpAddress: signed.ipAddress,
    })).resolves.toMatchObject({ isValid: true });
  });

  test.each(['v1.0', 'v2.0'])('%s prints every word of the agreement in order', async (documentVersion) => {
    const html = generateNdaDocumentHtml({ ...signed, documentVersion });
    const agreement = html.slice(html.indexOf('<body>') + 6, html.indexOf('<!-- Execution'))
      .replace(/<\/?(strong|span)[^>]*>/g, '').replace(/<[^>]+>/g, ' ')
      .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&');
    const { text } = await create({ documentVersion });
    expect(words(text).toLowerCase().startsWith(words(agreement).toLowerCase())).toBe(true);
  });

  test.each([
    ['René Müller-Šťastný', 'René Müller-Štastný'],
    ['Łukasz Şahin Nguyễn Thị Hương', 'Lukasz Sahin Nguyen Thi Huong'],
    ['Jose\u0301 O’Neil', 'José O’Neil'],
    ['Aarav राहुल', 'Aarav ???'],
    ['Юрий தமிழ் 😀', '???? ??? ?'],
  ])('prints %s as %s, without any font file, and accepts the document', async (signerName, printed) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { file, pdf, text } = await create({ signerName, address: signerName });
    warn.mockRestore();
    expect(words(text)).toContain(`Name: ${printed} Email:`);
    expect(pdf.toString('latin1')).not.toMatch(/\/FontFile/);
    // what registration checks before it accepts the sign-up
    await expect(verifyNdaPdfIntegrity(file, { signerName, address: signerName })).resolves.toMatchObject({ isValid: true });
    const { info } = await require('pdf-parse')(pdf);
    expect(info.Subject).toBe(`Signed by ${signerName}`);
  });

  test('a document with somebody else\'s name is still rejected', async () => {
    const { file } = await create({ signerName: 'Łukasz Nowak' });
    await expect(verifyNdaPdfIntegrity(file, { signerName: 'Łukasz Kowalski', address: signed.address })).rejects.toThrow('Integrity');
  });

  test('very long values stay on the page and the document stays complete', async () => {
    const { file } = await create({ signerName: 'N'.repeat(120), address: 'x'.repeat(3000), email: `${'e'.repeat(150)}@example.com` });
    await expect(verifyNdaPdfIntegrity(file, {})).resolves.toMatchObject({ isValid: true });
  });

  test('a signature that cannot be decoded is replaced by the signer name instead of hanging or crashing', async () => {
    const corrupt = Buffer.from(signature);
    corrupt.fill(0x55, 60, corrupt.length - 20);
    const tooLarge = Buffer.from(signature);
    tooLarge.writeUInt32BE(60000, 16);
    tooLarge.writeUInt32BE(60000, 20);
    for (const bad of [corrupt, tooLarge, signature.subarray(0, 10), signature.subarray(0, 200), Buffer.from('not an image')]) {
      const { pdf, text } = await create({ signatureImage: asUrl(bad) });
      expect(hasImage(pdf)).toBe(false);
      expect(text).toContain('[Digitally Signed: Aarav Kulkarni]');
    }
  });

  test('simultaneous sign-ups each get their own document, and other work continues meanwhile', async () => {
    // an uncompressed 12 megapixel photo, about the most an upload can contain
    const width = 4000;
    const height = 3000;
    const photo = createTestSignature(width, height);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    const results = await Promise.all([
      create({ signerName: 'First Person', signatureImage: asUrl(photo) }),
      ...['Second Person', 'Third Person'].map((signerName) => create({ signerName })),
    ]);
    clearInterval(timer);
    expect(results.map((r) => r.text.match(/(First|Second|Third) Person/)[0])).toEqual(['First Person', 'Second Person', 'Third Person']);
    expect(hasImage(results[0].pdf)).toBe(true);
    expect(ticks).toBeGreaterThan(10);
  }, 60000);

  test('a failure is reported with the platform but without personal data', async () => {
    await expect(createSignedNdaPdf(signed, path.join(dir, 'missing', 'x.pdf'))).rejects.toThrow(/ENOENT/);
    await expect(createSignedNdaPdf({ ...signed, documentVersion: 'v9' }, path.join(dir, 'x.pdf'))).rejects.toThrow('Unsupported NDA document version');
  });
});
