// Free Keyless Public-APIs Toolkit inspired by github.com/public-apis/public-apis.
// Zero API keys, strict HTTPS host allowlist, redirect:'manual', hard timeout,
// bounded JSON body reads, and redacted error messages. World Clock uses pure
// Intl.DateTimeFormat with zero network calls.

import { assertPublicUrl, readBoundedJsonBody, readBoundedTextBody, redactSensitiveText } from './security.mjs';
import { commandSuffixAllowed } from './telegram-agents.mjs';

export const PUBLIC_API_ALLOWED_HOSTS = Object.freeze([
  'api.open-meteo.com',
  'geocoding-api.open-meteo.com',
  'open.er-api.com',
  'api.frankfurter.dev',
  'api.frankfurter.app',
  'api.nasa.gov',
  'api.openalex.org',
  'api.dictionaryapi.dev',
  'date.nager.at',
  'restcountries.com',
  'api.worldbank.org',
  'pubchem.ncbi.nlm.nih.gov',
  'export.arxiv.org',
  'hacker-news.firebaseio.com',
  'en.wikipedia.org',
  'ar.wikipedia.org',
]);

export const PUBLIC_API_COMMANDS = Object.freeze([
  'weather',
  'fx',
  'define',
  'paper',
  'time',
  'holiday',
  'nasa',
  'apod',
  'country',
  'chem',
  'pubchem',
  'arxiv',
  'hn',
  'hackernews',
  'wiki',
  'wikipedia',
]);

export const APOD_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const APOD_CACHE_MAX_ENTRIES = 16;
const apodCache = new Map();
const apodInFlight = new Map();

const EXTRA_API_CACHE_TTL_MS = 5 * 60 * 1000;
const EXTRA_API_CACHE_MAX_ENTRIES = 64;
const HN_CACHE_TTL_MS = 90 * 1000;
const HN_CACHE_MAX_ENTRIES = 32;
const WORLD_BANK_CACHE_TTL_MS = 60 * 60 * 1000;
const WIKIMEDIA_USER_AGENT = 'AI-Agent-Bridge/3.21 (+https://github.com/khaledwalid164-dev/AI-Agent-Bridge)';
const chemCache = new Map();
const arxivCache = new Map();
const wikiCache = new Map();
const hnCache = new Map();
const worldBankCountryCache = new Map();

export function clearNasaApodCache() {
  apodCache.clear();
  apodInFlight.clear();
}

export function clearExtraPublicApiCaches() {
  chemCache.clear();
  arxivCache.clear();
  wikiCache.clear();
  hnCache.clear();
  worldBankCountryCache.clear();
}

function readBoundedTtlCache(cache, key, now) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return { ...entry.value, cached: true };
}

function writeBoundedTtlCache(cache, key, value, now, ttlMs, maxEntries) {
  if (!value?.ok || ttlMs <= 0) return;
  if (cache.size >= maxEntries) {
    for (const [k, entry] of cache) {
      if (now >= entry.expiresAt) cache.delete(k);
    }
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, { value, expiresAt: now + ttlMs });
}

function hashCacheTag(raw) {
  let h = 2166136261;
  const s = String(raw ?? '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

const UPSTREAM_BIDI_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

function stripUpstreamBidi(value) {
  return String(value ?? '').replace(UPSTREAM_BIDI_RE, '');
}

function cleanUpstreamString(value, maxCodePoints = Infinity) {
  if (typeof value !== 'string') return null;
  const stripped = value.replace(UPSTREAM_BIDI_RE, '').trim();
  if (!stripped) return '';
  return Number.isFinite(maxCodePoints) ? truncateCodePoints(stripped, maxCodePoints) : stripped;
}

function sanitizeHttpsPublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const cleaned = rawUrl.replace(UPSTREAM_BIDI_RE, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:') return null;
    return assertPublicUrl(parsed.toString());
  } catch {
    return null;
  }
}

function truncateCodePoints(value, maxCodePoints) {
  const points = Array.from(String(value ?? ''));
  return points.length > maxCodePoints ? points.slice(0, maxCodePoints).join('') : points.join('');
}

function normalizeLangCode(raw) {
  const base = String(raw ?? '').trim().toLowerCase().split(/[-_]/)[0];
  if (base === 'ms') return 'id';
  if (base === 'iw') return 'he';
  return base || null;
}

function normalizeDigits(raw) {
  return String(raw ?? '')
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0))
    .replace(/\u066B/g, '.');
}

