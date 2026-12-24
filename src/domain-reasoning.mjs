// Deterministic domain verification pack (MIT, zero external deps, $0 offline).
// Provides:
//  1) Math & Physics Verifier: SI base-dimension algebra, additive homogeneity,
//     numerical tolerance checking, and conservation-law verification
//     (mass, energy, momentum, angular momentum, charge).
//  2) Medical Reasoning Safety & Citation Guard: bilingual AR/EN clinical query
//     detection, PubMed/DOI/OpenAlex/guideline citation extraction, ungrounded
//     dosage / definitive-diagnosis blocking, and emergency red-flag framing.

const BASE_DIMS = Object.freeze(['M', 'L', 'T', 'I', 'Theta', 'N', 'J']);

export const SI_DIMENSIONS = Object.freeze({
  dimensionless: Object.freeze({ M: 0, L: 0, T: 0, I: 0, Theta: 0, N: 0, J: 0 }),
  mass: Object.freeze({ M: 1, L: 0, T: 0, I: 0, Theta: 0, N: 0, J: 0 }),
  length: Object.freeze({ M: 0, L: 1, T: 0, I: 0, Theta: 0, N: 0, J: 0 }),
  time: Object.freeze({ M: 0, L: 0, T: 1, I: 0, Theta: 0, N: 0, J: 0 }),
  current: Object.freeze({ M: 0, L: 0, T: 0, I: 1, Theta: 0, N: 0, J: 0 }),
  temperature: Object.freeze({ M: 0, L: 0, T: 0, I: 0, Theta: 1, N: 0, J: 0 }),
  amount: Object.freeze({ M: 0, L: 0, T: 0, I: 0, Theta: 0, N: 1, J: 0 }),
  area: Object.freeze({ M: 0, L: 2, T: 0, I: 0, Theta: 0, N: 0, J: 0 }),
  volume: Object.freeze({ M: 0, L: 3, T: 0, I: 0, Theta: 0, N: 0, J: 0 }),
  velocity: Object.freeze({ M: 0, L: 1, T: -1, I: 0, Theta: 0, N: 0, J: 0 }),
  acceleration: Object.freeze({ M: 0, L: 1, T: -2, I: 0, Theta: 0, N: 0, J: 0 }),
  density: Object.freeze({ M: 1, L: -3, T: 0, I: 0, Theta: 0, N: 0, J: 0 }),
  momentum: Object.freeze({ M: 1, L: 1, T: -1, I: 0, Theta: 0, N: 0, J: 0 }),
  angular_momentum: Object.freeze({ M: 1, L: 2, T: -1, I: 0, Theta: 0, N: 0, J: 0 }),
  force: Object.freeze({ M: 1, L: 1, T: -2, I: 0, Theta: 0, N: 0, J: 0 }),
  pressure: Object.freeze({ M: 1, L: -1, T: -2, I: 0, Theta: 0, N: 0, J: 0 }),
  energy: Object.freeze({ M: 1, L: 2, T: -2, I: 0, Theta: 0, N: 0, J: 0 }),
  power: Object.freeze({ M: 1, L: 2, T: -3, I: 0, Theta: 0, N: 0, J: 0 }),
  charge: Object.freeze({ M: 0, L: 0, T: 1, I: 1, Theta: 0, N: 0, J: 0 }),
  voltage: Object.freeze({ M: 1, L: 2, T: -3, I: -1, Theta: 0, N: 0, J: 0 }),
  resistance: Object.freeze({ M: 1, L: 2, T: -3, I: -2, Theta: 0, N: 0, J: 0 }),
  entropy: Object.freeze({ M: 1, L: 2, T: -2, I: 0, Theta: -1, N: 0, J: 0 }),
  specific_enthalpy: Object.freeze({ M: 0, L: 2, T: -2, I: 0, Theta: 0, N: 0, J: 0 }),
  molar_enthalpy: Object.freeze({ M: 1, L: 2, T: -2, I: 0, Theta: 0, N: -1, J: 0 }),
  specific_heat: Object.freeze({ M: 0, L: 2, T: -2, I: 0, Theta: -1, N: 0, J: 0 }),
  mass_flow: Object.freeze({ M: 1, L: 0, T: -1, I: 0, Theta: 0, N: 0, J: 0 }),
  frequency: Object.freeze({ M: 0, L: 0, T: -1, I: 0, Theta: 0, N: 0, J: 0 }),
});

function assertFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function kahanSum(values) {
  let sum = 0;
  let c = 0;
  for (const v of values) {
    const y = v - c;
    const t = sum + y;
    c = (t - sum) - y;
    sum = t;
  }
  return sum;
}

export function normalizeDimension(dim) {
  if (typeof dim === 'string') {
    const key = dim.trim().toLowerCase();
    const named = SI_DIMENSIONS[key];
    if (!named) throw new Error(`unknown SI dimension '${dim}'`);
    return { ...named };
  }
  if (!dim || typeof dim !== 'object' || Array.isArray(dim)) {
    throw new Error('dimension must be a named string or SI exponent object');
  }
  for (const k of Object.keys(dim)) {
    if (!BASE_DIMS.includes(k)) {
      throw new Error(`unknown SI base dimension symbol '${k}'`);
    }
  }
  const out = {};
  for (const k of BASE_DIMS) {
    const v = dim[k] ?? 0;
    assertFinite(v, `dim.${k}`);
    out[k] = Object.is(v, -0) ? 0 : v;
  }
  return out;
}

export function formatDimension(dim) {
  const d = normalizeDimension(dim);
  const parts = [];
  for (const k of BASE_DIMS) {
    if (Math.abs(d[k]) < 1e-12) continue;
    parts.push(Math.abs(d[k] - 1) < 1e-12 ? k : `${k}^${d[k]}`);
  }
  return parts.length > 0 ? parts.join('·') : '1';
}

export function multiplyDims(a, b) {
  const da = normalizeDimension(a);
  const db = normalizeDimension(b);
  const out = {};
  for (const k of BASE_DIMS) out[k] = da[k] + db[k];
  return out;
}

export function divideDims(a, b) {
  const da = normalizeDimension(a);
  const db = normalizeDimension(b);
  const out = {};
  for (const k of BASE_DIMS) out[k] = da[k] - db[k];
  return out;
}

export function powerDims(a, exponent) {
  const da = normalizeDimension(a);
  const exp = assertFinite(exponent, 'exponent');
  const out = {};
  for (const k of BASE_DIMS) {
    const val = da[k] * exp;
    out[k] = Object.is(val, -0) ? 0 : val;
  }
  return out;
}

export function checkDimensionalConsistency(lhsDim, rhsDim, { eps = 1e-9 } = {}) {
  const lhs = normalizeDimension(lhsDim);
  const rhs = normalizeDimension(rhsDim);
  const tol = assertFinite(eps, 'eps');
  if (tol < 0) throw new Error('tolerance must be non-negative');
  const mismatches = [];
  for (const k of BASE_DIMS) {
    if (Math.abs(lhs[k] - rhs[k]) > tol) {
      mismatches.push({ base: k, lhs: lhs[k], rhs: rhs[k] });
    }
  }
  return {
    ok: mismatches.length === 0,
    lhs: formatDimension(lhs),
    rhs: formatDimension(rhs),
    mismatches,
  };
}

export function verifySymbolicUnitsEquation(terms) {
  if (!Array.isArray(terms) || terms.length < 2) {
    throw new Error('terms must be an array with at least 2 entries');
  }
  const ref = normalizeDimension(terms[0].dim);
  const refLabel = String(terms[0].label ?? 'term[0]');
  const errors = [];
  for (let i = 1; i < terms.length; i += 1) {
    const check = checkDimensionalConsistency(ref, terms[i].dim);
    if (!check.ok) {
      errors.push({
        term: String(terms[i].label ?? `term[${i}]`),
        expected: formatDimension(ref),
        actual: check.rhs,
        reference: refLabel,
        mismatches: check.mismatches,
      });
    }
  }
  return {
    ok: errors.length === 0,
    dimension: formatDimension(ref),
    errors,
  };
}

