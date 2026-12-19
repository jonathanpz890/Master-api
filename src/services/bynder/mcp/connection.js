import { URL } from 'node:url';
import mongoose from 'mongoose-bynder';

import { mcpOrigin } from '../../../config/bynder-mcp.js';

export async function connectionStatus(req, res) {
  res.set('Cache-Control', 'no-store');
  const origin = mcpOrigin();
  if (!origin) return res.json({ connected: false, endpoint: null });
  if (['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname))
    return res.json({ connected: false, local: true, endpoint: origin + '/api/v1/bynder/mcp' });
  const owner = String(req.user._id);
  const active = await mongoose.connection.db
    .collection('bynder_mcp_oauth')
    .findOne(
      { origin, owner, namespace: { $in: ['access', 'refresh'] }, expiresAt: { $gt: new Date() } },
      { projection: { _id: 1 } },
    );
  const url = process.env.BYNDER_CHATGPT_PLUGIN_URL;
  const plugin =
    url && /^https:\/\/chatgpt\.com\/plugins\/[a-zA-Z0-9_/-]+$/.test(url)
      ? url
      : 'https://chatgpt.com/plugins';
  return res.json({ connected: Boolean(active), endpoint: origin + '/api/v1/bynder/mcp', plugin });
}