function isValidCalendarDateYmd(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function parseErApiDate(raw) {
  if (!raw) return null;
  const parsed = Date.parse(String(raw));
  if (!Number.isFinite(parsed)) return null;
  const ymd = new Date(parsed).toISOString().slice(0, 10);
  return isValidCalendarDateYmd(ymd) ? ymd : null;
}

const API_LABELS = Object.freeze({
  en: {
    failed: (k, e) => `Public API request failed (${k}): ${e}`,
    timeHeader: 'World Clock (0 network calls):',
    weatherLabel: (loc) => `Weather — ${loc}`,
    humidity: 'Humidity', wind: 'Wind', minMax: 'Min/Max',
    fxLabel: (d) => `FX (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Academic papers for "${q}" (OpenAlex):`,
    paperEmpty: (q) => `No papers found for "${q}".`,
    citations: 'citations',
    holidayHeader: (c, y) => `Public holidays — ${c} (${y}):`,
    holidayEmpty: (c, y) => `No public holidays listed for ${c} in ${y}.`,
    holidayShowing: (shown, total) => `Showing ${shown} of ${total} holidays.`,
    capital: 'Capital', region: 'Region', population: 'Population', currencies: 'Currencies',
    source: 'Source',
    chemHeader: (q) => `PubChem Compound — ${q}:`,
    formula: 'Formula', molWeight: 'MW', iupac: 'IUPAC', smiles: 'SMILES',
    arxivHeader: (q) => `arXiv Preprints for "${q}":`,
    arxivEmpty: (q) => `No arXiv preprints found for "${q}".`,
    hnHeader: 'Hacker News Top Stories:',
    hnEmpty: 'No Hacker News stories available.',
    points: 'pts',
    wikiHeader: (t, l) => `Wikipedia (${l}) — ${t}:`,
  },
  ar: {
    failed: (k, e) => `تعذر تنفيذ الطلب (${k}): ${e}`,
    timeHeader: 'الوقت العالمي الآن (0 طلبات شبكة):',
    weatherLabel: (loc) => `الطقس في ${loc}`,
    humidity: 'الرطوبة', wind: 'الرياح', minMax: 'الصغرى/العظمى',
    fxLabel: (d) => `سعر الصرف (${d})`,
    nasaLabel: (d) => `ناسا APOD (${d})`,
    paperHeader: (q) => `أبحاث علمية لـ "${q}" (OpenAlex):`,
    paperEmpty: (q) => `لا توجد أبحاث مطابقة لـ "${q}".`,
    citations: 'الاستشهادات',
    holidayHeader: (c, y) => `العطلات الرسمية — ${c} (${y}):`,
    holidayEmpty: (c, y) => `لا توجد عطلات مسجلة لـ ${c} في ${y}.`,
    holidayShowing: (shown, total) => `يتم عرض ${shown} من أصل ${total} عطلة.`,
    capital: 'العاصمة', region: 'الإقليم', population: 'السكان', currencies: 'العملات',
    source: 'المصدر',
    chemHeader: (q) => `مركب كيميائي (PubChem) — ${q}:`,
    formula: 'الصيغة', molWeight: 'الوزن الجزيئي', iupac: 'اسم IUPAC', smiles: 'SMILES',
    arxivHeader: (q) => `أوراق arXiv لـ "${q}":`,
    arxivEmpty: (q) => `لا توجد أوراق في arXiv لـ "${q}".`,
    hnHeader: 'أهم أخبار Hacker News:',
    hnEmpty: 'لا توجد أخبار متاحة من Hacker News.',
    points: 'نقطة',
    wikiHeader: (t, l) => `ويكيبيديا (${l}) — ${t}:`,
  },
  fr: {
    failed: (k, e) => `Échec de la requête API publique (${k}) : ${e}`,
    timeHeader: 'Horloge mondiale (0 appel réseau) :',
    weatherLabel: (loc) => `Météo — ${loc}`,
    humidity: 'Humidité', wind: 'Vent', minMax: 'Min/Max',
    fxLabel: (d) => `Change (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Articles académiques pour "${q}" (OpenAlex) :`,
    paperEmpty: (q) => `Aucun article trouvé pour "${q}".`,
    citations: 'citations',
    holidayHeader: (c, y) => `Jours fériés — ${c} (${y}) :`,
    holidayEmpty: (c, y) => `Aucun jour férié trouvé pour ${c} en ${y}.`,
    holidayShowing: (shown, total) => `Affichage de ${shown} sur ${total} jours fériés.`,
    capital: 'Capitale', region: 'Région', population: 'Population', currencies: 'Devises',
    source: 'Source',
  },
  es: {
    failed: (k, e) => `Error en la API pública (${k}): ${e}`,
    timeHeader: 'Reloj mundial (0 llamadas de red):',
    weatherLabel: (loc) => `Clima — ${loc}`,
    humidity: 'Humedad', wind: 'Viento', minMax: 'Mín/Máx',
    fxLabel: (d) => `Tipo de cambio (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Artículos académicos para "${q}" (OpenAlex):`,
    paperEmpty: (q) => `No se encontraron artículos para "${q}".`,
    citations: 'citas',
    holidayHeader: (c, y) => `Días festivos — ${c} (${y}):`,
    holidayEmpty: (c, y) => `No hay días festivos registrados para ${c} en ${y}.`,
    holidayShowing: (shown, total) => `Mostrando ${shown} de ${total} días festivos.`,
    capital: 'Capital', region: 'Región', population: 'Población', currencies: 'Monedas',
    source: 'Fuente',
  },
  de: {
    failed: (k, e) => `Öffentliche API fehlgeschlagen (${k}): ${e}`,
    timeHeader: 'Weltuhr (0 Netzwerkanfragen):',
    weatherLabel: (loc) => `Wetter — ${loc}`,
    humidity: 'Luftfeuchtigkeit', wind: 'Wind', minMax: 'Min/Max',
    fxLabel: (d) => `Wechselkurs (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Wissenschaftliche Arbeiten zu "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Keine Arbeiten gefunden für "${q}".`,
    citations: 'Zitate',
    holidayHeader: (c, y) => `Feiertage — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Keine Feiertage für ${c} im Jahr ${y} gefunden.`,
    holidayShowing: (shown, total) => `Zeige ${shown} von ${total} Feiertagen.`,
    capital: 'Hauptstadt', region: 'Region', population: 'Bevölkerung', currencies: 'Währungen',
    source: 'Quelle',
  },
  ru: {
    failed: (k, e) => `Ошибка публичного API (${k}): ${e}`,
    timeHeader: 'Мировое время (0 сетевых запросов):',
    weatherLabel: (loc) => `Погода — ${loc}`,
    humidity: 'Влажность', wind: 'Ветер', minMax: 'Мин/Макс',
    fxLabel: (d) => `Курс валют (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Научные статьи по запросу "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Статьи по запросу "${q}" не найдены.`,
    citations: 'цитирований',
    holidayHeader: (c, y) => `Праздники — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Праздники для ${c} в ${y} не найдены.`,
    holidayShowing: (shown, total) => `Показано ${shown} из ${total} праздников.`,
    capital: 'Столица', region: 'Регион', population: 'Население', currencies: 'Валюты',
    source: 'Источник',
  },
  tr: {
    failed: (k, e) => `Genel API isteği başarısız (${k}): ${e}`,
    timeHeader: 'Dünya Saati (0 ağ çağrısı):',
    weatherLabel: (loc) => `Hava Durumu — ${loc}`,
    humidity: 'Nem', wind: 'Rüzgar', minMax: 'En düşük/En yüksek',
    fxLabel: (d) => `Döviz Kuru (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `"${q}" için akademik makaleler (OpenAlex):`,
    paperEmpty: (q) => `"${q}" için makale bulunamadı.`,
    citations: 'atıf',
    holidayHeader: (c, y) => `Resmi tatiller — ${c} (${y}):`,
    holidayEmpty: (c, y) => `${y} yılında ${c} için tatil bulunamadı.`,
    holidayShowing: (shown, total) => `Toplam ${total} tatilden ${shown} tanesi gösteriliyor.`,
    capital: 'Başkent', region: 'Bölge', population: 'Nüfus', currencies: 'Para birimleri',
    source: 'Kaynak',
  },
  pt: {
    failed: (k, e) => `Falha na API pública (${k}): ${e}`,
    timeHeader: 'Relógio mundial (0 chamadas de rede):',
    weatherLabel: (loc) => `Clima — ${loc}`,
    humidity: 'Umidade', wind: 'Vento', minMax: 'Mín/Máx',
    fxLabel: (d) => `Câmbio (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Artigos acadêmicos para "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Nenhum artigo encontrado para "${q}".`,
    citations: 'citações',
    holidayHeader: (c, y) => `Feriados — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Nenhum feriado listado para ${c} em ${y}.`,
    holidayShowing: (shown, total) => `Mostrando ${shown} de ${total} feriados.`,
    capital: 'Capital', region: 'Região', population: 'População', currencies: 'Moedas',
    source: 'Fonte',
  },
  it: {
    failed: (k, e) => `Richiesta API pubblica non riuscita (${k}): ${e}`,
    timeHeader: 'Orologio mondiale (0 chiamate di rete):',
    weatherLabel: (loc) => `Meteo — ${loc}`,
    humidity: 'Umidità', wind: 'Vento', minMax: 'Min/Max',
    fxLabel: (d) => `Cambio (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Articoli accademici per "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Nessun articolo trovato per "${q}".`,
    citations: 'citazioni',
    holidayHeader: (c, y) => `Festività — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Nessuna festività trovata per ${c} nel ${y}.`,
    holidayShowing: (shown, total) => `Mostrati ${shown} di ${total} giorni festivi.`,
    capital: 'Capitale', region: 'Regione', population: 'Popolazione', currencies: 'Valute',
    source: 'Fonte',
  },
  zh: {
    failed: (k, e) => `公共 API 请求失败 (${k})：${e}`,
    timeHeader: '世界时钟（0 次网络请求）：',
    weatherLabel: (loc) => `天气 — ${loc}`,
    humidity: '湿度', wind: '风速', minMax: '最低/最高',
    fxLabel: (d) => `汇率 (${d})`,
    nasaLabel: (d) => `NASA 每日天文图 (${d})`,
    paperHeader: (q) => `“${q}” 的学术论文 (OpenAlex)：`,
    paperEmpty: (q) => `未找到与 “${q}” 相关的论文。`,
    citations: '引用',
    holidayHeader: (c, y) => `公共假期 — ${c} (${y})：`,
    holidayEmpty: (c, y) => `未找到 ${c} 在 ${y} 年的假期。`,
    holidayShowing: (shown, total) => `显示 ${total} 个假期中的前 ${shown} 个。`,
    capital: '首都', region: '地区', population: '人口', currencies: '货币',
    source: '来源',
  },
  ja: {
    failed: (k, e) => `公開APIリクエストに失敗しました (${k}): ${e}`,
    timeHeader: '世界時計 (ネットワーク呼び出し0回):',
    weatherLabel: (loc) => `天気 — ${loc}`,
    humidity: '湿度', wind: '風速', minMax: '最低/最高',
    fxLabel: (d) => `為替 (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `「${q}」の学術論文 (OpenAlex):`,
    paperEmpty: (q) => `「${q}」に一致する論文はありません。`,
    citations: '被引用',
    holidayHeader: (c, y) => `祝日 — ${c} (${y}):`,
    holidayEmpty: (c, y) => `${y}年の${c}の祝日は見つかりませんでした。`,
    holidayShowing: (shown, total) => `${total}件中${shown}件の祝日を表示しています。`,
    capital: '首都', region: '地域', population: '人口', currencies: '通貨',
    source: '出典',
  },
  ko: {
    failed: (k, e) => `공개 API 요청 실패 (${k}): ${e}`,
    timeHeader: '세계 시계 (네트워크 호출 0회):',
    weatherLabel: (loc) => `날씨 — ${loc}`,
    humidity: '습도', wind: '풍속', minMax: '최저/최고',
    fxLabel: (d) => `환율 (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `"${q}" 학술 논문 (OpenAlex):`,
    paperEmpty: (q) => `"${q}"에 대한 논문이 없습니다.`,
    citations: '인용',
    holidayHeader: (c, y) => `공휴일 — ${c} (${y}):`,
    holidayEmpty: (c, y) => `${y}년 ${c}의 공휴일 정보가 없습니다.`,
    holidayShowing: (shown, total) => `총 ${total}개의 공휴일 중 ${shown}개 표시.`,
    capital: '수도', region: '지역', population: '인구', currencies: '통화',
    source: '출처',
  },
  hi: {
    failed: (k, e) => `पब्लिक API अनुरोध विफल (${k}): ${e}`,
    timeHeader: 'विश्व घड़ी (0 नेटवर्क कॉल):',
    weatherLabel: (loc) => `मौसम — ${loc}`,
    humidity: 'नमी', wind: 'हवा', minMax: 'न्यूनतम/अधिकतम',
    fxLabel: (d) => `मुद्रा दर (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `"${q}" के लिए शोध पत्र (OpenAlex):`,
    paperEmpty: (q) => `"${q}" के लिए कोई शोध पत्र नहीं मिला।`,
    citations: 'उद्धरण',
    holidayHeader: (c, y) => `सार्वजनिक अवकाश — ${c} (${y}):`,
    holidayEmpty: (c, y) => `${y} में ${c} के लिए कोई अवकाश नहीं मिला।`,
    holidayShowing: (shown, total) => `${total} में से ${shown} अवकाश दिखाए जा रहे हैं।`,
    capital: 'राजधानी', region: 'क्षेत्र', population: 'जनसंख्या', currencies: 'मुद्राएँ',
    source: 'स्रोत',
  },
  ur: {
    failed: (k, e) => `پبلک API درخواست ناکام (${k}): ${e}`,
    timeHeader: 'عالمی وقت (0 نیٹ ورک کالز):',
    weatherLabel: (loc) => `موسم — ${loc}`,
    humidity: 'نمی', wind: 'ہوا', minMax: 'کم/زیادہ',
    fxLabel: (d) => `شرح مبادلہ (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `"${q}" کے تحقیقی مقالے (OpenAlex):`,
    paperEmpty: (q) => `"${q}" کے لیے کوئی مقالہ نہیں ملا۔`,
    citations: 'حوالہ جات',
    holidayHeader: (c, y) => `عام تعطیلات — ${c} (${y}):`,
    holidayEmpty: (c, y) => `${y} میں ${c} کے لیے کوئی تعطیل نہیں ملی۔`,
    holidayShowing: (shown, total) => `${total} میں سے ${shown} تعطیلات دکھائی جا رہی ہیں۔`,
    capital: 'دارالحکومت', region: 'خطہ', population: 'آبادی', currencies: 'کرنسیاں',
    source: 'ماخذ',
  },
  fa: {
    failed: (k, e) => `درخواست API عمومی ناموفق بود (${k}): ${e}`,
    timeHeader: 'ساعت جهانی (0 درخواست شبکه):',
    weatherLabel: (loc) => `آب‌وهوا — ${loc}`,
    humidity: 'رطوبت', wind: 'باد', minMax: 'کمینه/بیشینه',
    fxLabel: (d) => `نرخ ارز (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `مقالات علمی برای "${q}" (OpenAlex):`,
    paperEmpty: (q) => `مقاله‌ای برای "${q}" یافت نشد.`,
    citations: 'استنادها',
    holidayHeader: (c, y) => `تعطیلات رسمی — ${c} (${y}):`,
    holidayEmpty: (c, y) => `تعطیلی برای ${c} در سال ${y} یافت نشد.`,
    holidayShowing: (shown, total) => `نمایش ${shown} از ${total} تعطیل رسمی.`,
    capital: 'پایتخت', region: 'منطقه', population: 'جمعیت', currencies: 'ارزها',
    source: 'منبع',
  },
  he: {
    failed: (k, e) => `בקשת ה-API הציבורית נכשלה (${k}): ${e}`,
    timeHeader: 'שעון עולמי (0 קריאות רשת):',
    weatherLabel: (loc) => `מזג אוויר — ${loc}`,
    humidity: 'לחות', wind: 'רוח', minMax: 'מינ׳/מקס׳',
    fxLabel: (d) => `שער חליפין (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `מאמרים אקדמיים עבור "${q}" (OpenAlex):`,
    paperEmpty: (q) => `לא נמצאו מאמרים עבור "${q}".`,
    citations: 'ציטוטים',
    holidayHeader: (c, y) => `חגים — ${c} (${y}):`,
    holidayEmpty: (c, y) => `לא נמצאו חגים עבור ${c} בשנת ${y}.`,
    holidayShowing: (shown, total) => `מציג ${shown} מתוך ${total} חגים.`,
    capital: 'בירה', region: 'אזור', population: 'אוכלוסייה', currencies: 'מטבעות',
    source: 'מקור',
  },
  el: {
    failed: (k, e) => `Αποτυχία δημόσιου API (${k}): ${e}`,
    timeHeader: 'Παγκόσμιο ρολόι (0 κλήσεις δικτύου):',
    weatherLabel: (loc) => `Καιρός — ${loc}`,
    humidity: 'Υγρασία', wind: 'Άνεμος', minMax: 'Ελάχ./Μέγ.',
    fxLabel: (d) => `Ισοτιμία (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Επιστημονικές δημοσιεύσεις για "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Δεν βρέθηκαν δημοσιεύσεις για "${q}".`,
    citations: 'παραπομπές',
    holidayHeader: (c, y) => `Αργίες — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Δεν βρέθηκαν αργίες για ${c} το ${y}.`,
    holidayShowing: (shown, total) => `Εμφάνιση ${shown} από ${total} αργίες.`,
    capital: 'Πρωτεύουσα', region: 'Περιοχή', population: 'Πληθυσμός', currencies: 'Νομίσματα',
    source: 'Πηγή',
  },
  th: {
    failed: (k, e) => `คำขอ API สาธารณะล้มเหลว (${k}): ${e}`,
    timeHeader: 'นาฬิกาโลก (0 คำขอเครือข่าย):',
    weatherLabel: (loc) => `สภาพอากาศ — ${loc}`,
    humidity: 'ความชื้น', wind: 'ลม', minMax: 'ต่ำสุด/สูงสุด',
    fxLabel: (d) => `อัตราแลกเปลี่ยน (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `งานวิจัยสำหรับ "${q}" (OpenAlex):`,
    paperEmpty: (q) => `ไม่พบงานวิจัยสำหรับ "${q}"`,
    citations: 'การอ้างอิง',
    holidayHeader: (c, y) => `วันหยุด — ${c} (${y}):`,
    holidayEmpty: (c, y) => `ไม่พบวันหยุดสำหรับ ${c} ในปี ${y}`,
    holidayShowing: (shown, total) => `แสดง ${shown} จากทั้งหมด ${total} วันหยุด`,
    capital: 'เมืองหลวง', region: 'ภูมิภาค', population: 'ประชากร', currencies: 'สกุลเงิน',
    source: 'แหล่งที่มา',
  },
  id: {
    failed: (k, e) => `Permintaan API publik gagal (${k}): ${e}`,
    timeHeader: 'Jam dunia (0 panggilan jaringan):',
    weatherLabel: (loc) => `Cuaca — ${loc}`,
    humidity: 'Kelembapan', wind: 'Angin', minMax: 'Min/Maks',
    fxLabel: (d) => `Kurs (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Makalah akademik untuk "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Tidak ada makalah untuk "${q}".`,
    citations: 'sitasi',
    holidayHeader: (c, y) => `Hari libur — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Tidak ada hari libur untuk ${c} pada ${y}.`,
    holidayShowing: (shown, total) => `Menampilkan ${shown} dari ${total} hari libur.`,
    capital: 'Ibu kota', region: 'Wilayah', population: 'Populasi', currencies: 'Mata uang',
    source: 'Sumber',
  },
  nl: {
    failed: (k, e) => `Openbare API-aanvraag mislukt (${k}): ${e}`,
    timeHeader: 'Wereldklok (0 netwerkaanroepen):',
    weatherLabel: (loc) => `Weer — ${loc}`,
    humidity: 'Luchtvochtigheid', wind: 'Wind', minMax: 'Min/Max',
    fxLabel: (d) => `Wisselkoers (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Wetenschappelijke artikelen voor "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Geen artikelen gevonden voor "${q}".`,
    citations: 'citaties',
    holidayHeader: (c, y) => `Feestdagen — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Geen feestdagen gevonden voor ${c} in ${y}.`,
    holidayShowing: (shown, total) => `${shown} van ${total} feestdagen weergegeven.`,
    capital: 'Hoofdstad', region: 'Regio', population: 'Bevolking', currencies: 'Valuta',
    source: 'Bron',
  },
  pl: {
    failed: (k, e) => `Żądanie publicznego API nie powiodło się (${k}): ${e}`,
    timeHeader: 'Zegar światowy (0 wywołań sieciowych):',
    weatherLabel: (loc) => `Pogoda — ${loc}`,
    humidity: 'Wilgotność', wind: 'Wiatr', minMax: 'Min/Maks',
    fxLabel: (d) => `Kurs waluty (${d})`,
    nasaLabel: (d) => `NASA APOD (${d})`,
    paperHeader: (q) => `Artykuły naukowe dla "${q}" (OpenAlex):`,
    paperEmpty: (q) => `Nie znaleziono artykułów dla "${q}".`,
    citations: 'cytowań',
    holidayHeader: (c, y) => `Święta — ${c} (${y}):`,
    holidayEmpty: (c, y) => `Brak świąt dla ${c} w ${y}.`,
    holidayShowing: (shown, total) => `Wyświetlono ${shown} z ${total} świąt.`,
    capital: 'Stolica', region: 'Region', population: 'Populacja', currencies: 'Waluty',
    source: 'Źródło',
  },
});

const ALLOWED_HOST_SET = new Set(PUBLIC_API_ALLOWED_HOSTS);

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_BYTES = 262_144;

export const WORLD_CLOCK_ZONES = Object.freeze([
  Object.freeze({ id: 'cairo', labelEn: 'Cairo', labelAr: 'القاهرة', timeZone: 'Africa/Cairo' }),
  Object.freeze({ id: 'utc', labelEn: 'UTC', labelAr: 'UTC', timeZone: 'UTC' }),
  Object.freeze({ id: 'riyadh', labelEn: 'Riyadh', labelAr: 'الرياض', timeZone: 'Asia/Riyadh' }),
  Object.freeze({ id: 'london', labelEn: 'London', labelAr: 'لندن', timeZone: 'Europe/London' }),
  Object.freeze({ id: 'new_york', labelEn: 'New York', labelAr: 'نيويورك', timeZone: 'America/New_York' }),
  Object.freeze({ id: 'tokyo', labelEn: 'Tokyo', labelAr: 'طوكيو', timeZone: 'Asia/Tokyo' }),
]);

const COUNTRY_CODE_MAP = Object.freeze({
  egypt: 'EG', eg: 'EG', 'مصر': 'EG',
  saudi: 'SA', 'saudi arabia': 'SA', ksa: 'SA', sa: 'SA', 'السعودية': 'SA',
  uae: 'AE', ae: 'AE', 'الامارات': 'AE', 'الإمارات': 'AE',
  us: 'US', usa: 'US', 'united states': 'US', america: 'US', 'امريكا': 'US', 'أمريكا': 'US',
  uk: 'GB', gb: 'GB', britain: 'GB', england: 'GB', 'بريطانيا': 'GB',
  germany: 'DE', de: 'DE', 'المانيا': 'DE', 'ألمانيا': 'DE',
  france: 'FR', fr: 'FR', 'فرنسا': 'FR',
  japan: 'JP', jp: 'JP', 'اليابان': 'JP',
});

const CURRENCY_ALIASES = Object.freeze({
  egp: 'EGP', 'جنيه': 'EGP', 'جنيه مصري': 'EGP',
  usd: 'USD', '$': 'USD', 'دولار': 'USD',
  eur: 'EUR', '€': 'EUR', 'يورو': 'EUR',
  gbp: 'GBP', '£': 'GBP', 'استرليني': 'GBP',
  sar: 'SAR', 'ريال': 'SAR',
  aed: 'AED', 'درهم': 'AED',
  jpy: 'JPY', 'ين': 'JPY',
  kwd: 'KWD', 'دينار': 'KWD',
});

function normalizeInput(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/')
    .trim();
}

function assertAllowedPublicApiUrl(rawUrl) {
  const safe = assertPublicUrl(rawUrl);
  const parsed = new URL(safe);
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!ALLOWED_HOST_SET.has(host)) {
    throw new Error(`PUBLIC_API_HOST_BLOCKED: host ${host} is not allowlisted`);
  }
  return safe;
}

export async function safePublicApiFetch(
  rawUrl,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    secrets = [],
    headers = {},
    responseType = 'json',
  } = {},
) {
  const url = assertAllowedPublicApiUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`PUBLIC_API_TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
  let res = null;
  let readingBody = false;
  try {
    const defaultAccept = responseType === 'text'
      ? 'application/atom+xml, application/xml, text/xml, text/plain'
      : 'application/json';
    res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        Accept: defaultAccept,
        'User-Agent': 'AI-Agent-Bridge-PublicApis/1.0',
        ...headers,
      },
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status: res.status,
        error: `PUBLIC_API_REDIRECT_BLOCKED: HTTP ${res.status}`,
      };
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status: res.status,
        error: `PUBLIC_API_HTTP_ERROR: HTTP ${res.status}`,
      };
    }
    readingBody = true;
    const data = responseType === 'text'
      ? await readBoundedTextBody(res, maxBytes)
      : await readBoundedJsonBody(res, maxBytes);
    return { ok: true, status: res.status, url, data };
  } catch (err) {
    if (res?.body && (!readingBody || res.body.locked !== true)) {
      await res.body.cancel?.().catch(() => {});
    }
    const msg = redactSensitiveText(err?.message ?? String(err), secrets, 240);
    return { ok: false, status: 0, error: msg || 'PUBLIC_API_FETCH_FAILED' };
  } finally {
    clearTimeout(timer);
  }
}

export function buildWorldClock({ now = Date.now(), zones = WORLD_CLOCK_ZONES } = {}) {
  const date = new Date(now);
  const entries = zones.map(z => {
    const formatted = new Intl.DateTimeFormat('en-GB', {
      timeZone: z.timeZone,
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: false,
    }).format(date);
    return Object.freeze({
      id: z.id,
      labelEn: z.labelEn,
      labelAr: z.labelAr,
      timeZone: z.timeZone,
      formatted,
    });
  });
  return Object.freeze({
    kind: 'time',
    ok: true,
    source: 'Intl.DateTimeFormat (0 network calls)',
    iso: date.toISOString(),
    entries: Object.freeze(entries),
  });
}

function parseFxArgs(arg) {
  const cleaned = normalizeDigits(arg).trim();
  if (!cleaned) return null;
  const m = cleaned.match(/^(?:(\d+(?:\.\d+)?)\s*)?([A-Za-z$€£\u0600-\u06FF]+)\s+(?:to|in|->|=>|إلى|الى|لـ|ل)\s+([A-Za-z$€£\u0600-\u06FF]+)$/i);
  if (!m) return null;
  const amount = m[1] ? Number(m[1]) : 1;
  const from = CURRENCY_ALIASES[m[2].toLowerCase()] ?? m[2].toUpperCase();
  const to = CURRENCY_ALIASES[m[3].toLowerCase()] ?? m[3].toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) return null;
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return null;
  return { amount, from, to };
}

function parseHolidayArgs(arg, now = Date.now()) {
  const cleaned = String(arg ?? '').trim();
  const defaultYear = new Date(now).getUTCFullYear();
  if (!cleaned) return { countryCode: 'EG', year: defaultYear, rawCountry: 'EG' };
  const yearMatch = cleaned.match(/\b(20\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : defaultYear;
  const withoutYear = cleaned.replace(/\b20\d{2}\b/, '').trim().toLowerCase();
  const countryCode = COUNTRY_CODE_MAP[withoutYear] ?? (/^[a-z]{2}$/i.test(withoutYear) ? withoutYear.toUpperCase() : null);
  if (!countryCode) return null;
  return { countryCode, year, rawCountry: withoutYear || countryCode };
}

export function parsePublicApiCommand(text, expectedBotUsername) {
  const normalized = normalizeInput(text);
  const slash = normalized.match(/^\/(weather|fx|define|paper|time|holiday|nasa|apod|country|chem|pubchem|arxiv|hn|hackernews|wiki|wikipedia)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!slash) return null;
  if (!commandSuffixAllowed(slash[2], expectedBotUsername)) return null;
  const rawCmd = slash[1].toLowerCase();
  const arg = String(slash[3] ?? '').trim();
  const cmd = rawCmd === 'apod'
    ? 'nasa'
    : (rawCmd === 'pubchem'
      ? 'chem'
      : (rawCmd === 'hackernews'
        ? 'hn'
        : (rawCmd === 'wikipedia' ? 'wiki' : rawCmd)));

  if (cmd === 'time') return { kind: 'time', command: 'time', arg };
  if (cmd === 'nasa') return { kind: 'nasa', command: 'nasa', arg };

  if (cmd === 'weather') {
    if (!arg) return { kind: 'weather', command: 'weather', arg: '', needsArg: true };
    const coordMatch = arg.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (coordMatch) {
      const lat = Number(coordMatch[1]);
      const lon = Number(coordMatch[2]);
      if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        return { kind: 'weather', command: 'weather', arg, lat, lon, city: null };
      }
      return { kind: 'weather', command: 'weather', arg, invalid: true, lat: null, lon: null, city: null };
    }
    return { kind: 'weather', command: 'weather', arg, city: arg, lat: null, lon: null };
  }

  if (cmd === 'fx') {
    if (!arg) return { kind: 'fx', command: 'fx', arg: '', needsArg: true };
    const parsed = parseFxArgs(arg);
    if (!parsed) return { kind: 'fx', command: 'fx', arg, invalid: true };
    return { kind: 'fx', command: 'fx', arg, ...parsed };
  }

  if (cmd === 'define') {
    if (!arg) return { kind: 'define', command: 'define', arg: '', needsArg: true };
    return { kind: 'define', command: 'define', arg, word: truncateCodePoints(arg.split(/\s+/)[0], 64) };
  }

  if (cmd === 'paper') {
    if (!arg) return { kind: 'paper', command: 'paper', arg: '', needsArg: true };
    return { kind: 'paper', command: 'paper', arg, query: truncateCodePoints(arg, 160) };
  }

  if (cmd === 'holiday') {
    const parsed = parseHolidayArgs(arg);
    if (!parsed) return { kind: 'holiday', command: 'holiday', arg, invalid: true };
    return { kind: 'holiday', command: 'holiday', arg, ...parsed };
  }

  if (cmd === 'country') {
    if (!arg) return { kind: 'country', command: 'country', arg: '', needsArg: true };
    return { kind: 'country', command: 'country', arg, query: truncateCodePoints(arg, 80) };
  }

  if (cmd === 'chem') {
    if (!arg) return { kind: 'chem', command: 'chem', arg: '', needsArg: true };
    return { kind: 'chem', command: 'chem', arg, name: truncateCodePoints(arg, 160) };
  }

  if (cmd === 'arxiv') {
    if (!arg) return { kind: 'arxiv', command: 'arxiv', arg: '', needsArg: true };
    return { kind: 'arxiv', command: 'arxiv', arg, query: truncateCodePoints(arg, 160) };
  }

  if (cmd === 'hn') {
    if (!arg) return { kind: 'hn', command: 'hn', arg: '', limit: 5 };
    const normalizedLimit = normalizeDigits(arg).trim();
    if (!/^\d+$/.test(normalizedLimit)) return { kind: 'hn', command: 'hn', arg, invalid: true };
    const limit = Math.max(1, Math.min(5, Number(normalizedLimit)));
    return { kind: 'hn', command: 'hn', arg, limit };
  }

  if (cmd === 'wiki') {
    if (!arg) return { kind: 'wiki', command: 'wiki', arg: '', needsArg: true };
    const langPrefix = arg.match(/^(en|ar)(?::|\s+)([\s\S]+)$/i);
    if (langPrefix) {
      return {
        kind: 'wiki',
        command: 'wiki',
        arg,
        lang: langPrefix[1].toLowerCase(),
        topic: truncateCodePoints(langPrefix[2].trim(), 160),
      };
    }
    const inferredLang = /[\u0600-\u06FF]/.test(arg) ? 'ar' : 'en';
    return { kind: 'wiki', command: 'wiki', arg, lang: inferredLang, topic: truncateCodePoints(arg, 160) };
  }

  return null;
}

export async function fetchWeather({ city, lat, lon } = {}, opts = {}) {
  let targetLat = lat;
  let targetLon = lon;
  let resolvedName = cleanUpstreamString(city, 120) || `${lat}, ${lon}`;
  if (!Number.isFinite(targetLat) || !Number.isFinite(targetLon)) {
    const q = cleanUpstreamString(city) ?? '';
    if (!q) return { kind: 'weather', ok: false, error: 'City or coordinates required' };
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=en&format=json`;
    const geo = await safePublicApiFetch(geoUrl, opts);
    if (!geo.ok) return { kind: 'weather', ok: false, error: geo.error };
    if (!geo.data || typeof geo.data !== 'object' || Array.isArray(geo.data) || !Array.isArray(geo.data.results)) {
      return { kind: 'weather', ok: false, error: 'invalid_upstream_payload' };
    }
    const first = geo.data.results[0];
    if (!first) return { kind: 'weather', ok: false, error: `Location not found: ${q}` };
    targetLat = first.latitude;
    targetLon = first.longitude;
    const placeName = cleanUpstreamString(first.name, 120);
    const countryCode = cleanUpstreamString(first.country_code, 16);
    resolvedName = [placeName, countryCode].filter(Boolean).join(', ');
  }
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(targetLat)}&longitude=${encodeURIComponent(targetLon)}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'weather', ok: false, error: res.error };
  const cur = res.data?.current;
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)
    || !cur || typeof cur !== 'object' || Array.isArray(cur)
    || typeof cur.temperature_2m !== 'number' || !Number.isFinite(cur.temperature_2m)) {
    return { kind: 'weather', ok: false, error: 'invalid_upstream_payload' };
  }
  const hasHumidity = cur.relative_humidity_2m !== undefined && cur.relative_humidity_2m !== null;
  const humidityValid = !hasHumidity || (typeof cur.relative_humidity_2m === 'number' && Number.isFinite(cur.relative_humidity_2m) && cur.relative_humidity_2m >= 0 && cur.relative_humidity_2m <= 100);
  const hasWind = cur.wind_speed_10m !== undefined && cur.wind_speed_10m !== null;
  const windValid = !hasWind || (typeof cur.wind_speed_10m === 'number' && Number.isFinite(cur.wind_speed_10m) && cur.wind_speed_10m >= 0);
  if (!humidityValid || !windValid) {
    return { kind: 'weather', ok: false, error: 'invalid_upstream_payload' };
  }
  const daily = res.data?.daily ?? {};
  return {
    kind: 'weather',
    ok: true,
    source: 'api.open-meteo.com',
    location: cleanUpstreamString(resolvedName, 160) || `${targetLat}, ${targetLon}`,
    latitude: targetLat,
    longitude: targetLon,
    temperatureC: cur.temperature_2m,
    humidityPct: hasHumidity ? cur.relative_humidity_2m : null,
    windKmh: hasWind ? cur.wind_speed_10m : null,
    tempMaxC: daily.temperature_2m_max?.[0] ?? null,
    tempMinC: daily.temperature_2m_min?.[0] ?? null,
  };
}

