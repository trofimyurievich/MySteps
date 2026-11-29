import { edges, processes, profileFor, primary, selectEdge } from './catalog.mjs';

const DAY = 86400000;
const localScope = 'Локальные параметр';
const present = (value) => value !== undefined && value !== null && String(value).trim() !== '';
const weekdays = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];
const fieldHomes = {
  'Дедлайн задачи': 'local',
  'Как обращаемся к соискателю?': 'local',
  'Должность подходит?': 'local',
  'Почему не хочет сотрудничать?': 'local',
  Примечание: 'local',
  Должность: 'contact',
  'Интересен аутсорсинг': 'contact',
  Телефон: 'contact',
  Email: 'contact',
};

export function scopeOf(run, field) {
  const explicit = run.formScopes?.[field];
  if (['local', 'contact', 'lead'].includes(explicit)) return explicit;
  return (
    profileFor(run.process).fieldHomes?.[field] ??
    (run.process === primary ? (fieldHomes[field] ?? 'lead') : 'local')
  );
}
function values(run, scope) {
  return scope === 'local' ? run.local : run.lead[scope === 'contact' ? 'contactFields' : 'fields'];
}
function emit(run, effects, type, data = {}) {
  const e = { id: run.id + '/' + ++run.sequence, type, node: run.node, ...data };
  effects.push(e);
  return e;
}
function write(run, effects, scope, field, value) {
  values(run, scope)[field] = value;
  if (scope !== 'local') emit(run, effects, 'field', { scope, field, value });
}
function choose(run, edge) {
  run.route.push(edge.id);
  run.node = edge.to;
}
function dayNumber(now, timeZone) {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(
    new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(now),
  );
}
function reference(run, key, now) {
  if (key === 'Дата Время') return new Date(now).toISOString();
  if (key === 'Пусто') return '';
  if (key === 'Сделка.Ответственный') return run.lead.responsible;
  const dot = key.indexOf('.');
  const scope = { Сделка: 'lead', Контакт: 'contact', Параметр: 'local' }[key.slice(0, dot)];
  return scope ? (values(run, scope)[key.slice(dot + 1)] ?? '') : undefined;
}
function assignment(run, row, now) {
  if (row.value === 'Значение скрыто') throw new Error('Значение параметра требует привязки');
  const delta = row.value.match(/^Дата Время\s*\+(\d+)(h|m)?$/);
  if (delta)
    return new Date(now + Number(delta[1]) * ({ h: 3600000, m: 60000 }[delta[2]] ?? DAY)).toISOString();
  if (row.value === 'Дата Время +1month') {
    const t = new Date(now),
      day = t.getUTCDate();
    t.setUTCDate(1);
    t.setUTCMonth(t.getUTCMonth() + 1);
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(day, last));
    return t.toISOString();
  }
  if (row.value.startsWith('Дата.Сегодня ')) {
    const { midnight } = localClock(now, run.timeZone);
    return new Date(midnight + (row.value.includes('+1+') ? DAY : 0) + 10 * 3600000).toISOString();
  }
  if (row.value === 'Параметр.Попыток дозвона +1') return Number(run.local['Попыток дозвона'] || 0) + 1;
  if (row.field === 'Попыток дозвона' && /^\d+$/.test(row.value)) return Number(row.value);
  let expr = row.value;
  for (const mask of [...row.masks].sort((a, b) => b.length - a.length)) {
    const value = reference(run, mask, now);
    if (value === undefined) throw new Error('Не привязано значение ' + mask);
    expr = expr.replaceAll(mask, String(value));
  }
  return expr;
}

function localClock(now, timeZone) {
  const date = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  const [h, m, s] = date.split(':').map(Number);
  return { minute: h * 60 + m, midnight: now - ((h * 60 + m) * 60 + s) * 1000 - (now % 1000) };
}

