import { template } from '../../lib/config.mjs';
// Test-only transport. Reject every address outside the synthetic platform.
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.origin !== template.origin) throw Error('Адрес за пределами имитации');
  const path = url.pathname.replace('/api/v4/', ''),
    data = options.body && JSON.parse(options.body);
  if (options.method === 'GET') {
    if (path === 'account')
      return Response.json({
        id: template.accountId,
        current_user_id: 2001,
        _embedded: {
          task_types: Object.entries(template.taskTypes).map(([name, id]) => ({ id, name })),
        },
      });
    if (path === 'users')
      return Response.json({ _embedded: { users: [{ id: 2001, name: 'Учебный менеджер' }] } });
    if (path === 'leads/pipelines') {
      const rows = [...new Set(template.stages.map((s) => s.pipeline))].map((name) => {
        const stages = template.stages.filter((s) => s.pipeline === name);
        return {
          id: stages[0].pipelineId,
          name,
          _embedded: { statuses: stages.map((s) => ({ id: s.stageId, name: s.stage })) },
        };
      });
      return Response.json({ _embedded: { pipelines: rows } });
    }
    if (path.endsWith('/custom_fields')) {
      const rows = Object.entries(template.fields[path.startsWith('leads') ? 'lead' : 'contact']).map(
        ([name, b]) => ({
          id: b.id,
          name,
          type: b.enum ? 'select' : b.enumCode ? 'multitext' : (b.type ?? 'text'),
          enums: b.enum
            ? Object.entries(b.enum).map(([value, id]) => ({ value, id }))
            : b.enumCode
              ? [{ code: 'WORK', id: 1 }]
              : undefined,
        }),
      );
      return Response.json({ _embedded: { custom_fields: rows } });
    }
  }
  if (
    path === 'webhooks' &&
    typeof data?.destination === 'string' &&
    data.destination.startsWith('https://steps.example.org/hooks/')
  ) {
    if (options.method === 'POST' && data.settings?.join(',') === 'add_lead,status_lead')
      return Response.json({ id: 1 }, { status: 201 });
    if (options.method === 'DELETE') return new Response(null, { status: 204 });
  }
  throw Error('Вне синтетического контракта');
};
