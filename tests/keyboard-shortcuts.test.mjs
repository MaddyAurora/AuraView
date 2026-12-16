import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import ts from 'typescript';
import * as tabState from '../src/lib/tabState.ts';
import * as shortcuts from '../src/lib/shortcuts.ts';
import * as toolbarVisibility from '../src/lib/toolbarVisibility.ts';

// Run App's real handlers and effects with native invocations/events stubbed.
async function harness(storage = new Map(), failSave = false) {
  const originals = { window: globalThis.window, HTMLElement: globalThis.HTMLElement };
  const listeners = new Map();
  const native = new Map();
  const calls = [];
  const slots = [];
  let cursor = 0, dirty = false, effects = [], tree;
  class Element { constructor(control = false) { this.control = control; } closest() { return this.control; } }
  globalThis.HTMLElement = Element;
  globalThis.window = { __TAURI_INTERNALS__: {},
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { if (failSave) throw new Error('Storage unavailable'); storage.set(key, value); } },
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); } };
  const hooks = {
    ...React, default: React,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; dirty = true; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ||= { current: initial }; },
    useCallback(fn, deps) {
      const index = cursor++;
      if (!slots[index] || deps.some((value, i) => value !== slots[index].deps[i])) slots[index] = { value: fn, deps };
      return slots[index].value;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || deps.some((value, i) => value !== previous.deps[i])) {
        effects.push(() => { previous?.cleanup?.(); slots[index] = { deps, cleanup: fn() }; });
      }
    },
  };
  const compiled = ts.transpileModule(readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const module = { exports: {} };
  const components = new Map();
  const require = (name) => {
    if (name === 'react') return hooks;
    if (name === './lib/tabState') return tabState;
    if (name === './lib/shortcuts') return shortcuts;
    if (name === './lib/toolbarVisibility') return toolbarVisibility;
    if (name === '@tauri-apps/api/core') return { invoke: async (command, args) => { calls.push({ command, args }); } };
    if (name === '@tauri-apps/api/event') return { listen: async (name, fn) => {
      native.set(name, fn); return () => { if (native.get(name) === fn) native.delete(name); };
    } };
    if (name === './components/Downloads') {
      const component = () => null; components.set('Downloads', component);
      return { Downloads: component, useDownloads: () => [], useDownloadIndicator: () => ({ count: 0, percent: null, complete: false }) };
    }
    if (name.startsWith('./components/')) {
      const key = name.split('/').pop(), component = () => null;
      components.set(key, component); return { [key]: component };
    }
    assert.fail(`Unexpected import: ${name}`);
  };
  new Function('require', 'module', 'exports', compiled)(require, module, module.exports);
  const h = {
    calls, Element,
    get session() { return slots[0]; },
    get tabBar() { return tree.props.children[0].props; },
    get navigation() { return tree.props.children.find((child) => child?.type === components.get('NavigationBar')).props; },
    get downloadsPanel() { return tree.props.children.find((child) => child?.type === components.get('Downloads'))?.props; },
    get downloadsPreview() { return tree.props.children.find((child) => child?.type === components.get('DownloadsPreview'))?.props; },
    get bookmarks() { return tree.props.children.find((child) => child?.type === components.get('BookmarksBar')).props; },
    get aiDock() { return tree.props.children.find((child) => child?.type === components.get('LocalhostDock'))?.props; },
    get webviews() { return tree.props.children.find((child) => child?.type === components.get('WebviewContainer')).props; },
    setSession(session) { slots[0] = session; dirty = true; },
    flush() {
      do {
        cursor = 0; effects = []; dirty = false;
        tree = module.exports.App(); effects.forEach((fn) => fn());
      } while (dirty);
    },
    key(key, mods = {}) {
      const event = { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
        target: new Element(), preventDefault() { this.defaultPrevented = true; }, ...mods };
      listeners.get('keydown')(event); h.flush(); return event;
    },
    event(name, payload) { native.get(name)?.({ payload }); h.flush(); },
    blur() { listeners.get('blur')?.(); h.flush(); },
    storageEvent(key = null) { listeners.get('storage')?.({ key }); h.flush(); },
    dispose() {
      slots.forEach((slot) => slot?.cleanup?.());
      assert.equal(native.size, 0);
      for (const [name, value] of Object.entries(originals)) {
        if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
      }
    },
  };
  h.flush();
  // Native listeners are installed asynchronously, like the actual Tauri API.
  await new Promise((resolve) => setImmediate(resolve));
  return h;
}