function predicate(run, branch, now) {
  const [op, ...args] = branch.lines;
  if (['Скрипт инженеры не заполнено', 'Текст задачи не заполнено'].includes(op)) {
    const name = op.split(' не заполнено')[0];
    return !present(run.local[name] ?? run.lead.fields[name]);
  }
  if (branch.clock) {
    const day = dayNumber(now, run.timeZone),
      { minute } = localClock(now, run.timeZone);
    const [first, last, from, to] = branch.clock;
    return day >= first && day <= last && minute >= from && minute <= to;
  }
  if (branch.windows) {
    const age = now - Date.parse(run.lead.fields['Дата следующего контакта']);
    return branch.windows.some(([unit, min, max]) => {
      const size = { минут: 60000, часов: 3600000, дней: DAY }[unit];
      return age >= min * size && age <= max * size;
    });
  }
  if (op === 'Состояние процесса') {
    return branch.any.some(([name, state]) => run.processStates?.[name]?.includes(state));
  }
  if (op.startsWith('Сделка.') && op.endsWith(' заполнено')) {
    return present(run.lead.fields[op.slice(7, -10)]);
  }
  if (op?.startsWith('Текущий день недели')) {
    const today = dayNumber(now, run.timeZone);
    if (op.endsWith('равен')) return today === weekdays.indexOf(args[0]);
    if (op.endsWith('входит в интервал'))
      return today >= weekdays.indexOf(args[0]) && today <= weekdays.indexOf(args[1]);
  }
  if (op === 'Попыток дозвона в диапазоне' && branch.bounds?.length >= 2) {
    const [min, max] = branch.bounds.slice(-2).map(Number);
    return run.local['Попыток дозвона'] >= min && run.local['Попыток дозвона'] <= max;
  }
  if (op === 'Должность соискателя соответствует') return run.local['Должность подходит?'] === args[0];
  if (op === 'Дата и время задачи для переноса не заполнено')
    return !present(run.lead.fields['Дата и время задачи для переноса']);
  if (op === 'Примечание заполнено') return present(run.local['Примечание']);
  return undefined;
}
function deadline(rule, run, now) {
  const spec = rule?.selectors?.[0]?.trim();
  const minutes = spec?.match(/^(\d+)мин\.$/);
  if (minutes) return new Date(now + Number(minutes[1]) * 60000).toISOString();
  if (spec === 'из поля Дата и время задачи') return run.local['Дата и время задачи'] || null;
  if (spec === 'из поля Дата следующего контакта + 30мин.') {
    const date = Date.parse(run.lead.fields['Дата следующего контакта']);
    return Number.isFinite(date) ? new Date(date + 1800000).toISOString() : null;
  }
  if (!spec?.startsWith('из поля Дедлайн задачи')) return null;
  const t = Date.parse(run.local['Дедлайн задачи']);
  if (!Number.isFinite(t)) return null;
  const offset = Number(spec.match(/\+\s*(\d+)д/)?.[1] ?? 0);
  return new Date(t + offset * DAY).toISOString();
}
function hold(run, why) {
  run.status = 'unresolved';
  run.reason = why;
}