export async function fetchFxRate({ amount = 1, from, to } = {}, opts = {}) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 1e12) {
    return { kind: 'fx', ok: false, error: 'invalid_amount' };
  }
  const f = String(from ?? '').toUpperCase();
  const t = String(to ?? '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(f) || !/^[A-Z]{3}$/.test(t)) {
    return { kind: 'fx', ok: false, error: 'Valid 3-letter currency codes required (e.g. 100 USD to EGP)' };
  }
  if (f === t) {
    return {
      kind: 'fx',
      ok: true,
      source: 'local (0 network calls)',
      amount,
      from: f,
      to: t,
      rate: 1,
      unitRate: 1,
      converted: amount,
      date: new Date(opts.now ?? Date.now()).toISOString().slice(0, 10),
    };
  }

  // Primary: open.er-api.com (keyless, 166 currencies incl. EGP/SAR/AED, no 301 redirect)
  let validationError = null;
  const primaryUrl = `https://open.er-api.com/v6/latest/${encodeURIComponent(f)}`;
  const primary = await safePublicApiFetch(primaryUrl, opts);
  if (primary.ok && primary.data && typeof primary.data === 'object' && !Array.isArray(primary.data) && primary.data.result !== 'error') {
    const primaryBase = primary.data.base_code ?? primary.data.base;
    if (typeof primaryBase !== 'string' || primaryBase.toUpperCase() !== f) {
      validationError = 'fx_base_mismatch';
    } else {
      const unitRate = primary.data.rates?.[t];
      if (typeof unitRate === 'number' && Number.isFinite(unitRate) && unitRate > 0) {
        const rawPrimaryDate = primary.data?.time_last_update_utc;
        const hasPrimaryDate = rawPrimaryDate !== undefined && rawPrimaryDate !== null;
        const primaryDate = hasPrimaryDate ? parseErApiDate(rawPrimaryDate) : null;
        if (hasPrimaryDate && !primaryDate) {
          validationError = 'invalid_upstream_date';
        } else {
          return {
            kind: 'fx',
            ok: true,
            source: 'open.er-api.com',
            amount,
            from: f,
            to: t,
            rate: unitRate,
            unitRate,
            converted: amount * unitRate,
            date: primaryDate,
          };
        }
      } else {
        validationError = 'invalid_upstream_payload';
      }
    }
  }

  // Fallback: api.frankfurter.dev/v1/latest (clean non-redirecting host)
  const fallbackUrl = `https://api.frankfurter.dev/v1/latest?amount=${encodeURIComponent(amount)}&from=${encodeURIComponent(f)}&to=${encodeURIComponent(t)}`;
  const fallback = await safePublicApiFetch(fallbackUrl, opts);
  if (fallback.ok && fallback.data && typeof fallback.data === 'object' && !Array.isArray(fallback.data)) {
    const fallbackBase = fallback.data.base ?? fallback.data.base_code;
    if (typeof fallbackBase !== 'string' || fallbackBase.toUpperCase() !== f) {
      validationError = validationError ?? 'fx_base_mismatch';
    } else {
      const rawConverted = fallback.data.rates?.[t];
      if (typeof rawConverted === 'number' && Number.isFinite(rawConverted) && rawConverted > 0) {
        const rawFallbackDate = fallback.data?.date;
        const hasFallbackDate = rawFallbackDate !== undefined && rawFallbackDate !== null;
        const fallbackDate = hasFallbackDate && typeof rawFallbackDate === 'string' && isValidCalendarDateYmd(rawFallbackDate.trim())
          ? rawFallbackDate.trim()
          : null;
        if (hasFallbackDate && !fallbackDate) {
          validationError = validationError ?? 'invalid_upstream_date';
        } else {
          const reportedAmount = typeof fallback.data.amount === 'number' && Number.isFinite(fallback.data.amount) && fallback.data.amount > 0
            ? fallback.data.amount
            : amount;
          const unitRate = rawConverted / reportedAmount;
          const converted = unitRate * amount;
          return {
            kind: 'fx',
            ok: true,
            source: 'api.frankfurter.dev',
            amount,
            from: f,
            to: t,
            rate: unitRate,
            unitRate,
            converted,
            date: fallbackDate,
          };
        }
      } else {
        validationError = validationError ?? 'invalid_upstream_payload';
      }
    }
  }

  const errMsg = validationError
    ?? (!primary.ok ? primary.error : (!fallback.ok ? fallback.error : `Rate unavailable for ${f} -> ${t}`));
  return { kind: 'fx', ok: false, error: errMsg };
}

