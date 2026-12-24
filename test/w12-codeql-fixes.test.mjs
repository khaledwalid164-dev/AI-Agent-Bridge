import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { applyRtlDirectionMarks } from '../src/telegram-renderer.mjs';
import { extractReadableHtml } from '../src/telegram-web-research.mjs';
import { generateReminderId } from '../src/telegram-reminders.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('CodeQL #18: applyRtlDirectionMarks strips HTML tags in O(n) without regex backtracking', () => {
  assert.equal(applyRtlDirectionMarks('<b>مرحبا</b> خالد'), '\u200F<b>مرحبا</b> خالد');
  assert.equal(applyRtlDirectionMarks('<script>alert(1)</script>مرحبا'), '<script>alert(1)</script>مرحبا');
  assert.equal(applyRtlDirectionMarks('<pre>مرحبا</pre>'), '<pre>مرحبا</pre>');

  const adversarial = '<'.repeat(10000) + ' مرحبا';
  const t0 = performance.now();
  const out = applyRtlDirectionMarks(adversarial);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Expected linear runtime < 50ms, got ${elapsedMs.toFixed(2)}ms`);
  assert.equal(typeof out, 'string');
  assert.ok(out.length >= adversarial.length);

  const src = readFileSync(path.join(ROOT, 'src', 'telegram-renderer.mjs'), 'utf8');
  assert.doesNotMatch(src, /line\.replace\(\/<\[[^>]*\]\+>\/g/);
});

test('CodeQL #16: extractReadableHtml decodes HTML entities in a single pass (no double-unescaping)', () => {
  const sample = '<html><head><title>A &amp; B &amp;lt;script&amp;gt;</title></head><body><p>&amp;lt;script&amp;gt; &quot;hi&quot; &#39;x&#39; &apos;y&apos;&nbsp;end</p></body></html>';
  const { title, text } = extractReadableHtml(sample);
  assert.equal(title, 'A & B &lt;script&gt;');
  assert.equal(text, `A & B &lt;script&gt; &lt;script&gt; "hi" 'x' 'y' end`);
});

test('CodeQL #15: generateReminderId uses crypto.getRandomValues and emits rem-<base36>-<12hex>', () => {
  const fixedNow = 1766560000000;
  const id1 = generateReminderId(fixedNow);
  const id2 = generateReminderId(fixedNow);
  const expectedPrefix = `rem-${fixedNow.toString(36)}-`;
  assert.match(id1, new RegExp(`^${expectedPrefix}[0-9a-f]{12}$`));
  assert.match(id2, new RegExp(`^${expectedPrefix}[0-9a-f]{12}$`));
  assert.notEqual(id1, id2);

  const src = readFileSync(path.join(ROOT, 'src', 'telegram-reminders.mjs'), 'utf8');
  const fnMatch = src.match(/export function generateReminderId[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'generateReminderId function not found');
  assert.doesNotMatch(fnMatch[0], /Math\.random/);
  assert.match(fnMatch[0], /getRandomValues/);
});
