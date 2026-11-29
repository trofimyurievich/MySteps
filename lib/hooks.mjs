import { inventory } from './catalog.mjs';
import { rulesAt } from './amo.mjs';
import { enabled, observers } from './config.mjs';

export function eventReader(store, adapter, config, options) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS inbox (
    key TEXT PRIMARY KEY, entity TEXT, stage INTEGER, pipeline INTEGER, kind TEXT, stamp TEXT,
    attempts INTEGER DEFAULT 0, available INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS hook_events (key TEXT PRIMARY KEY, entity TEXT, operation TEXT);`);
  let running;
  function enqueue(data) {
    const add = db.prepare(
      'INSERT OR IGNORE INTO inbox(key,entity,stage,pipeline,kind,stamp) VALUES(?,?,?,?,?,?)',
    );
    store.transaction(() => {
      for (const key of data.keys()) {
        const m = /^(leads\[(add|status)\]\[\d+\])\[id\]$/.exec(key);
        if (!m) continue;
        const get = (k) => data.get(m[1] + '[' + k + ']');
        const entity = get('id'),
          stage = Number(get('status_id')),
          pipeline = Number(get('pipeline_id'));
        const stamp = get('updated_at') || get('last_modified') || get('created_at') || get('date_create');
        if (
          !/^\d{1,18}$/.test(entity ?? '') ||
          !/^\d{1,16}$/.test(stamp ?? '') ||
          !Number.isSafeInteger(stage) ||
          stage <= 0
        )
          continue;
        add.run([entity, pipeline, stage, m[2], stamp].join('/'), entity, stage, pipeline, m[2], stamp);
      }
    });
  }
  async function processEvent(row) {
    if (
      !config.stages.some(
        (s) => s.stageId === row.stage && (!row.pipeline || s.pipelineId === row.pipeline),
      )
    )
      return [];
    const lead = await adapter.readLead(row.entity);
    if (!observers(config).includes(lead.responsible)) return [];
    const b = config.stages.find((s) => s.pipeline === lead.pipeline && s.stage === lead.stage);
    if (!b || b.stageId !== row.stage || (row.pipeline && b.pipelineId !== row.pipeline)) return [];
    const ids = [];
    store.transaction(() => {
      for (const rule of rulesAt(b.ref, b.stage)) {
        const when = [
          'После перехода или создания в этапе',
          row.kind === 'add' ? 'После создания в этапе' : 'После перехода в этап',
        ];
        if (rule.filters.length || !when.includes(rule.when)) continue;
        const m = /^Sensei: (Запустить|Остановить) (.+)$/.exec(rule.action);
        if (!m) continue;
        const matches = inventory.processes.filter((p) => p.enabled && p.name === m[2]);
        const proc = matches.length === 1 ? matches[0] : null;
        const key = [row.entity, b.pipelineId, row.stage, row.stamp, rule.action].join('/');
        if (db.prepare('SELECT 1 FROM hook_events WHERE key=?').get(key)) continue;
        let id = '';
        if (m[1] === 'Остановить' && (proc || m[2] === 'Все процессы')) store.stop(lead.id, proc?.id);
        if (m[1] === 'Запустить' && proc && enabled(config, proc.id))
          id = store.begin(lead, proc.id, options()).id;
        db.prepare('INSERT INTO hook_events VALUES(?,?,?)').run(key, row.entity, id);
        if (id) ids.push(id);
      }
    });
    return ids;
  }
  async function cycle(deliver) {
    for (const row of db
      .prepare('SELECT * FROM inbox WHERE available<=? ORDER BY rowid LIMIT 25')
      .all(Date.now())) {
      try {
        const ids = await processEvent(row);
        db.prepare('DELETE FROM inbox WHERE key=?').run(row.key);
        for (const id of ids) await deliver(id);
      } catch {
        const delay = Math.min(300000, 2000 * 2 ** Math.min(8, row.attempts));
        db.prepare('UPDATE inbox SET attempts=attempts+1,available=? WHERE key=?').run(
          Date.now() + delay,
          row.key,
        );
      }
    }
  }
  return {
    enqueue,
    poll(deliver) {
      if (!running)
        running = cycle(deliver).finally(() => {
          running = undefined;
        });
      return running;
    },
  };
}
