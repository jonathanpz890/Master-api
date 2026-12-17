import type { Document } from 'mongoose-print3d';
import mongoose, { Schema } from 'mongoose-print3d';

export interface IArticle extends Document {
  slug: string;
  titleEn: string;
  titleHe: string;
  excerptEn: string;
  excerptHe: string;
  bodyEn: string;
  bodyHe: string;
  coverImageUrl: string;
  status: 'draft' | 'published';
  isSample: boolean;
  publishedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ArticleSchema: Schema = new Schema(
  {
    slug: {
      type: String,
      required: true,
      unique: true,
      index: true,
      lowercase: true,
      trim: true,
      match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      maxlength: 120,
    },
    titleEn: { type: String, required: true, trim: true, maxlength: 160 },
    titleHe: { type: String, required: true, trim: true, maxlength: 160 },
    excerptEn: { type: String, required: true, trim: true, maxlength: 500 },
    excerptHe: { type: String, required: true, trim: true, maxlength: 500 },
    bodyEn: { type: String, required: true, maxlength: 30000 },
    bodyHe: { type: String, required: true, maxlength: 30000 },
    coverImageUrl: { type: String, default: '', maxlength: 2048 },
    status: { type: String, enum: ['draft', 'published'], default: 'draft', index: true },
    isSample: { type: Boolean, default: false },
    publishedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      versionKey: false,
      transform(_doc, obj) {
        Reflect.deleteProperty(obj, '_id');
        return obj;
      },
    },
  },
);
ArticleSchema.index({ status: 1, publishedAt: -1, _id: -1 });

export default mongoose.model<IArticle>('Article', ArticleSchema);
