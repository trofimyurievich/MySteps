import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../lib/store.mjs';
import { AmoCRM, widgetUser } from '../lib/amo.mjs';
import { application } from '../server.mjs';
import { template, requirements, configIssues } from '../lib/config.mjs';
import { mapMetadata, validateRemote } from '../lib/discovery.mjs';
import { edges } from '../lib/catalog.mjs';

const key = randomBytes(32),
  hook = randomBytes(24).toString('hex');
const cfg = {
  ...structuredClone(template),
  environment: 'production',
  mode: 'observe',
  serviceOrigin: 'https://steps.example.org',
  users: [2001],
  admins: [],
  enabledProcesses: ['P093', 'P013'],
  emulate: [],
};
const fakeLead = {
  id: 11,
  name: 'Учебная заявка',
  pipeline_id: 3001,
  status_id: 4002,
  responsible_user_id: 2001,
};
function signed(changes = {}) {
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const text =
    enc({ alg: 'HS256' }) +
    '.' +
    enc({
      iss: cfg.origin,
      aud: cfg.serviceOrigin,
      exp: Date.now() / 1000 + 60,
      user_id: 2001,
      client_uuid: cfg.clientId,
      account_id: cfg.accountId,
      ...changes,
    });
  return text + '.' + createHmac('sha256', key).update(text).digest('base64url');
}
const event = new URLSearchParams({
  'account[id]': '1000',
  'leads[status][0][id]': '11',
  'leads[status][0][status_id]': '4002',
  'leads[status][0][pipeline_id]': '3001',
  'leads[status][0][updated_at]': '100',
});
async function open(config, store, wire) {
  const server = application({
    store,
    adapter: new AmoCRM(config, 'synthetic', wire),
    config,
    secret: key,
    hookKey: hook,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    close: () => new Promise((r) => server.close(r)),
  };
}
test('Наблюдение принимает событие без запуска и запрещает запись по всем входам', async () => {
  const store = new Store(),
    calls = [];
  const wire = async (url, opts) => {
    calls.push(opts.method);
    return Response.json(fakeLead);
  };
  const s = await open(cfg, store, wire);
  try {
    assert.equal((await (await fetch(s.url + '/healthz')).json()).mode, 'observe');
    assert.equal((await fetch(s.url + '/hooks/' + hook, { method: 'POST', body: event })).status, 200);
    assert.equal(store.db.prepare('SELECT count(*) n FROM runs').get().n, 0);
    assert.equal(
      (await fetch(s.url + '/api/start?lead=11', { method: 'POST', headers: { 'X-Auth-Token': signed() } }))
        .status,
      423,
    );
    assert.equal(
      (await fetch(s.url + '/api/card?lead=11', { headers: { 'X-Auth-Token': signed() } })).status,
      200,
    );
    assert.deepEqual(calls, ['GET']);
    await assert.rejects(new AmoCRM(cfg, 'synthetic', wire).request('PATCH', 'leads/11', {}), /наблюдения/);
    for (const payload of [
      { iss: 'https://other.amocrm.ru' },
      { aud: 'https://else.example.org' },
      { user_id: 7 },
    ])
      assert.throws(() => widgetUser(signed(payload), cfg, key));
  } finally {
    await s.close();
    store.db.close();
  }
});
test('Повтор рабочего события после перезапуска создаёт одну задачу; чужая заявка пропускается', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mysteps-release-')),
    dbPath = path.join(dir, 'db'),
    live = { ...cfg, mode: 'live' };
  const writes = [];
  let owner = 2001;
  const wire = async (url, opts) => {
    if (opts.method === 'GET') return Response.json({ ...fakeLead, responsible_user_id: owner });
    writes.push([opts.method, new URL(url).pathname]);
    return Response.json({ _embedded: { tasks: [{ id: 33 }] } });
  };
  let store = new Store(dbPath),
    s = await open(live, store, wire);
  try {
    for (let i = 0; i < 2; i++)
      assert.equal((await fetch(s.url + '/hooks/' + hook, { method: 'POST', body: event })).status, 200);
    await s.close();
    store.db.close();
    store = new Store(dbPath);
    s = await open(live, store, wire);
    for (let i = 0; i < 70 && !writes.some((x) => x[1].endsWith('/tasks')); i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(writes.filter((x) => x[1].endsWith('/tasks')).length, 1);
    const data = await (
      await fetch(s.url + '/api/card?lead=11', { headers: { 'X-Auth-Token': signed() } })
    ).json();
    assert.equal(data.runs[0].choices.length, 5);
    owner = 2050;
    const ev = new URLSearchParams(event);
    ev.set('leads[status][0][updated_at]', '300');
    await fetch(s.url + '/hooks/' + hook, { method: 'POST', body: ev });
    assert.equal(
      (await fetch(s.url + '/api/card?lead=11', { headers: { 'X-Auth-Token': signed() } })).status,
      403,
    );
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(writes.filter((x) => x[1].endsWith('/tasks')).length, 1);
  } finally {
    await s.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test('Сопоставление использует справочники, отклоняет неоднозначность и выявляет исчезнувший ID', async () => {
  const blank = { ...structuredClone(cfg), fields: { lead: {}, contact: {} }, taskTypes: {}, stages: [] };
  const need = requirements(blank);
  const fieldRows = (scope) =>
    [...need.fields[scope]].map((name, i) => ({ id: 100 + i, name, type: 'text' }));
  const meta = {
    account: cfg.accountId,
    tasks: [...need.tasks].map((name, i) => ({ name, id: 30 + i })),
    lead: fieldRows('lead'),
    contact: fieldRows('contact'),
    pipes: [...new Set(template.stages.map((s) => s.pipeline))].map((name) => ({
      name,
      id: template.stages.find((s) => s.pipeline === name).pipelineId,
      _embedded: {
        statuses: template.stages
          .filter((s) => s.pipeline === name)
          .map((s) => ({ name: s.stage, id: s.stageId })),
      },
    })),
  };
  const mapped = mapMetadata(blank, meta);
  assert.deepEqual(mapped.issues, []);
  assert.deepEqual(configIssues(mapped.config), []);
  const fake = {
    request: async (_m, url) =>
      url.startsWith('account')
        ? { id: meta.account, _embedded: { task_types: meta.tasks } }
        : url.includes('pipelines')
          ? { _embedded: { pipelines: meta.pipes } }
          : { _embedded: { custom_fields: url.startsWith('leads') ? meta.lead : meta.contact } },
  };
  await validateRemote(mapped.config, fake);
  meta.lead.push({ ...meta.lead[0], id: 999 });
  assert.ok(mapMetadata(blank, meta).issues.length);
  meta.lead.shift();
  await assert.rejects(validateRemote(mapped.config, fake));
  assert.ok(configIssues({ ...cfg, emulate: ['subprocess'] }).length);
});

test('Полный путь через HTTP и REST v4 создаёт ровно одну копию в Sales перед закрытием оригинала', async () => {
  const live = {
    ...cfg,
    mode: 'live',
    manualStarts: [{ process: 'P093', pipeline: cfg.stages[1].pipeline, stage: cfg.stages[1].stage }],
  };
  const model = { ...fakeLead, _embedded: { contacts: [{ id: 12, is_main: true }] } },
    contact = { id: 12 };
  const writes = [],
    store = new Store();
  const wire = async (url, opt) => {
    const endpoint = new URL(url).pathname.replace('/api/v4/', ''),
      data = opt.body && JSON.parse(opt.body);
    if (opt.method === 'GET') return Response.json(endpoint.startsWith('contacts/') ? contact : model);
    writes.push({ endpoint, data });
    if (endpoint === 'leads') return Response.json({ _embedded: { leads: [{ id: 100 }] } });
    if (endpoint === 'tasks') return Response.json({ _embedded: { tasks: [{ id: 100 + writes.length }] } });
    if (endpoint === 'leads/11' && data.status_id) Object.assign(model, data);
    return Response.json({});
  };
  const s = await open(live, store, wire),
    headers = { 'X-Auth-Token': signed() };
  const post = async (path, cmd) => {
    const res = await fetch(s.url + path, { method: 'POST', headers, body: JSON.stringify(cmd) });
    const val = await res.json();
    assert.equal(res.status, 200, val.message);
    return val;
  };
  try {
    let run = await post('/api/start?lead=11', { process: 'P093', key: 'start-once' });
    for (const [target, fields] of [
      [85, {}],
      [
        33,
        {
          'Как обращаемся к соискателю?': 'Учебное обращение',
          Должность: 'Учебная должность',
          'Должность подходит?': 'Подходит',
          Телефон: '000',
        },
      ],
      [105, {}],
      [108, { 'Дедлайн задачи': '2027-01-04T09:00:00Z' }],
      [78, {}],
      [61, {}],
    ]) {
      const edge = edges('P093', run.node).find((e) => e.to === target);
      const cmd = { version: run.version, edgeId: edge.id, fields, key: 'answer-' + target };
      run = await post('/api/runs/' + run.id + '/answer', cmd);
      run = await post('/api/runs/' + run.id + '/answer', cmd);
    }
    assert.equal(run.status, 'done');
    assert.equal(model.status_id, 142);
    assert.equal(writes.filter((x) => x.endpoint === 'leads').length, 1);
    const copy = writes.findIndex((x) => x.endpoint === 'leads'),
      close = writes.findIndex((x) => x.data.status_id === 142);
    assert.ok(copy < close);
    assert.equal(writes[copy].data[0]._embedded.contacts[0].id, 12);
  } finally {
    await s.close();
    store.db.close();
  }
});
test('Реальный ответ сервиса ожидания выбирает подтверждённую ветку после доставки', async () => {
  for (const [ok, label] of [
    [true, 'ok'],
    [false, 'Нет ответа'],
  ]) {
    const store = new Store(),
      options = { integrations: { awaitDelivery: true } };
    const r = store.begin({ id: 11, responsible: 2001, fields: {} }, 'P093', options);
    const fx = { id: r.id + '/test', type: 'externalWait', node: 93 };
    store.db.prepare("UPDATE effects SET state='done' WHERE run=?").run(r.id);
    r.node = 93;
    r.status = 'integration';
    r.route = [];
    store.save({ run: r, effects: [fx] });
    const adapter = new AmoCRM(
      { ...cfg, mode: 'live', waitHandler: 'https://mock.example.org' },
      'synthetic',
      async () => new Response(null, { status: ok ? 204 : 503 }),
    );
    const shim = {
      apply: async (effect, run, lookup) =>
        effect.id === fx.id ? adapter.apply(effect, run, lookup) : { task: 22 },
    };
    await store.drain(r.id, shim, options);
    assert.equal(store.log(r.id).find((x) => x.id === fx.id).result.outcome, label);
    assert.equal(store.get(r.id).route[0], edges('P093', 93).find((e) => e.label === label).id);
    store.db.close();
  }
});