function automatic(run, kind, detail, rule, annotation, effects, now) {
  switch (kind) {
    case 'start':
      break;
    case 'Советник':
      emit(run, effects, 'advisor');
      break;
    case 'Формула': {
      if (!rule?.nextMonday) return hold(run, 'Нужна формула и поле для записи');
      const { midnight } = localClock(now, run.timeZone);
      const days = (8 - dayNumber(now, run.timeZone)) % 7;
      run.local['Дата и время задачи'] = new Date(midnight + days * DAY + 10 * 3600000).toISOString();
      break;
    }
    case 'Задать параметр': {
      if (!rule?.set?.length) return hold(run, 'Нужны присваивания этого блока');
      const assignments = rule.set.map((row) => {
        const scope = { [localScope]: 'local', Сделка: 'lead', Контакт: 'contact' }[row.scope];
        if (!scope) throw new Error('Неизвестная область записи');
        return [scope, row.field, assignment(run, row, now)];
      });
      for (const [scope, field, value] of assignments) write(run, effects, scope, field, value);
      break;
    }
    case 'Запрет смены статуса':
      if (!['Запретить изменять статус', 'Разрешить изменять статус'].includes(detail))
        return hold(run, 'Нужен режим смены статуса');
      run.locked = detail.startsWith('Запретить');
      emit(run, effects, 'statusLock', { enabled: run.locked });
      break;
    case 'Сменить статус': {
      const at = detail.indexOf(': ');
      if (at < 1) return hold(run, 'Нужны воронка и целевой этап');
      const pipeline = detail.slice(0, at),
        stage = detail.slice(at + 2);
      Object.assign(run.lead, { pipeline, stage });
      emit(run, effects, 'move', { pipeline, stage });
      break;
    }
    case 'Изменить теги': {
      const m = detail.match(/^(Добавить|Удалить): (.+)$/);
      if (!m || m[2].includes(',')) return hold(run, 'Нужен состав изменения тегов');
      const add = m[1] === 'Добавить';
      const tags = new Set(run.lead.tags);
      if (add) tags.add(m[2]);
      else tags.delete(m[2]);
      run.lead.tags = [...tags];
      emit(run, effects, 'tag', { tag: m[2], add });
      break;
    }
    case 'Примечание':
      if (run.process !== primary || ![110, 115].includes(run.node))
        return hold(run, 'Нужен шаблон примечания');
      emit(run, effects, 'note', { text: run.local['Примечание'] });
      break;
    case 'Запустить подпроцесс':
      if (!detail) return hold(run, 'Нужна привязка подпроцесса');
      emit(run, effects, 'subprocess', { name: detail });
      break;
    case 'Отправить Webhook': {
      const name = annotation?.includes('Копирование сделки')
        ? 'copySales'
        : annotation?.includes('КОНТРОЛЬ ФОРМ')
          ? 'stopFormControl'
          : annotation?.includes('Отправка данных в БД')
            ? 'externalJournal'
            : annotation?.startsWith('Спать ')
              ? 'externalWait'
              : null;
      if (!name) return hold(run, 'Нужен контракт внешнего действия этого блока');
      emit(run, effects, name);
      break;
    }
    default:
      return hold(run, 'Нужны параметры блока «' + kind + '»');
  }
}

// Reuse the production reducer to check an individual published action without launching an incomplete process.
export function inspectAction(process, node, lead, now = Date.now()) {
  const graph = processes.get(process),
    block = graph?.nodes[node - 1];
  if (
    !block ||
    !['Сменить статус', 'Изменить теги', 'Запустить подпроцесс', 'Запрет смены статуса'].includes(block[0])
  )
    return null;
  const out = edges(process, node);
  if (out.length !== 1) return null;
  const run = {
      id: 'fixture',
      process,
      node,
      sequence: 0,
      local: {},
      status: 'running',
      lead: structuredClone(lead),
    },
    effects = [];
  const spec = profileFor(process);
  automatic(run, ...block, spec.rules?.[node], spec.annotations?.[node], effects, now);
  if (run.status === 'unresolved' || effects.length !== 1) return null;
  return { effect: effects[0], lead: run.lead, edge: out[0], locked: run.locked };
}

