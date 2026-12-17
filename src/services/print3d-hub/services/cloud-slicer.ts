import { providerQuote } from './cloudslicer3d';
import { sign } from 'node:crypto';
import { IdentityPoolClient, Impersonated, IdTokenClient } from 'google-auth-library';
import { connect } from 'node:http2';
import { createReadStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { SlicerService, type SlicingResult } from './slicer.service';

const local = new SlicerService();
let client: IdTokenClient | undefined;

async function bearer(origin: string, encoded: string) {
  if (!client || client.targetAudience !== origin) {
    const key = Buffer.from(encoded, 'base64');
    const audience =
      '//iam.googleapis.com/projects/775597197543/locations/global/workloadIdentityPools/blueprint-slicing/providers/digitalocean';
    const sourceClient = new IdentityPoolClient({
      audience,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: 'https://sts.googleapis.com/v1/token',
      subject_token_supplier: {
        async getSubjectToken() {
          const iat = Math.floor(Date.now() / 1000);
          const input = [
            { alg: 'RS256', typ: 'JWT', kid: 'blueprint-v1' },
            {
              iss: 'https://atrium-api-m9mrm.ondigitalocean.app/blueprint-slicing',
              sub: 'blueprint-api',
              aud: 'https:' + audience,
              iat,
              exp: iat + 300,
            },
          ]
            .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
            .join('.');
          return input + '.' + sign('RSA-SHA256', Buffer.from(input), key).toString('base64url');
        },
      },
    });
    client = new IdTokenClient({
      targetAudience: origin,
      idTokenProvider: new Impersonated({
        sourceClient,
        targetPrincipal: 'blueprint-invoker@atrium-518001.iam.gserviceaccount.com',
        targetScopes: [],
      }),
    });
  }

  const value = (await client.getRequestHeaders()).get('authorization');
  if (!value) throw new Error('Missing authorization');
  return value;
}

export async function streamSlice(
  origin: string,
  authorization: string,
  file: string,
  material: string,
  infillDensity: number,
  layerHeight: number,
  signal: AbortSignal,
): Promise<SlicingResult> {
  signal.throwIfAborted();
  const size = statSync(file).size;
  const session = connect(origin);
  session.on('error', () => session.destroy());
  try {
    const request = session.request(
      {
        ':method': 'POST',
        ':path': '/slice',
        authorization,
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'x-material': material,
        'x-infill': String(infillDensity),
        'x-layer-height': String(layerHeight),
      },
      { signal },
    );
    let status = 0;
    request.on('response', (headers) => {
      status = Number(headers[':status']);
    });
    const receive = async () => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) throw new Error('Invalid response');
      }
      if (status === 429) throw new Error('SLICER_BUSY');
      if (status === 504) throw new Error('SLICER_TIMEOUT');
      const data = JSON.parse(body);
      if (status === 400 && ['MODEL_TOO_LARGE', 'INVALID_STL_FILE'].includes(data.error))
        throw new Error(data.error);
      const { weightg, timeSeconds } = data;
      if (
        status !== 200 ||
        !Number.isFinite(weightg) ||
        weightg <= 0 ||
        !Number.isFinite(timeSeconds) ||
        timeSeconds <= 0
      )
        throw new Error('Invalid result');
      return { weightg, timeSeconds, material, infillDensity, layerHeight };
    };
    const [result] = await Promise.all([
      receive(),
      pipeline(createReadStream(file), request, { signal }),
    ]);
    return result;
  } finally {
    session.destroy();
  }
}

export async function sliceForQuote(
  file: string,
  material: string,
  infill: number,
  height: number,
  signal: AbortSignal,
) {
  const origin = process.env.BLUEPRINT_SLICER_URL;
  const key = process.env.BLUEPRINT_SLICER_CREDENTIALS_BASE64;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(150_000)]);
  if (process.env.BLUEPRINT_CLOUDSLICER_TOKEN) {
    try {
      const quote = await providerQuote(
        file,
        material,
        infill,
        height,
        AbortSignal.any([deadline, AbortSignal.timeout(75_000)]),
      );
      if (quote) return quote;
    } catch {
      if (signal.aborted) throw new Error('SLICER_CANCELLED');
      console.warn('Cloud Slicer unavailable for Blueprint quote');
    }
    if (!origin || !key) throw new Error('SLICER_UNAVAILABLE');
  }
  if (!origin && !key) return local.sliceModel(file, material, infill, height, signal);
  if (!origin || !/^https:\/\/blueprint-slicer-[a-z0-9.-]+\.run\.app$/.test(origin) || !key)
    throw new Error('SLICER_UNAVAILABLE');
  try {
    const token = await bearer(origin, key).catch(() => {
      throw new Error('SLICER_UNAVAILABLE');
    });
    return await streamSlice(origin, token, file, material, infill, height, deadline);
  } catch (error) {
    if (deadline.aborted) throw new Error('SLICER_TIMEOUT');
    if (
      error instanceof Error &&
      ['SLICER_BUSY', 'SLICER_TIMEOUT', 'MODEL_TOO_LARGE', 'INVALID_STL_FILE'].includes(
        error.message,
      )
    )
      throw new Error(error.message);
    throw new Error('SLICER_UNAVAILABLE');
  }
}
