import { createHash, createHmac, randomUUID } from 'node:crypto';
import path from 'node:path';

const bucket = 'atrium-uploads';
const region = 'fra1';
const publicBaseUrl = 'https://atrium-uploads.fra1.digitaloceanspaces.com';

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac('sha256', key).update(value).digest();

export const uploadImageToSpaces = async (
  appName: string,
  buffer: Buffer,
  contentType: string,
  originalName: string,
): Promise<{ key: string; url: string }> => {
  const accessKey = process.env.SPACES_ACCESS_KEY_ID;
  const secretKey = process.env.SPACES_SECRET_ACCESS_KEY;
  if (!accessKey || !secretKey) throw new Error('Spaces credentials are not configured');
  if (!/^[a-z0-9-]+$/.test(appName)) throw new Error('Invalid app storage namespace');

  const extension =
    path
      .extname(originalName)
      .toLowerCase()
      .replace(/[^.a-z0-9]/g, '') || '.img';
  const key = `uploads/${appName}/assets/${randomUUID()}${extension}`;
  const host = `${bucket}.${region}.digitaloceanspaces.com`;
  // Use virtual-hosted style consistently: the bucket is in Host, not the path.
  const canonicalUri = `/${key.split('/').map(encodeURIComponent).join('/')}`;
  const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = now.slice(0, 8);
  const payloadHash = sha256(buffer);
  // Uploaded product images must be readable by storefront visitors.
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-acl:public-read\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${now}\n`;
  const signedHeaders = 'content-type;host;x-amz-acl;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = `PUT\n${canonicalUri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${now}\n${scope}\n${sha256(canonicalRequest)}`;
  const dateKey = hmac(`AWS4${secretKey}`, date);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, 's3');
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(`https://${host}${canonicalUri}`, {
    method: 'PUT',
    headers: {
      Authorization: authorization,
      'Content-Type': contentType,
      'x-amz-acl': 'public-read',
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': now,
    },
    body: new Uint8Array(buffer),
  });
  if (!response.ok) {
    // Spaces returns an XML error document with a useful code/message/request ID.
    // Keep it bounded; never include the Authorization header, signing material,
    // uploaded bytes, or response headers in logs/errors.
    const errorBody = (await response.text()).slice(0, 4_000);
    throw new Error(
      `Spaces upload failed (${response.status})${errorBody ? `: ${errorBody}` : ''}`,
    );
  }
  return { key, url: `${publicBaseUrl}/${key}` };
};
