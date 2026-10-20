/**
 * m.js v3 — Alpine-compatible UI runtime on a v2 virtual DOM.
 *
 * Templates are HTML strings carrying Alpine directives (x-*, @, :). They are
 * parsed once into a static AST; every redraw evaluates that AST against the
 * current scope to produce VNodes, and the diff applies the minimum set of
 * DOM operations. Redrawing with unchanged state is a no-op.
 *
 * Directives: x-data, x-bind, x-on, x-text, x-html, x-model, x-show,
 *   x-transition (x-show only), x-for, x-if, x-init, x-effect, x-ref,
 *   x-cloak, x-ignore, x-mount, x-component
 * Magics: $store, $el, $dispatch, $watch, $refs, $nextTick
 * Shorthands: @click → x-on:click, :class → x-bind:class; m-* aliases work.
 */

import { Router } from './router.js';
import { createStore as createZustandStore } from './store.js';
import {
  Component,
  ComponentVNode,
  FragmentVNode,
  delayedLifecycleEvents,
  longestIncreasingSubsequence,
  setDebug as setVdomDebug,
  updateNodes,
} from './vdom.js';
import { parseElement, parseTemplate } from './parse.js';
import { buildFragment, buildTemplate } from './build.js';
import {
  componentRegistry,
  dataRegistry,
  evaluate,
  evaluateAction,
  getStoresRoot,
  setDebug as setScopeDebug,
  storeBucket,
} from './scope.js';
import {
  bumpRedrawCount,
  drainAfterRender,
  effect,
  flushSync,
  onInvalidate,
  reactive,
  scheduleFrame,
  takeDrawCalls,
  takePerfStats,
} from './reactive.js';

const VERSION = '3.6.1';

export {
  reactive,
  effect,
  flushSync,
  takeDrawCalls,
  takePerfStats,
  longestIncreasingSubsequence,
};

// ---------------------------------------------------------------------------
// Root state
// ---------------------------------------------------------------------------

let rootEl = null;
let rootFactory = null;
let rootInstance = null;
let rootCtx = null;
let oldRoot = null;

let renderCount = 0;
let refreshRequestCount = 0;
let alreadyRedrawing = false;
let deferredBatchRedraw = false;
let deferredQueued = false;

// Debug throttle: `window.__M_REDRAW_CAP__ = 4` → at most 4 redraws/sec.
// Excess calls are dropped; one trailing redraw is scheduled so the latest
// state still paints. Unset / 0 / NaN = unlimited (production default).
let lastRedrawAt = 0;
let trailingRedrawTimer = 0;
let redrawsDropped = 0;