function advance(run, effects, now, integrations) {
  const graph = processes.get(run.process),
    spec = profileFor(run.process);
  for (let i = 0; i < 500; i++) {
    const [kind, detail] = graph.nodes[run.node - 1];
    const out = edges(run.process, run.node),
      rule = spec.rules?.[run.node];
    if (kind === 'end') {
      run.status = 'done';
      run.locked = false;
      return;
    }
    if (kind === 'Подождать') {
      if (!rule?.waitMinutes || out.length !== 1)
        return hold(run, 'Нужны длительность ожидания и единственный выход');
      run.wakeAt = now + rule.waitMinutes * 60000;
      run.status = 'waiting';
      return;
    }
    if (kind === 'Создать задачу') {
      if (!rule?.selectors?.length) return hold(run, 'Нужны исполнитель, срок и режим ожидания задачи');
      const due = deadline(rule, run, now);
      if (!due) return hold(run, 'Нужен корректный срок задачи «' + detail + '»');
      const event = emit(run, effects, 'createTask', {
        name: detail,
        due,
        text: rule.description
          ?.replaceAll('Параметр.Доп. текст задачи', run.local['Доп. текст задачи'] || '')
          .replaceAll('Параметр.Текст задачи', run.local['Текст задачи'] || '')
          .replaceAll('Параметр.Попыток дозвона', String(run.local['Попыток дозвона'] ?? '')),
        responsible: run.lead.responsible,
      });
      run.task = { key: event.id, name: detail, due, text: event.text };
      run.status = 'task';
      return;
    }
    if (kind === 'Расширенная форма' || kind === 'Заполнить форму') {
      if (!spec.forms?.[run.node]?.checked) return hold(run, 'Нужны поля и замки результата формы');
      run.status = 'form';
      return;
    }
    let next;
    if (kind === 'if' || kind === 'Мультиусловие') {
      if (!rule?.branches?.length) return hold(run, 'Нужны предикаты ветвления');
      const tests = rule.branches.map((b) => predicate(run, b, now));
      if (tests.includes(undefined)) return hold(run, 'Нужна проверенная операция условия');
      const found = tests.indexOf(true);
      const label =
        kind === 'if' ? (tests[0] ? 'Да' : 'Нет') : found < 0 ? 'Иначе' : rule.branches[found].label;
      next = out.find((e) => e.label === label);
    } else {
      automatic(run, kind, detail, rule, spec.annotations?.[run.node], effects, now);
      if (run.status === 'unresolved') return;
      if (out.length === 1) next = out[0];
      else if (kind === 'Отправить Webhook' && integrations.awaitDelivery) {
        run.status = 'integration';
        return;
      } else if (kind === 'Отправить Webhook') next = out.find((e) => e.label === integrations.waitResult);
    }
    if (!next) return hold(run, 'Нужен результат интеграции либо однозначный переход');
    choose(run, next);
  }
  hold(run, 'Превышен предел автоматических шагов за одно событие');
}

export function start({
  id,
  process,
  lead,
  now = Date.now(),
  timeZone = 'Europe/Moscow',
  integrations = {},
  processStates = {},
  parameters = {},
  fieldSpecs = {},
  formScopes = {},
}) {
  const p = processes.get(process);
  if (!p?.enabled) throw new Error('Процесс выключен или неизвестен');
  const run = {
    id,
    process,
    node: p.nodes.findIndex((n) => n[0] === 'start') + 1,
    sequence: 0,
    version: 1,
    status: 'running',
    local: structuredClone(parameters),
    route: [],
    locked: false,
    task: null,
    timeZone,
    processStates,
    fieldSpecs,
    formScopes: formScopes[process] ?? {},
    lead: { fields: {}, contactFields: {}, tags: [], ...structuredClone(lead) },
  };
  if (!run.node) throw new Error('Стартовый блок отсутствует');
  const effects = [];
  advance(run, effects, now, integrations);
  return { run, effects };
}

export function integrationResult(current, label, { now = Date.now(), integrations = {} } = {}) {
  if (current.status !== 'integration') throw Error('Процесс не ожидает результат');
  const edge = edges(current.process, current.node).find((e) => e.label === label);
  if (!edge) throw Error('Результат не привязан к выходу блока');
  const run = structuredClone(current),
    effects = [];
  choose(run, edge);
  run.status = 'running';
  run.version++;
  advance(run, effects, now, integrations);
  return { run, effects };
}

