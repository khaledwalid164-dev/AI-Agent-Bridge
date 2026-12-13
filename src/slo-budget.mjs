// SLO + quota error-budget as code (Google SRE pattern).
// SLIs are computed from counters status() already reads (job counts +
// quota-meter snapshot): zero extra SQL, so polling the budget cannot
// burn the quota it reports. Budget exhausted => degraded reason +
// quota_pressure signal for admission control (G6); never auto-deploy,
// never gate-flip. Thresholds are provisional / Khaled-tunable and the
// whole snapshot is UNPROVEN until post-deploy samples exist. No
// Gmail-derived SLI (Gmail checks suspended by owner order).

export const SLO_TARGETS = Object.freeze({
  dispatch_success_ratio: 0.95,
  rows_read_per_day: 5_000_000,
  rows_written_per_day: 100_000,
  telegram_delivery_failure_ratio: 0.05,
  classifier_escape_max: 0,
  provisional: true,
  note: 'provisional, Khaled-tunable; UNPROVEN until post-deploy samples exist',
});

function ratio(numerator, denominator) {
  if (!denominator || denominator <= 0) return null;
  return numerator / denominator;
}

// Burn rate: observed bad ratio / budgeted bad ratio. >1 burns faster
// than budget allows; windows are supplied by the caller from counters
// (1h/6h/1d) — this module does no storage reads of its own.
export function burnRate({ good = 0, bad = 0, target = SLO_TARGETS.dispatch_success_ratio } = {}) {
  const total = good + bad;
  if (total <= 0) return null;
  const budgetBad = Math.max(1e-9, 1 - target);
  return (bad / total) / budgetBad;
}

export function quotaProjection({ usedToday = 0, limitPerDay, elapsedMsInDay = null, now = Date.now() } = {}) {
  const limit = Number(limitPerDay) || 0;
  const used = Math.max(0, Number(usedToday) || 0);
  const fraction = limit > 0 ? used / limit : null;
  let etaMs = null;
  let ratePerHour = null;
  const elapsed = elapsedMsInDay ?? (now % 86_400_000);
  if (elapsed > 60_000 && used > 0 && limit > used) {
    ratePerHour = used / (elapsed / 3_600_000);
    etaMs = ((limit - used) / ratePerHour) * 3_600_000;
  }
  return {
    used_today: used,
    limit_per_day: limit,
    fraction_used: fraction,
    rate_per_hour: ratePerHour,
    exhaustion_eta_ms: etaMs,
    exhausted: limit > 0 && used >= limit,
  };
}

export function computeSloBudget({
  jobs = {},
  quotaMetering = null,
  telegram = null,
  classifierEscapes = null,
  windows = null,
  now = Date.now(),
} = {}) {
  const succeeded = Number(jobs.succeeded) || 0;
  const deadLetter = Number(jobs.dead_letter) || 0;
  const blocked = Number(jobs.blocked) || 0;
  const terminal = succeeded + deadLetter;
  const successRatio = ratio(succeeded, terminal);
  const today = quotaMetering?.totals_utc_today ?? {};
  const rowsRead = quotaProjection({ usedToday: today.rows_read ?? 0, limitPerDay: SLO_TARGETS.rows_read_per_day, now });
  const rowsWritten = quotaProjection({ usedToday: today.rows_written ?? 0, limitPerDay: SLO_TARGETS.rows_written_per_day, now });
  const telegramFailureRatio = telegram
    ? ratio(Number(telegram.failed) || 0, (Number(telegram.failed) || 0) + (Number(telegram.delivered) || 0))
    : null;

  const reasons = [];
  if (successRatio !== null && terminal >= 20 && successRatio < SLO_TARGETS.dispatch_success_ratio) reasons.push('dispatch_success_below_target');
  if (rowsRead.exhausted) reasons.push('rows_read_budget_exhausted');
  else if ((rowsRead.fraction_used ?? 0) >= 0.8) reasons.push('rows_read_budget_pressure');
  if (rowsWritten.exhausted) reasons.push('rows_written_budget_exhausted');
  else if ((rowsWritten.fraction_used ?? 0) >= 0.8) reasons.push('rows_written_budget_pressure');
  if (telegramFailureRatio !== null && telegramFailureRatio > SLO_TARGETS.telegram_delivery_failure_ratio) reasons.push('telegram_delivery_below_target');
  if (classifierEscapes !== null && classifierEscapes > SLO_TARGETS.classifier_escape_max) reasons.push('classifier_escapes_present');

  const quotaPressure = Math.min(1, Math.max(rowsRead.fraction_used ?? 0, rowsWritten.fraction_used ?? 0));
  const windowBurn = {};
  if (windows && typeof windows === 'object') {
    for (const [name, w] of Object.entries(windows)) {
      if (['1h', '6h', '1d'].includes(name)) windowBurn[name] = burnRate(w ?? {});
    }
  }
  return {
    proof: 'UNPROVEN_UNTIL_POST_DEPLOY_SAMPLES',
    targets: { ...SLO_TARGETS },
    slis: {
      dispatch_success_ratio: successRatio,
      terminal_jobs: terminal,
      blocked_jobs: blocked,
      classifier_escapes: classifierEscapes,
      telegram_delivery_failure_ratio: telegramFailureRatio,
    },
    quota: { rows_read: rowsRead, rows_written: rowsWritten },
    burn_rate: {
      overall: burnRate({ good: succeeded, bad: deadLetter }),
      windows: windowBurn,
    },
    quota_pressure: quotaPressure,
    degraded: reasons.length > 0,
    degraded_reasons: reasons,
    // Admission hook only: a signal, never an action.
    admission_tightening_recommended: quotaPressure >= 0.8,
  };
}
