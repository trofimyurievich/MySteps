import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Store, MockCRM } from './lib/store.mjs';
import { AmoCRM, widgetUser } from './lib/amo.mjs';
import { inventory, primary, processes, edges } from './lib/catalog.mjs';

import { version, enabled, observers, configIssues } from './lib/config.mjs';
import { eventReader } from './lib/hooks.mjs';
import { validateRemote } from './lib/discovery.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const files = new Map([
  ['/', 'index.html'],
  ...['mark.svg', 'title-light.webp', 'title-light-still.webp', 'field.jpg'].map((name) => [
    '/' + name,
    name,
  ]),
  ['/screen.js', 'screen.js'],
  ['/app.js', 'app.js'],
  ['/style.css', 'style.css'],
]);
function safeEqual(a, b) {
  const x = Buffer.from(a || ''),
    y = Buffer.from(b || '');
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}
function problem(status, message) {
  return Object.assign(new Error(message), { status });
}
async function body(req) {
  let len = 0;
  const chunks = [];
  for await (const buf of req) {
    len += buf.length;
    if (len > 131072) throw problem(413, 'Слишком большой запрос');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function application({
  store = new Store(),
  adapter = new MockCRM(),
  config = null,
  secret = '',
  hookKey = '',
  now = () => Date.now(),
} = {}) {
  const demo = !config;
  const observe =
    config?.mode === 'observe' || (config?.environment === 'production' && config.mode !== 'live');
  const fieldSpecs = Object.fromEntries(
    Object.entries(config?.fields ?? {}).map(([scope, list]) => [
      scope,
      Object.fromEntries(
        Object.entries(list)
          .filter(([, b]) => b.enum)
          .map(([label, b]) => [label, { options: Object.keys(b.enum), multi: b.type === 'multiselect' }]),
      ),
    ]),
  );
  const options = () => ({
    now: now(),
    timeZone: config?.timeZone || 'Europe/Moscow',
    integrations: config?.environment === 'production' ? { awaitDelivery: true } : { waitResult: 'ok' },
    fieldSpecs,
    formScopes: config?.formScopes ?? {},
  });
  store.db.exec(
    'CREATE TABLE IF NOT EXISTS hook_events (key TEXT PRIMARY KEY, entity TEXT, operation TEXT)',
  );
  const inbox = config ? eventReader(store, adapter, config, options) : null;
  const active = new Map();
  const retryAfter = new Map();
  const deliver = async (id) => {
    if (observe) return;
    if (!active.has(id))
      active.set(
        id,
        (async () => {
          if (config?.environment === 'production') {
            const run = store.get(id);
            const lead = await adapter.readLead(run.lead.id);
            if (
              !observers(config).includes(lead.responsible) ||
              (!enabled(config, run.process) && run.process !== 'P013')
            )
              return;
            if (run.lead.responsible !== lead.responsible) return;
          }
          await store.drain(id, adapter, options());
        })().finally(() => {
          active.delete(id);
          retryAfter.set(id, Date.now() + 30000);
        }),
      );
    await active.get(id);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost'),
      origin = req.headers.origin;
    const json = (status, data) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(data));
    };
    try {
      if (demo) {
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || ''))
          throw problem(403, 'Только локальный адрес');
        if (origin && origin !== 'http://' + req.headers.host) throw problem(403, 'Недопустимый источник');
      } else if (origin) {
        if (origin !== config.origin) throw problem(403, 'Недопустимый источник');
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'X-Auth-Token,Content-Type,X-Requested-With,Accept');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }
      if (req.method === 'GET' && (url.pathname === '/connect' || (!demo && url.pathname === '/'))) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'no-referrer',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
        const mode = demo ? 'Локальный стенд' : observe ? 'Режим наблюдения' : 'Рабочий режим';
        const message = demo
          ? 'Здесь доступны учебные сделки.'
          : observe
            ? 'Сервер готов принимать запросы виджета. Сделки, поля и задачи доступны только для чтения.'
            : 'Сервер принимает события и ведёт сделки выбранных менеджеров.';
        return res.end(
          fs
            .readFileSync(path.join(root, 'web', 'connection.html'), 'utf8')
            .replace('{VERSION}', version)
            .replace('{MODE}', mode)
            .replace('{EXPLANATION}', message),
        );
      }
      if (
        req.method === 'GET' &&
        files.has(url.pathname) &&
        (demo || /\.(css|svg|jpg|webp)$/.test(url.pathname))
      ) {
        const f = files.get(url.pathname);
        res.setHeader(
          'Content-Type',
          {
            html: 'text/html',
            js: 'text/javascript',
            css: 'text/css',
            svg: 'image/svg+xml',
            jpg: 'image/jpeg',
            webp: 'image/webp',
          }[f.split('.').pop()] + '; charset=utf-8',
        );
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        );
        return res.end(fs.readFileSync(path.join(root, 'web', f)));
      }
      if (req.method === 'GET' && url.pathname === '/healthz')
        return json(200, {
          service: 'MySteps',
          version,
          mode: demo ? 'demo' : observe ? 'observe' : 'live',
        });
      if (!demo && req.method === 'POST' && url.pathname === '/integrations/deferred/result') {
        if (observe) throw problem(423, 'Включён режим наблюдения');
        if (
          !config.deferred?.handler ||
          !safeEqual(req.headers.authorization?.replace(/^Bearer /, ''), process.env.MYSTEPS_DEFERRED_TOKEN)
        )
          throw problem(403, 'Нет доступа');
        const data = JSON.parse(await body(req));
        if (!['done', 'stopped'].includes(data.state) || typeof data.operation !== 'string')
          throw problem(400, 'Проверьте результат');
        const old = store.db
          .prepare('SELECT state FROM external_processes WHERE operation=?')
          .get(data.operation);
        if (!old) throw problem(409, 'Команда ещё не подтверждена');
        if (old.state !== 'active' && old.state !== data.state)
          throw problem(409, 'Другой результат уже подтверждён');
        store.db
          .prepare('UPDATE external_processes SET state=? WHERE operation=?')
          .run(data.state, data.operation);
        return json(200, { ok: true });
      }
      if (!demo && url.pathname.startsWith('/hooks/') && req.method === 'POST') {
        if (!safeEqual(url.pathname.slice(7), hookKey)) throw problem(403, 'Некорректная подписка');
        const data = new URLSearchParams(await body(req));
        if (Number(data.get('account[id]')) !== config.accountId) throw problem(403, 'Другой аккаунт');
        if (!observe) {
          inbox.enqueue(data);
          if (config.environment !== 'production') await inbox.poll(deliver);
        }
        return json(200, { ok: true });
      }
      const user = demo ? null : widgetUser(req.headers['x-auth-token'], config, secret);
      if (!demo && req.method === 'GET' && url.pathname === '/api/connection')
        return json(200, { version, mode: observe ? 'observe' : 'live' });
      if (observe && req.method !== 'GET') throw problem(423, 'Включён режим наблюдения');
      if (demo && url.pathname === '/api/catalog' && req.method === 'GET') {
        return json(
          200,
          inventory.processes.map((p) => ({
            id: p.id,
            name: p.name,
            group: p.group,
            enabled: p.enabled,
            nodes: p.nodes.length,
            edges: p.edges.length,
          })),
        );
      }
      if (demo && url.pathname.startsWith('/api/catalog/') && req.method === 'GET') {
        const p = processes.get(url.pathname.split('/').pop());
        if (!p) throw problem(404, 'Нет процесса');
        return json(200, {
          ...p,
          nodes: p.nodes.map(([type, title], i) => ({ id: i + 1, type, title, edges: edges(p.id, i + 1) })),
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/demo' && demo) {
        const input = JSON.parse((await body(req)) || '{}');
        const process = input.process ?? primary,
          selected = processes.get(process);
        const startRule = inventory.pipelines
          .flatMap((p) => p.stages.map((s) => ({ p, s })))
          .find(({ s }) => s.rules.some((r) => r.action === 'Sensei: Запустить ' + selected?.name));
        const lead = {
          id: randomUUID(),
          name: 'Учебная заявка',
          responsible: 'Тестовый менеджер',
          pipeline: startRule?.p.name || 'Учебная воронка',
          stage: startRule?.s.name || 'Учебный этап',
          fields: {},
        };
        if (process === primary) {
          lead.pipeline = '✅ Квалификация инженеров 2.0';
          lead.stage = 'Ответственный назначен';
        }
        if (process === 'P095') {
          lead.pipeline = '✅ Квалификация инженеров 2.0';
          lead.stage = 'Сделано предложение по сотрудничеству';
          lead.fields['Дата и время задачи для переноса'] = new Date(now() + 86400000).toISOString();
        }
        const run = store.begin(lead, process, options());
        await deliver(run.id);
        return json(201, store.details(run.id));
      }
      if (
        !demo &&
        (url.pathname === '/api/card' || url.pathname === '/api/start') &&
        ((url.pathname === '/api/card' && req.method === 'GET') ||
          (url.pathname === '/api/start' && req.method === 'POST'))
      ) {
        const lead = await adapter.readLead(url.searchParams.get('lead'), user);
        const pilot = observers(config).includes(lead.responsible);
        const starts = (config.manualStarts ?? []).filter(
          (r) =>
            pilot &&
            enabled(config, r.process) &&
            r.pipeline === lead.pipeline &&
            r.stage.toLocaleLowerCase('ru') === lead.stage.toLocaleLowerCase('ru'),
        );
        if (url.pathname === '/api/start') {
          const cmd = JSON.parse(await body(req));
          if (!starts.some((r) => r.process === cmd.process))
            throw problem(403, 'На этом этапе ручной запуск недоступен');
          const id = store.transaction(() => {
            const key = 'manual/' + lead.id + '/' + cmd.process + '/' + cmd.key;
            if (typeof cmd.key !== 'string' || !cmd.key || cmd.key.length > 160)
              throw problem(400, 'Укажите ключ операции');
            const receipt = store.db.prepare('SELECT operation FROM hook_events WHERE key=?').get(key);
            if (receipt) return receipt.operation;
            const run = store.begin(lead, cmd.process, options());
            store.db.prepare('INSERT INTO hook_events VALUES(?,?,?)').run(key, String(lead.id), run.id);
            return run.id;
          });
          await deliver(id);
          return json(200, store.details(id));
        }
        const list = store.db
          .prepare('SELECT id FROM runs WHERE entity=? ORDER BY rowid DESC')
          .all(String(lead.id))
          .map((r) => store.details(r.id));
        return json(200, {
          mode: observe ? 'observe' : 'live',
          starts: observe
            ? []
            : starts
                .filter(
                  (r) =>
                    !list.some((x) => x.processId === r.process && !['stopped', 'done'].includes(x.status)),
                )
                .map((r) => ({ id: r.process, name: processes.get(r.process).name })),
          runs: observe ? list.map((r) => ({ ...r, choices: [] })) : list,
        });
      }
      const match = url.pathname.match(/^\/api\/runs\/([\w-]+)(?:\/(answer|effects|retry))?$/);
      if (!match) throw problem(404, 'Не найдено');
      const [, id, action] = match,
        run = store.get(id);
      if (!run) throw problem(404, 'Сценарий не найден');
      if (!demo) {
        const current = await adapter.readLead(run.lead.id, user);
        if (
          req.method === 'POST' &&
          (!observers(config).includes(current.responsible) || current.responsible !== run.lead.responsible)
        )
          throw problem(403, 'Ответственный изменился. Требуется сверка администратором.');
      }
      if (req.method === 'GET' && !action) return json(200, store.details(id));
      if (req.method === 'GET' && action === 'effects' && demo) return json(200, store.log(id));
      if (req.method === 'POST' && action === 'retry') {
        await deliver(id);
        return json(200, store.details(id));
      }
      if (req.method === 'POST' && action === 'answer') {
        const cmd = JSON.parse(await body(req));
        store.submit(id, cmd.key, cmd, options());
        await deliver(id);
        return json(200, store.details(id));
      }
      throw problem(405, 'Метод недоступен');
    } catch (e) {
      json(e.status || 409, { message: e instanceof SyntaxError ? 'Некорректный JSON' : e.message });
    }
  });
  const timer = setInterval(() => {
    if (observe) return;
    if (inbox) inbox.poll(deliver).catch(() => {});
    const queued = store.db.prepare("SELECT DISTINCT run FROM effects WHERE state='queued'").all();
    for (const id of new Set([...store.due(now(), options()), ...queued.map((r) => r.run)]))
      if (!active.has(id) && (retryAfter.get(id) ?? 0) <= Date.now()) deliver(id).catch(() => {});
    for (const [id, t] of retryAfter) if (t <= Date.now() && !store.pending(id)) retryAfter.delete(id);
  }, 1000);
  timer.unref();
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfgPath = process.env.MYSTEPS_BINDINGS;
  const config = cfgPath ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : null;
  if (config) {
    config.mode = process.env.MYSTEPS_MODE || 'observe';
    if (!['observe', 'live'].includes(config.mode))
      throw Error('MYSTEPS_MODE должен быть observe или live');
    if (config.environment === 'production') {
      const issues = configIssues(config);
      if (issues.length) throw Error('Проверьте привязки. ' + issues.join(' '));
      if (config.enabledProcesses.includes('P008') && !process.env.MYSTEPS_DEFERRED_TOKEN)
        throw Error('Требуется ключ получателя P008');
    }
  }
  const adapter = config ? new AmoCRM(config, process.env.MYSTEPS_AMO_TOKEN) : new MockCRM();
  if (config) {
    if (
      !process.env.MYSTEPS_CLIENT_SECRET ||
      !process.env.MYSTEPS_HOOK_KEY ||
      process.env.MYSTEPS_HOOK_KEY.length < 24
    )
      throw Error('Для подключения нужны секрет интеграции и ключ вебхука');
    await adapter.verifyAccount();
    if (config.environment === 'production') await validateRemote(config, adapter);
  }
  const dir = process.env.MYSTEPS_STATE || path.join(root, '.state');
  fs.mkdirSync(dir, { recursive: true });
  const store = new Store(
    path.join(dir, config ? config.environment + '-' + config.accountId + '.sqlite' : 'local.sqlite'),
  );
  const port = Number(process.env.PORT || 4175);
  const service = application({
    store,
    adapter,
    config,
    secret: process.env.MYSTEPS_CLIENT_SECRET,
    hookKey: process.env.MYSTEPS_HOOK_KEY,
  });
  service.listen(port, config ? process.env.MYSTEPS_HOST || '127.0.0.1' : '127.0.0.1', () => {
    console.log('MySteps ' + (config ? config.mode : 'local') + ' · порт ' + service.address().port);
  });
}