export async function fetchNasaApod(opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const rawKey = String(opts.apiKey || opts.env?.NASA_API_KEY || '').trim();
  const apiKey = rawKey || 'DEMO_KEY';
  const cacheKey = rawKey ? `key:${hashCacheTag(rawKey)}` : 'DEMO_KEY';
  const ttlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : APOD_CACHE_TTL_MS;

  if (opts.bypassCache !== true) {
    const cached = apodCache.get(cacheKey);
    if (cached && now < cached.expiresAt) {
      return { ...cached.value, cached: true };
    }
    if (cached) apodCache.delete(cacheKey);
    const pending = apodInFlight.get(cacheKey);
    if (pending) {
      const shared = await pending;
      return shared.ok ? { ...shared, cached: true } : { ...shared };
    }
  }

  const url = `https://api.nasa.gov/planetary/apod?api_key=${encodeURIComponent(apiKey)}`;
  const secrets = rawKey ? [rawKey, ...(opts.secrets ?? [])] : (opts.secrets ?? []);
  const task = (async () => {
    const res = await safePublicApiFetch(url, { ...opts, secrets });
    if (!res.ok) {
      if (res.status === 429) {
        return {
          kind: 'nasa',
          ok: false,
          status: 429,
          error: 'rate_limited',
          message: 'NASA APOD rate limit reached (HTTP 429). Please retry later or configure NASA_API_KEY for higher quota.',
        };
      }
      return { kind: 'nasa', ok: false, status: res.status, error: res.error };
    }

    const title = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
      ? cleanUpstreamString(res.data.title, 240)
      : null;
    const explanation = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
      ? cleanUpstreamString(res.data.explanation, 420)
      : null;
    if (!title || !explanation) {
      return { kind: 'nasa', ok: false, error: 'invalid_upstream_payload' };
    }

    const cleanDate = cleanUpstreamString(res.data.date, 32);
    const cleanType = cleanUpstreamString(res.data.media_type, 32);
    const value = {
      kind: 'nasa',
      ok: true,
      source: 'api.nasa.gov',
      title,
      date: cleanDate || null,
      explanation,
      mediaUrl: sanitizeHttpsPublicUrl(res.data.url),
      mediaType: cleanType || 'image',
    };

    if (ttlMs > 0) {
      if (apodCache.size >= APOD_CACHE_MAX_ENTRIES) {
        for (const [k, entry] of apodCache) {
          if (now >= entry.expiresAt) apodCache.delete(k);
        }
        while (apodCache.size >= APOD_CACHE_MAX_ENTRIES) {
          const oldestKey = apodCache.keys().next().value;
          if (oldestKey === undefined) break;
          apodCache.delete(oldestKey);
        }
      }
      apodCache.set(cacheKey, { value, expiresAt: now + ttlMs });
    }

    return { ...value, cached: false };
  })();

  if (opts.bypassCache !== true) {
    apodInFlight.set(cacheKey, task);
  }
  try {
    return { ...(await task) };
  } finally {
    if (apodInFlight.get(cacheKey) === task) {
      apodInFlight.delete(cacheKey);
    }
  }
}

