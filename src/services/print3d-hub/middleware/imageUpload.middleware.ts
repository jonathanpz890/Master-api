import multer from 'multer';
import path from 'path';

const storage = multer.memoryStorage();

export const imageUpload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit for images
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedTypes: Record<string, string[]> = {
      '.png': ['image/png'],
      '.jpg': ['image/jpeg'],
      '.jpeg': ['image/jpeg'],
      '.webp': ['image/webp'],
      '.gif': ['image/gif'],
    };
    if (!allowedTypes[ext]?.includes(file.mimetype)) {
      return cb(new Error('Only image files (png, jpg, jpeg, webp, gif) are allowed.'));
    }
    cb(null, true);
  },
});
