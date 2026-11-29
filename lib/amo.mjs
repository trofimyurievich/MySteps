import { createHmac, timingSafeEqual } from 'node:crypto';
import { inventory } from './catalog.mjs';
import { observers, admins } from './config.mjs';

export function beforeWrite(message) {
  return Object.assign(new Error(message), { beforeWrite: true });
}
const integer = (n) => Number.isSafeInteger(Number(n)) && Number(n) > 0;

export function widgetUser(token, cfg, secret, now = Date.now()) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3 || !secret) throw Error();
    const [head, body, sig] = parts;
    const header = JSON.parse(Buffer.from(head, 'base64url'));
    const signature = createHmac('sha256', secret)
      .update(head + '.' + body)
      .digest();
    const given = Buffer.from(sig, 'base64url');
    if (header.alg !== 'HS256' || given.length !== signature.length || !timingSafeEqual(given, signature))
      throw Error();
    const p = JSON.parse(Buffer.from(body, 'base64url'));
    if (
      !Number.isFinite(p.exp) ||
      p.exp * 1000 <= now ||
      (p.nbf && p.nbf * 1000 > now) ||
      Number(p.account_id) !== cfg.accountId ||
      p.client_uuid !== cfg.clientId ||
      (cfg.environment === 'production' && (p.iss !== cfg.origin || p.aud !== cfg.serviceOrigin)) ||
      !observers(cfg).includes(Number(p.user_id))
    )
      throw Error();
    return Number(p.user_id);
  } catch {
    throw Object.assign(new Error('Проверьте аккаунт, подпись интеграции и доступ пользователя'), {
      status: 403,
    });
  }
}

export function rulesAt(pipeline, stage) {
  const row = inventory.pipelines
    .find((p) => p.id === pipeline)
    ?.stages.find((s) => s.name === stage.toUpperCase());
  return row?.rules.filter((t) => t.owner === 'Sensei') ?? [];
}

function encoded(binding, value) {
  if (value === '' || (Array.isArray(value) && value.length === 0)) return null;
  if (binding.enum) {
    const requested = binding.type === 'multiselect' && Array.isArray(value) ? value : [value];
    return requested.map((v) => {
      if (!Object.hasOwn(binding.enum, v) || !integer(binding.enum[v]))
        throw beforeWrite('Не привязано значение перечисления');
      return { enum_id: binding.enum[v] };
    });
  }
  if (['date_time', 'date', 'birthday'].includes(binding.type)) {
    const sec = Math.floor(Date.parse(value) / 1000);
    if (!Number.isFinite(sec)) throw beforeWrite('Неподходящее значение даты');
    return [{ value: sec }];
  }
  if (binding.type === 'checkbox') {
    if (typeof value === 'boolean') return [{ value }];
    const v = String(value).toLowerCase().trim();
    if (['да', '1', 'true'].includes(v)) return [{ value: true }];
    if (['нет', '0', 'false'].includes(v)) return [{ value: false }];
    throw beforeWrite('Значение флажка должно быть «Да» или «Нет»');
  }
  if (['price', 'numeric'].includes(binding.type)) {
    const n = Number(String(value).replace(',', '.'));
    if (!Number.isFinite(n)) throw beforeWrite('Требуется число');
    return [{ value: n }];
  }
  return [binding.enumCode ? { value, enum_code: binding.enumCode } : { value }];
}
function decoded(entity, map) {
  const out = {};
  for (const [field, b] of Object.entries(map || {})) {
    const item = entity?.custom_fields_values?.find((f) => f.field_id === b.id);
    const v = b.enumCode ? item?.values?.find((x) => x.enum_code === b.enumCode) : item?.values?.[0];
    if (!v) continue;
    if (b.enum) {
      const labels = item.values
        .map((x) => Object.keys(b.enum).find((k) => b.enum[k] === x.enum_id))
        .filter(Boolean);
      out[field] = b.type === 'multiselect' ? labels : (labels[0] ?? '');
    } else if (['date_time', 'date', 'birthday'].includes(b.type) && v.value)
      out[field] = new Date(Number(v.value) * 1000).toISOString();
    else out[field] = b.type === 'checkbox' ? (v.value ? 'Да' : 'Нет') : v.value;
  }
  return out;
}

