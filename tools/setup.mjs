import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { AmoCRM } from '../lib/amo.mjs';
import { configIssues, newConfig, version } from '../lib/config.mjs';
import { metadata, mapMetadata, validateRemote } from '../lib/discovery.mjs';

const env = process.env;
const {
  positionals: [action],
  values,
} = parseArgs({ allowPositionals: true, options: { apply: { type: 'boolean' } } });
const filename = path.resolve(env.MYSTEPS_BINDINGS || 'bindings.local.json');
function writeConfig(data) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const tmp = filename + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filename);
}
function stored() {
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}
function fromEnv() {
  const users = (env.MYSTEPS_USERS || '')
    .split(',')
    .filter((v) => v.trim())
    .map(Number);
  const cfg = newConfig({
    origin: env.MYSTEPS_AMO_ORIGIN,
    accountId: Number(env.MYSTEPS_ACCOUNT_ID) || 1,
    users,
    clientId: env.MYSTEPS_CLIENT_ID,
    salesCopyStage: env.MYSTEPS_SALES_STAGE || '',
  });
  cfg.serviceOrigin = 'https://' + env.MYSTEPS_DOMAIN;
  cfg.enabledProcesses = (env.MYSTEPS_PROCESSES || 'P093,P013').split(',').map((v) => v.trim());
  return cfg;
}
async function main() {
  if (action === 'prepare') {
    const target = path.resolve('.env');
    const sample = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
    fs.writeFileSync(
      target,
      sample.replace('MYSTEPS_HOOK_KEY=', 'MYSTEPS_HOOK_KEY=' + randomBytes(32).toString('hex')),
      { flag: 'wx', mode: 0o600 },
    );
    console.log('Файл .env создан. Заполните его на сервере.');
    return;
  }
  if (action === 'users') {
    const config = fs.existsSync(filename) ? stored() : fromEnv();
    const api = new AmoCRM(config, env.MYSTEPS_AMO_TOKEN);
    const account = await api.request('GET', 'account');
    console.log('ID владельца доступа: ' + account.current_user_id);
    const lookup = env.MYSTEPS_USER_LOOKUP?.trim().toLocaleLowerCase('ru');
    const ids = [];
    for (let page = 1; page <= 1000; page++) {
      const data = await api.request('GET', 'users?limit=250&page=' + page),
        rows = data._embedded?.users ?? [];
      for (const user of rows)
        if (!lookup || [user.name, user.email].some((v) => v?.toLocaleLowerCase('ru') === lookup))
          ids.push(user.id);
      if (!data._links?.next?.href || !rows.length) break;
    }
    console.log('ID пользователей: ' + (ids.join(', ') || 'совпадений нет'));
    return;
  }
  if (!['configure', 'check', 'subscribe', 'unsubscribe'].includes(action))
    throw Error('Команды: prepare | users | configure | check | subscribe --apply | unsubscribe --apply');
  const exists = fs.existsSync(filename);
  const cfg = action === 'configure' && !exists ? fromEnv() : stored();
  const api = new AmoCRM(cfg, env.MYSTEPS_AMO_TOKEN);
  if (action === 'configure') {
    const meta = await metadata(api);
    if (!exists && !env.MYSTEPS_ACCOUNT_ID) cfg.accountId = meta.account;
    const { config, issues } = mapMetadata(cfg, meta);
    writeConfig(config);
    const all = [...new Set([...issues, ...configIssues(config)])];
    if (all.length)
      throw Error('Черновик привязок сохранён. Уточните в bindings.local.json:\n• ' + all.join('\n• '));
    console.log('Привязки готовы. Выполните check.');
    return;
  }
  if (action === 'unsubscribe' && values.apply) {
    subscriptionConfig(cfg);
    cfg.mode = 'live';
    await api.request('DELETE', 'webhooks', { destination: destination(cfg) });
    console.log('Подписка MySteps отключена.');
    return;
  }
  await validateRemote(cfg, api);
  subscriptionConfig(cfg);
  if (action === 'check') {
    console.log(
      'MySteps ' +
        version +
        ' · проверка пройдена\nАккаунт и справочники совпали. Режим: ' +
        (env.MYSTEPS_MODE || 'observe') +
        '.',
    );
    return;
  }
  if (!values.apply) throw Error('Для изменения подписки добавьте --apply.');
  cfg.mode = 'live';
  await api.request('POST', 'webhooks', {
    destination: destination(cfg),
    settings: ['add_lead', 'status_lead'],
  });
  console.log('Подписка MySteps подключена. Режим обработки выбирается отдельно.');
}
function destination(cfg) {
  return cfg.serviceOrigin + '/hooks/' + env.MYSTEPS_HOOK_KEY;
}
function subscriptionConfig(cfg) {
  if (!env.MYSTEPS_CLIENT_SECRET || !/^[A-Za-z0-9_-]{24,}$/.test(env.MYSTEPS_HOOK_KEY || ''))
    throw Error('Проверьте секрет интеграции и случайный ключ вебхука в .env.');
  if (!['observe', 'live'].includes(env.MYSTEPS_MODE || 'observe'))
    throw Error('Укажите режим observe или live.');
  if (cfg.enabledProcesses.includes('P008') && !env.MYSTEPS_DEFERRED_TOKEN)
    throw Error('Для P008 нужен ключ получателя.');
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
