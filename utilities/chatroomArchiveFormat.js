const crypto = require('crypto');
const { once } = require('events');
const zlib = require('zlib');
const { promisify } = require('util');

/**
 * File format of a chat room archive: one JSON record per line ({ type, ... }), compressed,
 * then encrypted with AES-256-GCM. The storage bucket may be publicly readable, so encryption
 * is what keeps an archive private. Its key is kept in the database only.
 *
 * GCM also authenticates: a damaged, truncated or exchanged file fails to decrypt.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;
const gunzip = promisify(zlib.gunzip);

const createKey = () => crypto.randomBytes(32).toString('base64');
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/** Packs (async) iterable records. `context` ties the file to its deletion record. */
async function pack(records, key, context) {
  const gzip = zlib.createGzip();
  const chunks = [];
  gzip.on('data', (chunk) => chunks.push(chunk));
  let count = 0;
  for await (const record of records) {
    count++;
    if (!gzip.write(`${JSON.stringify(record)}\n`)) await once(gzip, 'drain');
  }
  const finished = once(gzip, 'end');
  gzip.end(JSON.stringify({ type: 'end', count }));
  await finished;

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
  cipher.setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(Buffer.concat(chunks)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** The records of an archive. Throws when it is not complete and unchanged. */
async function unpack(file, key, context) {
  const tag = file.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm', Buffer.from(key, 'base64'), file.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES }
  );
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(tag);
  const compressed = Buffer.concat([decipher.update(file.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
  const records = (await gunzip(compressed)).toString('utf8').split('\n').map((line) => JSON.parse(line));
  const end = records.pop();
  if (end.type !== 'end' || end.count !== records.length) throw new Error('Archive is incomplete');
  return records;
}

module.exports = { createKey, sha256, pack, unpack };
