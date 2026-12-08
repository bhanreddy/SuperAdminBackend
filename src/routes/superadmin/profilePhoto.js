const multer = require('multer');
const sharp = require('sharp');
const sql = require('../../config/db');

const parseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 0 },
}).single('photo');
const imageFormats = new Set(['jpeg', 'png', 'webp']);

function sendPhoto(res, photo) {
  res.set('Cache-Control', 'private, no-store');
  return res.json({ photo: photo ? `data:image/jpeg;base64,${photo.toString('base64')}` : null });
}

async function getProfilePhoto(req, res, next) {
  try {
    const [record] = await sql`
      SELECT photo_jpeg FROM public.account_profile_photos WHERE account_id = ${req.user.id}
    `;
    return sendPhoto(res, record?.photo_jpeg);
  } catch (error) {
    return next(error);
  }
}

async function normalizePhoto(buffer) {
  const image = sharp(buffer, { limitInputPixels: 24_000_000 });
  const metadata = await image.metadata();
  if (!imageFormats.has(metadata.format) || (metadata.pages ?? 1) > 1) {
    throw new Error('Unsupported photo format');
  }

  return image.rotate()
    .resize(512, 512, { fit: 'cover', withoutEnlargement: true })
    .flatten({ background: '#f2edff' })
    .jpeg({ quality: 86 })
    .toBuffer();
}

function saveProfilePhoto(req, res, next) {
  parseUpload(req, res, async (uploadError) => {
    if (uploadError?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Choose a photo up to 5 MB.' });
    }
    if (uploadError || !req.file?.size) {
      return res.status(400).json({ error: 'Choose one photo to upload.' });
    }

    let photo;
    try {
      photo = await normalizePhoto(req.file.buffer);
    } catch {
      return res.status(415).json({ error: 'Choose a valid JPEG, PNG or WebP photo under 24 megapixels.' });
    }

    try {
      await sql`
        INSERT INTO public.account_profile_photos (account_id, photo_jpeg)
        VALUES (${req.user.id}, ${photo})
        ON CONFLICT (account_id) DO UPDATE SET photo_jpeg = EXCLUDED.photo_jpeg
      `;
      return sendPhoto(res, photo);
    } catch (error) {
      return next(error);
    }
  });
}

module.exports = { getProfilePhoto, saveProfilePhoto };
