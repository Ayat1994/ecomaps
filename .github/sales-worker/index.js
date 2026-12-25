// Контроль отдела продаж (бот-«стукач»): amoCRM → Telegram. Работает бесплатно на Cloudflare Workers.
//  • каждую минуту — кто из клиентов ждёт ответа в чатах amoCRM дольше порога (рабочее время);
//  • каждые 5 минут — ИИ-разбор новых звонков из телефонии amoCRM (Gemini, если задан ключ GEMINI_API_KEY).
// Отчёты (менеджеры за неделю, целевые действия за месяц) — .github/reports/sales_report.py.
// Настройки — [vars] в wrangler.toml. Секреты (AMO_TOKEN, TG_TOKEN, TG_CHAT_ID, GEMINI_API_KEY) — из GitHub при деплое.
import { DurableObject } from 'cloudflare:workers';
import { CALL_PROMPT } from './prompt.js';
import { parseJson, scorePct, noteText, dur, workMinutes } from './util.js';

const WON = 142, LOST = 143;

export default {
  async fetch() { return new Response('ok'); },
  async scheduled(ev, env, ctx) {
    const st = env.STATE.get(env.STATE.idFromName('main'));
    const now = Math.floor(ev.scheduledTime / 1000);
    // отдельные вызовы — у каждого свой лимит запросов
    await st.messages(now).catch(e => console.log('messages', e.message));
    await st.alerts(now).catch(e => console.log('alerts', e.message));
    // разбор звонков — в «будильнике» объекта: там можно работать дольше, чем в задаче по расписанию
    if (Math.floor(now / 60) % 5 === 0 && env.GEMINI_API_KEY) await st.kickCalls().catch(e => console.log('kick', e.message));
  },
};

