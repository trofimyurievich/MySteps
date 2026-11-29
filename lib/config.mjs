import { readFileSync } from 'node:fs';
import { processes, profileFor, inventory } from './catalog.mjs';
import { scopeOf } from './engine.mjs';

export const version = '1.0.0';
export const supported = ['P008', 'P011', 'P013', 'P093', 'P095'];
export const template = JSON.parse(readFileSync(new URL('../bindings.example.json', import.meta.url)));
export const enabled = (cfg, id) => (cfg.enabledProcesses ?? supported).includes(id);
export const observers = (cfg) => cfg.users ?? cfg.testUsers ?? [];
export const admins = (cfg) => cfg.admins ?? cfg.testAdmins ?? [];
export const canonical = (s) =>
  String(s ?? '')
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase('ru');
const validId = (v) => Number.isSafeInteger(v) && v > 0;
const scopes = { Сделка: 'lead', Контакт: 'contact' };

export function requirements(cfg) {
  const selected = new Set(cfg.enabledProcesses ?? supported);
  if (selected.has('P093') || selected.has('P008')) selected.add('P013');
  const fields = { lead: new Set(), contact: new Set() },
    tasks = new Set(),
    stages = new Set();
  for (const id of selected) {
    const p = processes.get(id);
    if (!p || !supported.includes(id)) continue;
    const spec = profileFor(id);
    for (const [kind, title] of p.nodes) {
      if (kind === 'Создать задачу') tasks.add(title);
      if (kind === 'Сменить статус') stages.add(title);
    }
    for (const rule of Object.values(spec.rules ?? {})) {
      for (const op of rule.set ?? []) {
        if (scopes[op.scope] && !['Название сделки', 'Бюджет'].includes(op.field))
          fields[scopes[op.scope]].add(op.field);
        for (const ref of op.masks ?? []) {
          const match = /^(Сделка|Контакт)\.(.+)$/.exec(ref);
          if (match && !['Ответственный', 'Название сделки', 'Бюджет'].includes(match[2]))
            fields[scopes[match[1]]].add(match[2]);
        }
      }
    }
    for (const f of Object.values(spec.forms ?? {}))
      for (const label of f.fields) {
        const scope = scopeOf({ process: id, formScopes: cfg.formScopes?.[id] }, label);
        if (scope === 'local') continue;
        if (scope === 'lead' || scope === 'contact') fields[scope].add(label);
        else for (const s of ['lead', 'contact']) if (template.fields[s][label]) fields[s].add(label);
      }
  }
  if (selected.has('P013')) fields.lead.add('Дата следующего контакта');
  if (selected.has('P093')) {
    fields.lead.add('Дата и время задачи для переноса');
    stages.add('✅ Квалификация инженеров 2.0: Ответственный назначен');
    stages.add('✅ Квалификация инженеров 2.0: Новые резюме');
  }
  if (selected.has('P008') || selected.has('P011')) stages.add('⏰ Отложенный спрос: Целевой контакт');
  if (selected.has('P093') || selected.has('P095')) stages.add('Sales: ' + (cfg.salesCopyStage || ''));
  const names = new Set([...selected].map((id) => processes.get(id)?.name));
  for (const pipe of inventory.pipelines)
    for (const stage of pipe.stages) {
      if (
        stage.rules.some(
          (rule) =>
            !rule.filters.length &&
            ['Запустить', 'Остановить'].some((verb) =>
              [...names].some((name) => rule.action === 'Sensei: ' + verb + ' ' + name),
            ),
        )
      ) {
        const entry = pipe.name + ': ' + stage.name;
        if (![...stages].some((x) => canonical(x) === canonical(entry))) stages.add(entry);
      }
    }
  return { fields, tasks, stages };
}

