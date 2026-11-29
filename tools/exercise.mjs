import { edges, primary, profile, processes } from '../lib/catalog.mjs';
import { answer, start } from '../lib/engine.mjs';

// Explore real entry points and manager outcomes. Only external responses, time and form inputs are fixtures.
export function exercise() {
  const visited = new Set(),
    endings = new Set(),
    states = new Set(),
    queue = [];
  const mon = Date.UTC(2026, 0, 5, 9),
    due = '2026-05-01T09:00:00.000Z';
  function enqueue(run, offset, wait) {
    for (const e of run.route) visited.add(e);
    if (run.status === 'done') {
      endings.add(run.node);
      return;
    }
    if (!['task', 'form'].includes(run.status))
      throw Error('Незавершённый тестовый маршрут в узле ' + run.node + ': ' + run.reason);
    const tries = Math.min(6, Number(run.local['Попыток дозвона'] || 0));
    const key = [
      run.node,
      tries,
      offset,
      wait,
      run.local['Должность подходит?'],
      !!run.local['Примечание'],
      !!run.local['Дедлайн задачи'],
    ].join('/');
    if (states.has(key)) return;
    states.add(key);
    queue.push([run, offset, wait]);
  }
  for (let d = 0; d < 7; d++)
    for (const wait of ['ok', 'Нет ответа'])
      for (const preset of [false, true]) {
        const lead = {
          id: 'synthetic',
          responsible: 'Сотрудник стенда',
          fields: preset ? { 'Дата и время задачи для переноса': due } : {},
        };
        enqueue(
          start({
            id: 's',
            process: primary,
            lead,
            now: mon + d * 86400000,
            integrations: { waitResult: wait },
          }).run,
          d,
          wait,
        );
      }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const [r, d, wait] = queue[cursor];
    const form = profile.forms[r.node];
    for (const e of edges(primary, r.node)) {
      const req = form?.outcomes[e.label] || [];
      const variants =
        form?.fields.includes('Должность подходит?') || form?.fields.includes('Примечание')
          ? [false, true]
          : [false];
      for (const variant of variants) {
        const fields = {};
        for (const k of req)
          fields[k] =
            k === 'Дедлайн задачи'
              ? due
              : k === 'Должность подходит?'
                ? variant
                  ? 'Не подходит'
                  : 'Подходит'
                : 'Учебное значение';
        if (form?.fields.includes('Примечание') && variant) fields['Примечание'] = 'Учебная заметка';
        const result = answer(
          r,
          { version: r.version, edgeId: e.id, fields },
          { now: mon + d * 86400000, integrations: { waitResult: wait } },
        );
        enqueue(result.run, d, wait);
      }
    }
  }
  return {
    process: primary,
    visited: [...visited].sort((a, b) => a - b),
    states: states.size,
    endings: [...endings].sort((a, b) => a - b),
    total: processes.get(primary).edges.length,
  };
}
