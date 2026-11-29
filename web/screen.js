export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function paintRun(root, run, send, refresh) {
  root.replaceChildren();
  const card = el('article', undefined, 'ms-card'),
    top = el('header', undefined, 'ms-title');
  top.append(
    el('small', run.process),
    el('h2', run.status === 'done' ? 'Сценарий завершён' : run.title || 'MySteps'),
  );
  card.append(top, el('p', [run.pipeline, run.stage].filter(Boolean).join('  /  '), 'ms-location'));
  root.append(card);
  if (run.locked)
    card.append(el('p', 'Этап ведёт сценарий. Для продолжения выберите результат в MySteps.', 'ms-due'));
  if (run.task?.text) card.append(el('p', run.task.text, 'ms-instruction'));
  if (run.task?.due)
    card.append(
      el(
        'p',
        'Срок задачи · ' +
          new Date(run.task.due).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) +
          ' МСК',
        'ms-due',
      ),
    );
  if (run.status === 'waiting')
    card.append(
      el(
        'p',
        'Ожидание до ' +
          new Date(run.wakeAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) +
          ' МСК',
        'ms-due',
      ),
    );
  if (run.reason) card.append(el('p', run.reason, 'ms-notice'));
  const form = el('form', undefined, 'ms-fields'),
    inputs = new Map();
  for (const f of run.fields || []) {
    const label = el('label', undefined, 'ms-label');
    label.append(el('span', f.name));
    let input;
    if (f.options?.length || f.name === 'Должность подходит?') {
      input = el('select');
      input.multiple = !!f.multi;
      const options = f.options?.length ? f.options : ['Подходит', 'Не подходит'];
      for (const v of f.multi ? options : ['', ...options]) input.add(new Option(v || 'Выберите', v));
    } else {
      input = el('input');
      if (['Дедлайн задачи', 'Дата следующего контакта'].includes(f.name)) input.type = 'datetime-local';
      else if (f.name === 'Телефон') input.type = 'tel';
    }
    if (input.type === 'datetime-local' && f.value && Number.isFinite(Date.parse(f.value))) {
      const d = new Date(f.value);
      input.value = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    } else if (input.multiple) {
      for (const o of input.options) o.selected = Array.isArray(f.value) && f.value.includes(o.value);
    } else input.value = String(f.value ?? '');
    input.setAttribute('aria-label', f.name);
    label.append(input);
    inputs.set(f.name, input);
    form.append(label);
  }
  if (inputs.size) card.append(form);
  const error = el('p', '', 'ms-error');
  error.setAttribute('role', 'alert');
  const controls = el('div', undefined, 'ms-actions');
  card.append(controls, error);
  const setBusy = (value) => controls.querySelectorAll('button').forEach((b) => (b.disabled = value));
  for (const c of run.choices || []) {
    const button = el('button', c.label || 'Продолжить', 'ms-choice');
    button.type = 'button';
    if (c.requires?.length) button.title = 'Обязательные поля: ' + c.requires.join(', ');
    button.onclick = async () => {
      const fields = {};
      error.textContent = '';
      for (const [name, input] of inputs) {
        if (c.requires.includes(name) && !input.value.trim()) {
          error.textContent = 'Заполните поле «' + name + '»';
          input.focus();
          return;
        }
        const value = input.multiple
          ? [...input.selectedOptions].map((o) => o.value)
          : input.type === 'datetime-local' && input.value
            ? new Date(input.value).toISOString()
            : input.value;
        const original = run.fields.find((f) => f.name === name)?.value;
        if (JSON.stringify(value) !== JSON.stringify(original ?? '')) fields[name] = value;
      }
      setBusy(true);
      try {
        await send({ version: run.version, edgeId: c.id, fields, key: crypto.randomUUID() });
      } catch (e) {
        error.textContent = e.message;
        setBusy(false);
      }
    };
    controls.append(button);
  }
  if (refresh) {
    const reload = el('button', 'Обновить', 'ms-refresh');
    reload.type = 'button';
    reload.onclick = async () => {
      try {
        await refresh();
      } catch (e) {
        error.textContent = e.message;
      }
    };
    card.append(reload);
  }
}