export async function fetchPapers({ query, limit = 3 } = {}, opts = {}) {
  const q = cleanUpstreamString(query) ?? '';
  if (!q) return { kind: 'paper', ok: false, error: 'Search query required' };
  const perPage = Math.max(1, Math.min(5, Number(limit) || 3));
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=${perPage}&select=display_name,doi,cited_by_count,publication_year`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'paper', ok: false, error: res.error };
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data) || !Array.isArray(res.data.results)) {
    return { kind: 'paper', ok: false, error: 'invalid_upstream_payload' };
  }
  const items = res.data.results
    .slice(0, perPage)
    .filter(w => w && typeof w === 'object' && !Array.isArray(w))
    .map(w => ({
      title: cleanUpstreamString(w.display_name, 300) || 'Untitled',
      doi: sanitizeHttpsPublicUrl(w.doi),
      citations: typeof w.cited_by_count === 'number' && Number.isFinite(w.cited_by_count) && w.cited_by_count >= 0
        ? Math.trunc(w.cited_by_count)
        : 0,
      year: typeof w.publication_year === 'number' && Number.isFinite(w.publication_year)
        ? Math.trunc(w.publication_year)
        : null,
    }));
  return { kind: 'paper', ok: true, source: 'api.openalex.org', query: q, items };
}

export async function fetchDefinition({ word } = {}, opts = {}) {
  const w = cleanUpstreamString(word) ?? '';
  if (!w) return { kind: 'define', ok: false, error: 'Word required' };
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w)}`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'define', ok: false, error: res.error };
  if (!Array.isArray(res.data)) return { kind: 'define', ok: false, error: 'invalid_upstream_payload' };
  if (res.data.length === 0) return { kind: 'define', ok: false, error: `No definition found for "${w}"` };
  const entry = res.data[0];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { kind: 'define', ok: false, error: 'invalid_upstream_payload' };
  }
  const rawMeanings = Array.isArray(entry.meanings) ? entry.meanings : [];
  const meanings = rawMeanings
    .slice(0, 2)
    .filter(m => m && typeof m === 'object' && !Array.isArray(m))
    .map(m => {
      const defs = Array.isArray(m.definitions) ? m.definitions : [];
      const firstDef = defs[0] && typeof defs[0] === 'object' && !Array.isArray(defs[0]) ? defs[0] : null;
      return {
        partOfSpeech: cleanUpstreamString(m.partOfSpeech, 40) || '',
        definition: cleanUpstreamString(firstDef?.definition, 500) || '',
        example: cleanUpstreamString(firstDef?.example, 300) || null,
      };
    })
    .filter(m => m.definition);
  if (meanings.length === 0) {
    return { kind: 'define', ok: false, error: `No definition found for "${w}"` };
  }
  return {
    kind: 'define',
    ok: true,
    source: 'api.dictionaryapi.dev',
    word: cleanUpstreamString(entry.word, 100) || w,
    phonetic: cleanUpstreamString(entry.phonetic, 100) || null,
    meanings,
  };
}

export async function fetchHolidays({ countryCode = 'EG', year = new Date().getUTCFullYear() } = {}, opts = {}) {
  const code = String(countryCode).toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return { kind: 'holiday', ok: false, error: '2-letter country code required (e.g. EG, SA, US)' };
  const parsedYear = typeof year === 'number' ? year : (typeof year === 'string' && year.trim() !== '' ? Number(year) : Number.NaN);
  if (!Number.isInteger(parsedYear) || parsedYear < 1900 || parsedYear > 2100) {
    return { kind: 'holiday', ok: false, error: 'invalid_year' };
  }
  const url = `https://date.nager.at/api/v3/PublicHolidays/${encodeURIComponent(parsedYear)}/${encodeURIComponent(code)}`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'holiday', ok: false, error: res.error };
  if (!Array.isArray(res.data) || !res.data.every(h => h && typeof h === 'object' && !Array.isArray(h) && typeof h.date === 'string' && h.date.length > 0 && (typeof h.name === 'string' || typeof h.localName === 'string'))) {
    return { kind: 'holiday', ok: false, error: 'invalid_upstream_payload' };
  }
  const matching = res.data.filter(h => isValidCalendarDateYmd(h.date) && h.date.startsWith(`${parsedYear}-`));
  if (res.data.length > 0 && matching.length === 0) {
    return { kind: 'holiday', ok: false, error: 'invalid_upstream_payload' };
  }
  const totalCount = matching.length;
  const items = matching.slice(0, 8).map(h => ({
    date: h.date,
    name: cleanUpstreamString(h.name, 160) || cleanUpstreamString(h.localName, 160) || '',
    localName: cleanUpstreamString(h.localName, 160) || '',
  }));
  return {
    kind: 'holiday',
    ok: true,
    source: 'date.nager.at',
    countryCode: code,
    year: parsedYear,
    items,
    totalCount,
    truncated: totalCount > items.length,
  };
}

async function fetchCountryFromWorldBank(q, opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const ttlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : WORLD_BANK_CACHE_TTL_MS;
  let rows = null;
  if (opts.bypassCache !== true) {
    const cached = worldBankCountryCache.get('all');
    if (cached && now < cached.expiresAt) rows = cached.rows;
    else if (cached) worldBankCountryCache.delete('all');
  }
  if (!rows) {
    const wbUrl = 'https://api.worldbank.org/v2/country?format=json&per_page=300';
    const wbRes = await safePublicApiFetch(wbUrl, { ...opts, maxBytes: Math.max(opts.maxBytes ?? 0, 512_000) });
    if (!wbRes.ok) return { kind: 'country', ok: false, error: wbRes.error };
    if (!Array.isArray(wbRes.data) || !Array.isArray(wbRes.data[1])) {
      return { kind: 'country', ok: false, error: 'invalid_upstream_payload' };
    }
    rows = wbRes.data[1]
      .filter(item => item && typeof item === 'object' && !Array.isArray(item))
      .map(item => ({
        id: cleanUpstreamString(item.id, 8) || '',
        iso2Code: cleanUpstreamString(item.iso2Code, 8) || '',
        name: cleanUpstreamString(item.name, 120) || '',
        capital: cleanUpstreamString(item.capitalCity, 120) || '',
        region: cleanUpstreamString(item.region?.value, 80) || '',
        regionId: cleanUpstreamString(item.region?.id, 16) || '',
        incomeLevel: cleanUpstreamString(item.incomeLevel?.value, 80) || '',
      }))
      .filter(row => row.name || row.id || row.iso2Code);
    if (ttlMs > 0) worldBankCountryCache.set('all', { rows, expiresAt: now + ttlMs });
  }
  const qLower = q.toLowerCase();
  const match = rows.find(r => r.id.toLowerCase() === qLower || r.iso2Code.toLowerCase() === qLower || r.name.toLowerCase() === qLower)
    ?? rows.find(r => r.name.split(',')[0].trim().toLowerCase() === qLower)
    ?? rows.find(r => r.regionId !== 'NA' && r.name.toLowerCase().includes(qLower))
    ?? rows.find(r => r.name.toLowerCase().includes(qLower));
  if (!match) return { kind: 'country', ok: false, error: `Country not found: ${q}` };
  return {
    kind: 'country',
    ok: true,
    source: 'api.worldbank.org',
    name: match.name || q,
    code: match.iso2Code || match.id || '',
    capital: match.capital || 'N/A',
    region: match.region || 'N/A',
    incomeLevel: match.incomeLevel || 'N/A',
    population: null,
    currencies: [],
  };
}

