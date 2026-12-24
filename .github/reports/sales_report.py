#!/usr/bin/env python3
"""Отчёты отдела продаж из amoCRM в Telegram (дополнение к боту-«стукачу» .github/sales-worker).

  REPORT=week   — менеджеры за 7 дней: продажи (сделка считается один раз, при первом «успешном» этапе),
                  сумма, звонки + сделки без следующего шага (нет задачи).
  REPORT=month  — целевые действия за месяц по этапам воронки со сравнением с прошлым месяцем на то же число.

Секреты GitHub: AMO_TOKEN, TG_TOKEN, TG_CHAT_ID. Ничего из данных не печатается в лог (репозиторий публичный).
"""
import datetime as dt
import html
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

TZ = dt.timezone(dt.timedelta(hours=5))
AMO = 'https://' + os.environ.get('AMO_DOMAIN', '654687.amocrm.ru')
PIPELINE = int(os.environ.get('AMO_PIPELINE_ID', '322731'))  # ОП №1
# этапы, которые считаются продажей (по части названия, в любой воронке)
SALE_WORDS = [w.strip().lower() for w in os.environ.get('SALE_STATUS_WORDS', 'дизайнер,производств,успешно').split(',') if w.strip()]
WON, LOST = 142, 143
MONTHS = ['янв.', 'февр.', 'март', 'апр.', 'май', 'июнь', 'июль', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.']


def env(k):
    v = os.environ.get(k, '').strip()
    return v or None


def esc(s):
    return html.escape(str(s or ''))


def money(x):
    return f'{int(x or 0):,}'.replace(',', ' ') + ' ₸'


def amo(path, params=()):
    url = AMO + '/api/v4' + path + ('?' + urllib.parse.urlencode(list(params)) if params else '')
    req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + env('AMO_TOKEN'),
                                               'User-Agent': 'ecomaps-sales-report/1.0'})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                time.sleep(0.15)
                body = r.read()
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as e:
            if e.code == 429:
                time.sleep(2 + attempt)
                continue
            sys.exit(f'amoCRM ответил {e.code} на {path}')
    sys.exit('amoCRM: слишком много запросов')


def pages(path, params, key, limit=300):
    out = []
    for page in range(1, limit + 1):
        items = (amo(path, list(params) + [('page', page), ('limit', 100)]).get('_embedded') or {}).get(key) or []
        out += items
        if len(items) < 100:
            break
    return out


def status_events(ts_from, ts_to):
    evs = pages('/events', [('filter[type]', 'lead_status_changed'), ('filter[created_at][from]', ts_from),
                            ('filter[created_at][to]', ts_to)], 'events')
    out = []
    for e in evs:
        try:
            out.append((e['entity_id'], int(e['value_after'][0]['lead_status']['id']), e['created_at']))
        except (KeyError, IndexError, TypeError, ValueError):
            pass
    return sorted(out, key=lambda x: x[2])


def leads_by_ids(ids):
    ids = list(dict.fromkeys(ids))
    out = {}
    for i in range(0, len(ids), 50):
        for lead in pages('/leads', [('filter[id][]', x) for x in ids[i:i + 50]], 'leads'):
            out[lead['id']] = lead
    return out


_users = None


def user(uid):
    global _users
    if _users is None:
        _users = {u['id']: u['name'] for u in pages('/users', [], 'users')}
    return _users.get(uid, 'без ответственного' if not uid else f'id {uid}')


def link(lead):
    return f'<a href="{AMO}/leads/detail/{lead["id"]}">{esc(lead.get("name") or "#" + str(lead["id"]))}</a>'


