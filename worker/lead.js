// Заявки «Перезвоните мне» с сайта ecomaps.kz → Telegram и amoCRM (сделка + контакт + примечание).
// amoCRM: AMO_DOMAIN (vars, например ecomaps.amocrm.ru) и секрет AMO_TOKEN (долгосрочный токен интеграции).
// Маршрут: ecomaps.kz/api/* (см. worker/wrangler.toml). Секреты TG_TOKEN и TG_CHAT_ID
// задаются при деплое из секретов GitHub (workflow deploy-worker.yml), в коде их нет.
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, 500);
const json = (o, st = 200) => new Response(JSON.stringify(o), { status: st, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== '/api/lead') return json({ ok: false, error: 'not_found' }, 404);
    if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
    const origin = req.headers.get('origin') || '';
    if (origin && !/^https:\/\/(www\.)?ecomaps\.kz$/.test(origin)) return json({ ok: false, error: 'origin' }, 403);
    let d;
    try { d = await req.json(); } catch { return json({ ok: false, error: 'bad_json' }, 400); }
    if (d.website) return json({ ok: true }); // ловушка для ботов: скрытое поле заполнено
    let digits = String(d.phone || '').replace(/\D/g, '');
    if (digits.length === 10) digits = '7' + digits;
    if (digits.length === 11 && digits[0] === '8') digits = '7' + digits.slice(1);
    if (digits.length < 11 || digits.length > 13) return json({ ok: false, error: 'phone' }, 400);
    const phone = '+' + digits;
    const city = req.cf && req.cf.city ? `${req.cf.city}${req.cf.country ? ', ' + req.cf.country : ''}` : '';
    const lines = [
      '📞 <b>Заявка с сайта: перезвонить</b>',
      `Телефон: <a href="tel:${phone}">${phone}</a>`,
      d.name ? `Имя: ${esc(d.name)}` : '',
      d.note ? `Интерес: ${esc(d.note)}` : '',
      `Страница: ${esc(d.page)}${d.place ? ' · кнопка ' + esc(d.place) : ''}`,
      d.utm ? `Источник: ${esc(d.utm)}` : '',
      city ? `Город по IP: ${esc(city)}` : '',
      `WhatsApp: https://wa.me/${digits}`,
    ].filter(Boolean);
    let sent = 0;
    for (const chat of String(env.TG_CHAT_ID).split(',').map(s => s.trim()).filter(Boolean)) {
      const r = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true }),
      });
      if (r.ok) sent++;
    }
    let amo = 'off';
    if (env.AMO_TOKEN && env.AMO_DOMAIN) {
      try { amo = await toAmo(env, { phone, name: d.name, note: d.note, page: d.page, place: d.place, utm: d.utm, city }); }
      catch (e) { amo = 'error'; }
      if (amo !== 'ok') {  // заявка не должна потеряться: предупреждаем в Telegram
        for (const chat of String(env.TG_CHAT_ID).split(',').map(s => s.trim()).filter(Boolean))
          await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: chat, text: `⚠️ Заявку ${phone} не удалось создать в amoCRM (${amo}). Внесите вручную.` }) });
      }
    }
    if (!sent && amo !== 'ok') return json({ ok: false, error: 'delivery' }, 502);
    return json({ ok: true });
  },
};


// ---------- amoCRM ----------
async function toAmo(env, x) {
  const base = `https://${env.AMO_DOMAIN}/api/v4`;
  const h = { 'Authorization': `Bearer ${env.AMO_TOKEN}`, 'content-type': 'application/json' };
  const src = 'Сайт ecomaps.kz';
  const lead = {
    name: `${src}: перезвонить ${x.phone}`,
    _embedded: {
      tags: [{ name: src }, { name: 'Перезвоните мне' }],
      contacts: [{ first_name: (x.name || 'Клиент с сайта').slice(0, 100),
                   custom_fields_values: [{ field_code: 'PHONE', values: [{ value: x.phone, enum_code: 'MOB' }] }] }],
    },
  };
  if (env.AMO_PIPELINE_ID) lead.pipeline_id = Number(env.AMO_PIPELINE_ID);
  if (env.AMO_STATUS_ID) lead.status_id = Number(env.AMO_STATUS_ID);
  const r = await fetch(`${base}/leads/complex`, { method: 'POST', headers: h, body: JSON.stringify([lead]) });
  if (!r.ok) return 'http ' + r.status;
  const j = await r.json();
  const id = j && j[0] && j[0].id;
  if (!id) return 'no id';
  const text = ['Заявка с сайта: перезвонить', x.note ? 'Интерес: ' + x.note : '', 'Страница: ' + (x.page || '') + (x.place ? ' · кнопка ' + x.place : ''),
                x.utm ? 'Источник: ' + x.utm : '', x.city ? 'Город по IP: ' + x.city : ''].filter(Boolean).join('\n').slice(0, 3000);
  await fetch(`${base}/leads/${id}/notes`, { method: 'POST', headers: h, body: JSON.stringify([{ note_type: 'common', params: { text } }]) });
  return 'ok';
}
