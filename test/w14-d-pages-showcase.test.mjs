import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');

test('W14-D: docs/.nojekyll and self-contained docs/index.html exist', () => {
  assert.equal(existsSync(path.join(ROOT, 'docs', '.nojekyll')), true);
  assert.equal(existsSync(path.join(ROOT, 'docs', 'index.html')), true);
});

test('W14-D: docs/index.html has zero external scripts, stylesheets, emails, or secrets', () => {
  const html = readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script\s+[^>]*src\s*=\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /<link\s+[^>]*rel\s*=\s*["']?stylesheet["']?[^>]*href\s*=\s*["']?https?:\/\//i);
  assert.doesNotMatch(html, /[A-Za-z0-9._%+-]+@gmail\.com/i);
  assert.doesNotMatch(html, /AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/);
});

test('W14-D: docs/index.html supports EN/AR RTL, all 8 MIT skills, and npm run init', () => {
  const html = readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  assert.match(html, /dir="rtl"/i);
  assert.match(html, /npm run init/);
  const skillDirs = readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  assert.equal(skillDirs.length, 8);
  for (const skill of skillDirs) {
    assert.ok(html.includes(skill), `docs/index.html missing skill: ${skill}`);
  }
});
