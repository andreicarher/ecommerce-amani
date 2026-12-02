// api/meta-creatives.js
// Resuelve la mejor imagen disponible de cada anuncio, directo de Meta, con el
// token guardado en Vercel. Nunca lanza: si un paso falla, baja al siguiente.
//
// Escalera (cada paso en su propio try/catch):
//   A) 1 query POR anuncio (el parámetro ?ids= está deprecado en v26+) -> hash + URL directa
//   B) /act_{cuenta}/adimages?hashes=[...] -> imagen ORIGINAL (1 llamada por lote y cuenta)
//   C) solo anuncios sin resolver: thumbnail 600px del creative
//   D) último recurso: thumbnail 64px (el que ya vino en el paso A)
// Prioridad: adimages > creative-url > thumbnail-600 > thumbnail-64.
// Las URLs de fbcdn van firmadas y caducan: no se guardan ni se cachean.
//
// Entrada: ?ad_ids=1,2,3  y/o  ?ad_names=Nombre A|Nombre B  (el Sheet del dashboard solo trae
// nombres, no IDs: los nombres se resuelven a ad_id listando los anuncios de las cuentas).
// Respuesta: { ads: { [adId]: { imageUrl, thumbnailUrl, imageSource } },
//              idsByName: { [adName]: adId },
//              imageDebug: { errors: [...], tally: { fuente: n } } }

const GRAPH_VERSION = 'v26.0';
const BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const TIMEOUT_MS = 15000;
const CONCURRENCY = 6;
const HASH_CHUNK = 50;

// Cuentas publicitarias: la principal y, si existe, la secundaria (mismo patrón que meta-insights.js).
const AD_ACCOUNT_IDS = [
  '1031679542630974',
  ...(process.env.META_ACCOUNT_ID_2 ? [process.env.META_ACCOUNT_ID_2] : []),
].map((id) => String(id).replace(/^act_/, ''));

const FIELD_LADDER = [
  'creative{id,image_url,image_hash,thumbnail_url,object_story_spec,asset_feed_spec}',
  'creative{id,image_url,image_hash,thumbnail_url,object_story_spec}',
  'creative{id,image_url,image_hash,thumbnail_url}',
  'creative{id,thumbnail_url}',
];

async function graph(path, params, token) {
  const url = new URL(`${BASE}/${path}`);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
  url.searchParams.set('access_token', token);
  const res = await fetch(url.toString(), { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error((json.error && json.error.message) || `HTTP ${res.status}`);
  return json;
}

async function graphUrl(url) {
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error((json.error && json.error.message) || `HTTP ${res.status}`);
  return json;
}

// Nombre -> ad_id, listando los anuncios de cada cuenta (incluye pausados y archivados).
async function resolveNamesToIds(names, token, errors) {
  const wanted = new Set(names);
  const idsByName = {};
  const statuses = JSON.stringify(['ACTIVE','PAUSED','ARCHIVED','CAMPAIGN_PAUSED','ADSET_PAUSED','IN_PROCESS','WITH_ISSUES','PENDING_REVIEW','DISAPPROVED']);
  for (const acct of AD_ACCOUNT_IDS) {
    try {
      let json = await graph(`act_${acct}/ads`, { fields: 'id,name', limit: '500', effective_status: statuses }, token);
      for (let page = 0; page < 8; page++) {
        for (const ad of json.data || []) {
          if (wanted.has(ad.name) && !idsByName[ad.name]) idsByName[ad.name] = ad.id;
        }
        if (Object.keys(idsByName).length >= wanted.size) break;
        const next = json.paging && json.paging.next;
        if (!next) break;
        json = await graphUrl(next);
      }
    } catch (e) { errors.add(`act_${acct} (buscar por nombre): ${e.message}`); }
  }
  return idsByName;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try { out[i] = await fn(items[i], i); } catch (_) { out[i] = null; }
    }
  });
  await Promise.all(workers);
  return out;
}

const first = (...vals) => vals.find((v) => typeof v === 'string' && v) || null;

function extract(creative) {
  const c = creative || {};
  const oss = c.object_story_spec || {};
  const link = oss.link_data || {};
  const photo = oss.photo_data || {};
  const video = oss.video_data || {};
  const child = (link.child_attachments && link.child_attachments[0]) || {};
  const afs = c.asset_feed_spec || {};
  const afsImg = (afs.images && afs.images[0]) || {};
  const afsVid = (afs.videos && afs.videos[0]) || {};
  return {
    creativeId: c.id || null,
    hash: first(c.image_hash, link.image_hash, photo.image_hash, child.image_hash, afsImg.hash, video.image_hash),
    directUrl: first(c.image_url, link.picture, photo.url, child.picture, afsImg.url, video.image_url, afsVid.thumbnail_url),
    thumb64: first(c.thumbnail_url),
  };
}

