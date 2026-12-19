/**
 * Checks on the machine it runs on that signed NDA PDFs can be created:
 *
 *   npm run nda:check                 keep nothing
 *   npm run nda:check -- --keep       keep the sample PDF, to open it
 *
 * Uses made-up data. Touches neither the database nor file storage.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return ~crc >>> 0;
}

/** A transparent PNG with a drawn line, as the signature pad produces it. */
function createTestSignature(width = 400, height = 120) {
  const rowLength = width * 4 + 1;
  const pixels = Buffer.alloc(rowLength * height);
  for (let x = 10; x < width - 10; x++) {
    const y = Math.round(height / 2 + Math.sin(x / 22) * 30 + Math.cos(x / 9) * 12);
    for (let dy = -2; dy <= 2; dy++) pixels.set([10, 20, 90, 255], (y + dy) * rowLength + 1 + x * 4);
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8); // 8 bits per channel, RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function checkNdaPdf({ keep = false, log = console.log } = {}) {
  const { createSignedNdaPdf, verifyNdaPdfIntegrity } = require('./ndaGenerator');
  const { buildNdaValidityMetadata } = require('./ndaValidityUtils');

  log(`Node ${process.version} on ${process.platform}/${process.arch} (${os.release()}), ${Math.round(os.freemem() / 1048576)} MB memory free`);

  // Where registration writes the file before uploading it
  const workDir = path.join(__dirname, '..', 'tmp');
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, `nda-check-${process.pid}.pdf`);
  try {
    const validity = buildNdaValidityMetadata(new Date());
    const person = { signerName: 'Test Person राहुल', address: '1 Test Road, Nagpur' };
    const started = process.hrtime.bigint();
    await createSignedNdaPdf({
      ...person,
      email: 'test@example.com',
      contactNo: '+910000000000',
      signedAt: validity.signedDateIso,
      signedTime: validity.signedTimeUtc,
      signedAtTimestamp: validity.signedAtDate,
      validUntilTimestamp: validity.validUntilDate,
      ipAddress: '203.0.113.1',
      signatureMethod: 'draw',
      signatureImage: `data:image/png;base64,${createTestSignature().toString('base64')}`,
    }, file);
    log(`Created in ${(process.hrtime.bigint() - started) / 1000000n} ms, ${fs.statSync(file).size} bytes, in ${workDir}`);

    const { message } = await verifyNdaPdfIntegrity(file, {
      ...person,
      expectedSignedDisplayDate: validity.signedDisplayDate,
      expectedValidUntilDisplayDate: validity.validUntilDisplayDate,
      expectedIpAddress: '203.0.113.1',
    });
    log(message);
    if (!fs.readFileSync(file).includes('/Subtype /Image')) throw new Error('The signature image is missing from the PDF.');
    log('Signature image embedded. Valid until', validity.validUntilDisplayDate);
    if (keep) log(`Sample kept at ${file}`);
  } finally {
    if (!keep) fs.rmSync(file, { force: true });
  }
}

if (require.main === module) {
  checkNdaPdf({ keep: process.argv.includes('--keep') })
    .then(() => console.log('OK: this machine can create signed NDA PDFs.'))
    .catch((err) => {
      console.error('FAILED:', err);
      process.exitCode = 1;
    });
}

module.exports = { checkNdaPdf, createTestSignature };
