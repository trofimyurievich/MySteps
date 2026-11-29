import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { template } from '../lib/config.mjs';

test(
  'Установка по инструкции проходит от пустой папки до запущенного сервера в режиме наблюдения',
  { timeout: 30000 },
  async () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'mysteps-install-')),
      root = fileURLToPath(new URL('../', import.meta.url));
    const cfgPath = path.join(temp, 'bindings.local.json');
    const env = {
      ...process.env,
      MYSTEPS_DOMAIN: 'steps.example.org',
      MYSTEPS_AMO_ORIGIN: template.origin,
      MYSTEPS_ACCOUNT_ID: '',
      MYSTEPS_USERS: '2001',
      MYSTEPS_CLIENT_ID: template.clientId,
      MYSTEPS_CLIENT_SECRET: randomBytes(24).toString('hex'),
      MYSTEPS_AMO_TOKEN: 'synthetic',
      MYSTEPS_HOOK_KEY: randomBytes(24).toString('hex'),
      MYSTEPS_SALES_STAGE: template.salesCopyStage,
      MYSTEPS_BINDINGS: cfgPath,
      MYSTEPS_MODE: 'observe',
      MYSTEPS_STATE: temp,
      MYSTEPS_HOST: '127.0.0.1',
      MYSTEPS_USER_LOOKUP: '',
      MYSTEPS_PROCESSES: 'P093,P013',
      PORT: '0',
    };
    const fixture = new URL('./fixtures/platform.mjs', import.meta.url).href;
    const common = ['--import', fixture];
    const cli = (...args) =>
      spawnSync(process.execPath, [...common, path.join(root, 'tools/setup.mjs'), ...args], {
        cwd: temp,
        env,
        encoding: 'utf8',
      });
    let child;
    try {
      assert.equal(cli('prepare').status, 0);
      assert.notEqual(cli('prepare').status, 0);
      assert.match(cli('users').stdout, /2001/);
      const configure = cli('configure');
      assert.equal(configure.status, 0, configure.stderr);
      assert.equal(JSON.parse(readFileSync(cfgPath)).accountId, template.accountId);
      const check = cli('check');
      assert.equal(check.status, 0, check.stderr);
      assert.match(check.stdout, /проверка пройдена/);
      assert.notEqual(cli('subscribe').status, 0);
      assert.equal(cli('subscribe', '--apply').status, 0);
      assert.equal(cli('unsubscribe', '--apply').status, 0);
      child = spawn(process.execPath, [...common, path.join(root, 'server.mjs')], {
        cwd: temp,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const port = await new Promise((resolve, reject) => {
        child.stdout.on('data', (s) => {
          const m = /порт (\d+)/.exec(String(s));
          if (m) resolve(m[1]);
        });
        child.once('error', reject);
        child.once('exit', (code) => reject(Error('Сервер завершился: ' + code)));
      });
      const local = 'http://127.0.0.1:' + port;
      assert.deepEqual(await (await fetch(local + '/healthz')).json(), {
        service: 'MySteps',
        version: '1.0.0',
        mode: 'observe',
      });
      assert.match(await (await fetch(local + '/connect')).text(), /Режим наблюдения/);
    } finally {
      if (child && child.exitCode === null) {
        const stopped = once(child, 'exit');
        child.kill();
        await stopped;
      }
      rmSync(temp, { recursive: true, force: true });
    }
  },
);
