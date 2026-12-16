// Cordis-style resource tracking: every hook, RPC route and cleanup belongs to one plugin, unload runs the
// cleanups newest first, and a cleanup that throws stays recorded so a later unload can retry only that one.
export function createHookBus() {
  const pipelines = new Map();
  const rpcRoutes = [];
  const cleanups = new Map();
  const scopes = new Map();

  function trackCleanup(moduleId, fn) {
    if (!moduleId || typeof fn !== 'function') return () => {};
    if (!cleanups.has(moduleId)) cleanups.set(moduleId, []);
    const record = { fn, error: '' };
    cleanups.get(moduleId).push(record);
    return () => {
      const list = cleanups.get(moduleId);
      const idx = list ? list.indexOf(record) : -1;
      if (idx >= 0) list.splice(idx, 1);
      if (list && !list.length) cleanups.delete(moduleId);
    };
  }

  function on(slot, moduleId, handler, { priority = 100 } = {}) {
    if (typeof slot !== 'string' || !slot || typeof moduleId !== 'string' || !moduleId || typeof handler !== 'function') {
      throw new Error('Invalid hook registration');
    }
    if (!pipelines.has(slot)) pipelines.set(slot, []);
    const list = pipelines.get(slot);
    const entry = { moduleId, handler, priority: Number.isFinite(priority) ? priority : 100 };
    list.push(entry);
    list.sort((a, b) => a.priority - b.priority);
    let untrack = () => {};
    const remove = () => {
      untrack();
      const cur = pipelines.get(slot);
      if (!cur) return;
      const idx = cur.indexOf(entry);
      if (idx >= 0) cur.splice(idx, 1);
      if (!cur.length) pipelines.delete(slot);
    };
    untrack = trackCleanup(moduleId, remove);
    return remove;
  }

  function runSync(slot, initialValue, context = {}) {
    const list = pipelines.get(slot);
    if (!list || !list.length) return initialValue;
    let value = initialValue;
    for (const entry of [...list]) {
      try {
        const next = entry.handler(value, context);
        if (next !== undefined) value = next;
      } catch (error) {
        // One module's hook failing must not break the pipeline for the others.
        console.error(`[agy-max] module "${entry.moduleId}" hook ${slot} failed`, error);
      }
    }
    return value;
  }

  async function runAsync(slot, initialValue, context = {}) {
    const list = pipelines.get(slot);
    if (!list || !list.length) return initialValue;
    let value = initialValue;
    for (const entry of [...list]) {
      try {
        const next = await entry.handler(value, context);
        if (next !== undefined) value = next;
      } catch (error) {
        // One module's hook failing must not break the pipeline for the others.
        console.error(`[agy-max] module "${entry.moduleId}" hook ${slot} failed`, error);
      }
    }
    return value;
  }

  function registerRpc(moduleId, matcher, handler) {
    if (typeof moduleId !== 'string' || !moduleId || typeof handler !== 'function') {
      throw new Error('Invalid RPC registration');
    }
    const matchFn = typeof matcher === 'function'
      ? matcher
      : typeof matcher === 'string'
        ? (matcher.endsWith('.') ? method => method.startsWith(matcher) : method => method === matcher)
        : matcher instanceof Set
          ? method => matcher.has(method)
          : Array.isArray(matcher)
            ? method => matcher.includes(method)
            : null;
    if (!matchFn) throw new Error('Invalid RPC matcher');
    const record = { moduleId, matchFn, handler };
    rpcRoutes.push(record);
    let untrack = () => {};
    const remove = () => {
      untrack();
      const idx = rpcRoutes.indexOf(record);
      if (idx >= 0) rpcRoutes.splice(idx, 1);
    };
    untrack = trackCleanup(moduleId, remove);
    return remove;
  }

  function canHandleRpc(method) {
    return typeof method === 'string' && rpcRoutes.some(r => r.matchFn(method));
  }

  async function dispatchRpc(method, request, context = {}) {
    const route = rpcRoutes.find(r => r.matchFn(method));
    if (!route) return { handled: false, reply: undefined };
    const reply = await route.handler(request, context);
    return { handled: true, moduleId: route.moduleId, reply };
  }

  function onUnload(moduleId, fn) {
    return trackCleanup(moduleId, fn);
  }

  // A scope is one loaded instance of a plugin. Once it is disposed, late callbacks from that instance
  // can no longer attach hooks or routes, and anything they try to register is released right away.
  function scope(moduleId) {
    if (typeof moduleId !== 'string' || !moduleId) throw new Error('Invalid plugin scope');
    scopes.get(moduleId)?.dispose();
    const controller = new AbortController();
    const self = { disposed: false, dispose: () => { self.disposed = true; controller.abort(); } };
    scopes.set(moduleId, self);
    const own = id => {
      if (id !== moduleId) throw new Error(`插件 ${moduleId} 不能以 ${id} 的身份注册`);
    };
    const guard = (register, release) => {
      if (!self.disposed) return register();
      try { release?.(); } catch {}
      return () => {};
    };
    return {
      moduleId,
      signal: controller.signal,
      get disposed() { return self.disposed; },
      on: (slot, id, handler, opts) => { own(id); return guard(() => on(slot, id, handler, opts)); },
      registerRpc: (id, matcher, handler) => { own(id); return guard(() => registerRpc(id, matcher, handler)); },
      onUnload: (id, fn) => { own(id); return guard(() => onUnload(id, fn), fn); },
      setInterval: (fn, ms, ...args) => {
        if (self.disposed) return null;
        const handle = setInterval(fn, ms, ...args);
        trackCleanup(moduleId, () => clearInterval(handle));
        return handle;
      },
      setTimeout: (fn, ms, ...args) => {
        if (self.disposed) return null;
        let untrack = () => {};
        const handle = setTimeout((...a) => { untrack(); fn(...a); }, ms, ...args);
        untrack = trackCleanup(moduleId, () => clearTimeout(handle));
        return handle;
      },
      runSync,
      runAsync,
      canHandleRpc,
      dispatchRpc
    };
  }

  async function unload(moduleId) {
    scopes.get(moduleId)?.dispose();
    scopes.delete(moduleId);
    // Stop new calls first, then release resources newest first.
    for (const [slot, list] of pipelines) {
      const kept = list.filter(entry => entry.moduleId !== moduleId);
      if (kept.length) pipelines.set(slot, kept);
      else pipelines.delete(slot);
    }
    for (let i = rpcRoutes.length - 1; i >= 0; i--) {
      if (rpcRoutes[i].moduleId === moduleId) rpcRoutes.splice(i, 1);
    }
    const list = cleanups.get(moduleId) || [];
    cleanups.delete(moduleId);
    return runCleanups(moduleId, list);
  }

  // A replacement instance can be active under the same id. Detach only
  // the failed records before awaiting, leaving new hooks and timers live.
  function retryCleanup(moduleId) {
    const records = cleanups.get(moduleId) || [];
    const live = records.filter(record => !record.error);
    if (live.length) cleanups.set(moduleId, live);
    else cleanups.delete(moduleId);
    return runCleanups(moduleId, records.filter(record => record.error));
  }

  async function runCleanups(moduleId, list) {
    const failed = [];
    for (const record of [...list].reverse()) {
      try {
        await record.fn();
      } catch (error) {
        record.error = String(error?.message || error || 'cleanup failed');
        failed.unshift(record);
      }
    }
    if (failed.length) cleanups.set(moduleId, [...failed, ...(cleanups.get(moduleId) || [])]);
    return { ok: failed.length === 0, failures: failed.map(record => ({ error: record.error })) };
  }

  function pendingCleanups() {
    const out = {};
    for (const [moduleId, list] of cleanups) {
      const errors = list.filter(record => record.error).map(record => ({ error: record.error }));
      if (errors.length) out[moduleId] = errors;
    }
    return out;
  }

  async function clear() {
    const results = {};
    for (const id of registeredModules()) results[id] = await unload(id);
    return results;
  }

  function registeredModules() {
    return [...new Set([
      ...cleanups.keys(),
      ...[...pipelines.values()].flatMap(list => list.map(e => e.moduleId)),
      ...rpcRoutes.map(r => r.moduleId)
    ])];
  }

  return {
    on,
    runSync,
    runAsync,
    registerRpc,
    canHandleRpc,
    dispatchRpc,
    onUnload,
    scope,
    unload,
    retryCleanup,
    pendingCleanups,
    clear,
    registeredModules
  };
}