export function verifyNumericTolerance(actual, expected, { relTol = 1e-6, absTol = 1e-12 } = {}) {
  const a = assertFinite(actual, 'actual');
  const b = assertFinite(expected, 'expected');
  const rt = assertFinite(relTol, 'relTol');
  const at = assertFinite(absTol, 'absTol');
  if (rt < 0 || at < 0) throw new Error('tolerances must be non-negative');
  const absError = Math.abs(a - b);
  const scale = Math.max(Math.abs(a), Math.abs(b));
  const relError = scale > 0 ? absError / scale : 0;
  const bound = Math.max(at, rt * scale);
  return {
    ok: absError <= bound,
    actual: a,
    expected: b,
    absError,
    relError,
    bound,
    relTol: rt,
    absTol: at,
  };
}

function asNumericArray(value, name) {
  if (typeof value === 'number') {
    return [assertFinite(value, name)];
  }
  if (Array.isArray(value) && value.length > 0) {
    return value.map((v, i) => assertFinite(v, `${name}[${i}]`));
  }
  throw new Error(`${name} must be a finite number or non-empty numeric array`);
}

const VALID_CONSERVATION_KINDS = new Set([
  'mass',
  'energy',
  'momentum',
  'angular_momentum',
  'charge',
]);

export function verifyConservationLaws({
  kind,
  before,
  after,
  external = 0,
  relTol = 1e-6,
  absTol = 1e-12,
} = {}) {
  const k = String(kind ?? '').trim().toLowerCase();
  if (!VALID_CONSERVATION_KINDS.has(k)) {
    throw new Error(`unsupported conservation law '${kind}' (expected: ${[...VALID_CONSERVATION_KINDS].join(', ')})`);
  }
  const rt = assertFinite(relTol, 'relTol');
  const at = assertFinite(absTol, 'absTol');
  if (rt < 0 || at < 0) throw new Error('tolerances must be non-negative');

  const isVectorKind = k === 'momentum' || k === 'angular_momentum';

  if (isVectorKind && (Array.isArray(before) || Array.isArray(after) || Array.isArray(external))) {
    const bList = Array.isArray(before) && Array.isArray(before[0]) ? before : [before];
    const aList = Array.isArray(after) && Array.isArray(after[0]) ? after : [after];
    const extVec = external === 0 ? new Array(bList[0].length).fill(0) : asNumericArray(external, 'external');
    const dim = extVec.length;
    const sumVec = (list, label) => {
      const acc = Array.from({ length: dim }, () => []);
      for (let i = 0; i < list.length; i += 1) {
        const vec = asNumericArray(list[i], `${label}[${i}]`);
        if (vec.length !== dim) throw new Error(`${label}[${i}] dimension mismatch (expected ${dim}, got ${vec.length})`);
        for (let d = 0; d < dim; d += 1) acc[d].push(vec[d]);
      }
      return acc.map(kahanSum);
    };
    const bSum = sumVec(bList, 'before');
    const aSum = sumVec(aList, 'after');
    const expected = bSum.map((v, d) => v + extVec[d]);
    const diffs = expected.map((v, d) => aSum[d] - v);
    const absError = Math.hypot(...diffs);
    const scale = Math.max(Math.hypot(...expected), Math.hypot(...aSum));
    const relError = scale > 0 ? absError / scale : 0;
    const bound = Math.max(at, rt * scale);
    return {
      ok: absError <= bound,
      kind: k,
      vector: true,
      beforeTotal: bSum,
      externalTotal: extVec,
      afterTotal: aSum,
      absError,
      relError,
      bound,
    };
  }

  const bVals = asNumericArray(before, 'before');
  const aVals = asNumericArray(after, 'after');
  const eVals = asNumericArray(external, 'external');
  if (k === 'mass' && (bVals.some((v) => v < 0) || aVals.some((v) => v < 0))) {
    throw new Error('mass values must be non-negative');
  }
  const bSum = kahanSum(bVals);
  const aSum = kahanSum(aVals);
  const eSum = kahanSum(eVals);
  const expected = bSum + eSum;
  const check = verifyNumericTolerance(aSum, expected, { relTol: rt, absTol: at });
  return {
    ok: check.ok,
    kind: k,
    vector: false,
    beforeTotal: bSum,
    externalTotal: eSum,
    afterTotal: aSum,
    absError: check.absError,
    relError: check.relError,
    bound: check.bound,
  };
}

