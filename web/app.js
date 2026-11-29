import { el, paintRun } from './screen.js';
const $ = (id) => document.getElementById(id);
async function api(path, data) {
  const response = await fetch(
    '/api/' + path,
    data === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) },
  );
  const value = await response.json();
  if (!response.ok) throw Error(value.message || 'Не удалось получить ответ');
  return value;
}
const list = await api('catalog');
let graph, run;
const playable = ['P093', 'P095', 'P013', 'P008', 'P011'];
let full = false;
const renderList = () => {
  const term = $('filter').value.trim().toLocaleLowerCase('ru');
  const items = (full ? list : playable.map((id) => list.find((p) => p.id === id))).filter((p) =>
    (p.name + ' ' + p.group).toLocaleLowerCase('ru').includes(term),
  );
  $('process-list').replaceChildren(
    ...items.map((p) => {
      const b = el('button', p.name, 'ms-process');
      b.append(el('small', p.group + (p.enabled ? '' : ' · выключен')));
      b.setAttribute('aria-current', String(p.id === $('process').value));
      b.onclick = async () => {
        $('process').value = p.id;
        await $('process').onchange();
      };
      return b;
    }),
  );
  if (!items.length) $('process-list').append(el('p', 'Процессы не найдены', 'ms-muted'));
};
function pane(schema) {
  $('card-pane').hidden = schema;
  $('schema-pane').hidden = !schema;
  $('card-tab').setAttribute('aria-pressed', String(!schema));
  $('schema-tab').setAttribute('aria-pressed', String(schema));
  $('crumb').textContent = schema ? 'Схема процесса' : 'Сделка';
  $('pane-title').textContent = schema ? 'Схема процесса' : 'Работа по сценарию';
}
$('card-tab').onclick = () => pane(false);
$('schema-tab').onclick = () => pane(true);
$('filter').oninput = renderList;
for (const [key, state] of [
  ['active-filter', false],
  ['all-filter', true],
])
  $(key).onclick = () => {
    full = state;
    $('active-filter').setAttribute('aria-pressed', String(!full));
    $('all-filter').setAttribute('aria-pressed', String(full));
    renderList();
  };
document.body.dataset.theme = localStorage.getItem('mysteps-theme') || 'dark';
$('theme').onclick = () => {
  const theme = document.body.dataset.theme === 'dark' ? 'light' : 'dark';
  document.body.dataset.theme = theme;
  localStorage.setItem('mysteps-theme', theme);
};
function emptyCard() {
  const card = el('div', undefined, 'ms-empty');
  card.append(
    el('h2', graph.name),
    el(
      'p',
      playable.includes(graph.id)
        ? 'Откройте учебную сделку, чтобы пройти этот сценарий.'
        : 'Доступны блоки и переходы схемы.',
    ),
  );
  $('card').replaceChildren(card);
  $('journal').hidden = true;
}
for (const p of list)
  $('process').add(new Option(p.name + ' · ' + p.group + (p.enabled ? '' : ' · выключен'), p.id));
$('process').value = 'P093';
function drawNode() {
  const n = graph.nodes[Number($('node').value) - 1];
  const list = el('ul', undefined, 'ms-edges');
  for (const edge of n.edges) {
    const a = el(
      'button',
      (edge.label || 'Далее') +
        ' → ' +
        edge.to +
        ' · ' +
        (graph.nodes[edge.to - 1].title || graph.nodes[edge.to - 1].type),
    );
    a.onclick = () => {
      $('node').value = edge.to;
      drawNode();
    };
    const li = el('li');
    li.append(a);
    list.append(li);
  }
  $('branches').replaceChildren(el('p', n.type), list);
}
async function loadGraph() {
  graph = await api('catalog/' + $('process').value);
  $('node').replaceChildren();
  for (const n of graph.nodes) $('node').add(new Option(n.id + ' · ' + (n.title || n.type), n.id));
  $('summary').textContent = graph.nodes.length + ' блоков · ' + graph.edges.length + ' переходов';
  $('new').disabled = !playable.includes(graph.id);
  renderList();
  emptyCard();
  drawNode();
}
const labels = {
  field: 'Запись поля',
  move: 'Смена этапа',
  createTask: 'Создание задачи',
  finishTask: 'Завершение задачи',
  copySales: 'Копирование в Sales',
  note: 'Примечание',
  tag: 'Тег',
  externalJournal: 'Передача в БД',
  externalWait: 'Ожидание внешнего ответа',
  stopFormControl: 'Остановка контроля формы',
  subprocess: 'Подпроцесс',
  advisor: 'Советник',
  statusLock: 'Ограничение смены этапа',
};
async function show(value) {
  run = value;
  $('journal').hidden = false;
  localStorage.setItem('mysteps-demo', run.id);
  paintRun(
    $('card'),
    run,
    async (cmd) => show(await api('runs/' + run.id + '/answer', cmd)),
    async () => show(await api('runs/' + run.id)),
  );
  const events = await api('runs/' + run.id + '/effects');
  $('effects').replaceChildren(
    ...events.map((e) =>
      el(
        'li',
        [
          labels[e.type] || e.type,
          e.field || e.name || e.stage || e.result?.pipeline || '',
          e.result?.mode || '',
        ]
          .filter(Boolean)
          .join(' · '),
      ),
    ),
  );
  if (graph.name === run.process) {
    $('node').value = run.node;
    drawNode();
  }
}
$('new').onclick = async () => {
  try {
    pane(false);
    await show(await api('demo', { process: $('process').value }));
  } catch (e) {
    $('card').textContent = e.message;
  }
};
$('process').onchange = async () => {
  await loadGraph();
  if (!playable.includes(graph.id)) pane(true);
  $('effects').replaceChildren();
  localStorage.removeItem('mysteps-demo');
};
$('node').onchange = drawNode;
await loadGraph();
const saved = localStorage.getItem('mysteps-demo');
if (saved) {
  try {
    const v = await api('runs/' + saved);
    const p = list.find((x) => x.id === v.processId);
    if (p) {
      $('process').value = p.id;
      await loadGraph();
    }
    await show(v);
  } catch {
    localStorage.removeItem('mysteps-demo');
  }
}
