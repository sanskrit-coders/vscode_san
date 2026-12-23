import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import * as vm from 'node:vm';

test('markdownPreviewZoom script is contributed and handles Ctrl+wheel zoom in/out and Ctrl+0 reset', () => {
  const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const scripts: string[] = pkg.contributes?.['markdown.previewScripts'] ?? [];
  assert.ok(scripts.includes('./media/markdownPreviewZoom.js'));

  const scriptPath = path.resolve(__dirname, '..', '..', 'media', 'markdownPreviewZoom.js');
  const code = fs.readFileSync(scriptPath, 'utf8');

  const props = new Map<string, string>([['--markdown-font-size', '25px']]);
  const listeners: Record<string, Array<(ev: any) => void>> = {};
  const storage = new Map<string, string>();
  const hud = {
    id: 'github-san-zoom-hud',
    textContent: '',
    style: {} as Record<string, string>,
  };

  const sandbox: Record<string, unknown> = {
    console,
    Math,
    Number,
    String,
    parseFloat,
    setTimeout: () => 1,
    clearTimeout: () => undefined,
    document: {
      documentElement: {
        style: {
          getPropertyValue: (k: string) => props.get(k) ?? '',
          setProperty: (k: string, v: string) => props.set(k, v),
        },
      },
      body: {
        appendChild: () => undefined,
      },
      getElementById: (id: string) => (id === 'github-san-zoom-hud' ? hud : null),
      createElement: () => hud,
    },
    window: {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => storage.set(k, v),
        removeItem: (k: string) => storage.delete(k),
      },
      addEventListener: (name: string, fn: (ev: any) => void) => {
        (listeners[name] = listeners[name] || []).push(fn);
      },
    },
  };

  vm.runInNewContext(code, sandbox);

  // Plain wheel (no Ctrl) does not zoom or prevent default.
  let prevented = false;
  for (const fn of listeners.wheel ?? []) {
    fn({ ctrlKey: false, metaKey: false, deltaY: -100, preventDefault: () => { prevented = true; } });
  }
  assert.equal(prevented, false);
  assert.equal(props.get('--markdown-font-size'), '25px');

  // Ctrl + wheel up zooms in (+2px).
  for (const fn of listeners.wheel ?? []) {
    fn({ ctrlKey: true, metaKey: false, deltaY: -120, preventDefault: () => { prevented = true; } });
  }
  assert.equal(prevented, true);
  assert.equal(props.get('--markdown-font-size'), '27px');
  assert.equal(hud.textContent, '27px');

  // Ctrl + wheel down twice zooms out (-4px -> 23px).
  for (const fn of listeners.wheel ?? []) {
    fn({ ctrlKey: true, metaKey: false, deltaY: 120, preventDefault: () => undefined });
    fn({ ctrlKey: true, metaKey: false, deltaY: 120, preventDefault: () => undefined });
  }
  assert.equal(props.get('--markdown-font-size'), '23px');

  // Ctrl + 0 resets back to base 25px.
  let keyPrevented = false;
  for (const fn of listeners.keydown ?? []) {
    fn({ ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, key: '0', preventDefault: () => { keyPrevented = true; } });
  }
  assert.equal(keyPrevented, true);
  assert.equal(props.get('--markdown-font-size'), '25px');
});