async function fetchAdCreative(adId, token, errors) {
  for (const fields of FIELD_LADDER) {
    try {
      const json = await graph(adId, { fields }, token);
      return extract(json.creative);
    } catch (e) { errors.add(e.message); }
  }
  return null;
}

async function fetchAdImages(hashes, token, errors) {
  const byHash = {};
  if (!hashes.length) return byHash;
  for (const acct of AD_ACCOUNT_IDS) {            // un hash solo existe en la cuenta que lo subió
    for (let i = 0; i < hashes.length; i += HASH_CHUNK) {
      const chunk = hashes.slice(i, i + HASH_CHUNK);
      try {
        const json = await graph(`act_${acct}/adimages`, {
          hashes: JSON.stringify(chunk), fields: 'hash,url,permalink_url', limit: String(chunk.length),
        }, token);
        for (const img of json.data || []) {
          const u = first(img.url, img.permalink_url);
          if (img.hash && u && !byHash[img.hash]) byHash[img.hash] = u;
        }
      } catch (e) { errors.add(`act_${acct}: ${e.message}`); }
    }
  }
  return byHash;
}

async function fetchThumb600(creativeId, token, errors) {
  try {
    const json = await graph(creativeId, { fields: 'thumbnail_url', thumbnail_width: '600', thumbnail_height: '600' }, token);
    return first(json.thumbnail_url);
  } catch (e) { errors.add(e.message); return null; }
}

async function resolveAdImages(adIds, token, errors = new Set()) {
  const ads = {};
  const tally = {};
  try {
    const infos = await mapLimit(adIds, CONCURRENCY, (id) => fetchAdCreative(id, token, errors));
    const infoByAd = {};
    adIds.forEach((id, i) => { infoByAd[id] = infos[i] || {}; });

    const hashes = [...new Set(Object.values(infoByAd).map((x) => x.hash).filter(Boolean))];
    let byHash = {};
    try { byHash = await fetchAdImages(hashes, token, errors); } catch (e) { errors.add(e.message); }

    const pending = adIds.filter((id) => {
      const x = infoByAd[id];
      return !(x.hash && byHash[x.hash]) && !x.directUrl;
    });
    const thumbs600 = {};
    await mapLimit(pending, CONCURRENCY, async (id) => {
      const cid = infoByAd[id].creativeId;
      if (cid) thumbs600[id] = await fetchThumb600(cid, token, errors);
    });

    for (const id of adIds) {
      const x = infoByAd[id];
      const orig = x.hash ? byHash[x.hash] : null;
      let imageUrl = null, imageSource = 'none';
      if (orig) { imageUrl = orig; imageSource = 'adimages'; }
      else if (x.directUrl) { imageUrl = x.directUrl; imageSource = 'creative-url'; }
      else if (thumbs600[id]) { imageUrl = thumbs600[id]; imageSource = 'thumbnail-600'; }
      else if (x.thumb64) { imageUrl = x.thumb64; imageSource = 'thumbnail-64'; }
      const thumbnailUrl = [x.directUrl, thumbs600[id], x.thumb64].find((u) => u && u !== imageUrl) || imageUrl;
      ads[id] = { imageUrl, thumbnailUrl, imageSource };
      tally[imageSource] = (tally[imageSource] || 0) + 1;
    }
  } catch (e) { errors.add(e.message); }
  return { ads, imageDebug: { errors: [...errors], tally } };
}

module.exports = async (req, res) => {
  const TOKEN = process.env.META_ACCESS_TOKEN;
  if (!TOKEN) {
    res.status(500).json({ error: 'META_ACCESS_TOKEN no está configurado en las variables de entorno de Vercel.' });
    return;
  }
  const idsIn = [...new Set(String(req.query.ad_ids || '').split(',').map((x) => x.trim()).filter(Boolean))];
  const names = [...new Set(String(req.query.ad_names || '').split('|').map((x) => x.trim()).filter(Boolean))];
  if (!idsIn.length && !names.length) { res.status(400).json({ error: 'Falta ad_ids (separados por coma) o ad_names (separados por |).' }); return; }
  if (idsIn.length > 50 || names.length > 50) { res.status(400).json({ error: 'Máximo 50 anuncios por llamada.' }); return; }
  if (!idsIn.every((id) => /^\d+$/.test(id))) { res.status(400).json({ error: 'ad_ids debe ser una lista de IDs numéricos.' }); return; }

  const errors = new Set();
  const idsByName = names.length ? await resolveNamesToIds(names, TOKEN, errors) : {};
  const adIds = [...new Set([...idsIn, ...Object.values(idsByName)])];

  const out = await resolveAdImages(adIds, TOKEN, errors);
  out.idsByName = idsByName;
  const unresolved = names.filter((n) => !idsByName[n]);
  if (unresolved.length) out.imageDebug.unresolvedNames = unresolved;
  out.imageDebug.errors = [...errors];
  // Las URLs de fbcdn caducan: respuesta sin caché.
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(out);
};
