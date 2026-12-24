// Чистые функции без доступа к сети — их проверяют тесты (test.mjs).
const TZ = 5 * 3600; // Астана, UTC+5

export function parseJson(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('ИИ не вернул JSON');
  return JSON.parse(m[0]);
}

export function scorePct(d) {
  let got = 0, max = 0;
  for (const s of d.stages || []) { got += Number(s.got) || 0; max += Number(s.max) || 0; }
  return max ? Math.round(100 * got / max) : 0;
}

const QUAL = [['money', 'Деньги'], ['deadline', 'Срок'], ['need', 'Потребность'], ['readiness', 'Готовность']];

export function noteText(d, pct) {
  const q = d.qualification || {};
  const out = [`🤖 ИИ-разбор звонка — ${pct}% · лид ${d.lead_score ?? 0} — ${d.lead_status || ''}`, '', 'ИТОГ', d.summary || '', '', 'КЛИЕНТ'];
  for (const [k, name] of QUAL) { const it = q[k] || {}; out.push(`${name} — ${it.score ?? 0} · ${it.note || ''}`); }
  out.push('', 'ПРОХОЖДЕНИЕ ЗВОНКА');
  for (const s of d.stages || []) out.push(`▶ ${s.name} — ${s.got} из ${s.max}: ${s.comment || ''}${s.quote ? ` («${s.quote}»)` : ''}`);
  out.push('', 'ЧТО ПОПРОБОВАТЬ В СЛЕДУЮЩЕМ ЗВОНКЕ', ...(d.improve || []).map(x => '• ' + x));
  out.push('', 'ЧТО ПРЕДЛОЖИТЬ: ' + (d.offer || '—'), 'СЛЕДУЮЩИЙ ШАГ: ' + (d.next_step || '—'));
  return out.join('\n');
}

export function dur(min) {
  let m = Math.round(min);
  if (m < 60) return `${m} мин`;
  let h = Math.floor(m / 60); m %= 60;
  if (h < 24) return m ? `${h} ч ${m} мин` : `${h} ч`;
  return `${Math.floor(h / 24)} дн ${h % 24} ч`;
}

// WORK_HOURS: "1-5 10:00-18:00" или несколько через «;»: "1-5 10:00-18:00; 6 11:00-16:00" (1 = пн … 7 = вс)
export function parseWork(spec) {
  const rules = [];
  for (const part of String(spec || '1-5 10:00-18:00').split(';').map(s => s.trim()).filter(Boolean)) {
    const [days, hours] = part.split(/\s+/);
    const [d1, d2] = days.split('-').map(Number);
    const [f, t] = hours.split('-').map(x => { const [h, m] = x.split(':').map(Number); return h * 60 + (m || 0); });
    for (let d = d1; d <= (d2 || d1); d++) rules.push([d, f, t]);
  }
  return rules;
}

export function workMinutes(from, to, spec) {
  if (to <= from) return 0;
  const rules = parseWork(spec);
  const dayStart = s => Math.floor((s + TZ) / 86400) * 86400 - TZ; // полночь по Астане, в UTC-секундах
  let total = 0;
  for (let d0 = dayStart(from); d0 < to; d0 += 86400) {
    const wd = ((Math.floor((d0 + TZ) / 86400) + 3) % 7) + 1; // 1 = пн
    for (const [d, f, t] of rules) {
      if (d !== wd) continue;
      const s = Math.max(from, d0 + f * 60), e = Math.min(to, d0 + t * 60);
      if (e > s) total += (e - s) / 60;
    }
  }
  return total;
}
