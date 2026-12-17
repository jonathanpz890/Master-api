import { Router } from 'express';
import Article from '../models/Article';
import { checkAuth } from '../controllers/management.controller';

const router = Router();
const visible = { status: 'published', isSample: { $ne: true } };
const editable = [
  'slug',
  'titleEn',
  'titleHe',
  'excerptEn',
  'excerptHe',
  'bodyEn',
  'bodyHe',
  'coverImageUrl',
  'status',
  'publishedAt',
];

router.get('/', async (_req, res) => {
  const data = await Article.find(visible, '-bodyEn -bodyHe').sort({ publishedAt: -1, _id: -1 });
  res.json({ success: true, data });
});
router.get('/admin/all', checkAuth, async (_req, res) => {
  res.json({ success: true, data: await Article.find().sort({ updatedAt: -1 }) });
});
router.get('/:slug', async (req, res) => {
  const data = await Article.findOne({ ...visible, slug: req.params.slug });
  if (!data) return res.status(404).json({ error: 'Article not found' });
  res.json({ success: true, data });
});

router.use(checkAuth);
router.param('id', (_req, res, next, id) => {
  if (!/^[a-f0-9]{24}$/i.test(id)) return res.status(404).json({ error: 'Article not found' });
  next();
});

router.post('/', save);
router.put('/:id', save);
async function save(req: import('express').Request, res: import('express').Response) {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return res.status(400).json({ error: 'Invalid article' });
  const fields = editable.filter(
    (key) => Object.hasOwn(body, key) && !(key === 'publishedAt' && body[key] === null),
  );
  if (
    !fields.length ||
    fields.some(
      (key) => typeof body[key] !== 'string' || (key !== 'coverImageUrl' && !body[key].trim()),
    )
  )
    return res.status(400).json({ error: 'Invalid article fields' });
  if (fields.includes('publishedAt')) {
    const date = body.publishedAt;
    if (
      !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date.slice(0, 10)).toISOString().slice(0, 10) !== date.slice(0, 10)
    )
      return res.status(400).json({ error: 'Invalid publication date' });
  }
  const doc = req.params.id ? await Article.findById(req.params.id) : new Article();
  if (!doc) return res.status(404).json({ error: 'Article not found' });
  if (
    body.coverImageUrl &&
    body.coverImageUrl !== doc.coverImageUrl &&
    !/^https:\/\/[^\s]+$/.test(body.coverImageUrl)
  )
    return res.status(400).json({ error: 'Use a permanent HTTPS image URL' });
  doc.set(Object.fromEntries(fields.map((key) => [key, body[key]])));
  if (doc.status === 'published') {
    if (!doc.publishedAt) doc.publishedAt = new Date();
    doc.isSample = false;
  }
  try {
    await doc.save();
    res.status(req.params.id ? 200 : 201).json({ success: true, data: doc });
  } catch (error: any) {
    if (error.code === 11000) return res.status(409).json({ error: 'Slug already exists' });
    if (error.name === 'ValidationError') return res.status(400).json({ error: 'Invalid article' });
    throw error;
  }
}
router.delete('/:id', async (req, res) => {
  if (!(await Article.findByIdAndDelete(req.params.id)))
    return res.status(404).json({ error: 'Article not found' });
  res.json({ success: true });
});
export default router;