function redrawCap() {
  const g = typeof globalThis !== 'undefined' ? globalThis : null;
  const n = g ? Number(g.__M_REDRAW_CAP__) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function noteRedrawDropped() {
  redrawsDropped++;
  const g = typeof globalThis !== 'undefined' ? globalThis : null;
  if (g) g.__M_REDRAW_DROPPED__ = redrawsDropped;
}

function scheduleTrailingRedraw(waitMs) {
  if (trailingRedrawTimer) return;
  trailingRedrawTimer = setTimeout(() => {
    trailingRedrawTimer = 0;
    M.redraw();
  }, Math.max(0, waitMs));
}

function consumeRedrawSlot() {
  const cap = redrawCap();
  if (!cap) return true;
  const now =
    typeof performance !== 'undefined' && performance.now
      ? performance.now()
      : Date.now();
  const minInterval = 1000 / cap;
  if (now - lastRedrawAt >= minInterval) {
    lastRedrawAt = now;
    return true;
  }
  noteRedrawDropped();
  scheduleTrailingRedraw(minInterval - (now - lastRedrawAt));
  return false;
}

/** Extra mount points created by initTree() (progressive enhancement). */
const mounts = new Set();

function instantiate(configOrFactory, attrs = {}) {
  let config =
    typeof configOrFactory === 'function'
      ? configOrFactory(attrs)
      : configOrFactory;
  if (config == null || typeof config !== 'object') {
    config = { template: String(config ?? '') };
  }
  if (typeof config === 'function') config = config(attrs);
  if (!config.template) config.template = '';
  config.$attrs = attrs;
  return reactive(config);
}

function renderRoot() {
  if (!rootInstance) return null;
  return buildTemplate(rootInstance.template || '', rootInstance, rootCtx);
}

function drainLifecycle() {
  // Hooks never run inside the diff — a hook that redraws cannot re-enter a
  // half-updated tree.
  const hooks = delayedLifecycleEvents.splice(0, delayedLifecycleEvents.length);
  for (const hook of hooks) {
    try {
      hook();
    } catch (e) {
      console.error('[m] lifecycle', e);
    }
  }
}

/**
 * Reconcile `old` → a freshly built fragment against `parent`, with
 * self-healing. The healthy path is the plain diff. When a render throws
 * (a bug, or DOM mutated out-of-band in a way the leaf guards cannot absorb
 * — e.g. an entire subtree vanished), the corrupt tree is NEVER retried:
 * retrying replays the same throwing diff on every redraw, forever (observed
 * live: one wedged redraw fired NotFoundError once per animation frame and
 * killed any caller of M.redraw() mid-flow). Recovery instead tears down
 * BOTH trees best-effort (component destroy hooks run here), rebuilds from
 * scratch, and re-inserts. A rebuild that also throws is quarantined (the
 * caller's old tree becomes null) so the next redraw starts clean; recovery
 * guarantees the redraw loop stays alive and converges — not pixel-perfect
 * DOM under active corruption.
 *
 * Returns the fragment the caller must store as its new old tree (null ⇒
 * full rebuild next redraw).
 */
function reconcileHealed(parent, old, build, nextSibling, label) {
  let next = null;
  try {
    next = build();
    updateNodes(parent, old, next, nextSibling);
    return next;
  } catch (e) {
    console.error(
      `[m] redraw: ${label} render failed — rebuilding from scratch (the corrupt tree is never retried)`,
      e,
    );
  }
  if (next) {
    // The partial new tree: whatever it managed to insert comes down.
    try {
      FragmentVNode._delete(next, parent);
    } catch (e2) {
      console.error('[m] redraw: recovery teardown (new) failed', e2);
    }
  }
  if (old) {
    // The corrupt old tree: already-deleted subtrees are absorbed by the
    // guarded leaf deletes; what remains comes down here.
    try {
      FragmentVNode._delete(old, parent);
    } catch (e3) {
      console.error('[m] redraw: recovery teardown (old) failed', e3);
    }
  }
  try {
    next = build();
    updateNodes(parent, null, next, nextSibling);
    return next;
  } catch (e4) {
    console.error(
      `[m] redraw: ${label} rebuild failed — quarantined until the next redraw`,
      e4,
    );
    if (next) {
      try {
        FragmentVNode._delete(next, parent);
      } catch (_) {}
    }
    return null;
  }
}

function performRedraw() {
  bumpRedrawCount();
  if (rootEl && rootFactory) {
    if (!rootInstance) {
      rootInstance = instantiate(rootFactory());
      rootCtx = { refs: {}, getEl: () => rootEl };
    }
    oldRoot = reconcileHealed(rootEl, oldRoot, renderRoot, null, 'root');
  }
  for (const mount of [...mounts]) {
    mount.old = reconcileHealed(
      mount.parent,
      mount.old,
      () => buildFragment(mount.ast, mount.scope, mount.ctx),
      mount.nextSibling,
      'mount',
    );
  }
  drainLifecycle();
  renderCount++;
  // $nextTick callbacks run last: the DOM is committed and hooks have fired.
  drainAfterRender();
}

// ---------------------------------------------------------------------------
// Component mount helper (x-mount / M.mount)
// ---------------------------------------------------------------------------

const instanceCache = new Map();

function clearInstances() {
  for (const inst of instanceCache.values()) {
    if (typeof inst.destroy === 'function') {
      try {
        inst.destroy();
      } catch (_) {}
    }
  }
  instanceCache.clear();
}

// ---------------------------------------------------------------------------
// Progressive enhancement: initTree over server-rendered DOM
// ---------------------------------------------------------------------------

/**
 * Take over a live element: its markup is parsed into an AST, rebuilt as
 * VNodes and swapped in. The returned element is the built one — the original
 * node is replaced, not adopted.
 */
export function initTree(el, scope) {
  const root = el === document ? document.body : el;
  if (!root) return root;

  if (root === document.body || root.tagName === 'BODY') {
    // Enhance each child independently so <body> itself is left alone.
    const out = [];
    for (const child of [...root.children]) out.push(initTree(child, scope));
    return out[0] ?? root;
  }

  const ast = [parseElement(root)].filter(Boolean);
  const ctx = { refs: {}, getEl: () => null };
  const mount = {
    ast,
    scope: scope ?? {},
    ctx,
    parent: root.parentNode,
    nextSibling: root.nextSibling,
    old: null,
  };
  if (!mount.parent) return root;
  root.remove();

  const next = buildFragment(ast, mount.scope, ctx);
  updateNodes(mount.parent, null, next, mount.nextSibling);
  mount.old = next;
  mounts.add(mount);
  drainLifecycle();

  const first = next._siblings[next._keys[0]]?.vnode;
  const dom = first?._getNextSibling()?.dom ?? null;
  if (dom) mount.el = dom;
  return dom ?? root;
}

/** Tear down a subtree mounted by initTree(). */
export function destroyTree(el) {
  for (const mount of [...mounts]) {
    if (!mount.old) continue;
    if (mount.el === el || (el && mount.el && el.contains(mount.el))) {
      FragmentVNode._delete(mount.old, mount.parent);
      mounts.delete(mount);
    }
  }
}

// ---------------------------------------------------------------------------
// M
// ---------------------------------------------------------------------------

export const M = {
  version: VERSION,

  set debug(on) {
    setVdomDebug(on);
    setScopeDebug(on);
  },

  /** Register a named x-data component factory. */
  data(name, factory) {
    dataRegistry.set(name, factory);
    return factory;
  },

  /**
   * Register a named widget whose template the callee owns.
   * Use with `<span x-component="prio" :priority="c.priority"></span>`.
   *
   * `def` is either a `{ props, template, ...state }` object (shared proto)
   * or a factory `(props) => ({ template, ... })` run once per instance.
   */
  component(name, def) {
    if (def === undefined) return componentRegistry.get(name);
    componentRegistry.set(name, def);
    return def;
  },

  /** Define or read a global store. */
  store(name, value) {
    const bucket = storeBucket();
    const root = getStoresRoot();
    if (value === undefined) return root[name];

    const existing = bucket.get(name);
    if (existing) {
      // merge new methods onto existing state (keep data)
      const incoming = typeof value === 'function' ? value() : value;
      for (const k of Object.keys(incoming)) {
        if (typeof incoming[k] === 'function') existing[k] = incoming[k];
        else if (!(k in existing)) existing[k] = incoming[k];
      }
      root[name] = existing;
      return existing;
    }
    const data = typeof value === 'function' ? value() : value;
    const proxy = reactive(
      data && typeof data === 'object' ? data : { value: data },
    );
    bucket.set(name, proxy);
    root[name] = proxy;
    if (typeof proxy.init === 'function') queueMicrotask(() => proxy.init());
    return proxy;
  },

  /** Start M over existing markup (progressive enhancement). */
  start(root = document) {
    installCloakStyle();
    return initTree(root === document ? document.body : root);
  },

  initTree,
  destroyTree,

  // m.js extras
  Router,
  createStore: createZustandStore,

  /** Mount a root component factory (Router-friendly). */
  mount(el, factory) {
    rootEl = typeof el === 'string' ? document.querySelector(el) : el || document.body;
    rootFactory =
      factory != null
        ? typeof factory === 'function'
          ? factory
          : () => factory
        : () => Router.render();

    installCloakStyle();

    Router.onChange(() => {
      clearInstances();
      rootInstance = null;
      rootCtx = null;
      M.deferredBatchRedraw();
    });
    Router.start();
    M.redraw();
    return rootInstance;
  },

  unmount() {
    if (rootEl && oldRoot) FragmentVNode._delete(oldRoot, rootEl);
    for (const mount of [...mounts]) {
      if (mount.old) FragmentVNode._delete(mount.old, mount.parent);
    }
    mounts.clear();
    clearInstances();
    oldRoot = null;
    rootEl = null;
    rootFactory = null;
    rootInstance = null;
    rootCtx = null;
    Router.stop();
  },

  /**
   * Diff the current tree against the DOM. Re-entrancy collapses to a single
   * follow-up pass; a redraw with unchanged state performs no DOM writes.
   */
  redraw() {
    refreshRequestCount++;
    if (alreadyRedrawing) {
      deferredBatchRedraw = true;
      return;
    }
    if (!consumeRedrawSlot()) return;
    alreadyRedrawing = true;
    try {
      performRedraw();
    } finally {
      alreadyRedrawing = false;
    }
    if (deferredBatchRedraw) {
      deferredBatchRedraw = false;
      M.redraw();
    }
  },

  /**
   * Use from inside lifecycle callbacks. Re-entrant: call many times, only one
   * draw occurs. If already drawing, waits until the current pass is done.
   */
  deferredBatchRedraw() {
    if (alreadyRedrawing) {
      deferredBatchRedraw = true;
      return;
    }
    if (deferredQueued) return;
    deferredQueued = true;
    scheduleFrame(() => {
      deferredQueued = false;
      M.redraw();
    });
  },

  invalidate() {
    // Drops rendered instances, not store data — remounting must not lose it.
    clearInstances();
    rootInstance = null;
    rootCtx = null;
    oldRoot = null;
  },

  get renderCount() {
    return renderCount;
  },
  get refreshCount() {
    return refreshRequestCount;
  },
  get redrawsDropped() {
    return redrawsDropped;
  },
  /** @deprecated use takePerfStats().flushes */
  get drawCallCount() {
    return takePerfStats().flushes;
  },
  takeDrawCalls,
  takePerfStats,
  flushSync,
  get root() {
    return rootInstance;
  },

  link: Router.link,
  evaluate,
  evaluateAction,
  magic: {},

  // VDOM surface, for tests and advanced use
  Component,
  ComponentVNode,
  parseTemplate,
  buildTemplate,
  updateNodes,
};

function installCloakStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('m-cloak-style')) return;
  const s = document.createElement('style');
  s.id = 'm-cloak-style';
  s.textContent = '[x-cloak],[m-cloak]{display:none !important;}';
  document.head.appendChild(s);
}

// Any reactive write schedules one coalesced redraw. Reads never do, so a
// render cannot invalidate itself — the feedback edge that caused hot loops
// under the effect-per-binding model does not exist here.
onInvalidate(() => {
  if (rootEl || mounts.size) M.deferredBatchRedraw();
});

export default M;

if (typeof window !== 'undefined') {
  window.M = M;
  window.m = M;
}