export class State extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, ts INTEGER);
      CREATE TABLE IF NOT EXISTS pending (key TEXT PRIMARY KEY, lead_id INTEGER, contact_id INTEGER,
        resp INTEGER, first_in INTEGER, alerted_at INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS calls (note_id INTEGER PRIMARY KEY, lead_id INTEGER, user_id INTEGER,
        ts INTEGER, score INTEGER, status TEXT);
      CREATE TABLE IF NOT EXISTS clink (contact_id INTEGER PRIMARY KEY, lead_id INTEGER, resp INTEGER, ts INTEGER);`);
  }

  async kickCalls() {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }

  async alarm() {
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 3; i++) {
      const more = await this.calls(now).catch(e => { console.log('calls', e.message); return false; });
      if (!more) break;
    }
  }

  get(k) { const r = this.sql.exec('SELECT v FROM kv WHERE k=?', k).toArray()[0]; return r ? r.v : null; }
  set(k, v) { this.sql.exec('INSERT OR REPLACE INTO kv VALUES (?,?)', k, String(v)); }

  // ---------- 1. новые сообщения в чатах ----------
  async messages(now) {
    const env = this.env;
    if (!this.get('hello')) {
      this.set('hello', now);
      this.set('msg_cursor', now - 120);
      await tg(env, '🤖 Контроль продаж запущен.\n' +
        `• Тревога, если клиенту не ответили ${env.THRESHOLD_MIN} мин (рабочее время: ${env.WORK_HOURS}).\n` +
        (env.GEMINI_API_KEY ? '• ИИ-разбор звонков включён.' : '• ИИ-разбор звонков выключен: нет ключа GEMINI_API_KEY.'));
    }
    const cursor = Number(this.get('msg_cursor') || now - 120);
    const events = await amoEvents(env, ['incoming_chat_message', 'outgoing_chat_message'], cursor - 120, null, 3);
    const ignore = new Set(String(env.IGNORE_USER_IDS || '').split(',').map(Number).filter(Boolean));
    let newest = cursor, budget = 15; // не больше 15 событий за минуту: лимит запросов бесплатного тарифа
    for (const ev of events) {
      if (budget-- <= 0) break;
      if (this.sql.exec('SELECT 1 FROM seen WHERE id=?', ev.id).toArray().length) continue;
      this.sql.exec('INSERT OR IGNORE INTO seen VALUES (?,?)', ev.id, ev.created_at);
      newest = Math.max(newest, ev.created_at);
      const r = await this.resolve(ev.entity_type, ev.entity_id, now);
      if (!r) continue;
      if (ev.type === 'incoming_chat_message') {
        this.sql.exec('INSERT OR IGNORE INTO pending (key,lead_id,contact_id,resp,first_in) VALUES (?,?,?,?,?)',
          r.key, r.lead_id, r.contact_id, r.resp, ev.created_at);
      } else {
        const by = Number(ev.created_by) || 0;
        if (ignore.has(by)) continue; // эти пользователи не считаются ответом (IGNORE_USER_IDS)
        // ответ бота/ИИ-ассистента (created_by = 0 или пользователь-бот) тоже считается ответом клиенту
        const row = this.sql.exec('SELECT * FROM pending WHERE key=?', r.key).toArray()[0];
        if (!row) continue;
        this.sql.exec('DELETE FROM pending WHERE key=?', r.key);
        if (row.alerted_at) {
          const waited = workMinutes(row.first_in, ev.created_at, env.WORK_HOURS);
          const u = by ? await this.user(by) : { name: 'бот (автоответ)', group: '' };
          await tg(env, `✅ Клиенту ответили через ${dur(waited)}\n👤 Ответил: ${esc(u.name)}${u.group ? ' · ' + esc(u.group) : ''}\n${leadLink(env, row.lead_id, row.contact_id)}`);
        }
      }
    }
    this.set('msg_cursor', newest);
    this.sql.exec('DELETE FROM seen WHERE ts < ?', now - 86400);
  }

  async resolve(type, id, now) {
    if (type === 'lead') {
      const lead = (await leadsByIds(this.env, [id]))[id] || {};
      return { key: 'L' + id, lead_id: id, contact_id: null, resp: lead.responsible_user_id || null };
    }
    if (type !== 'contact') return null;
    let c = this.sql.exec('SELECT * FROM clink WHERE contact_id=? AND ts>?', id, now - 1800).toArray()[0];
    if (!c) {
      const lead = await leadForContact(this.env, id);
      c = { contact_id: id, lead_id: lead ? lead.id : null, resp: lead ? lead.responsible_user_id : null };
      this.sql.exec('INSERT OR REPLACE INTO clink VALUES (?,?,?,?)', id, c.lead_id, c.resp, now);
    }
    return { key: c.lead_id ? 'L' + c.lead_id : 'C' + id, lead_id: c.lead_id, contact_id: id, resp: c.resp };
  }

  // ---------- тревоги ----------
  async alerts(now) {
    const env = this.env;
    const th = Number(env.THRESHOLD_MIN || 15), remind = Number(env.REMIND_EVERY_MIN || 0);
    for (const row of this.sql.exec('SELECT * FROM pending ORDER BY first_in').toArray()) {
      const waited = workMinutes(row.first_in, now, env.WORK_HOURS);
      const first = !row.alerted_at && waited >= th;
      const again = remind && row.alerted_at && workMinutes(row.alerted_at, now, env.WORK_HOURS) >= remind;
      if (!first && !again) continue;
      await tg(env, await this.waitCard(row, waited, !!row.alerted_at));
      this.sql.exec('UPDATE pending SET alerted_at=? WHERE key=?', now, row.key);
    }
    this.sql.exec('DELETE FROM pending WHERE first_in < ?', now - 3 * 86400);
  }

  // карточка тревоги: отдел, менеджер, воронка и этап, клиент
  async waitCard(row, waited, again) {
    let lead = null;
    if (row.lead_id) lead = (await leadsByIds(this.env, [row.lead_id]).catch(() => ({})))[row.lead_id] || null;
    const u = await this.user(lead ? lead.responsible_user_id : row.resp);
    const stage = lead ? await this.stageName(lead.pipeline_id, lead.status_id) : '';
    const dept = u.group || (lead ? await this.pipelineName(lead.pipeline_id) : '');
    return [
      `${again ? '🔁 Всё ещё ждёт' : '🚨 Клиент ждёт ответа'} ${dur(waited)}`,
      `🏢 Отдел: ${esc(dept || 'не указан')}`,
      `👤 Менеджер: ${esc(u.name)}`,
      stage ? `📂 ${esc(stage)}` : '',
      lead && lead.name ? `🧾 ${esc(lead.name)}` : '',
      leadLink(this.env, row.lead_id, row.contact_id),
    ].filter(Boolean).join('\n');
  }

  // справочники amoCRM (пользователи с отделами, воронки) — кэш на сутки
  async dict(key, load) {
    const ts = Number(this.get(key + '_ts') || 0), now = Math.floor(Date.now() / 1000);
    let v = this.get(key);
    if (!v || now - ts > 86400) {
      v = JSON.stringify(await load());
      this.set(key, v); this.set(key + '_ts', now);
    }
    return JSON.parse(v);
  }

  async users() {
    return this.dict('users2', async () => {
      const j = await amo(this.env, '/users', [['limit', 250], ['with', 'group']]);
      const groups = Object.fromEntries((((j._embedded || {}).groups) || []).map(g => [g.id, g.name]));
      const out = {};
      for (const u of ((j._embedded || {}).users || [])) {
        const g = (((u._embedded || {}).groups) || [])[0];
        const gid = (u.rights || {}).group_id;
        out[u.id] = { name: u.name, group: (g && g.name) || groups[gid] || '' };
      }
      return out;
    });
  }

  async user(id) {
    if (!id) return { name: 'ответственный не назначен', group: '' };
    return (await this.users())[id] || { name: `id ${id}`, group: '' };
  }

  async userName(id) { return (await this.user(id)).name; }

  async pipelineName(pipelineId) {
    const p = await this.pipelines();
    return (p[pipelineId] || {}).name || '';
  }

  async pipelines() {
    return this.dict('pipelines', async () => {
      const j = await amo(this.env, '/leads/pipelines');
      return Object.fromEntries((((j._embedded || {}).pipelines) || []).map(p => [p.id,
        { name: p.name, st: Object.fromEntries((((p._embedded || {}).statuses) || []).map(s => [s.id, s.name])) }]));
    }).catch(() => ({}));
  }

  async stageName(pipelineId, statusId) {
    const p = await this.pipelines();
    const pp = p[pipelineId];
    if (!pp) return '';
    return `${pp.name}${pp.st[statusId] ? ' → ' + pp.st[statusId] : ''}`;
  }

  // ---------- 2. разбор звонков ----------
  // Разбирает 1 новый звонок за вызов. Возвращает true, если остались ещё.
  async calls(now) {
    const env = this.env;
    const notes = [];
    for (const ent of ['leads', 'contacts']) {
      const j = await amo(env, `/${ent}/notes`, [['filter[note_type][]', 'call_in'], ['filter[note_type][]', 'call_out'],
        ['filter[updated_at][from]', now - 6 * 3600], ['limit', 100]]);
      for (const n of ((j._embedded || {}).notes || [])) notes.push({ ...n, _ent: ent });
    }
    const fresh = notes.filter(n => !this.sql.exec('SELECT 1 FROM calls WHERE note_id=?', n.id).toArray().length);
    if (!this.get('calls_init')) { // при первом запуске старые звонки не разбираем
      for (const n of fresh) this.sql.exec('INSERT OR IGNORE INTO calls VALUES (?,?,?,?,?,?)', n.id, null, null, n.created_at, null, 'old');
      this.set('calls_init', now);
      return false;
    }
    const minSec = Number(env.CALL_MIN_SEC || 40);
    let todo = null;
    for (const n of fresh) {
      const p = n.params || {};
      if ((Number(p.duration) || 0) < minSec || !p.link) {
        console.log('call', n.id, 'skip', (Number(p.duration) || 0) + 's', p.link ? 'link' : 'no link');
        this.sql.exec('INSERT OR IGNORE INTO calls VALUES (?,?,?,?,?,?)', n.id, null, null, n.created_at, null, 'skip');
      } else if (!todo) todo = n;
    }
    if (!todo) return false;
    // помечаем заранее, чтобы ошибка не зациклила разбор одного звонка
    this.sql.exec('INSERT OR IGNORE INTO calls VALUES (?,?,?,?,?,?)', todo.id, null, null, todo.created_at, null, 'work');
    try { await this.review(todo); }
    catch (e) {
      console.log('call', todo.id, e.message);
      this.sql.exec("UPDATE calls SET status='error' WHERE note_id=?", todo.id);
    }
    return fresh.filter(n => n.id !== todo.id && (Number((n.params || {}).duration) || 0) >= minSec && (n.params || {}).link).length > 0;
  }

  async review(n) {
    const env = this.env, p = n.params || {};
    let leadId = n._ent === 'leads' ? n.entity_id : null, contactId = n._ent === 'contacts' ? n.entity_id : null;
    if (!leadId && contactId) { const l = await leadForContact(env, contactId); leadId = l ? l.id : null; }
    const userId = n.responsible_user_id || n.created_by;
    const mu = await this.user(userId);
    const manager = mu.name;
    if (!mu.group && leadId) {
      const l = (await leadsByIds(env, [leadId]).catch(() => ({})))[leadId];
      if (l) mu.group = await this.pipelineName(l.pipeline_id);
    }
    const direction = n.note_type === 'call_in' ? 'входящий' : 'исходящий';
    const sec = Number(p.duration) || 0;
    const meta = `Менеджер: ${manager}. Звонок ${direction}, ${Math.floor(sec / 60)} мин ${sec % 60} с.`;

    const d = await gemini(env, p.link, meta);
    const pct = scorePct(d);
    console.log('call', n.id, 'result', d.is_sales_call === false ? 'not_sales' : pct + '%', sec + 's', manager);
    if (d.is_sales_call === false) {
      this.sql.exec("UPDATE calls SET lead_id=?, user_id=?, status='not_sales' WHERE note_id=?", leadId, userId, n.id);
      return;
    }
    this.sql.exec("UPDATE calls SET lead_id=?, user_id=?, score=?, status='ok' WHERE note_id=?", leadId, userId, pct, n.id);
    if (leadId) await addNote(env, leadId, noteText(d, pct));

    const below = Number(env.ALERT_BELOW || 70), good = Number(env.GOOD_FROM || 90);
    let head;
    if (pct < below) head = `📉 Звонок ниже ${below}%: ${dot(pct)} ${pct}%`;
    else if (pct >= good) head = `🏆 Хороший звонок: ${dot(pct)} ${pct}%`;
    else if (env.NOTIFY_ALL_CALLS === '1') head = `📞 Звонок: ${dot(pct)} ${pct}%`;
    else return;
    const ls = Number(d.lead_score) || 0;
    const tips = (d.improve || []).slice(0, 3).map(x => '• ' + esc(x)).join('\n');
    await tg(env, `${head}\n🏢 Отдел: ${esc(mu.group || 'не указан')}\n👤 Менеджер: ${esc(manager)}\n📱 ${direction}, ${Math.floor(sec / 60)} мин ${sec % 60} с\n` +
      `Оценка лида: ${ls >= 3 ? '🟢' : '⚪️'} ${ls} — ${esc(d.lead_status)}\n\n${esc(d.summary)}\n` +
      (tips ? `\n<b>Что улучшить:</b>\n${tips}\n` : '') +
      (d.offer ? `\n<b>Что предложить:</b> ${esc(d.offer)}\n` : '') +
      `\n${leadLink(env, leadId, contactId)} — полный разбор в примечании`);
  }
}

// ================= amoCRM =================
async function amo(env, path, params = [], method = 'GET', body) {
  const qs = params.length ? '?' + params.map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&') : '';
  const r = await fetch(`https://${env.AMO_DOMAIN}/api/v4${path}${qs}`, {
    method, headers: { Authorization: `Bearer ${env.AMO_TOKEN}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 204) return {};
  if (!r.ok) throw new Error(`amo ${r.status} ${path}`);
  return r.json();
}

async function amoEvents(env, types, from, to, maxPages) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const ps = [['filter[type]', types.join(',')], ['filter[created_at][from]', from], ['limit', 100], ['page', page]];
    if (to) ps.push(['filter[created_at][to]', to]);
    const items = ((await amo(env, '/events', ps))._embedded || {}).events || [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out.sort((a, b) => a.created_at - b.created_at);
}

async function leadsByIds(env, ids) {
  if (!ids.length) return {};
  const j = await amo(env, '/leads', ids.slice(0, 50).map(i => ['filter[id][]', i]).concat([['limit', 50]]));
  return Object.fromEntries(((j._embedded || {}).leads || []).map(l => [l.id, l]));
}

async function leadForContact(env, contactId) {
  const c = await amo(env, `/contacts/${contactId}`, [['with', 'leads']]);
  const ids = (((c._embedded || {}).leads) || []).map(l => l.id);
  const leads = Object.values(await leadsByIds(env, ids));
  if (!leads.length) return null;
  const open = leads.filter(l => l.status_id !== WON && l.status_id !== LOST);
  return (open.length ? open : leads).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))[0];
}

async function addNote(env, leadId, text) {
  await amo(env, `/leads/${leadId}/notes`, [], 'POST', [{ note_type: 'common', params: { text: text.slice(0, 9000) } }]);
}

// ================= Gemini =================
const MIME = { mp3: 'audio/mp3', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', m4a: 'audio/aac', aac: 'audio/aac', webm: 'audio/webm' };

async function gemini(env, link, meta) {
  let a = await fetch(link, { redirect: 'follow' });
  if (a.status === 401 || a.status === 403) a = await fetch(link, { headers: { Authorization: `Bearer ${env.AMO_TOKEN}` } });
  if (!a.ok) throw new Error('запись не скачалась: ' + a.status);
  const audio = await a.arrayBuffer();
  if (audio.byteLength > 60e6) throw new Error('запись слишком большая');
  const ext = link.split('?')[0].split('.').pop().toLowerCase();
  const mime = MIME[ext] || (a.headers.get('content-type') || '').split(';')[0] || 'audio/mp3';
  const G = 'https://generativelanguage.googleapis.com';
  const key = env.GEMINI_API_KEY;

  // загрузка файла (Files API) — без перекодирования, чтобы не тратить время процессора
  const start = await fetch(`${G}/upload/v1beta/files?key=${key}`, {
    method: 'POST',
    headers: { 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(audio.byteLength), 'X-Goog-Upload-Header-Content-Type': mime,
      'content-type': 'application/json' },
    body: JSON.stringify({ file: { display_name: 'call' } }),
  });
  const upUrl = start.headers.get('x-goog-upload-url');
  if (!upUrl) throw new Error('gemini upload start ' + start.status);
  const up = await fetch(upUrl, { method: 'POST', headers: { 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' }, body: audio });
  let file = (await up.json()).file;
  if (!file) throw new Error('gemini upload ' + up.status);
  for (let i = 0; i < 20 && file.state === 'PROCESSING'; i++) {
    await new Promise(r => setTimeout(r, 2000));
    file = await (await fetch(`${G}/v1beta/${file.name}?key=${key}`)).json();
  }
  const ask = `${meta}\n\nПрослушай запись звонка и сделай разбор по инструкции. Верни один JSON.`;
  const r = await fetch(`${G}/v1beta/models/${env.GEMINI_MODEL}:generateContent?key=${key}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: CALL_PROMPT }] },
      contents: [{ role: 'user', parts: [{ file_data: { mime_type: file.mimeType || mime, file_uri: file.uri } }, { text: ask }] }],
      generationConfig: { response_mime_type: 'application/json', temperature: 0.2 },
    }),
  });
  fetch(`${G}/v1beta/${file.name}?key=${key}`, { method: 'DELETE' }).catch(() => {});
  const j = await r.json();
  if (!r.ok) throw new Error('gemini ' + r.status + ' ' + JSON.stringify(j).slice(0, 200));
  const text = (((j.candidates || [])[0] || {}).content || {}).parts?.map(x => x.text || '').join('') || '';
  return parseJson(text);
}

// ================= мелочи =================
async function tg(env, text) {
  for (const chat of String(env.TG_CHAT_ID || '').split(',').map(s => s.trim()).filter(Boolean)) {
    await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true }),
    });
  }
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const dot = p => (p >= 70 ? '🟢' : p >= 50 ? '🟡' : '🔴');

function leadLink(env, leadId, contactId) {
  if (leadId) return `<a href="https://${env.AMO_DOMAIN}/leads/detail/${leadId}">Сделка #${leadId}</a>`;
  if (contactId) return `<a href="https://${env.AMO_DOMAIN}/contacts/detail/${contactId}">Контакт #${contactId}</a> (без сделки)`;
  return 'без сделки';
}

