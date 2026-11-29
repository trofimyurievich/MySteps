import test from 'node:test';
import assert from 'node:assert/strict';
import { start, answer } from '../lib/engine.mjs';
import { primary, profile, processes, edges, selectEdge, inventory } from '../lib/catalog.mjs';
import { Store, MockCRM } from '../lib/store.mjs';
import { exercise } from '../tools/exercise.mjs';

const mon = Date.UTC(2026, 0, 5, 9);
const later = '2026-04-04T08:00:00.000Z';
const base = () => ({
  id: 'S-01',
  name: 'Учебный контакт',
  responsible: 'Сотрудник стенда',
  pipeline: '✅ Квалификация инженеров 2.0',
  stage: 'Ответственный назначен',
});
const newRun = (now = mon) =>
  start({ id: 'R1', process: primary, lead: base(), now, integrations: { waitResult: 'ok' } });
function take(r, to, fields = {}, now = mon) {
  const edge = edges(r.process, r.node).find((e) => e.to === to);
  assert.ok(edge, 'Ожидаемый выход из ' + r.node + ' в ' + to);
  return answer(
    r,
    { edgeId: edge.id, fields, version: r.version },
    { now, integrations: { waitResult: 'ok' } },
  );
}
const qual = {
  'Как обращаемся к соискателю?': 'Учебное обращение',
  Должность: 'Тестовая должность',
  'Должность подходит?': 'Подходит',
  Телефон: '0000000000',
};
test('Срок первого звонка и исполнитель по настройкам всех семи дней', () => {
  for (const [offset, days] of [1, 1, 1, 1, 3, 3, 2].entries()) {
    const t = mon + offset * 86400000,
      { run, effects } = newRun(t);
    assert.equal(run.node, 9);
    assert.equal(run.task.due, new Date(t + days * 86400000).toISOString());
    assert.equal(run.lead.fields['Источник'], 'Из квалификации');
    assert.equal(run.local['Попыток дозвона'], 1);
    assert.equal(effects.find((e) => e.type === 'createTask').responsible, 'Сотрудник стенда');
  }
});
test('Заранее назначенный срок используется вместо расчёта по дню недели', () => {
  const lead = base();
  lead.fields = { 'Дата и время задачи для переноса': later };
  assert.equal(start({ id: 'preset', process: primary, lead, now: mon }).run.task.due, later);
});
test('Работающий специалист, КП, обратная связь, активная потребность и отдельная копия', () => {
  let { run } = newRun();
  run = take(run, 85).run;
  assert.equal(run.node, 10);
  run = take(run, 33, qual).run;
  assert.equal(run.node, 12);
  assert.equal(run.lead.stage, 'Действующий инженер');
  assert.equal(run.lead.contactFields['Как обращаемся к клиенту?'], 'Учебное обращение');
  run = take(run, 105).run;
  assert.equal(run.node, 106);
  const after = take(run, 108, { 'Дедлайн задачи': later, Примечание: 'Учебное примечание' });
  assert.equal(after.run.node, 24);
  assert.equal(after.run.task.due, later);
  assert.equal(after.run.lead.stage, 'Сделано предложение по сотрудничеству');
  assert.equal(after.effects.filter((e) => e.type === 'note').length, 1);
  run = take(after.run, 78).run;
  assert.equal(run.node, 60);
  const result = take(run, 61);
  assert.equal(result.run.status, 'done');
  assert.equal(result.run.lead.pipeline, base().pipeline);
  assert.equal(result.run.lead.stage, 'Начали сотрудничество');
  assert.equal(result.run.lead.contactFields['Потребность'], 'Есть активная потребность');
  assert.ok(
    result.effects.findIndex((e) => e.type === 'copySales') <
      result.effects.findIndex((e) => e.type === 'move'),
  );
  assert.equal(result.effects.filter((e) => e.type === 'copySales').length, 1);
});
test('Нецелевой допускает пустую форму, у активной потребности три обязательных поля', () => {
  const r = take(newRun().run, 85).run;
  assert.throws(() => take(r, 35, {}), /Телефон/);
  assert.equal(r.version, 2);
  const active = { ...qual };
  delete active['Должность подходит?'];
  assert.equal(take(r, 35, active).run.node, 20);
  assert.equal(take(r, 124).run.lead.stage, 'Отказ');
  assert.equal(
    take(r, 33, { ...qual, 'Должность подходит?': 'Не подходит' }).run.lead.fields[
      'Подробная причина отказа'
    ],
    'Не подходит по должности',
  );
});
test('Активная и отложенная потребность требуют разных полей', () => {
  const f = take(take(newRun().run, 85).run, 35, qual).run;
  assert.throws(() => take(f, 90), /Тип услуги/);
  assert.throws(() => take(f, 91), /Дедлайн/);
  const a = take(f, 90, { 'Тип услуги': 'Учебная услуга' });
  assert.equal(a.run.status, 'done');
  const d = take(f, 91, { 'Дедлайн задачи': later });
  assert.equal(d.run.node, 24);
  assert.ok(d.run.lead.tags.includes('Заинтересован'));
  assert.equal(d.run.task.due, later);
});
test('Не отвечает, переносы, предел первичного дозвона, продолжение и отказ', () => {
  let r = newRun().run;
  const deferred = take(r, 79).run;
  assert.equal(deferred.node, 11);
  assert.throws(() => take(deferred, 104), /Дедлайн/);
  assert.equal(take(deferred, 104, { 'Дедлайн задачи': later }).run.task.due, later);
  for (const n of [2, 3, 4]) {
    r = take(r, 38).run;
    assert.equal(r.node, 9);
    assert.equal(r.local['Попыток дозвона'], n);
  }
  r = take(r, 38).run;
  assert.equal(r.node, 122);
  assert.ok(r.lead.tags.includes('Не квалифицирован'));
  const completed = take(r, 118, {
    'Причина отказа.': 'Учебный отказ',
    'Подробная причина отказа': 'Учебная причина',
    'Целевой контакт': 'Нет',
  });
  assert.equal(completed.run.lead.stage, 'Отказ');
  assert.equal(take(r, 119).run.node, 9);
});
test('Некорректный контакт закрывает исходную сделку с причиной «Неверный номер»', () => {
  const r = take(newRun().run, 81).run;
  assert.equal(r.status, 'done');
  assert.equal(r.lead.fields['Причина отказа.'], 'Неверный номер');
});
test('Дедупликация команд, устаревшая версия, ожидание эффекта и повтор после потери ответа', async () => {
  const db = new Store();
  const run = db.begin(base(), primary, { now: mon });
  let attempted = 0;
  const broken = {
    apply: async () => {
      attempted++;
      throw Error('обрыв после отправки');
    },
  };
  await assert.rejects(db.drain(run.id, broken));
  await db.drain(run.id, broken);
  assert.equal(attempted, 1);
  assert.equal(db.pending(run.id).state, 'uncertain');
  assert.equal(db.details(run.id).choices.length, 0);
  const ok = new Store(),
    mock = new MockCRM(),
    r = ok.begin(base(), primary, { now: mon });
  await ok.drain(r.id, mock);
  const cmd = { version: 1, edgeId: edges(primary, r.node)[0].id, fields: {} };
  ok.submit(r.id, 'once', cmd, { now: mon });
  await Promise.all([ok.drain(r.id, mock), ok.drain(r.id, mock)]);
  assert.equal(ok.submit(r.id, 'once', cmd, { now: mon }).version, 2);
  assert.throws(() => ok.submit(r.id, 'again', cmd, { now: mon }), /изменилась/);
  assert.equal(ok.log(r.id).filter((f) => f.type === 'finishTask').length, 1);
});
test('Связи, варианты и обязательность каждой прочитанной формы', () => {
  let count = 0;
  for (const p of inventory.processes) {
    for (const [i, [from, to, label]] of p.edges.entries()) {
      assert.equal(selectEdge(p.id, from, i + 1).to, to);
      assert.equal(selectEdge(p.id, from, i + 1).label, label);
      count++;
    }
  }
  assert.equal(count, 6964);
  for (const [id, f] of Object.entries(profile.forms))
    for (const edge of edges(primary, +id)) {
      assert.ok(Object.hasOwn(f.outcomes, edge.label));
      const cur = { ...newRun().run, node: +id, status: 'form', task: null, local: {} };
      for (const missing of f.outcomes[edge.label]) {
        const fixture = Object.fromEntries(
          f.outcomes[edge.label]
            .filter((k) => k !== missing)
            .map((k) => [
              k,
              k === 'Дедлайн задачи' ? later : k === 'Должность подходит?' ? 'Подходит' : 'Учебное значение',
            ]),
        );
        assert.throws(
          () => answer(cur, { edgeId: edge.id, fields: fixture, version: cur.version }),
          /Заполните/,
        );
      }
    }
  assert.throws(
    () => start({ id: 'off', process: inventory.processes.find((p) => !p.enabled).id, lead: base() }),
    /выключен/,
  );
});
test('Синтетические маршруты покрывают все достижимые решения менеджера квалификации', () => {
  const report = exercise();
  const graph = processes.get(primary),
    seen = new Set(report.visited);
  const gaps = graph.edges.flatMap(([from, , label], i) =>
    ['Создать задачу', 'Расширенная форма'].includes(graph.nodes[from - 1][0]) && !seen.has(i + 1)
      ? [[from, label]]
      : [],
  );
  assert.deepEqual(gaps, []);
});