export function wake(current, { now = Date.now(), integrations = {} } = {}) {
  if (current.status !== 'waiting' || current.wakeAt > now) throw Error('Срок ожидания ещё не наступил');
  const run = structuredClone(current),
    effects = [];
  choose(run, edges(run.process, run.node)[0]);
  delete run.wakeAt;
  run.status = 'running';
  run.version++;
  advance(run, effects, now, integrations);
  return { run, effects };
}

export function answer(
  current,
  { edgeId, fields = {}, version },
  { now = Date.now(), integrations = {} } = {},
) {
  if (current.version !== version) throw new Error('Карточка изменилась. Обновите шаг');
  if (!['task', 'form'].includes(current.status)) throw new Error('Сейчас шаг не принимает ответ');
  const edge = selectEdge(current.process, current.node, edgeId);
  const run = structuredClone(current),
    effects = [];
  if (current.status === 'form') {
    const form = profileFor(run.process).forms[run.node];
    if (!Object.hasOwn(form.outcomes, edge.label)) throw new Error('Результат не связан с формой');
    if (!fields || typeof fields !== 'object' || Array.isArray(fields))
      throw new Error('Ожидается набор полей');
    for (const [k, v] of Object.entries(fields)) {
      const binding = run.fieldSpecs?.[scopeOf(run, k)]?.[k];
      if (!form.fields.includes(k)) throw new Error('Недопустимое поле формы');
      if (binding?.multi) {
        if (!Array.isArray(v) || v.length > 100 || v.some((x) => !binding.options.includes(x)))
          throw new Error('Выберите доступные значения поля «' + k + '»');
        write(run, effects, scopeOf(run, k), k, [...new Set(v)]);
        continue;
      }
      if (typeof v !== 'string' || v.length > 8192) throw new Error('Недопустимое значение поля формы');
      if (binding?.options?.length && present(v) && !binding.options.includes(v))
        throw new Error('Выберите доступное значение поля «' + k + '»');
      if (
        ['Дедлайн задачи', 'Дата следующего контакта'].includes(k) &&
        present(v) &&
        !Number.isFinite(Date.parse(v))
      )
        throw new Error('Укажите дату и время');
      if (k === 'Должность подходит?' && present(v) && !['Подходит', 'Не подходит'].includes(v))
        throw new Error('Выберите значение из списка должностей');
      write(run, effects, scopeOf(run, k), k, v.trim());
    }
    const missing = form.outcomes[edge.label].filter((k) => !present(values(run, scopeOf(run, k))[k]));
    if (missing.length) throw new Error('Заполните обязательные поля: ' + missing.join(', '));
  } else {
    if (Object.keys(fields || {}).length) throw new Error('У задачи нет полей формы');
    emit(run, effects, 'finishTask', { taskKey: run.task.key, result: edge.label });
    run.task = null;
  }
  choose(run, edge);
  run.status = 'running';
  run.version++;
  advance(run, effects, now, integrations);
  return { run, effects };
}

export function view(run) {
  const p = processes.get(run.process),
    form = profileFor(run.process).forms?.[run.node];
  return {
    id: run.id,
    version: run.version,
    process: p.name,
    processId: p.id,
    status: run.status,
    stage: run.lead.stage,
    pipeline: run.lead.pipeline,
    node: run.node,
    title: run.task?.name || form?.title || p.nodes[run.node - 1][1] || p.nodes[run.node - 1][0],
    task: run.task,
    reason: run.reason,
    wakeAt: run.wakeAt,
    locked: run.locked,
    fields:
      run.status === 'form'
        ? form.fields.map((name) => ({
            name,
            value: values(run, scopeOf(run, name))[name] ?? '',
            ...run.fieldSpecs?.[scopeOf(run, name)]?.[name],
          }))
        : [],
    choices: ['form', 'task'].includes(run.status)
      ? edges(run.process, run.node).map((e) => ({
          id: e.id,
          label: e.label,
          requires: form?.outcomes?.[e.label] ?? [],
        }))
      : [],
  };
}
