const required = new Set(['username', 'actions']);

// Place the supplied keys in their existing slots. Hidden columns stay put
// during a move, and new columns retain their natural positions on restore.
function reorder(order, keys) {
  const movable = new Set(keys);
  let next = 0;
  return order.map(key => movable.has(key) ? keys[next++] : key);
}

export function createUserColumns({actor, archived, online, definitions, defaults, storage, onError}) {
  const columns = new Map();
  for (const column of definitions) {
    const key = column?.key;
    if (typeof key !== 'string' || !key || key === 'live' || key === 'selection' || columns.has(key)) continue;
    columns.set(key, column);
  }
  const natural = [...columns.keys()];
  const initial = new Set(defaults);
  const mode = archived ? 'archived' : online ? 'online' : 'standard';
  const view = actor?.admin_view;
  // A delegated view must never overwrite the reseller's own preferences.
  const scope = actor?.id && actor.role && (!view || view.id)
    ? 'nexus.user-columns.v1.' + JSON.stringify([actor.id, actor.role, !!actor.read_only, view?.id ?? null, mode])
    : null;
  const store = () => storage === undefined ? globalThis.window?.localStorage : storage;
  const widths=new Map(),fixed=new Set();
  const validWidth=n=>Number.isInteger(n)&&n>=6&&n<=200;
  let order = natural;
  const chosen = new Set();
  function select(keys) {
    chosen.clear();
    for (const key of order) if (required.has(key) || keys.has(key)) chosen.add(key);
  }
  select(initial);
  if (scope) {
    try {
      const saved = JSON.parse(store()?.getItem(scope) ?? 'null');
      if (Array.isArray(saved?.order) && Array.isArray(saved.visible)) {
        // Collapse older IP and MAC choices into the first visible address
        // position. Retain an explicitly hidden pair across refreshes.
        const address = key => columns.has('ip_mac') && (key==='framed_ip'||key==='mac_address');
        const visibleAddress = saved.visible.some(address);
        const migrate = key => address(key)?'ip_mac':key;
        const prior = saved.order.filter(key=>!address(key)||!visibleAddress||saved.visible.includes(key));
        const known = new Set(prior.map(migrate).filter(key => columns.has(key)));
        const selected = new Set(saved.visible.map(migrate).filter(key => columns.has(key)));
        if (known.size && selected.size) {
          for(const key of natural)if(validWidth(saved.widths?.[key]))widths.set(key,saved.widths[key]);
          if(Array.isArray(saved.fixed))for(const key of saved.fixed)if(widths.has(key))fixed.add(key);
          order = reorder(natural, [...known]);
          for (const key of initial) if (!known.has(key)) selected.add(key);
          select(selected);
        }
      }
    } catch {
      // A malformed value or blocked browser storage leaves defaults intact.
    }
  }
  let warned = false;
  const shown = () => order.filter(key => chosen.has(key));
  function persist(reset = false) {
    if (!scope) return;
    try {
      const target = store();
      if (reset && target.removeItem) target.removeItem(scope);
      else target.setItem(scope, JSON.stringify({order, visible:shown(),...(fixed.size?{fixed:[...fixed]}:{}),...(widths.size?{widths:Object.fromEntries(widths)}:{})}));
    } catch (error) {
      if (warned) return;
      warned = true;
      onError?.(error);
    }
  }
  return {
    chosen,
    width:key=>widths.get(key)??50,
    fixed:key=>fixed.has(key),
    setWidth(key,n,dragged=false){
      if(!columns.has(key)||!validWidth(n))return false;
      if(dragged)fixed.add(key);else fixed.delete(key);
      if(!dragged&&n===50)widths.delete(key);else widths.set(key,n);
      persist();
      return true;
    },
    visible: () => shown().map(key => columns.get(key)),
    move(fromKey, toKey) {
      const keys = shown(), from = keys.indexOf(fromKey), to = keys.indexOf(toKey);
      if (from < 0 || to < 0 || from === to) return false;
      keys.splice(from, 1);
      keys.splice(to, 0, fromKey);
      order = reorder(order, keys);
      persist();
      return true;
    },
    setVisible(key, on) {
      if (!columns.has(key) || required.has(key) || typeof on !== 'boolean' || chosen.has(key) === on) return false;
      if (on) chosen.add(key);
      else chosen.delete(key);
      persist();
      return true;
    },
    reset() {
      widths.clear();fixed.clear();
      order = natural;
      select(initial);
      persist(true);
    }
  };
}
