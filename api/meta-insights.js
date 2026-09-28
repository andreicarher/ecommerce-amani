// api/meta-insights.js
// Función serverless: el navegador le pide datos a ESTA función, y esta función
// (que corre en el servidor de Vercel, nunca en el navegador) le pega a la Graph
// API de Meta usando el token guardado como variable de entorno. El token nunca
// se expone al cliente.

// Cuentas publicitarias a consultar — la principal y, si está configurada,
// la cuenta secundaria (ej. una cuenta aparte para productos restringidos,
// para no arriesgar que Meta bloquee la cuenta principal). Todo lo que
// llega de ambas cuentas se combina en una sola respuesta — el resto del
// dashboard ya suma genéricamente sobre las filas que recibe, así que no
// hace falta tocar nada del lado del cliente para que la inversión de
// ambas cuentas se sume junta.
const AD_ACCOUNT_IDS = [
  '1031679542630974', // cuenta principal
  ...(process.env.META_ACCOUNT_ID_2 ? [process.env.META_ACCOUNT_ID_2] : []),
];
const GRAPH_VERSION = 'v26.0';

// Lista blanca de breakdowns permitidos, para no dejar pasar cualquier cosa al query.
const ALLOWED_BREAKDOWNS = [
  'age', 'gender', 'region', 'country', 'device_platform',
  'publisher_platform', 'platform_position', 'impression_device',
];

module.exports = async (req, res) => {
  const TOKEN = process.env.META_ACCESS_TOKEN;

  if (!TOKEN) {
    res.status(500).json({ error: 'META_ACCESS_TOKEN no está configurado en las variables de entorno de Vercel.' });
    return;
  }

  const breakdownParam = String(req.query.breakdowns || '');
  const breakdowns = breakdownParam.split(',').map((b) => b.trim()).filter(Boolean);

  for (const b of breakdowns) {
    if (!ALLOWED_BREAKDOWNS.includes(b)) {
      res.status(400).json({ error: `Breakdown no permitido: ${b}` });
      return;
    }
  }

  const datePreset = req.query.date_preset || 'maximum';
  const timeRangeParam = req.query.time_range; // JSON string {"since":"YYYY-MM-DD","until":"YYYY-MM-DD"}
  const level = req.query.level === 'ad' ? 'ad' : 'account';
  const timeIncrement = req.query.time_increment; // ej. "1" para granularidad diaria

  // A nivel "ad" necesitamos los nombres para poder mostrarlos (campaña, adset,
  // anuncio) — a nivel "account" no aplican esos campos.
  const baseFields = 'spend,reach,impressions,clicks,actions,action_values,purchase_roas';
  const fields = level === 'ad'
    ? `ad_id,ad_name,adset_name,campaign_name,${baseFields}`
    : baseFields;

  function buildUrl(accountId){
    const u = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/act_${accountId}/insights`);
    u.searchParams.set('fields', fields);
    if (timeRangeParam) {
      u.searchParams.set('time_range', timeRangeParam2);
    } else {
      u.searchParams.set('date_preset', datePreset);
    }
    u.searchParams.set('level', level);
    u.searchParams.set('limit', '500');
    if (breakdowns.length) u.searchParams.set('breakdowns', breakdowns.join(','));
    if (timeIncrement) u.searchParams.set('time_increment', timeIncrement);
    u.searchParams.set('access_token', TOKEN);
    return u.toString();
  }

  let timeRangeParam2 = null;
  if (timeRangeParam) {
    try {
      const tr = JSON.parse(timeRangeParam);
      if (!tr.since || !tr.until) throw new Error('time_range necesita since y until');
      timeRangeParam2 = JSON.stringify(tr);
    } catch (e) {
      res.status(400).json({ error: 'time_range inválido: ' + e.message });
      return;
    }
  }

  try {
    // Meta pagina las respuestas grandes (por ejemplo, muchos anuncios x muchos
    // días). Antes nunca hacía falta seguir la paginación porque solo pedíamos
    // agregados de cuenta o desgloses chicos (edad, género, etc.) — a nivel
    // anuncio con granularidad diaria sí puede haber cientos de filas.
    // Recorremos cada cuenta configurada y concatenamos todo en una sola lista.
    let allData = [];
    for (const accountId of AD_ACCOUNT_IDS) {
      let nextUrl = buildUrl(accountId);
      let pages = 0;
      while (nextUrl && pages < 30) {
        const metaRes = await fetch(nextUrl);
        const data = await metaRes.json();
        if (data.error) {
          res.status(400).json({ error: `Cuenta act_${accountId}: ` + data.error.message, code: data.error.code, type: data.error.type });
          return;
        }
        // Etiquetamos de qué cuenta vino cada fila — útil para depurar sin
        // que afecte a los cálculos existentes (que no usan este campo).
        allData = allData.concat((data.data || []).map((row) => ({ ...row, account_id: accountId })));
        nextUrl = data.paging && data.paging.next ? data.paging.next : null;
        pages++;
      }
    }

    // Cachea la respuesta 1 hora en el CDN de Vercel para no golpear la API de
    // Meta en cada visita al dashboard.
    res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json({ data: allData });
  } catch (err) {
    res.status(500).json({ error: 'Error llamando a la Graph API de Meta: ' + err.message });
  }
};
