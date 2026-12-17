import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { DBService } from '../services/db.service';
import OrderModel from '../models/Order';
import { getSliceJob } from '../services/slice-job.service';
import { SlicerService } from '../services/slicer.service';
import { sliceModelController } from './slicer.controller';
import { addOrderController } from './management.controller';

vi.mock('fs', () => ({ default: { renameSync: vi.fn() } }));
vi.mock('../services/slice-job.service', () => ({
  getSliceJob: vi.fn(),
  createSliceJob: async (job: object) => ({ ...job, fileKey: 'result.stl' }),
  deleteSliceJob: vi.fn(),
}));
afterEach(() => vi.restoreAllMocks());
const response = () => Object.assign(new EventEmitter(), { status: vi.fn().mockReturnThis(), json: vi.fn() });

it.each([
  ['PLA', 10],
  ['PETG', 10],
  ['TPU', 15],
] as const)('quotes 100g of %s directly in ILS', async (material, cost) => {
  vi.spyOn(SlicerService.prototype, 'sliceModel').mockResolvedValue({
    material,
    weightg: 100,
    timeSeconds: 3600,
    layerHeight: 0.2,
    infillDensity: 20,
  });
  const res = response();
  await sliceModelController(
    { body: { material }, file: { path: 'test.stl' } } as never,
    res as never,
  );
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.listenerCount('close')).toBe(0);
  const pricing = res.json.mock.calls[0][0].data.pricing;
  expect(pricing).toMatchObject({ currency: 'ILS', vatRate: 0.18, materialCost: cost });
  expect(pricing.setupCost).toBeCloseTo(25.9);
  expect(pricing.printTimeCost).toBeCloseTo(3.33);
});

it('uses completed slices, rounds each PETG line and applies VAT once', async () => {
  const slices = [
    { fileKey: 'a.stl', weightg: 108.71, timeSeconds: 31235.5 },
    { fileKey: 'b.stl', weightg: 171.66, timeSeconds: 21041.2 },
  ];
  for (const slice of slices)
    vi.mocked(getSliceJob).mockResolvedValueOnce({
      ...slice,
      material: 'PETG',
      infillDensity: 20,
      layerHeight: 0.2,
      expiresAt: Date.now() + 60000,
    });
  const save = vi.spyOn(DBService, 'addOrder').mockResolvedValue({ id: 'test' } as never);
  const res = response();
  const body = {
    customer: { name: 'Test', email: 'test@example.com' },
    models: slices.map(({ fileKey }) => ({ fileKey, quantity: 1, material: 'PETG', price: 0 })),
  };
  await addOrderController({ body } as never, res as never);
  expect(res.status).toHaveBeenCalledWith(201);
  expect(save.mock.calls[0][0]).toMatchObject({
    currency: 'ILS',
    models: [{ price: 65.66 }, { price: 62.53 }],
    subtotal: 128.19,
    vatAmount: 23.07,
    totalWithVat: 151.26,
  });
});

it('keeps historical amounts and leaves unmarked orders unmarked', async () => {
  const historical = {
    createdAt: new Date(),
    models: [{ price: 10 }],
    subtotal: 10,
    vatAmount: 1.7,
    totalWithVat: 11.7,
  };
  vi.spyOn(OrderModel, 'find').mockReturnValue({
    populate: () => ({ sort: async () => [historical, { ...historical, currency: 'USD' }] }),
  } as never);
  const orders = await DBService.getOrders();
  expect(orders[0]).not.toHaveProperty('currency');
  expect(orders[1].currency).toBe('USD');
  for (const order of orders)
    expect(order).toMatchObject({
      models: [{ price: 10 }],
      subtotal: 10,
      vatAmount: 1.7,
      totalWithVat: 11.7,
    });
});