export async function fetchCountryInfo({ query } = {}, opts = {}) {
  const q = cleanUpstreamString(query) ?? '';
  if (!q) return { kind: 'country', ok: false, error: 'Country name required' };
  const url = `https://restcountries.com/v3.1/name/${encodeURIComponent(q)}?fields=name,capital,population,region,currencies,cca2`;
  const res = await safePublicApiFetch(url, opts);
  const errText = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
    ? String(res.data.error?.type ?? res.data.error?.code ?? res.data.error ?? res.data.message ?? '')
    : '';
  const restDeprecated = Boolean(
    res.data && typeof res.data === 'object' && !Array.isArray(res.data)
    && (res.data.success === false || errText.includes('countries.version_deprecated')),
  );
  if (!res.ok || restDeprecated) {
    const wb = await fetchCountryFromWorldBank(q, opts);
    if (wb.ok || restDeprecated) return wb;
    return { kind: 'country', ok: false, error: res.error || wb.error };
  }
  if (!Array.isArray(res.data)) return { kind: 'country', ok: false, error: 'invalid_upstream_payload' };
  if (res.data.length === 0) return { kind: 'country', ok: false, error: `Country not found: ${q}` };
  const c = res.data[0];
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    return { kind: 'country', ok: false, error: 'invalid_upstream_payload' };
  }
  const currencies = c.currencies && typeof c.currencies === 'object' && !Array.isArray(c.currencies)
    ? Object.entries(c.currencies)
      .map(([code, meta]) => {
        const cleanCode = cleanUpstreamString(code, 16) || '';
        const cleanName = meta && typeof meta === 'object' && !Array.isArray(meta)
          ? cleanUpstreamString(meta.name, 64)
          : null;
        return cleanCode ? `${cleanCode} (${cleanName || cleanCode})` : '';
      })
      .filter(Boolean)
    : [];
  const commonName = c.name && typeof c.name === 'object' && !Array.isArray(c.name)
    ? cleanUpstreamString(c.name.common, 120)
    : null;
  const capital = Array.isArray(c.capital)
    ? cleanUpstreamString(c.capital[0], 120)
    : cleanUpstreamString(c.capital, 120);
  const population = typeof c.population === 'number' && Number.isFinite(c.population) && c.population >= 0
    ? Math.trunc(c.population)
    : null;
  return {
    kind: 'country',
    ok: true,
    source: 'restcountries.com',
    name: commonName || q,
    code: cleanUpstreamString(c.cca2, 8) || '',
    capital: capital || 'N/A',
    region: cleanUpstreamString(c.region, 80) || 'N/A',
    population,
    currencies,
  };
}

const XML_ENTITY_MAP = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
});

function decodeXmlEntitiesLinear(raw) {
  const s = String(raw ?? '');
  if (!s.includes('&')) return s;
  let out = '';
  let pos = 0;
  while (pos < s.length) {
    const amp = s.indexOf('&', pos);
    if (amp === -1) {
      out += s.slice(pos);
      break;
    }
    out += s.slice(pos, amp);
    const semi = s.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 12) {
      out += '&';
      pos = amp + 1;
      continue;
    }
    const entity = s.slice(amp + 1, semi);
    if (Object.hasOwn(XML_ENTITY_MAP, entity)) {
      out += XML_ENTITY_MAP[entity];
      pos = semi + 1;
    } else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const cp = Number.parseInt(entity.slice(2), 16);
      if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10ffff) {
        out += String.fromCodePoint(cp);
      }
      pos = semi + 1;
    } else if (entity.startsWith('#')) {
      const cp = Number.parseInt(entity.slice(1), 10);
      if (Number.isInteger(cp) && cp >= 1 && cp <= 0x10ffff) {
        out += String.fromCodePoint(cp);
      }
      pos = semi + 1;
    } else {
      out += '&';
      pos = amp + 1;
    }
  }
  return out;
}

function collapseWhitespaceLinear(raw) {
  const s = String(raw ?? '');
  let out = '';
  let inSpace = true;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      if (!inSpace) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += s[i];
      inSpace = false;
    }
  }
  return inSpace && out.length > 0 ? out.slice(0, -1) : out;
}

function findNextXmlElementBlock(xml, tagName, fromIdx = 0) {
  const openPrefix = `<${tagName}`;
  const closeTag = `</${tagName}>`;
  let cursor = fromIdx;
  while (cursor < xml.length) {
    const start = xml.indexOf(openPrefix, cursor);
    if (start === -1) return null;
    const afterNameIdx = start + openPrefix.length;
    const boundaryChar = xml[afterNameIdx];
    if (boundaryChar !== '>' && boundaryChar !== ' ' && boundaryChar !== '\t' && boundaryChar !== '\n' && boundaryChar !== '\r' && boundaryChar !== '/') {
      cursor = afterNameIdx;
      continue;
    }
    const openEnd = xml.indexOf('>', afterNameIdx);
    if (openEnd === -1) return null;
    if (xml[openEnd - 1] === '/') {
      return { value: '', start, end: openEnd + 1 };
    }
    const closeIdx = xml.indexOf(closeTag, openEnd + 1);
    if (closeIdx === -1) return null;
    let inner = xml.slice(openEnd + 1, closeIdx);
    const trimmed = inner.trim();
    if (trimmed.startsWith('<![CDATA[') && trimmed.endsWith(']]>')) {
      inner = trimmed.slice(9, -3);
    }
    return { value: inner, start, end: closeIdx + closeTag.length };
  }
  return null;
}

function cleanArxivField(raw, maxCodePoints) {
  const decoded = decodeXmlEntitiesLinear(raw);
  const collapsed = collapseWhitespaceLinear(decoded);
  return cleanUpstreamString(collapsed, maxCodePoints) ?? '';
}

function normalizeArxivIdUrl(raw) {
  const trimmed = collapseWhitespaceLinear(decodeXmlEntitiesLinear(raw));
  const upgraded = trimmed.startsWith('http://arxiv.org/')
    ? `https://arxiv.org/${trimmed.slice('http://arxiv.org/'.length)}`
    : trimmed;
  return sanitizeHttpsPublicUrl(upgraded);
}

export async function fetchChemCompound(name, opts = {}) {
  const rawName = typeof name === 'object' && name !== null ? (name.name ?? name.query) : name;
  const q = cleanUpstreamString(rawName, 160) ?? '';
  if (!q) return { kind: 'chem', ok: false, error: 'Compound name required' };
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const ttlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : EXTRA_API_CACHE_TTL_MS;
  const cacheKey = collapseWhitespaceLinear(q).toLowerCase();
  if (opts.bypassCache !== true) {
    const cached = readBoundedTtlCache(chemCache, cacheKey, now);
    if (cached) return cached;
  }
  const url = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encodeURIComponent(q)}/property/MolecularFormula,MolecularWeight,IUPACName,CanonicalSMILES/JSON`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'chem', ok: false, status: res.status, error: res.error };
  const props = res.data && typeof res.data === 'object' && !Array.isArray(res.data)
    ? res.data.PropertyTable?.Properties
    : null;
  if (!Array.isArray(props) || props.length === 0) {
    return { kind: 'chem', ok: false, error: 'invalid_upstream_payload' };
  }
  const first = props[0];
  if (!first || typeof first !== 'object' || Array.isArray(first)) {
    return { kind: 'chem', ok: false, error: 'invalid_upstream_payload' };
  }
  const formula = cleanUpstreamString(first.MolecularFormula, 120) || '';
  const mwRaw = typeof first.MolecularWeight === 'number' && Number.isFinite(first.MolecularWeight)
    ? String(first.MolecularWeight)
    : (cleanUpstreamString(first.MolecularWeight, 48) || '');
  const iupacName = cleanUpstreamString(first.IUPACName, 240) || '';
  const smiles = cleanUpstreamString(first.CanonicalSMILES ?? first.SMILES ?? first.ConnectivitySMILES, 240) || '';
  if (!formula && !iupacName && !smiles) {
    return { kind: 'chem', ok: false, error: 'invalid_upstream_payload' };
  }
  const cid = typeof first.CID === 'number' && Number.isInteger(first.CID) && first.CID > 0 ? first.CID : null;
  const value = {
    kind: 'chem',
    ok: true,
    source: 'pubchem.ncbi.nlm.nih.gov',
    query: q,
    cid,
    formula: formula || 'n/a',
    molecularWeight: mwRaw || 'n/a',
    iupacName: iupacName || 'n/a',
    smiles: smiles || 'n/a',
  };
  writeBoundedTtlCache(chemCache, cacheKey, value, now, ttlMs, EXTRA_API_CACHE_MAX_ENTRIES);
  return { ...value, cached: false };
}

export async function fetchArxivPapers(query, opts = {}) {
  const isObj = typeof query === 'object' && query !== null;
  const rawQuery = isObj ? query.query : query;
  const rawLimit = isObj && query.limit !== undefined ? query.limit : opts.limit;
  const q = cleanUpstreamString(rawQuery, 160) ?? '';
  if (!q) return { kind: 'arxiv', ok: false, error: 'Search query required' };
  const maxResults = Math.max(1, Math.min(5, Math.trunc(Number(rawLimit) || 3)));
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const ttlMs = Number.isFinite(opts.cacheTtlMs) && opts.cacheTtlMs >= 0 ? opts.cacheTtlMs : EXTRA_API_CACHE_TTL_MS;
  const cacheKey = `${maxResults}:${collapseWhitespaceLinear(q).toLowerCase()}`;
  if (opts.bypassCache !== true) {
    const cached = readBoundedTtlCache(arxivCache, cacheKey, now);
    if (cached) return cached;
  }
  const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(q)}&max_results=${maxResults}`;
  const res = await safePublicApiFetch(url, { ...opts, responseType: 'text' });
  if (!res.ok) return { kind: 'arxiv', ok: false, status: res.status, error: res.error };
  const xml = typeof res.data === 'string' ? res.data : '';
  if (!xml || !xml.includes('<feed')) {
    return { kind: 'arxiv', ok: false, error: 'invalid_upstream_payload' };
  }

  const items = [];
  let cursor = 0;
  while (items.length < maxResults) {
    const entry = findNextXmlElementBlock(xml, 'entry', cursor);
    if (!entry) break;
    cursor = entry.end;
    const block = entry.value;
    const title = cleanArxivField(findNextXmlElementBlock(block, 'title')?.value ?? '', 260) || 'Untitled';
    const idUrl = normalizeArxivIdUrl(findNextXmlElementBlock(block, 'id')?.value ?? '');
    const published = cleanArxivField(findNextXmlElementBlock(block, 'published')?.value ?? '', 32).slice(0, 10) || null;
    const summary = cleanArxivField(findNextXmlElementBlock(block, 'summary')?.value ?? '', 400);
    const authors = [];
    let authorPos = 0;
    while (authors.length < 5) {
      const auth = findNextXmlElementBlock(block, 'author', authorPos);
      if (!auth) break;
      authorPos = auth.end;
      const authorName = cleanArxivField(findNextXmlElementBlock(auth.value, 'name')?.value ?? '', 80);
      if (authorName) authors.push(authorName);
    }
    items.push({
      title,
      url: idUrl,
      published,
      authors,
      summary,
    });
  }

  const value = {
    kind: 'arxiv',
    ok: true,
    source: 'export.arxiv.org',
    query: q,
    items,
  };
  writeBoundedTtlCache(arxivCache, cacheKey, value, now, ttlMs, EXTRA_API_CACHE_MAX_ENTRIES);
  return { ...value, cached: false };
}

