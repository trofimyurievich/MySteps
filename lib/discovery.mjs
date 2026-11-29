import { canonical, requirements, configIssues } from './config.mjs';
import { inventory, profileFor } from './catalog.mjs';

async function collection(api, path, key) {
  const out = [];
  for (let page = 1; page <= 1000; page++) {
    const data = await api.request('GET', path + '?limit=250&page=' + page);
    const rows = data._embedded?.[key] ?? [];
    out.push(...rows);
    if (!data._links?.next?.href || !rows.length) return out;
  }
  throw Error('Слишком много страниц справочника.');
}
export async function metadata(api) {
  const account = await api.request('GET', 'account?with=task_types');
  const pipes = await api.request('GET', 'leads/pipelines');
  const lead = await collection(api, 'leads/custom_fields', 'custom_fields');
  const contact = await collection(api, 'contacts/custom_fields', 'custom_fields');
  return {
    account: account.id,
    tasks: account._embedded?.task_types ?? [],
    pipes: pipes._embedded?.pipelines ?? [],
    lead,
    contact,
  };
}
function unique(items, name, id) {
  if (id) return items.find((x) => x.id === id);
  const matches = items.filter((x) => canonical(x.name) === canonical(name));
  return matches.length === 1 ? matches[0] : undefined;
}
export function mapMetadata(config, meta) {
  if (config.accountId !== meta.account) throw Error('Метаданные принадлежат другому аккаунту');
  const cfg = structuredClone(config),
    issues = [],
    need = requirements(cfg);
  for (const key of need.stages) {
    const sep = key.indexOf(': '),
      pipeline = key.slice(0, sep),
      stage = key.slice(sep + 2);
    const existing = cfg.stages.find(
      (s) => canonical(s.pipeline) === canonical(pipeline) && canonical(s.stage) === canonical(stage),
    );
    const pipe = unique(meta.pipes, pipeline, existing?.pipelineId);
    const dest = unique(pipe?._embedded?.statuses ?? [], stage, existing?.stageId);
    const ref = inventory.pipelines.find((x) => canonical(x.name) === canonical(pipeline))?.id;
    if (!dest || !pipe) {
      issues.push('Этап «' + key + '» — укажите pipelineId и stageId.');
      continue;
    }
    const row = { ref, pipeline, stage, pipelineId: pipe.id, stageId: dest.id };
    if (existing) Object.assign(existing, row);
    else cfg.stages.push(row);
  }
  for (const name of need.tasks) {
    const task = unique(meta.tasks, name, cfg.taskTypes[name]);
    if (task) cfg.taskTypes[name] = task.id;
    else issues.push('Тип задачи «' + name + '» — укажите ID.');
  }
  for (const scope of ['lead', 'contact'])
    for (const name of need.fields[scope]) {
      const old = cfg.fields[scope][name],
        sys = { Телефон: 'PHONE', Email: 'EMAIL' }[name];
      const field = old?.id
        ? unique(meta[scope], name, old.id)
        : (sys && meta[scope].find((f) => f.code === sys)) || unique(meta[scope], name);
      if (!field) {
        issues.push((scope === 'lead' ? 'Сделка' : 'Контакт') + ' / «' + name + '» — укажите ID поля.');
        continue;
      }
      const binding = { id: field.id, type: field.type };
      if (['select', 'radiobutton', 'multiselect'].includes(field.type)) {
        binding.enum = Object.fromEntries((field.enums ?? []).map((v) => [v.value, v.id]));
        if (!Object.keys(binding.enum).length || Object.keys(binding.enum).length !== field.enums?.length)
          issues.push('Проверьте варианты поля «' + name + '».');
        if (name === 'Источник' && !binding.enum['Из квалификации'])
          issues.push('Для источника нужен вариант «Из квалификации».');
      } else if (field.type === 'multitext') {
        binding.enumCode = old?.enumCode || 'WORK';
        if (!field.enums?.some((e) => e.code === binding.enumCode))
          issues.push('Недоступен тип связи для «' + name + '».');
      } else if (
        ![
          'text',
          'textarea',
          'numeric',
          'checkbox',
          'date',
          'date_time',
          'url',
          'price',
          'birthday',
        ].includes(field.type)
      ) {
        issues.push('Поле «' + name + '» имеет неподдерживаемый тип ' + field.type + '.');
      }
      if (old?.enum)
        for (const label of Object.keys(old.enum))
          if (!binding.enum?.[label]) issues.push('Пропал вариант «' + label + '» поля «' + name + '».');
      cfg.fields[scope][name] = binding;
    }
  for (const id of cfg.enabledProcesses ?? [])
    for (const rule of Object.values(profileFor(id).rules ?? {})) {
      for (const op of rule.set ?? []) {
        if (op.masks?.length || !op.value || op.value === 'Пусто') continue;
        const scope = { Сделка: 'lead', Контакт: 'contact' }[op.scope];
        const binding = cfg.fields[scope]?.[op.field];
        if (binding?.enum && !Object.hasOwn(binding.enum, op.value))
          issues.push('Для «' + op.field + '» отсутствует вариант «' + op.value + '».');
      }
    }
  return { config: cfg, issues };
}
export async function validateRemote(cfg, api) {
  const mapped = mapMetadata(cfg, await metadata(api));
  const issues = [...mapped.issues, ...configIssues(mapped.config)];
  for (const key of ['stages', 'taskTypes', 'fields'])
    if (JSON.stringify(cfg[key]) !== JSON.stringify(mapped.config[key]))
      issues.push('Обновите привязки «' + key + '» командой configure.');
  if (issues.length) throw Error(issues.join('\n'));
  return mapped.config;
}
