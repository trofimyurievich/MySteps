import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyRoutes } from '../tools/verification.mjs';
import { edges, processes } from '../lib/catalog.mjs';
import { answer, start, wake } from '../lib/engine.mjs';
import { Store, MockCRM } from '../lib/store.mjs';

test('Три процесса, контроль формы и самостоятельная квалификация после КП', () => {
  const v = verifyRoutes().processes;
  for (const id of ['P008', 'P011', 'P013'])
    assert.equal(v[id].normal.length, processes.get(id).edges.length);
  for (const id of ['P093', 'P095']) {
    const p = processes.get(id),
      covered = new Set(v[id].normal);
    for (const [i, [from]] of p.edges.entries())
      if (['Создать задачу', 'Расширенная форма'].includes(p.nodes[from - 1][0]))
        assert.ok(covered.has(i + 1));
  }
  assert.equal(v.P093.normal.length, 156);
  assert.equal(v.P093.isolated.length, 11);
  assert.equal(v.P095.normal.length + v.P095.isolated.length, 35);
});
test('Настроенные сроки контроля формы в московском времени', () => {
  for (const [date, expected] of [
    ['2026-01-05T04:00:00Z', '2026-01-05T07:00:00Z'],
    ['2026-01-05T09:00:00Z', '2026-01-05T09:50:00Z'],
    ['2026-01-05T16:00:00Z', '2026-01-06T07:00:00Z'],
    ['2026-01-09T17:00:00Z', '2026-01-12T07:00:00Z'],
  ]) {
    const now = Date.parse(date),
      { run } = start({ id: 'test', process: 'P013', lead: { id: 1, responsible: 1 }, now });
    assert.equal(run.wakeAt, now + 1200000);
    assert.throws(() => wake(run, { now }));
    assert.equal(wake(run, { now: run.wakeAt }).run.task.due, new Date(expected).toISOString());
  }
});
test('Перенос заявки создаёт и останавливает контроль формы на той же учебной сделке', async () => {
  const db = new Store(),
    mock = new MockCRM(),
    now = Date.UTC(2026, 0, 5, 8),
    opts = { now };
  const r = db.begin({ id: 'child-fixture', responsible: 1 }, 'P093', opts);
  await db.drain(r.id, mock, opts);
  const submit = async (to, fields = {}) => {
    const current = db.get(r.id),
      edge = edges('P093', current.node).find((e) => e.to === to);
    db.submit(r.id, 'cmd-' + current.version, { version: current.version, edgeId: edge.id, fields }, opts);
    await db.drain(r.id, mock, opts);
  };
  await submit(79);
  assert.equal(db.latest('child-fixture', 'P013').status, 'waiting');
  await submit(104, { 'Дедлайн задачи': '2026-01-06T08:00:00Z' });
  assert.equal(db.latest('child-fixture', 'P013').status, 'stopped');
  assert.deepEqual(db.due(now + 1800000), []);
});

test('Простая форма отложенного спроса, граница в одну минуту и один календарный месяц', () => {
  const now = Date.UTC(2026, 0, 31, 9);
  const begin = (age) =>
    start({
      id: 'date',
      process: 'P008',
      now,
      lead: {
        id: 9,
        responsible: 1,
        fields: age === null ? {} : { 'Дата следующего контакта': new Date(now - age).toISOString() },
      },
    }).run;
  assert.equal(begin(59999).status, 'done');
  const task = begin(60000);
  assert.equal(task.node, 1);
  const use = (r, label, fields = {}) =>
    answer(
      r,
      { edgeId: edges('P008', r.node).find((e) => e.label === label).id, version: r.version, fields },
      { now },
    );
  const yes = use(task, 'Да').run;
  assert.equal(yes.node, 3);
  const absent = use(begin(null), 'Да').run;
  assert.throws(() => use(absent, '', {}), /обязательные/);
  assert.throws(() => use(yes, '', { 'Дата следующего контакта': 'текст' }), /дату/);
  const when = '2026-02-21T12:00:00Z',
    submitted = use(yes, '', { 'Дата следующего контакта': when });
  assert.equal(submitted.run.lead.fields['Дата следующего контакта'], when);
  assert.equal(submitted.run.status, 'done');
  assert.equal(use(task, 'Нет').run.lead.fields['Дата следующего контакта'], '2026-02-28T09:00:00.000Z');
});
