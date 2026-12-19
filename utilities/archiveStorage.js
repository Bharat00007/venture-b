const AWS = require('aws-sdk');

/**
 * Direct access to objects in Cloudflare R2, for chat archives and their attachments.
 *
 * Unlike uploadFilesToR2 it keeps everything in memory (no temporary files), reports every
 * failure to its caller, and never produces a public address.
 */
let client;
const r2 = () => {
  client ??= new AWS.S3({
    endpoint: process.env.R2_ENDPOINT || `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    region: process.env.R2_REGION || 'auto',
    signatureVersion: 'v4',
    s3ForcePathStyle: true,
    maxRetries: 2,
    httpOptions: { connectTimeout: 5000, timeout: 60000 },
  });
  return client;
};

const isMissing = (err) => ['NoSuchKey', 'NotFound'].includes(err.code);

/** Where new archives go: a bucket of their own if configured, else the existing one. */
const archiveBucket = () => process.env.R2_ARCHIVE_BUCKET_NAME || process.env.R2_BUCKET_NAME;
const mediaBucket = () => process.env.R2_BUCKET_NAME;

const put = (Bucket, Key, Body, Metadata = {}) => r2().putObject({
  Bucket, Key, Body, Metadata, ContentType: 'application/octet-stream', CacheControl: 'private, no-store',
}).promise();

/** The object's content, or null when there is no such object. */
async function get(Bucket, Key) {
  try {
    return (await r2().getObject({ Bucket, Key }).promise()).Body;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Succeeds too when the object is already gone. */
const remove = (Bucket, Key) => r2().deleteObject({ Bucket, Key }).promise();

module.exports = { archiveBucket, mediaBucket, put, get, remove };