export class AmoCRM {
  constructor(cfg, token, fetcher = fetch) {
    if (
      !['sandbox', 'production'].includes(cfg.environment) ||
      !/^https:\/\/[a-z0-9-]+\.amocrm\.ru$/.test(cfg.origin) ||
      !integer(cfg.accountId) ||
      !token
    )
      throw beforeWrite('Проверьте среду, домен amoCRM, ID аккаунта и серверный токен');
    this.cfg = cfg;
    this.token = token;
    this.fetch = fetcher;
  }
  async request(method, path, data) {
    if (
      !['GET', 'HEAD'].includes(method) &&
      this.cfg.environment === 'production' &&
      this.cfg.mode !== 'live'
    )
      throw beforeWrite('Включён режим наблюдения');
    const res = await this.fetch(this.cfg.origin + '/api/v4/' + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(12500),
      headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!res.ok) {
      const err = new Error('amoCRM HTTP ' + res.status);
      if ([400, 401, 403, 404, 422, 429].includes(res.status)) err.beforeWrite = true;
      throw err;
    }
    return res.status === 204 ? {} : res.json();
  }
  async verifyAccount() {
    const a = await this.request('GET', 'account');
    if (a.id !== this.cfg.accountId) throw beforeWrite('Токен относится к другому аккаунту');
  }
  async readLead(id, user) {
    if (!integer(id)) throw beforeWrite('Некорректный идентификатор сделки');
    const lead = await this.request('GET', 'leads/' + id + '?with=contacts');
    if (user && user !== lead.responsible_user_id && !admins(this.cfg).includes(user))
      throw Object.assign(beforeWrite('Сделка назначена другому менеджеру'), { status: 403 });
    const links = lead._embedded?.contacts || [];
    const contactId = (links.find((c) => c.is_main) || links[0])?.id;
    const contact = contactId ? await this.request('GET', 'contacts/' + contactId) : null;
    const binding = this.cfg.stages.find(
      (s) => s.pipelineId === lead.pipeline_id && s.stageId === lead.status_id,
    );
    return {
      id: lead.id,
      name: lead.name,
      responsible: lead.responsible_user_id,
      contactId,
      pipeline: binding?.pipeline || '',
      stage: binding?.stage || '',
      pipeRef: binding?.ref,
      fields: {
        ...decoded(lead, this.cfg.fields.lead),
        'Название сделки': lead.name,
        Бюджет: lead.price ?? 0,
      },
      contactFields: decoded(contact, this.cfg.fields.contact),
      tags: (lead._embedded?.tags || []).map((t) => t.name),
    };
  }
  stageBinding(pipeline, stage) {
    const b = this.cfg.stages.find(
      (x) => x.pipeline === pipeline && x.stage.toLocaleLowerCase('ru') === stage.toLocaleLowerCase('ru'),
    );
    if (!b || !integer(b.pipelineId) || !integer(b.stageId))
      throw beforeWrite('Не привязан этап ' + pipeline + ' / ' + stage);
    return b;
  }
  async apply(fx, run, lookup) {
    if (this.cfg.environment === 'production' && this.cfg.mode !== 'live')
      throw beforeWrite('Включён режим наблюдения');
    const lead = run.lead;
    switch (fx.type) {
      case 'field': {
        if (fx.scope === 'lead' && ['Название сделки', 'Бюджет'].includes(fx.field)) {
          const name = fx.field === 'Бюджет' ? 'price' : 'name',
            value = name === 'price' ? Number(fx.value || 0) : String(fx.value ?? '');
          if (name === 'name' && !value.trim())
            throw beforeWrite('Для переименования требуется исходное название');
          await this.request('PATCH', 'leads/' + lead.id, { [name]: value });
          return {};
        }
        const b = this.cfg.fields[fx.scope]?.[fx.field];
        if (!b || !integer(b.id)) throw beforeWrite('Не привязано поле ' + fx.field);
        const contact = fx.scope === 'contact';
        if (contact && !lead.contactId) throw beforeWrite('Нет связанного контакта');
        const path = contact ? 'contacts/' + lead.contactId : 'leads/' + lead.id;
        let changed = encoded(b, fx.value);
        if (b.enumCode) {
          const entity = await this.request('GET', path);
          const old = entity.custom_fields_values?.find((f) => f.field_id === b.id)?.values ?? [];
          const preserved = old.map((v) => ({ ...v }));
          const index = preserved.findIndex((v) => v.enum_code === b.enumCode);
          if (index >= 0) preserved.splice(index, 1, ...(changed ?? []));
          else preserved.push(...(changed ?? []));
          changed = preserved.length ? preserved : null;
        }
        await this.request('PATCH', path, { custom_fields_values: [{ field_id: b.id, values: changed }] });
        return {};
      }
      case 'move': {
        const b = this.stageBinding(fx.pipeline, fx.stage);
        await this.request('PATCH', 'leads/' + lead.id, {
          pipeline_id: b.pipelineId,
          status_id: b.stageId,
        });
        return {};
      }
      case 'tag':
        await this.request('PATCH', 'leads/' + lead.id, {
          [fx.add ? 'tags_to_add' : 'tags_to_delete']: [{ name: fx.tag }],
        });
        return {};
      case 'note':
        await this.request('POST', 'leads/' + lead.id + '/notes', [
          { note_type: 'common', params: { text: String(fx.text) } },
        ]);
        return {};
      case 'createTask': {
        const type = this.cfg.taskTypes[fx.name];
        if (!integer(type)) throw beforeWrite('Не привязан тип задачи ' + fx.name);
        const out = await this.request('POST', 'tasks', [
          {
            entity_type: 'leads',
            entity_id: lead.id,
            task_type_id: type,
            text: fx.text || fx.name,
            responsible_user_id: fx.responsible,
            complete_till: Math.floor(Date.parse(fx.due) / 1000),
          },
        ]);
        const task = out._embedded?.tasks?.[0]?.id;
        if (!integer(task)) throw new Error('amoCRM не подтвердила ID задачи');
        return { task };
      }
      case 'finishTask': {
        const task = lookup(fx.taskKey)?.task;
        if (!integer(task)) throw beforeWrite('Не получен ID задачи');
        await this.request('PATCH', 'tasks/' + task, { is_completed: true, result: { text: fx.result } });
        return {};
      }
      case 'copySales': {
        if (!this.cfg.salesCopyStage) throw beforeWrite('Выберите этап приёма копии в Sales');
        const dest = this.stageBinding('Sales', this.cfg.salesCopyStage);
        const body = {
          name: lead.name,
          pipeline_id: dest.pipelineId,
          status_id: dest.stageId,
          responsible_user_id: lead.responsible,
        };
        if (lead.contactId) body._embedded = { contacts: [{ id: lead.contactId, is_main: true }] };
        const response = await this.request('POST', 'leads', [body]);
        const copy = response._embedded?.leads?.[0]?.id;
        if (!integer(copy)) throw new Error('amoCRM не подтвердила ID копии');
        return { copy };
      }
      case 'externalJournal':
        return { recorded: true, lead: lead.id, node: fx.node, at: new Date().toISOString() };
      case 'advisor':
        return { surface: 'Карточка MySteps' };
      case 'statusLock':
        return { surface: 'MySteps', enabled: fx.enabled };
      case 'externalWait':
        if (this.cfg.waitHandler) {
          try {
            const response = await this.fetch(this.cfg.waitHandler, {
              method: 'POST',
              redirect: 'error',
              signal: AbortSignal.timeout((this.cfg.waitSeconds ?? 5) * 1000),
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': fx.id },
              body: JSON.stringify({ seconds: this.cfg.waitSeconds ?? 5 }),
            });
            return { outcome: response.ok ? 'ok' : 'Нет ответа' };
          } catch {
            return { outcome: 'Нет ответа' };
          }
        }
        await new Promise((resolve) => setTimeout(resolve, (this.cfg.waitSeconds ?? 5) * 1000));
        return { outcome: 'ok', elapsedSeconds: this.cfg.waitSeconds ?? 5 };
      default:
        if (fx.type === 'subprocess' && this.cfg.deferred?.handler) {
          const token = process.env.MYSTEPS_DEFERRED_TOKEN;
          if (!token) throw beforeWrite('Нужен ключ обработчика отложенного спроса');
          const response = await this.fetch(this.cfg.deferred.handler, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
            headers: {
              Authorization: 'Bearer ' + token,
              'Content-Type': 'application/json',
              'Idempotency-Key': fx.id,
            },
            body: JSON.stringify({ event: 'start', process: fx.name, leadId: lead.id, operation: fx.id }),
          });
          if (!response.ok) throw new Error('Получатель отложенного спроса не подтвердил передачу');
          return { received: true };
        }
        if (this.cfg.environment === 'sandbox' && this.cfg.emulate?.includes(fx.type))
          return { mode: 'имитация в тестовом аккаунте', effect: fx.type };
        throw beforeWrite('Требуется обработчик действия ' + fx.type);
    }
  }
}