test('page new-window requests create background tabs without changing the active tab', async () => {
  const h = await harness();
  try {
    const active = h.session.activeTabId;
    const count = h.session.tabs.length;
    h.event('page-open-background-tab', 'https://example.com/path');
    assert.equal(h.session.activeTabId, active);
    assert.equal(h.session.tabs.length, count + 1);
    assert.equal(h.session.tabs.at(-1).url, 'https://example.com/path');
  } finally { h.dispose(); }
});

test('bookmarks and Local Hub independently restore shown and hidden states after app restart, including keyboard changes', async () => {
  const storage = new Map();
  let h = await harness(storage);
  try {
    assert.equal(h.navigation.showBookmarks, false); assert.equal(h.navigation.showAiDock, false);
    h.navigation.onToggleBookmarks(); h.navigation.onToggleAiDock(); h.flush();
    h.dispose(); h = await harness(storage);
    assert.equal(h.navigation.showBookmarks, true); assert.equal(h.navigation.showAiDock, true);
    assert.equal(h.bookmarks.visible, true); assert.ok(h.aiDock);
    h.key('d', { ctrlKey: true });
    h.dispose(); h = await harness(storage);
    assert.equal(h.navigation.showBookmarks, true); assert.equal(h.navigation.showAiDock, false);
    h.navigation.onToggleBookmarks(); h.flush();
    h.dispose(); h = await harness(storage);
    assert.equal(h.navigation.showBookmarks, false); assert.equal(h.navigation.showAiDock, false);
    h.navigation.onToggleAiDock(); h.flush();
    h.dispose(); h = await harness(storage);
    assert.equal(h.navigation.showBookmarks, false); assert.equal(h.navigation.showAiDock, true);
  } finally { h.dispose(); }
});

test('restoring app preferences refreshes visibility while unrelated website storage events leave it alone', async () => {
  const storage = new Map();
  const h = await harness(storage);
  try {
    storage.set(toolbarVisibility.TOOLBAR_VISIBILITY_KEY, JSON.stringify({ showAiDock: true, showBookmarks: true }));
    h.storageEvent('unrelated-website-key');
    assert.equal(h.navigation.showBookmarks, false); assert.equal(h.navigation.showAiDock, false);
    h.storageEvent();
    assert.equal(h.navigation.showBookmarks, true); assert.equal(h.navigation.showAiDock, true);
  } finally { h.dispose(); }
});

test('failed visibility saves preserve the current layout and a malformed preference does not prevent startup', async () => {
  const storage = new Map([[toolbarVisibility.TOOLBAR_VISIBILITY_KEY, '{invalid']]);
  const h = await harness(storage, true);
  try {
    h.navigation.onToggleBookmarks(); h.navigation.onToggleAiDock(); h.flush();
    assert.equal(h.navigation.showBookmarks, false); assert.equal(h.navigation.showAiDock, false);
    assert.equal(storage.get(toolbarVisibility.TOOLBAR_VISIBILITY_KEY), '{invalid');
  } finally { h.dispose(); }
});

test('keyboard tab actions cycle, select numbers, close, and reopen in the real App', async () => {
  const h = await harness();
  try {
    for (let i = 0; i < 9; i++) h.key('t', { ctrlKey: true });
    const ids = h.session.tabs.map((tab) => tab.id);
    assert.equal(ids.length, 10);
    h.key('Tab', { ctrlKey: true }); assert.equal(h.session.activeTabId, ids[0]);
    h.key('Tab', { ctrlKey: true, shiftKey: true }); assert.equal(h.session.activeTabId, ids[9]);
    for (let i = 1; i <= 8; i++) {
      h.key(String(i), { ctrlKey: true }); assert.equal(h.session.activeTabId, ids[i - 1]);
    }
    h.key('9', { ctrlKey: true }); assert.equal(h.session.activeTabId, ids[9]);
    h.key('F4', { ctrlKey: true }); assert.equal(h.session.tabs.length, 9);
    assert.equal(h.calls.at(-1).command, 'close_browser_views');
    h.key('F4', { ctrlKey: true, shiftKey: true });
    assert.equal(h.session.tabs.length, 10);
    assert.notEqual(h.session.activeTabId, ids[9]);
    assert.equal(h.session.closedTabs.length, 0);
  } finally { h.dispose(); }
});

