// Wave 8C tests:
//   GL-08: Mixed Arabic/English tech prompt language detection + Persian/Urdu overrides + dialect hints
//   GL-09: Strict XML 1.0 sanitization (lone UTF-16 surrogates, U+FFFE/U+FFFF, control chars, emoji preservation, XSS)

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSameLanguageSystemDirective,
  detectUserLanguage,
} from '../src/telegram-language.mjs';

import {
  STICKER_SIZE,
  escapeXml,
  generateSvgSticker,
  stripInvalidXmlChars,
} from '../src/telegram-stickers.mjs';

function hasUnpairedSurrogate(str) {
  return /[\uD800-\uDFFF]/.test(str.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
}

// ---- GL-08: Language detection ----

test('GL-08: passes all 8 novel adversarial language detection edge cases', () => {
  const cases = [
    { input: 'اشرحلي error في React useEffect hook with TypeScript', expected: 'ar', mixed: true, secondaryCode: 'en' },
    { input: 'ازيك عامل ايه يا صاحبي', expected: 'ar', dialect: 'egy' },
    { input: 'چطور می‌توانم این مشکل را حل کنم؟', expected: 'fa' },
    { input: 'آپ کیسے ہیں؟ مجھے مدد چاہیے', expected: 'ur' },
    { input: 'Bonjour, comment ça va ?', expected: 'fr' },
    { input: 'Hola, ¿puedes ayudarme con esto?', expected: 'es' },
    { input: 'Merhaba, bana yardım edebilir misin?', expected: 'tr' },
    { input: 'مرحبا', expected: 'ar', dialect: 'msa' },
  ];

  for (const c of cases) {
    const det = detectUserLanguage(c.input);
    assert.equal(det.code, c.expected, `"${c.input}" expected=${c.expected} got=${det.code}`);
    if (c.dialect) assert.equal(det.dialect, c.dialect, `"${c.input}" expected dialect=${c.dialect} got=${det.dialect}`);
    if (c.mixed !== undefined) assert.equal(det.mixed, c.mixed, `"${c.input}" expected mixed=${c.mixed}`);
    if (c.secondaryCode) assert.equal(det.secondaryCode, c.secondaryCode, `"${c.input}" expected secondaryCode=${c.secondaryCode}`);
  }
});

test('GL-08: detects mixed Arabic tech prompts across React, Python, Docker, and SQL', () => {
  const prompts = [
    { input: 'اشرحلي error في React useEffect hook with TypeScript', dialect: 'msa' },
    { input: 'ازاي اعمل async function in Python with asyncio.gather and proper error handling?', dialect: 'egy' },
    { input: 'ليه الـ Docker container بيقع بعد deployment on Kubernetes cluster with nginx reverse proxy?', dialect: 'egy' },
    { input: 'ممكن تكتبلي SQL query تجيب الـ duplicate rows using GROUP BY and HAVING count > 1?', dialect: 'msa' },
    { input: 'هل في حل لـ TypeScript generic inference issue with conditional types?', dialect: 'msa' },
    { input: 'شلونك، وش الحل مع Docker Compose networking issue؟', dialect: 'gulf' },
    { input: 'عايز اصلح bug في Node.js EventEmitter memory leak warning', dialect: 'egy' },
  ];

  for (const p of prompts) {
    const det = detectUserLanguage(p.input);
    assert.equal(det.code, 'ar', `expected ar for "${p.input}", got ${det.code}`);
    assert.equal(det.dir, 'rtl');
    assert.equal(det.mixed, true);
    assert.equal(det.secondaryCode, 'en');
    assert.equal(det.dialect, p.dialect, `expected dialect=${p.dialect} for "${p.input}", got ${det.dialect}`);
    const directive = buildSameLanguageSystemDirective(det);
    assert.match(directive, /code=ar/);
    assert.match(directive, /Keep code, identifiers, and technical terms unchanged/);
  }
});

test('GL-08: preserves Persian (fa) and Urdu (ur) overrides on mixed tech prompts and keeps stray loanwords English', () => {
  const faTech = detectUserLanguage('چطور می‌تونم خطای TypeError in React useEffect hook with TypeScript رو حل کنم؟');
  assert.equal(faTech.code, 'fa');
  assert.equal(faTech.mixed, true);
  assert.equal(faTech.secondaryCode, 'en');
  assert.equal(faTech.dialect, null);

  const urTech = detectUserLanguage('آپ React useEffect hook with TypeScript میں error کیسے fix کریں؟');
  assert.equal(urTech.code, 'ur');
  assert.equal(urTech.mixed, true);
  assert.equal(urTech.secondaryCode, 'en');
  assert.equal(urTech.dialect, null);

  const strayLoans = [
    'Please refactor this TypeScript function and add unit tests for سلام',
    'In Python, how do you print مرحبا?',
    'Please translate the Arabic word مرحبا to French and Spanish',
    'What does في mean in Arabic?',
  ];
  for (const input of strayLoans) {
    const det = detectUserLanguage(input);
    assert.equal(det.code, 'en', `expected en for stray loanword "${input}", got ${det.code}`);
    assert.equal(det.mixed, true);
    assert.equal(det.secondaryCode, 'ar');
  }
});

// ---- GL-09: Strict XML 1.0 SVG Sanitization ----

test('GL-09: stripInvalidXmlChars and escapeXml drop lone surrogates, U+FFFE/U+FFFF, and XML 1.0 control chars', () => {
  assert.equal(stripInvalidXmlChars('a\uD800b'), 'ab');
  assert.equal(stripInvalidXmlChars('a\uDBFFb'), 'ab');
  assert.equal(stripInvalidXmlChars('a\uDC00b'), 'ab');
  assert.equal(stripInvalidXmlChars('a\uDFFFb'), 'ab');
  assert.equal(stripInvalidXmlChars('\uDC00\uD800'), '');
  assert.equal(stripInvalidXmlChars('end\uD800'), 'end');
  assert.equal(stripInvalidXmlChars('\uD83D\uDD25'), '🔥');
  assert.equal(stripInvalidXmlChars('ok\uD800\uD83D\uDD25\uDC00!'), 'ok🔥!');

  const allControls = Array.from({ length: 0x20 }, (_, c) => String.fromCharCode(c)).join('');
  assert.equal(stripInvalidXmlChars(`${allControls}\u007F\uFFFE\uFFFF`), '\t\n\r');

  assert.equal(escapeXml('hi\uD800<>&"\'\uFFFE\uFFFF\u0000\u000B\u000C\u001F\u007F'), 'hi&lt;&gt;&amp;&quot;&#39;');
});

test('GL-09: generateSvgSticker sanitizes adversarial payloads, preserves Arabic RTL & valid emoji pairs, and blocks XSS', () => {
  const payloads = [
    'hello\uD800world\uFFFE\uFFFF',
    'low\uDC00high\uDBFF\u0000\u0007\u000B\u000C\u001F',
    ']]></text><script>alert(1)</script>',
    'onload="alert(1)" <foreignObject>',
    'javascript:alert(1)',
    '🔥'.repeat(80),
    `مرحبا ${'🔥'.repeat(20)}`,
  ];

  for (const p of payloads) {
    const s = generateSvgSticker(p, { badge: 'AI\uD800\uFFFE<script>' });
    assert.equal(s.width, STICKER_SIZE);
    assert.equal(s.height, STICKER_SIZE);
    assert.equal(hasUnpairedSurrogate(s.content), false, `unpaired surrogate in SVG for ${JSON.stringify(p.slice(0, 16))}`);
    assert.equal(/[\uFFFE\uFFFF]/.test(s.content), false, 'U+FFFE/U+FFFF survived');
    assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s.content), false, 'illegal control char survived');
    assert.doesNotMatch(s.content, /<script\b|<foreignObject\b/i);
    assert.doesNotMatch(s.content, /\b(?:href|xlink:href)\s*=/i);
    assert.doesNotMatch(s.content, /<[^>]*\bonload\s*=\s*"alert/i);
  }

  // Valid emoji preserved intact
  const fire = generateSvgSticker('🔥'.repeat(80));
  assert.ok(fire.content.includes('🔥'));
  assert.equal(hasUnpairedSurrogate(fire.content), false);

  // RTL Arabic with emoji preserves both Arabic direction and intact emojis even at odd wrap width (15)
  const arEmoji = generateSvgSticker(`مرحبا ${'🔥'.repeat(20)}`);
  assert.equal(arEmoji.rtl, true);
  assert.match(arEmoji.content, /direction="rtl"/);
  assert.match(arEmoji.content, /مرحبا/);
  assert.ok(arEmoji.content.includes('🔥'));
  assert.equal(hasUnpairedSurrogate(arEmoji.content), false);

  // Only-illegal-chars input falls back cleanly
  const fallback = generateSvgSticker('\uD800\uDC00\u0000\uFFFE\uFFFF');
  assert.ok(fallback.content.length > 0);
  assert.equal(hasUnpairedSurrogate(fallback.content), false);

  const emptyAfterStrip = generateSvgSticker('\uD800\uDC99'.slice(0, 1) + '\u0000\uFFFE\uFFFF');
  assert.match(emptyAfterStrip.content, /Hello!/);
});
