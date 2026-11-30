/*
 * Cloudflare R2 helper (no npm packages needed).
 * R2 speaks the S3 protocol, so this signs requests with AWS Signature V4.
 *
 * Vercel environment variables:
 *   R2_ACCOUNT_ID         Cloudflare account ID
 *   R2_BUCKET             bucket name (keep it PRIVATE; the site serves files through /m/)
 *   R2_ACCESS_KEY_ID      R2 API token: Access Key ID (Object Read & Write on that bucket)
 *   R2_SECRET_ACCESS_KEY  R2 API token: Secret Access Key
 *
 * When these are not all set, the site keeps using Supabase Storage exactly as before.
 */
import crypto from 'node:crypto';

const env = (k) => String(process.env[k] || '').trim();

export function r2Configured() {
  return Boolean(env('R2_ACCOUNT_ID') && env('R2_BUCKET') && env('R2_ACCESS_KEY_ID') && env('R2_SECRET_ACCESS_KEY'));
}

const sha256hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encodePath = (p) => p.split('/').map(rfc3986).join('/');

/* Core signer. Produces a presigned URL (query-string auth). Exported so it can be tested
   against the published AWS example. */
export function presignUrl({ method, host, uriPath, region, service = 's3', accessKey, secretKey, expires, headers = {}, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + region + '/' + service + '/aws4_request';
  const allHeaders = { host, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
  const names = Object.keys(allHeaders).sort();
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': accessKey + '/' + scope,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': names.join(';')
  };
  const canonicalQuery = Object.keys(query).sort().map((k) => rfc3986(k) + '=' + rfc3986(query[k])).join('&');
  const canonicalHeaders = names.map((n) => n + ':' + allHeaders[n] + '\n').join('');
  const canonicalRequest = [method, uriPath, canonicalQuery, canonicalHeaders, names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return 'https://' + host + uriPath + '?' + canonicalQuery + '&X-Amz-Signature=' + signature;
}

function target(key) {
  const account = env('R2_ACCOUNT_ID');
  const bucket = env('R2_BUCKET');
  const host = account + '.r2.cloudflarestorage.com';
  const uriPath = '/' + rfc3986(bucket) + (key ? '/' + encodePath(key) : '');
  return { host, uriPath };
}

const creds = () => ({ accessKey: env('R2_ACCESS_KEY_ID'), secretKey: env('R2_SECRET_ACCESS_KEY'), region: 'auto' });

/* One-time URL the browser PUTs the file to. The Content-Type is part of the signature,
   so the browser must send exactly that type. */
export function presignPut(key, contentType, expires = 900) {
  const { host, uriPath } = target(key);
  return presignUrl({ method: 'PUT', host, uriPath, expires, headers: { 'content-type': contentType }, ...creds() });
}

/* Short-lived read URL (used to send large files and videos straight from R2). */
export function presignGet(key, expires = 3600) {
  const { host, uriPath } = target(key);
  return presignUrl({ method: 'GET', host, uriPath, expires, ...creds() });
}

/* Server-side request with the signature in the Authorization header. */
async function signedFetch(method, key, extra = {}) {
  const { host, uriPath } = target(key);
  const { accessKey, secretKey, region } = creds();
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex('');
  const headers = { host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate, ...(extra.headers || {}) };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => n + ':' + String(headers[n]).trim() + '\n').join('');
  const canonicalRequest = [method, uriPath, '', canonicalHeaders, names.join(';'), payloadHash].join('\n');
  const scope = dateStamp + '/' + region + '/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + secretKey, dateStamp), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const send = { ...headers };
  delete send.host;
  send.Authorization = 'AWS4-HMAC-SHA256 Credential=' + accessKey + '/' + scope + ', SignedHeaders=' + names.join(';') + ', Signature=' + signature;
  return fetch('https://' + host + uriPath, { method, headers: send, signal: extra.signal });
}

/* Read a file from R2. Returns the fetch Response (check .ok / .status). */
export function r2Get(key, range) {
  return signedFetch('GET', key, range ? { headers: { range } } : {});
}

export async function r2Delete(key) {
  const r = await signedFetch('DELETE', key);
  if (!r.ok && r.status !== 404) throw new Error('R2 delete answered ' + r.status);
}

/* Is the bucket reachable with these keys? Used by the health check. */
export async function r2Ping() {
  const r = await signedFetch('HEAD', '', { signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined });
  return { ok: r.ok, status: r.status };
}