export function configIssues(cfg) {
  const issues = [];
  try {
    const u = new URL(cfg.serviceOrigin);
    if (u.protocol !== 'https:' || u.origin !== cfg.serviceOrigin) throw Error();
  } catch {
    issues.push('Укажите публичный HTTPS-адрес сервера без пути или завершающей косой черты.');
  }
  if (
    cfg.waitSeconds !== undefined &&
    (!Number.isInteger(cfg.waitSeconds) || cfg.waitSeconds < 1 || cfg.waitSeconds > 60)
  )
    issues.push('Выберите ожидание от 1 до 60 секунд.');
  if (!['production', 'sandbox'].includes(cfg.environment))
    issues.push('Укажите среду production или sandbox.');
  if (!/^https:\/\/[a-z0-9-]+\.amocrm\.ru$/.test(cfg.origin ?? ''))
    issues.push('Проверьте HTTPS-домен аккаунта amoCRM.');
  if (!validId(cfg.accountId)) issues.push('Требуется числовой ID аккаунта.');
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(cfg.clientId ?? ''))
    issues.push('Требуется UUID приватной интеграции.');
  if (!Array.isArray(observers(cfg)) || !observers(cfg).length || observers(cfg).some((x) => !validId(x)))
    issues.push('Укажите хотя бы одного пользователя числовым ID.');
  if (!Array.isArray(admins(cfg)) || admins(cfg).some((x) => !observers(cfg).includes(x)))
    issues.push('Администратор должен входить в список разрешённых пользователей.');
  if (
    !Array.isArray(cfg.enabledProcesses) ||
    !cfg.enabledProcesses.length ||
    cfg.enabledProcesses.some((x) => !supported.includes(x))
  )
    issues.push('Выберите исполняемые процессы 1.0.');
  if (cfg.environment === 'production' && cfg.emulate?.length)
    issues.push('Рабочий режим требует настоящих обработчиков.');
  for (const rule of cfg.manualStarts ?? []) {
    if (
      !cfg.enabledProcesses?.includes(rule.process) ||
      !cfg.stages?.some((s) => s.pipeline === rule.pipeline && canonical(s.stage) === canonical(rule.stage))
    )
      issues.push('Для ручного запуска укажите включённый процесс и привязанный этап.');
  }
  if (!Array.isArray(cfg.stages) || !cfg.fields?.lead || !cfg.fields?.contact || !cfg.taskTypes)
    return [...issues, 'Запустите сопоставление справочников.'];
  const need = requirements(cfg);
  for (const scope of ['lead', 'contact'])
    for (const name of need.fields[scope])
      if (!validId(cfg.fields[scope][name]?.id))
        issues.push('Поле ' + (scope === 'lead' ? 'сделки' : 'контакта') + ' «' + name + '».');
  for (const t of need.tasks) if (!validId(cfg.taskTypes[t])) issues.push('Тип задачи «' + t + '».');
  for (const name of need.stages) {
    const at = name.indexOf(': '),
      a = name.slice(0, at),
      b = name.slice(at + 2);
    const matches = cfg.stages.filter(
      (s) =>
        canonical(s.pipeline) === canonical(a) &&
        canonical(s.stage) === canonical(b) &&
        validId(s.stageId) &&
        validId(s.pipelineId),
    );
    if (matches.length !== 1) issues.push('Этап «' + name + '».');
  }
  const stageIds = new Set();
  for (const s of cfg.stages) {
    if (!validId(s.pipelineId) || !validId(s.stageId)) continue;
    const key = s.pipelineId + '/' + s.stageId;
    if (stageIds.has(key)) issues.push('Повтор привязки этапа ' + key + '.');
    stageIds.add(key);
  }
  if (cfg.enabledProcesses?.includes('P008') && !cfg.deferred?.handler)
    issues.push('Укажите HTTPS-обработчик передачи по отложенному спросу либо выключите P008.');
  if (cfg.deferred?.handler) {
    try {
      const u = new URL(cfg.deferred.handler);
      if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.search) throw Error();
    } catch {
      issues.push('Обработчик отложенного спроса требует HTTPS-адрес без секрета в ссылке.');
    }
  }
  if (cfg.waitHandler) {
    try {
      const u = new URL(cfg.waitHandler);
      if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.search) throw Error();
    } catch {
      issues.push('Для сервиса ожидания укажите HTTPS-адрес без секретов.');
    }
  }
  try {
    new Intl.DateTimeFormat('ru', { timeZone: cfg.timeZone }).format(0);
  } catch {
    issues.push('Неизвестный часовой пояс.');
  }
  return issues;
}

export function newConfig({ origin, clientId, users, accountId, salesCopyStage }) {
  return {
    environment: 'production',
    origin,
    accountId,
    clientId,
    users,
    admins: [],
    timeZone: 'Europe/Moscow',
    enabledProcesses: ['P093', 'P013'],
    salesCopyStage,
    stages: [],
    fields: { lead: {}, contact: {} },
    taskTypes: {},
    formScopes: structuredClone(template.formScopes),
    waitSeconds: 5,
  };
}
