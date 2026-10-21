import { Request, Response } from 'express';
import ProductInquiry from '../models/ProductInquiry';
import { DBService } from '../services/db.service';
import { defaultStudio } from '../models/productStudio';

export async function createProductInquiry(req: Request, res: Response): Promise<void> {
  const {
    productSlug,
    configuration,
    name,
    email,
    phone = '',
    notes = '',
    material = '',
  } = req.body;
  const validText = (v: unknown, max: number, required = false) =>
    typeof v === 'string' && v.length <= max && (!required || Boolean(v.trim()));
  if (
    !validText(productSlug, 160, true) ||
    !validText(name, 120, true) ||
    !validText(email, 254, true) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    !validText(material, 40) ||
    !validText(phone, 40) ||
    !validText(notes, 2000) ||
    !configuration ||
    typeof configuration !== 'object' ||
    Array.isArray(configuration)
  ) {
    res.status(400).json({ error: 'Invalid contact details or configuration' });
    return;
  }
  try {
    const product = await DBService.getProductBySlug(productSlug);
    if (!product) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }
    const options = (product.studio || defaultStudio(product.slug)).options;
    const filaments = (await DBService.getFilaments()).filter(
      (f) => f.active && f.stock && /^#[\da-f]{6}$/i.test(f.hex),
    );
    const filamentById = new Map(
      filaments.filter((f) => f.material.includes(material)).map((f) => [f.id, f]),
    );
    if (
      Object.keys(configuration).length !== options.length ||
      options.some(
        (o) => !Object.hasOwn(configuration, o.id) || !filamentById.has(configuration[o.id]),
      )
    ) {
      res
        .status(400)
        .json({ error: 'Configuration is no longer available. Reload the product and try again.' });
      return;
    }
    const inquiry = await ProductInquiry.create({
      material,
      productSlug: product.slug,
      productNameEn: product.nameEn,
      productNameHe: product.nameHe,
      name: name.trim(),
      email: email.trim(),
      phone: phone.trim(),
      notes: notes.trim(),
      configuration: options.map((o) => {
        const f = filamentById.get(configuration[o.id])!;
        return {
          optionId: o.id,
          label: o.label,
          color: f.hex.toLowerCase(),
          filamentId: f.id,
          filamentNameEn: f.nameEn,
          filamentNameHe: f.nameHe,
          materials: f.material,
        };
      }),
    });
    res.status(201).json({ success: true, data: { id: inquiry._id.toString() } });
  } catch {
    res.status(500).json({ error: 'Unable to save product request' });
  }
}

export async function getProductInquiries(_req: Request, res: Response): Promise<void> {
  try {
    const inquiries = await ProductInquiry.find().sort({ createdAt: -1 }).limit(200).lean();
    res.json({
      success: true,
      data: inquiries.map(({ _id, ...inquiry }) => ({ ...inquiry, id: _id.toString() })),
    });
  } catch {
    res.status(500).json({ error: 'Unable to load product requests' });
  }
}