export async function fetchHackerNews(limit = 5, opts = {}) {
  const isObj = typeof limit === 'object' && limit !== null;
  const rawLimit = isObj ? (limit.limit ?? 5) : limit;
  const mergedOpts = isObj ? { ...limit, ...opts } : opts;
  const maxItems = Math.max(1, Math.min(5, Math.trunc(Number(rawLimit) || 5)));
  const now = typeof mergedOpts.now === 'number' ? mergedOpts.now : Date.now();
  const ttlMs = Number.isFinite(mergedOpts.cacheTtlMs) && mergedOpts.cacheTtlMs >= 0 ? mergedOpts.cacheTtlMs : HN_CACHE_TTL_MS;
  const cacheKey = `top:${maxItems}`;
  if (mergedOpts.bypassCache !== true) {
    const cached = readBoundedTtlCache(hnCache, cacheKey, now);
    if (cached) return cached;
  }

  const idsUrl = 'https://hacker-news.firebaseio.com/v0/topstories.json';
  const listRes = await safePublicApiFetch(idsUrl, mergedOpts);
  if (!listRes.ok) return { kind: 'hn', ok: false, status: listRes.status, error: listRes.error };
  if (!Array.isArray(listRes.data)) {
    return { kind: 'hn', ok: false, error: 'invalid_upstream_payload' };
  }

  const storyIds = listRes.data
    .filter(id => typeof id === 'number' && Number.isInteger(id) && id > 0)
    .slice(0, maxItems);

  const itemResults = new Array(storyIds.length);
  let nextIdx = 0;
  const workerCount = Math.min(2, storyIds.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIdx < storyIds.length) {
      const idx = nextIdx;
      nextIdx += 1;
      itemResults[idx] = await safePublicApiFetch(
        `https://hacker-news.firebaseio.com/v0/item/${storyIds[idx]}.json`,
        mergedOpts,
      );
    }
  }));

  const items = [];
  for (let i = 0; i < itemResults.length; i += 1) {
    const itemRes = itemResults[i];
    if (!itemRes.ok || !itemRes.data || typeof itemRes.data !== 'object' || Array.isArray(itemRes.data)) continue;
    const item = itemRes.data;
    const id = typeof item.id === 'number' && Number.isInteger(item.id) && item.id > 0 ? item.id : storyIds[i];
    const title = cleanUpstreamString(item.title, 240);
    if (!title) continue;
    items.push({
      id,
      title,
      url: sanitizeHttpsPublicUrl(item.url),
      commentsUrl: `https://news.ycombinator.com/item?id=${id}`,
      score: typeof item.score === 'number' && Number.isFinite(item.score) ? Math.trunc(item.score) : 0,
      by: cleanUpstreamString(item.by, 64) || null,
    });
  }

  const value = {
    kind: 'hn',
    ok: true,
    source: 'hacker-news.firebaseio.com',
    items,
  };
  writeBoundedTtlCache(hnCache, cacheKey, value, now, ttlMs, HN_CACHE_MAX_ENTRIES);
  return { ...value, cached: false };
}

export async function fetchWikipediaSummary(topic, lang = 'en', opts = {}) {
  const isTopicObj = typeof topic === 'object' && topic !== null;
  const isLangOpts = !isTopicObj && typeof lang === 'object' && lang !== null;
  const rawTopic = isTopicObj ? (topic.topic ?? topic.query ?? topic.title) : topic;
  const rawLang = isTopicObj ? (topic.lang ?? 'en') : (isLangOpts ? 'en' : lang);
  const mergedOpts = isTopicObj ? { ...topic, ...opts } : (isLangOpts ? { ...lang, ...opts } : opts);

  const q = cleanUpstreamString(rawTopic, 160) ?? '';
  if (!q) return { kind: 'wiki', ok: false, error: 'Topic required' };
  const normalizedLang = rawLang === undefined || rawLang === null || rawLang === ''
    ? 'en'
    : normalizeLangCode(rawLang);
  if (normalizedLang !== 'en' && normalizedLang !== 'ar') {
    return { kind: 'wiki', ok: false, error: 'Unsupported Wikipedia language (supported: en, ar)' };
  }

  const slug = collapseWhitespaceLinear(q).replace(/ /g, '_');
  const now = typeof mergedOpts.now === 'number' ? mergedOpts.now : Date.now();
  const ttlMs = Number.isFinite(mergedOpts.cacheTtlMs) && mergedOpts.cacheTtlMs >= 0 ? mergedOpts.cacheTtlMs : EXTRA_API_CACHE_TTL_MS;
  const cacheKey = `${normalizedLang}:${slug.toLowerCase()}`;
  if (mergedOpts.bypassCache !== true) {
    const cached = readBoundedTtlCache(wikiCache, cacheKey, now);
    if (cached) return cached;
  }

  const url = `https://${normalizedLang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(slug)}`;
  const res = await safePublicApiFetch(url, {
    ...mergedOpts,
    headers: { 'User-Agent': WIKIMEDIA_USER_AGENT, ...(mergedOpts.headers ?? {}) },
  });
  if (!res.ok) return { kind: 'wiki', ok: false, status: res.status, error: res.error };
  const data = res.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { kind: 'wiki', ok: false, error: 'invalid_upstream_payload' };
  }
  const title = cleanUpstreamString(data.title, 200);
  const extract = cleanUpstreamString(data.extract, 600);
  if (!title || !extract) {
    return { kind: 'wiki', ok: false, error: 'invalid_upstream_payload' };
  }
  const value = {
    kind: 'wiki',
    ok: true,
    source: `${normalizedLang}.wikipedia.org`,
    lang: normalizedLang,
    title,
    description: cleanUpstreamString(data.description, 200) || null,
    extract,
    pageUrl: sanitizeHttpsPublicUrl(data.content_urls?.desktop?.page),
  };
  writeBoundedTtlCache(wikiCache, cacheKey, value, now, ttlMs, EXTRA_API_CACHE_MAX_ENTRIES);
  return { ...value, cached: false };
}

export async function runPublicApiCommand(parsed, opts = {}) {
  if (!parsed || !parsed.kind) return { ok: false, kind: 'unknown', error: 'Invalid public API command' };
  if (parsed.kind === 'time') return buildWorldClock({ now: opts.now ?? Date.now() });
  if (parsed.needsArg || parsed.invalid) {
    return { ok: false, kind: parsed.kind, error: 'Invalid or missing arguments', usage: true };
  }
  switch (parsed.kind) {
    case 'weather': return fetchWeather(parsed, opts);
    case 'fx': return fetchFxRate(parsed, opts);
    case 'nasa': return fetchNasaApod(opts);
    case 'paper': return fetchPapers(parsed, opts);
    case 'define': return fetchDefinition(parsed, opts);
    case 'holiday': return fetchHolidays(parsed, opts);
    case 'country': return fetchCountryInfo(parsed, opts);
    case 'chem': return fetchChemCompound(parsed, opts);
    case 'arxiv': return fetchArxivPapers(parsed, opts);
    case 'hn': return fetchHackerNews(parsed, opts);
    case 'wiki': return fetchWikipediaSummary(parsed, opts);
    default: return { ok: false, kind: parsed.kind, error: `Unsupported command: ${parsed.kind}` };
  }
}

