(function () {
  function matchesReadFilter(item, filter) {
    return filter === "all" || (filter === "done" ? item.status === "done" : item.status !== "done");
  }

  function comparator(sort, savedOrder = []) {
    const rank = new Map();
    if (sort === "custom" && Array.isArray(savedOrder)) {
      for (const id of savedOrder) if (!rank.has(id)) rank.set(id, rank.size);
    }
    const savedAt = (item) => Number(item.savedAt) || 0;
    return (first, second) => {
      if (sort === "oldest") return savedAt(first) - savedAt(second);
      if (sort === "source") return String(first.source || "").localeCompare(String(second.source || ""));
      if (sort === "custom") {
        const difference = (rank.get(first.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(second.id) ?? Number.MAX_SAFE_INTEGER);
        if (difference) return difference;
      }
      return savedAt(second) - savedAt(first);
    };
  }

  function select(items, { activeProject = "all", archivedIds = new Set(), query = "", filter = "all", sort = "newest", orders = {} } = {}) {
    const search = String(query).trim().toLowerCase();
    const scopedItems = items.filter((item) => {
      if (activeProject === "archive") return archivedIds.has(item.projectId);
      if (archivedIds.has(item.projectId) && activeProject !== item.projectId) return false;
      return !!search || activeProject === "all" || (activeProject === "unfiled" ? !item.projectId : item.projectId === activeProject);
    });
    const visible = scopedItems.filter((item) => matchesReadFilter(item, filter)
      && (!search || [item.title, item.description, item.source, item.url].map((field) => String(field || "")).join(" ").toLowerCase().includes(search)));
    visible.sort(comparator(sort, orders[activeProject || "all"]));
    return { scopedItems, visible };
  }

  function orderedIds(items, savedOrder) {
    return [...items].sort(comparator("custom", savedOrder)).map((item) => item.id);
  }

  function emptyState({ total, scopeCount, count, query, filter, board = false }) {
    if (count) return { kind: "results", reset: false };
    if (!total) return { kind: "collection", title: "quiet", hint: "quietHint", reset: false };
    if (query) return { kind: "search", title: "noMatches", hint: "noMatchesHint", reset: true };
    if (scopeCount && filter !== "all") return { kind: "filter", title: "filterEmpty", hint: "filterEmptyHint", reset: true };
    return board
      ? { kind: "boards", title: "noBoard", hint: "noBoardEmptyHint", reset: false }
      : { kind: "scope", title: "scopeEmpty", hint: "scopeEmptyHint", reset: false };
  }

  function renderEmpty(element, options, translate) {
    const state = emptyState(options);
    element.hidden = state.kind === "results";
    element.dataset.state = state.kind;
    if (!element.hidden) {
      element.querySelector("h2").textContent = translate(state.title);
      element.querySelector("p").textContent = translate(state.hint);
    }
    element.querySelector(".empty-reset").hidden = !state.reset;
  }

  globalThis.LaterOnCollection = { matchesReadFilter, comparator, select, orderedIds, emptyState, renderEmpty };
})();
