import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHmac } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import { application } from '../server.mjs';
import { Store, MockCRM } from '../lib/store.mjs';
import { AmoCRM, widgetUser } from '../lib/amo.mjs';
import { start, answer, view } from '../lib/engine.mjs';
import { edges } from '../lib/catalog.mjs';

const cfg = JSON.parse(fs.readFileSync(new URL('../bindings.example.json', import.meta.url)));
const signKey = randomBytes(32),
  eventKey = randomBytes(24).toString('hex');
function jwt(override = {}) {
  const part = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
  const text =
    part({ alg: 'HS256' }) +
    '.' +
    part({
      exp: Math.floor(Date.now() / 1000) + 300,
      account_id: cfg.accountId,
      user_id: cfg.testUsers[0],
      client_uuid: cfg.clientId,
      ...override,
    });
  return text + '.' + createHmac('sha256', signKey).update(text).digest('base64url');
}
async function serve(t, options) {
  const server = application(options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}
test('Локальный HTTP-интерфейс открывает карточку, принимает один ответ и сохраняет журнал', async (t) => {
  const url = await serve(t, {});
  assert.match(await (await fetch(url + '/')).text(), /Работа по сценарию/);
  assert.equal((await (await fetch(url + '/api/catalog')).json()).length, 114);
  const initial = await (await fetch(url + '/api/demo', { method: 'POST', body: '{}' })).json();
  assert.equal(initial.choices.length, 5);
  const cmd = { edgeId: initial.choices[0].id, version: initial.version, fields: {}, key: 'ui-once' };
  const post = () =>
    fetch(url + '/api/runs/' + initial.id + '/answer', { method: 'POST', body: JSON.stringify(cmd) });
  assert.equal((await (await post()).json()).title, 'Квалификация соискателя');
  assert.equal((await (await post()).json()).version, 2);
  const log = await (await fetch(url + '/api/runs/' + initial.id + '/effects')).json();
  assert.equal(log.filter((e) => e.type === 'finishTask').length, 1);
  assert.equal(
    (await fetch(url + '/api/catalog', { headers: { Origin: 'https://example.invalid' } })).status,
    403,
  );
});
test('Тестовая подписка запускает и останавливает процесс однократно, карточка проверяет пользователя', async (t) => {
  const store = new Store(),
    mock = new MockCRM(),
    user = cfg.testUsers[0];
  const lead = {
    id: 15,
    responsible: user,
    pipeline: cfg.stages[1].pipeline,
    stage: cfg.stages[1].stage,
    fields: {},
  };
  mock.readLead = async (id) => {
    assert.equal(Number(id), 15);
    return structuredClone(lead);
  };
  const url = await serve(t, { store, adapter: mock, config: cfg, secret: signKey, hookKey: eventKey });
  const hook = async (stage, stamp) => {
    const b = new URLSearchParams({
      'account[id]': String(cfg.accountId),
      'leads[status][0][id]': '15',
      'leads[status][0][status_id]': String(stage),
      'leads[status][0][updated_at]': String(stamp),
    });
    return fetch(url + '/hooks/' + eventKey, { method: 'POST', body: b });
  };
  for (const reply of await Promise.all([hook(4002, 1), hook(4002, 1)])) assert.equal(reply.status, 200);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM runs').get().n, 1);
  assert.equal((await fetch(url + '/api/card?lead=15')).status, 403);
  const auth = { 'X-Auth-Token': jwt(), Origin: cfg.origin };
  assert.equal(
    (await (await fetch(url + '/api/card?lead=15', { headers: auth })).json()).runs[0].choices.length,
    5,
  );
  assert.throws(() => widgetUser(jwt({ account_id: 1 }), cfg, signKey));
  assert.throws(() => widgetUser(jwt({ user_id: 100 }), cfg, signKey));
  assert.throws(() => widgetUser(jwt({ exp: 1 }), cfg, signKey));
  lead.stage = cfg.stages[0].stage;
  assert.equal((await hook(4001, 2)).status, 200);
  assert.equal(store.latest(lead.id, 'P093').status, 'stopped');
});
test('REST-адаптер сохраняет другие телефоны, проверяет права и возвращает идентификаторы созданных объектов', async () => {
  const requests = [],
    user = cfg.testUsers[0],
    model = {
      id: 15,
      name: 'Учебная сделка',
      pipeline_id: 3001,
      status_id: 4002,
      responsible_user_id: user,
      _embedded: { contacts: [{ id: 16, is_main: true }] },
    };
  const contact = {
    id: 16,
    custom_fields_values: [
      {
        field_id: 523,
        values: [
          { value: '000', enum_code: 'WORK' },
          { value: '001', enum_code: 'MOB' },
        ],
      },
    ],
  };
  const mock = async (url, opt) => {
    const path = new URL(url).pathname.replace('/api/v4/', ''),
      data = opt.body && JSON.parse(opt.body);
    requests.push({ path, method: opt.method, data });
    let res = {};
    if (opt.method === 'GET')
      res = path === 'account' ? { id: cfg.accountId } : path.startsWith('leads/') ? model : contact;
    if (opt.method === 'POST')
      res =
        path === 'tasks' ? { _embedded: { tasks: [{ id: 88 }] } } : { _embedded: { leads: [{ id: 99 }] } };
    return Response.json(res);
  };
  const crm = new AmoCRM(cfg, randomBytes(20).toString('hex'), mock);
  await crm.verifyAccount();
  await assert.rejects(crm.readLead(15, user + 1));
  const run = { lead: await crm.readLead(15, user) };
  assert.equal(run.lead.contactFields['Телефон'], '000');
  await crm.apply({ type: 'field', scope: 'contact', field: 'Телефон', value: '002' }, run);
  assert.deepEqual(requests.at(-1).data.custom_fields_values[0].values, [
    { value: '002', enum_code: 'WORK' },
    { value: '001', enum_code: 'MOB' },
  ]);
  const task = await crm.apply(
    { type: 'createTask', name: 'Заявка', responsible: user, due: '2026-01-01T12:00:00Z' },
    run,
  );
  assert.equal(task.task, 88);
  await crm.apply({ type: 'finishTask', taskKey: 'local', result: 'Учебный исход' }, run, () => task);
  assert.equal(requests.at(-1).data.is_completed, true);
  const copy = await crm.apply({ type: 'copySales' }, run);
  assert.equal(copy.copy, 99);
  assert.equal(requests.at(-1).data[0].pipeline_id, 3002);
  await crm.apply({ type: 'move', pipeline: cfg.stages[5].pipeline, stage: cfg.stages[5].stage }, run);
  assert.deepEqual(requests.at(-1), {
    method: 'PATCH',
    path: 'leads/15',
    data: { pipeline_id: 3001, status_id: 142 },
  });
});
test('AMD-виджет регистрирует стандартные callbacks и на экране настроек не создаёт карточку', () => {
  let Constructor;
  const text = fs.readFileSync(new URL('../widget/entry.js', import.meta.url), 'utf8');
  vm.runInNewContext(text, {
    define: (_deps, make) => {
      Constructor = make({});
    },
    URL,
  });
  const w = new Constructor();
  w.system = () => ({ area: 'settings' });
  assert.equal(w.callbacks.render(), true);
  assert.equal(w.callbacks.init(), true);
  assert.equal(w.callbacks.onSave(), true);
});
test('Справочники тестового аккаунта передаются в форму и проверяются до принятия ответа', () => {
  const begin = start({
    id: 'multi',
    process: 'P095',
    lead: { id: 1, responsible: 1, fields: { 'Дата и время задачи для переноса': '2026-12-01T10:00:00Z' } },
    fieldSpecs: { lead: { 'Тип услуги': { multi: true, options: ['Учебная A', 'Учебная Б'] } } },
  }).run;
  const form = answer(begin, { edgeId: edges('P095', begin.node)[0].id, version: begin.version }).run;
  assert.deepEqual(view(form).fields.find((x) => x.name === 'Тип услуги').options, [
    'Учебная A',
    'Учебная Б',
  ]);
  const cmd = { edgeId: edges('P095', form.node)[0].id, version: form.version };
  assert.throws(() => answer(form, { ...cmd, fields: { 'Тип услуги': ['Чужое значение'] } }));
  assert.throws(() => answer(form, { ...cmd, fields: { 'Тип услуги': [] } }), /обязательные/);
  const after = answer(form, { ...cmd, fields: { 'Тип услуги': ['Учебная A', 'Учебная Б'] } });
  assert.deepEqual(after.run.lead.fields['Тип услуги'], ['Учебная A', 'Учебная Б']);
});
