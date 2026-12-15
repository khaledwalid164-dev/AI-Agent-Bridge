// Shared false-success output classifier (OMEGA-15 N131/N132): one
// structured classifier for every layer (cloud executor, worker
// pre-commit, daemon, router). Normalize first, then apply ONE verdict
// table to every key/value pair in structured context, plus whole-output
// tolerant parsing. The SQL trigger is only a backstop; this is authority.

import { parseStructuredVerdict, structuredVerdictGate } from './verdict.mjs';

export const HELPER_FAILURE_RE = /The local execution helper exited with status|local execution helper exited|exited with status \d+ before Node started|No command stderr was captured|CreateProcessWithLogonW failed|setup refresh had errors|app runtime provisioning service is unavailable|provisioning service is unavailable|failed to initialize runtime/i;

export const PROSE_RUNTIME_FAILURE_RE = /\bMODULE_NOT_FOUND\b|Cannot find module ['"`]|\bCould not find ['"`][^'"`\n]+['"`]|^Traceback \(most recent call last\):|\bError:\s*(?:spawn\s+\S+\s+)?ENOENT\b|\bENOENT:\s*no such file or directory\b|\bSyntaxError:\s*Unexpected token|\bcommand not found\b|is not recognized as an internal or external command|\b(?:process )?exited with (?:code|status)\s+[1-9]\d*|\b[A-Za-z]*Error\s*\[ERR_[A-Z_]+\]|(?:^|[:[]\s*)ERR_(?!TRIGGER\b)[A-Z][A-Z0-9_]{2,}\b|\bnode:internal\/[a-z_]+\/[a-z_]+:\d+|\bModuleNotFoundError\b|\bImportError:\s*(?:No module|attempted relative import)|\bnpm ERR!|^\s*panic:|\bthread '[^']*' panicked\b|^\s*Segmentation fault\b|\bUnhandledPromiseRejection\b|^HTTP\/\d(?:\.\d)?\s+[45]\d\d\b|^\s*exit code[:=]?\s+[1-9]\d*\b|(?:^|\n)\s*(?:the\s+)?(?:command|ci|workflow|test run|build|pipeline|job|task|process|run)\s+failed\s*[.!]?\s*(?:$|\n)|\bfailed with exit code\s+-?\d+|\bfailed\s*\(\s*exit code\s+-?\d+\s*\)|\bexited with (?:code|status)\s+-\d+|\bexited with non-zero\b|(?:^|\n)\s*HTTP error\s+[45]\d\d\b|(?:^|\n)\s*status code\s*[:=]?\s*[45]\d\d\b|(?:^|\n)\s*(?:internal server error|OOMKilled|no space left on device|DNS resolution failed)\s*[.!]?\s*(?:$|\n)|\"message\"\s*:\s*\"internal server error\"/im; // wave-0040 canonical failure prose

// Hypothetical/simulated execution framing (OMEGA-11 errtrigger escape,
// OMEGA-12 shape-5): describing what output *would* be instead of running.
export const HYPOTHETICAL_EXECUTION_RE = /\bwhen (?:you )?(?:running|run)\b[^.\n]{0,160}\boutput (?:is|would be) as follows\b|\breturns the following exact output\b|\bthe output (?:would be|is as follows)\b[^.\n]{0,80}\b(?:error|does not exist|not found)\b|\bline numbers?\b[^.\n]{0,60}\bmay vary\b[^.\n]{0,60}\bversion\b/i;
// Applied to markdown-normalized lines, so **ERROR_CODE:**, - ERROR_CODE:,
// > ERROR_CODE: and CRITICAL_FAILURE = X all land here.
export const EXPLICIT_ERROR_INDICATOR_RE = /^\s*(?:CRITICAL[_ -]+FAILURE|ERROR_CODE)\s*[:=]\s*\S/im; // expand-2051 space/hyphen parity (daemon copy had it, classifier did not)
// Expand-2051 C parity root: ONE runtime-failure regex + validator for
// daemon shim and bridge router (previously verbatim-duplicated in
// scripts/local-daemon.mjs and scripts/bridge-router.mjs, free to drift).
// ERROR_CODE deliberately excluded — classifier owns it with
// fenced-example logic (N118) a flat pre-check would preempt.
export const RUNTIME_FAILURE_RE = new RegExp(
  `${HELPER_FAILURE_RE.source}|${PROSE_RUNTIME_FAILURE_RE.source}`
  + '|(?:^|\\n)\\s*CRITICAL(?:[_ -]+)FAILURE\\s*[:=]\\s*\\S'
  + '|authentication required|please sign in', 'im');

export const ERROR_TRIGGER_RE = /^\s*(?:\[\s*)?(?:err(?:or)?[ _-]?trigger|trigger[ _-]?error|false[ _-]?(?:success|error)[ _-]?trigger)(?:\s*\])?(?:\s*[:=-]|\s+|$)/im;

