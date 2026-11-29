import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { answer, start, view, wake, integrationResult } from './engine.mjs';
import { processes } from './catalog.mjs';

export class Store {
  constructor(filename = ':memory:') {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, entity TEXT NOT NULL, process TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS entity_process ON runs(entity,process);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, run TEXT NOT NULL, command TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS effects (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, run TEXT NOT NULL, data TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', result TEXT);
      CREATE TABLE IF NOT EXISTS external_processes (operation TEXT PRIMARY KEY, entity TEXT, name TEXT, state TEXT);
    `);
    // A previous process may have stopped after an external write and before its receipt.
    this.db.exec("UPDATE effects SET state='uncertain' WHERE state='sending'");
    this.db.exec(
      "UPDATE effects SET state='queued' WHERE state='uncertain' AND json_extract(data,'$.type')='externalWait'",
    );
  }
  transaction(fn) {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  get(id) {
    const row = this.db.prepare('SELECT data FROM runs WHERE id=?').get(id);
    return row ? JSON.parse(row.data) : null;
  }
  latest(entity, process) {
    const row = this.db
      .prepare('SELECT id FROM runs WHERE entity=? AND process=? ORDER BY rowid DESC LIMIT 1')
      .get(String(entity), process);
    return row ? this.get(row.id) : null;
  }
  save({ run, effects }) {
    this.db
      .prepare(
        'INSERT INTO runs(id,entity,process,data) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(run.id, String(run.lead.id), run.process, JSON.stringify(run));
    const insert = this.db.prepare('INSERT INTO effects(id,run,data) VALUES(?,?,?)');
    for (const e of effects) insert.run(e.id, run.id, JSON.stringify(e));
    return run;
  }
  begin(lead, process, options = {}) {
    return this.transaction(() => {
      const prev = this.latest(lead.id, process);
      if (prev && !['stopped', 'done'].includes(prev.status)) return prev;
      return this.save(
        start({ id: randomUUID(), process, lead, processStates: this.statesFor(lead.id), ...options }),
      );
    });
  }
  statesFor(entity, exclude = '') {
    const states = {};
    const other = this.db
      .prepare('SELECT data FROM runs WHERE entity=? AND id!=?')
      .all(String(entity), exclude);
    for (const row of other) {
      const old = JSON.parse(row.data),
        name = processes.get(old.process).name;
      if (old.status === 'stopped') continue;
      const state = old.status === 'done' ? 'done' : 'active';
      if (!states[name]) states[name] = [];
      if (!states[name].includes(state)) states[name].push(state);
    }
    for (const row of this.db
      .prepare('SELECT name,state FROM external_processes WHERE entity=?')
      .all(String(entity))) {
      if (row.state === 'stopped') continue;
      const list = (states[row.name] ??= []);
      if (!list.includes(row.state)) list.push(row.state);
    }
    return states;
  }
  submit(id, key, cmd, options) {
    if (typeof key !== 'string' || !key || key.length > 160) throw new Error('Нужен ключ операции');
    return this.transaction(() => {
      const run = this.get(id);
      if (!run) throw new Error('Сценарий не найден');
      const digest = JSON.stringify([
        cmd.version,
        cmd.edgeId,
        Object.entries(cmd.fields || {}).sort(([a], [b]) => a.localeCompare(b)),
      ]);
      const old = this.db.prepare('SELECT * FROM receipts WHERE id=?').get(key);
      if (old) {
        if (old.run !== id || old.command !== digest) throw new Error('Ключ операции уже занят');
        return run;
      }
      if (this.pending(id)) throw new Error('Предыдущая операция ожидает подтверждения');
      run.processStates = this.statesFor(run.lead.id, run.id);
      const next = this.save(answer(run, cmd, options));
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(key, id, digest);
      return next;
    });
  }
  pending(id) {
    return this.db
      .prepare("SELECT * FROM effects WHERE run=? AND state!='done' ORDER BY seq LIMIT 1")
      .get(id);
  }
  details(id) {
    const run = this.get(id),
      pending = this.pending(id);
    if (!run) return null;
    const v = view(run);
    if (pending) {
      v.status = 'delivery';
      v.choices = [];
      v.reason =
        pending.state === 'uncertain'
          ? 'Исход записи не подтверждён. Сверьте эффект с CRM.'
          : 'Ожидается подтверждение интеграции';
    }
    return v;
  }
  due(now, options = {}) {
    return this.transaction(() => {
      const ready = this.db
        .prepare(
          "SELECT data FROM runs WHERE json_extract(data,'$.status')='waiting' AND json_extract(data,'$.wakeAt')<=?",
        )
        .all(now);
      const ids = [];
      for (const row of ready) {
        const run = JSON.parse(row.data);
        if (!this.pending(run.id)) {
          run.processStates = this.statesFor(run.lead.id, run.id);
          this.save(wake(run, { ...options, now }));
          ids.push(run.id);
        }
      }
      return ids;
    });
  }
  async drain(id, adapter, options = {}) {
    while (true) {
      const row = this.transaction(() => {
        const item = this.pending(id);
        if (!item || item.state !== 'queued') return null;
        this.db.prepare("UPDATE effects SET state='sending' WHERE seq=?").run(item.seq);
        return item;
      });
      if (!row) return;
      const fx = JSON.parse(row.data),
        run = this.get(id);
      try {
        const lookup = (key) => {
          const item = this.db
            .prepare("SELECT result FROM effects WHERE id=? AND run=? AND state='done'")
            .get(key, id);
          return item ? JSON.parse(item.result) : null;
        };
        let result;
        if (fx.type === 'subprocess' && fx.name === 'Контроль заполнения формы') {
          const child = this.begin(run.lead, 'P013', { ...options, parameters: run.local });
          result = { child: child.id, process: child.process };
          if (this.pending(child.id)) await this.drain(child.id, adapter, options);
        } else if (fx.type === 'stopFormControl') {
          this.stop(run.lead.id, 'P013');
          result = { stopped: 'P013', scope: 'MySteps' };
        } else {
          result = await adapter.apply(fx, run, lookup);
        }
        this.transaction(() => {
          this.db
            .prepare("UPDATE effects SET state='done',result=? WHERE seq=?")
            .run(JSON.stringify(result ?? {}), row.seq);
          if (fx.type === 'subprocess' && result?.received)
            this.db
              .prepare('INSERT OR IGNORE INTO external_processes VALUES(?,?,?,?)')
              .run(fx.id, String(run.lead.id), fx.name, 'active');
          const current = this.get(id);
          if (fx.type === 'externalWait' && current.status === 'integration')
            this.save(integrationResult(current, result.outcome, options));
        });
      } catch (e) {
        this.db
          .prepare('UPDATE effects SET state=? WHERE seq=?')
          .run(e.beforeWrite ? 'queued' : 'uncertain', row.seq);
        throw e;
      }
    }
  }
  stop(entity, process) {
    return this.transaction(() => {
      const runs = this.db.prepare('SELECT data FROM runs WHERE entity=?').all(String(entity));
      for (const { data } of runs) {
        const run = JSON.parse(data);
        if ((!process || run.process === process) && !['done', 'stopped'].includes(run.status)) {
          run.status = 'stopped';
          run.version++;
          run.locked = false;
          run.task = null;
          this.save({ run, effects: [] });
          this.db
            .prepare(
              "UPDATE effects SET state='done',result='{\"cancelled\":true}' WHERE run=? AND state='queued'",
            )
            .run(run.id);
        }
      }
    });
  }
  log(id) {
    return this.db
      .prepare('SELECT data,state,result FROM effects WHERE run=? ORDER BY seq')
      .all(id)
      .map((r) => ({
        ...JSON.parse(r.data),
        state: r.state,
        result: r.result ? JSON.parse(r.result) : null,
      }));
  }
}

export class MockCRM {
  async apply(fx, run, lookup) {
    if (fx.type === 'finishTask' && !lookup(fx.taskKey)?.task) throw new Error('Нет созданной задачи');
    if (fx.type === 'createTask') return { task: 'test-task/' + fx.id, due: fx.due };
    if (fx.type === 'copySales')
      return { copy: 'test-sales/' + fx.id, source: run.lead.id, pipeline: 'Sales' };
    if (
      [
        'externalJournal',
        'subprocess',
        'stopFormControl',
        'externalWait',
        'advisor',
        'statusLock',
      ].includes(fx.type)
    )
      return { mode: 'имитация', effect: fx.type };
    return { applied: true };
  }
}
