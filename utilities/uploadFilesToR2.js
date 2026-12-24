const fs = require('fs');
const AWS = require('aws-sdk');
require('dotenv').config();

const {
  R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY,
  R2_BUCKET_NAME,
  R2_ACCOUNT_ID,
  R2_REGION,
} = process.env;

const r2 = new AWS.S3({
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  accessKeyId: R2_ACCESS_KEY_ID,
  secretAccessKey: R2_SECRET_ACCESS_KEY,
  region: R2_REGION,
  signatureVersion: "v4",
});

/**
 * Returns the public CDN / worker URL for a given object key in Cloudflare R2.
 * Defaults to the production R2 worker domain if R2_PUBLIC_URL is not set.
 */
function getR2PublicUrl(keyName) {
  const base = (process.env.R2_PUBLIC_URL || 'https://pub-e4e65ff31f4b469694a88010586c6d6e.r2.dev').replace(/\/+$/, '');
  const cleanKey = String(keyName || '').replace(/^\/+/, '');
  return `${base}/${cleanKey}`;
}

/**
 * `cacheControl` tells browsers how long they may keep the file. Leave it out unless every new
 * version of the file gets a URL of its own.
 */
async function uploadFilesToR2(localFilePath, keyName, contentType = "image/png", cacheControl = undefined) {
  console.log("Trying to read file from:", localFilePath);
  try {
    const fileContent = fs.readFileSync(localFilePath);

    // Note: Cloudflare R2 buckets do not support S3 canned ACLs (e.g. public-read).
    // Access is managed via R2 public bucket access or custom domain routing.
    const params = {
      Bucket: R2_BUCKET_NAME,
      Key: keyName,
      Body: fileContent,
      ContentType: contentType,
      ...(cacheControl && { CacheControl: cacheControl }),
    };

    await r2.upload(params).promise();
    return getR2PublicUrl(keyName);
  } finally {
    try {
      if (fs.existsSync(localFilePath)) {
        fs.unlinkSync(localFilePath); // remove local file after upload
      }
    } catch (cleanupErr) {
      console.warn("Could not remove temp file:", localFilePath, cleanupErr.message);
    }
  }
}

// Delete a file from R2 by key
async function deleteFromR2(keyName) {
  try {
    const params = {
      Bucket: R2_BUCKET_NAME,
      Key: keyName,
    };
    await r2.deleteObject(params).promise();
    console.log(`Deleted from R2: ${keyName}`);
  } catch (err) {
    console.error(`Failed to delete from R2: ${keyName}`, err);
  }
}

uploadFilesToR2.deleteFromR2 = deleteFromR2;
uploadFilesToR2.getR2PublicUrl = getR2PublicUrl;

module.exports = uploadFilesToR2;
