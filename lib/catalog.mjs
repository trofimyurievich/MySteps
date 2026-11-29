import { readFileSync } from 'node:fs';

function evidence(name) {
  return JSON.parse(readFileSync(new URL('../workflows/' + name + '.json', import.meta.url), 'utf8'));
}

export const inventory = evidence('catalog');
export const profile = evidence('settings');
const additional = evidence('additional');
export const primary = profile.primary;
export const processes = new Map(inventory.processes.map((p) => [p.id, p]));
export const graphs = new Map(
  inventory.processes.map((p) => {
    const outgoing = new Map();
    for (const [index, [from, to, label]] of p.edges.entries()) {
      if (!p.nodes[from - 1] || !p.nodes[to - 1]) throw new Error('Некорректная связь ' + p.id);
      if (!outgoing.has(from)) outgoing.set(from, []);
      outgoing.get(from).push({ id: index + 1, from, to, label });
    }
    return [p.id, outgoing];
  }),
);

export function edges(id, node) {
  return graphs.get(id)?.get(node) ?? [];
}

export function selectEdge(id, node, edgeId) {
  const edge = edges(id, node).find((e) => e.id === edgeId);
  if (!edge) throw new Error('Этот результат недоступен на текущем шаге');
  return edge;
}

export function profileFor(id) {
  return id === primary ? profile : (additional[id] ?? {});
}
