export function ok(result: unknown): Response {
  return Response.json({ success: true, result });
}

export function accessAppsMock(path: '/apps' | '/access/apps', { allowDelete = true } = {}) {
  const apps: Array<Record<string, unknown>> = [];
  const policies = new Map<string, Array<Record<string, unknown>>>();
  const app = new RegExp(`${path}/([^/]+)$`);
  const policyList = new RegExp(`${path}/([^/]+)/policies$`);
  const policy = new RegExp(`${path}/([^/]+)/policies/([^/]+)$`);

  function handle(method: string, pathname: string, body?: Record<string, unknown>): Response {
    if (pathname.endsWith(path) && method === 'GET') return ok(apps);
    if (pathname.endsWith(path) && method === 'POST') {
      const id = `app-${apps.length + 1}`;
      const created = { id, aud: `aud-${id}`, ...body };
      apps.push(created);
      policies.set(id, []);
      return ok(created);
    }
    const appUpdate = pathname.match(app);
    if (appUpdate && method === 'PUT') {
      const existing = apps.find((a) => a.id === appUpdate[1])!;
      return ok(Object.assign(existing, body));
    }

    const list = pathname.match(policyList);
    if (list && method === 'GET') return ok(policies.get(list[1]) ?? []);
    if (list && method === 'POST') {
      const appId = list[1];
      const items = policies.get(appId) ?? [];
      const created = { id: `pol-${appId}-${items.length + 1}`, ...body };
      items.push(created);
      policies.set(appId, items);
      return ok(created);
    }

    const item = pathname.match(policy);
    if (item && method === 'PUT') {
      const existing = policies.get(item[1])?.find((p) => p.id === item[2])!;
      return ok(Object.assign(existing, body));
    }
    if (item && method === 'DELETE' && allowDelete) {
      const items = policies.get(item[1]) ?? [];
      policies.set(item[1], items.filter((p) => p.id !== item[2]));
      return ok({ id: item[2] });
    }
    throw new Error(`Unhandled mock API call: ${method} ${pathname}`);
  }

  return { apps, policies, handle };
}