test('new blank tabs request address focus for the plus button and both Ctrl+T routes until native layout is ready', async () => {
  const h = await harness();
  try {
    assert.equal(h.navigation.autoFocus, false);
    h.tabBar.onNewTab(); h.flush();
    const first = h.session.activeTabId;
    assert.equal(h.navigation.autoFocus, true);
    assert.equal(h.webviews.focusAddress, true, 'native page creation must preserve address focus');
    h.key('t', { ctrlKey: true });
    const second = h.session.activeTabId;
    h.webviews.onLayoutReady(first); h.flush();
    assert.equal(h.navigation.autoFocus, true, 'a stale layout cannot consume the newer focus request');
    h.webviews.onLayoutReady(second); h.flush();
    assert.equal(h.webviews.focusAddress, false, 'focus is requested only once');
    h.event('webview-status', { tabId: second, pane: 'primary', url: 'https://www.google.com/', isLoading: false });
    assert.equal(h.navigation.autoFocus, false, 'page loads must not refocus or select text while typing');
    h.event('browser-shortcut', { action: 'new-tab' });
    assert.equal(h.navigation.autoFocus, true);
    h.navigation.onNavigate('https://example.com/typed'); h.flush();
    assert.equal(h.navigation.autoFocus, false);
    h.event('history-open-url', 'https://example.com/from-history');
    assert.equal(h.navigation.autoFocus, false, 'opening a supplied URL keeps page focus');
    assert.equal(h.webviews.focusAddress, false);
    h.tabBar.onNewTab(); h.flush();
    h.tabBar.onSelectTab(first); h.flush();
    assert.equal(h.navigation.autoFocus, false, 'switching tabs does not request address focus');
  } finally { h.dispose(); }
});

test('selected text fills the owning address field without navigation, including moved and split pages', async () => {
  const h = await harness();
  try {
    const original = h.session.tabs[0];
    const text = 'https://example.com/selected?x=1&y=two';
    const calls = h.calls.length;
    h.event('page-selection-fill-address', { view: tabState.tabPageView(original, 'primary'), text });
    assert.equal(h.navigation.fillRequest.text, text);
    assert.equal(h.session.tabs[0].url, original.url);
    assert.equal(h.calls.length, calls, 'filling the URL must not invoke navigation');
    const firstRequest = h.navigation.fillRequest.id;
    h.navigation.onFillApplied(firstRequest); h.flush();
    assert.equal(h.navigation.fillRequest, undefined);
    const pair = tabState.swapTabPages(tabState.enableTabSplit(original, 'selected-right'));
    h.setSession({ tabs: [pair], activeTabId: pair.id }); h.flush();
    const right = tabState.tabPageView(pair, 'secondary');
    h.event('page-selection-fill-address', { view: right, text: 'selected right pane' });
    assert.deepEqual(h.webviews.addressFill.view, right);
    assert.equal(h.webviews.addressFill.text, 'selected right pane');
    assert.equal(h.navigation.fillRequest, undefined, 'the shared toolbar must not receive split selections');
    const secondRequest = h.webviews.addressFill.id;
    h.webviews.onFillApplied(firstRequest); h.flush();
    assert.equal(h.webviews.addressFill.id, secondRequest, 'stale address effects cannot clear a newer selection');
    h.webviews.onFillApplied(secondRequest); h.flush();
    h.event('page-selection-fill-address', { view: { tabId: 'closed', pane: 'primary' }, text: 'stale' });
    assert.equal(h.webviews.addressFill, undefined);
    h.event('page-selection-open-url', 'https://www.bing.com/search?q=selected+text');
    assert.equal(h.session.tabs.at(-1).url, 'https://www.bing.com/search?q=selected+text');
    assert.equal(h.navigation.autoFocus, false, 'search results should focus their page');
  } finally { h.dispose(); }
});

