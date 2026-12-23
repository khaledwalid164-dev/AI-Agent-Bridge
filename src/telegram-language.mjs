// Universal multilingual detection, same-language system directives, and
// localized UI copy for Telegram (21 languages & scripts, zero network,
// zero persistence — strictly B25 guest-privacy safe).

export const SUPPORTED_LANGUAGES = Object.freeze({
  ar: Object.freeze({ code: 'ar', name: 'Arabic', nativeName: 'العربية', script: 'Arab', dir: 'rtl' }),
  en: Object.freeze({ code: 'en', name: 'English', nativeName: 'English', script: 'Latn', dir: 'ltr' }),
  fr: Object.freeze({ code: 'fr', name: 'French', nativeName: 'Français', script: 'Latn', dir: 'ltr' }),
  es: Object.freeze({ code: 'es', name: 'Spanish', nativeName: 'Español', script: 'Latn', dir: 'ltr' }),
  de: Object.freeze({ code: 'de', name: 'German', nativeName: 'Deutsch', script: 'Latn', dir: 'ltr' }),
  it: Object.freeze({ code: 'it', name: 'Italian', nativeName: 'Italiano', script: 'Latn', dir: 'ltr' }),
  pt: Object.freeze({ code: 'pt', name: 'Portuguese', nativeName: 'Português', script: 'Latn', dir: 'ltr' }),
  ru: Object.freeze({ code: 'ru', name: 'Russian', nativeName: 'Русский', script: 'Cyrl', dir: 'ltr' }),
  zh: Object.freeze({ code: 'zh', name: 'Chinese', nativeName: '中文', script: 'Hans', dir: 'ltr' }),
  ja: Object.freeze({ code: 'ja', name: 'Japanese', nativeName: '日本語', script: 'Jpan', dir: 'ltr' }),
  ko: Object.freeze({ code: 'ko', name: 'Korean', nativeName: '한국어', script: 'Kore', dir: 'ltr' }),
  tr: Object.freeze({ code: 'tr', name: 'Turkish', nativeName: 'Türkçe', script: 'Latn', dir: 'ltr' }),
  hi: Object.freeze({ code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', script: 'Deva', dir: 'ltr' }),
  ur: Object.freeze({ code: 'ur', name: 'Urdu', nativeName: 'اردو', script: 'Arab', dir: 'rtl' }),
  fa: Object.freeze({ code: 'fa', name: 'Persian', nativeName: 'فارسی', script: 'Arab', dir: 'rtl' }),
  he: Object.freeze({ code: 'he', name: 'Hebrew', nativeName: 'עברית', script: 'Hebr', dir: 'rtl' }),
  el: Object.freeze({ code: 'el', name: 'Greek', nativeName: 'Ελληνικά', script: 'Grek', dir: 'ltr' }),
  th: Object.freeze({ code: 'th', name: 'Thai', nativeName: 'ไทย', script: 'Thai', dir: 'ltr' }),
  id: Object.freeze({ code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia', script: 'Latn', dir: 'ltr' }),
  nl: Object.freeze({ code: 'nl', name: 'Dutch', nativeName: 'Nederlands', script: 'Latn', dir: 'ltr' }),
  pl: Object.freeze({ code: 'pl', name: 'Polish', nativeName: 'Polski', script: 'Latn', dir: 'ltr' }),
});

const ARABIC_SCRIPT_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_LETTER_RE = /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/g;
const CYRILLIC_RE = /[\u0400-\u04FF\u0500-\u052F]/g;
const HIRAGANA_KATAKANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF]/g;
const CJK_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/g;
const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g;
const DEVANAGARI_RE = /[\u0900-\u097F]/g;
const HEBREW_RE = /[\u0590-\u05FF]/g;
const GREEK_RE = /[\u0370-\u03FF\u1F00-\u1FFF]/g;
const THAI_RE = /[\u0E00-\u0E7F]/g;

const URDU_SPECIFIC_CHAR_RE = /[ٹڈڑںےھۃہ]/g;
const URDU_WORD_RE = /(?:^|\s)(?:ہے|ہیں|نہیں|آپ|کیسے|کریں|براہ|مجھے|بہت|شکریہ|مہربانی|کیا|میرا|میری|میرے|اور|کے|کو|کا|کی|میں|سے|پر|تھا|تھی|ہوگا)(?=$|\s|[،۔؟!.,?])/g;
const URDU_SHORT_PHRASE_RE = /(?:^|\s)(?:شکریہ|مہربانی|خوش\s+آمدید|مجھے|نہیں|براہ\s+کرم|السلام\s+علیکم)(?=$|\s|[،۔؟!.,?])/g;
const PERSIAN_SPECIFIC_CHAR_RE = /[پچژگ]/g;
const PERSIAN_WORD_RE = /(?:^|\s)(?:است|برای|شما|می‌|می\s|خوب|نیست|ممنون|مرسی|متشکرم|سپاس|خداحافظ|لطفاً|لطفا|خواهش|چطور|دارم|دارید|هست|هستم|بود|شود|کنید|را|از|این|آن|که|به|با|در)(?=$|\s|[،۔؟!.,?])/g;
const PERSIAN_SHORT_PHRASE_RE = /(?:^|\s)(?:ممنون|مرسی|متشکرم|سپاس|خداحافظ|خواهش\s+می‌?کنم|لطفاً|لطفا|چطور)(?=$|\s|[،۔؟!.,?])/g;
const PERSIAN_YEH_KAF_RE = /[یک]/g;
const JAPANESE_ONLY_KANJI_RE = /[駅働込畑枠辻峠笹栃雫凪匂鰯躾喰榊樫鱈]/g;

const ARABIC_WORD_TOKEN_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+/g;
const ARABIC_TECH_PROMPT_MARKER_RE = /(?:^|\s)(?:اشرحلي|اشرح\s+لي|اشرح|شرح|في|ازاي|إزاي|ليه|اعمل|إعمل|اعمللي|ممكن|عايز|عاوز|هل|كيف|ماهو|ما\s+هو|ازيك|إزيك|عايزين|صلح|حل|مشكلة|خطأ|كود|ابعت|قولي|قلي|اكتبلي|اكتب|شغل|اختبر|راجع|ترجم|لخص|قارن|الفرق|بين|مع|عن|على|عشان|علشان|بتاع|ال)(?=$|\s|[،؟!.,?:;()[\]"'«»])/g;
const ARABIC_EGYPTIAN_RE = /(?:^|\s)(?:ازيك|إزيك|ازاي|إزاي|عامل\s+ايه|عايز|عاوز|عايزة|عاوزة|ايه|إيه|ده|دي|دول|بتاع|بتاعتي|بتاعي|بكرة|بكره|كده|اوي|أوي|فين|ليه|مفيش|مافيش|عشان|علشان|حضرتك|دلوقتي|النهاردة|النهارده|كويس|تمام|بص|خلاص|يلا|مش|شوية|حاجة|لسه|خالص)(?=$|\s|[،؟!.,?])/;
const ARABIC_GULF_RE = /(?:^|\s)(?:شلونك|شخبارك|وش|ايش|إيش|يبغى|ابغى|أبغى|تبي|ابيك|أبيك|ودي|الحين|واجد|مب|زين|يعطيك\s+العافية|هلا\s+والله|عساك|ديرة|خوش|يا\s*طويل\s+العمر|قواك|يالغالي|تکفى|تكفى|مدري|صج)(?=$|\s|[،؟!.,?])/;

const LATIN_PROFILES = Object.freeze([
  {
    code: 'tr',
    diacritics: /[ğşıİ]/g,
    softDiacritics: /[öüç]/g,
    words: /(?:^|[\s.,!?;:()"'«»])(merhaba|nasılsın|nasilsin|teşekkür|tesekkur|lütfen|lutfen|evet|hayır|hayir|nedir|nasıl|nasil|için|icin|bir|veya|olarak|günaydın|iyi|çok|cok|benim|senin|hakkında|bugün|yarın|şimdi|yardım|özetle|anlat)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'pl',
    diacritics: /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/g,
    softDiacritics: /[óÓ]/g,
    words: /(?:^|[\s.,!?;:()"'«»])(cześć|czesc|dziękuję|dziekuje|proszę|prosze|jest|są|nie|tak|jak|dlaczego|który|oraz|ale|czy|możesz|pomóż|dzisiaj|jutro|teraz|bardzo|dobry|dzień|dobrze)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'fr',
    diacritics: /[œæçÇéèêëîïôùûüÿÉÈÊËÎÏÔÙÛÜŸ]/g,
    softDiacritics: null,
    phrases: /(?:^|[\s.,!?;:()"'«»])(merci\s+beaucoup|s'il\s+vous\s+pla[iî]t|s’il\s+vous\s+pla[iî]t|de\s+rien|au\s+revoir)(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(bonjour|bonsoir|salut|merci|beaucoup|pardon|excusez|d'accord|comment|pourquoi|quand|avec|pour|dans|sur|les|des|une|est|sont|vous|nous|je|tu|pas|plus|mais|très|bien|oui|non|demain|aujourd|explique|résume|pouvez|suis|être)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'es',
    diacritics: /[ñÑ¿¡]/g,
    softDiacritics: /[áéíóúÁÉÍÓÚ]/g,
    phrases: /(?:^|[\s.,!?;:()"'«»])(muchas\s+gracias|por\s+favor|de\s+nada|buenas\s+(?:tardes|noches)|buenos\s+d[ií]as)(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(hola|gracias|muchas|adi[oó]s|perd[oó]n|disculpa|cómo|como|qué|que|cuándo|dónde|por\s+qué|para|con|las|los|una|uno|del|está|están|son|eres|puedes|quiero|necesito|muy|bien|mañana|hoy|sobre|explica|resume|ayuda|sí)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'de',
    diacritics: /[ßäöüÄÖÜ]/g,
    softDiacritics: null,
    phrases: /(?:^|[\s.,!?;:()"'«»])(vielen\s+dank|bitte\s+sehr|guten\s+(?:tag|morgen|abend)|gute\s+nacht|auf\s+wiedersehen)(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(hallo|guten|danke|vielen|bitte|tsch[uü]ss|entschuldigung|wie|was|warum|wann|nicht|ist|sind|und|der|die|das|den|dem|ein|eine|ich|du|wir|sie|kannst|mir|für|mit|über|heute|morgen|sehr|gut|erkläre|zusammenfassen|hilfe)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'pt',
    diacritics: /[ãõÃÕçÇ]/g,
    softDiacritics: /[áéíóúâêôÁÉÍÓÚÂÊÔ]/g,
    phrases: /(?:^|[\s.,!?;:()"'«»])(muito\s+obrigad[oa]|por\s+favor|de\s+nada|bom\s+dia|boa\s+(?:tarde|noite))(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(olá|ola|obrigado|obrigada|tchau|desculpa|você|voce|não|nao|como|quando|onde|por\s+que|para|com|uma|uns|das|dos|está|estão|são|pode|quero|muito|bem|hoje|amanhã|explica|resuma|ajuda|tudo)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'it',
    diacritics: /[ìòÌÒ]/g,
    softDiacritics: /[àèéùÀÈÉÙ]/g,
    phrases: /(?:^|[\s.,!?;:()"'«»])(grazie\s+mille|per\s+favore)(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(ciao|grazie|mille|prego|arrivederci|buonasera|buonanotte|scusa|scusi|buongiorno|come|cosa|perché|quando|dove|non|sono|siamo|degli|della|delle|nella|con|per|una|molto|bene|puoi|voglio|oggi|domani|spiega|riassumi|aiuto|questo|questa|che)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'nl',
    diacritics: null,
    softDiacritics: /[ëïé]/g,
    phrases: /(?:^|[\s.,!?;:()"'«»])(dank\s+(?:je|u)(?:\s+wel)?|graag\s+gedaan|tot\s+ziens)(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(hallo|dank|dankjewel|dankuwel|bedankt|alsjeblieft|alstublieft|goedemorgen|goedemiddag|goedenavond|welterusten|hoe|waarom|wanneer|waar|niet|een|het|van|met|voor|naar|zijn|worden|kunt|kun|mij|mijn|jouw|vandaag|morgen|heel|goed|leg\s+uit|samenvatten|hulp|deze|dat)(?=$|[\s.,!?;:()"'«»])/gi,
  },
  {
    code: 'id',
    diacritics: null,
    softDiacritics: null,
    phrases: /(?:^|[\s.,!?;:()"'«»])(terima\s+kasih|sama-sama|hari\s+ini)(?=$|[\s.,!?;:()"'«»])/gi,
    words: /(?:^|[\s.,!?;:()"'«»])(halo|terima|kasih|makasih|tolong|silakan|permisi|maaf|bagaimana|mengapa|kenapa|kapan|dimana|tidak|bukan|yang|dan|untuk|dengan|dari|pada|ini|itu|saya|aku|kamu|anda|bisa|mau|besok|sekarang|sangat|baik|jelaskan|ringkas|bantu|selamat)(?=$|[\s.,!?;:()"'«»])/gi,
  },
]);

const ENGLISH_WORD_RE = /(?:^|[\s.,!?;:()"'«»])(the|and|for|with|that|this|what|how|why|when|where|please|thanks|thank|hello|hey|can|could|would|should|help|explain|summarize|compare|you|your|from|have|are|is|was|will|not|about)(?=$|[\s.,!?;:()"'«»])/gi;

function countMatches(text, re) {
  if (!re) return 0;
  const m = text.match(re);
  return m ? m.length : 0;
}

function stripNoiseForDetection(raw) {
  return String(raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/^\/[a-z0-9_-]+(?:@[a-z0-9_]+)?\s*/i, '')
    .replace(/@[A-Za-z0-9_]+/g, ' ')
    .trim();
}

function normalizeIsoCode(raw) {
  const base = String(raw ?? '').trim().toLowerCase().split(/[-_]/)[0];
  if (base === 'ms') return 'id';
  if (base === 'iw') return 'he';
  return Object.hasOwn(SUPPORTED_LANGUAGES, base) ? base : null;
}

function buildMeta(code, { dialect = null, confidence = 0.8, mixed = false, ratio = 1, secondaryCode = null } = {}) {
  const base = SUPPORTED_LANGUAGES[code] ?? SUPPORTED_LANGUAGES.en;
  return Object.freeze({
    code: base.code,
    name: base.name,
    nativeName: base.nativeName,
    script: base.script,
    dir: base.dir,
    dialect: dialect || null,
    confidence: Number(Math.max(0, Math.min(1, confidence)).toFixed(2)),
    mixed: Boolean(mixed),
    ratio: Number(Math.max(0, Math.min(1, ratio)).toFixed(2)),
    ...(secondaryCode ? { secondaryCode } : {}),
  });
}

function detectArabicDialect(text) {
  const norm = String(text ?? '')
    .replace(/\u0640/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '');
  if (ARABIC_EGYPTIAN_RE.test(norm)) return 'egy';
  if (ARABIC_GULF_RE.test(norm)) return 'gulf';
  return 'msa';
}

export function detectUserLanguage(text, { fallbackCode = 'en', from = null, hintLang = null, telegramLanguageCode = null } = {}) {
  const clean = stripNoiseForDetection(text);
  const fromCode = normalizeIsoCode(hintLang ?? telegramLanguageCode ?? from?.language_code);
  const defaultCode = normalizeIsoCode(fallbackCode) ?? 'en';

  if (!clean) {
    return buildMeta(fromCode ?? defaultCode, { confidence: fromCode ? 0.6 : 0.4, ratio: 0 });
  }

  const counts = {
    arab: countMatches(clean, ARABIC_SCRIPT_RE),
    latin: countMatches(clean, LATIN_LETTER_RE),
    cyrl: countMatches(clean, CYRILLIC_RE),
    kana: countMatches(clean, HIRAGANA_KATAKANA_RE),
    cjk: countMatches(clean, CJK_RE),
    hangul: countMatches(clean, HANGUL_RE),
    deva: countMatches(clean, DEVANAGARI_RE),
    hebr: countMatches(clean, HEBREW_RE),
    grek: countMatches(clean, GREEK_RE),
    thai: countMatches(clean, THAI_RE),
  };

  const totalLetters = Object.values(counts).reduce((a, b) => a + b, 0);
  if (totalLetters === 0) {
    return buildMeta(fromCode ?? defaultCode, { confidence: fromCode ? 0.55 : 0.35, ratio: 0 });
  }

  // Japanese takes precedence over CJK when any Hiragana/Katakana is present.
  if (counts.kana > 0) {
    const jpRatio = (counts.kana + counts.cjk) / totalLetters;
    return buildMeta('ja', { confidence: Math.min(0.99, 0.78 + jpRatio * 0.2), mixed: counts.latin > 2, ratio: jpRatio });
  }
  if (counts.hangul > 0) {
    const koRatio = counts.hangul / totalLetters;
    if (koRatio >= 0.25) return buildMeta('ko', { confidence: 0.96, mixed: counts.latin > 2, ratio: koRatio });
  }
  if (counts.cjk > 0) {
    const jpKanjiHits = countMatches(clean, JAPANESE_ONLY_KANJI_RE);
    const cjkRatio = counts.cjk / totalLetters;
    if (cjkRatio >= 0.25) {
      if (jpKanjiHits > 0 || fromCode === 'ja') {
        return buildMeta('ja', { confidence: jpKanjiHits > 0 ? 0.9 : 0.78, mixed: counts.latin > 2, ratio: cjkRatio });
      }
      return buildMeta('zh', { confidence: 0.95, mixed: counts.latin > 2, ratio: cjkRatio });
    }
  }
  if (counts.deva > 0) {
    const hiRatio = counts.deva / totalLetters;
    if (hiRatio >= 0.25) return buildMeta('hi', { confidence: 0.96, mixed: counts.latin > 2, ratio: hiRatio });
  }
  if (counts.hebr > 0) {
    const heRatio = counts.hebr / totalLetters;
    if (heRatio >= 0.25) return buildMeta('he', { confidence: 0.96, mixed: counts.latin > 2, ratio: heRatio });
  }
  if (counts.grek > 0) {
    const elRatio = counts.grek / totalLetters;
    if (elRatio >= 0.25) return buildMeta('el', { confidence: 0.96, mixed: counts.latin > 2, ratio: elRatio });
  }
  if (counts.thai > 0) {
    const thRatio = counts.thai / totalLetters;
    if (thRatio >= 0.25) return buildMeta('th', { confidence: 0.96, mixed: counts.latin > 2, ratio: thRatio });
  }
  if (counts.cyrl > 0) {
    const ruRatio = counts.cyrl / totalLetters;
    if (ruRatio >= 0.25) return buildMeta('ru', { confidence: 0.95, mixed: counts.latin > 2, ratio: ruRatio });
  }

  // Arabic script family (Arabic / Urdu / Persian) + ar/en mixed ratio handling.
  if (counts.arab > 0) {
    const arabPlusLatin = counts.arab + counts.latin;
    const arRatio = arabPlusLatin > 0 ? counts.arab / arabPlusLatin : 1;
    const urduChars = countMatches(clean, URDU_SPECIFIC_CHAR_RE);
    const urduWords = countMatches(clean, URDU_WORD_RE);
    const urduShort = countMatches(clean, URDU_SHORT_PHRASE_RE);
    const persianChars = countMatches(clean, PERSIAN_SPECIFIC_CHAR_RE);
    const persianWords = countMatches(clean, PERSIAN_WORD_RE);
    const persianShort = countMatches(clean, PERSIAN_SHORT_PHRASE_RE);
    const persianYehKaf = countMatches(clean, PERSIAN_YEH_KAF_RE);

    let arabCode = 'ar';
    if (urduChars > 0 || urduWords >= 2 || (urduShort >= 1 && persianChars === 0 && !/[ةىإأآ]/.test(clean))) {
      arabCode = 'ur';
    } else if (persianChars > 0 || persianWords >= 2 || (persianYehKaf > 0 && persianWords >= 1) || (persianShort >= 1 && !/[ةىإأآ]/.test(clean))) {
      arabCode = 'fa';
    } else if (fromCode === 'ur' || fromCode === 'fa') {
      const arabOnlyChars = /[ةىإأآ]/.test(clean);
      const arabMarkersEarly = countMatches(clean.replace(/\u0640/g, '').replace(/[\u064B-\u065F\u0670]/g, ''), ARABIC_TECH_PROMPT_MARKER_RE);
      if (!arabOnlyChars && arabMarkersEarly === 0) arabCode = fromCode;
    }

    const enHits = countMatches(clean, ENGLISH_WORD_RE);
    const arabNorm = clean
      .replace(/\u0640/g, '')
      .replace(/[\u064B-\u065F\u0670]/g, '');
    const arabWordCount = countMatches(arabNorm, ARABIC_WORD_TOKEN_RE);
    const arabMarkerCount = arabCode === 'ar' ? countMatches(arabNorm, ARABIC_TECH_PROMPT_MARKER_RE) : 0;

    const mixed = counts.latin > 0 && arRatio < 0.85 && (1 - arRatio) >= 0.15;
    const preferArab = counts.latin === 0
      || arRatio >= 0.25
      || (arRatio >= 0.15 && (arabWordCount >= 2 || arabMarkerCount >= 1 || enHits < 2))
      || (arabCode === 'ar' && (arabMarkerCount >= 2 || (arabWordCount >= 2 && arabMarkerCount >= 1)))
      || (arabCode !== 'ar' && arabWordCount >= 2);
    if (!preferArab) {
      return buildMeta('en', {
        confidence: 0.72,
        mixed: true,
        ratio: 1 - arRatio,
        secondaryCode: arabCode,
      });
    }
    const dialect = arabCode === 'ar' ? detectArabicDialect(clean) : null;
    return buildMeta(arabCode, {
      dialect,
      confidence: mixed ? (arRatio < 0.25 ? 0.78 : 0.82) : 0.96,
      mixed,
      ratio: arRatio,
      ...(mixed ? { secondaryCode: 'en' } : {}),
    });
  }

  // Latin-script language classification with strong guards against ASCII false positives.
  const enHits = countMatches(clean, ENGLISH_WORD_RE);
  let best = { code: null, score: 0, diacritics: 0, words: 0 };
  for (const profile of LATIN_PROFILES) {
    const diacritics = countMatches(clean, profile.diacritics);
    const soft = countMatches(clean, profile.softDiacritics);
    const phrases = countMatches(clean, profile.phrases);
    const words = countMatches(clean, profile.words) + phrases * 2;
    const score = diacritics * 3 + soft * 1 + words * 2;
    if (score > best.score) {
      best = { code: profile.code, score, diacritics, words };
    }
  }

  const enScore = enHits * 2;
  const strongNonEn = best.code && (
    (best.diacritics >= 1 && best.words >= 1)
    || best.diacritics >= 2
    || (best.words >= 2 && best.score > enScore)
    || (best.words >= 1 && enHits === 0 && ['tr', 'pl', 'fr', 'es', 'de', 'pt', 'it', 'nl', 'id'].includes(best.code) && best.score >= 3)
  );

  if (strongNonEn) {
    const mixed = enHits >= 2;
    return buildMeta(best.code, {
      confidence: Math.min(0.95, 0.65 + best.score * 0.04),
      mixed,
      ratio: best.score / Math.max(1, best.score + enScore),
      ...(mixed ? { secondaryCode: 'en' } : {}),
    });
  }

  // Tie-breaker for ambiguous short Latin strings when a hint is provided.
  if (best.code && best.words >= 1 && enHits === 0 && fromCode && fromCode === best.code) {
    return buildMeta(best.code, { confidence: 0.72, ratio: 1 });
  }

  if (enHits >= 1) {
    return buildMeta('en', { confidence: Math.min(0.92, 0.72 + enHits * 0.04), ratio: 1 });
  }

  // Ambiguous short ASCII falls back cleanly to hint (if provided) or 'en'.
  return buildMeta(fromCode ?? defaultCode, { confidence: fromCode ? 0.55 : 0.5, ratio: 1 });
}

export function buildSameLanguageSystemDirective(langMeta) {
  const meta = (langMeta && typeof langMeta === 'object' && langMeta.code && SUPPORTED_LANGUAGES[langMeta.code])
    ? langMeta
    : buildMeta('en', { confidence: 0.5 });

  let dialectRule = '';
  if (meta.code === 'ar' && meta.dialect === 'egy') {
    dialectRule = ' Use natural Egyptian Arabic (العامية المصرية) when mirroring the user tone.';
  } else if (meta.code === 'ar' && meta.dialect === 'gulf') {
    dialectRule = ' Use natural Gulf Arabic (اللهجة الخليجية) when mirroring the user tone.';
  } else if (meta.code === 'ar') {
    dialectRule = ' Use clear, natural Arabic (العربية الفصحى المبسطة).';
  }

  const rtlRule = meta.dir === 'rtl' ? ' Format neatly for RTL reading.' : '';
  const mixedRule = meta.mixed
    ? ` Keep code, identifiers, and technical terms unchanged while writing prose in ${meta.name}.`
    : '';
  return `LANGUAGE REQUIREMENT: Reply strictly in ${meta.name} (${meta.nativeName}, code=${meta.code}), matching the user's exact language.${dialectRule}${rtlRule}${mixedRule} Respect guest privacy: never claim data was saved unless memory opt-in is explicitly enabled.`;
}

const LOCALIZED_COPY = Object.freeze({
  en: Object.freeze({
    reminder_saved: 'Reminder saved ({id}): "{text}"\nSchedule: {schedule} | Due (UTC): {dueIso}\nDelete anytime: /remind delete {id}',
    reminder_empty: 'You have no active reminders. Create one with /remind in 30m <text>.',
    reminder_list_header: 'Your active reminders ({count}):',
    reminder_deleted: 'Deleted reminder {id}.',
    reminder_not_found: 'Reminder {id} was not found for your account.',
    reminder_storage_unavailable: 'Reminder storage is currently unavailable. Nothing was saved.',
    reminder_guest_denied: 'Guest reminders require an explicit /remind command.',
    sticker_delivered: 'SVG sticker sent ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Could not upload SVG sticker ({filename}). Check Telegram bot connectivity.',
    api_failed: 'Public API request failed ({kind}): {error}',
    privacy_hint: 'Guest mode: zero auto-save. Use /memory on or /mydata delete anytime.',
    command_unavailable: 'This command is temporarily unavailable.',
    error_generic: 'Something went wrong while handling your request. Please try again.',
  }),
  ar: Object.freeze({
    reminder_saved: 'تم حفظ التذكير ({id}): "{text}"\nالموعد: {schedule} | UTC: {dueIso}\nللحذف في أي وقت: /remind delete {id}',
    reminder_empty: 'لا توجد لديك تذكيرات نشطة حالياً. أضف تذكيراً عبر /remind بعد 30 دقيقة <نص>.',
    reminder_list_header: 'تذكيراتك النشطة ({count}):',
    reminder_deleted: 'تم حذف التذكير {id}.',
    reminder_not_found: 'لم يتم العثور على التذكير {id} ضمن حسابك.',
    reminder_storage_unavailable: 'تخزين التذكيرات غير متاح حالياً. لم يتم حفظ أي شيء.',
    reminder_guest_denied: 'التذكيرات للضيوف تتطلب أمراً صريحاً (/remind).',
    sticker_delivered: 'تم إرسال استيكر SVG ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'تعذر إرسال ملف استيكر SVG ({filename}). تحقق من اتصال بوت تيليجرام.',
    api_failed: 'تعذر تنفيذ طلب API العام ({kind}): {error}',
    privacy_hint: 'وضع الضيف: بدون حفظ تلقائي. يمكنك استخدام /memory on أو /mydata delete في أي وقت.',
    command_unavailable: 'هذا الأمر غير متاح مؤقتاً.',
    error_generic: 'حدث خطأ أثناء تنفيذ طلبك. يرجى المحاولة مرة أخرى.',
  }),
  fr: Object.freeze({
    reminder_saved: 'Rappel enregistré ({id}) : "{text}"\nHoraire : {schedule} | UTC : {dueIso}\nSupprimer : /remind delete {id}',
    reminder_empty: 'Aucun rappel actif. Créez-en un avec /remind in 30m <texte>.',
    reminder_list_header: 'Vos rappels actifs ({count}) :',
    reminder_deleted: 'Rappel {id} supprimé.',
    reminder_not_found: 'Rappel {id} introuvable pour votre compte.',
    reminder_storage_unavailable: 'Le stockage des rappels est indisponible. Rien n’a été enregistré.',
    sticker_delivered: 'Sticker SVG envoyé ({width}x{height}, {theme}) : {filename}',
    sticker_failed: 'Impossible d’envoyer le sticker SVG ({filename}).',
    api_failed: 'Échec de la requête API publique ({kind}) : {error}',
    privacy_hint: 'Mode invité : aucune sauvegarde automatique. /memory on ou /mydata delete.',
    error_generic: 'Une erreur s’est produite. Veuillez réessayer.',
  }),
  es: Object.freeze({
    reminder_saved: 'Recordatorio guardado ({id}): "{text}"\nHorario: {schedule} | UTC: {dueIso}\nEliminar: /remind delete {id}',
    reminder_empty: 'No tienes recordatorios activos. Crea uno con /remind in 30m <texto>.',
    reminder_list_header: 'Tus recordatorios activos ({count}):',
    reminder_deleted: 'Recordatorio {id} eliminado.',
    reminder_not_found: 'No se encontró el recordatorio {id} en tu cuenta.',
    reminder_storage_unavailable: 'El almacenamiento de recordatorios no está disponible.',
    sticker_delivered: 'Sticker SVG enviado ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'No se pudo enviar el sticker SVG ({filename}).',
    api_failed: 'Error en la API pública ({kind}): {error}',
    privacy_hint: 'Modo invitado: sin guardado automático. Usa /memory on o /mydata delete.',
    error_generic: 'Ocurrió un error al procesar tu solicitud. Inténtalo de nuevo.',
  }),
  de: Object.freeze({
    reminder_saved: 'Erinnerung gespeichert ({id}): "{text}"\nZeitplan: {schedule} | UTC: {dueIso}\nLöschen: /remind delete {id}',
    reminder_empty: 'Keine aktiven Erinnerungen. Erstelle eine mit /remind in 30m <Text>.',
    reminder_list_header: 'Deine aktiven Erinnerungen ({count}):',
    reminder_deleted: 'Erinnerung {id} gelöscht.',
    reminder_not_found: 'Erinnerung {id} wurde nicht gefunden.',
    reminder_storage_unavailable: 'Erinnerungsspeicher derzeit nicht verfügbar.',
    sticker_delivered: 'SVG-Sticker gesendet ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'SVG-Sticker ({filename}) konnte nicht gesendet werden.',
    api_failed: 'Öffentliche API fehlgeschlagen ({kind}): {error}',
    privacy_hint: 'Gastmodus: kein automatisches Speichern. /memory on oder /mydata delete.',
    error_generic: 'Bei der Verarbeitung ist ein Fehler aufgetreten.',
  }),
  tr: Object.freeze({
    reminder_saved: 'Hatırlatıcı kaydedildi ({id}): "{text}"\nZaman: {schedule} | UTC: {dueIso}\nSilmek için: /remind delete {id}',
    reminder_empty: 'Aktif hatırlatıcınız yok. /remind in 30m <metin> ile ekleyin.',
    reminder_list_header: 'Aktif hatırlatıcılarınız ({count}):',
    reminder_deleted: 'Hatırlatıcı {id} silindi.',
    reminder_not_found: 'Hatırlatıcı {id} hesabınızda bulunamadı.',
    reminder_storage_unavailable: 'Hatırlatıcı depolaması şu anda kullanılamıyor.',
    sticker_delivered: 'SVG çıkartma gönderildi ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'SVG çıkartma ({filename}) gönderilemedi.',
    api_failed: 'Genel API isteği başarısız ({kind}): {error}',
    privacy_hint: 'Misafir modu: otomatik kayıt yok. /memory on veya /mydata delete.',
    error_generic: 'İsteğiniz işlenirken bir hata oluştu.',
  }),
  ru: Object.freeze({
    reminder_saved: 'Напоминание сохранено ({id}): "{text}"\nВремя: {schedule} | UTC: {dueIso}\nУдалить: /remind delete {id}',
    reminder_empty: 'Активных напоминаний нет. Создайте: /remind in 30m <текст>.',
    reminder_list_header: 'Ваши активные напоминания ({count}):',
    reminder_deleted: 'Напоминание {id} удалено.',
    reminder_not_found: 'Напоминание {id} не найдено.',
    reminder_storage_unavailable: 'Хранилище напоминаний сейчас недоступно.',
    sticker_delivered: 'SVG-стикер отправлен ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Не удалось отправить SVG-стикер ({filename}).',
    api_failed: 'Ошибка публичного API ({kind}): {error}',
    privacy_hint: 'Гостевой режим: без автосохранения. /memory on или /mydata delete.',
    error_generic: 'Произошла ошибка при обработке запроса.',
  }),
  zh: Object.freeze({
    reminder_saved: '提醒已保存 ({id})："{text}"\n时间：{schedule} | UTC：{dueIso}\n删除：/remind delete {id}',
    reminder_empty: '当前没有活动提醒。使用 /remind in 30m <内容> 创建。',
    reminder_list_header: '你的活动提醒 ({count})：',
    reminder_deleted: '已删除提醒 {id}。',
    reminder_not_found: '未找到提醒 {id}。',
    reminder_storage_unavailable: '提醒存储当前不可用，未保存。',
    sticker_delivered: '已发送 SVG 贴纸 ({width}x{height}, {theme})：{filename}',
    sticker_failed: '无法发送 SVG 贴纸 ({filename})。',
    api_failed: '公共 API 请求失败 ({kind})：{error}',
    privacy_hint: '访客模式：不自动保存数据。随时使用 /memory on 或 /mydata delete。',
    error_generic: '处理请求时出错，请重试。',
  }),
  ja: Object.freeze({
    reminder_saved: 'リマインダーを保存しました ({id}): "{text}"\n予定: {schedule} | UTC: {dueIso}\n削除: /remind delete {id}',
    reminder_empty: '有効なリマインダーはありません。/remind in 30m <内容> で作成できます。',
    reminder_list_header: '有効なリマインダー ({count}):',
    reminder_deleted: 'リマインダー {id} を削除しました。',
    reminder_not_found: 'リマインダー {id} は見つかりませんでした。',
    reminder_storage_unavailable: 'リマインダーの保存先が現在利用できません。',
    sticker_delivered: 'SVGステッカーを送信しました ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'SVGステッカー ({filename}) を送信できませんでした。',
    api_failed: '公開APIリクエストに失敗しました ({kind}): {error}',
    privacy_hint: 'ゲストモード: 自動保存なし。/memory on または /mydata delete。',
    error_generic: 'リクエストの処理中にエラーが発生しました。',
  }),
  ko: Object.freeze({
    reminder_saved: '알림이 저장되었습니다 ({id}): "{text}"\n일정: {schedule} | UTC: {dueIso}\n삭제: /remind delete {id}',
    reminder_empty: '활성 알림이 없습니다. /remind in 30m <내용> 으로 추가하세요.',
    reminder_list_header: '활성 알림 ({count}):',
    reminder_deleted: '알림 {id} 삭제됨.',
    reminder_not_found: '알림 {id} 을(를) 찾을 수 없습니다.',
    reminder_storage_unavailable: '알림 저장소를 현재 사용할 수 없습니다.',
    sticker_delivered: 'SVG 스티커 전송됨 ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'SVG 스티커 ({filename}) 전송 실패.',
    api_failed: '공개 API 요청 실패 ({kind}): {error}',
    privacy_hint: '게스트 모드: 자동 저장 없음. /memory on 또는 /mydata delete.',
    error_generic: '요청 처리 중 오류가 발생했습니다.',
  }),
  hi: Object.freeze({
    reminder_saved: 'रिमाइंडर सहेजा गया ({id}): "{text}"\nसमय: {schedule} | UTC: {dueIso}\nहटाएं: /remind delete {id}',
    reminder_empty: 'कोई सक्रिय रिमाइंडर नहीं है। /remind in 30m <पाठ> से जोड़ें।',
    reminder_list_header: 'आपके सक्रिय रिमाइंडर ({count}):',
    reminder_deleted: 'रिमाइंडर {id} हटाया गया।',
    reminder_not_found: 'रिमाइंडर {id} नहीं मिला।',
    reminder_storage_unavailable: 'रिमाइंडर संग्रहण अभी उपलब्ध नहीं है।',
    sticker_delivered: 'SVG स्टिकर भेजा गया ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'SVG स्टिकर ({filename}) भेजा नहीं जा सका।',
    api_failed: 'पब्लिक API अनुरोध विफल ({kind}): {error}',
    privacy_hint: 'अतिथि मोड: स्वतः सहेजना बंद। /memory on या /mydata delete।',
    error_generic: 'आपका अनुरोध संसाधित करते समय त्रुटि हुई।',
  }),
  ur: Object.freeze({
    reminder_saved: 'یاد دہانی محفوظ ہو گئی ({id}): "{text}"\nوقت: {schedule} | UTC: {dueIso}\nحذف کریں: /remind delete {id}',
    reminder_empty: 'کوئی فعال یاد دہانی موجود نہیں۔ /remind in 30m <متن> استعمال کریں۔',
    reminder_list_header: 'آپ کی فعال یاد دہانیاں ({count}):',
    reminder_deleted: 'یاد دہانی {id} حذف ہو گئی۔',
    reminder_not_found: 'یاد دہانی {id} نہیں ملی۔',
    reminder_storage_unavailable: 'یاد دہانی کا اسٹوریج دستیاب نہیں ہے۔',
    sticker_delivered: 'SVG اسٹیکر بھیج دیا گیا ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'SVG اسٹیکر ({filename}) نہیں بھیجا جا سکا۔',
    api_failed: 'پبلک API درخواست ناکام ({kind}): {error}',
    privacy_hint: 'مہمان موڈ: خودکار محفوظگی بند ہے۔ /memory on یا /mydata delete۔',
    error_generic: 'آپ کی درخواست پر عمل درآمد کے دوران خرابی آئی۔',
  }),
  fa: Object.freeze({
    reminder_saved: 'یادآور ذخیره شد ({id}): "{text}"\nزمان: {schedule} | UTC: {dueIso}\nحذف: /remind delete {id}',
    reminder_empty: 'هیچ یادآور فعالی ندارید. با /remind in 30m <متن> بسازید.',
    reminder_list_header: 'یادآورهای فعال شما ({count}):',
    reminder_deleted: 'یادآور {id} حذف شد.',
    reminder_not_found: 'یادآور {id} یافت نشد.',
    reminder_storage_unavailable: 'ذخیره‌سازی یادآور در دسترس نیست.',
    sticker_delivered: 'استیکر SVG ارسال شد ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'ارسال استیکر SVG ({filename}) ناموفق بود.',
    api_failed: 'درخواست API عمومی ناموفق بود ({kind}): {error}',
    privacy_hint: 'حالت مهمان: بدون ذخیره خودکار. /memory on یا /mydata delete.',
    error_generic: 'هنگام پردازش درخواست شما خطایی رخ داد.',
  }),
  it: Object.freeze({
    reminder_saved: 'Promemoria salvato ({id}): "{text}"\nOrario: {schedule} | UTC: {dueIso}\nElimina: /remind delete {id}',
    reminder_empty: 'Nessun promemoria attivo. Creane uno con /remind in 30m <testo>.',
    reminder_list_header: 'I tuoi promemoria attivi ({count}):',
    reminder_deleted: 'Promemoria {id} eliminato.',
    reminder_not_found: 'Promemoria {id} non trovato.',
    reminder_storage_unavailable: 'Archiviazione promemoria non disponibile.',
    sticker_delivered: 'Sticker SVG inviato ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Impossibile inviare lo sticker SVG ({filename}).',
    api_failed: 'Richiesta API pubblica non riuscita ({kind}): {error}',
    privacy_hint: 'Modalità ospite: nessun salvataggio automatico. /memory on o /mydata delete.',
    error_generic: 'Si è verificato un errore. Riprova.',
  }),
  pt: Object.freeze({
    reminder_saved: 'Lembrete salvo ({id}): "{text}"\nHorário: {schedule} | UTC: {dueIso}\nExcluir: /remind delete {id}',
    reminder_empty: 'Você não tem lembretes ativos. Crie um com /remind in 30m <texto>.',
    reminder_list_header: 'Seus lembretes ativos ({count}):',
    reminder_deleted: 'Lembrete {id} excluído.',
    reminder_not_found: 'Lembrete {id} não encontrado.',
    reminder_storage_unavailable: 'Armazenamento de lembretes indisponível.',
    sticker_delivered: 'Sticker SVG enviado ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Não foi possível enviar o sticker SVG ({filename}).',
    api_failed: 'Falha na API pública ({kind}): {error}',
    privacy_hint: 'Modo convidado: sem salvamento automático. /memory on ou /mydata delete.',
    error_generic: 'Ocorreu um erro ao processar sua solicitação.',
  }),
  he: Object.freeze({
    reminder_saved: 'התזכורת נשמרה ({id}): "{text}"\nמועד: {schedule} | UTC: {dueIso}\nמחיקה: /remind delete {id}',
    reminder_empty: 'אין לך תזכורות פעילות. צור אחת עם /remind in 30m <טקסט>.',
    reminder_list_header: 'התזכורות הפעילות שלך ({count}):',
    reminder_deleted: 'התזכורת {id} נמחקה.',
    reminder_not_found: 'התזכורת {id} לא נמצאה.',
    reminder_storage_unavailable: 'אחסון התזכורות אינו זמין כרגע.',
    sticker_delivered: 'מדבקת SVG נשלחה ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'שליחת מדבקת SVG ({filename}) נכשלה.',
    api_failed: 'בקשת ה-API הציבורית נכשלה ({kind}): {error}',
    privacy_hint: 'מצב אורח: ללא שמירה אוטומטית. /memory on או /mydata delete.',
    error_generic: 'אירעה שגיאה בעיבוד הבקשה.',
  }),
  el: Object.freeze({
    reminder_saved: 'Η υπενθύμιση αποθηκεύτηκε ({id}): "{text}"\nΏρα: {schedule} | UTC: {dueIso}\nΔιαγραφή: /remind delete {id}',
    reminder_empty: 'Δεν έχετε ενεργές υπενθυμίσεις. Δημιουργήστε με /remind in 30m <κείμενο>.',
    reminder_list_header: 'Οι ενεργές υπενθυμίσεις σας ({count}):',
    reminder_deleted: 'Η υπενθύμιση {id} διαγράφηκε.',
    reminder_not_found: 'Η υπενθύμιση {id} δεν βρέθηκε.',
    reminder_storage_unavailable: 'Η αποθήκευση υπενθυμίσεων δεν είναι διαθέσιμη.',
    sticker_delivered: 'Στάλθηκε αυτοκόλλητο SVG ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Αποτυχία αποστολής αυτοκόλλητου SVG ({filename}).',
    api_failed: 'Αποτυχία δημόσιου API ({kind}): {error}',
    privacy_hint: 'Λειτουργία επισκέπτη: χωρίς αυτόματη αποθήκευση. /memory on ή /mydata delete.',
    error_generic: 'Παρουσιάστηκε σφάλμα κατά την επεξεργασία.',
  }),
  th: Object.freeze({
    reminder_saved: 'บันทึกการแจ้งเตือนแล้ว ({id}): "{text}"\nกำหนด: {schedule} | UTC: {dueIso}\nลบ: /remind delete {id}',
    reminder_empty: 'คุณไม่มีการแจ้งเตือนที่ใช้งานอยู่ สร้างด้วย /remind in 30m <ข้อความ>',
    reminder_list_header: 'การแจ้งเตือนที่ใช้งานอยู่ ({count}):',
    reminder_deleted: 'ลบการแจ้งเตือน {id} แล้ว',
    reminder_not_found: 'ไม่พบการแจ้งเตือน {id}',
    reminder_storage_unavailable: 'พื้นที่จัดเก็บการแจ้งเตือนไม่พร้อมใช้งาน',
    sticker_delivered: 'ส่งสติกเกอร์ SVG แล้ว ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'ไม่สามารถส่งสติกเกอร์ SVG ({filename}) ได้',
    api_failed: 'คำขอ API สาธารณะล้มเหลว ({kind}): {error}',
    privacy_hint: 'โหมดผู้เยี่ยมชม: ไม่บันทึกอัตโนมัติ /memory on หรือ /mydata delete',
    error_generic: 'เกิดข้อผิดพลาดในการดำเนินการ',
  }),
  id: Object.freeze({
    reminder_saved: 'Pengingat disimpan ({id}): "{text}"\nJadwal: {schedule} | UTC: {dueIso}\nHapus: /remind delete {id}',
    reminder_empty: 'Tidak ada pengingat aktif. Buat dengan /remind in 30m <teks>.',
    reminder_list_header: 'Pengingat aktif Anda ({count}):',
    reminder_deleted: 'Pengingat {id} dihapus.',
    reminder_not_found: 'Pengingat {id} tidak ditemukan.',
    reminder_storage_unavailable: 'Penyimpanan pengingat sedang tidak tersedia.',
    sticker_delivered: 'Stiker SVG terkirim ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Gagal mengirim stiker SVG ({filename}).',
    api_failed: 'Permintaan API publik gagal ({kind}): {error}',
    privacy_hint: 'Mode tamu: tanpa simpan otomatis. /memory on atau /mydata delete.',
    error_generic: 'Terjadi kesalahan saat memproses permintaan.',
  }),
  nl: Object.freeze({
    reminder_saved: 'Herinnering opgeslagen ({id}): "{text}"\nPlanning: {schedule} | UTC: {dueIso}\nVerwijderen: /remind delete {id}',
    reminder_empty: 'Je hebt geen actieve herinneringen. Maak er een met /remind in 30m <tekst>.',
    reminder_list_header: 'Je actieve herinneringen ({count}):',
    reminder_deleted: 'Herinnering {id} verwijderd.',
    reminder_not_found: 'Herinnering {id} niet gevonden.',
    reminder_storage_unavailable: 'Herinneringenopslag is momenteel niet beschikbaar.',
    sticker_delivered: 'SVG-sticker verzonden ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Kon SVG-sticker ({filename}) niet verzenden.',
    api_failed: 'Openbare API-aanvraag mislukt ({kind}): {error}',
    privacy_hint: 'Gastmodus: niets automatisch opgeslagen. /memory on of /mydata delete.',
    error_generic: 'Er is een fout opgetreden bij het verwerken.',
  }),
  pl: Object.freeze({
    reminder_saved: 'Przypomnienie zapisane ({id}): "{text}"\nHarmonogram: {schedule} | UTC: {dueIso}\nUsuń: /remind delete {id}',
    reminder_empty: 'Nie masz aktywnych przypomnień. Utwórz: /remind in 30m <tekst>.',
    reminder_list_header: 'Twoje aktywne przypomnienia ({count}):',
    reminder_deleted: 'Przypomnienie {id} usunięte.',
    reminder_not_found: 'Nie znaleziono przypomnienia {id}.',
    reminder_storage_unavailable: 'Magazyn przypomnień jest obecnie niedostępny.',
    sticker_delivered: 'Naklejka SVG wysłana ({width}x{height}, {theme}): {filename}',
    sticker_failed: 'Nie udało się wysłać naklejki SVG ({filename}).',
    api_failed: 'Żądanie publicznego API nie powiodło się ({kind}): {error}',
    privacy_hint: 'Tryb gościa: brak automatycznego zapisu. /memory on lub /mydata delete.',
    error_generic: 'Wystąpił błąd podczas przetwarzania żądania.',
  }),
});

export function getLocalizedCopy(langCode, key, vars = {}) {
  const code = normalizeIsoCode(langCode) ?? 'en';
  const table = LOCALIZED_COPY[code] ?? LOCALIZED_COPY.en;
  const template = table[key] ?? LOCALIZED_COPY.en[key] ?? String(key ?? '');
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
}
