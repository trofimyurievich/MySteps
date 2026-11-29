import path from 'node:path';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// Run with the service stopped and a backup. This tool never calls amoCRM.
function main() {
  const [action, id, arg] = process.argv.slice(2);
  const cfg = JSON.parse(fs.readFileSync(process.env.MYSTEPS_BINDINGS || 'bindings.local.json', 'utf8'));
  const filename = path.join(
    process.env.MYSTEPS_STATE || '.state',
    cfg.environment + '-' + cfg.accountId + '.sqlite',
  );
  if (!fs.existsSync(filename)) throw Error('База процессов не найдена.');
  const db = new DatabaseSync(filename);
  try {
    if (action === 'list') {
      const rows = db
        .prepare(
          "SELECT id,run,state,json_extract(data,'$.type') AS type FROM effects WHERE state IN ('uncertain','sending','queued') ORDER BY seq",
        )
        .all();
      console.table(rows);
      return;
    }
    const row = db
      .prepare("SELECT data FROM effects WHERE id=? AND state IN ('uncertain','sending')")
      .get(id || '');
    if (!row) throw Error('Требуется идентификатор неподтверждённой операции.');
    const fx = JSON.parse(row.data);
    if (fx.type === 'externalWait') throw Error('Сервис возобновит ожидание самостоятельно при старте.');
    if (action === 'confirmed') {
      const key = { createTask: 'task', copySales: 'copy' }[fx.type],
        result = { verified: true };
      if (key) {
        const n = Number(arg);
        if (!Number.isSafeInteger(n) || n <= 0)
          throw Error('Требуется найденный в CRM ID задачи или копии.');
        result[key] = n;
      }
      db.prepare("UPDATE effects SET state='done',result=? WHERE id=?").run(JSON.stringify(result), id);
    } else if (action === 'absent' && arg === '--verified') {
      db.prepare("UPDATE effects SET state='queued',result=NULL WHERE id=?").run(id);
    } else throw Error('Команды: list | confirmed ID [ID_объекта_CRM] | absent ID --verified');
    console.log('Результат сверки записан.');
  } finally {
    db.close();
  }
}
try {
  main();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