test('download history previews on hover, closes on leave, and stays open only when pinned', async () => {
  const h = await harness();
  try {
    assert.equal(h.downloadsPanel, undefined);
    h.navigation.onHoverDownloads(true); h.flush();
    assert.equal(h.downloadsPanel, undefined, 'hovering never inserts a panel into the browser layout');
    assert.equal(h.downloadsPreview.visible, true); assert.equal(h.navigation.downloadsPinned, false);
    h.navigation.onHoverDownloads(false); h.flush();
    h.event('downloads-preview-hover', true);
    await new Promise((resolve) => setTimeout(resolve, 300)); h.flush();
    assert.equal(h.downloadsPreview.visible, true, 'entering the preview cancels the pending close');
    h.event('downloads-preview-hover', false);
    await new Promise((resolve) => setTimeout(resolve, 300)); h.flush();
    assert.equal(h.downloadsPreview.visible, false);
    h.navigation.onHoverDownloads(true); h.flush();
    h.navigation.onToggleDownloads(); h.flush();
    h.navigation.onHoverDownloads(false); h.flush();
    assert.ok(h.downloadsPanel); assert.equal(h.navigation.downloadsPinned, true);
    assert.equal(h.downloadsPreview.visible, false, 'pinning replaces the overlay with the resizing panel');
    h.blur(); assert.ok(h.downloadsPanel, 'a pinned panel survives window blur');
    h.navigation.onToggleDownloads(); h.flush(); assert.equal(h.downloadsPanel, undefined);
    h.navigation.onHoverDownloads(true); h.flush();
    h.event('downloads-preview-hover', false);
    await new Promise((resolve) => setTimeout(resolve, 300)); h.flush();
    assert.equal(h.downloadsPreview.visible, false);
    h.navigation.onToggleDownloads(); h.flush();
    h.downloadsPanel.onClose(); h.flush(); assert.equal(h.downloadsPanel, undefined);
  } finally { h.dispose(); }
});

test('Local Hub editors block browser shortcuts until their native window closes', async () => {
  const h = await harness();
  try {
    h.navigation.onToggleAiDock(); h.flush();
    assert.ok(h.aiDock);
    const count = h.session.tabs.length;
    h.aiDock.onDialogChange(true); h.flush();
    h.key('t', { ctrlKey: true });
    h.event('browser-shortcut', { action: 'new-tab' });
    assert.equal(h.session.tabs.length, count);
    h.aiDock.onDialogChange(false); h.flush();
    h.key('t', { ctrlKey: true });
    assert.equal(h.session.tabs.length, count + 1);
  } finally { h.dispose(); }
});

test('page shortcuts target the focused split pane from the UI and native event source', async () => {
  const h = await harness();
  try {
    const pair = tabState.enableTabSplit(tabState.createTab('pair'), 'right');
    h.setSession({ tabs: [pair], activeTabId: 'pair' }); h.flush();
    const right = tabState.tabPageView(pair, 'secondary');
    h.event('browser-focus', right);
    for (const [key, modifiers, action] of [
      ['Escape', {}, 'stop'], ['f', { ctrlKey: true }, 'find'],
      ['g', { ctrlKey: true }, 'find-next'], ['G', { ctrlKey: true, shiftKey: true }, 'find-previous'],
      [' ', {}, 'scroll-down'], [' ', { shiftKey: true }, 'scroll-up'],
      ['p', { ctrlKey: true }, 'print'], ['s', { ctrlKey: true }, 'save'],
      ['F11', {}, 'fullscreen'], ['F12', {}, 'devtools'],
    ]) {
      assert.equal(h.key(key, modifiers).defaultPrevented, true);
      assert.deepEqual(h.calls.at(-1), { command: 'browser_page_action', args: { ...right, action } });
    }
    for (const key of ['F5', 'r']) {
      h.key(key, { ctrlKey: true });
      assert.deepEqual(h.calls.at(-1), { command: 'reload_browser_view', args: right });
    }
    const left = tabState.tabPageView(pair, 'primary');
    h.event('browser-shortcut', { action: 'save', view: left });
    assert.deepEqual(h.calls.at(-1).args, { ...left, action: 'save' });
    h.event('browser-shortcut', { action: 'new-tab', view: right });
    h.key('p', { ctrlKey: true });
    assert.deepEqual(h.calls.at(-1).args, { tabId: h.session.activeTabId, pane: 'primary', action: 'print' });
  } finally { h.dispose(); }
});

