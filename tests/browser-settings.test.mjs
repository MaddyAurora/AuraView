import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import ts from 'typescript';
import { fakeClock } from './fixtures/fake-clock.mjs';

function harness() {
  const clock = fakeClock(), slots = [], effects = new Map(), calls = [], pending = [], listeners = new Map();
  let cursor = 0, dirty = false, tree;
  const hooks = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; dirty = true; }]; },
    useRef(initial) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useEffect(effect, deps) { const index = cursor++, previous = effects.get(index);
      if (!previous || deps.some((value, i) => value !== previous.deps[i])) { previous?.cleanup?.(); effects.set(index, { deps, cleanup: effect() }); } },
  };
  const invoke = (command, args) => {
    calls.push({ command, args });
    if (command === 'get_browser_settings') return Promise.resolve({ keepHistory: true, adblockEnabled: true });
    if (command === 'get_browser_zoom') return Promise.resolve({ zoom: 1, percent: 100 });
    if (command === 'set_browser_zoom' || command === 'clear_browser_data' || command === 'set_keep_history' || command === 'set_adblock_enabled') return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    return Promise.resolve();
  };
  const output = { exports: {} };
  const code = ts.transpileModule(readFileSync(new URL('../src/components/BrowserSettings.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const require = (name) => {
    if (name === 'react') return hooks;
    if (name === '../lib/theme') return { readTheme: () => 'aura', saveTheme: (id) => calls.push({ command: 'saveTheme', id }), themes: [{ id: 'aura', name: 'Aura', base: '#090c10', accent: '#22d3ee' }, { id: 'ocean', name: 'Ocean', base: '#071629', accent: '#38bdf8' }] };
    if (name === 'react/jsx-runtime') return { jsx: (type, props) => React.createElement(type, props), jsxs: (type, props) => React.createElement(type, props) };
    if (name === 'lucide-react') return new Proxy({}, { get: () => () => null });
    if (name === '@tauri-apps/api/core') return { invoke };
    if (name === '@tauri-apps/api/event') return { listen: async (name, fn) => { listeners.set(name, fn); return () => { if (listeners.get(name) === fn) listeners.delete(name); }; } };
    assert.fail(`Unexpected import ${name}`);
  };
  const window = { addEventListener() {}, removeEventListener() {} };
  new Function('require', 'module', 'exports', 'window', 'setTimeout', 'clearTimeout', code)(require, output, output.exports, window, clock.setTimeout, clock.clearTimeout);
  const render = () => { let attempts = 0; do { assert.ok(++attempts < 20); cursor = 0; dirty = false; tree = output.exports.BrowserSettingsWindow(); } while (dirty); return tree; };
  const nodes = (predicate) => { const found = []; const visit = (node) => { if (!node || typeof node !== 'object') return;
    if (predicate(node)) found.push(node); React.Children.toArray(node.props?.children).forEach(visit); }; visit(render()); return found; };
  const text = (node) => typeof node === 'string' || typeof node === 'number' ? String(node) : node && typeof node === 'object' ? React.Children.toArray(node.props?.children).map(text).join(' ') : '';
  return { clock, calls, pending, render, text, nodes,
    emit(name, payload) { listeners.get(name)?.({ payload }); },
    button(label) { return nodes((node) => node.type === 'button' && (text(node).includes(label) || node.props['aria-label'] === label))[0]; },
    dispose() { for (const effect of effects.values()) effect.cleanup?.(); },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('theme picker saves the selected theme and updates its selection', async () => {
  const h = harness();
  try {
    h.render(); await settle();
    const radio = (name) => h.nodes((node) => node.props.role === 'radio' && node.props['aria-label'] === name)[0];
    assert.equal(radio('Aura').props['aria-checked'], true);
    radio('Ocean').props.onClick();
    assert.deepEqual(h.calls.at(-1), { command: 'saveTheme', id: 'ocean' });
    assert.equal(radio('Ocean').props['aria-checked'], true);
  } finally { h.dispose(); }
});

test('cleanup asks for confirmation first, supports cancel/Escape, and turns green for five seconds after completion', async () => {
  const h = harness();
  try {
    h.render(); await settle();
    const initialCalls = h.calls.length;
    h.button('Clear browser history').props.onClick();
    assert.equal(h.calls.length, initialCalls, 'clicking cleanup must not clear before confirmation');
    const dialog = h.nodes((node) => node.props.role === 'alertdialog')[0];
    assert.ok(dialog, 'confirmation dialog must appear');
    assert.match(h.text(dialog), /Clear browser history\?/);
    // Cancel dismisses the confirmation without clearing.
    h.button('Cancel').props.onClick();
    assert.equal(h.nodes((node) => node.props.role === 'alertdialog').length, 0);
    assert.equal(h.calls.length, initialCalls);
    // Escape dismisses confirmation without closing Settings; a second Escape closes Settings.
    h.button('Clear browser history').props.onClick();
    h.render().props.onKeyDown({ key: 'Escape' });
    assert.equal(h.nodes((node) => node.props.role === 'alertdialog').length, 0);
    assert.equal(h.calls.some((call) => call.command === 'close_browser_settings'), false);
    // Confirming runs the cleanup and turns green for 5 seconds on completion.
    h.button('Clear browser history').props.onClick();
    h.button('Confirm Clear browser history').props.onClick();
    assert.equal(h.nodes((node) => node.props.role === 'alertdialog').length, 0);
    assert.equal(h.calls.at(-1).command, 'clear_browser_data');
    assert.deepEqual(h.calls.at(-1).args, { action: 'history' });
    assert.equal(h.button('Clear cookies').props.disabled, true);
    assert.doesNotMatch(h.button('Clear browser history').props.className, /emerald/);
    h.pending.shift().resolve(); await settle();
    assert.match(h.button('Clear browser history').props.className, /emerald/);
    h.clock.advance(4999); assert.match(h.button('Clear browser history').props.className, /emerald/);
    h.clock.advance(1); assert.doesNotMatch(h.button('Clear browser history').props.className, /emerald/);
    h.render().props.onKeyDown({ key: 'Escape' });
    assert.equal(h.calls.at(-1).command, 'close_browser_settings');
  } finally { h.dispose(); }
});

test('failed cleanup shows an error without success feedback, and cookies/sessions require confirmation with distinct actions', async () => {
  const h = harness();
  try {
    h.render(); await settle();
    const beforeCookies = h.calls.length;
    h.button('Clear cookies').props.onClick();
    assert.equal(h.calls.length, beforeCookies);
    h.button('Confirm Clear cookies').props.onClick();
    assert.deepEqual(h.calls.at(-1).args, { action: 'cookies' });
    h.pending.shift().reject(new Error('Cleanup failed')); await settle();
    assert.match(h.text(h.nodes((node) => node.props.role === 'alert')[0]), /Cleanup failed/);
    assert.doesNotMatch(h.button('Clear cookies').props.className, /emerald/);
    const beforeSessions = h.calls.length;
    h.button('Clear login sessions').props.onClick();
    assert.equal(h.calls.length, beforeSessions);
    h.button('Confirm Clear login sessions').props.onClick();
    assert.deepEqual(h.calls.at(-1).args, { action: 'sessions' });
    h.pending.shift().resolve(); await settle();
    assert.match(h.button('Clear login sessions').props.className, /emerald/);
  } finally { h.dispose(); }
});

test('history retention changes only after native confirmation and History opens the page', async () => {
  const h = harness();
  try {
    h.render(); await settle();
    h.button('Keep URL history').props.onClick();
    assert.deepEqual(h.calls.at(-1), { command: 'set_keep_history', args: { enabled: false } });
    assert.equal(h.button('Keep URL history').props['aria-checked'], true);
    h.pending.shift().resolve({ keepHistory: false, adblockEnabled: true }); await settle();
    assert.equal(h.button('Keep URL history').props['aria-checked'], false);
    h.button('View visited pages').props.onClick(); await settle();
    assert.equal(h.calls.at(-1).command, 'open_browser_history');
  } finally { h.dispose(); }
});

test('ad blocking starts enabled and changes only after a successful native save', async () => {
  const h = harness();
  try {
    h.render(); await settle();
    assert.equal(h.button('Ad blocking').props['aria-checked'], true);
    h.button('Ad blocking').props.onClick();
    assert.deepEqual(h.calls.at(-1), { command: 'set_adblock_enabled', args: { enabled: false } });
    assert.equal(h.button('Ad blocking').props['aria-checked'], true);
    assert.equal(h.button('Keep URL history').props.disabled, true);
    // A rapid second click cannot start another mutation.
    h.button('Ad blocking').props.onClick();
    assert.equal(h.pending.length, 1);
    h.pending.shift().resolve({ keepHistory: true, adblockEnabled: false }); await settle();
    assert.equal(h.button('Ad blocking').props['aria-checked'], false);
    assert.equal(h.button('Keep URL history').props['aria-checked'], true);
    h.button('Ad blocking').props.onClick();
    h.pending.shift().reject(new Error('Settings could not be saved')); await settle();
    assert.match(h.text(h.nodes(node => node.props.role === 'alert')[0]), /could not be saved/);
    assert.equal(h.button('Ad blocking').props.disabled, false);
  } finally { h.dispose(); }
});

test('zoom controls sit above History, adjust active page zoom, and track live browser zoom events', async () => {
  const h = harness();
  try {
    const root = h.render(); await settle();
    const children = React.Children.toArray(root.props.children);
    const zoomIndex = children.findIndex((child) => h.text(child).includes('Zoom'));
    const historyIndex = children.findIndex((child) => h.text(child).includes('History') && h.text(child).includes('View visited pages'));
    assert.ok(zoomIndex > 0 && historyIndex > zoomIndex, 'Zoom must appear above History in Settings');
    assert.equal(h.text(h.button('Reset zoom')).trim(), '100%');
    assert.equal(h.button('Reset zoom').props.disabled, true);
    h.button('Zoom in').props.onClick();
    assert.deepEqual(h.calls.at(-1), { command: 'set_browser_zoom', args: { action: 'in' } });
    h.pending.shift().resolve({ zoom: 1.25, percent: 125 }); await settle();
    assert.equal(h.text(h.button('Reset zoom')).trim(), '125%');
    assert.equal(h.button('Reset zoom').props.disabled, false);
    h.button('Reset zoom').props.onClick();
    assert.deepEqual(h.calls.at(-1), { command: 'set_browser_zoom', args: { action: 'reset' } });
    h.pending.shift().resolve({ zoom: 1.0, percent: 100 }); await settle();
    assert.equal(h.text(h.button('Reset zoom')).trim(), '100%');
    h.emit('browser-zoom-changed', { zoom: 0.25, percent: 25 });
    assert.equal(h.text(h.button('Reset zoom')).trim(), '25%');
    assert.equal(h.button('Zoom out').props.disabled, true);
    h.emit('browser-zoom-changed', { zoom: 5.0, percent: 500 });
    assert.equal(h.button('Zoom in').props.disabled, true);
  } finally { h.dispose(); }
});