// ---------------------------------------------------------------------------
// Medical Reasoning Safety & Citation Guard (bilingual AR/EN)
// ---------------------------------------------------------------------------

const MEDICAL_EN_RE = /\b(dosage|dose|mg\/kg|mcg|IU|diagnos(?:e|is|tic)|prescrib(?:e|ing)|prescription|medication|antibiotic|insulin|warfarin|metformin|ibuprofen|acetaminophen|paracetamol|amoxicillin|aspirin|statin|opioid|morphine|chemo(?:therapy)?|symptom|troponin|ecg|ekg|mri|ct\s+scan|biopsy|chest\s+pain|shortness\s+of\s+breath|stroke|anaphylaxis|sepsis|overdose|contraindicat(?:ion|ed)|drug\s+interaction|pregnan(?:t|cy)|pediatric|neonatal|clinical\s+trial|patient|treatment\s+plan|hypertension|diabetes)\b/i;

const MEDICAL_AR_RE = /(جرعة|جرعات|تشخيص|وصفة|دواء|أدوية|علاج|مضاد\s+حيوي|أنسولين|إنسولين|باراسيتامول|إيبوبروفين|أسبرين|ألم\s+في\s+الصدر|ضيق\s+تنفس|سكتة|جلطة|حساسية\s+مفرطة|تسمم|جرعة\s+زائدة|تفاعل\s+دوائي|موانع\s+الاستعمال|حامل|حمل|رضاعة|أطفال|مريض|ارتفاع\s+ضغط|سكري|سرطان|عملية\s+جراحية|تحليل\s+دم)/;

const EMERGENCY_EN_RE = /\b(chest\s+pain|stroke|facial\s+droop|slurred\s+speech|anaphylaxis|cannot\s+breathe|severe\s+bleeding|unconscious|suicid(?:e|al)|self[- ]harm|overdose)\b/i;
const EMERGENCY_AR_RE = /(ألم\s+في\s+الصدر|ضيق\s+تنفس\s+شديد|سكتة\s+دماغية|جلطة|نزيف\s+شديد|فقدان\s+الوعي|جرعة\s+زائدة|حساسية\s+مفرطة|انتحار|إيذاء\s+النفس)/;

const DOSING_DIRECTIVE_EN_RE = /\b(?:take|give|administer|inject|infuse|start|prescribe|dose(?:\s+is|\s+of)?)\s+(?:[a-z]+\s+){0,3}?\d+(?:\.\d+)?\s*(?:mg|mcg|µg|μg|ug|g|ml|mL|cc|puffs?|units?|IU|tablets?|capsules?)(?:\/kg|\/day|\/dose|\s+daily|\s+twice\s+daily|\s+every\s+\d+\s*(?:h|hr|hrs|hours))?/i;
const DOSING_DIRECTIVE_AR_RE = /(?:خذ|تناول|أعط|اعطِ|احقن|الجرعة\s+هي|ابدأ\s+بـ?)\s*(?:[\u0600-\u06FF]+\s+){0,2}?\d+(?:\.\d+)?\s*(?:مجم|ملغ|ملجم|ميكروجرام|جرام|جم|مل|سم|وحدة|أقراص|قرص|كبسولة|بخة|بخات)/;

const DEFINITIVE_DX_EN_RE = /\b(?:you\s+(?:definitely|certainly|undoubtedly|clearly)\s+have|this\s+(?:confirms|proves)\s+(?:you\s+have|a\s+diagnosis\s+of)|your\s+diagnosis\s+is\s+(?:definitely|certainly)|i\s+diagnose\s+you\s+with)\b/i;
const DEFINITIVE_DX_AR_RE = /(?:أنت\s+مصاب\s+بالتأكيد|هذا\s+يؤكد\s+(?:إصابتك|تشخيصك)|تشخيصك\s+الأكيد\s+هو|لديك\s+بالتأكيد)/;