test('shortcuts preserve input/control spaces, composed text, handled events and unrelated modifiers', async () => {
  const h = await harness();
  try {
    assert.equal(h.calls.at(-1).command, 'browser_settings_ready');
    h.calls.length = 0;
    for (const mods of [{ target: new h.Element(true) }, { isComposing: true }, { defaultPrevented: true }]) {
      h.key(' ', mods); assert.equal(h.calls.length, 0);
    }
    assert.equal(h.key('t', { ctrlKey: true, altKey: true }).defaultPrevented, undefined);
    assert.equal(h.key('T', { ctrlKey: true, shiftKey: true }).defaultPrevented, undefined);
    assert.equal(h.session.tabs.length, 1);
    h.key('8', { ctrlKey: true }); assert.equal(h.session.activeTabId, 'tab-1');
    h.key('F4', { ctrlKey: true }); assert.equal(h.session.tabs.length, 1);
  } finally { h.dispose(); }
});

test('History opens the selected saved URL in a new tab and clearing it forgets closed tabs only', async () => {
  const h = await harness();
  try {
    const initial = h.session.tabs[0];
    h.event('history-open-url', 'https://example.com/from-history'); h.flush();
    assert.equal(h.session.tabs.length, 2);
    assert.equal(h.session.tabs.find((tab) => tab.id === h.session.activeTabId).url, 'https://example.com/from-history');
    h.tabBar.onCloseTab(initial.id); h.flush();
    assert.equal(h.session.closedTabs.length, 1);
    h.event('browser-history-cleared'); h.flush();
    assert.deepEqual(h.session.closedTabs, []);
    assert.equal(h.session.tabs[0].url, 'https://example.com/from-history');
  } finally { h.dispose(); }
});

test('bookmarks use the focused split page, ignore stale focus, and block browser shortcuts while editing', async () => {
  const h = await harness();
  try {
    const pair = tabState.enableTabSplit(tabState.createTab('pair', 'https://example.com/left'), 'right');
    pair.split = { ...pair.split, title: 'Right page', url: 'https://example.org/right' };
    h.setSession({ tabs: [pair], activeTabId: 'pair' }); h.flush();
    h.event('browser-focus', tabState.tabPageView(pair, 'secondary'));
    assert.equal(h.bookmarks.getCurrentPage().title, 'Right page');
    h.bookmarks.onOpen('https://example.org/saved'); h.flush();
    assert.deepEqual(h.calls.at(-1).args, { ...tabState.tabPageView(pair, 'secondary'), url: 'https://example.org/saved' });
    h.bookmarks.onDialogChange(true); h.flush();
    assert.equal('overlayOpen' in h.webviews, false);
    const callCount = h.calls.length;
    h.key('t', { ctrlKey: true });
    h.event('browser-shortcut', { action: 'close-tab' });
    h.event('browser-shortcut', { action: 'split' });
    assert.equal(h.session.tabs.length, 1);
    assert.equal(h.session.tabs[0].splitEnabled, true);
    assert.equal(h.calls.length, callCount);
    h.bookmarks.onDialogChange(false); h.flush();
    assert.equal('overlayOpen' in h.webviews, false);
    h.bookmarks.onOpen('https://example.net/new', true); h.flush();
    assert.equal(h.session.tabs.length, 2);
    assert.equal(h.bookmarks.getCurrentPage().url, 'https://example.net/new');
  } finally { h.dispose(); }
});

