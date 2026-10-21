import mongoose, { Schema } from 'mongoose-print3d';

const ProductInquirySchema = new Schema({
  material: { type: String, default: '', maxlength: 40 },
  productSlug: { type: String, required: true, index: true, maxlength: 160 },
  productNameEn: { type: String, required: true },
  productNameHe: { type: String, required: true },
  name: { type: String, required: true, maxlength: 120 },
  email: { type: String, required: true, maxlength: 254 },
  phone: { type: String, default: '', maxlength: 40 },
  notes: { type: String, default: '', maxlength: 2000 },
  configuration: [
    {
      _id: false,
      optionId: String,
      label: String,
      color: String,
      filamentId: String,
      filamentNameEn: String,
      filamentNameHe: String,
      materials: [String],
    },
  ],
  createdAt: { type: Date, default: Date.now, index: true },
});
export default mongoose.model('ProductInquiry', ProductInquirySchema);
