import { createRequire } from 'node:module';
import type { RequestHandler } from 'express';
// Shared subset of Mongoose 6, 8 and 9. Their ambient type declarations conflict.
interface Query<T> {
  select(fields: string): Query<T>;
  sort(order: Record<string, number>): Query<T>;
  skip(n: number): Query<T>;
  limit(n: number): Query<T>;
  maxTimeMS(ms: number): Query<T>;
  populate(path: string, fields: string): Query<T>;
  lean(): Promise<T>;
}
interface ServiceModel {
  aggregate(pipeline: object[]): {
    option(options: object): Promise<{ _id: string; total: number; amount?: number }[]>;
  };
  find(filter: object): Query<unknown[]>;
  findById(id: string): Query<{ id: string } | null>;
  estimatedDocumentCount(): { maxTimeMS(ms: number): Promise<number> };
  updateOne(filter: object, update: object, options: object): Promise<{ matchedCount: number }>;
}
import { z } from 'zod';
import type { catalog } from './catalog.js';

export type AppId = keyof typeof catalog;
// Use the running service's own connection, BSON implementation and schema validators.
const require = createRequire(import.meta.url);
const drivers = {
  blueprint: 'mongoose-print3d',
  bynder: 'mongoose-bynder',
  bingory: 'mongoose-bingory',
};
function connection(id: Exclude<AppId, 'langory' | 'hourglass-sand-sort'>) {
  return require(drivers[id]).connection as {
    readyState: number;
    models: Record<string, ServiceModel>;
  };
}
export const connected = (id: AppId) => id !== 'langory' && id !== 'hourglass-sand-sort' && connection(id).readyState === 1;
type Field = string[] | 'text' | 'long' | 'toggle' | 'urls' | 'materials' | [number, number];
interface Resource {
  columns: string[];
  search: string[];
  fields: Record<string, Field>;
  controller?: string;
}
function resource(
  columns: string,
  search = '',
  fields: Resource['fields'] = {},
  controller?: string,
): Resource {
  return {
    columns: columns.split(' '),
    search: search.split(' ').filter(Boolean),
    fields,
    ...(controller ? { controller } : {}),
  };
}
const common = { nameEn: 'text', nameHe: 'text', active: 'toggle' } as const;
const titles = { titleEn: 'text', titleHe: 'text' } as const;
export const resources: Record<AppId, Record<string, Resource>> = {
  blueprint: {
    Order: resource(
      'id status totalWithVat currency createdAt customer comments models.name models.quantity models.material models.color models.infill models.layerHeight models.weightg models.timeSeconds models.price subtotal vatAmount',
      'id status',
      { status: ['pending', 'slicing', 'printing', 'completed', 'shipped'] },
      'updateOrderStatusController',
    ),
    Customer: resource('name email phone createdAt comments', 'name email phone', {
      name: 'text',
      phone: 'text',
      comments: 'long',
    }),
    Product: resource(
      'nameEn slug active sortOrder categoryEn imageUrl',
      'nameEn nameHe slug categoryEn',
      {
        ...common,
        slug: 'text',
        descriptionEn: 'long',
        descriptionHe: 'long',
        categoryEn: 'text',
        categoryHe: 'text',
        sortOrder: [-100000, 100000],
        imageUrls: 'urls',
      },
      'updateProductController',
    ),
    Filament: resource(
      'nameEn material stock active isDefault id',
      'id nameEn nameHe hex',
      { ...common, stock: 'toggle', isDefault: 'toggle', hex: 'text', material: 'materials' },
      'updateFilamentController',
    ),
    ModelingRequest: resource(
      'projectName name status createdAt email phone dimensions description notes id',
      'id name email projectName status',
      { status: ['new', 'reviewing', 'quoted', 'in_progress', 'completed'] },
      'updateModelingRequestStatusController',
    ),
    ProductInquiry: resource(
      'productNameEn name email createdAt phone material notes configuration',
      'productNameEn name email productSlug',
    ),
    GalleryItem: resource(
      'titleEn category material createdAt imageUrl',
      'titleEn titleHe material',
      {
        ...titles,
        category: ['fdm', 'flexible', 'mechanical', 'artistic'],
        descEn: 'long',
        descHe: 'long',
        material: 'text',
        layerHeight: 'text',
        infill: 'text',
        weight: 'text',
        time: 'text',
        imageUrls: 'urls',
      },
      'updateGalleryItemController',
    ),
    AnalyticsEvent: resource('eventType page language createdAt', 'eventType page language'),
    SliceJob: resource(
      'material weightg timeSeconds expiresAt layerHeight infillDensity',
      'material',
    ),
  },
  bynder: {
    User: resource('username email isVerified createdAt updatedAt', 'username email', {
      username: 'text',
      subscriptionBudget: [0, 100000000],
      profilePicture: 'text',
      'settings.general.mode': ['dark', 'light'],
      'settings.general.theme': 'text',
      'settings.general.gradients': 'toggle',
      'settings.general.gradientIntensity': [0, 100],
      'settings.general.colorIntensity': [0, 100],
      'settings.general.units': ['metric', 'imperial'],
      'settings.general.weekStart': [0, 6],
      'settings.general.sidebarDensity': 'text',
      'settings.lists.defaultView': 'text',
      'settings.lists.autoCategorize': 'toggle',
      'settings.lists.doneCollapseDelay': [0, 3600],
      'settings.recipes.smartLinkIntensity': 'text',
      'settings.recipes.autoRoundUnits': 'toggle',
    }),
    Template: resource('name createdAt updatedAt', 'name', {
      name: 'text',
      description: 'long',
      'settings.sectioned': 'toggle',
      'settings.sortable': 'toggle',
      'settings.checkable': 'toggle',
      'settings.allowMultipleSections': 'toggle',
      'settings.viewType': ['list', 'grid', 'board'],
      'settings.sharingAllowed': 'toggle',
      'settings.allowCustomFields': 'toggle',
    }),
    ScanResult: resource('userId createdAt _id'),
    ...Object.fromEntries(
      'Note List Project Plan Recipe RecipeLog MealPlan Habit Watchlist Achievement Dream Expense Debt Subscription AssistantChat Notification'
        .split(' ')
        .map((name) => [name, resource('userId createdAt updatedAt _id')]),
    ),
  },
  bingory: {
    User: resource('name email games._id', 'name email', { name: 'text' }),
    BingoSession: resource(
      'title creator visibility users comments.text comments.authorName comments.createdAt properties.title',
      'title creator visibility',
      { title: 'text', visibility: ['public', 'private'], about: 'long' },
    ),
  },
  langory: {},
  'hourglass-sand-sort': {},
};
async function modelFor(id: AppId, name: string) {
  if (id === 'hourglass-sand-sort' || id === 'langory') return;
  if (id === 'bingory' && !connected(id)) {
    const path = '../services/bingory/router.js';
    await (await import(path)).initializeBingory();
  }
  if (!connected(id)) return;
  return connection(id).models[name];
}
export async function counts(id: AppId) {
  return Object.fromEntries(
    await Promise.all(
      Object.keys(resources[id]).map(async (name) => {
        try {
          const model = await modelFor(id, name);
          return [name, model ? await model.estimatedDocumentCount().maxTimeMS(3000) : null];
        } catch {
          return [name, null];
        }
      }),
    ),
  );
}
// Bound each aggregation so busy stores can still show basic collection totals.
export async function insights(id: AppId) {
  if (id === 'hourglass-sand-sort' || id === 'langory' || !connected(id)) return [];
  const models = connection(id).models;
  const since = new Date(Date.now() - 30 * 86400000);
  async function grouped(name: string, field: string, match: object = {}, amount?: object) {
    const model = models[name];
    if (!model) return [];
    return await model
      .aggregate([
        { $match: match },
        {
          $group: {
            _id: field,
            total: { $sum: 1 },
            ...(amount ? { amount: { $sum: amount } } : {}),
          },
        },
        { $sort: { total: -1 } },
        { $limit: 12 },
      ])
      .option({ maxTimeMS: 4000 });
  }
  if (id === 'blueprint') {
    const [orders, events] = await Promise.all([
      grouped(
        'Order',
        '$status',
        { createdAt: { $gte: since } },
        {
          $cond: [
            { $eq: ['$currency', 'ILS'] },
            '$totalWithVat',
            { $multiply: ['$totalWithVat', 3.7] },
          ],
        },
      ),
      grouped('AnalyticsEvent', '$eventType', { createdAt: { $gte: since } }),
    ]);
    return [
      { label: 'Orders · last 30 days', rows: orders },
      { label: 'Store events · last 30 days', rows: events },
    ];
  }
  if (id === 'bingory') {
    const games = await grouped(
      'BingoSession',
      '$visibility',
      {},
      { $size: { $ifNull: ['$users', []] } },
    );
    return [{ label: 'Games by visibility', rows: games }];
  }
  const [signups, plans] = await Promise.all([
    grouped('User', '$isVerified', { createdAt: { $gte: since } }),
    grouped('Plan', '$type'),
  ]);
  return [
    {
      label: 'New users · last 30 days',
      rows: signups.map((r) => ({ ...r, _id: r._id ? 'Verified' : 'Unverified' })),
    },
    { label: 'Plans by type', rows: plans },
  ];
}
function validator(key: string, type: Field) {
  if (Array.isArray(type))
    return typeof type[0] === 'number'
      ? z.number().min(type[0]).max(Number(type[1]))
      : z.enum(type as string[]);
  if (type === 'toggle') return z.boolean();
  if (type === 'materials')
    return z
      .array(z.enum(['PLA', 'PETG', 'TPU']))
      .min(1)
      .max(3);
  if (type === 'urls')
    return z
      .array(
        z
          .string()
          .max(2048)
          .regex(/^(https?:\/\/|\/(?!\/))/i),
      )
      .max(10);
  if (key === 'hex') return z.string().regex(/^#[a-f0-9]{6}$/i);
  if (key === 'profilePicture')
    return z
      .string()
      .max(2048)
      .regex(/^(https?:\/\/|\/(?!\/)|$)/i);
  if (key === 'name' || key === 'username') return z.string().trim().min(2).max(80);
  if (key === 'title') return z.string().trim().min(2).max(120);
  if (key === 'about') return z.string().trim().max(1000);
  if (key.startsWith('settings.')) return z.string().trim().min(1).max(80);
  return z.string().max(type === 'long' ? 30000 : 2048);
}
export function parseEdit(spec: Resource, body: unknown) {
  return z
    .strictObject(
      Object.fromEntries(
        Object.entries(spec.fields).map(([key, type]) => [key, validator(key, type).optional()]),
      ),
    )
    .refine((data) => Object.keys(data).length > 0)
    .safeParse(body);
}
export const records: RequestHandler = async (req, res) => {
  const id = String(req.params.app) as AppId,
    name = String(req.params.model);
  const spec =
    Object.hasOwn(resources, id) && Object.hasOwn(resources[id], name)
      ? resources[id][name]
      : undefined;
  if (!spec) {
    res.sendStatus(404);
    return;
  }
  try {
    const model = await modelFor(id, name);
    if (!model) {
      res.status(503).json({ error: 'Database unavailable or model not loaded.' });
      return;
    }
    if (req.method === 'GET') {
      const q = String(req.query.q ?? '')
        .trim()
        .slice(0, 80);
      const page = z.coerce.number().int().min(0).max(100000).catch(0).parse(req.query.page);
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const filters: Record<string, unknown>[] = spec.search.map((key) => ({ [key]: regex }));
      if (/^[a-f\d]{24}$/i.test(q)) {
        filters.push({ _id: q });
        if (spec.columns.includes('userId')) filters.push({ userId: q });
        if (name === 'Order') filters.push({ customer: q });
      }
      if (q && !filters.length) {
        res.json({ rows: [], more: false, spec });
        return;
      }
      const projection = [...spec.columns, ...Object.keys(spec.fields)].join(' ');
      const query = model
        .find(q ? { $or: filters } : {})
        .select(projection)
        .sort({ _id: -1 })
        .skip(page * 20)
        .limit(21)
        .maxTimeMS(5000);
      if (name === 'Order') query.populate('customer', 'name email phone');
      const rows = await query.lean();
      res.json({ rows: rows.slice(0, 20), more: rows.length > 20, spec });
      return;
    }
    const key = String(req.params.id);
    const parsed = parseEdit(spec, req.body);
    if (!/^[a-f\d]{24}$/i.test(key) || !parsed.success) {
      res.status(400).json({ error: 'Check the selected fields and values.' });
      return;
    }
    if (spec.controller) {
      // Preserve Blueprint defaults, publication dates and existing business rules.
      const path = '../services/print3d-hub/controllers/management.controller.js';
      const controller = (await import(path))[spec.controller];
      if (['Order', 'Filament', 'ModelingRequest'].includes(name)) {
        const row = await model.findById(key).select('id').lean();
        if (!row) {
          res.sendStatus(404);
          return;
        }
        req.params.id = String(row.id);
      }
      req.body = parsed.data;
      if (name === 'Product' && Array.isArray(req.body.imageUrls))
        req.body.imageUrl = req.body.imageUrls[0] ?? '';
      await controller(req, res);
      return;
    }
    const result = await model.updateOne(
      { _id: key },
      { $set: parsed.data },
      { runValidators: true },
    );
    if (!result.matchedCount) {
      res.sendStatus(404);
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    if ((error as { code?: number })?.code === 11000) {
      res.status(409).json({ error: 'That value is already taken.' });
      return;
    }
    res
      .status(503)
      .json({ error: 'Record operation failed. Check service health and field values.' });
  }
};
