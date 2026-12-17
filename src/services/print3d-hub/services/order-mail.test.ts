import { expect, test, vi } from 'vitest';
import mongoose from 'mongoose-print3d';
import { MongoMemoryServer } from 'mongodb-memory-server-core';
import { DBService } from './db.service';
import { deliverOrder, orderMessage } from './order-mail';

test('order creation and repeated status updates send one localized message per event', async () => {
  const mongo = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongo.getUri());
    vi.stubEnv('MAIL_GOOGLE_CLIENT_ID', 'test.apps.googleusercontent.com');
    vi.stubEnv('MAIL_GOOGLE_CLIENT_SECRET', 'mock');
    vi.stubEnv('MAIL_GOOGLE_REFRESH_TOKEN', 'mock');
    vi.stubEnv('BLUEPRINT_MAIL_FROM', 'orders@example.com');
    vi.stubEnv('BLUEPRINT_ORDER_MAIL', 'true');
    const messages: string[] = [];
    vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
      if (url.includes('oauth2.googleapis.com'))
        return Response.json({ access_token: 'mock', expires_in: 3600 });
      messages.push(Buffer.from(JSON.parse(String(opts.body)).raw, 'base64url').toString());
      return Response.json({ id: 'sent' });
    });
    const { id } = await DBService.addOrder({
      customer: { name: 'Test', email: 'customer@example.com', phone: '1234567890' },
      models: [], currency: 'ILS', subtotal: 25, vatAmount: 5, totalWithVat: 30,
    }, 'he');
    await deliverOrder();
    await deliverOrder();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('customer@example.com');
    await DBService.updateOrderStatus(id, 'printing');
    await deliverOrder();
    await DBService.updateOrderStatus(id, 'printing');
    await deliverOrder();
    expect(messages).toHaveLength(2);
    expect(orderMessage(id, 'pending', 'he', 30, 'ILS').html).toContain('dir="rtl"');
    expect(orderMessage(id, 'pending', 'en', 30, 'ILS').text).toContain('30.00');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await mongoose.disconnect();
    await mongo.stop();
  }
}, 30000);