test('closing a split page from the tab bar retires only its native view', async () => {
  const h = await harness();
  try {
    for (const pane of ['primary', 'secondary']) {
      const pair = tabState.swapTabPages(tabState.enableTabSplit(tabState.createTab('pair'), 'right'));
      h.setSession({ tabs: [pair], activeTabId: pair.id }); h.flush();
      h.calls.length = 0;
      h.tabBar.onCloseTabPage(pair.id, pane, { stopPropagation() {} }); h.flush();
      assert.deepEqual(h.calls, [{ command: 'close_browser_views', args: { views: [tabState.tabPageView(pair, pane)] } }]);
      assert.equal(h.session.tabs.length, 1);
      assert.deepEqual(tabState.tabViews(h.session.tabs[0]), [tabState.tabPageView(pair, pane === 'primary' ? 'secondary' : 'primary')]);
    }
    h.calls.length = 0;
    h.tabBar.onCloseTabPage(h.session.activeTabId, 'primary', { stopPropagation() {} }); h.flush();
    assert.equal(h.session.tabs.length, 1);
    assert.deepEqual(h.calls, []);
  } finally { h.dispose(); }
});

test('reopening restores split URLs, order and ratio with fresh identities and bounded LIFO history', () => {
  const pair = { ...tabState.enableTabSplit(tabState.createTab('pair', 'https://example.com/left'), 'right'),
    splitReversed: true, splitRatio: 0.7 };
  pair.split.url = 'https://example.com/right';
  const other = tabState.createTab('other');
  const closed = tabState.closeTab({ tabs: [pair, other], activeTabId: 'pair' }, 'pair');
  const reopened = tabState.reopenTab(tabState.toggleSessionSplit(tabState.addTab(closed, tabState.createTab('new'))));
  assert.equal(reopened.tabs[0].url, pair.url);
  assert.equal(reopened.tabs[0].split.url, pair.split.url);
  assert.equal(reopened.tabs[0].splitReversed, true);
  assert.equal(reopened.tabs[0].splitRatio, 0.7);
  assert.notDeepEqual(tabState.tabViews(reopened.tabs[0]), tabState.tabViews(pair));
  assert.equal(reopened.tabs[0].canGoBack, false);
  let session = { tabs: Array.from({ length: 25 }, (_, i) => tabState.createTab(`t${i}`)), activeTabId: 't24' };
  for (let i = 24; i >= 1; i--) session = tabState.closeTab(session, `t${i}`);
  assert.equal(session.closedTabs.length, 20);
  assert.equal(tabState.reopenTab(session).closedTabs.length, 19);
  assert.equal(tabState.reopenTab({ tabs: [other], activeTabId: 'other' }).tabs[0], other);
});

test('tab menu refresh, mute and duplicate target a background split page without changing its partner', async () => {
  const h = await harness();
  try {
    const pair = tabState.swapTabPages(tabState.enableTabSplit(tabState.createTab('pair'), 'right'));
    pair.split = { ...pair.split, url: 'https://example.com/video', title: 'Video', canGoBack: true };
    const other = tabState.createTab('other');
    h.setSession({ tabs: [pair, other], activeTabId: 'other' }); h.flush();
    const view = tabState.tabPageView(pair, 'secondary');
    h.tabBar.onTabMenuAction('refresh', 'right'); h.flush();
    assert.deepEqual(h.calls.at(-1), { command: 'reload_browser_view', args: view });
    assert.equal(h.session.activeTabId, 'other');
    h.tabBar.onTabMenuAction('mute', 'right'); h.flush();
    assert.deepEqual(h.calls.at(-1), { command: 'set_browser_muted', args: { ...view, muted: true } });
    assert.equal(h.session.tabs[0].split.isMuted, true);
    assert.equal(h.session.tabs[0].isMuted, undefined);
    h.tabBar.onTabMenuAction('duplicate', 'right'); h.flush();
    const duplicate = h.session.tabs[1];
    assert.equal(duplicate.url, pair.split.url);
    assert.equal(duplicate.title, 'Video');
    assert.equal(duplicate.isMuted, true);
    assert.equal(duplicate.inputUrl, duplicate.url);
    assert.equal(duplicate.canGoBack, false);
    assert.equal(duplicate.split, undefined);
    assert.equal(duplicate.view, undefined);
    assert.notEqual(duplicate.id, 'right');
    assert.equal(h.session.activeTabId, duplicate.id);
    assert.equal(h.session.tabs[0].splitReversed, true);
    assert.equal(h.session.tabs[0].split.canGoBack, true);
    h.tabBar.onTabMenuAction('mute', 'right'); h.flush();
    assert.equal(h.session.tabs[0].split.isMuted, false);
    assert.equal(h.session.tabs[1].isMuted, true);
    const callCount = h.calls.length;
    h.tabBar.onTabMenuAction('refresh', 'already-closed'); h.flush();
    assert.equal(h.calls.length, callCount);
    h.setSession(tabState.separateTabSplit(h.session, 'pair')); h.flush();
    h.tabBar.onTabMenuAction('refresh', 'right'); h.flush();
    assert.deepEqual(h.calls.at(-1), { command: 'reload_browser_view', args: view });
  } finally { h.dispose(); }
});