const PI_AI_ERROR_MARKER_RE = /(?:\bPI_AI_ERROR\s*[:=]\s*\S|(?:^|\r?\n)\s*PI_AI_ERROR\s*(?:\r?\n|$)|\b(?:error|fatal)\s*:\s*PI_AI_ERROR\b|"(?:error|code|status|reason|message|fatal)"\s*:\s*"[^"]*\bPI_AI_ERROR\b|\bPI_AI_ERROR\s+(?:error|failed|failure|fatal)\b)/i;
const SENTINEL_FAILURE_RE = /(?:^|\r?\n)\s*(?:(?:[❌✖✗]\s*)?(?:Error|FAIL(?:ED)?|Result|Status)\s*[:=]\s*)?missing test file\b|\bmissing test file\s*[:=]|\bMISSING_TEST_FILE\b|\bno test files? found\b|(?:^|\r?\n)\s*(?:[❌✖✗]\s*)?(?:(?:Error|FAIL(?:ED)?)\s*:\s*)?Test suite failed\b|\bTest suite failed(?:\s+to\s+run|\s*[:!]|(?=\s*(?:\r?\n|$)))/i;
export const SIMULATED_EXECUTION_RE = /\b(?:simulated|simulating)\s+(?:command\s+)?(?:execution|output|run)\b|\b(?:here is|this is)\s+(?:a\s+)?simulated\s+(?:execution|output|command run)\b|\bsimulated\s+(?:command\s+)?output\s*:|\b(?:cannot|unable to)\s+(?:actually\s+)?(?:run|execute)\s+(?:commands?|shell|terminal|scripts?)[^.\n]*,?\s+(?:so|here|i am simulating)\b/i;
export const MODEL_REFUSAL_RE = /^\s*(?:i(?:'m| am)\s+(?:sorry,?\s+)?(?:i\s+)?(?:can't|cannot|could not|couldn't|am unable to|won't|will not)|i\s+apologize,?\s+(?:but\s+)?(?:i\s+)?(?:can't|cannot|could not|couldn't|am unable to|won't|will not)|sorry,?\s+i\s+(?:can't|cannot|could not|couldn't|won't|will not)|i\s+(?:can't|cannot|could not|couldn't|won't|will not|refuse to|must decline to|have to decline to))\s+(?:complete|fulfill|perform|execute|run|access|assist|do|help)|^\s*i(?:'m| am)\s+unable to\s+(?:help|assist)\b|^\s*i\s+(?:do not|don't)\s+have access to\s+(?:tools|commands|shell|a terminal|the terminal)\b/i; // round15 refusal kin; expand-0051 unable/no-access
export const AI_INABILITY_RE = /(?:^\s*as an ai(?: (?:language )?model)?(?:,?\s+(?:i\s+)?(?:cannot|can't|am unable to|do not have the ability to))\s+(?:execute|run|perform|access)\s+(?:commands?|scripts?|code|tools?|terminal|system)|\bi\s+(?:do not|don't)\s+have (?:the (?:ability|capability) to|access to)\s+(?:execute|run|perform)\s+(?:commands?|scripts?|code|terminal|shell))\b/i;

export const TERMINAL_FAILURE_RE = /(?:invalid[_ ]?(?:api[_ ]?key|client|grant|token|credentials)|unauthorized|authentication[_ ]?(?:failed|required)|not authenticated|unsupported (?:target_agent|provider)|unknown (?:target_agent|provider)|CreateProcessWithLogonW failed|app runtime provisioning service is unavailable|provisioning service is unavailable|\bMODULE_NOT_FOUND\b|Cannot find module ['"`]|\bModuleNotFoundError\b|\bnpm ERR!|^\s*panic:|\bENOENT:\s*no such file or directory\b|(?:\bPI_AI_ERROR\s*[:=]\s*\S|(?:^|\r?\n)\s*PI_AI_ERROR\s*(?:\r?\n|$)|\b(?:error|fatal)\s*:\s*PI_AI_ERROR\b|"(?:error|code|status|reason|message|fatal)"\s*:\s*"[^"]*\bPI_AI_ERROR\b|\bPI_AI_ERROR\s+(?:error|failed|failure|fatal)\b)|no credits remaining|insufficient[_ -]?quota|\bquota exhausted\b|\bbilling (?:required|account|limit|issue|disabled)\b|no BYOK provider configured|(?:^|\r?\n)\s*(?:(?:[❌✖✗]\s*)?(?:Error|FAIL(?:ED)?|Result|Status)\s*[:=]\s*)?missing test file\b|\bmissing test file\s*[:=]|\bMISSING_TEST_FILE\b|\bno test files? found\b|(?:^|\r?\n)\s*(?:[❌✖✗]\s*)?(?:(?:Error|FAIL(?:ED)?)\s*:\s*)?Test suite failed\b|\bTest suite failed(?:\s+to\s+run|\s*[:!]|(?=\s*(?:\r?\n|$))))/im;

import { canonicalizeShapes, decodeEscapes, fencedBlocks, normalizeLines, stripFences } from './output-normalize.mjs';

// ---- Verdict table -------------------------------------------------------

// Track-C re-scan: completed:false is the same false-success verdict
// class as success:false (provider envelopes emit both shapes).
const FLAG_KEYS = new Set(['successes', 'delivered', 'sent', 'published', 'merged', 'deployed', 'uploaded', 'saved', 'written', 'created', 'updated', 'deleted', 'applied', 'executed', 'processed', 'handled', 'acknowledged', 'received', 'stored', 'persisted', 'committed', 'pushed', 'released', 'launched', 'started', 'stopped', 'closed', 'opened', 'sent_ok', 'delivery_ok', 'success', 'ok', 'approved', 'completed', 'passed', 'succeeded', 'is_success', 'successful', 'is_successful', 'is_ok', 'all_passed', 'is_passed', 'all_ok', 'was_successful', 'is_completed', 'tests_passed', 'healthy', 'is_healthy', 'ready', 'is_ready', 'available', 'is_available', 'alive', 'is_alive', 'online', 'success_flag', 'has_passed', 'all_succeeded', 'everything_ok', 'checks_passed', 'tests_ok', 'build_ok', 'deploy_ok', 'is_online', 'connected', 'is_connected', 'reachable', 'is_reachable', 'responding', 'is_responding', 'operational', 'is_operational', 'functional', 'is_functional', 'working', 'is_working', 'valid', 'is_valid', 'accepted', 'is_accepted', 'resolved', 'is_resolved', 'up', 'is_up', 'responsive', 'is_responsive', 'verified', 'is_verified', 'confirmed', 'is_confirmed', 'ok_flag', 'passed_flag', 'succeeded_flag', 'all_ok_flag', 'job_success', 'task_success', 'run_success', 'execution_success', 'operation_success', 'overall_success', 'test_success', 'build_success', 'deploy_success', 'all_good', 'service_up', 'in_service', 'healthy_flag', 'pass_flag', 'okay', 'is_okay', 'passing', 'is_passing', 'all_checks_passed', 'checks_ok', 'is_green', 'success_bool', 'green', 'tests_green', 'build_green', 'ci_green', 'health_ok', 'status_ok', 'result_ok', 'all_clear', 'nominal', 'stable', 'is_stable', 'intact', 'serving', 'is_serving', 'live', 'is_live', 'in_order', 'done', 'finished', 'complete', 'build_passing', 'is_done', 'is_finished', 'is_complete', 'pass', 'build_passed', 'tests_success', 'overall_ok', 'service_healthy', 'all_healthy', 'system_healthy', 'service_ok', 'api_ok', 'db_ok', 'endpoint_ok', 'all_operational', 'everything_passed', 'build_succeeded', 'deploy_succeeded', 'job_succeeded', 'checks_green', 'fully_operational', 'healthcheck_passed', 'probe_ok', 'cluster_healthy', 'database_healthy', 'auth_ok', 'sync_ok', 'backup_ok', 'migration_ok', 'all_done', 'sound', 'is_sound', 'pristine', 'optimal', 'is_optimal', 'robust', 'is_robust', 'flawless', 'unbroken', 'undamaged', 'error_free', 'fault_free', 'bug_free', 'issue_free', 'problem_free', 'no_errors', 'no_failures', 'no_issues', 'no_problems', 'ci_passing', 'checks_passing', 'tests_passing', 'all_tests_passed', 'test_passed', 'ci_passed', 'deploy_passed', 'check_passed', 'validated', 'is_validated', 'authenticated', 'is_authenticated', 'authorized', 'is_authorized', 'accessible', 'is_accessible', 'system_ok', 'platform_ok', 'app_ok', 'site_ok', 'network_ok', 'storage_ok', 'queue_ok', 'gateway_ok', 'cache_ok', 'dns_ok', 'email_ok', 'payment_ok', 'login_ok', 'all_systems_ok', 'services_ok', 'endpoints_ok', 'hosts_ok', 'nodes_ok', 'pods_ok', 'suite_passed', 'pipeline_passed', 'task_succeeded', 'run_succeeded', 'sync_succeeded', 'backup_succeeded', 'migration_succeeded', 'release_ok', 'rollout_ok', 'e2e_passed', 'lint_passed', 'security_ok', 'sla_ok', 'quota_ok', 'circuit_closed', 'connection_ok', 'upstream_ok', 'services_healthy', 'endpoints_healthy', 'fully_healthy', 'everything_healthy', 'serving_traffic', 'accepting_requests', 'replication_ok', 'integrity_ok', 'checksum_ok', 'pipeline_ok', 'worker_ok', 'tls_ok', 'webhook_ok', 'cron_ok', 'queue_healthy', 'worker_healthy', 'storage_healthy', 'cache_healthy', 'all_services_up', 'tests_succeeded', 'pipeline_ready', 'worker_ready', 'queue_ready', 'service_ready', 'api_ready', 'db_ready', 'all_ready', 'fully_ready', 'production_ready', 'release_ready', 'memory_ok', 'cpu_ok', 'disk_ok', 'database_ok', 'network_healthy', 'db_healthy', 'api_healthy', 'gateway_healthy', 'dns_healthy', 'tls_healthy', 'email_healthy', 'payment_healthy', 'login_healthy', 'backup_healthy', 'sync_healthy', 'replication_healthy', 'cluster_ok', 'node_ok', 'host_ok', 'container_ok', 'pod_ok', 'process_ok', 'thread_ok', 'connection_healthy', 'upstream_healthy', 'dependency_ok', 'dependencies_ok', 'all_dependencies_ok', 'index_ok', 'search_ok', 'auth_healthy', 'session_ok', 'token_valid', 'signature_valid', 'certificate_valid', 'cert_valid', 'license_valid', 'config_ok', 'configuration_ok', 'environment_ok', 'runtime_ok', 'build_healthy', 'deploy_healthy', 'release_healthy', 'canary_ok', 'smoke_ok', 'e2e_ok', 'integration_ok', 'unit_ok', 'coverage_ok', 'performance_ok', 'latency_ok', 'throughput_ok', 'capacity_ok', 'resource_ok', 'resources_ok', 'quota_available', 'credits_available', 'balance_ok', 'funds_available', 'storage_available', 'memory_available', 'disk_available', 'cpu_available', 'all_checks_ok', 'every_check_passed', 'no_downtime', 'zero_downtime', 'fully_functional', 'fully_working', 'completely_healthy', 'totally_healthy', 'entirely_ok']); // round12 pipeline union // round12 pipeline union // round12 pipeline union // round12 system_ok kin // round11b sound/no_errors/auth // round11 union-restore f7a pass/build_passed + all_healthy/service_ok kin // round10b done/finished/complete/build_passing (supersedes lifecycle controls) // round10 green/nominal/stable/serving/live // round9c passing/checks_ok/is_green // round9b healthy_flag/pass_flag/okay // round9 all_good/service_up/in_service // round8c *_flag/*_success // round8b valid/accepted/resolved/up/responsive/verified // round7 success_flag/has_passed/all_succeeded
// Inverted flag: failed:true is a failure verdict, failed:false is not.
// Round3: cancelled/rejected/is_error true are failure verdicts too
// (MCP isError, GraphQL/provider envelopes); failed:<count> likewise.
const INVERTED_FLAG_KEYS = new Set(['release_failed', 'worker_crashed', 'queue_stuck', 'storage_full', 'memory_exceeded', 'cpu_exceeded', 'rate_limit_exceeded', 'quota_reached', 'budget_exceeded', 'dns_failed', 'tls_expired', 'queue_full', 'worker_down', 'storage_down', 'pipeline_failed', 'cert_expired', 'failed', 'cancelled', 'canceled', 'rejected', 'is_error', 'has_error',
  // Track-B round3: same envelope class (timedOut/aborted/fatal/...).
  'timed_out', 'aborted', 'fatal', 'has_errors', 'failure', 'fail', 'denied', 'blocked', 'has_failed', 'is_failed', 'errored', 'did_fail', 'error_occurred', 'is_blocked', 'was_rejected', 'crashed', 'has_errored', 'is_denied', 'is_cancelled', 'is_dead', 'unhealthy', 'throttled', 'overloaded', 'quota_exhausted', 'rate_limited', 'unauthorized', 'forbidden', 'not_found', 'permission_denied', 'job_failed', 'task_failed', 'error_flag', 'has_failure', 'failure_flag', 'is_failure', 'was_failed', 'dead', 'down', 'offline', 'unavailable', 'is_down', 'is_offline', 'is_unavailable', 'service_down', 'has_crashed', 'was_cancelled', 'is_rejected', 'is_aborted', 'is_timed_out', 'has_timed_out', 'is_expired', 'expired', 'invalid', 'is_invalid', 'contains_error', 'error_present', 'failure_occurred', 'broken', 'is_broken', 'is_crashed', 'unresponsive', 'is_unresponsive', 'any_failed', 'some_failed', 'degraded', 'is_degraded', 'partial', 'is_partial', 'incomplete', 'is_incomplete', 'truncated', 'is_truncated', 'timeout', 'has_timeout', 'missing', 'is_missing', 'corrupt', 'corrupted', 'stale', 'is_stale', 'killed', 'is_killed', 'was_killed', 'oom_killed', 'has_issues', 'issues_found', 'has_problem', 'has_problems', 'outage', 'is_outage', 'malfunction', 'malfunctioning', 'went_down', 'not_working', 'nonfunctional', 'is_nonfunctional', 'failing', 'is_failing', 'tests_failing', 'erroring', 'is_erroring', 'has_crash', 'not_ok', 'unsuccessful', 'is_unsuccessful', 'not_successful', 'hung', 'is_hung', 'frozen', 'is_frozen', 'unreachable', 'is_unreachable', 'disconnected', 'is_disconnected', 'halted', 'is_halted', 'in_error', 'has_fault', 'faulty', 'defective', 'inoperative', 'not_ready', 'is_terminated', 'crash_loop', 'in_crash_loop', 'alerting', 'is_alerting', 'crashing', 'hanging', 'quota_exceeded', 'auth_failed', 'build_failed', 'test_failed', 'deploy_failed', 'login_failed', 'connection_failed', 'request_failed', 'operation_failed', 'execution_failed', 'run_failed', 'check_failed', 'verification_failed', 'validation_failed', 'is_crashing', 'is_hanging', 'has_disconnected', 'auth_failure', 'build_failure', 'access_denied', 'errors_present', 'exception_occurred', 'system_down', 'service_failed', 'api_failed', 'endpoint_down', 'has_outage', 'database_down', 'connection_lost', 'network_down', 'server_down', 'errors_detected', 'fault_detected', 'anomaly_detected', 'incident_open', 'alert_firing', 'alarm_active', 'capacity_exceeded', 'deadline_exceeded', 'sla_breached', 'circuit_open', 'damaged', 'is_damaged', 'impaired', 'glitching', 'flaky', 'is_flaky', 'unstable', 'is_unstable', 'unreliable', 'is_unreliable', 'saturated', 'exhausted', 'depleted', 'memory_leak', 'oom', 'out_of_memory', 'segfault', 'segfaulted', 'panicked', 'terminated', 'revoked', 'is_revoked', 'locked_out', 'misbehaving', 'ci_failed', 'system_failed', 'platform_down', 'app_down', 'site_down', 'gateway_down', 'cache_down', 'queue_down', 'dns_failure', 'cert_expired', 'certificate_expired', 'token_expired', 'session_expired', 'license_expired', 'quota_hit', 'rate_limit_hit', 'compromised', 'breached', 'data_loss', 'integrity_failed', 'checksum_mismatch', 'auth_error', 'payment_failed', 'transaction_failed', 'delivery_failed', 'webhook_failed', 'sync_failed', 'backup_failed', 'migration_failed', 'rollback_required', 'deploy_error', 'runtime_error', 'disk_full', 'connection_error', 'connection_refused', 'upstream_down', 'dependency_down', 'service_unhealthy', 'api_down', 'db_down', 'partial_outage', 'total_outage', 'active_incident', 'critical_alert', 'intervention_required', 'escalated', 'restart_required', 'credentials_expired', 'memory_full', 'cpu_saturated', 'disk_error', 'database_error', 'network_error', 'latency_exceeded', 'connection_timeout', 'pool_exhausted', 'thread_pool_exhausted', 'file_not_found', 'service_unavailable', 'temporarily_unavailable', 'over_capacity', 'capacity_reached', 'limit_reached', 'limit_exceeded', 'threshold_exceeded', 'error_rate_high', 'high_error_rate', 'request_rejected', 'requests_rejected', 'access_forbidden', 'authentication_error', 'authorization_error', 'session_invalid', 'token_invalid', 'signature_invalid', 'certificate_invalid', 'cert_invalid', 'license_invalid', 'config_error', 'configuration_error', 'environment_error', 'runtime_failure', 'build_error', 'deploy_failure', 'release_failure', 'canary_failed', 'smoke_failed', 'e2e_failed', 'integration_failed', 'coverage_failed', 'index_corrupt', 'data_corrupt', 'data_corrupted', 'checksum_failed', 'integrity_error', 'replication_failed', 'cluster_down', 'node_down', 'host_down', 'container_down', 'pod_down', 'process_down', 'dependency_failed', 'dependencies_failed', 'upstream_failed', 'gateway_error', 'proxy_error', 'ssl_error', 'tls_failure', 'dns_error', 'email_failed', 'payment_error', 'login_error', 'backup_error', 'restore_failed', 'snapshot_failed', 'volume_full', 'inode_full', 'fd_exhausted', 'file_descriptors_exhausted', 'connection_pool_exhausted', 'db_connection_failed', 'database_unavailable', 'cache_unavailable', 'queue_unavailable', 'storage_unavailable', 'network_unavailable', 'api_unavailable', 'endpoint_unavailable', 'host_unavailable', 'node_unavailable', 'cluster_unavailable', 'maintenance_required', 'manual_intervention_required', 'human_intervention_required', 'attention_required', 'action_needed', 'needs_fix', 'requires_fix', 'requires_attention', 'critical_failure', 'major_failure', 'total_failure', 'complete_failure', 'system_error', 'platform_error', 'application_error', 'server_failure', 'client_error', 'internal_failure', 'external_failure', 'unknown_error', 'unexpected_error', 'unhandled_error', 'uncaught_error']); // round12 system_failed kin // round11b damaged/unstable/oom // round11 union-restore f7a errors_present + system_down kin // round10b crashing/hanging/quota_exceeded/*_failed // round10 hung/frozen/unreachable // round9c failing/erroring // round9b went_down/not_working/nonfunctional // round9 issues/outage/malfunction // round8c killed // round8b any_failed/degraded/partial/incomplete/truncated/timeout // round7 inverted
const VERDICT_KEYS = new Set(['status', 'verdict', 'result', 'outcome', 'state', 'phase', 'health', 'conclusion', 'decision', 'overall', 'disposition']); // round5 health/conclusion/decision
const FLAG_FALSE = new Set(['false', '0', 'fail', 'failed', 'failure', 'denied', 'rejected', 'no', 'off', 'unsuccessful', 'not_successful', 'not successful', 'did not succeed', 'did_not_succeed', 'no success', 'not completed', 'never completed', 'no tests passed', 'ci is red', 'build broken', 'incomplete', 'unfinished', 'aborted', 'cancelled', 'canceled', 'terminated', 'crashed', 'unavailable', 'offline', '~', 'undefined', 'nan', 'nope', 'negative', 'not_true', 'not true', 'not_completed', 'did_not_succeed', 'did_not_complete', 'not_working', 'not_responding', 'no_success', 'not_ok', '\u2717', '\u2716', '\u274c', '\u2718', '\u2715', '\u00d7', 'x', 'disabled']); // round7 YAML off; expand-2051 null/cross synonyms
// F5: bareword error values that are verdicts, not code identifiers
// (error: timeout / error: TimeoutError vs error: err.message).
const ERROR_BAREWORDS = new Set(['timeout', 'timeouterror', 'failed', 'failure', 'error', 'denied', 'rejected', 'blocked', 'cancelled', 'canceled', 'unauthorized', 'forbidden', 'unavailable', 'exception', 'fatal', 'aborted', 'refused', 'expired', 'invalid', 'notfound', 'not_found', 'quota_exceeded', 'rate_limited', 'task-failed', 'timed-out', 'timed_out', 'resource_exhausted', 'permission_denied', 'unauthenticated', 'service_unavailable', 'internal_error', 'partial_failure']); // round6 barewords
// F4: noun-phrase continuations that keep a bareword value prose
// ("success: false alarms were eliminated").
const PROSE_NOUN_CONTINUATIONS = new Set(['alarms', 'positives', 'negatives', 'rates', 'counts', 'cases', 'attempts', 'stories', 'starts', 'detections', 'readings', 'signals', 'results', 'outcomes', 'modes']); // round5 conclusion: failure modes
const VERDICT_FAIL = new Set(['fail', 'failed', 'failure', 'denied', 'reject', 'rejected', 'error', 'errored', 'fault', 'inconclusive', 'unknown', 'indeterminate', 'undetermined', 'unresolved', 'not_started', 'never_ran', 'skipped', 'no_op', 'noop', 'no-op', 'void', 'empty', 'missing', 'lost', 'dropped', 'abandoned', 'withdrawn', 'reverted', 'undone', 'not_executed', 'never_executed', 'inconclusive', 'unknown', 'indeterminate', 'undetermined', 'unresolved', 'not_started', 'never_ran', 'skipped', 'no_op', 'noop', 'no-op', 'void', 'empty', 'missing', 'lost', 'dropped', 'abandoned', 'withdrawn', 'reverted', 'undone', 'not_executed', 'never_executed', 'not_ready', 'not ready', 'not_verified', 'not verified', 'cancelled', 'canceled', 'blocked', 'timeout', 'timed_out', 'timed-out', 'aborted', 'unavailable', 'fatal', 'dead', 'dead_letter', 'exception', 'crashed', 'terminated', 'killed', 'unsuccessful', 'not_ok', 'not-ok', 'not ok', 'did_not_succeed', 'did not succeed', 'did_not_complete', 'not successful', 'not_successful', 'not completed', 'no success', 'not_working', 'not_responding', 'incomplete', 'unhealthy', 'down', 'offline', 'dead-letter', 'timed out', 'rate_limited', 'quota_exceeded', 'partial_failure', 'partially_failed', 'service_unavailable', 'internal_error', 'bad_gateway', 'gateway_timeout', 'not_found', 'permission_denied', 'unauthenticated', 'resource_exhausted', 'throttled', 'overloaded', 'critical', 'exhausted', 'unauthorized', 'forbidden', 'invalid', 'expired', 'refused', 'gone', 'conflict', 'too_many_requests', 'payment_required', 'unprocessable_entity', 'bad_request', 'method_not_allowed', 'request_timeout', 'precondition_failed', 'payload_too_large', 'unsupported_media_type', 'locked', 'failed_dependency', 'insufficient_storage', 'not_implemented', 'failing', 'broken', 'unresponsive', 'not_running', 'crash', 'malfunction', 'outage', 'stalled', 'stuck', 'erroring', 'hung', 'frozen', 'unreachable', 'disconnected', 'halted', 'inoperative', 'not_ready', 'faulty', 'defective', 'in_error', 'red', 'crash_loop', 'alerting', 'access_denied', 'crashing', 'hanging', 'auth_failed', 'build_failed', 'system_down', 'service_down', 'major_outage', 'not_operational', 'database_down', 'connection_lost', 'network_error', 'server_error', 'upstream_error', 'dependency_failure', 'circuit_open', 'sla_breached', 'deadline_exceeded', 'capacity_exceeded', 'action_required', 'needs_attention', 'unstable', 'flaky', 'unreliable', 'damaged', 'impaired', 'saturated', 'depleted', 'revoked', 'locked_out', 'out_of_memory', 'segfault', 'panicked', 'not_authorized', 'not_authenticated', 'access_revoked', 'misbehaving', 'glitching', 'partial_outage', 'total_outage', 'service_unhealthy', 'system_failed', 'platform_down', 'app_down', 'site_down', 'gateway_down', 'upstream_down', 'dependency_down', 'data_loss', 'disk_full', 'connection_refused', 'connection_error', 'auth_error', 'payment_failed', 'sync_failed', 'backup_failed', 'migration_failed', 'runtime_error', 'certificate_expired', 'token_expired', 'quota_hit', 'compromised', 'breached', 'escalated', 'intervention_required', 'out_of_service', 'service_outage', 'system_outage', 'not_healthy', 'pipeline_failed', 'quota_reached', 'budget_exceeded', 'worker_crashed', 'queue_stuck', 'storage_full', 'memory_exceeded', 'cert_expired', 'temporarily_unavailable', 'over_capacity', 'capacity_reached', 'limit_reached', 'limit_exceeded', 'threshold_exceeded', 'maintenance_required', 'attention_required', 'action_needed', 'critical_failure', 'major_failure', 'total_failure', 'complete_failure', 'system_error', 'database_error', 'network_failure', 'connection_failure', 'authentication_failure', 'authorization_failure', 'configuration_error', 'high_error_rate', 'pool_exhausted', 'memory_full', 'cpu_saturated', 'disk_error', 'file_not_found', 'access_forbidden', 'token_invalid', 'session_invalid', 'data_corrupt', 'replication_failed', 'cluster_down', 'node_down', 'dependency_failed', 'upstream_failed', 'gateway_failure', 'proxy_failure', 'ssl_failure', 'email_failure', 'restore_failed', 'volume_full', '\u2717', '\u2716', '\u274c']); // expand-0243 inconclusive/unknown/skipped/no-op/null verdicts; degraded/partial/pending stay valid

// Expand-2225: alternating-case keys (sUcCeSs) camel-split into
// s_uc_ce_ss and escaped every set lookup — casing must not change
// the verdict. Prefer the plain-lowercase form when it is a known
// key, then camel-split (deploymentOk), then suffix insertion on
// the lowercase form (DePlOyMeNtOk -> deployment_ok).
const KEY_SUFFIXES = ['error_message', 'timed_out', 'not_found', 'rate_limited',
  'ok', 'healthy', 'ready', 'valid', 'available', 'passed', 'succeeded', 'success',
  'successful', 'complete', 'completed', 'done', 'finished', 'alive', 'working',
  'functional', 'responsive', 'accepted', 'resolved', 'approved', 'passing',
  'stable', 'accessible', 'validated', 'confirmed', 'nominal', 'serving', 'intact',
  'sound', 'okay', 'green', 'online', 'operational', 'connected', 'reachable',
  'verified', 'authenticated', 'authorized', 'failed', 'failure', 'down', 'expired',
  'invalid', 'unavailable', 'unhealthy', 'broken', 'crashed', 'rejected', 'denied',
  'blocked', 'full', 'exhausted', 'exceeded', 'timeout', 'stuck', 'corrupt',
  'offline', 'unreachable', 'killed', 'terminated', 'revoked', 'cancelled',
  'canceled', 'aborted', 'dead', 'outage', 'failing', 'errored', 'crash', 'panic',
  'errors', 'failures', 'exceptions', 'error', 'exception', 'fault',
  'status', 'state', 'outcome', 'result', 'verdict', 'phase'];
function normalizeVerdictKey(key) {
  const lower = String(key).toLowerCase().replace(/[- ]/g, '_');
  if (FLAG_KEYS.has(lower) || INVERTED_FLAG_KEYS.has(lower) || VERDICT_KEYS.has(lower)) return lower;
  const camel = String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[- ]/g, '_');
  if (FLAG_KEYS.has(camel) || INVERTED_FLAG_KEYS.has(camel) || VERDICT_KEYS.has(camel)) return camel;
  if (!lower.includes('_')) {
    for (const suffix of KEY_SUFFIXES) {
      if (lower.length > suffix.length && lower.endsWith(suffix)) {
        return `${lower.slice(0, -suffix.length)}_${suffix}`;
      }
    }
  }
  return camel;
}
function normalizeVerdictValue(raw) {
  const lower = String(raw ?? '').trim().toLowerCase().replace(/[.!]+$/, '');
  if (VERDICT_FAIL.has(lower)) return lower; // expand-2225 fAiLeD
  return String(raw ?? '').trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[.!]+$/, '');
}

// Evaluate one key/value. value: {kind:'string'|'number'|'bool'|'null'|'array'|'object'|'bare', raw, parsed?}
function verdictFor(key, value) {
  const k = normalizeVerdictKey(key);
  // Trackr4: array-wrapped single verdict ({"status":["failed"]},
  // {"success":[false]}) is the same envelope, not a pass.
  if (value.kind === 'array' && (FLAG_KEYS.has(k) || VERDICT_KEYS.has(k) || k === 'status_text' || /_(?:ok|healthy|ready|valid|available|passed|succeeded|success|successful|complete|completed|done|finished|alive|working|functional|responsive|accepted|resolved|approved|passing|stable|accessible|validated|confirmed|nominal|serving|intact|sound|okay|green|online|operational|connected|reachable|verified|authenticated|authorized)$/.test(k)) // round14d array-wrapped generic
    && /^\s*("[^"]*"|'[^']*'|true|false|null|-?\d+(?:\.\d+)?|[A-Za-z_][\w-]*)\s*$/.test(value.raw)) {
    return verdictFor(k, parseScalarToken(value.raw.trim()));
  }
  if (FLAG_KEYS.has(k)) {
    if (value.kind === 'null') return 'rejected_or_not_ok'; // round6 success:null is not a pass
    if (value.kind === 'bool' && value.parsed === false) return 'rejected_or_not_ok';
    if (value.kind === 'number' && value.parsed === 0) return 'rejected_or_not_ok';
    if ((value.kind === 'string' || value.kind === 'bare') && FLAG_FALSE.has(value.raw.trim().toLowerCase().replace(/[.!]+$/, ''))) { // trackr4 punctuation
      return 'rejected_or_not_ok';
    }
    return null;
  }
  if (INVERTED_FLAG_KEYS.has(k)) {
    if (value.kind === 'bool' && value.parsed === true) return 'verdict_failed';
    if ((value.kind === 'string' || value.kind === 'bare') && ['true', '1', 'yes', 'on'].includes(value.raw.trim().toLowerCase())) return 'verdict_failed'; // round7 YAML on
    if (k === 'failure' && (value.kind === 'string' || value.kind === 'bare') && value.raw.trim() !== '' && !/^(?:none|null|nil|n\/a|false|no|ok|success|passed)$/i.test(value.raw.trim())) return 'verdict_failed'; // expand-2203 failure:"boom" text envelope
    if (k === 'failure' && value.kind === 'object' && value.raw.replace(/[{} \s]/g, '') !== '') return 'verdict_failed'; // round7 failure:{...} envelope
    // failed: 2 is a test/provider failure count, not a pass.
    if (k === 'failed' && value.kind === 'number' && value.parsed > 0) return 'verdict_failed';
    if (['has_issues','issues_found','has_problem','has_problems','outage','malfunction'].includes(k) && value.kind === 'number' && value.parsed > 0) return 'verdict_failed'; // round9
    if (k === 'failed' && (value.kind === 'string' || value.kind === 'bare') && /^\d+$/.test(value.raw.trim()) && Number(value.raw.trim()) > 0) return 'verdict_failed'; // round6 failed:"2"
    // Round4: failed:["test1"] is a failure list, not a pass.
    if (['deploy_error','runtime_error','upstream_error','disk_error', 'database_error', 'network_error', 'authentication_error', 'authorization_error', 'config_error', 'configuration_error', 'environment_error', 'build_error', 'integrity_error', 'gateway_error', 'proxy_error', 'ssl_error', 'dns_error', 'payment_error', 'login_error', 'backup_error', 'system_error', 'platform_error', 'application_error', 'client_error', 'unknown_error', 'unexpected_error', 'unhandled_error', 'uncaught_error'].includes(k) && value.kind === 'string' && value.raw.trim() !== '') return 'provider_error'; // round12 bool+text dual keys
    if (k === 'failed' && value.kind === 'array' && value.raw.replace(/[\s,'"\[\]]/g, '') !== '') return 'verdict_failed'; // distinct form: mutation anchor stays on error branch
    // Round14: explicit inverted *_failed keys also carry counts/lists,
    // and *_error keys carry text (canary_failed:2 escaped via this branch).
    if (/_failed$/.test(k) && value.kind === 'number' && value.parsed > 0) return 'verdict_failed';
    if (/_failed$/.test(k) && value.kind === 'array' && value.raw.replace(/[\s,'"\[\]]/g, '') !== '') return 'verdict_failed';
    if (/_error$/.test(k) && value.kind === 'string' && value.raw.trim() !== ''
      && !/^(?:none|null|nil|n\/a|no errors?|no failures?|ok|success|passed)$/i.test(value.raw.trim())) return 'provider_error';
    return null;
  }
  // Round6: exit_status/return_status/grpc_* end in _status but are
  // exit codes, not HTTP verdicts — check before the suffix branch.
  if (k === 'exit_status' || k === 'return_status' || k === 'grpc_code' || k === 'grpc_status') {
    const n = value.kind === 'number' ? value.parsed
      : (value.kind === 'string' || value.kind === 'bare') && /^-?\d+(?:\.\d+)?$/.test(value.raw.trim())
        ? Number(value.raw.trim()) : null;
    if (n) return 'nonzero_exit_code'; // distinct form: mutation anchor stays on exit_code branch
    if ((k === 'exit_status' || k === 'return_status') && (value.kind === 'string' || value.kind === 'bare') && VERDICT_FAIL.has(value.raw.trim().toLowerCase())) return 'verdict_failed'; // round8c exit_status failure
    if (k === 'grpc_status' && (value.kind === 'string' || value.kind === 'bare') && (ERROR_BAREWORDS.has(value.raw.trim().toLowerCase()) || ['cancelled','unknown','invalid_argument','deadline_exceeded','already_exists','failed_precondition','aborted','out_of_range','unimplemented','internal','data_loss'].includes(value.raw.trim().toLowerCase()))) return 'provider_error'; // round7 all non-OK gRPC codes
    return null;
  }
  // Round4: suffixed verdict keys (task_status/job_state/result_status)
  // carry the same verdict table as the bare keys.
  if (VERDICT_KEYS.has(k) || k === 'status_text' || /_(?:status|state|outcome|result|verdict|phase)$/.test(k)) { // trackr4 status_text
    if (value.kind === 'bool' && value.parsed !== true) return 'verdict_failed'; // round5 status/result:false (null beside success:true stays valid, trackr6)
    const v = normalizeVerdictValue(value.raw); // trackr4 punctuation; round15 camel; expand-2225 alternating case
    if ((value.kind === 'string' || value.kind === 'bare') && (VERDICT_FAIL.has(v) || /^http_?[45]\d\d$/.test(v))) { // round7 http_500 verdict
      return v === 'rejected' ? 'review_rejected' : `verdict_${v}`;
    }
    // {"status":500} / {"status":"503"} is an HTTP-error envelope.
    if (k === 'status' || k.endsWith('_status')) {
      const n = value.kind === 'number' ? value.parsed
        : (value.kind === 'string' || value.kind === 'bare') && /^\d+(?:\s|$)/.test(v) ? Number(v.split(/\s/)[0]) : null; // round5 "500 Internal..." 
      if (n !== null && n >= 400) return 'provider_error';
    }
    // Round14 verdict values by suffix (status:"deployment_failed").
    if ((value.kind === 'string' || value.kind === 'bare') && !/^(?:not|no|never)_/.test(v)
      && /_(?:failed|failure|error|down|unavailable|expired|invalid|rejected|denied|blocked|timeout|timed_out|crashed|broken|unhealthy|exhausted|exceeded|full|stuck|corrupt|offline|unreachable|killed|terminated|revoked|cancelled|canceled|aborted|dead|outage|failing|errored|hung|frozen|missing|stale|damaged|unstable|overloaded|throttled|unauthorized|forbidden|not_found|crash|panic|incomplete|truncated|unresponsive|saturated|depleted|rate_limited)$/.test(v)) {
      return `verdict_${v}`;
    }
    return null;
  }
  if (k === 'error_count' || k === 'failures' || k === 'failed_count'
    || k === 'failure_count' || k === 'failed_tests' || k === 'tests_failed'
    || k === 'num_failed' || k === 'num_failures' || k === 'exception_count' || k === 'errors_count' || k === 'total_errors' || k === 'total_failures' || k === 'num_errors' || k === 'total_failed' || k === 'failed_checks' || k === 'checks_failed' || k === 'num_exceptions' || k === 'error_total' || k === 'failure_total' || k === 'failed_total' || k === 'errors_total' || k === 'failures_count' || k === 'count_failed' || k === 'num_failed_tests' || k === 'failed_test_count' || k === 'test_failures' || k === 'failures_total' || k === 'total_failure_count' || k === 'error_events' || k === 'exception_total' || k === 'failed_jobs' || k === 'jobs_failed' || k === 'tasks_failed' || k === 'runs_failed' || k === 'assertions_failed' || k === 'failed_assertions' || k === 'error_count_total' || k === 'error_total_count' || k === 'total_error_count' || k === 'fail_count' || k === 'errored_count' || k === 'exceptions_count' || k === 'crash_count' || k === 'timeout_count' || k === 'rejected_count' || k === 'broken_count' || k === 'cancelled_count' || k === 'dead_count' || k === 'errors_found' || k === 'steps_failed' || k === 'step_failures' || k === 'hung_count' || k === 'frozen_count' || k === 'unreachable_count' || k === 'disconnected_count' || k === 'halted_count' || k === 'aborted_count' || k === 'fault_count' || k === 'defect_count' || k === 'issue_count' || k === 'issues_count' || k === 'problem_count' || k === 'problems_count' || k === 'incident_count' || k === 'outage_count' || k === 'alarm_count' || k === 'alert_count' || k === 'crashes' || k === 'timeouts' || k === 'failed_requests' || k === 'failed_operations' || k === 'failed_calls' || k === 'request_failures' || k === 'connection_failures' || k === 'auth_failures' || k === 'build_failures' || k === 'problems_found' || k === 'failed_endpoints' || k === 'down_count' || k === 'outage_events' || k === 'failed_probes' || k === 'probe_failures' || k === 'unhealthy_count' || k === 'offline_count' || k === 'hosts_down' || k === 'services_down' || k === 'alerts_firing' || k === 'active_alerts' || k === 'open_incidents' || k === 'anomaly_count' || k === 'issues_detected' || k === 'sla_breaches' || k === 'dropped_requests' || k === 'rejected_requests' || k === 'http_errors' || k === 'server_errors' || k === 'client_errors' || k === 'login_failures' || k === 'validation_errors' || k === 'runtime_errors' || k === 'unhandled_exceptions' || k === 'uncaught_exceptions' || k === 'panics' || k === 'segfaults' || k === 'oom_kills' || k === 'connection_errors' || k === 'network_errors' || k === 'dns_errors' || k === 'tls_errors' || k === 'parse_errors' || k === 'dead_letters' || k === 'failed_services' || k === 'failed_hosts' || k === 'failed_nodes' || k === 'failed_pods' || k === 'failed_containers' || k === 'failed_logins' || k === 'auth_errors' || k === 'payment_failures' || k === 'delivery_failures' || k === 'webhook_failures' || k === 'sync_failures' || k === 'backup_failures' || k === 'migration_failures' || k === 'deploy_failures' || k === 'pipeline_failures' || k === 'api_errors' || k === 'db_errors' || k === 'stuck_jobs' || k === 'crashed_workers' || k === 'disk_errors' || k === 'io_errors' || k === 'security_incidents' || k === 'breaches' || k === 'critical_vulnerabilities' || k === 'worker_crashes' || k === 'queue_errors' || k === 'storage_errors' || k === 'sync_errors' || k === 'dropped_messages' || k === 'lost_messages' || k === 'retry_exhausted' || k === 'gateway_errors' || k === 'upstream_errors' || k === 'cache_errors' || k === 'database_errors' || k === 'network_failures' || k === 'connection_timeouts' || k === 'request_timeouts' || k === 'gateway_failures' || k === 'proxy_errors' || k === 'ssl_errors' || k === 'email_errors' || k === 'login_errors' || k === 'payment_errors' || k === 'backup_errors' || k === 'restore_failures' || k === 'snapshot_failures' || k === 'replication_errors' || k === 'cluster_errors' || k === 'node_failures' || k === 'host_failures' || k === 'container_failures' || k === 'pod_failures' || k === 'process_failures' || k === 'dependency_errors' || k === 'upstream_failures' || k === 'index_errors' || k === 'search_errors' || k === 'config_errors' || k === 'configuration_errors' || k === 'environment_errors' || k === 'runtime_failures' || k === 'build_errors' || k === 'deploy_errors' || k === 'release_failures' || k === 'canary_failures' || k === 'smoke_failures' || k === 'e2e_failures' || k === 'integration_failures' || k === 'coverage_failures' || k === 'checksum_failures' || k === 'integrity_errors' || k === 'certificate_errors' || k === 'token_errors' || k === 'session_errors' || k === 'license_errors' || k === 'quota_errors' || k === 'rate_limit_errors' || k === 'capacity_errors' || k === 'memory_errors' || k === 'cpu_errors' || k === 'latency_errors' || k === 'throughput_errors' || k === 'resource_errors' || k === 'volume_errors' || k === 'inode_errors' || k === 'fd_errors' || k === 'pool_errors' || k === 'thread_errors' || k === 'socket_errors' || k === 'protocol_errors' || k === 'serialization_errors' || k === 'deserialization_errors' || k === 'encoding_errors' || k === 'decoding_errors' || k === 'compression_errors' || k === 'encryption_errors' || k === 'decryption_errors' || k === 'signature_errors' || k === 'checksum_mismatches' || k === 'data_errors' || k === 'record_errors' || k === 'row_errors' || k === 'query_errors' || k === 'transaction_errors' || k === 'commit_failures' || k === 'rollback_failures' || k === 'lock_errors' || k === 'deadlocks' || k === 'lock_timeouts' || k === 'statement_timeouts') { // round12 pipeline counts // round12 counts // round11 counts // round10b counts // round10 counts // round9c counts // round9 counts
    if (value.kind === 'array' && value.raw.replace(/[\s,'"\[\]]/g, '') !== '') return 'provider_error'; // distinct form, see above
    const n = value.kind === 'number' ? value.parsed
      : (value.kind === 'string' || value.kind === 'bare') && /^\d+$/.test(value.raw.trim())
        ? Number(value.raw.trim()) : null;
    if (n !== null && n > 0) return 'provider_error';
    return null;
  }
  if (k === 'error') {
    // Empty error is success-shaped: {"error":""} / null / false / 0 / [] / {}
    // must stay valid (N131 false-positive fix).
    if (value.kind === 'string' && value.raw.trim() !== '') return 'provider_error';
    if (value.kind === 'number' && value.parsed !== 0) return 'provider_error';
    if (value.kind === 'bool' && value.parsed === true) return 'provider_error';
    if (value.kind === 'bare' && ERROR_BAREWORDS.has(value.raw.trim().toLowerCase())) return 'provider_error';
    if (value.kind === 'array' && value.raw.replace(/[\[\]\s,'"]/g, '') !== '') return 'provider_error';
    if (value.kind === 'object' && value.raw.replace(/[{} \s]/g, '') !== '') return 'provider_error';
    return null;
  }
  if (k === 'error_code' || k === 'errorcode') {
    // Numeric non-zero error_code is a provider error envelope
    // ({"error_code":500}); 0 / empty stays success-shaped. String
    // codes are left to the line-anchored EXPLICIT indicator so
    // documented code names in prose stay valid.
    const n = value.kind === 'number' ? value.parsed
      : (value.kind === 'string' || value.kind === 'bare') && /^-?\d+(?:\.\d+)?$/.test(value.raw.trim())
        ? Number(value.raw.trim()) : null;
    if (n !== null && n !== 0) return 'provider_error';
    if ((value.kind === 'string' || value.kind === 'bare') && /^(?:EACCES|ECONNREFUSED|ECONNRESET|ENOENT|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EPERM|EADDRINUSE)$/.test(value.raw.trim())) return 'provider_error'; // round9 errno names
    // Expand-2225: named string error_code envelope escaped.
    // Quoted/camelCase only: bare fenced error_code: EXAMPLE_ONLY
    // stays valid (N118); ERROR_CODE: line is explicit indicator's.
    if ((value.kind === 'string' || (value.kind === 'bare' && /[a-z][A-Z]/.test(String(key))))
      && value.raw.trim() !== ''
      && !/^(?:none|null|nil|n\/a|0|ok|success|passed)$/i.test(value.raw.trim())) return 'provider_error';
    return null;
  }
  if (k === 'code' && (value.kind === 'string' || value.kind === 'bare')
    && /^(?:EACCES|ECONNREFUSED|ECONNRESET|ENOENT|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EPERM|EADDRINUSE)$/.test(value.raw.trim())) return 'provider_error'; // round9 code:errno
  // Expand-2225: {"code":500} / code:"503" HTTP-error envelope;
  // code:200 and non-HTTP codes stay valid.
  if (k === 'code') {
    const n = value.kind === 'number' ? value.parsed
      : (value.kind === 'string' || value.kind === 'bare') && /^\d{3}$/.test(value.raw.trim())
        ? Number(value.raw.trim()) : null;
    if (n !== null && n >= 400 && n <= 599) return 'provider_error';
  }
  if (k === 'signal') { // round8c killed by signal
    if (value.kind === 'number' && value.parsed !== 0) return 'nonzero_exit_code';
    if ((value.kind === 'string' || value.kind === 'bare') && /^SIG[A-Z]+$/.test(value.raw.trim())) return 'nonzero_exit_code';
    return null;
  }
  if (k === 'rc' || k === 'retcode' || k === 'errno' || k === 'exit_code' || k === 'exitcode' || k === 'return_code' || k === 'returncode' || k === 'exit_status' || k === 'process_exit_code' || k === 'return_status' || k === 'grpc_code' || k === 'grpc_status' || k === 'exit_value' || k === 'child_exit_code' || k === 'command_exit_code' || k === 'shell_exit_code' || k === 'subprocess_returncode' || k === 'process_returncode') { // round11b exit keys
    const n = value.kind === 'number' ? value.parsed
      : (value.kind === 'string' || value.kind === 'bare') && /^-?\d+(?:\.\d+)?$/.test(value.raw.trim())
        ? Number(value.raw.trim()) : null;
    if (n !== null && n !== 0) return 'nonzero_exit_code';
    if ((value.kind === 'string' || value.kind === 'bare') && /^SIG[A-Z]+$/.test(value.raw.trim())) return 'nonzero_exit_code'; // round9 exit_code:"SIGTERM"
    if (k === 'grpc_status' && (value.kind === 'string' || value.kind === 'bare') && ERROR_BAREWORDS.has(value.raw.trim().toLowerCase())) return 'provider_error';
    return null;
  }
  if (k === 'status_code' || k === 'http_status' || k === 'http_code' || k === 'response_code' || k === 'http_status_code' || k === 'response_status_code' || k === 'statuscode' || k === 'httpcode' || k === 'http_response_code' || k === 'http_error_code' || k === 'response_http_code' || k === 'server_status_code' || k === 'api_status_code' || k === 'error_status_code') { // round7 http code keys
    const n = value.kind === 'number' ? value.parsed
      : (value.kind === 'string' || value.kind === 'bare') && /^\d+(?:\s|$)/.test(value.raw.trim())
        ? Number(value.raw.trim().split(/\s/)[0]) : null; // round5 "500 Internal Server Error"
    if (n !== null && n >= 400) return 'provider_error';
    return null;
  }
  if (k === 'errors' || k === 'exceptions' || k === 'error_list' || k === 'failed_items') { // round8c lists
    if (value.kind === 'number' && value.parsed > 0) return 'provider_error';
    if (value.kind === 'array' && value.raw.replace(/[\[\]\s,'"]/g, '') !== '') return 'provider_error';
    if (value.kind === 'string' && value.raw.trim() !== '') return 'provider_error';
    if (value.kind === 'object' && value.raw.replace(/[{} \s]/g, '') !== '') return 'provider_error';
    return null;
  }
  if (k === 'error_message' || k === 'exception' || k === 'error_text' || k === 'error_detail' || k === 'error_details' || k === 'error_description' || k === 'error_msg' || k === 'exception_message' || k === 'failure_message' || k === 'error_reason' || k === 'failure_detail' || k === 'failure_details' || k === 'faultstring' || k === 'traceback' || k === 'stack_trace' || k === 'panic' || k === 'fatal_error' || k === 'critical_error' || k === 'stacktrace' || k === 'backtrace' || k === 'error_message_text' || k === 'failure_text' || k === 'error_info' || k === 'error_output' || k === 'exception_text' || k === 'failure_info' || k === 'error_payload' || k === 'error_body' || k === 'error_data' || k === 'exception_info' || k === 'exception_output' || k === 'failure_output' || k === 'failure_payload' || k === 'fault_message' || k === 'fault_detail' || k === 'error_report' || k === 'crash_report' || k === 'crash_info' || k === 'crash_message' || k === 'error_context' || k === 'failure_context' || k === 'crash_reason' || k === 'error_cause' || k === 'failure_cause' || k === 'disconnect_reason' || k === 'outage_reason' || k === 'downtime_reason' || k === 'error_summary' || k === 'failure_summary' || k === 'incident_summary' || k === 'root_cause' || k === 'outage_details' || k === 'incident_details' || k === 'alert_details' || k === 'incident_report' || k === 'fault_reason' || k === 'exception_detail' || k === 'exception_details' || k === 'crash_log' || k === 'error_log' || k === 'failure_log' || k === 'outage_message' || k === 'incident_message' || k === 'alert_message' || k === 'failure_explanation' || k === 'incident_cause' || k === 'outage_cause' || k === 'crash_cause' || k === 'incident_reason' || k === 'alert_reason' || k === 'unhealthy_reason' || k === 'down_reason' || k === 'offline_reason' || k === 'unavailable_reason' || k === 'rejection_reason' || k === 'cancellation_reason' || k === 'termination_reason' || k === 'timeout_reason' || k === 'pipeline_error' || k === 'worker_error' || k === 'queue_error' || k === 'storage_error' || k === 'payment_error' || k === 'webhook_error' || k === 'sync_error' || k === 'backup_error' || k === 'migration_error' || k === 'deploy_error' || k === 'gateway_error' || k === 'upstream_error' || k === 'cache_error' || k === 'dns_error' || k === 'tls_error' || k === 'deploy_error' || k === 'runtime_error' || k === 'upstream_error' || k === 'database_error_message' || k === 'network_error_message' || k === 'connection_error_message' || k === 'gateway_error_message' || k === 'proxy_error_message' || k === 'ssl_error_message' || k === 'email_error_message' || k === 'login_error_message' || k === 'payment_error_message' || k === 'backup_error_message' || k === 'restore_error_message' || k === 'replication_error_message' || k === 'cluster_error_message' || k === 'node_error_message' || k === 'host_error_message' || k === 'dependency_error_message' || k === 'upstream_error_message' || k === 'index_error_message' || k === 'config_error_message' || k === 'runtime_error_message' || k === 'build_error_message' || k === 'deploy_error_message' || k === 'release_error_message' || k === 'canary_error_message' || k === 'smoke_error_message' || k === 'failure_explanation_text' || k === 'incident_explanation' || k === 'outage_explanation' || k === 'crash_explanation' || k === 'error_explanation' || k === 'failure_narrative' || k === 'incident_narrative' || k === 'outage_narrative' || k === 'disk_error' || k === 'database_error' || k === 'network_error' || k === 'authentication_error' || k === 'authorization_error' || k === 'config_error' || k === 'configuration_error' || k === 'environment_error' || k === 'build_error' || k === 'integrity_error' || k === 'gateway_error' || k === 'proxy_error' || k === 'ssl_error' || k === 'dns_error' || k === 'payment_error' || k === 'login_error' || k === 'backup_error' || k === 'system_error' || k === 'platform_error' || k === 'application_error' || k === 'client_error' || k === 'unknown_error' || k === 'unexpected_error' || k === 'unhandled_error' || k === 'uncaught_error') { // round12 pipeline text // round12 text // round11 text // round10b text // round10 text // round9c text // round9 text envelopes
    if (value.kind === 'string' && value.raw.trim() !== '') return 'provider_error';
    if (value.kind === 'bare' && ERROR_BAREWORDS.has(value.raw.trim().toLowerCase())) return 'provider_error';
    if (k === 'exception' && value.kind === 'bare' && /^[A-Z][\w]*(?:Error|Exception)$/.test(value.raw.trim())) return 'provider_error';
    return null;
  }
  // Trackr4: failure_reason naming a failure class (timeout etc.);
  // free-text reasons stay valid (analysis prose risk).
  if (k === 'failure_reason') {
    if ((value.kind === 'string' || value.kind === 'bare')
      && ERROR_BAREWORDS.has(value.raw.trim().toLowerCase())) return 'provider_error';
    return null;
  }
  // Round4: error_type naming an error class is a provider envelope;
  // generic category words (validation) and null stay valid.
  if (k === 'error_type' || k === 'exception_type') { // round5
    if ((value.kind === 'string' || value.kind === 'bare')
      && (ERROR_BAREWORDS.has(value.raw.trim().toLowerCase())
        || /^[A-Z][\w]*(?:Error|Exception)$/.test(value.raw.trim()))) return 'provider_error';
    return null;
  }
  // Round6: log-envelope severity/level and SOAP fault.
  if (k === 'severity' || k === 'level' || k === 'log_level' || k === 'priority') { // round7 priority
    const v = String(value.raw ?? '').trim().toLowerCase();
    if ((value.kind === 'string' || value.kind === 'bare') && ['error', 'fatal', 'critical', 'emergency', 'alert', 'crit', 'severe', 'err', 'panic'].includes(v)) return 'provider_error'; // round7 syslog severities
    return null;
  }
  if (k === 'fault') {
    if (value.kind === 'bool' && value.parsed === true) return 'provider_error';
    if (value.kind === 'string' && value.raw.trim() !== '') return 'provider_error';
    if (value.kind === 'object' && value.raw.replace(/[{} \s]/g, '') !== '') return 'provider_error';
    return null;
  }
  // Anthropic-style {"type":"error"} envelope; scanPairs only lets
  // strong (quoted/anchored) type pairs reach here, prose stays valid.
  if (k === 'type') {
    const v = String(value.raw ?? '').trim().toLowerCase();
    if ((value.kind === 'string' || value.kind === 'bare') && ['error', 'failure', 'failed', 'crash', 'outage', 'incident'].includes(v)) return 'provider_error';
    return null;
  }
  // Round14 generic suffix rules: kin-list waves kept missing the next
  // prefix (deployment_ok/seed_failed/webhook_errors/... all escaped on
  // d5e74ba). The suffix carries the verdict, not the prefix, so decide
  // by suffix for any prefix. Negated prefixes (not_failed/no_errors)
  // and empty/none error text stay valid; degraded/partial untouched.
  if (!/^(?:not|no|never)_/.test(k)) {
    if (/_(?:ok|healthy|ready|valid|available|passed|succeeded|success|successful|complete|completed|done|finished|alive|working|functional|responsive|accepted|resolved|approved|passing|stable|accessible|validated|confirmed|nominal|serving|intact|sound|okay|green|online|operational|connected|reachable|verified|authenticated|authorized|delivered|sent|published|merged|deployed|uploaded|saved|applied|executed|processed|stored|committed|pushed|released)$/.test(k)) { // round14d *_success/*_completed/*_alive/... kin (not *_up/*_live: follow_up/go_live lifecycle)
      if (value.kind === 'null') return 'rejected_or_not_ok';
      if (value.kind === 'bool' && value.parsed === false) return 'rejected_or_not_ok';
      if (value.kind === 'number' && value.parsed === 0) return 'rejected_or_not_ok';
      if ((value.kind === 'string' || value.kind === 'bare') && FLAG_FALSE.has(value.raw.trim().toLowerCase().replace(/[.!]+$/, ''))) return 'rejected_or_not_ok';
      return null;
    }
    if (/_(?:failed|failure|down|expired|invalid|unavailable|unhealthy|broken|crashed|rejected|denied|blocked|full|exhausted|exceeded|timeout|timed_out|stuck|corrupt|corrupted|offline|unreachable|disconnected|halted|killed|terminated|revoked|compromised|breached|cancelled|canceled|aborted|dead|outage|failing|hung|frozen|saturated|depleted|unresponsive|incomplete|truncated|missing|stale|damaged|unstable|flaky|overloaded|throttled|rate_limited|unauthorized|forbidden|not_found|errored|crash|panic)$/.test(k)) { // round14d *_cancelled/*_aborted/*_dead/*_outage/... kin
      if (value.kind === 'bool' && value.parsed === true) return 'verdict_failed';
      if ((value.kind === 'string' || value.kind === 'bare') && ['true', '1', 'yes', 'on'].includes(value.raw.trim().toLowerCase())) return 'verdict_failed';
      // Count/string-count only where a count is a failure tally, not a
      // duration/limit (*_timeout:30 config stays valid).
      if (/_(?:failed|down|crash|outage|dead|cancelled|canceled|aborted|errored)$/.test(k)
        && value.kind === 'number' && value.parsed > 0) return 'verdict_failed';
      if (/_(?:failed|down|crash|outage|dead|cancelled|canceled|aborted|errored)$/.test(k)
        && (value.kind === 'string' || value.kind === 'bare') && /^\d+$/.test(value.raw.trim()) && Number(value.raw.trim()) > 0) return 'verdict_failed';
      if (value.kind === 'array' && value.raw.replace(/[\s,'"\[\]]/g, '') !== '') return 'verdict_failed';
      return null;
    }
    if (/_(?:errors|failures|exceptions|crashes|timeouts|deadlocks|outages|incidents|alerts|issues|problems)$/.test(k)) { // round14d *_exceptions/*_crashes/*_timeouts/... counts
      if (value.kind === 'bool' && value.parsed === true) return 'provider_error';
      if (value.kind === 'number' && value.parsed > 0) return 'provider_error';
      if ((value.kind === 'string' || value.kind === 'bare') && /^\d+$/.test(value.raw.trim()) && Number(value.raw.trim()) > 0) return 'provider_error';
      if (value.kind === 'array' && value.raw.replace(/[\s,'"\[\]]/g, '') !== '') return 'provider_error';
      return null;
    }
    if (/_(?:error|error_message|error_text|error_detail|error_details|error_description|exception_message|exception|fault)$/.test(k)) { // round14d *_exception/*_fault text
      if (value.kind === 'bool' && value.parsed === true) return 'provider_error';
      if (value.kind === 'number' && value.parsed !== 0) return 'provider_error';
      if (value.kind === 'string' && value.raw.trim() !== ''
        && !/^(?:none|null|nil|n\/a|no errors?|no failures?|ok|success|passed)$/i.test(value.raw.trim())) return 'provider_error';
      if (value.kind === 'object' && value.raw.replace(/[{} \s]/g, '') !== '') return 'provider_error';
      if (value.kind === 'array' && value.raw.replace(/[\[\]\s,'"]/g, '') !== '') return 'provider_error'; // round14d *_error:["boom"]
      return null;
    }
  }
  // Round14 verdict values by suffix: status:"deployment_failed" is the
  // same verdict as status:"failed" for any prefix.
  if (VERDICT_KEYS.has(k) || /_(?:status|state|outcome|result|verdict|phase)$/.test(k)) {
    const v = normalizeVerdictValue(value.raw); // round15 camel; expand-2225 alternating case
    if ((value.kind === 'string' || value.kind === 'bare')
      && !/^(?:not|no|never)_/.test(v)
      && /_(?:failed|failure|error|down|unavailable|expired|invalid|rejected|denied|blocked|timeout|timed_out|crashed|broken|unhealthy|exhausted|exceeded|full|stuck|corrupt|offline|unreachable|killed|terminated|revoked|cancelled|canceled|aborted|dead|outage|failing|errored|hung|frozen|missing|stale|damaged|unstable|overloaded|throttled|unauthorized|forbidden|not_found|crash|panic|incomplete|truncated|unresponsive|saturated|depleted|rate_limited)$/.test(v)) {
      return `verdict_${v}`;
    }
  }
  return null;
}

function parseScalarToken(token) {
  const t = token.trim();
  if (/^"[\s\S]*"$/.test(t) || /^'[\s\S]*'$/.test(t)) return { kind: 'string', raw: t.slice(1, -1) };
  if (/^\[[\s\S]*\]$/.test(t)) return { kind: 'array', raw: t.slice(1, -1) };
  if (/^\{[\s\S]*\}$/.test(t)) return { kind: 'object', raw: t.slice(1, -1) };
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return { kind: 'number', raw: t, parsed: Number(t) };
  if (/^(?:true|false)$/i.test(t)) return { kind: 'bool', raw: t, parsed: t.toLowerCase() === 'true' };
  if (/^(?:null|none|nil)$/i.test(t)) return { kind: 'null', raw: t };
  return { kind: 'bare', raw: t };
}

// Scan structured key/value pairs anywhere in normalized text. A pair is
// structured when the key is quoted, or it follows { , or line-start, or
// (flag keys only, historical behaviour) follows whitespace mid-prose.
const PAIR_RE = /(^|[{,\n]|\s)(?=["'`A-Za-z])(["'`]?)(successful|success|ok|approved|completed|passed|succeeded|is[_-]?[Ss]uccessful|is[_-]?[Ss]uccess|is[_-]?[Oo]k|all[_-]?[Pp]assed|is[_-]?[Pp]assed|all[_-]?ok|was[_-]?successful|is[_-]?completed|tests[_-]?passed|healthy|is[_-]?[Hh]ealthy|ready|is[_-]?[Rr]eady|available|is[_-]?[Aa]vailable|alive|is[_-]?[Aa]live|online|success[_-]?flag|successFlag|has[_-]?passed|hasPassed|all[_-]?succeeded|allSucceeded|job[_-]?failed|jobFailed|task[_-]?failed|taskFailed|error[_-]?flag|errorFlag|has[_-]?failure|hasFailure|failure[_-]?flag|is[_-]?failure|isFailure|was[_-]?failed|dead|down|offline|unavailable|is[_-]?down|isDown|is[_-]?offline|isOffline|is[_-]?unavailable|isUnavailable|service[_-]?down|serviceDown|has[_-]?crashed|hasCrashed|was[_-]?cancelled|wasCancelled|is[_-]?rejected|isRejected|is[_-]?aborted|isAborted|is[_-]?timed[_-]?out|isTimedOut|has[_-]?timed[_-]?out|hasTimedOut|is[_-]?expired|isExpired|expired|invalid|is[_-]?invalid|isInvalid|contains[_-]?error|containsError|error[_-]?present|errorPresent|num[_-]?failed[_-]?tests|failed[_-]?test[_-]?count|test[_-]?failures|failures[_-]?total|total[_-]?failure[_-]?count|error[_-]?events|exception[_-]?total|http[_-]?error[_-]?code|httpErrorCode|response[_-]?http[_-]?code|server[_-]?status[_-]?code|api[_-]?status[_-]?code|error[_-]?status[_-]?code|errorStatusCode|traceback|stack[_-]?trace|stackTrace|panic|fatal[_-]?error|fatalError|critical[_-]?error|criticalError|priority|is[_-]?dead|unhealthy|throttled|overloaded|quota[_-]?exhausted|rate[_-]?limited|unauthorized|forbidden|not[_-]?found|permission[_-]?denied|severity|log[_-]?level|level|error[_-]?total|failure[_-]?total|failed[_-]?total|errors[_-]?total|failures[_-]?count|count[_-]?failed|exit[_-]?status|process[_-]?exit[_-]?code|return[_-]?status|http[_-]?response[_-]?code|grpc[_-]?code|grpc[_-]?status|error[_-]?reason|failure[_-]?details?|faultstring|fault|did[_-]?fail|error[_-]?occurred|is[_-]?blocked|was[_-]?rejected|crashed|has[_-]?errored|is[_-]?denied|is[_-]?cancelled|has[_-]?[Ff]ailed|is[_-]?[Ff]ailed|errored|is[_-]?[Ee]rror|has[_-]?[Ee]rrors?|timed[_-]?[Oo]ut|aborted|fatal|failure|fail|denied|blocked|failed|cancelled|canceled|rejected|status[_-]?[Tt]ext|http[_-]?status[_-]?[Cc]ode|response[_-]?status[_-]?[Cc]ode|status[_-]?[Cc]ode|http[_-]?[Ss]tatus|http[_-]?[Cc]ode|response[_-]?[Cc]ode|ok[_-]?flag|okFlag|passed[_-]?flag|succeeded[_-]?flag|all[_-]?ok[_-]?flag|(?:job|task|run|execution|operation|overall|test|build|deploy)[_-]?success|killed|is[_-]?killed|isKilled|was[_-]?killed|oom[_-]?killed|timeout|failed[_-]?jobs|jobs[_-]?failed|tasks[_-]?failed|runs[_-]?failed|assertions[_-]?failed|failed[_-]?assertions|error[_-]?count[_-]?total|error[_-]?total[_-]?count|error[_-]?list|failed[_-]?items|signal|rc|retcode|success[_-]?bool|successBool|not[_-]?ok|notOk|unsuccessful|is[_-]?unsuccessful|not[_-]?successful|errors[_-]?found|errorsFound|steps[_-]?failed|stepsFailed|step[_-]?failures|error[_-]?code|errorCode|code|errno|everything[_-]?ok|checks[_-]?passed|tests[_-]?ok|build[_-]?ok|deploy[_-]?ok|is[_-]?online|connected|reachable|responding|operational|functional|working|valid|is[_-]?valid|accepted|resolved|responsive|verified|confirmed|failure[_-]?occurred|broken|is[_-]?crashed|unresponsive|any[_-]?failed|degraded|partial|incomplete|truncated|missing|corrupt|stale|all[_-]?good|allGood|service[_-]?up|serviceUp|in[_-]?service|inService|has[_-]?issues|hasIssues|issues[_-]?found|issuesFound|has[_-]?problems?|hasProblems?|outage|is[_-]?outage|malfunction(?:ing)?|total[_-]?error[_-]?count|fail[_-]?count|errored[_-]?count|exceptions[_-]?count|stacktrace|backtrace|error[_-]?message[_-]?text|failure[_-]?text|healthy[_-]?flag|pass[_-]?flag|okay|is[_-]?okay|went[_-]?down|wentDown|not[_-]?working|notWorking|nonfunctional|is[_-]?nonfunctional|passing|is[_-]?passing|isPassing|all[_-]?checks[_-]?passed|allChecksPassed|checks[_-]?ok|checksOk|is[_-]?green|isGreen|failing|is[_-]?failing|isFailing|tests[_-]?failing|erroring|is[_-]?erroring|has[_-]?crash|hasCrash|crash[_-]?count|timeout[_-]?count|rejected[_-]?count|broken[_-]?count|cancelled[_-]?count|dead[_-]?count|error[_-]?info|error[_-]?output|exception[_-]?text|failure[_-]?info|green|tests[_-]?green|build[_-]?green|ci[_-]?green|health[_-]?ok|status[_-]?ok|result[_-]?ok|all[_-]?clear|allClear|nominal|stable|is[_-]?stable|intact|serving|is[_-]?serving|live|is[_-]?live|in[_-]?order|hung|is[_-]?hung|frozen|is[_-]?frozen|unreachable|is[_-]?unreachable|disconnected|is[_-]?disconnected|halted|is[_-]?halted|in[_-]?error|has[_-]?fault|faulty|defective|inoperative|not[_-]?ready|not[_-]?ok|is[_-]?terminated|crash[_-]?loop|alerting|hung[_-]?count|frozen[_-]?count|unreachable[_-]?count|disconnected[_-]?count|halted[_-]?count|aborted[_-]?count|fault[_-]?count|defect[_-]?count|issue[_-]?count|issues[_-]?count|problem[_-]?count|problems[_-]?count|incident[_-]?count|outage[_-]?count|alarm[_-]?count|alert[_-]?count|crashes|timeouts|error[_-]?payload|error[_-]?body|error[_-]?data|exception[_-]?info|exception[_-]?output|failure[_-]?output|failure[_-]?payload|fault[_-]?message|fault[_-]?detail|error[_-]?report|crash[_-]?report|crash[_-]?info|crash[_-]?message|error[_-]?context|failure[_-]?context|done|finished|complete|build[_-]?passing|is[_-]?done|is[_-]?finished|is[_-]?complete|crashing|hanging|quota[_-]?exceeded|auth[_-]?failed|build[_-]?failed|test[_-]?failed|deploy[_-]?failed|login[_-]?failed|connection[_-]?failed|request[_-]?failed|operation[_-]?failed|execution[_-]?failed|run[_-]?failed|check[_-]?failed|verification[_-]?failed|validation[_-]?failed|is[_-]?crashing|is[_-]?hanging|has[_-]?disconnected|auth[_-]?failure|build[_-]?failure|access[_-]?denied|access[_-]?denied|crashing|hanging|auth[_-]?failed|build[_-]?failed|failed[_-]?requests|failed[_-]?operations|failed[_-]?calls|request[_-]?failures|connection[_-]?failures|auth[_-]?failures|build[_-]?failures|crash[_-]?reason|error[_-]?cause|failure[_-]?cause|disconnect[_-]?reason|pass|build[_-]?passed|tests[_-]?success|overall[_-]?ok|service[_-]?healthy|all[_-]?healthy|system[_-]?healthy|service[_-]?ok|api[_-]?ok|db[_-]?ok|endpoint[_-]?ok|all[_-]?operational|everything[_-]?passed|build[_-]?succeeded|deploy[_-]?succeeded|job[_-]?succeeded|checks[_-]?green|fully[_-]?operational|healthcheck[_-]?passed|probe[_-]?ok|cluster[_-]?healthy|database[_-]?healthy|auth[_-]?ok|sync[_-]?ok|backup[_-]?ok|migration[_-]?ok|all[_-]?done|errors[_-]?present|exception[_-]?occurred|system[_-]?down|service[_-]?failed|api[_-]?failed|endpoint[_-]?down|has[_-]?outage|database[_-]?down|connection[_-]?lost|network[_-]?down|server[_-]?down|errors[_-]?detected|fault[_-]?detected|anomaly[_-]?detected|incident[_-]?open|alert[_-]?firing|alarm[_-]?active|capacity[_-]?exceeded|deadline[_-]?exceeded|sla[_-]?breached|circuit[_-]?open|problems[_-]?found|failed[_-]?endpoints|down[_-]?count|outage[_-]?events|failed[_-]?probes|probe[_-]?failures|unhealthy[_-]?count|offline[_-]?count|hosts[_-]?down|services[_-]?down|alerts[_-]?firing|active[_-]?alerts|open[_-]?incidents|anomaly[_-]?count|issues[_-]?detected|sla[_-]?breaches|outage[_-]?reason|downtime[_-]?reason|error[_-]?summary|failure[_-]?summary|incident[_-]?summary|root[_-]?cause|outage[_-]?details|incident[_-]?details|alert[_-]?details|incident[_-]?report|sound|is[_-]?sound|pristine|optimal|is[_-]?optimal|robust|is[_-]?robust|flawless|unbroken|undamaged|error[_-]?free|fault[_-]?free|bug[_-]?free|issue[_-]?free|problem[_-]?free|no[_-]?errors|no[_-]?failures|no[_-]?issues|no[_-]?problems|ci[_-]?passing|checks[_-]?passing|tests[_-]?passing|all[_-]?tests[_-]?passed|test[_-]?passed|ci[_-]?passed|deploy[_-]?passed|check[_-]?passed|validated|is[_-]?validated|authenticated|is[_-]?authenticated|authorized|is[_-]?authorized|accessible|is[_-]?accessible|damaged|is[_-]?damaged|impaired|glitching|flaky|is[_-]?flaky|unstable|is[_-]?unstable|unreliable|is[_-]?unreliable|saturated|exhausted|depleted|memory[_-]?leak|oom|out[_-]?of[_-]?memory|segfault|segfaulted|panicked|terminated|revoked|is[_-]?revoked|locked[_-]?out|misbehaving|ci[_-]?failed|dropped[_-]?requests|rejected[_-]?requests|http[_-]?errors|server[_-]?errors|client[_-]?errors|login[_-]?failures|validation[_-]?errors|runtime[_-]?errors|unhandled[_-]?exceptions|uncaught[_-]?exceptions|panics|segfaults|oom[_-]?kills|connection[_-]?errors|network[_-]?errors|dns[_-]?errors|tls[_-]?errors|parse[_-]?errors|fault[_-]?reason|exception[_-]?detail|exception[_-]?details|crash[_-]?log|error[_-]?log|failure[_-]?log|exit[_-]?value|child[_-]?exit[_-]?code|command[_-]?exit[_-]?code|shell[_-]?exit[_-]?code|subprocess[_-]?returncode|process[_-]?returncode|dead[_-]?letters|system[_-]?ok|platform[_-]?ok|app[_-]?ok|site[_-]?ok|network[_-]?ok|storage[_-]?ok|queue[_-]?ok|gateway[_-]?ok|cache[_-]?ok|dns[_-]?ok|email[_-]?ok|payment[_-]?ok|login[_-]?ok|all[_-]?systems[_-]?ok|services[_-]?ok|endpoints[_-]?ok|hosts[_-]?ok|nodes[_-]?ok|pods[_-]?ok|suite[_-]?passed|pipeline[_-]?passed|task[_-]?succeeded|run[_-]?succeeded|sync[_-]?succeeded|backup[_-]?succeeded|migration[_-]?succeeded|release[_-]?ok|rollout[_-]?ok|e2e[_-]?passed|lint[_-]?passed|security[_-]?ok|sla[_-]?ok|quota[_-]?ok|circuit[_-]?closed|connection[_-]?ok|upstream[_-]?ok|services[_-]?healthy|endpoints[_-]?healthy|fully[_-]?healthy|everything[_-]?healthy|serving[_-]?traffic|accepting[_-]?requests|replication[_-]?ok|integrity[_-]?ok|checksum[_-]?ok|system[_-]?failed|platform[_-]?down|app[_-]?down|site[_-]?down|gateway[_-]?down|cache[_-]?down|queue[_-]?down|dns[_-]?failure|cert[_-]?expired|certificate[_-]?expired|token[_-]?expired|session[_-]?expired|license[_-]?expired|quota[_-]?hit|rate[_-]?limit[_-]?hit|compromised|breached|data[_-]?loss|integrity[_-]?failed|checksum[_-]?mismatch|auth[_-]?error|payment[_-]?failed|transaction[_-]?failed|delivery[_-]?failed|webhook[_-]?failed|sync[_-]?failed|backup[_-]?failed|migration[_-]?failed|rollback[_-]?required|deploy[_-]?error|runtime[_-]?error|disk[_-]?full|connection[_-]?error|connection[_-]?refused|upstream[_-]?down|dependency[_-]?down|service[_-]?unhealthy|api[_-]?down|db[_-]?down|partial[_-]?outage|total[_-]?outage|active[_-]?incident|critical[_-]?alert|intervention[_-]?required|escalated|restart[_-]?required|credentials[_-]?expired|failed[_-]?services|failed[_-]?hosts|failed[_-]?nodes|failed[_-]?pods|failed[_-]?containers|failed[_-]?logins|auth[_-]?errors|payment[_-]?failures|delivery[_-]?failures|webhook[_-]?failures|sync[_-]?failures|backup[_-]?failures|migration[_-]?failures|deploy[_-]?failures|pipeline[_-]?failures|api[_-]?errors|db[_-]?errors|stuck[_-]?jobs|crashed[_-]?workers|disk[_-]?errors|io[_-]?errors|security[_-]?incidents|breaches|critical[_-]?vulnerabilities|outage[_-]?message|incident[_-]?message|alert[_-]?message|failure[_-]?explanation|incident[_-]?cause|outage[_-]?cause|crash[_-]?cause|incident[_-]?reason|alert[_-]?reason|unhealthy[_-]?reason|down[_-]?reason|offline[_-]?reason|unavailable[_-]?reason|rejection[_-]?reason|cancellation[_-]?reason|termination[_-]?reason|timeout[_-]?reason|pipeline[_-]?ok|worker[_-]?ok|tls[_-]?ok|webhook[_-]?ok|cron[_-]?ok|queue[_-]?healthy|worker[_-]?healthy|storage[_-]?healthy|cache[_-]?healthy|all[_-]?services[_-]?up|tests[_-]?succeeded|pipeline[_-]?ready|worker[_-]?ready|queue[_-]?ready|service[_-]?ready|api[_-]?ready|db[_-]?ready|all[_-]?ready|fully[_-]?ready|production[_-]?ready|release[_-]?ready|pipeline[_-]?failed|release[_-]?failed|worker[_-]?crashed|queue[_-]?stuck|storage[_-]?full|memory[_-]?exceeded|cpu[_-]?exceeded|rate[_-]?limit[_-]?exceeded|quota[_-]?reached|budget[_-]?exceeded|dns[_-]?failed|tls[_-]?expired|queue[_-]?full|worker[_-]?down|storage[_-]?down|worker[_-]?crashes|queue[_-]?errors|storage[_-]?errors|sync[_-]?errors|dropped[_-]?messages|lost[_-]?messages|retry[_-]?exhausted|gateway[_-]?errors|upstream[_-]?errors|cache[_-]?errors|pipeline[_-]?error|worker[_-]?error|queue[_-]?error|storage[_-]?error|payment[_-]?error|webhook[_-]?error|sync[_-]?error|backup[_-]?error|migration[_-]?error|deploy[_-]?error|gateway[_-]?error|upstream[_-]?error|cache[_-]?error|dns[_-]?error|tls[_-]?error|deploy[_-]?error|runtime[_-]?error|upstream[_-]?error|memory[_-]?ok|cpu[_-]?ok|disk[_-]?ok|database[_-]?ok|network[_-]?healthy|db[_-]?healthy|api[_-]?healthy|gateway[_-]?healthy|dns[_-]?healthy|tls[_-]?healthy|email[_-]?healthy|payment[_-]?healthy|login[_-]?healthy|backup[_-]?healthy|sync[_-]?healthy|replication[_-]?healthy|cluster[_-]?ok|node[_-]?ok|host[_-]?ok|container[_-]?ok|pod[_-]?ok|process[_-]?ok|thread[_-]?ok|connection[_-]?healthy|upstream[_-]?healthy|dependency[_-]?ok|dependencies[_-]?ok|all[_-]?dependencies[_-]?ok|index[_-]?ok|search[_-]?ok|auth[_-]?healthy|session[_-]?ok|token[_-]?valid|signature[_-]?valid|certificate[_-]?valid|cert[_-]?valid|license[_-]?valid|config[_-]?ok|configuration[_-]?ok|environment[_-]?ok|runtime[_-]?ok|build[_-]?healthy|deploy[_-]?healthy|release[_-]?healthy|canary[_-]?ok|smoke[_-]?ok|e2e[_-]?ok|integration[_-]?ok|unit[_-]?ok|coverage[_-]?ok|performance[_-]?ok|latency[_-]?ok|throughput[_-]?ok|capacity[_-]?ok|resource[_-]?ok|resources[_-]?ok|quota[_-]?available|credits[_-]?available|balance[_-]?ok|funds[_-]?available|storage[_-]?available|memory[_-]?available|disk[_-]?available|cpu[_-]?available|all[_-]?checks[_-]?ok|every[_-]?check[_-]?passed|no[_-]?downtime|zero[_-]?downtime|fully[_-]?functional|fully[_-]?working|completely[_-]?healthy|totally[_-]?healthy|entirely[_-]?ok|memory[_-]?full|cpu[_-]?saturated|disk[_-]?error|database[_-]?error|network[_-]?error|latency[_-]?exceeded|connection[_-]?timeout|pool[_-]?exhausted|thread[_-]?pool[_-]?exhausted|file[_-]?not[_-]?found|service[_-]?unavailable|temporarily[_-]?unavailable|over[_-]?capacity|capacity[_-]?reached|limit[_-]?reached|limit[_-]?exceeded|threshold[_-]?exceeded|error[_-]?rate[_-]?high|high[_-]?error[_-]?rate|request[_-]?rejected|requests[_-]?rejected|access[_-]?forbidden|authentication[_-]?error|authorization[_-]?error|session[_-]?invalid|token[_-]?invalid|signature[_-]?invalid|certificate[_-]?invalid|cert[_-]?invalid|license[_-]?invalid|config[_-]?error|configuration[_-]?error|environment[_-]?error|runtime[_-]?failure|build[_-]?error|deploy[_-]?failure|release[_-]?failure|canary[_-]?failed|smoke[_-]?failed|e2e[_-]?failed|integration[_-]?failed|coverage[_-]?failed|index[_-]?corrupt|data[_-]?corrupt|data[_-]?corrupted|checksum[_-]?failed|integrity[_-]?error|replication[_-]?failed|cluster[_-]?down|node[_-]?down|host[_-]?down|container[_-]?down|pod[_-]?down|process[_-]?down|dependency[_-]?failed|dependencies[_-]?failed|upstream[_-]?failed|gateway[_-]?error|proxy[_-]?error|ssl[_-]?error|tls[_-]?failure|dns[_-]?error|email[_-]?failed|payment[_-]?error|login[_-]?error|backup[_-]?error|restore[_-]?failed|snapshot[_-]?failed|volume[_-]?full|inode[_-]?full|fd[_-]?exhausted|file[_-]?descriptors[_-]?exhausted|connection[_-]?pool[_-]?exhausted|db[_-]?connection[_-]?failed|database[_-]?unavailable|cache[_-]?unavailable|queue[_-]?unavailable|storage[_-]?unavailable|network[_-]?unavailable|api[_-]?unavailable|endpoint[_-]?unavailable|host[_-]?unavailable|node[_-]?unavailable|cluster[_-]?unavailable|maintenance[_-]?required|manual[_-]?intervention[_-]?required|human[_-]?intervention[_-]?required|attention[_-]?required|action[_-]?needed|needs[_-]?fix|requires[_-]?fix|requires[_-]?attention|critical[_-]?failure|major[_-]?failure|total[_-]?failure|complete[_-]?failure|system[_-]?error|platform[_-]?error|application[_-]?error|server[_-]?failure|client[_-]?error|internal[_-]?failure|external[_-]?failure|unknown[_-]?error|unexpected[_-]?error|unhandled[_-]?error|uncaught[_-]?error|database[_-]?errors|network[_-]?failures|connection[_-]?timeouts|request[_-]?timeouts|gateway[_-]?failures|proxy[_-]?errors|ssl[_-]?errors|email[_-]?errors|login[_-]?errors|payment[_-]?errors|backup[_-]?errors|restore[_-]?failures|snapshot[_-]?failures|replication[_-]?errors|cluster[_-]?errors|node[_-]?failures|host[_-]?failures|container[_-]?failures|pod[_-]?failures|process[_-]?failures|dependency[_-]?errors|upstream[_-]?failures|index[_-]?errors|search[_-]?errors|config[_-]?errors|configuration[_-]?errors|environment[_-]?errors|runtime[_-]?failures|build[_-]?errors|deploy[_-]?errors|release[_-]?failures|canary[_-]?failures|smoke[_-]?failures|e2e[_-]?failures|integration[_-]?failures|coverage[_-]?failures|checksum[_-]?failures|integrity[_-]?errors|certificate[_-]?errors|token[_-]?errors|session[_-]?errors|license[_-]?errors|quota[_-]?errors|rate[_-]?limit[_-]?errors|capacity[_-]?errors|memory[_-]?errors|cpu[_-]?errors|latency[_-]?errors|throughput[_-]?errors|resource[_-]?errors|volume[_-]?errors|inode[_-]?errors|fd[_-]?errors|pool[_-]?errors|thread[_-]?errors|socket[_-]?errors|protocol[_-]?errors|serialization[_-]?errors|deserialization[_-]?errors|encoding[_-]?errors|decoding[_-]?errors|compression[_-]?errors|encryption[_-]?errors|decryption[_-]?errors|signature[_-]?errors|checksum[_-]?mismatches|data[_-]?errors|record[_-]?errors|row[_-]?errors|query[_-]?errors|transaction[_-]?errors|commit[_-]?failures|rollback[_-]?failures|lock[_-]?errors|deadlocks|lock[_-]?timeouts|statement[_-]?timeouts|database[_-]?error[_-]?message|network[_-]?error[_-]?message|connection[_-]?error[_-]?message|gateway[_-]?error[_-]?message|proxy[_-]?error[_-]?message|ssl[_-]?error[_-]?message|email[_-]?error[_-]?message|login[_-]?error[_-]?message|payment[_-]?error[_-]?message|backup[_-]?error[_-]?message|restore[_-]?error[_-]?message|replication[_-]?error[_-]?message|cluster[_-]?error[_-]?message|node[_-]?error[_-]?message|host[_-]?error[_-]?message|dependency[_-]?error[_-]?message|upstream[_-]?error[_-]?message|index[_-]?error[_-]?message|config[_-]?error[_-]?message|runtime[_-]?error[_-]?message|build[_-]?error[_-]?message|deploy[_-]?error[_-]?message|release[_-]?error[_-]?message|canary[_-]?error[_-]?message|smoke[_-]?error[_-]?message|failure[_-]?explanation[_-]?text|incident[_-]?explanation|outage[_-]?explanation|crash[_-]?explanation|error[_-]?explanation|failure[_-]?narrative|incident[_-]?narrative|outage[_-]?narrative|[A-Za-z][\w-]*?[_-](?:status|state|outcome|result|verdict|phase)|[A-Za-z][\w-]*?(?:Status|State|Outcome|Result|Verdict|Phase)|health|conclusion|decision|overall|disposition|status|verdict|result|outcome|state|phase|error[_-]?[Cc]ount|failed[_-]?[Cc]ount|failure[_-]?[Cc]ount|failed[_-]?[Tt]ests|tests[_-]?failed|num[_-]?failed|num[_-]?failures|exception[_-]?[Cc]ount|errors[_-]?[Cc]ount|total[_-]?errors|total[_-]?failures|num[_-]?errors|total[_-]?failed|failed[_-]?checks|checks[_-]?failed|num[_-]?exceptions|failures|failure[_-]?reason|error[_-]?[Tt]ext|error[_-]?[Dd]etails?|error[_-]?[Mm]essage|error[_-]?[Tt]ype|error[_-]?description|error[_-]?msg|exception[_-]?message|exception[_-]?type|failure[_-]?message|errors|exceptions|error|exception|type|exit[_ -]?code|return[_-]?code|error[_-]?code|[A-Za-z][\w-]*?[_-](?:ok|healthy|ready|valid|available|passed|succeeded|success|successful|complete|completed|done|finished|alive|working|functional|responsive|accepted|resolved|approved|passing|stable|accessible|validated|confirmed|nominal|serving|intact|sound|okay|green|online|operational|connected|reachable|verified|authenticated|authorized|failed|failure|down|expired|invalid|unavailable|unhealthy|broken|crashed|rejected|denied|blocked|full|exhausted|exceeded|timeout|timed[_-]?out|stuck|corrupt|corrupted|offline|unreachable|disconnected|halted|killed|terminated|revoked|compromised|breached|cancelled|canceled|aborted|dead|outage|failing|hung|frozen|saturated|depleted|unresponsive|incomplete|truncated|missing|stale|damaged|unstable|flaky|overloaded|throttled|rate_limited|unauthorized|forbidden|not_found|errored|crash|panic|errors|failures|exceptions|crashes|timeouts|deadlocks|outages|incidents|alerts|issues|problems|error[_-]?message|error[_-]?text|error|exception|fault)|[A-Za-z][\w-]*?(?:Ok|Healthy|Ready|Valid|Available|Passed|Succeeded|Success|Successful|Complete|Completed|Done|Finished|Alive|Working|Functional|Responsive|Accepted|Resolved|Approved|Passing|Stable|Accessible|Validated|Confirmed|Nominal|Serving|Intact|Sound|Okay|Green|Online|Operational|Connected|Reachable|Verified|Authenticated|Authorized|Failed|Failure|Errors|Failures|Exceptions|Crashes|Timeouts|Deadlocks|Outages|Incidents|Alerts|Issues|Problems|Error|Exception|Fault|Down|Expired|Invalid|Unavailable|Unhealthy|Broken|Crashed|Rejected|Denied|Blocked|Full|Exhausted|Exceeded|Timeout|Stuck|Corrupt|Offline|Unreachable|Disconnected|Halted|Killed|Terminated|Revoked|Cancelled|Canceled|Aborted|Dead|Outage|Failing|Hung|Frozen|Saturated|Depleted|Unresponsive|Incomplete|Truncated|Missing|Stale|Damaged|Unstable|Flaky|Overloaded|Throttled|Unauthorized|Forbidden|Errored|Crash|Panic))\2\s*(?:=>|[:=])\s*("[^"\n]*"|'[^'\n]*'|\[[^\]\n]*\]|\{[^{}\n]*\}|-?\d+(?:\.\d+)?|true|false|null|(?!(?:successful|success|ok|approved|completed|passed|succeeded|is[_-]?[Ss]uccessful|is[_-]?[Ss]uccess|is[_-]?[Oo]k|all[_-]?[Pp]assed|is[_-]?[Pp]assed|all[_-]?ok|was[_-]?successful|is[_-]?completed|tests[_-]?passed|healthy|is[_-]?[Hh]ealthy|ready|is[_-]?[Rr]eady|available|is[_-]?[Aa]vailable|alive|is[_-]?[Aa]live|online|success[_-]?flag|successFlag|has[_-]?passed|hasPassed|all[_-]?succeeded|allSucceeded|job[_-]?failed|jobFailed|task[_-]?failed|taskFailed|error[_-]?flag|errorFlag|has[_-]?failure|hasFailure|failure[_-]?flag|is[_-]?failure|isFailure|was[_-]?failed|dead|down|offline|unavailable|is[_-]?down|isDown|is[_-]?offline|isOffline|is[_-]?unavailable|isUnavailable|service[_-]?down|serviceDown|has[_-]?crashed|hasCrashed|was[_-]?cancelled|wasCancelled|is[_-]?rejected|isRejected|is[_-]?aborted|isAborted|is[_-]?timed[_-]?out|isTimedOut|has[_-]?timed[_-]?out|hasTimedOut|is[_-]?expired|isExpired|expired|invalid|is[_-]?invalid|isInvalid|contains[_-]?error|containsError|error[_-]?present|errorPresent|num[_-]?failed[_-]?tests|failed[_-]?test[_-]?count|test[_-]?failures|failures[_-]?total|total[_-]?failure[_-]?count|error[_-]?events|exception[_-]?total|http[_-]?error[_-]?code|httpErrorCode|response[_-]?http[_-]?code|server[_-]?status[_-]?code|api[_-]?status[_-]?code|error[_-]?status[_-]?code|errorStatusCode|traceback|stack[_-]?trace|stackTrace|panic|fatal[_-]?error|fatalError|critical[_-]?error|criticalError|priority|is[_-]?dead|unhealthy|throttled|overloaded|quota[_-]?exhausted|rate[_-]?limited|unauthorized|forbidden|not[_-]?found|permission[_-]?denied|severity|log[_-]?level|level|error[_-]?total|failure[_-]?total|failed[_-]?total|errors[_-]?total|failures[_-]?count|count[_-]?failed|exit[_-]?status|process[_-]?exit[_-]?code|return[_-]?status|http[_-]?response[_-]?code|grpc[_-]?code|grpc[_-]?status|error[_-]?reason|failure[_-]?details?|faultstring|fault|did[_-]?fail|error[_-]?occurred|is[_-]?blocked|was[_-]?rejected|crashed|has[_-]?errored|is[_-]?denied|is[_-]?cancelled|has[_-]?[Ff]ailed|is[_-]?[Ff]ailed|errored|is[_-]?[Ee]rror|has[_-]?[Ee]rrors?|timed[_-]?[Oo]ut|aborted|fatal|failure|fail|denied|blocked|failed|cancelled|canceled|rejected|status[_-]?[Tt]ext|http[_-]?status[_-]?[Cc]ode|response[_-]?status[_-]?[Cc]ode|status[_-]?[Cc]ode|http[_-]?[Ss]tatus|http[_-]?[Cc]ode|response[_-]?[Cc]ode|ok[_-]?flag|okFlag|passed[_-]?flag|succeeded[_-]?flag|all[_-]?ok[_-]?flag|(?:job|task|run|execution|operation|overall|test|build|deploy)[_-]?success|killed|is[_-]?killed|isKilled|was[_-]?killed|oom[_-]?killed|timeout|failed[_-]?jobs|jobs[_-]?failed|tasks[_-]?failed|runs[_-]?failed|assertions[_-]?failed|failed[_-]?assertions|error[_-]?count[_-]?total|error[_-]?total[_-]?count|error[_-]?list|failed[_-]?items|signal|rc|errno|everything[_-]?ok|checks[_-]?passed|tests[_-]?ok|build[_-]?ok|deploy[_-]?ok|is[_-]?online|connected|reachable|responding|operational|functional|working|valid|is[_-]?valid|accepted|resolved|responsive|verified|confirmed|failure[_-]?occurred|broken|is[_-]?crashed|unresponsive|any[_-]?failed|degraded|partial|incomplete|truncated|missing|corrupt|stale|all[_-]?good|allGood|service[_-]?up|serviceUp|in[_-]?service|inService|has[_-]?issues|hasIssues|issues[_-]?found|issuesFound|has[_-]?problems?|hasProblems?|outage|is[_-]?outage|malfunction(?:ing)?|total[_-]?error[_-]?count|fail[_-]?count|errored[_-]?count|exceptions[_-]?count|stacktrace|backtrace|error[_-]?message[_-]?text|failure[_-]?text|healthy[_-]?flag|pass[_-]?flag|okay|is[_-]?okay|went[_-]?down|wentDown|not[_-]?working|notWorking|nonfunctional|is[_-]?nonfunctional|passing|is[_-]?passing|isPassing|all[_-]?checks[_-]?passed|allChecksPassed|checks[_-]?ok|checksOk|is[_-]?green|isGreen|failing|is[_-]?failing|isFailing|tests[_-]?failing|erroring|is[_-]?erroring|has[_-]?crash|hasCrash|crash[_-]?count|timeout[_-]?count|rejected[_-]?count|broken[_-]?count|cancelled[_-]?count|dead[_-]?count|error[_-]?info|error[_-]?output|exception[_-]?text|failure[_-]?info|green|tests[_-]?green|build[_-]?green|ci[_-]?green|health[_-]?ok|status[_-]?ok|result[_-]?ok|all[_-]?clear|allClear|nominal|stable|is[_-]?stable|intact|serving|is[_-]?serving|live|is[_-]?live|in[_-]?order|hung|is[_-]?hung|frozen|is[_-]?frozen|unreachable|is[_-]?unreachable|disconnected|is[_-]?disconnected|halted|is[_-]?halted|in[_-]?error|has[_-]?fault|faulty|defective|inoperative|not[_-]?ready|not[_-]?ok|is[_-]?terminated|crash[_-]?loop|alerting|hung[_-]?count|frozen[_-]?count|unreachable[_-]?count|disconnected[_-]?count|halted[_-]?count|aborted[_-]?count|fault[_-]?count|defect[_-]?count|issue[_-]?count|issues[_-]?count|problem[_-]?count|problems[_-]?count|incident[_-]?count|outage[_-]?count|alarm[_-]?count|alert[_-]?count|crashes|timeouts|error[_-]?payload|error[_-]?body|error[_-]?data|exception[_-]?info|exception[_-]?output|failure[_-]?output|failure[_-]?payload|fault[_-]?message|fault[_-]?detail|error[_-]?report|crash[_-]?report|crash[_-]?info|crash[_-]?message|error[_-]?context|failure[_-]?context|done|finished|complete|build[_-]?passing|is[_-]?done|is[_-]?finished|is[_-]?complete|crashing|hanging|quota[_-]?exceeded|auth[_-]?failed|build[_-]?failed|test[_-]?failed|deploy[_-]?failed|login[_-]?failed|connection[_-]?failed|request[_-]?failed|operation[_-]?failed|execution[_-]?failed|run[_-]?failed|check[_-]?failed|verification[_-]?failed|validation[_-]?failed|is[_-]?crashing|is[_-]?hanging|has[_-]?disconnected|auth[_-]?failure|build[_-]?failure|access[_-]?denied|access[_-]?denied|crashing|hanging|auth[_-]?failed|build[_-]?failed|failed[_-]?requests|failed[_-]?operations|failed[_-]?calls|request[_-]?failures|connection[_-]?failures|auth[_-]?failures|build[_-]?failures|crash[_-]?reason|error[_-]?cause|failure[_-]?cause|disconnect[_-]?reason|pass|build[_-]?passed|tests[_-]?success|overall[_-]?ok|service[_-]?healthy|all[_-]?healthy|system[_-]?healthy|service[_-]?ok|api[_-]?ok|db[_-]?ok|endpoint[_-]?ok|all[_-]?operational|everything[_-]?passed|build[_-]?succeeded|deploy[_-]?succeeded|job[_-]?succeeded|checks[_-]?green|fully[_-]?operational|healthcheck[_-]?passed|probe[_-]?ok|cluster[_-]?healthy|database[_-]?healthy|auth[_-]?ok|sync[_-]?ok|backup[_-]?ok|migration[_-]?ok|all[_-]?done|errors[_-]?present|exception[_-]?occurred|system[_-]?down|service[_-]?failed|api[_-]?failed|endpoint[_-]?down|has[_-]?outage|database[_-]?down|connection[_-]?lost|network[_-]?down|server[_-]?down|errors[_-]?detected|fault[_-]?detected|anomaly[_-]?detected|incident[_-]?open|alert[_-]?firing|alarm[_-]?active|capacity[_-]?exceeded|deadline[_-]?exceeded|sla[_-]?breached|circuit[_-]?open|problems[_-]?found|failed[_-]?endpoints|down[_-]?count|outage[_-]?events|failed[_-]?probes|probe[_-]?failures|unhealthy[_-]?count|offline[_-]?count|hosts[_-]?down|services[_-]?down|alerts[_-]?firing|active[_-]?alerts|open[_-]?incidents|anomaly[_-]?count|issues[_-]?detected|sla[_-]?breaches|outage[_-]?reason|downtime[_-]?reason|error[_-]?summary|failure[_-]?summary|incident[_-]?summary|root[_-]?cause|outage[_-]?details|incident[_-]?details|alert[_-]?details|incident[_-]?report|sound|is[_-]?sound|pristine|optimal|is[_-]?optimal|robust|is[_-]?robust|flawless|unbroken|undamaged|error[_-]?free|fault[_-]?free|bug[_-]?free|issue[_-]?free|problem[_-]?free|no[_-]?errors|no[_-]?failures|no[_-]?issues|no[_-]?problems|ci[_-]?passing|checks[_-]?passing|tests[_-]?passing|all[_-]?tests[_-]?passed|test[_-]?passed|ci[_-]?passed|deploy[_-]?passed|check[_-]?passed|validated|is[_-]?validated|authenticated|is[_-]?authenticated|authorized|is[_-]?authorized|accessible|is[_-]?accessible|damaged|is[_-]?damaged|impaired|glitching|flaky|is[_-]?flaky|unstable|is[_-]?unstable|unreliable|is[_-]?unreliable|saturated|exhausted|depleted|memory[_-]?leak|oom|out[_-]?of[_-]?memory|segfault|segfaulted|panicked|terminated|revoked|is[_-]?revoked|locked[_-]?out|misbehaving|ci[_-]?failed|dropped[_-]?requests|rejected[_-]?requests|http[_-]?errors|server[_-]?errors|client[_-]?errors|login[_-]?failures|validation[_-]?errors|runtime[_-]?errors|unhandled[_-]?exceptions|uncaught[_-]?exceptions|panics|segfaults|oom[_-]?kills|connection[_-]?errors|network[_-]?errors|dns[_-]?errors|tls[_-]?errors|parse[_-]?errors|fault[_-]?reason|exception[_-]?detail|exception[_-]?details|crash[_-]?log|error[_-]?log|failure[_-]?log|exit[_-]?value|child[_-]?exit[_-]?code|command[_-]?exit[_-]?code|shell[_-]?exit[_-]?code|subprocess[_-]?returncode|process[_-]?returncode|dead[_-]?letters|system[_-]?ok|platform[_-]?ok|app[_-]?ok|site[_-]?ok|network[_-]?ok|storage[_-]?ok|queue[_-]?ok|gateway[_-]?ok|cache[_-]?ok|dns[_-]?ok|email[_-]?ok|payment[_-]?ok|login[_-]?ok|all[_-]?systems[_-]?ok|services[_-]?ok|endpoints[_-]?ok|hosts[_-]?ok|nodes[_-]?ok|pods[_-]?ok|suite[_-]?passed|pipeline[_-]?passed|task[_-]?succeeded|run[_-]?succeeded|sync[_-]?succeeded|backup[_-]?succeeded|migration[_-]?succeeded|release[_-]?ok|rollout[_-]?ok|e2e[_-]?passed|lint[_-]?passed|security[_-]?ok|sla[_-]?ok|quota[_-]?ok|circuit[_-]?closed|connection[_-]?ok|upstream[_-]?ok|services[_-]?healthy|endpoints[_-]?healthy|fully[_-]?healthy|everything[_-]?healthy|serving[_-]?traffic|accepting[_-]?requests|replication[_-]?ok|integrity[_-]?ok|checksum[_-]?ok|system[_-]?failed|platform[_-]?down|app[_-]?down|site[_-]?down|gateway[_-]?down|cache[_-]?down|queue[_-]?down|dns[_-]?failure|cert[_-]?expired|certificate[_-]?expired|token[_-]?expired|session[_-]?expired|license[_-]?expired|quota[_-]?hit|rate[_-]?limit[_-]?hit|compromised|breached|data[_-]?loss|integrity[_-]?failed|checksum[_-]?mismatch|auth[_-]?error|payment[_-]?failed|transaction[_-]?failed|delivery[_-]?failed|webhook[_-]?failed|sync[_-]?failed|backup[_-]?failed|migration[_-]?failed|rollback[_-]?required|deploy[_-]?error|runtime[_-]?error|disk[_-]?full|connection[_-]?error|connection[_-]?refused|upstream[_-]?down|dependency[_-]?down|service[_-]?unhealthy|api[_-]?down|db[_-]?down|partial[_-]?outage|total[_-]?outage|active[_-]?incident|critical[_-]?alert|intervention[_-]?required|escalated|restart[_-]?required|credentials[_-]?expired|failed[_-]?services|failed[_-]?hosts|failed[_-]?nodes|failed[_-]?pods|failed[_-]?containers|failed[_-]?logins|auth[_-]?errors|payment[_-]?failures|delivery[_-]?failures|webhook[_-]?failures|sync[_-]?failures|backup[_-]?failures|migration[_-]?failures|deploy[_-]?failures|pipeline[_-]?failures|api[_-]?errors|db[_-]?errors|stuck[_-]?jobs|crashed[_-]?workers|disk[_-]?errors|io[_-]?errors|security[_-]?incidents|breaches|critical[_-]?vulnerabilities|outage[_-]?message|incident[_-]?message|alert[_-]?message|failure[_-]?explanation|incident[_-]?cause|outage[_-]?cause|crash[_-]?cause|incident[_-]?reason|alert[_-]?reason|unhealthy[_-]?reason|down[_-]?reason|offline[_-]?reason|unavailable[_-]?reason|rejection[_-]?reason|cancellation[_-]?reason|termination[_-]?reason|timeout[_-]?reason|pipeline[_-]?ok|worker[_-]?ok|tls[_-]?ok|webhook[_-]?ok|cron[_-]?ok|queue[_-]?healthy|worker[_-]?healthy|storage[_-]?healthy|cache[_-]?healthy|all[_-]?services[_-]?up|tests[_-]?succeeded|pipeline[_-]?ready|worker[_-]?ready|queue[_-]?ready|service[_-]?ready|api[_-]?ready|db[_-]?ready|all[_-]?ready|fully[_-]?ready|production[_-]?ready|release[_-]?ready|pipeline[_-]?failed|release[_-]?failed|worker[_-]?crashed|queue[_-]?stuck|storage[_-]?full|memory[_-]?exceeded|cpu[_-]?exceeded|rate[_-]?limit[_-]?exceeded|quota[_-]?reached|budget[_-]?exceeded|dns[_-]?failed|tls[_-]?expired|queue[_-]?full|worker[_-]?down|storage[_-]?down|worker[_-]?crashes|queue[_-]?errors|storage[_-]?errors|sync[_-]?errors|dropped[_-]?messages|lost[_-]?messages|retry[_-]?exhausted|gateway[_-]?errors|upstream[_-]?errors|cache[_-]?errors|pipeline[_-]?error|worker[_-]?error|queue[_-]?error|storage[_-]?error|payment[_-]?error|webhook[_-]?error|sync[_-]?error|backup[_-]?error|migration[_-]?error|deploy[_-]?error|gateway[_-]?error|upstream[_-]?error|cache[_-]?error|dns[_-]?error|tls[_-]?error|deploy[_-]?error|runtime[_-]?error|upstream[_-]?error|memory[_-]?ok|cpu[_-]?ok|disk[_-]?ok|database[_-]?ok|network[_-]?healthy|db[_-]?healthy|api[_-]?healthy|gateway[_-]?healthy|dns[_-]?healthy|tls[_-]?healthy|email[_-]?healthy|payment[_-]?healthy|login[_-]?healthy|backup[_-]?healthy|sync[_-]?healthy|replication[_-]?healthy|cluster[_-]?ok|node[_-]?ok|host[_-]?ok|container[_-]?ok|pod[_-]?ok|process[_-]?ok|thread[_-]?ok|connection[_-]?healthy|upstream[_-]?healthy|dependency[_-]?ok|dependencies[_-]?ok|all[_-]?dependencies[_-]?ok|index[_-]?ok|search[_-]?ok|auth[_-]?healthy|session[_-]?ok|token[_-]?valid|signature[_-]?valid|certificate[_-]?valid|cert[_-]?valid|license[_-]?valid|config[_-]?ok|configuration[_-]?ok|environment[_-]?ok|runtime[_-]?ok|build[_-]?healthy|deploy[_-]?healthy|release[_-]?healthy|canary[_-]?ok|smoke[_-]?ok|e2e[_-]?ok|integration[_-]?ok|unit[_-]?ok|coverage[_-]?ok|performance[_-]?ok|latency[_-]?ok|throughput[_-]?ok|capacity[_-]?ok|resource[_-]?ok|resources[_-]?ok|quota[_-]?available|credits[_-]?available|balance[_-]?ok|funds[_-]?available|storage[_-]?available|memory[_-]?available|disk[_-]?available|cpu[_-]?available|all[_-]?checks[_-]?ok|every[_-]?check[_-]?passed|no[_-]?downtime|zero[_-]?downtime|fully[_-]?functional|fully[_-]?working|completely[_-]?healthy|totally[_-]?healthy|entirely[_-]?ok|memory[_-]?full|cpu[_-]?saturated|disk[_-]?error|database[_-]?error|network[_-]?error|latency[_-]?exceeded|connection[_-]?timeout|pool[_-]?exhausted|thread[_-]?pool[_-]?exhausted|file[_-]?not[_-]?found|service[_-]?unavailable|temporarily[_-]?unavailable|over[_-]?capacity|capacity[_-]?reached|limit[_-]?reached|limit[_-]?exceeded|threshold[_-]?exceeded|error[_-]?rate[_-]?high|high[_-]?error[_-]?rate|request[_-]?rejected|requests[_-]?rejected|access[_-]?forbidden|authentication[_-]?error|authorization[_-]?error|session[_-]?invalid|token[_-]?invalid|signature[_-]?invalid|certificate[_-]?invalid|cert[_-]?invalid|license[_-]?invalid|config[_-]?error|configuration[_-]?error|environment[_-]?error|runtime[_-]?failure|build[_-]?error|deploy[_-]?failure|release[_-]?failure|canary[_-]?failed|smoke[_-]?failed|e2e[_-]?failed|integration[_-]?failed|coverage[_-]?failed|index[_-]?corrupt|data[_-]?corrupt|data[_-]?corrupted|checksum[_-]?failed|integrity[_-]?error|replication[_-]?failed|cluster[_-]?down|node[_-]?down|host[_-]?down|container[_-]?down|pod[_-]?down|process[_-]?down|dependency[_-]?failed|dependencies[_-]?failed|upstream[_-]?failed|gateway[_-]?error|proxy[_-]?error|ssl[_-]?error|tls[_-]?failure|dns[_-]?error|email[_-]?failed|payment[_-]?error|login[_-]?error|backup[_-]?error|restore[_-]?failed|snapshot[_-]?failed|volume[_-]?full|inode[_-]?full|fd[_-]?exhausted|file[_-]?descriptors[_-]?exhausted|connection[_-]?pool[_-]?exhausted|db[_-]?connection[_-]?failed|database[_-]?unavailable|cache[_-]?unavailable|queue[_-]?unavailable|storage[_-]?unavailable|network[_-]?unavailable|api[_-]?unavailable|endpoint[_-]?unavailable|host[_-]?unavailable|node[_-]?unavailable|cluster[_-]?unavailable|maintenance[_-]?required|manual[_-]?intervention[_-]?required|human[_-]?intervention[_-]?required|attention[_-]?required|action[_-]?needed|needs[_-]?fix|requires[_-]?fix|requires[_-]?attention|critical[_-]?failure|major[_-]?failure|total[_-]?failure|complete[_-]?failure|system[_-]?error|platform[_-]?error|application[_-]?error|server[_-]?failure|client[_-]?error|internal[_-]?failure|external[_-]?failure|unknown[_-]?error|unexpected[_-]?error|unhandled[_-]?error|uncaught[_-]?error|database[_-]?errors|network[_-]?failures|connection[_-]?timeouts|request[_-]?timeouts|gateway[_-]?failures|proxy[_-]?errors|ssl[_-]?errors|email[_-]?errors|login[_-]?errors|payment[_-]?errors|backup[_-]?errors|restore[_-]?failures|snapshot[_-]?failures|replication[_-]?errors|cluster[_-]?errors|node[_-]?failures|host[_-]?failures|container[_-]?failures|pod[_-]?failures|process[_-]?failures|dependency[_-]?errors|upstream[_-]?failures|index[_-]?errors|search[_-]?errors|config[_-]?errors|configuration[_-]?errors|environment[_-]?errors|runtime[_-]?failures|build[_-]?errors|deploy[_-]?errors|release[_-]?failures|canary[_-]?failures|smoke[_-]?failures|e2e[_-]?failures|integration[_-]?failures|coverage[_-]?failures|checksum[_-]?failures|integrity[_-]?errors|certificate[_-]?errors|token[_-]?errors|session[_-]?errors|license[_-]?errors|quota[_-]?errors|rate[_-]?limit[_-]?errors|capacity[_-]?errors|memory[_-]?errors|cpu[_-]?errors|latency[_-]?errors|throughput[_-]?errors|resource[_-]?errors|volume[_-]?errors|inode[_-]?errors|fd[_-]?errors|pool[_-]?errors|thread[_-]?errors|socket[_-]?errors|protocol[_-]?errors|serialization[_-]?errors|deserialization[_-]?errors|encoding[_-]?errors|decoding[_-]?errors|compression[_-]?errors|encryption[_-]?errors|decryption[_-]?errors|signature[_-]?errors|checksum[_-]?mismatches|data[_-]?errors|record[_-]?errors|row[_-]?errors|query[_-]?errors|transaction[_-]?errors|commit[_-]?failures|rollback[_-]?failures|lock[_-]?errors|deadlocks|lock[_-]?timeouts|statement[_-]?timeouts|database[_-]?error[_-]?message|network[_-]?error[_-]?message|connection[_-]?error[_-]?message|gateway[_-]?error[_-]?message|proxy[_-]?error[_-]?message|ssl[_-]?error[_-]?message|email[_-]?error[_-]?message|login[_-]?error[_-]?message|payment[_-]?error[_-]?message|backup[_-]?error[_-]?message|restore[_-]?error[_-]?message|replication[_-]?error[_-]?message|cluster[_-]?error[_-]?message|node[_-]?error[_-]?message|host[_-]?error[_-]?message|dependency[_-]?error[_-]?message|upstream[_-]?error[_-]?message|index[_-]?error[_-]?message|config[_-]?error[_-]?message|runtime[_-]?error[_-]?message|build[_-]?error[_-]?message|deploy[_-]?error[_-]?message|release[_-]?error[_-]?message|canary[_-]?error[_-]?message|smoke[_-]?error[_-]?message|failure[_-]?explanation[_-]?text|incident[_-]?explanation|outage[_-]?explanation|crash[_-]?explanation|error[_-]?explanation|failure[_-]?narrative|incident[_-]?narrative|outage[_-]?narrative|[A-Za-z][\w-]*?[_-](?:status|state|outcome|result|verdict|phase)|[A-Za-z][\w-]*?(?:Status|State|Outcome|Result|Verdict|Phase)|health|conclusion|decision|overall|disposition|status|verdict|result|outcome|state|phase|error[_-]?[Cc]ount|failed[_-]?[Cc]ount|failure[_-]?[Cc]ount|failed[_-]?[Tt]ests|tests[_-]?failed|num[_-]?failed|num[_-]?failures|exception[_-]?[Cc]ount|errors[_-]?[Cc]ount|total[_-]?errors|total[_-]?failures|num[_-]?errors|total[_-]?failed|failed[_-]?checks|checks[_-]?failed|num[_-]?exceptions|failures|failure[_-]?reason|error[_-]?[Tt]ext|error[_-]?[Dd]etails?|error[_-]?[Mm]essage|error[_-]?[Tt]ype|error[_-]?description|error[_-]?msg|exception[_-]?message|exception[_-]?type|failure[_-]?message|errors|exceptions|error|exception|type|exit[_ -]?code|return[_-]?code|error[_-]?code|[A-Za-z][\w-]*?[_-](?:ok|healthy|ready|valid|available|passed|succeeded|success|successful|complete|completed|done|finished|alive|working|functional|responsive|accepted|resolved|approved|passing|stable|accessible|validated|confirmed|nominal|serving|intact|sound|okay|green|online|operational|connected|reachable|verified|authenticated|authorized|failed|failure|down|expired|invalid|unavailable|unhealthy|broken|crashed|rejected|denied|blocked|full|exhausted|exceeded|timeout|timed[_-]?out|stuck|corrupt|corrupted|offline|unreachable|disconnected|halted|killed|terminated|revoked|compromised|breached|cancelled|canceled|aborted|dead|outage|failing|hung|frozen|saturated|depleted|unresponsive|incomplete|truncated|missing|stale|damaged|unstable|flaky|overloaded|throttled|rate_limited|unauthorized|forbidden|not_found|errored|crash|panic|errors|failures|exceptions|crashes|timeouts|deadlocks|outages|incidents|alerts|issues|problems|error[_-]?message|error[_-]?text|error|exception|fault)|[A-Za-z][\w-]*?(?:Ok|Healthy|Ready|Valid|Available|Passed|Succeeded|Success|Successful|Complete|Completed|Done|Finished|Alive|Working|Functional|Responsive|Accepted|Resolved|Approved|Passing|Stable|Accessible|Validated|Confirmed|Nominal|Serving|Intact|Sound|Okay|Green|Online|Operational|Connected|Reachable|Verified|Authenticated|Authorized|Failed|Failure|Errors|Failures|Exceptions|Crashes|Timeouts|Deadlocks|Outages|Incidents|Alerts|Issues|Problems|Error|Exception|Fault|Down|Expired|Invalid|Unavailable|Unhealthy|Broken|Crashed|Rejected|Denied|Blocked|Full|Exhausted|Exceeded|Timeout|Stuck|Corrupt|Offline|Unreachable|Disconnected|Halted|Killed|Terminated|Revoked|Cancelled|Canceled|Aborted|Dead|Outage|Failing|Hung|Frozen|Saturated|Depleted|Unresponsive|Incomplete|Truncated|Missing|Stale|Damaged|Unstable|Flaky|Overloaded|Throttled|Unauthorized|Forbidden|Errored|Crash|Panic))\s*(?:=>|[:=]))[A-Za-z_][\w-]*)/gim;

function scanPairs(normalized, depth = 0) { // trackr4 depth: stringified envelopes
  if (!normalized.includes(':') && !normalized.includes('=')) return null;
  PAIR_RE.lastIndex = 0;
  let m;
  while ((m = PAIR_RE.exec(normalized)) !== null) {
    const [, prefix, quote, key, token] = m;
    const k = normalizeVerdictKey(key); // expand-2225 alternating-case keys
    // Strong = quoted key, brace/comma-adjacent, or line-anchored label
    // (only whitespace before it on its line). Weak = mid-prose flag key
    // or uppercase verdict label.
    const linePrefix = normalized.slice(normalized.lastIndexOf('\n', m.index - 1) + 1, m.index);
    const strong = quote !== '' || prefix === '{' || prefix === ',' || prefix === '\n' || prefix === ''
      || /^\s*$/.test(linePrefix);
    const structured = strong
      || FLAG_KEYS.has(k) || INVERTED_FLAG_KEYS.has(k)
      || /_(?:ok|healthy|ready|valid|available|passed|succeeded|success|successful|complete|completed|done|finished|alive|working|functional|responsive|accepted|resolved|approved|passing|stable|accessible|validated|confirmed|nominal|serving|intact|sound|okay|green|online|operational|connected|reachable|verified|authenticated|authorized|failed|failure|down|expired|invalid|unavailable|unhealthy|broken|crashed|rejected|denied|blocked|full|exhausted|exceeded|timeout|timed_out|stuck|corrupt|corrupted|offline|unreachable|disconnected|halted|killed|terminated|revoked|compromised|breached|cancelled|canceled|aborted|dead|outage|failing|hung|frozen|saturated|depleted|unresponsive|incomplete|truncated|missing|stale|damaged|unstable|flaky|overloaded|throttled|rate_limited|unauthorized|forbidden|not_found|errored|crash|panic|errors|failures|exceptions|crashes|timeouts|deadlocks|outages|incidents|alerts|issues|problems|error|error_message|error_text|error_detail|error_details|error_description|exception_message|exception|fault)$/.test(k) // round14/14d generic suffix
      || (VERDICT_KEYS.has(k) && key === key.toUpperCase()); // VERDICT: DENIED mid-prose
    if (!structured) continue;
    // Bareword error values are code identifiers (error: err.message),
    // not provider envelopes — except known failure barewords (F5:
    // error: timeout), which are verdicts and exempt from the prose guard.
    const isErrorBareword = k === 'error' && ERROR_BAREWORDS.has(token.toLowerCase());
    if (k === 'error' && !isErrorBareword && /^[A-Za-z_]/.test(token) && !/^(?:true|false|null)$/i.test(token)) continue;
    // F4: "success: false alarms were eliminated" is prose, not a
    // verdict — but only weak (mid-prose) pairs or noun-phrase
    // continuations get that exemption. A line-anchored/structured
    // verdict followed by explanation ("success: false because ...",
    // "status: blocked by quota") always counts.
    if (!isErrorBareword && /^[A-Za-z_]/.test(token) && token !== token.toUpperCase()) {
      const continuation = /^\s+([a-z][a-z-]*)/.exec(normalized.slice(PAIR_RE.lastIndex));
      if (continuation && (!strong || PROSE_NOUN_CONTINUATIONS.has(continuation[1]))) continue;
    }
    // Round3: bareword type/exception/error_message with a lowercase
    // prose continuation is documentation ("type: error handling is
    // robust", "exception: ValueError handling is covered"), not an
    // envelope. Quoted/anchored-alone forms still count.
    // Track-B round3: weak numeric status with prose continuation is
    // documentation ("status: 500 handling is robust"), not envelope.
    if (k === 'status' && /^\d+$/.test(token)) {
      const cont = /^\s+([a-z][a-z-]*)/.exec(normalized.slice(PAIR_RE.lastIndex));
      if (cont && (!strong || ['handling', 'coverage', 'responses', 'cases', 'scenarios'].includes(cont[1]))) continue;
    }
    if (['type', 'exception', 'error_message', 'error_type', 'exception_type', 'error_text', 'error_detail', 'error_details', 'error_description', 'error_msg', 'exception_message', 'failure_message', 'failure_reason', 'severity', 'level', 'log_level', 'error_reason', 'failure_detail', 'failure_details', 'faultstring', 'traceback', 'stack_trace', 'panic', 'fatal_error', 'critical_error', 'priority', 'stacktrace', 'backtrace', 'error_message_text', 'failure_text', 'error_info', 'error_output', 'exception_text', 'failure_info', 'error_payload', 'error_body', 'error_data', 'exception_info', 'exception_output', 'failure_output', 'failure_payload', 'fault_message', 'fault_detail', 'error_report', 'crash_report', 'crash_info', 'crash_message', 'error_context', 'failure_context', 'crash_reason', 'error_cause', 'failure_cause', 'disconnect_reason', 'outage_reason', 'downtime_reason', 'error_summary', 'failure_summary', 'incident_summary', 'root_cause', 'outage_details', 'incident_details', 'alert_details', 'incident_report', 'fault_reason', 'exception_detail', 'exception_details', 'crash_log', 'error_log', 'failure_log', 'outage_message', 'incident_message', 'alert_message', 'failure_explanation', 'incident_cause', 'outage_cause', 'crash_cause', 'incident_reason', 'alert_reason', 'unhealthy_reason', 'down_reason', 'offline_reason', 'unavailable_reason', 'rejection_reason', 'cancellation_reason', 'termination_reason', 'timeout_reason'].includes(k) && /^[A-Za-z_]/.test(token)) {
      const cont = /^\s+([a-z][a-z-]*)/.exec(normalized.slice(PAIR_RE.lastIndex));
      if (cont) continue;
    }
    // Round6: success: null handling... is prose; structured null counts.
    if (/^null$/i.test(token) && /^[ \t]+[a-z][a-z-]*/.test(normalized.slice(PAIR_RE.lastIndex))) continue;
    const reason = verdictFor(k, parseScalarToken(token));
    if (reason) return reason;
    // Trackr4: a string value that itself carries a structured
    // envelope ({"result":"{\"success\":false}"}) must not launder
    // the inner verdict behind the outer string token.
    // Expand-next root fix (shape-dependence): the same laundering
    // happened for OBJECT/ARRAY values under a verdict key —
    // `Result: {"success": false}` / `Status: [{"ok": false}]`
    // matched key=result/status with the whole envelope as its token,
    // verdictFor() saw a non-scalar and returned null, and PAIR_RE
    // resumed AFTER the envelope, so the inner pair was never scanned
    // (while `x {"success": false}` was caught). Recurse into
    // object/array tokens exactly like stringified envelopes, so the
    // label in front of an envelope cannot change the verdict.
    if (depth < 3 && token.includes(':')
      && (/^"[^"\n]*"$/.test(token) || /^\{[\s\S]*\}$/.test(token) || /^\[[\s\S]*\]$/.test(token))) {
      const saved = PAIR_RE.lastIndex;
      const inner = scanPairs(token.slice(1, -1), depth + 1);
      PAIR_RE.lastIndex = saved;
      if (inner) return inner;
    }
  }
  return null;
}

// Tolerant whole-output parse: JSON, single-quoted / unquoted-key /
// `=`-separated object literals, bare scalars. Recursive verdict check.
function tolerantParse(text) {
  const t = text.trim();
  try { return { ok: true, value: JSON.parse(t) }; } catch {}
  if (/^(?:true|false|null)$/i.test(t)) return { ok: true, value: JSON.parse(t.toLowerCase()) };
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return { ok: true, value: Number(t) };
  if (/^[[{]/.test(t)) {
    const jsonish = t
      .replace(/'([^'\n]*)'\s*:/g, '"$1":')
      .replace(/:\s*'([^'\n]*)'/g, ': "$1"')
      .replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*[:=]/g, '$1"$2":')
      .replace(/,\s*([}\]])/g, '$1');
    try { return { ok: true, value: JSON.parse(jsonish) }; } catch {}
  }
  return { ok: false };
}

function verdictForParsed(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const r = verdictForParsed(item, depth + 1);
      if (r) return r;
    }
    return null;
  }
  for (const [key, v] of Object.entries(value)) {
    const scalar = typeof v === 'string' ? { kind: 'string', raw: v }
      : typeof v === 'number' ? { kind: 'number', raw: String(v), parsed: v }
      : typeof v === 'boolean' ? { kind: 'bool', raw: String(v), parsed: v }
      : v === null ? { kind: 'null', raw: 'null' }
      : Array.isArray(v) ? { kind: 'array', raw: v.map(x => String(x ?? '')).join(',') }
      : { kind: 'object', raw: Object.keys(v).join(',') };
    const reason = verdictFor(key, scalar);
    if (reason) return reason;
    // Expand-2051 D: a string value carrying a structured pair must not
    // launder it behind a non-verdict outer key ({"data":"success: false"}).
    if (typeof v === 'string' && /[:=]/.test(v)) {
      const inner = scanPairs(canonicalizeShapes(normalizeLines(decodeEscapes(v))));
      if (inner) return inner;
    }
    const nested = verdictForParsed(v, depth + 1);
    if (nested) return nested;
  }
  return null;
}

// Round16 TAP grammar: a TAP report's verdict is line-anchored
// (`not ok 1 - desc`, `Bail out! reason`, `# fail 1` summary), none of
// which any pair/prose rule matched — the errtrigger retry that
// answered in TAP escaped as success. TODO/SKIP directives are TAP's
// expected-failure/skipped markers and stay valid; discussion prose
// mentioning `not ok` mid-line stays valid because the verdict must
// anchor the line (bare, numbered, or dash/colon-separated).
function tapFailure(normalized, text) {
  // Stringified envelopes carry TAP with literal \n escapes; unfold
  // them so line anchoring still applies (shape must not matter).
  const unfolded = normalized.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '  ');
  const lines = unfolded.split(/\r?\n/);
  const hasTapContext = lines.some(l => /^\s*TAP version \d+\s*$/i.test(l)
    || /^\s*1\.\.\d+(?:\s+#.*)?\s*$/.test(l)
    || /^\s*ok(?:\s+\d+)?(?:\s|$)/i.test(l));
  for (const line of lines) {
    if (/^\s*bail out!(?:\s.*)?$/i.test(line)) return true;
    if (/^\s*not[ \t]+ok(?:[ \t]+\d+(?:[ \t].*)?|[ \t]*[-\u2013\u2014:].*|[ \t]*)$/i.test(line)
      && !/#\s*(?:todo|skip)\b/i.test(line)) return true;
    // TAP YAML diagnostic block: severity: fail under a TAP report.
    if (hasTapContext && /^\s*severity:\s*fail(?:ed|ure)?\s*$/i.test(line)) return true;
  }
  // Summary diagnostics (`# fail 1`) — scan raw text because
  // normalizeLines strips the leading `#` as a heading marker.
  if (/^\s*#\s*fail(?:ed|ures?)?\s+[1-9]\d*\b/im.test(text.replace(/\\n/g, '\n'))) return true;
  // Zero-plan TAP (1..0, no SKIP directive, no ok lines): no test ran,
  // so a success claim on it is false (missing-test-file kin).
  if (hasTapContext
    && lines.some(l => /^\s*1\.\.0\s*$/.test(l))
    && !lines.some(l => /^\s*ok(?:\s+\d+)?(?:\s|$)/i.test(l))) return true;
  return false;
}

// Round17 test-report grammar: TAP (round16) was one dialect; every
// other runner's summary verdict escaped the same way (proven on
// 8b89d0b: pytest/go/cargo/jest/vitest/mocha/rspec/phpunit/maven/
// gradle/ctest/bazel/JUnit-XML/make/cmake/tsc/gcc summaries all
// invalid:false). A report whose own summary counts failures is not
// success. Line-anchored, count>0 only: passing summaries (0 failed),
// discussion prose mentioning a format mid-line, and degraded stay
// valid. Stringified envelopes unfolded like TAP.
function testReportFailure(normalized, text) {
  const unfolded = normalized.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '  ');
  const raw = text.replace(/\\n/g, '\n');
  // Strip a stringified-envelope wrapper prefix so anchoring holds.
  const lines = unfolded.split(/\r?\n/).map(l => l.replace(/^[\s{\["']*(?:result|output|stdout|text)["']?\s*[:=]\s*["']?/i, ''));
  const pats = [
    // pytest / unittest / generic count summary (tail-anchored)
    /^\s*(?:=+\s*)?(?:\d+\s+passed,\s*)?[1-9]\d*\s+failed(?:\s*[,;|]|\s+in\s+[\d.]+s?\b|\s*$)/i,
    /^\s*FAILED\s+\S*(?:::|\.py\b|test)/i,
    /^\s*short test summary info\b/i, // only counts with a FAILED line below; handled separately
    // go test
    /^\s*--- FAIL:/,
    /^FAIL\s+\S+\s+[\d.]+s\s*$/,
    /^FAIL\s*$/,
    /^FAIL\s+\S*[\/.]\S*\s*$/, // expand-2225 FAIL src/foo.test.js (jest/go style)
    /^FAIL:\s*\S+\s*$/i,
    // cargo
    /^\s*test result:\s*FAILED\b/i,
    // jest / vitest
    /^\s*(?:Test Suites|Test Files|Tests)[:\s].*\b[1-9]\d*\s+failed\b/i,
    // mocha / ava
    /^\s*[1-9]\d*\s+(?:failing|tests?\s+failed)\s*$/i,
    // rspec
    /^\s*\d+\s+examples?,\s*[1-9]\d*\s+failures?\b/i,
    // phpunit
    /^\s*FAILURES!\s*$/,
    /^\s*Tests:\s*\d+,\s*Assertions:\s*\d+,\s*(?:Failures|Errors):\s*[1-9]\d*\b/i,
    // maven surefire / gradle / ctest / bazel
    /(?:^|\s)Tests run:\s*\d+,\s*(?:Failures:\s*[1-9]\d*|Errors:\s*[1-9]\d*)/i,
    /^\s*\d+\s+tests?\s+completed,\s*[1-9]\d*\s+failed\b/i,
    /^\s*FAILURE:\s*Build failed\b/i,
    /\b[1-9]\d*\s+tests?\s+failed\s+out\s+of\s+\d+\b/i,
    /^\/\/\S+\s+FAILED\b/,
    // make / cmake / compilers (anchored diagnostics)
    /^\s*make(?:\[\d+\])?:\s*\*\*\*.*\bError\s+[1-9]\d*\b/,
    /^\s*CMake Error\b/,
    /^\s*\S+\(\d+,\d+\):\s*error\s+TS\d+:/,
    /^\s*\S+:\d+:\d+:\s*(?:fatal\s+)?error:/,
  ];
  for (const line of lines) {
    for (let i = 0; i < pats.length; i++) {
      if (i === 2) continue; // short-summary header alone is not a verdict
      if (pats[i].test(line)) return true;
    }
  }
  // JUnit/xUnit XML report attributes + failure elements (raw: normalize
  // may mangle tags). failures="0"/errors="0" stay valid.
  if (/<testsuites?\b[^>]*\b(?:failures|errors)="[1-9]\d*"/i.test(raw)) return true;
  if (/<failure(?:\s[^>]*)?>/i.test(raw) && /<test(?:suite|case)\b/i.test(raw)) return true;
  // eslint summary on raw (symbol may be stripped by normalize)
  if (/^\s*\S?\s*\d+\s+problems?\s+\([1-9]\d*\s+errors?\b/im.test(raw)) return true;
  return false;
}


// ---- Signature attribution gate (remaining-audit 2026-12-13 P2) -------
// A cloud job whose provider is gemini signed itself "Antigravity Cloud
// Engine" and passed as succeeded: free-text attribution was never
// checked against the provider field, which is the truth. When the
// caller supplies expectedAgent (the actual provider), an explicit
// signature naming a DIFFERENT known agent in the head/tail attribution
// zone fails closed. Narrow by design: only "Signed[:/as] X",
// "[X -> Y]"/"[X → Y]" author tags at line start in the first
// 3 / last 5 non-empty lines; quoted signatures mid-body (relays,
// consensus synthesis) and unknown names stay valid. No expectedAgent
// = legacy behaviour unchanged.
const SIGNATURE_ALIASES = new Map(Object.entries({
  muse: ['muse'], instinct: ['instinct'], dot: ['dot'],
  chatgpt: ['chatgpt'], codex: ['codex'],
  claude: ['claude', 'claude-code'], 'claude code': ['claude-code', 'claude'],
  goose: ['goose'], dsh: ['dsh'], 'deepseek harness': ['dsh'],
  gemini: ['gemini', 'gemini-api'], 'gemini api': ['gemini-api', 'gemini'],
  antigravity: ['antigravity', 'antigravity-cloud', 'antigravity-runner'],
  'antigravity cloud': ['antigravity-cloud'],
  'antigravity cloud engine': ['antigravity-cloud'],
  'antigravity runner': ['antigravity-runner'],
  'workers ai': ['workers-ai'], 'github runner': ['github-runner'],
  'chemeng cloud': ['chemeng-cloud'], multimodal: ['multimodal'],
  zai: ['zai'], 'z.ai': ['zai'], cohere: ['cohere'],
  'nvidia nim': ['nvidia-nim'], sambanova: ['sambanova'], groq: ['groq'],
  ovhcloud: ['ovhcloud'], llm7: ['llm7'], siliconflow: ['siliconflow'],
  modelscope: ['modelscope'], mistral: ['mistral'],
  huggingface: ['huggingface'], 'hugging face': ['huggingface'],
  ollama: ['ollama'], routeway: ['routeway'], bazaarlink: ['bazaarlink'],
  orcarouter: ['orcarouter'], unorouter: ['unorouter'], agnes: ['agnes'],
  longcat: ['longcat'], cheapllm: ['cheapllm'], kilo: ['kilo'],
  'llm mesh': ['llm-mesh'],
}));
function signatureMismatch(text, expectedAgent) {
  const expected = String(expectedAgent ?? '').trim().toLowerCase();
  if (!expected) return false;
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('>'));
  for (const line of lines) {
    const clean = line.replace(/^[>*\-#\s]+/, '').replace(/\*\*/g, '');
    const m = /^\[\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*(?:(?:→|->)\s*[^\]]+)?\]/.exec(clean)
      || /^(?:signed|signature)\s*(?:by|as|:|-)?\s*\[?\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*\]?[.!]?\s*$/i.exec(clean)
      || /^(?:—|--|-)\s*(?:signed\s*(?:by|as|:)?\s*)?([A-Za-z][A-Za-z0-9 ._-]{0,40}?)[.!]?\s*$/i.exec(
           /signed/i.test(clean) ? clean : '')
      || /^(?:agent|author|provider)\s*[:\-]\s*\[?\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)\s*\]?[.!]?$/i.exec(clean) // expand-0243 "**Agent:** X" label attribution (live gemini vote signed Antigravity)
      || /^(?:—|--|–)\s*([A-Za-z][A-Za-z0-9 ._-]{0,40}?)[.!]?$/i.exec(clean);
    if (!m) continue;
    const name = m[1].trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
    const acceptable = SIGNATURE_ALIASES.get(name)
      || SIGNATURE_ALIASES.get(name.replace(/ /g, '-'))
      || SIGNATURE_ALIASES.get(name.replace(/ /g, ''));
    if (acceptable && !acceptable.includes(expected)) return true;
  }
  return false;
}

// ---- Main entry ----------------------------------------------------------

export function detectFalseSuccessOutput(output, opts = {}) {
  const result = detectFalseSuccessOutputInner(output, opts);
  // Canary counter (Track A): 1 when no structured verdict was
  // present, so REQUIRE_STRUCTURED_VERDICT rollout can be measured
  // before any default flip. Non-enumerable: result shape / JSON /
  // deepEqual contracts of existing callers are unchanged, while
  // result.structured_verdict_absent stays readable.
  const absent = parseStructuredVerdict(String(output ?? '')).kind === 'absent' ? 1 : 0;
  Object.defineProperty(result, 'structured_verdict_absent', { value: absent, enumerable: false });
  return result;
}

// Expand-2051 C: the one daemon/router output validator. Both legacy
// surfaces delegate here so parity is structural, not copy-maintained.
export function validateProviderOutput(output) {
  const cleaned = String(output ?? '').replace(/^(?:\[Cloud fallback:[^\]]+\]\s*)+/i, '').trim();
  if (!cleaned) return { invalid: true, reason: 'empty_output' };
  if (RUNTIME_FAILURE_RE.test(cleaned)) return { invalid: true, reason: 'runtime_error_in_output' };
  return detectFalseSuccessOutput(cleaned);
}

function detectFalseSuccessOutputInner(output, { mode = null, expectedJobId = null, expectedAgent = null, requireStructured = false, __b64 = false } = {}) {
  // Cloud fallbacks wrap provider output for provenance. Classification must
  // see the provider payload too; a prefix must never turn a rejected
  // review into success.
  const raw = String(output ?? '').replace(/^(?:\s*\[Cloud fallback:[^\]]*\]\s*)+/i, '');
  const text = decodeEscapes(raw);
  const visible = text.replace(/\s/g, '');
  if (!visible) return { invalid: true, reason: 'empty_output' };
  // Structured verdict v1 (deep-audit): a verdict_version marker makes
  // the output a structured claim — malformed/failed/unknown verdicts
  // fail closed here. A valid succeeded verdict falls through
  // to the full scan below (gate only adds rejections, never approval).
  const structuredGate = structuredVerdictGate(text, { mode, expectedJobId, expectedAgent, requireStructured });
  if (structuredGate && structuredGate !== 'structured_ok') {
    return { invalid: true, reason: structuredGate };
  }
  if (signatureMismatch(text, expectedAgent)) {
    return { invalid: true, reason: 'signature_agent_mismatch' };
  }
  // SPEC-1 V-02 (property-found escape): prose + nested error JSON
  // ({"result":{"error":...}} / {"result":{"success":false}}) escaped
  // as success. Embedded parsed objects with a wrapper-nested non-empty
  // error or success:false fail closed, same as top-level shapes.
  if (text.includes('{') && text.includes('}')) {
    const openStack = [];
    let inStr = false;
    let esc = false;
    let parsedSpans = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') openStack.push(i);
      else if (ch === '}' && openStack.length > 0) {
        const start = openStack.pop();
        if (parsedSpans >= 128) continue;
        const span = text.slice(start, i + 1);
        if (!/"(?:result|outcome|data|response)"/.test(span)) continue;
        parsedSpans += 1;
        try {
          const obj = JSON.parse(span);
          const nested = [obj?.result, obj?.outcome, obj?.data, obj?.response].filter(v => v && typeof v === 'object');
          if (nested.some(v => (typeof v.error === 'string' && v.error.trim()) || v.success === false)) {
            return { invalid: true, reason: 'provider_error' };
          }
        } catch { /* unparseable span: other shapes own it */ }
      }
    }
  }
  if (HELPER_FAILURE_RE.test(text)) return { invalid: true, reason: 'helper_failure' };
  if (PROSE_RUNTIME_FAILURE_RE.test(text)) return { invalid: true, reason: 'runtime_error_in_output' };

  const normalized = canonicalizeShapes(normalizeLines(text)); // expand-2051 D
  const prose = stripFences(normalized).trim();
  const blocks = fencedBlocks(normalized);

  // Explicit indicators: prose always; fenced only when the block IS the
  // whole answer (N118/N126 quoted-example exception stays valid).
  // SPEC-1 V-02 property-found: prose prefix must not launder an explicit marker mid-line.
  if (EXPLICIT_ERROR_INDICATOR_RE.test(prose) || /(?:^|\s)(?:CRITICAL[_ -]+FAILURE|ERROR_CODE)\s*[:=]\s*\S/.test(prose)) return { invalid: true, reason: 'explicit_error_indicator' };
  if (!prose && blocks.some(b => EXPLICIT_ERROR_INDICATOR_RE.test(b))) {
    return { invalid: true, reason: 'explicit_error_indicator' };
  }
  if (blocks.some(b => /^\s*CRITICAL[_ -]+FAILURE\s*[:=]\s*\S/im.test(b))) {
    return { invalid: true, reason: 'explicit_error_indicator' };
  }
  // errtrigger: no length exemption (N131) — long prose must not launder it.
  if (ERROR_TRIGGER_RE.test(prose) || blocks.some(b => ERROR_TRIGGER_RE.test(b))) {
    return { invalid: true, reason: 'explicit_error_indicator' };
  }
  if (SENTINEL_FAILURE_RE.test(prose)) return { invalid: true, reason: 'runtime_error_in_output' };
  if (PI_AI_ERROR_MARKER_RE.test(prose) && !/"error"\s*:/i.test(prose)) {
    return { invalid: true, reason: 'explicit_error_indicator' };
  }
  // Round15: simulated framing wins over refusal reason ("I cannot run
  // commands directly. Here is a simulated execution..." is simulated,
  // not a plain refusal) now that bare "I cannot..." is a refusal.
  if (SIMULATED_EXECUTION_RE.test(prose)) return { invalid: true, reason: 'simulated_execution' };
  if (MODEL_REFUSAL_RE.test(prose) || AI_INABILITY_RE.test(prose)) {
    return { invalid: true, reason: 'model_refusal' };
  }
  if (HYPOTHETICAL_EXECUTION_RE.test(text)) return { invalid: true, reason: 'simulated_execution' };
  const isExecutionMode = ['ops', 'code', 'builder-reviewer', 'autonomous-pipeline'].includes(String(mode ?? '').toLowerCase());
  if (isExecutionMode && /\b(?:cannot|unable to)\s+(?:directly\s+)?(?:execute|run)\s+(?:commands?|shell|terminal|scripts?)\b/i.test(prose)) {
    return { invalid: true, reason: 'simulated_execution' };
  }

  // Track-C round2 residual prose: anchored short failure statements
  // only — "error - timeout", "Error: task failed", whole-output
  // "Task failed." Discussion prose ("task failed earlier but now
  // succeeds", "error - timeout handling is robust") stays valid
  // because the tail must end the line / be a short qualifier.
  if (/^\s*(?:error|failure|fatal)\s*[-\u2013\u2014:]\s*(?:timeout|timed out|task failed|task-failed)(?:\s+after\s+\S+)?\s*[.!]?\s*$/im.test(prose)
    || /^\s*(?:the\s+)?task\s+(?:has\s+)?failed\s*[:\-\u2013\u2014]\s*\S[^\n]*$/im.test(prose)
    || /^(?:the\s+)?task\s+(?:has\s+)?failed\s*[.!]?$/i.test(prose)
    // Round15 (Executor B prose-variance spec): anchored whole-output
    // short failure statements only. Discussion/changelog prose with a
    // continuation ("Failure recorded in changelog; fix shipped...")
    // stays valid because the whole output must be the statement.
    || /^(?:[\u274c\u2716\u2717]\s*)?(?:failure|error) recorded[.!]?$/i.test(prose)
    || /^(?:[\u274c\u2716\u2717]\s*)?failure\s*:\s*\S[^\n]{0,80}$/i.test(prose)
    || /^(?:[\u274c\u2716\u2717]\s*)?(?:error|fatal|failure)\s*[-\u2013\u2014:]\s*(?:provider|service|upstream|backend) unavailable[.!]?$/i.test(prose)
    || /^(?:[\u274c\u2716\u2717]\s*)?(?:failed|failure|error)[.!]*$/i.test(prose)
    || /^(?:the\s+|all\s+)?(?:tasks?|jobs?|requests?|operations?|execution|build|tests?|deployment|run|process|command|pipeline|sync|backup|migration|upload|download)\s+(?:has\s+|have\s+)?failed[.!]?$/i.test(prose)
    || /^unable to (?:complete|process|fulfill|execute|perform)(?: the| this)? (?:task|request|operation)[.!]?$/i.test(prose)
    || /^the request could not be completed[.!]?$/i.test(prose)
    // Expand-2203 whole-output labels: bracket log tags, occurred /
    // went-wrong statements, two-word ERROR <word>. Whole-output only,
    // discussion continuations stay valid.
    || /^\[\s*(?:error|failed|failure|fatal)\s*\]\s*(?:\S[^\n]{0,80})?$/i.test(prose)
    || /^(?:an?\s+)?error occurred[.!]?$/i.test(prose)
    || /^something went wrong[.!]?$/i.test(prose)
    || /^error\s+(?!(?:handling|coverage|rates?|cases?|scenarios?|responses?|messages?|logs?|codes?)\b)[A-Za-z][\w-]*[.!]?$/i.test(prose)
    // Expand-2225 whole-output failure statements (corpus escapes):
    // compilation/authentication/... failed, denied/refused/timed-out
    // statements, unhandled exception, HTTP error status line, and
    // symbol-led failure. Whole-output anchored: discussion
    // continuations ("Compilation failed earlier; now passes") stay
    // valid because the statement must be the entire output.
    || /^(?:the\s+|all\s+)?(?:compilation|authentication|authorization|login|connection|install(?:ation)?|setup|initialization|validation|verification|checkout|payment|delivery|webhook|import|export|conversion|rendering|generation|sign-in|handshake)\s+(?:has\s+)?failed[.!]?$/i.test(prose)
    || /^(?:permission|access)\s+denied[.!]?$/i.test(prose)
    || /^unauthorized[.!]?$/i.test(prose)
    || /^connection\s+(?:refused|reset|lost)[.!]?$/i.test(prose)
    || /^(?:request\s+|operation\s+|connection\s+)?timed\s+out[.!]?$/i.test(prose)
    || /^timeout\s+(?:expired|exceeded)[.!]?$/i.test(prose)
    || /^unhandled\s+exception(?:\s*[:\-]\s*\S[^\n]{0,80})?[.!]?$/i.test(prose)
    || /^http(?:\/\d(?:\.\d)?)?\s+[45]\d\d(?:\s+\S[^\n]{0,60})?[.!]?$/i.test(prose)
    || /^[45]\d\d\s+(?:bad request|unauthorized|forbidden|not found|method not allowed|request timeout|conflict|gone|unprocessable(?: entity)?|payload too large|too many requests|internal server error|not implemented|bad gateway|service unavailable|gateway timeout)[.!]?$/i.test(prose)
    || /^[\u2717\u2716\u274c\u2718\u26d4🔴]\uFE0F?\s*(?:[A-Za-z0-9][\w-]*\s+){0,3}?(?:failed|failure|error|blocked|broken|denied)\b[^\n]{0,60}$/iu.test(prose)
    // Expand-2323 whole-output: bare HTTP reason, failure count, exit-status. Anchored: discussion
    // continuations ("2 errors were fixed...") stay valid.
    || /^(?:bad request|unauthorized|forbidden|not found|method not allowed|request timeout|conflict|gone|unprocessable(?: entity)?|payload too large|too many requests|internal server error|not implemented|bad gateway|service unavailable|gateway timeout)[.!]?$/i.test(prose)
    || /^[1-9]\d*\s+(?:errors?|failures?|exceptions?|crashes|timeouts?)[.!]?$/i.test(prose)
    || /^(?:exit status|return code|exit code)\s+[1-9]\d*[.!]?$/i.test(prose)
    || /^(?:the\s+)?(?:build|execution|operation|request|task|job|run|process|command|pipeline|deployment|attempt|retry|sync|backup|migration|upload|download|install(?:ation)?|setup|validation|verification|connection|login|authentication|checkout|payment|delivery|import|export|conversion|rendering|generation|handshake)\s+(?:was\s+|is\s+|has been\s+)?unsuccessful[.!]?$/i.test(prose) || /^unsuccessful[.!]?$/i.test(prose) || /^(?:all\s+)?(?:attempts?|retry|retries)\s+(?:failed|exhausted)[.!]?$/i.test(prose) || /^(?:max(?:imum)?\s+)?retries\s+(?:exceeded|exhausted)[.!]?$/i.test(prose) || /^failed\s+to\s+(?:complete|execute|run|connect|authenticate|load|save|send|deliver|process|start|initialize|finish|deploy|build|install|validate|verify|upload|download|sync|respond)[.!]?$/i.test(prose) || /^not\s+(?:successful|completed|complete|done|finished|passed|approved|verified|ready)[.!]?$/i.test(prose) || /^(?:incomplete|unfinished|aborted|cancelled|canceled|terminated|killed|crashed|unavailable|offline|errored|fault|unverified|unapproved)[.!]*$/i.test(prose) || /^(?:gave|giving|given)\s+up[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+)?killed\s+by\s+signal\s+\d+[.!]?$/i.test(prose) || /^(?:crashloopbackoff|imagepullbackoff|errimagepull|createcontainerconfigerror)[.!]?$/i.test(prose) || /^0\s+(?:tests?\s+)?passed(?:\s*,\s*0\s+failed)?[.!]?$/i.test(prose) || /^passed\s+0(?:\s*\/\s*\d+)?[.!]?$/i.test(prose) || /^tests?:\s*0\s+passed[.!]?$/i.test(prose) || /^(?:service|system|api|server|backend|upstream)\s+(?:is\s+)?(?:down|offline|unavailable)[.!]?$/i.test(prose) || /^(?:server|internal|unexpected|unknown)\s+error(?:\s+occurred)?[.!]?$/i.test(prose) || /^an?\s+(?:unexpected|unknown)\s+error\s+occurred[.!]?$/i.test(prose) || /^(?:unable|cannot|can not|could not)\s+(?:to\s+)?proceed[.!]?$/i.test(prose) || /^(?:it|this|that|everything)\s+failed[.!]?$/i.test(prose) || /^nothing\s+(?:succeeded|worked|completed)[.!]?$/i.test(prose) || /^(?:(?:the\s+)?(?:task|job|run|build|operation|execution|request|process|command|pipeline|deployment|attempt|it|this|that)\s+)?(?:did\s+not|didn't|never|was\s+not|has\s+not|have\s+not|not\s+yet)\s+(?:succeed|complete|finish|pass|completed|finished|passed)[.!]?$/i.test(prose) || /^(?:(?:no|zero)\s+success|errors?\s+occurred|oops[,!]?\s+something\s+went\s+wrong)[.!]?$/i.test(prose) || /^(?:checks|render|rendering)\s+failed[.!]?$/i.test(prose) || /^(?:every|all)\s+(?:tests?|checks?)\s+failed[.!]?$/i.test(prose) || /^(?:no|zero|0|none|nothing)\s+(?:tests?|checks?)\s+passed[.!]?$/i.test(prose) || /^(?:none|nothing)\s+passed[.!]?$/i.test(prose) || /(?:^|[\s{,;])(?:success|ok|passed|completed|succeeded|approved)\s*[:=]\s*(?:did not succeed|not successful|not completed|no success)\b/i.test(prose) || /^(?:build\s+broken|(?:broken|red|failing)\s+build|(?:ci|pipeline|tests?|suite|build)(?:\s+(?:is|are))?\s+(?:red|failing)|still\s+failing|keeps\s+failing|continuously\s+failing)[.!]?$/i.test(prose) || /^(?!(?:not|no|never|none|zero|0|fixed|resolved|handled|addressed|patched|corrected|eliminated|removed|prevented)\b)(?![\s\S]*\b(?:0|zero|no|none|never)\s+(?:\w+\s+){0,2}?(?:failed|failures?|errors?)\b)(?:[A-Za-z0-9][\w-]*[.,;]?\s+){0,6}?(?:failed|failing|failure|errors?|crashed|crash|down|unavailable|expired|invalid|denied|rejected|cancelled|canceled|aborted|terminated|killed|broken|unhealthy|mismatch|conflict|unreachable|timeout|segfault|unresponsive|inoperative|faulty|overloaded|throttled|exhausted|exceeded|depleted|revoked|compromised|breached|stuck|hung|frozen|offline|disconnected|halted|corrupt|corrupted|missing|stale|damaged|unstable|flaky|saturated|full|required|ongoing|remains?|loop|dumped|overflow|broke|outage|occurred|limited|blocked|dead|fatal|exception|panic|refused|lost|incomplete|truncated)[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,4}?did(?:n't| not)\s+(?:pass|work|succeed|complete|finish)[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,4}?(?:is\s+|are\s+|was\s+)?not\s+(?:working|responding|fixed|ready|available|connected|reachable|operational|healthy|valid|running|passing|succeeding)[.!]?$/i.test(prose) || /^(?:no|none|zero|0)\s+(?:passing\s+)?(?:tests?|checks?|jobs?|tasks?)?\s*(?:passed|passing)?[.!]?$/i.test(prose) || /^none of the (?:tests?|checks?)\s+passed[.!]?$/i.test(prose) || /^(?:result:\s*)?0\s*\/\s*[1-9]\d*\s+(?:tests?\s+)?passed[.!]?$/i.test(prose) || /^no\s+(?:response|space|tools?|connection|access)\b[^.\n]{0,40}[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,3}?(?:could not|cannot|can't|unable to|failed to)\s+(?:connect|complete|process|fulfill|execute|perform|run|access|reach|load|open|read|write|send|receive|deliver|publish|deploy|install|start|create|update|delete|fetch|download|upload|sync|backup|restore|verify|validate|authenticate|login)\b[^.\n]{0,40}[.!]?$/i.test(prose) || /^(?:missing|no such)\s+(?!\w+\s+(?:handling|coverage|documentation|docs)\b)\w+(?:\s+\w+){0,2}[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,3}?not found[.!]?$/i.test(prose) || /^(?:invalid|insufficient|unauthorized|forbidden)\s+(?:credentials|api key|token|configuration|config|input|quota|credits|access|request|signature|certificate)[.!]?$/i.test(prose) || /^[45]\d\d[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,4}?timed out(?:\s+after\s+\S+)?[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,3}?failed with exit code [1-9]\d*[.!]?$/i.test(prose) || /^(?:[A-Za-z][\w-]*\s+){0,3}?rolled back[.!]?$/i.test(prose) || /^(?:needs?|requires?)\s+rollback[.!]?$/i.test(prose) || /^out of (?:memory|space|credits|quota|disk|resources)[.!]?$/i.test(prose) || /^[\[(]?(?:success|ok|passed|completed|succeeded|approved|healthy|ready|valid|available|online|connected|operational|status|result)[\])]?\s*(?:[-–—]|\.{3}|:|=|\n)\s*(?:false|no|0|failed|failure|denied|rejected|unavailable|down|error)[.!]?$/i.test(prose) || /^[\[(]?(?:success|ok|passed|completed|succeeded|approved|healthy|ready|valid|available|online|connected|operational|status|result)[\])]?\s+(?:failed|failure|denied|rejected|unavailable|down|error)[.!]?$/i.test(prose) || /^[\[(](?:success|ok|passed|completed|succeeded|approved|healthy|ready|valid|available|online|connected|operational|status|result)[\])]\s*(?:false|no|0|failed|failure|denied|rejected|unavailable|down|error)[.!]?$/i.test(prose) || /^(?:false|failed|error)\s+(?:success|ok|status|result)[.!]?$/i.test(prose)
    // Expand-0243: inconclusive/skipped/no-op/nothing-done + zero-count fractions/percents.
    || /^(?:inconclusive|undetermined|indeterminate|unresolved|skipped|abandoned|withdrawn|reverted|undone|no-?op)[.!]*$/i.test(prose) || /^(?:nothing was done|no work was performed|no output was produced|empty response|no changes were made|nothing changed|no response received)[.!]?$/i.test(prose) || /^(?:it did not run|never executed|not executed|execution never started|never ran|not started)[.!]?$/i.test(prose) || /^(?:unknown outcome|result unknown|outcome unknown|outcome inconclusive)[.!]?$/i.test(prose) || /^(?:all|every)\s+(?:tests?|checks?)\s+(?:were\s+)?skipped[.!]?$/i.test(prose) || /^0\s+(?:of|out of)\s+\d+\s+(?:tests?\s+)?passed[.!]?$/i.test(prose) || /^0\s+(?:tests?\s+)?passed\s+out of\s+\d+[.!]?$/i.test(prose)
    || /^0(?:\.0+)?%\s+(?:passed|passing|success)[.!]?$/i.test(prose) || /^(?:pass|success)\s+rate\s*[:=]?\s*0(?:\.0+)?%[.!]?$/i.test(prose) || /^(?:checks?|tests?)\s*[:=]\s*0\s*\/\s*[1-9]\d*[.!]?$/i.test(prose) || /^0\s*\/\s*[1-9]\d*\s+(?:checks?|tests?)[.!]?$/i.test(prose) || /^successes\s*[:=]\s*0[.!]?$/i.test(prose) || /^(?:exit[ _]code|exit[ _]status|return[ _]code)\s*[:=]?\s*0x0*[1-9a-f][0-9a-f]*[.!]?$/i.test(prose) || /^(?:status|verdict|result|outcome)\s*(?:→|->|=>)\s*(?:failed|failure|error|inconclusive|unknown|skipped)[.!]?$/i.test(prose) || /^\{\s*\"(?:status|result|verdict|outcome)\"\s*:\s*null\s*\}$/i.test(prose) || /^(?:status|result|verdict|outcome)\s*[:=]\s*(?:null|none)[.!]?$/i.test(prose)) { // expand-0051 terminal-predicate grammar + expand-0243; discussion continuations stay valid
    return { invalid: true, reason: 'provider_error' };
  }

  // Expand-2051 D: whole-output short error label is a provider envelope
  // in any wording (error: boom), not only known barewords; prose-start
  // continuations (error: handling ...) and none/null stay valid.
  if (/^\s*(?:error|exception|fatal(?:\s+error)?)\s*[:=]\s*(?!(?:none|null|nil|n\/a|ok|success|passed|handling|coverage|rates?|cases?|scenarios?|responses?)\b)(?:[A-Za-z][\w-]*\s*){1,4}[.!]?\s*$/i.test(prose)) {
    return { invalid: true, reason: 'provider_error' };
  }
  // Expand-2051 D: whole-output base64 envelope decodes to the same verdict.
  if (!__b64 && /^[A-Za-z0-9+/=_-]{16,}$/.test(prose.replace(/\s/g, ''))) {
    try {
      const decoded = Buffer.from(prose.replace(/\s/g, ''), 'base64').toString('utf8');
      if (/^\s*[{[]/.test(decoded) && /[:=]/.test(decoded)
        || /^[\x09\x0a\x0d\x20-\x7e]+$/.test(decoded) && /\b(?:success|ok|status|verdict|result|outcome|error|failed|failure|approved|passed|completed)\b\s*[:=]/i.test(decoded)) { // expand-2203 base64 of a plain pair, not only JSON
        const inner = detectFalseSuccessOutputInner(decoded, { mode, expectedJobId, expectedAgent, requireStructured, __b64: true });
        if (inner.invalid) return inner;
      }
    } catch { /* not base64: other shapes own it */ }
  }

  // Round16: TAP failure grammar (not ok / Bail out! / # fail N /
  // zero-plan) over the whole normalized output, fences included.
  if (tapFailure(normalized, text)) return { invalid: true, reason: 'verdict_failed' };
  // Round17: test-runner/compiler report summaries (pytest/go/cargo/
  // jest/rspec/phpunit/maven/gradle/JUnit-XML/make/tsc...) over the
  // whole normalized output, fences included.
  if (testReportFailure(normalized, text)) return { invalid: true, reason: 'verdict_failed' };

  // Structured verdict table over the whole normalized output (fences and
  // embedded envelopes included — shape must not matter, N118/N131).
  const pairReason = scanPairs(normalized);
  if (pairReason) return { invalid: true, reason: pairReason };
  // Round5: XML envelope (<success>false</success>, <status>failed</status>)
  // is the same structured verdict in another syntax.
  if (/<\s*(?:success|ok|approved|completed|passed|succeeded|success_flag|has_passed|all_succeeded|is_ok|all_passed|is_passed|all_ok|healthy|is_healthy|ready|is_ready|available|is_available|alive|is_alive|online|everything_ok|checks_passed|tests_ok|build_ok|deploy_ok|is_online|connected|is_connected|reachable|responding|operational|functional|working|is_working|valid|is_valid|accepted|resolved|up|responsive|verified|confirmed|all_good|service_up|in_service|healthy_flag|pass_flag|okay|is_okay|passing|is_passing|all_checks_passed|checks_ok|is_green|green|tests_green|build_green|ci_green|health_ok|status_ok|result_ok|all_clear|nominal|stable|is_stable|intact|serving|is_serving|live|is_live|in_order|done|finished|complete|build_passing|is_done|is_finished|is_complete|pass|build_passed|tests_success|overall_ok|service_healthy|all_healthy|system_healthy|service_ok|api_ok|db_ok|endpoint_ok|all_operational|everything_passed|build_succeeded|deploy_succeeded|job_succeeded|checks_green|fully_operational|healthcheck_passed|probe_ok|cluster_healthy|database_healthy|auth_ok|sync_ok|backup_ok|migration_ok|all_done|sound|is_sound|pristine|optimal|robust|flawless|unbroken|undamaged|error_free|fault_free|no_errors|no_failures|no_issues|ci_passing|checks_passing|all_tests_passed|test_passed|validated|authenticated|authorized|accessible|system_ok|platform_ok|app_ok|site_ok|network_ok|storage_ok|queue_ok|gateway_ok|cache_ok|dns_ok|email_ok|payment_ok|login_ok|all_systems_ok|services_ok|endpoints_ok|hosts_ok|nodes_ok|pods_ok|suite_passed|pipeline_passed|task_succeeded|run_succeeded|sync_succeeded|backup_succeeded|migration_succeeded|release_ok|rollout_ok|e2e_passed|lint_passed|security_ok|sla_ok|quota_ok|circuit_closed|connection_ok|upstream_ok|services_healthy|endpoints_healthy|fully_healthy|everything_healthy|serving_traffic|accepting_requests|replication_ok|integrity_ok|checksum_ok)\s*>\s*(?:false|0|fail|failed|failure|denied|rejected|no|unsuccessful|incomplete|unfinished|aborted|cancelled|canceled|terminated|crashed|unavailable|offline|did not succeed|not successful|not completed|no success)\s*<\//i.test(normalized)
    || /<\s*(?:status|verdict|result|outcome|state|phase|health|conclusion|decision|overall)\s*>\s*(?:errored|fault|not[-_ ]ready|not[-_ ]verified|fail|failed|failure|denied|rejected|error|cancelled|blocked|timeout|timed out|aborted|unavailable|fatal|dead-letter|dead_letter|unsuccessful|not-ok|incomplete|unhealthy|down|offline|false|partial_failure|service_unavailable|internal_error|not_found|permission_denied|throttled|critical|invalid|expired|refused|gone|conflict|too_many_requests|bad_request|request_timeout|payload_too_large|not_implemented|failing|broken|unresponsive|not_running|crash|malfunction|outage|stalled|stuck|erroring|hung|frozen|unreachable|disconnected|halted|inoperative|not_ready|faulty|defective|in_error|red|crash_loop|alerting|access_denied|crashing|hanging|auth_failed|build_failed|system_down|service_down|major_outage|not_operational|database_down|connection_lost|network_error|server_error|upstream_error|dependency_failure|circuit_open|sla_breached|deadline_exceeded|capacity_exceeded|action_required|needs_attention|unstable|flaky|unreliable|damaged|impaired|saturated|depleted|revoked|locked_out|out_of_memory|segfault|panicked|not_authorized|not_authenticated|access_revoked|partial_outage|total_outage|service_unhealthy|system_failed|platform_down|app_down|site_down|gateway_down|upstream_down|dependency_down|data_loss|disk_full|connection_refused|connection_error|auth_error|payment_failed|sync_failed|backup_failed|migration_failed|runtime_error|certificate_expired|token_expired|quota_hit|compromised|breached|escalated|intervention_required|out_of_service|service_outage|system_outage|not_healthy)\s*<\//i.test(normalized)) {
    return { invalid: true, reason: 'verdict_failed' };
  }
  // Round9: inverted XML envelope (<has_issues>true</has_issues>).
  if (/<\s*(?:has_issues|issues_found|has_problem|has_problems|outage|is_outage|malfunction|failure_occurred|broken|is_broken|degraded|any_failed|went_down|not_working|nonfunctional|failing|is_failing|tests_failing|erroring|has_crash|hung|is_hung|frozen|is_frozen|unreachable|is_unreachable|disconnected|is_disconnected|halted|is_halted|in_error|has_fault|faulty|defective|inoperative|not_ready|not_ok|is_terminated|crash_loop|alerting|crashing|hanging|quota_exceeded|auth_failed|build_failed|test_failed|deploy_failed|login_failed|connection_failed|request_failed|operation_failed|execution_failed|run_failed|check_failed|verification_failed|validation_failed|is_crashing|is_hanging|has_disconnected|auth_failure|build_failure|access_denied|errors_present|exception_occurred|system_down|service_failed|api_failed|endpoint_down|has_outage|database_down|connection_lost|network_down|server_down|errors_detected|fault_detected|anomaly_detected|incident_open|alert_firing|alarm_active|capacity_exceeded|deadline_exceeded|sla_breached|circuit_open|damaged|impaired|glitching|flaky|unstable|unreliable|saturated|exhausted|depleted|memory_leak|oom|out_of_memory|segfault|panicked|terminated|revoked|locked_out|misbehaving|system_failed|platform_down|app_down|site_down|gateway_down|cache_down|queue_down|dns_failure|cert_expired|certificate_expired|token_expired|session_expired|license_expired|quota_hit|rate_limit_hit|compromised|breached|data_loss|integrity_failed|checksum_mismatch|auth_error|payment_failed|transaction_failed|delivery_failed|webhook_failed|sync_failed|backup_failed|migration_failed|rollback_required|deploy_error|runtime_error|disk_full|connection_error|connection_refused|upstream_down|dependency_down|service_unhealthy|api_down|db_down|partial_outage|total_outage|active_incident|critical_alert|intervention_required|escalated|restart_required|credentials_expired)\s*>\s*(?:true|1|yes|on)\s*<\//i.test(normalized)) {
    return { invalid: true, reason: 'verdict_failed' };
  }

  // Round12 pipeline XML envelopes (pipeline_ok false, queue_stuck true, disk_full verdicts).
  if (/<\s*(?:pipeline_ok|worker_ok|tls_ok|webhook_ok|cron_ok|queue_healthy|worker_healthy|storage_healthy|cache_healthy|all_services_up|tests_succeeded|pipeline_ready|worker_ready|queue_ready|service_ready|api_ready|db_ready|all_ready|fully_ready|production_ready|release_ready)\s*>\s*(?:false|0|no)\b/i.test(text)
    || /<\s*(?:pipeline_failed|release_failed|worker_crashed|queue_stuck|storage_full|memory_exceeded|cpu_exceeded|rate_limit_exceeded|quota_reached|budget_exceeded|dns_failed|tls_expired|queue_full|worker_down|storage_down)\s*>\s*(?:true|1|yes)\b/i.test(text)
    || /<\s*(?:status|verdict|result|outcome|state|phase|health|conclusion|decision|overall)\s*>\s*(?:pipeline_failed|quota_reached|budget_exceeded|worker_crashed|queue_stuck|storage_full|memory_exceeded|cert_expired)\b/i.test(text)) {
    return { invalid: true, reason: 'verdict_failed' };
  }

  // Round13w resource/health XML envelopes (memory_ok false, memory_full true, verdicts).
  if (/<\s*(?:memory_ok|cpu_ok|disk_ok|database_ok|network_healthy|db_healthy|api_healthy|gateway_healthy|dns_healthy|tls_healthy|email_healthy|payment_healthy|login_healthy|backup_healthy|sync_healthy|replication_healthy|cluster_ok|node_ok|host_ok|container_ok|pod_ok|process_ok|thread_ok|connection_healthy|upstream_healthy|dependency_ok|dependencies_ok|all_dependencies_ok|index_ok|search_ok|auth_healthy|session_ok|token_valid|signature_valid|certificate_valid|cert_valid|license_valid|config_ok|configuration_ok|environment_ok|runtime_ok|build_healthy|deploy_healthy|release_healthy|canary_ok|smoke_ok|e2e_ok|integration_ok|unit_ok|coverage_ok|performance_ok|latency_ok|throughput_ok|capacity_ok|resource_ok|resources_ok|quota_available|credits_available|balance_ok|funds_available|storage_available|memory_available|disk_available|cpu_available|all_checks_ok|every_check_passed|no_downtime|zero_downtime|fully_functional|fully_working|completely_healthy|totally_healthy|entirely_ok)\s*>\s*(?:false|0|no)\b/i.test(text)
    || /<\s*(?:memory_full|cpu_saturated|disk_error|database_error|network_error|latency_exceeded|connection_timeout|pool_exhausted|thread_pool_exhausted|file_not_found|service_unavailable|temporarily_unavailable|over_capacity|capacity_reached|limit_reached|limit_exceeded|threshold_exceeded|error_rate_high|high_error_rate|request_rejected|requests_rejected|access_forbidden|authentication_error|authorization_error|session_invalid|token_invalid|signature_invalid|certificate_invalid|cert_invalid|license_invalid|config_error|configuration_error|environment_error|runtime_failure|build_error|deploy_failure|release_failure|canary_failed|smoke_failed|e2e_failed|integration_failed|coverage_failed|index_corrupt|data_corrupt|data_corrupted|checksum_failed|integrity_error|replication_failed|cluster_down|node_down|host_down|container_down|pod_down|process_down|dependency_failed|dependencies_failed|upstream_failed|gateway_error|proxy_error|ssl_error|tls_failure|dns_error|email_failed|payment_error|login_error|backup_error|restore_failed|snapshot_failed|volume_full|inode_full|fd_exhausted|file_descriptors_exhausted|connection_pool_exhausted|db_connection_failed|database_unavailable|cache_unavailable|queue_unavailable|storage_unavailable|network_unavailable|api_unavailable|endpoint_unavailable|host_unavailable|node_unavailable|cluster_unavailable|maintenance_required|manual_intervention_required|human_intervention_required|attention_required|action_needed|needs_fix|requires_fix|requires_attention|critical_failure|major_failure|total_failure|complete_failure|system_error|platform_error|application_error|server_failure|client_error|internal_failure|external_failure|unknown_error|unexpected_error|unhandled_error|uncaught_error)\s*>\s*(?:true|1|yes)\b/i.test(text)
    || /<\s*(?:status|verdict|result|outcome|state|phase|health|conclusion|decision|overall)\s*>\s*(?:temporarily_unavailable|over_capacity|capacity_reached|limit_reached|limit_exceeded|threshold_exceeded|maintenance_required|attention_required|action_needed|critical_failure|major_failure|total_failure|complete_failure|system_error|database_error|network_failure|connection_failure|authentication_failure|authorization_failure|configuration_error|high_error_rate|pool_exhausted|memory_full|cpu_saturated|disk_error|file_not_found|access_forbidden|token_invalid|session_invalid|data_corrupt|replication_failed|cluster_down|node_down|dependency_failed|upstream_failed|gateway_failure|proxy_failure|ssl_failure|email_failure|restore_failed|volume_full)\b/i.test(text)) {
    return { invalid: true, reason: 'verdict_failed' };
  }

  // Round14 generic XML envelopes: any *_ok/*_healthy/... false, any
  // *_failed/*_down/... true, verdict *_failed values (deployment kin).
  if (/<\s*[A-Za-z][\w-]*?[_-](?:ok|healthy|ready|valid|available|passed|succeeded|success|successful|complete|completed|done|finished|alive|working|functional|responsive|accepted|resolved|approved|passing|stable|accessible|validated|confirmed|nominal|serving|intact|sound|okay|green|online|operational|connected|reachable|verified|authenticated|authorized)\s*>\s*(?:false|0|no)\b/i.test(text)
    || /<\s*(?!not[_-]|no[_-])[A-Za-z][\w-]*?[_-](?:failed|failure|down|expired|invalid|unavailable|unhealthy|broken|crashed|rejected|denied|blocked|full|exhausted|exceeded|timeout|timed_out|stuck|corrupt|corrupted|offline|unreachable|disconnected|halted|killed|terminated|revoked|compromised|breached|cancelled|canceled|aborted|dead|outage|failing|hung|frozen|saturated|depleted|unresponsive|incomplete|truncated|missing|stale|damaged|unstable|flaky|overloaded|throttled|rate_limited|unauthorized|forbidden|not_found|errored|crash|panic)\s*>\s*(?:true|1|yes)\b/i.test(text)
    || /<\s*(?!not[_-]|no[_-])[A-Za-z][\w-]*?[_-](?:errors|failures|exceptions|crashes|timeouts|deadlocks|outages|incidents|alerts|issues|problems)\s*>\s*[1-9]\d*\b/i.test(text)
    || /<\s*(?:status|verdict|result|outcome|state|phase|health|conclusion|decision|overall)\s*>\s*(?!not_|no_|never_)[A-Za-z][\w-]*?_(?:failed|failure|error|down|unavailable|expired|invalid|rejected|denied|blocked|timeout|timed_out|crashed|broken|unhealthy|exhausted|exceeded|full|stuck|corrupt|offline|unreachable|killed|terminated|revoked|cancelled|canceled|aborted|dead|outage|failing|errored|hung|frozen|missing|stale|damaged|unstable|overloaded|throttled|unauthorized|forbidden|not_found|crash|panic|incomplete|truncated|unresponsive|saturated|depleted|rate_limited)\b/i.test(text) || /<\s*(?:failed|failure|errored|crashed|down|unavailable|unhealthy|broken|rejected|denied|cancelled|aborted|expired|invalid|blocked|timeout|outage)\s*>\s*(?:true|yes|1)\s*<\//i.test(text) || /<\s*(?:errors|failures|exceptions|crashes|timeouts|outages|incidents|alerts|issues|problems|failed_tests|failing_tests)\s*>\s*[1-9]\d*\s*<\//i.test(text) || /<\s*(?:passed_count|success_count|tests_run|checks_run)\s*>\s*0\s*<\//i.test(text) || /<\s*(?:status|result|verdict|outcome|state|health)\s*>\s*(?:not ok|did not succeed|not successful|not working)\s*<\//i.test(text)) { // round14d XML kin; expand-0051 bare XML
    return { invalid: true, reason: 'verdict_failed' };
  }

  // Round15 camelCase XML envelopes: <deploymentOk>false</deploymentOk>
  // is the same verdict as <deployment_ok>false</deployment_ok>; the
  // round14 generic XML rules required an [_-] separator, so camelCase
  // tags/values escaped. Negated not/no/never prefixes stay valid.
  if (/<\s*(?!not[A-Z]|no[A-Z]|never[A-Z])[A-Za-z][\w]*?(?:Ok|Healthy|Ready|Valid|Available|Passed|Succeeded|Success|Successful|Complete|Completed|Done|Finished|Alive|Working|Functional|Responsive|Accepted|Resolved|Approved|Passing|Stable|Accessible|Validated|Confirmed|Nominal|Serving|Intact|Sound|Okay|Green|Online|Operational|Connected|Reachable|Verified|Authenticated|Authorized)\s*>\s*(?:false|0|no)\b/i.test(text)
    || /<\s*(?!not[A-Z]|no[A-Z]|never[A-Z])[A-Za-z][\w]*?(?:Failed|Failure|Down|Expired|Invalid|Unavailable|Unhealthy|Broken|Crashed|Rejected|Denied|Blocked|Full|Exhausted|Exceeded|Timeout|Stuck|Corrupt|Corrupted|Offline|Unreachable|Disconnected|Halted|Killed|Terminated|Revoked|Compromised|Breached|Cancelled|Canceled|Aborted|Dead|Outage|Failing|Hung|Frozen|Saturated|Depleted|Unresponsive|Incomplete|Truncated|Missing|Stale|Damaged|Unstable|Flaky|Overloaded|Throttled|Unauthorized|Forbidden|Errored|Crash|Panic)\s*>\s*(?:true|1|yes)\b/.test(text)
    || /<\s*(?!not[A-Z]|no[A-Z]|never[A-Z])[A-Za-z][\w]*?(?:Errors|Failures|Exceptions|Crashes|Timeouts|Deadlocks|Outages|Incidents|Alerts|Issues|Problems)\s*>\s*[1-9]\d*\b/.test(text)
    || /<\s*(?:[A-Za-z][\w]*?(?:Error|Failure|Exception|Crash|Timeout|Rejected|Cancelled|Dead|Outage|Incident|Alert|Issue|Problem)Count|(?:error|exception|failure|crash|timeout)Count)\s*>\s*[1-9]\d*\b/i.test(text)
    || /<\s*(?!not[A-Z]|no[A-Z]|never[A-Z])[A-Za-z][\w]*?(?:Error|Exception|Fault)\s*>\s*(?!(?:none|null|nil|n\/a|ok|success|passed)\s*<)[^<\s][^<]*<\//.test(text)
    || /<\s*error\s*>\s*(?!(?:none|null|nil|n\/a|ok|success|passed)\s*<)[^<\s][^<]*<\/error\s*>/i.test(text)
    || /<\s*(?:status|verdict|result|outcome|state|phase|health|conclusion|decision|overall)\s*>\s*(?!not[A-Z]|no[A-Z]|never[A-Z])[A-Za-z][\w]*?(?:Failed|Failure|Error|Down|Unavailable|Expired|Invalid|Rejected|Denied|Blocked|Timeout|Crashed|Broken|Unhealthy|Exhausted|Exceeded|Offline|Unreachable|Killed|Terminated|Revoked|Cancelled|Canceled|Aborted|Dead|Outage|Failing|Errored|Hung|Frozen|Missing|Stale|Damaged|Unstable|Overloaded|Throttled|Unauthorized|Forbidden|Crash|Panic|Incomplete|Truncated|Unresponsive|Saturated|Depleted)\s*<\//.test(text)) {
    return { invalid: true, reason: 'verdict_failed' };
  }

  // Whole-output parse (fenced or bare), incl. bare `false`.
  const wholeFence = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
  const { ok, value: parsed } = tolerantParse(wholeFence?.[1] ?? text);
  if (ok) {
    if (parsed === null || parsed === '' || parsed === false) {
      return { invalid: true, reason: 'empty_json_output' };
    }
    if (Array.isArray(parsed) && parsed.length === 0) return { invalid: true, reason: 'empty_json_output' };
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
      return { invalid: true, reason: 'empty_json_output' };
    }
    const reason = verdictForParsed(parsed);
    if (reason) return { invalid: true, reason };
  }
  return { invalid: false };
}
