/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Fetch the console list by scope and cursor. Restore only the pages the reader had opened.
 */
function createDocumentPages(apiResponse) {
  function parameters({ activeFilter, searchQuery, projectFocus, focusTag, byProject }) {
    const params = new URLSearchParams({ view: 'console' });
    const query = searchQuery.trim();
    // A search, tag, or project overrides the saved unread/favorite/trash filter.
    const filter = query || projectFocus || focusTag ? 'all' : activeFilter;
    if (query) params.set('q', query);
    params.set('filter', filter);
    if (projectFocus) params.set('projectId', projectFocus.id);
    if (focusTag) params.set('tag', focusTag);
    if (byProject && !projectFocus && filter !== 'trash') params.set('group', 'projects');
    return params.toString();
  }

  function depth(list) {
    return {
      pages: list.pages,
      projects: Object.fromEntries(list.groups.filter((group) => group.expanded && group.pages > 1)
        .map((group) => [group.projectId, group.pages])),
    };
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

  async function open(params, { signal, etag, depth, returnId }) {
    const first = new URLSearchParams(params);
    if (returnId) first.set('returnId', returnId);
    const data = await requestPage(first, signal, etag);
    if (!data) return null;
    const list = {
      params, returnId, etag: data.etag, inTrash: first.get('filter') === 'trash',
      projects: data.projects, counts: data.counts, total: data.total,
      days: data.days, returnDocument: data.returnDocument, documents: [], groups: [], pages: 0,
    };
    append(list, list, data);
    // Never persist document contents or reuse a cursor from an older revision.
    while (list.nextCursor && list.pages < depth?.pages) append(list, list, await next(list, list, signal));
    for (const group of list.groups) {
      while (group.nextCursor && group.pages < depth?.projects?.[group.projectId]) {
        append(list, group, await next(list, group, signal));
      }
    }
    return list;
  }

  return { parameters, depth, open, next, append };
}