export function formatPublicApiResult(result, { arabic = false, langCode = null } = {}) {
  const code = normalizeLangCode(langCode) ?? (arabic ? 'ar' : 'en');
  const labels = API_LABELS[code] ?? API_LABELS.en;
  const isAr = code === 'ar';
  if (!result || !result.ok) {
    const err = redactSensitiveText(result?.message ?? result?.error ?? 'Unknown error', [], 200);
    return labels.failed(result?.kind ?? 'api', err);
  }
  switch (result.kind) {
    case 'time': {
      const lines = result.entries.map(e => `- ${isAr ? e.labelAr : e.labelEn}: ${e.formatted} (${e.timeZone})`);
      return [labels.timeHeader, ...lines, `UTC ISO: ${result.iso}`].join('\n');
    }
    case 'weather': {
      const safeLoc = cleanUpstreamString(result.location, 160) || '';
      const range = result.tempMinC !== null && result.tempMaxC !== null
        ? ` | ${labels.minMax}: ${result.tempMinC}° / ${result.tempMaxC}°C`
        : '';
      return stripUpstreamBidi(`${labels.weatherLabel(safeLoc)}: ${result.temperatureC}°C | ${labels.humidity}: ${result.humidityPct}% | ${labels.wind}: ${result.windKmh} km/h${range}\n${labels.source}: ${result.source}`);
    }
    case 'fx': {
      const unitRate = result.unitRate ?? result.rate ?? (result.amount ? result.converted / result.amount : result.converted);
      const dateStr = typeof result.date === 'string' && result.date.trim() ? result.date.trim() : 'date unknown';
      return `${labels.fxLabel(dateStr)}: ${result.amount} ${result.from} = ${result.converted.toFixed(2)} ${result.to} (1 ${result.from} = ${unitRate.toFixed(4)} ${result.to})\n${labels.source}: ${result.source}`;
    }
    case 'nasa': {
      const safeDate = cleanUpstreamString(result.date, 32) ?? '';
      const safeTitle = cleanUpstreamString(result.title, 240) ?? '';
      const safeExplanation = cleanUpstreamString(result.explanation, 420) ?? '';
      const safeMediaUrl = sanitizeHttpsPublicUrl(result.mediaUrl);
      return stripUpstreamBidi(`${labels.nasaLabel(safeDate)}: ${safeTitle}\n${safeExplanation}${safeMediaUrl ? `\n${safeMediaUrl}` : ''}`);
    }
    case 'paper': {
      const safeQuery = cleanUpstreamString(result.query, 160) ?? '';
      const items = Array.isArray(result.items) ? result.items : [];
      if (!items.length) {
        return stripUpstreamBidi(labels.paperEmpty(safeQuery));
      }
      const lines = items.map((p, i) => {
        const title = cleanUpstreamString(p?.title, 300) || 'Untitled';
        const year = typeof p?.year === 'number' && Number.isFinite(p.year) ? Math.trunc(p.year) : 'n/a';
        const citations = typeof p?.citations === 'number' && Number.isFinite(p.citations) ? Math.trunc(p.citations) : 0;
        const safeDoi = sanitizeHttpsPublicUrl(p?.doi);
        return `${i + 1}. ${title} (${year}, ${labels.citations}: ${citations})${safeDoi ? ` — ${safeDoi}` : ''}`;
      });
      return stripUpstreamBidi([labels.paperHeader(safeQuery), ...lines].join('\n'));
    }
    case 'define': {
      const word = cleanUpstreamString(result.word, 100) || '';
      const phonetic = cleanUpstreamString(result.phonetic, 100);
      const header = `${word}${phonetic ? ` [${phonetic}]` : ''}`;
      const meanings = Array.isArray(result.meanings) ? result.meanings : [];
      const lines = meanings.map(m => {
        const pos = cleanUpstreamString(m?.partOfSpeech, 40) || '';
        const def = cleanUpstreamString(m?.definition, 500) || '';
        const ex = cleanUpstreamString(m?.example, 300);
        return `- (${pos}) ${def}${ex ? `\n  Ex: "${ex}"` : ''}`;
      });
      return stripUpstreamBidi([header, ...lines, `${labels.source}: ${result.source}`].join('\n'));
    }
    case 'holiday': {
      const safeCode = cleanUpstreamString(result.countryCode, 8) || '';
      const items = Array.isArray(result.items) ? result.items : [];
      if (!items.length) {
        return stripUpstreamBidi(labels.holidayEmpty(safeCode, result.year));
      }
      const lines = items.map(h => `- ${cleanUpstreamString(h?.date, 32) || ''}: ${cleanUpstreamString(h?.name, 160) || ''}`);
      const total = typeof result.totalCount === 'number' ? result.totalCount : items.length;
      const truncatedNote = result.truncated || total > items.length
        ? [(labels.holidayShowing ?? API_LABELS.en.holidayShowing)(items.length, total)]
        : [];
      return stripUpstreamBidi([labels.holidayHeader(safeCode, result.year), ...lines, ...truncatedNote, `${labels.source}: ${result.source}`].join('\n'));
    }
    case 'country': {
      const name = cleanUpstreamString(result.name, 120) || '';
      const codeStr = cleanUpstreamString(result.code, 8) || '';
      const capital = cleanUpstreamString(result.capital, 120) || 'N/A';
      const region = cleanUpstreamString(result.region, 80) || 'N/A';
      const hasPop = typeof result.population === 'number' && Number.isFinite(result.population);
      const pop = hasPop ? Math.trunc(result.population).toLocaleString('en-US') : null;
      const currencies = Array.isArray(result.currencies)
        ? result.currencies.map(item => cleanUpstreamString(item, 80)).filter(Boolean).join(', ')
        : '';
      const incomeLevel = cleanUpstreamString(result.incomeLevel, 80);
      const parts = [
        `${name} (${codeStr})`,
        `${labels.capital}: ${capital}`,
        `${labels.region}: ${region}`,
        ...(pop !== null ? [`${labels.population}: ${pop}`] : []),
        ...(currencies ? [`${labels.currencies}: ${currencies}`] : []),
        ...(incomeLevel ? [`${labels.incomeLevel ?? (isAr ? 'مستوى الدخل' : 'Income')}: ${incomeLevel}`] : []),
      ];
      return stripUpstreamBidi(`${parts.join(' | ')}\n${labels.source}: ${result.source}`);
    }
    case 'chem': {
      const q = cleanUpstreamString(result.query, 160) || '';
      const header = (labels.chemHeader ?? API_LABELS.en.chemHeader)(q);
      const formulaLabel = labels.formula ?? API_LABELS.en.formula;
      const mwLabel = labels.molWeight ?? API_LABELS.en.molWeight;
      const iupacLabel = labels.iupac ?? API_LABELS.en.iupac;
      const smilesLabel = labels.smiles ?? API_LABELS.en.smiles;
      const cidText = result.cid ? ` | CID: ${result.cid}` : '';
      return stripUpstreamBidi([
        header,
        `${formulaLabel}: ${cleanUpstreamString(result.formula, 120) || 'n/a'} | ${mwLabel}: ${cleanUpstreamString(result.molecularWeight, 48) || 'n/a'}${cidText}`,
        `${iupacLabel}: ${cleanUpstreamString(result.iupacName, 240) || 'n/a'}`,
        `${smilesLabel}: ${cleanUpstreamString(result.smiles, 240) || 'n/a'}`,
        `${labels.source}: ${result.source}`,
      ].join('\n'));
    }
    case 'arxiv': {
      const safeQuery = cleanUpstreamString(result.query, 160) ?? '';
      const items = Array.isArray(result.items) ? result.items : [];
      if (!items.length) {
        return stripUpstreamBidi((labels.arxivEmpty ?? API_LABELS.en.arxivEmpty)(safeQuery));
      }
      const lines = items.map((p, i) => {
        const title = cleanUpstreamString(p?.title, 260) || 'Untitled';
        const pub = cleanUpstreamString(p?.published, 32) || 'n/a';
        const safeUrl = sanitizeHttpsPublicUrl(p?.url);
        return `${i + 1}. ${title} (${pub})${safeUrl ? ` — ${safeUrl}` : ''}`;
      });
      return stripUpstreamBidi([(labels.arxivHeader ?? API_LABELS.en.arxivHeader)(safeQuery), ...lines, `${labels.source}: ${result.source}`].join('\n'));
    }
    case 'hn': {
      const items = Array.isArray(result.items) ? result.items : [];
      if (!items.length) {
        return stripUpstreamBidi(labels.hnEmpty ?? API_LABELS.en.hnEmpty);
      }
      const ptsLabel = labels.points ?? API_LABELS.en.points;
      const lines = items.map((s, i) => {
        const title = cleanUpstreamString(s?.title, 240) || 'Untitled';
        const score = typeof s?.score === 'number' && Number.isFinite(s.score) ? Math.trunc(s.score) : 0;
        const safeUrl = sanitizeHttpsPublicUrl(s?.url) ?? sanitizeHttpsPublicUrl(s?.commentsUrl);
        return `${i + 1}. ${title} (${score} ${ptsLabel})${safeUrl ? ` — ${safeUrl}` : ''}`;
      });
      return stripUpstreamBidi([labels.hnHeader ?? API_LABELS.en.hnHeader, ...lines, `${labels.source}: ${result.source}`].join('\n'));
    }
    case 'wiki': {
      const title = cleanUpstreamString(result.title, 200) || '';
      const langStr = cleanUpstreamString(result.lang, 8) || 'en';
      const header = (labels.wikiHeader ?? API_LABELS.en.wikiHeader)(title, langStr);
      const extract = cleanUpstreamString(result.extract ?? result.summary, 600) || '';
      const safePageUrl = sanitizeHttpsPublicUrl(result.pageUrl ?? result.url);
      const source = cleanUpstreamString(result.source, 120);
      return stripUpstreamBidi([header, extract, ...(safePageUrl ? [safePageUrl] : []), ...(source ? [`${labels.source}: ${source}`] : [])].join('\n'));
    }
    default:
      return JSON.stringify(result);
  }
}

export function publicApiUsageText(cmd, { arabic = false } = {}) {
  const usage = {
    weather: { en: 'Usage: /weather <city or lat,lon> (e.g. /weather Cairo)', ar: 'الاستخدام: /weather <مدينة أو إحداثيات> (مثال: /weather Cairo)' },
    fx: { en: 'Usage: /fx [amount] <FROM> to <TO> (e.g. /fx 100 USD to EGP)', ar: 'الاستخدام: /fx [مبلغ] <عملة> to <عملة> (مثال: /fx 100 USD to EGP)' },
    define: { en: 'Usage: /define <word> (e.g. /define entropy)', ar: 'الاستخدام: /define <كلمة بالإنجليزية> (مثال: /define entropy)' },
    paper: { en: 'Usage: /paper <topic> (e.g. /paper catalyst selectivity)', ar: 'الاستخدام: /paper <موضوع البحث> (مثال: /paper catalyst selectivity)' },
    holiday: { en: 'Usage: /holiday <country code> [year] (e.g. /holiday EG 2026)', ar: 'الاستخدام: /holiday <رمز الدولة> [سنة] (مثال: /holiday EG 2026)' },
    country: { en: 'Usage: /country <name> (e.g. /country Egypt)', ar: 'الاستخدام: /country <اسم الدولة> (مثال: /country Egypt)' },
    chem: { en: 'Usage: /chem <compound> (e.g. /chem aspirin)', ar: 'الاستخدام: /chem <اسم المركب> (مثال: /chem aspirin)' },
    arxiv: { en: 'Usage: /arxiv <query> (e.g. /arxiv multi-agent routing)', ar: 'الاستخدام: /arxiv <موضوع البحث> (مثال: /arxiv multi-agent routing)' },
    hn: { en: 'Usage: /hn [1..5] (e.g. /hn 5)', ar: 'الاستخدام: /hn [1..5] (مثال: /hn 5)' },
    wiki: { en: 'Usage: /wiki [en|ar] <topic> (e.g. /wiki Distillation)', ar: 'الاستخدام: /wiki [en|ar] <الموضوع> (مثال: /wiki ar القاهرة)' },
  };
  const entry = usage[cmd];
  if (!entry) return arabic ? 'أمر API عام غير معروف.' : 'Unknown public API command.';
  return arabic ? entry.ar : entry.en;
}

export function resolvePublicApiCommandSync(text, { arabic = false, langCode = null, expectedBotUsername, now = Date.now() } = {}) {
  const parsed = parsePublicApiCommand(text, expectedBotUsername);
  if (!parsed) return null;
  if (parsed.kind === 'time') {
    const clock = buildWorldClock({ now });
    return { handled: true, command: 'time', result: clock, text: formatPublicApiResult(clock, { arabic, langCode }) };
  }
  if (parsed.needsArg || parsed.invalid) {
    return { handled: true, command: parsed.command, parsed, text: publicApiUsageText(parsed.command, { arabic }) };
  }
  const sourceMap = {
    weather: 'api.open-meteo.com',
    fx: 'open.er-api.com',
    nasa: 'api.nasa.gov',
    paper: 'api.openalex.org',
    define: 'api.dictionaryapi.dev',
    holiday: 'date.nager.at',
    country: 'restcountries.com',
    chem: 'pubchem.ncbi.nlm.nih.gov',
    arxiv: 'export.arxiv.org',
    hn: 'hacker-news.firebaseio.com',
    wiki: `${parsed.lang === 'ar' ? 'ar' : 'en'}.wikipedia.org`,
  };
  const source = sourceMap[parsed.kind] ?? 'allowlisted public API';
  const msg = arabic
    ? `تم تحليل طلب /${parsed.command} (المصدر المجاني بدون مفتاح: ${source}). التنفيذ الشبكي غير متاح في المسار التزامني؛ استخدم runPublicApiCommand في المعالج غير التزامني.`
    : `Parsed /${parsed.command} (zero-key source: ${source}). Network fetch is deferred from the synchronous command plane; invoke runPublicApiCommand in the async handler.`;
  return {
    handled: true,
    command: parsed.command,
    pendingAsync: true,
    parsed,
    source,
    text: msg,
  };
}
