/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Fetch the console list by scope and cursor. Restore only the pages the reader had opened.
 * - Combine the unread and favorite tabs with a search, project or tag.
 */
function createDocumentPages(apiResponse) {
  function parameters({ filter, query, project, tag, byProject }) {
    const params = new URLSearchParams({ view: 'console', filter });
    // The trash is a place of its own. Everything else combines.
    if (filter === 'trash') return params.toString();
    const words = query.trim();
    if (words) params.set('q', words);
    if (project) params.set('projectId', project.id);
    if (tag) params.set('tag', tag);
    if (byProject && !project && !words) params.set('group', 'projects');
    return params.toString();
  }

  function depth(list) {
    return {
      pages: list.pages,
      projects: Object.fromEntries(list.groups.filter((group) => group.expanded && group.pages > 1)
        .map((group) => [group.projectId, group.pages])),
    };
  }

  /** As many pages as either of two depths asks for. */
  function deeper(one, other) {
    const projects = { ...one?.projects };
    for (const [id, count] of Object.entries(other?.projects ?? {})) projects[id] = Math.max(count, projects[id] ?? 1);
    return { pages: Math.max(one?.pages ?? 1, other?.pages ?? 1), projects };
  }

  async function requestPage(params, signal, etag) {
    const response = await apiResponse(`/api/owner/documents?${params}`, {
      signal, headers: etag ? { 'If-None-Match': etag } : {},
    });
    if (response.status === 304) return null;
    const data = await response.json();
    signal.throwIfAborted();
    return { ...data, etag: response.headers.get('ETag') };
  }

  function append(list, target, data) {
    const documents = list.inTrash ? data.trash : data.documents;
    list.documents.push(...documents);
    if (target !== list) target.documents.push(...documents);
    target.pages++;
    target.nextCursor = data.nextCursor;
    const groups = (data.groups ?? []).map((group) => {
      const rows = documents.filter((doc) => doc.projectId === group.projectId);
      return { ...group, projectName: rows[0].projectName, documents: rows, preview: rows.length, pages: 1 };
    });
    list.groups.push(...groups);
    return { documents, groups };
  }

  async function next(list, target, signal) {
    const params = new URLSearchParams(list.params);
    if (target !== list) {
      params.delete('group');
      params.set('projectId', target.projectId);
    }
    params.set('cursor', target.nextCursor);
    return requestPage(params, signal);
  }

  /** `depth` is a function, because the reader can ask for more while this runs. */
  async function open(params, { signal, etag, depth, returnId }) {
    const first = new URLSearchParams(params);
    if (returnId) first.set('returnId', returnId);
    const data = await requestPage(first, signal, etag);
    if (!data) return null;
    const list = {
      params, returnId, etag: data.etag, inTrash: first.get('filter') === 'trash',
      projects: data.projects, counts: data.counts, scopeCounts: data.scopeCounts, total: data.total,
      unread: data.unread ?? 0, days: data.days, returnDocument: data.returnDocument, documents: [], groups: [], pages: 0,
    };
    append(list, list, data);
    // Never persist document contents or reuse a cursor from an older revision.
    while (list.nextCursor && list.pages < depth().pages) append(list, list, await next(list, list, signal));
    for (const group of list.groups) {
      while (group.nextCursor && group.pages < depth().projects[group.projectId]) {
        append(list, group, await next(list, group, signal));
      }
    }
    return list;
  }

  return { parameters, depth, deeper, open, next, append };
}
