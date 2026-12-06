const { randomUUID } = require('node:crypto');
const { CrmError } = require('./errors');
const { managerOnly, note, required, uuid } = require('./territory');

const BUCKET = 'schoolims-sales-assets';
function detectType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return ['image/png','png'];
  if (buffer.subarray(0, 3).equals(Buffer.from([255,216,255]))) return ['image/jpeg','jpg'];
  if (/^%PDF-[12]\.\d/.test(buffer.subarray(0, 8).toString('ascii'))) return ['application/pdf','pdf'];
  return null;
}

async function uploadAsset(sql, storage, scope, file, body) {
  const kind = body.kind || 'BROCHURE';
  required(kind === 'BROCHURE' || kind === 'RECEIPT', 'Choose a brochure or receipt');
  if (kind === 'BROCHURE') managerOnly(scope);
  const title = note(body.title, 100);
  const type = file?.buffer && detectType(file.buffer);
  required(title && type, 'Enter a title and upload a valid PNG, JPEG or PDF');
  const id = randomUUID();
  const key = `${kind.toLowerCase()}/${id}.${type[1]}`;
  const bucket = storage.from(BUCKET);
  const uploaded = await bucket.upload(key, file.buffer, { contentType: type[0], upsert: false, cacheControl: '0' });
  if (uploaded.error) throw new CrmError(503, 'Sales asset storage is unavailable', 'ASSET_STORAGE_UNAVAILABLE');
  try {
    const [asset] = await sql`
      INSERT INTO crm_territory_assets(id,kind,actor_id,title,storage_key,content_type,published)
      VALUES (${id},${kind},${scope.actor.id},${title},${key},${type[0]},false)
      RETURNING id,kind,title,content_type,published,created_at`;
    return asset;
  } catch (error) {
    await bucket.remove([key]).catch(() => null);
    throw error;
  }
}

async function listBrochures(sql, scope, after) {
  const cursor = after ? uuid(after) : null;
  return sql`
    SELECT id,title,kind,content_type,published,created_at FROM crm_territory_assets
    WHERE kind='BROCHURE' AND (${scope.manager} OR published)
      AND (${cursor}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM crm_territory_assets
        WHERE id=${cursor} AND kind='BROCHURE' AND (${scope.manager} OR published)))
    ORDER BY created_at DESC,id DESC LIMIT 50`;
}

async function publish(sql, scope, id, value) {
  managerOnly(scope);
  uuid(id);
  required(typeof value === 'boolean', 'Choose whether to publish the brochure');
  const [asset] = await sql`
    UPDATE crm_territory_assets SET published=${value} WHERE id=${id} AND kind='BROCHURE'
    RETURNING id,title,published`;
  if (!asset) throw new CrmError(404, 'Brochure not found', 'NOT_FOUND');
  return asset;
}

async function assetLink(sql, storage, id, {scope, download = false} = {}) {
  uuid(id);
  const [asset] = scope
    ? await sql`SELECT * FROM crm_territory_assets WHERE id=${id}
      AND ((kind='BROCHURE' AND (published OR ${scope.manager})) OR (kind='RECEIPT' AND (actor_id=${scope.actor.id} OR ${scope.manager})))`
    : await sql`SELECT * FROM crm_territory_assets WHERE id=${id} AND kind='BROCHURE' AND published`;
  if (!asset) throw new CrmError(404, 'File not found', 'NOT_FOUND');
  const signed = await storage.from(BUCKET).createSignedUrl(asset.storage_key, 120, { download });
  if (signed.error || !signed.data?.signedUrl) throw new CrmError(503, 'The file link is unavailable. Try again.', 'ASSET_STORAGE_UNAVAILABLE');
  return signed.data.signedUrl;
}

module.exports = { uploadAsset,listBrochures,publish,assetLink,detectType };
