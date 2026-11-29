import { edges, primary, processes, profileFor } from '../lib/catalog.mjs';
import { answer, inspectAction, start, wake } from '../lib/engine.mjs';
import assert from 'node:assert/strict';
import { exercise } from './exercise.mjs';

export function verifyRoutes() {
  const now = Date.UTC(2026, 0, 5, 9),
    due = '2026-02-03T09:00:00Z';
  const summary = exercise(),
    data = {};
  const get = (id) => (data[id] ??= { normal: new Set(), isolated: new Set(), ends: new Set() });
  const seed = (id, extra = {}) =>
    start({
      id: 'synthetic',
      process: id,
      lead: {
        id: 'example',
        responsible: 1,
        fields: { 'Дата и время задачи для переноса': due, 'Дата следующего контакта': due },
      },
      now,
      ...extra,
    }).run;
  const record = (run, mode = 'normal') => {
    const row = get(run.process);
    for (const id of run.route) row[mode].add(id);
    if (run.status === 'done') row.ends.add(run.node);
    return run;
  };
  const step = (run, e, fields = {}, at = now) =>
    answer(
      run,
      { edgeId: e.id, version: run.version, fields },
      { now: at, integrations: { waitResult: 'ok' } },
    ).run;
  const fixture = (key) => (key === 'Дедлайн задачи' ? due : 'Учебное значение');
  const traverse = (id) => {
    const queue = [seed(id)],
      seen = new Set();
    while (queue.length) {
      const run = record(queue.shift()),
        key = [run.node, run.local['Попыток дозвона']].join('/');
      if (seen.has(key) || !['task', 'form'].includes(run.status)) continue;
      seen.add(key);
      for (const e of edges(id, run.node)) {
        const required = profileFor(id).forms?.[run.node]?.outcomes[e.label] ?? [];
        queue.push(step(run, e, Object.fromEntries(required.map((k) => [k, fixture(k)]))));
      }
    }
  };
  for (const n of summary.visited) get(primary).normal.add(n);
  for (const n of summary.endings) get(primary).ends.add(n);
  traverse('P095');
  for (const states of [
    {},
    { 'Указать дату отложенного спроса': ['done'] },
    { 'Отложенный спрос': ['active'] },
    { 'Указать дату отложенного спроса': ['active'] },
  ]) {
    record(seed('P011', { processStates: states }));
  }
  for (const [id, node] of [
    [primary, 24],
    ['P095', 3],
  ]) {
    const root = seed(id),
      graph = processes.get(id),
      miss = edges(id, node).find((e) => e.label.includes('Не отвечает'));
    for (const tryNo of [2, 3, 4])
      for (const day of [0, 4, 5]) {
        // These two graphs start this follow-up counter at one and have no visible increment here.
        const sample = {
          ...structuredClone(root),
          node,
          status: 'task',
          task: { key: 'standalone-task' },
          route: [],
          local: { 'Попыток дозвона': tryNo },
        };
        record(step(sample, miss, {}, now + day * 86400000), 'isolated');
      }
    if (!graph.enabled) throw Error('Ожидается включённый образец');
  }
  for (const day of [0, 4, 5])
    for (const hour of [3, 10, 18])
      for (const text of ['', 'Текст учебной задачи']) {
        const at = Date.UTC(2026, 0, 5 + day, hour);
        const wait = record(seed('P013', { now: at, parameters: { 'Текст задачи': text } }));
        const task = record(wake(wait, { now: wait.wakeAt }).run);
        record(step(task, edges('P013', task.node)[0], {}, wait.wakeAt));
      }
  const hot = record(seed('P013', { parameters: { 'Скрипт инженеры': 'Учебное значение' } }));
  const wait = record(step(hot, edges('P013', hot.node)[0]));
  record(wake(wait, { now: wait.wakeAt }).run);
  for (const hasName of [false, true])
    for (const date of [null, due, new Date(now - 60000).toISOString()])
      for (const already of [false, true]) {
        const fields = {};
        if (hasName) fields['Название сделки.'] = 'Учебное название';
        if (date) fields['Дата следующего контакта'] = date;
        const r = record(
          seed('P008', {
            lead: {
              id: 'example',
              responsible: 1,
              fields,
              contactFields: { ИмяФамилия: 'Учебный контакт' },
            },
            processStates: already ? { 'Отложенный спрос': ['active'] } : {},
          }),
        );
        if (r.status === 'task')
          for (const e of edges('P008', r.node)) {
            const next = record(step(r, e));
            if (next.status === 'form')
              record(step(next, edges('P008', next.node)[0], { 'Дата следующего контакта': due }));
          }
      }
  const actions = {};
  for (const [id, p] of processes) {
    const rows = [];
    for (const [index, [kind, detail]] of p.nodes.entries()) {
      const delim = detail.indexOf(': '),
        value = detail.slice(delim + 2);
      const lead = {
        id: 1,
        stage: 'Учебный этап',
        pipeline: 'Учебная воронка',
        tags: detail.startsWith('Удалить') ? [value] : [],
      };
      const result = inspectAction(id, index + 1, lead, now);
      if (!result) continue;
      const { effect, edge } = result;
      assert.equal(edge.from, index + 1);
      assert.deepEqual(p.edges[edge.id - 1], [index + 1, edge.to, edge.label]);
      if (kind === 'Сменить статус') {
        assert.equal(effect.type, 'move');
        assert.equal(result.lead.pipeline, detail.slice(0, delim));
        assert.equal(result.lead.stage, value);
      } else if (kind === 'Изменить теги') {
        assert.equal(effect.type, 'tag');
        assert.equal(result.lead.tags.includes(value), detail.startsWith('Добавить:'));
      } else if (kind === 'Запустить подпроцесс') {
        assert.equal(effect.type, 'subprocess');
        assert.equal(effect.name, detail);
      } else {
        assert.equal(effect.type, 'statusLock');
        assert.equal(result.locked, detail === 'Запретить изменять статус');
      }
      rows.push(edge.id);
    }
    if (rows.length) actions[id] = rows;
  }
  const answers = {};
  for (const [id, p] of processes) {
    const verified = [];
    for (const [i, [from, , label]] of p.edges.entries()) {
      if (
        !p.enabled ||
        p.nodes[from - 1][0] !== 'Создать задачу' ||
        !label ||
        /задача просрочена|истекло время/i.test(label)
      )
        continue;
      const mock = {
        id: 'synthetic',
        process: id,
        lead: { id: 'synthetic', responsible: 1, fields: {}, contactFields: {}, tags: [] },
        node: from,
        task: { key: 'sample' },
        status: 'task',
        route: [],
        local: {},
        version: 1,
        sequence: 0,
        timeZone: 'Europe/Moscow',
        processStates: {},
      };
      const choice = answer(
        mock,
        { version: 1, edgeId: i + 1, fields: {} },
        { now, integrations: { waitResult: 'ok' } },
      );
      assert.equal(choice.run.route[0], i + 1);
      assert.equal(choice.effects[0].type, 'finishTask');
      assert.equal(choice.effects[0].result, label);
      verified.push(i + 1);
    }
    if (verified.length) answers[id] = verified;
  }
  return {
    states: summary.states,
    actions,
    answers,
    processes: Object.fromEntries(
      Object.entries(data).map(([id, v]) => [
        id,
        {
          normal: [...v.normal].sort((a, b) => a - b),
          isolated: [...v.isolated].filter((k) => !v.normal.has(k)).sort((a, b) => a - b),
          ends: [...v.ends].sort((a, b) => a - b),
        },
      ]),
    ),
  };
}