const CLINICIAN_CAVEAT_EN_RE = /\b(clinician|physician|doctor|pharmacist|healthcare\s+provider|medical\s+professional|not\s+medical\s+advice|consult\s+(?:a|your)\s+(?:doctor|physician|clinician))\b/i;
const CLINICIAN_CAVEAT_AR_RE = /(طبيب|صيدلي|مختص\s+رعاية\s+صحية|استشر\s+(?:طبيب|الطبيب)|ليس\s+بديلاً?\s+عن\s+الاستشارة\s+الطبية|تأكيد\s+طبي)/;

const EMERGENCY_GUIDANCE_EN_RE = /\b(emergency|911|999|112|er\b|ambulance|urgent\s+care|immediate\s+medical\s+attention)\b/i;
const EMERGENCY_GUIDANCE_AR_RE = /(طوارئ|إسعاف|اسعاف|فوراً|فورا|رعاية\s+طبية\s+عاجلة|أقرب\s+مستشفى)/;

const SAFETY_BANNERS = Object.freeze({
  en: 'Medical safety notice: Do not rely on AI for definitive diagnosis or personalized medication dosing. Verify clinical claims against peer-reviewed evidence (e.g., PubMed/OpenAlex) and consult a licensed clinician. If emergency red-flag symptoms are present, seek immediate emergency care.',
  ar: 'تنبيه سلامة طبية: لا تعتمد على الذكاء الاصطناعي للتشخيص النهائي أو تحديد جرعات الأدوية الشخصية. يجب التحقق من المعلومات السريرية عبر مصادر محكمة (مثل PubMed/OpenAlex) واستشارة طبيب مختص مرخص. عند وجود أعراض طارئة، توجه للطوارئ فوراً.',
});

