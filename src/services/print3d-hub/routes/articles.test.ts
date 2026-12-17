import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import Article from '../models/Article';
import router from './management.routes';
import { loginAdminController, uploadImageController } from '../controllers/management.controller';
import { migrateArticles } from '../services/article-migration';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
function call(method: string, url: string, body = {}, token = '') {
  return new Promise<any>((resolve, reject) => {
    const req = { method, url, body, headers: { authorization: 'Bearer ' + token } };
    const res = {
      code: 200,
      status(n: number) {
        this.code = n;
        return this;
      },
      json(value: unknown) {
        resolve({ code: this.code, ...JSON.parse(JSON.stringify(value)) });
      },
    };
    router(req as any, res as any, (e) => reject(e ?? new Error('unmatched route')));
  });
}
function login() {
  vi.stubEnv('BLUEPRINT_ADMIN_USER', 'test');
  vi.stubEnv('BLUEPRINT_ADMIN_PASS', 'test');
  vi.stubEnv('BLUEPRINT_ADMIN_SESSION_SECRET', 'testing');
  let token = '';
  loginAdminController(
    { body: { username: 'test', password: 'test' } } as any,
    {
      status() {
        return this;
      },
      json(data: any) {
        token = data.token;
      },
    } as any,
  );
  return token;
}
const body = {
  slug: 'test',
  titleEn: 'Test',
  titleHe: 'בדיקה',
  excerptEn: 'Intro',
  excerptHe: 'מבוא',
  bodyEn: 'Body',
  bodyHe: 'טקסט',
};
it('requires an admin session for every mutation, upload and draft listing', async () => {
  for (const [method, url] of [
    ['POST', '/articles'],
    ['PUT', '/articles/1'],
    ['DELETE', '/articles/1'],
    ['GET', '/articles/admin/all'],
    ['POST', '/upload/image'],
  ]) {
    expect((await call(method, url)).code).toBe(401);
  }
});
it('filters public requests and projects both bodies out of the list', async () => {
  const sort = vi.fn().mockResolvedValue([]);
  const find = vi.spyOn(Article, 'find').mockReturnValue({ sort } as any);
  const filter = { status: 'published', isSample: { $ne: true } };
  expect((await call('GET', '/articles')).data).toEqual([]);
  expect(find).toHaveBeenCalledWith(filter, '-bodyEn -bodyHe');
  expect(sort).toHaveBeenCalledWith({ publishedAt: -1, _id: -1 });
  const one = vi
    .spyOn(Article, 'findOne')
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(new Article(body));
  expect((await call('GET', '/articles/draft')).code).toBe(404);
  expect(one).toHaveBeenCalledWith({ ...filter, slug: 'draft' });
  expect((await call('GET', '/articles/test')).data).toMatchObject(body);
});
it('preserves dates on editing and republishing and allows explicit dates', async () => {
  const token = login();
  vi.spyOn(Article.prototype, 'save').mockImplementation(async function (this: any) {
    await this.validate();
    return this;
  });
  const date = '2025-02-05T13:00:00.000Z';
  const created = await call(
    'POST',
    '/articles',
    { ...body, publishedAt: date, status: 'published' },
    token,
  );
  expect(created.code).toBe(201);
  const doc = new Article({ ...created.data, _id: created.data.id });
  vi.spyOn(Article, 'findById').mockResolvedValue(doc);
  const edit = (data: any) => call('PUT', '/articles/' + doc.id, data, token);
  for (const data of [{ titleEn: 'New' }, { status: 'draft' }, { status: 'published' }])
    expect((await edit(data)).data.publishedAt).toBe(date);
  expect((await edit({ publishedAt: '2025-02-31' })).code).toBe(400);
  expect((await edit({ publishedAt: '2026-01-01' })).data.publishedAt).toBe(
    '2026-01-01T00:00:00.000Z',
  );
  vi.spyOn(Article, 'findByIdAndDelete').mockResolvedValue(doc);
  expect((await call('DELETE', '/articles/' + doc.id, {}, token)).success).toBe(true);
});
it('uploads a public image and verifies every migrated cover before changing its reference', async () => {
  vi.stubEnv('SPACES_ACCESS_KEY_ID', 'test');
  vi.stubEnv('SPACES_SECRET_ACCESS_KEY', 'test');
  const objects = new Map<string, Uint8Array>();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, opts: any) => {
      if (opts.method === 'PUT') {
        expect(opts.headers['x-amz-acl']).toBe('public-read');
        objects.set(url, opts.body);
      }
      return new Response(objects.get(url));
    }),
  );
  const dir = path.resolve('src/services/print3d-hub/blog');
  const docs = readdirSync(dir)
    .filter((f) => f.endsWith('.webp'))
    .map((f) => new Article({ coverImageUrl: '/blog/' + f }));
  const json = vi.fn();
  await uploadImageController(
    {
      file: {
        buffer: readFileSync(path.join(dir, path.basename(docs[0].coverImageUrl))),
        mimetype: 'image/webp',
        originalname: 'cover.webp',
      },
    } as any,
    {
      status() {
        return this;
      },
      json,
    } as any,
  );
  expect(json).toHaveBeenCalledWith({
    success: true,
    url: expect.stringContaining('.digitaloceanspaces.com/uploads/blueprint/'),
  });
  const samples = vi.spyOn(Article, 'updateMany').mockResolvedValue({} as any);
  vi.spyOn(Article, 'find').mockResolvedValue(docs);
  const update = vi.spyOn(Article, 'updateOne').mockResolvedValue({} as any);
  await migrateArticles();
  expect(samples).toHaveBeenCalledWith(
    { isSample: true, status: 'published' },
    { $set: { status: 'draft' } },
    { timestamps: false },
  );
  expect(update).toHaveBeenCalledTimes(10);
  expect(objects.size).toBe(11);
});