def week():
    now = int(time.time())
    t0 = now - 7 * 86400
    pipes = pages('/leads/pipelines', [], 'pipelines')
    sale_ids = {s['id'] for p in pipes for s in (p.get('_embedded') or {}).get('statuses') or []
                if any(w in s['name'].lower() for w in SALE_WORDS)} | {WON}
    first = {}
    for lid, sid, ts in status_events(t0 - 60 * 86400, now):
        if sid in sale_ids:
            first.setdefault(lid, ts)
    sold = leads_by_ids([lid for lid, ts in first.items() if ts >= t0])
    per = {}
    for lead in sold.values():
        n, s = per.get(lead.get('responsible_user_id'), (0, 0))
        per[lead.get('responsible_user_id')] = (n + 1, s + (lead.get('price') or 0))
    calls = {}
    for ent in ('leads', 'contacts'):
        for n in pages(f'/{ent}/notes', [('filter[note_type][]', 'call_in'), ('filter[note_type][]', 'call_out'),
                                         ('filter[updated_at][from]', t0)], 'notes'):
            if (n.get('created_at') or 0) >= t0:
                u = n.get('responsible_user_id') or n.get('created_by')
                calls[u] = calls.get(u, 0) + 1
    lines = ['👥 <b>Менеджеры</b> (продажи за 7 дней)']
    for u in sorted(set(per) | set(calls), key=lambda x: (-per.get(x, (0, 0))[1], -calls.get(x, 0))):
        n, s = per.get(u, (0, 0))
        lines.append(f'• {esc(user(u))}: {n} на {money(s)} · звонков {calls.get(u, 0)}')
    lines.append(f'\nИтого: {sum(v[0] for v in per.values())} продаж на {money(sum(v[1] for v in per.values()))}')

    since = now - 30 * 86400
    open_leads = pages('/leads', [('filter[pipeline_id][]', PIPELINE), ('filter[updated_at][from]', since)], 'leads')
    nonext = [x for x in open_leads if x.get('status_id') not in (WON, LOST) and not x.get('closest_task_at')]
    lines.append(f'\n💡 <b>Сделок без следующего шага: {len(nonext)}</b> (ОП №1, нет задачи) — там живые деньги:')
    for lead in sorted(nonext, key=lambda x: -(x.get('price') or 0))[:15]:
        lines.append(f'• {link(lead)} · {money(lead.get("price"))} · {esc(user(lead.get("responsible_user_id")))}')
    if len(nonext) > 15:
        lines.append(f'…и ещё {len(nonext) - 15}')
    return '\n'.join(lines)


def month():
    now = dt.datetime.now(TZ)
    m0 = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    p0 = (m0 - dt.timedelta(days=1)).replace(day=1)
    p1 = min(p0 + (now - m0), m0)
    pipe = next((p for p in pages('/leads/pipelines', [], 'pipelines') if p['id'] == PIPELINE), None)
    if not pipe:
        sys.exit('воронка не найдена')
    stages = [s for s in sorted((pipe.get('_embedded') or {}).get('statuses') or [], key=lambda s: s.get('sort', 0))
              if s['id'] != LOST]
    cur_ev = status_events(int(m0.timestamp()), int(now.timestamp()))
    prev_ev = status_events(int(p0.timestamp()), int(p1.timestamp()))
    lines = [f'🎯 <b>Целевые действия · {MONTHS[m0.month - 1]} {m0.year}</b> (1–{now.day}), {esc(pipe["name"])}', '']
    cur_sets = {}
    for s in stages:
        cur = {lid for lid, sid, _ in cur_ev if sid == s['id']}
        prev = {lid for lid, sid, _ in prev_ev if sid == s['id']}
        if not cur and not prev:
            continue
        cur_sets[s['id']] = cur
        arrow = '↑' if len(cur) > len(prev) else ('↓' if len(cur) < len(prev) else '=')
        lines.append(f'{esc(s["name"])}: <b>{len(cur)}</b> ({MONTHS[p0.month - 1]} на то же число: {len(prev)} {arrow})')
    leads = leads_by_ids([lid for ids in cur_sets.values() for lid in ids])
    per = {}
    for sid, ids in cur_sets.items():
        for lid in ids:
            u = (leads.get(lid) or {}).get('responsible_user_id')
            per.setdefault(u, {}).setdefault(sid, 0)
            per[u][sid] += 1
    if per:
        names = {s['id']: s['name'] for s in stages}
        lines += ['', '<b>По менеджерам</b>']
        for u, cnt in sorted(per.items(), key=lambda kv: -sum(kv[1].values())):
            lines.append(f'• {esc(user(u))}: ' + ' · '.join(f'{esc(names[sid])} {c}' for sid, c in cnt.items()))
    return '\n'.join(lines)


def main():
    if not env('AMO_TOKEN') or not env('TG_TOKEN'):
        sys.exit('нет AMO_TOKEN или TG_TOKEN')
    kind = (env('REPORT') or 'week').lower()
    text = week() if kind == 'week' else month()
    for chat in (env('TG_CHAT_ID') or '271851854').split(','):
        for i in range(0, len(text), 4000):
            body = json.dumps({'chat_id': chat.strip(), 'text': text[i:i + 4000], 'parse_mode': 'HTML',
                               'disable_web_page_preview': True}).encode()
            req = urllib.request.Request(f'https://api.telegram.org/bot{env("TG_TOKEN")}/sendMessage', data=body,
                                         headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=30) as r:
                print('отправлено', kind, r.status)


if __name__ == '__main__':
    main()