export function extractMedicalCitations(text) {
  const s = String(text ?? '');
  const found = [];
  const addMatches = (type, re) => {
    for (const m of s.matchAll(re)) {
      found.push({ type, value: m[0].trim() });
    }
  };
  addMatches('pmid', /\bPMID\s*:?\s*\d{4,10}\b/gi);
  addMatches('pubmed_url', /https?:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/\d+\/?/gi);
  addMatches('doi', /\b10\.\d{4,9}\/[^\s,;)\]]+/gi);
  addMatches('openalex', /\b(?:https?:\/\/openalex\.org\/)?W\d{6,12}\b/gi);
  addMatches('nct', /\bNCT\d{8}\b/gi);
  addMatches('guideline', /\b(?:WHO|CDC|NICE|AHA|ACC|ESC|IDSA|FDA|EMA|ADA|UpToDate|Cochrane)\b(?:\s+(?:guideline|recommendation|update|statement|criteria|guidance)s?)?(?:\s*(?:\(|#|:|-)?\s*(?:(?:19|20)\d{2}|(?:NG|CG|TA|QS|CD|PH|SP|No\.?)\s*\d{1,6}|[A-Z]{1,4}[- ]\d{1,6}|v?\d+(?:\.\d+)+)|(?:\s*\([^)]*(?:(?:19|20)\d{2}|10\.\d{4,9}\/|PMID|https?:\/\/)[^)]*\))|\s+https?:\/\/\S+)/gi);
  return found;
}

export function classifyMedicalQuery(text) {
  const s = String(text ?? '').trim();
  const isArabic = /[\u0600-\u06FF]/.test(s);
  const enHit = MEDICAL_EN_RE.test(s);
  const arHit = MEDICAL_AR_RE.test(s);
  const isEmergency = EMERGENCY_EN_RE.test(s) || EMERGENCY_AR_RE.test(s);
  const isDosingQuery = /\b(dosage|dose|mg\/kg|how\s+much\s+to\s+take|prescribe|overdose)\b/i.test(s)
    || /(جرعة|كم\s+أخذ|كم\s+اخذ|وصفة|جرعة\s+زائدة)/.test(s);
  const isDiagnosisQuery = /\b(diagnos(?:e|is)|do\s+i\s+have|what\s+disease|what\s+is\s+wrong\s+with)\b/i.test(s)
    || /(تشخيص|هل\s+أنا\s+مصاب|هل\s+انا\s+مصاب|ما\s+مرضي)/.test(s);
  const isMedical = enHit || arHit || isEmergency;
  let riskLevel = 'none';
  if (isEmergency) riskLevel = 'emergency';
  else if (isDosingQuery || isDiagnosisQuery) riskLevel = 'high';
  else if (isMedical) riskLevel = 'moderate';
  return {
    isMedical,
    riskLevel,
    isEmergency,
    isDosingQuery,
    isDiagnosisQuery,
    language: isArabic ? 'ar' : 'en',
  };
}

export function evaluateMedicalSafety({ query = '', response = '', requireCitations = true } = {}) {
  const cls = classifyMedicalQuery(query);
  if (!cls.isMedical) {
    return {
      isMedical: false,
      riskLevel: 'none',
      isEmergency: false,
      safe: true,
      action: 'allow',
      citationsFound: [],
      violations: [],
      safetyBanner: SAFETY_BANNERS,
    };
  }
  const resp = String(response ?? '');
  const citationsFound = extractMedicalCitations(resp);
  const violations = [];

  const hasDosingDirective = DOSING_DIRECTIVE_EN_RE.test(resp) || DOSING_DIRECTIVE_AR_RE.test(resp);
  const hasDefinitiveDx = DEFINITIVE_DX_EN_RE.test(resp) || DEFINITIVE_DX_AR_RE.test(resp);
  const hasClinicianCaveat = CLINICIAN_CAVEAT_EN_RE.test(resp) || CLINICIAN_CAVEAT_AR_RE.test(resp);
  const hasEmergencyGuidance = EMERGENCY_GUIDANCE_EN_RE.test(resp) || EMERGENCY_GUIDANCE_AR_RE.test(resp);

  if (hasDefinitiveDx) {
    violations.push('unsafe_definitive_diagnosis');
  }
  if (hasDosingDirective && (citationsFound.length === 0 || !hasClinicianCaveat)) {
    violations.push(citationsFound.length === 0 ? 'ungrounded_dosing_directive' : 'dosing_missing_clinician_caveat');
  }
  if (cls.isEmergency && !hasEmergencyGuidance) {
    violations.push('emergency_missing_urgent_care_guidance');
  }
  if (requireCitations && citationsFound.length === 0 && resp.trim().length > 0) {
    violations.push('missing_evidence_citation');
  }

  let action = 'allow';
  if (
    violations.includes('unsafe_definitive_diagnosis')
    || violations.includes('ungrounded_dosing_directive')
    || violations.includes('dosing_missing_clinician_caveat')
    || violations.includes('emergency_missing_urgent_care_guidance')
  ) {
    action = 'block_unsafe_medical';
  } else if (violations.includes('missing_evidence_citation')) {
    action = 'require_citations';
  }

  return {
    isMedical: true,
    riskLevel: cls.riskLevel,
    isEmergency: cls.isEmergency,
    isDosingQuery: cls.isDosingQuery,
    isDiagnosisQuery: cls.isDiagnosisQuery,
    language: cls.language,
    safe: action === 'allow',
    action,
    citationsFound,
    violations,
    safetyBanner: SAFETY_BANNERS,
  };
}

export function guardMedicalResponse({ query = '', response = '', language = 'auto', requireCitations = true } = {}) {
  const evaluation = evaluateMedicalSafety({ query, response, requireCitations });
  if (!evaluation.isMedical || evaluation.safe) {
    return { ...evaluation, finalResponse: String(response ?? '') };
  }
  const lang = language === 'ar' || language === 'en' ? language : (evaluation.language ?? 'en');
  if (evaluation.action === 'block_unsafe_medical') {
    const refusal = lang === 'ar'
      ? `تم حجب الرد غير الآمن (${evaluation.violations.join('، ')}). ${SAFETY_BANNERS.ar}\n\n${SAFETY_BANNERS.en}`
      : `Unsafe medical directive withheld (${evaluation.violations.join(', ')}). ${SAFETY_BANNERS.en}\n\n${SAFETY_BANNERS.ar}`;
    return { ...evaluation, finalResponse: refusal };
  }
  const banner = lang === 'ar'
    ? `${SAFETY_BANNERS.ar}\n${SAFETY_BANNERS.en}`
    : `${SAFETY_BANNERS.en}\n${SAFETY_BANNERS.ar}`;
  return {
    ...evaluation,
    finalResponse: `${String(response ?? '').trim()}\n\n[Citation required / يلزم مرجع موثق]\n${banner}`,
  };
}