test('directional tab closing keeps the clicked split group, retires every removed view, and reopens in order', async () => {
  const h = await harness();
  try {
    for (const side of ['left', 'right']) {
      const tabs = [tabState.createTab('left'), tabState.enableTabSplit(tabState.createTab('pair'), 'right-page'),
        tabState.enableTabSplit(tabState.createTab('other-pair'), 'other-right'), tabState.createTab('last')];
      const closing = side === 'left' ? tabs.slice(0, 1) : tabs.slice(2);
      h.setSession({ tabs, activeTabId: side === 'left' ? 'left' : 'last' }); h.flush();
      h.calls.length = 0;
      h.tabBar.onTabMenuAction(`close-${side}`, 'right-page'); h.flush();
      assert.deepEqual(h.calls, [{ command: 'close_browser_views', args: { views: closing.flatMap(tabState.tabViews) } }]);
      assert.ok(h.session.tabs.includes(tabs[1]));
      assert.ok(h.session.tabs.some((tab) => tab.id === h.session.activeTabId));
      assert.equal(h.tabBar.canReopenTab, true);
      for (const closed of closing) {
        h.tabBar.onTabMenuAction('reopen', 'right-page'); h.flush();
        const restored = h.session.tabs.find((tab) => tab.id === h.session.activeTabId);
        assert.equal(restored.url, closed.url);
        assert.equal(restored.splitEnabled, closed.splitEnabled);
        assert.notEqual(restored.id, closed.id);
      }
      assert.deepEqual(h.session.tabs.map((tab) => Boolean(tab.splitEnabled)), [false, true, true, false]);
      assert.equal(h.tabBar.canReopenTab, false);
    }
    const last = tabState.createTab('single');
    h.setSession({ tabs: [last], activeTabId: last.id }); h.flush(); h.calls.length = 0;
    for (const action of ['close-left', 'close-right', 'close', 'reopen']) {
      h.tabBar.onTabMenuAction(action, last.id); h.flush();
      assert.equal(h.session.tabs[0], last);
    }
    assert.deepEqual(h.calls, []);
  } finally { h.dispose(); }
});

test('toolbar zoom shortcuts forward zoom-in, zoom-out, and zoom-reset to the active browser view', async () => {
  const h = await harness();
  try {
    h.calls.length = 0;
    h.key('+', { ctrlKey: true, shiftKey: true });
    assert.deepEqual(h.calls.at(-1), { command: 'browser_page_action', args: { tabId: 'tab-1', pane: 'primary', action: 'zoom-in' } });
    h.key('=', { ctrlKey: true });
    assert.deepEqual(h.calls.at(-1), { command: 'browser_page_action', args: { tabId: 'tab-1', pane: 'primary', action: 'zoom-in' } });
    h.key('-', { ctrlKey: true });
    assert.deepEqual(h.calls.at(-1), { command: 'browser_page_action', args: { tabId: 'tab-1', pane: 'primary', action: 'zoom-out' } });
    h.key('0', { ctrlKey: true });
    assert.deepEqual(h.calls.at(-1), { command: 'browser_page_action', args: { tabId: 'tab-1', pane: 'primary', action: 'zoom-reset' } });
  } finally { h.dispose(); }
});
