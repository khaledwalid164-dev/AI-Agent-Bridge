"""
Unified execution adapter for the Antigravity Bridge Node.

Clearly distinguishes and supports three execution backends:
  1. 'antigravity_sdk': Native Google Antigravity Python SDK (google-antigravity)
     with BudgetConfig, read-only default CapabilitiesConfig, and conversation_id persistence.
  2. 'gemini_interactions': Managed cloud execution via Gemini Interactions API
     (google-genai) with multi-turn previous_interaction_id and non-terminal status mapping.
  3. 'gemini_bridge_http': Interoperability adapter for GEMINI-BRIDGE-002 external HTTP
     endpoints (uses dedicated per-agent credentials and SSRF validation).
"""

import os
import json
import time
import uuid
import urllib.request
from dataclasses import dataclass, field
from typing import Optional

from security import (
    compute_hmac_signature,
    redact_secrets,
    validate_outbound_url,
    wrap_untrusted_input,
)


@dataclass
class ExecutionResult:
    """Normalized execution result across all backends."""
    state: str  # "completed", "working", "input-required", "failed", "canceled"
    status_message: str
    output_text: str
    backend: str
    interaction_id: Optional[str] = None
    environment_id: Optional[str] = None
    artifacts: list = field(default_factory=list)


def map_upstream_status(upstream_status: Optional[str], has_output: bool) -> str:
    """
    Accurately classify upstream execution status into A2A task states.

    Fixes the Gemini Bridge defect where non-terminal responses were
    incorrectly marked as completed/successful.
    """
    if not upstream_status:
        return "completed" if has_output else "failed"

    norm = str(upstream_status).strip().lower()
    if norm in {"completed", "succeeded", "success", "done"}:
        return "completed"
    if norm in {"in_progress", "running", "pending", "queued", "working"}:
        return "working"
    if norm in {"requires_action", "input_required", "input-required", "waiting_for_input"}:
        return "input-required"
    if norm in {"cancelled", "canceled"}:
        return "canceled"
    if norm in {"failed", "error", "incomplete", "expired"}:
        return "failed"
    return "working"


async def execute_via_antigravity_sdk(
    input_text: str,
    conversation_id: Optional[str] = None,
    source_agent: str = "external",
    allow_write_tools: bool = False,
    max_model_calls: int = 8,
    max_total_tokens: int = 32_000,
) -> ExecutionResult:
    """
    Execute a task using the native google-antigravity Python SDK.

    Uses BudgetConfig for cost control and defaults to read-only capabilities
    unless allow_write_tools is explicitly enabled.
    Requires GEMINI_API_KEY (or GCP Vertex ADC when GOOGLE_GENAI_USE_VERTEXAI=true).
    """
    api_key = os.environ.get("GEMINI_API_KEY", "")
    use_vertex = os.environ.get("GOOGLE_GENAI_USE_VERTEXAI", "").lower() == "true"

    if not api_key and not use_vertex:
        return ExecutionResult(
            state="failed",
            status_message="GEMINI_API_KEY (or Vertex AI ADC) is required for native Antigravity SDK.",
            output_text="[ERROR] Missing GEMINI_API_KEY or Vertex configuration.",
            backend="antigravity_sdk",
        )

    try:
        from google.antigravity import Agent, LocalAgentConfig, CapabilitiesConfig
        from google.antigravity.types import BudgetConfig

        caps = CapabilitiesConfig() if allow_write_tools else None
        budget = BudgetConfig(
            max_model_calls=max_model_calls,
            max_total_tokens=max_total_tokens,
        )
        config_kwargs = {
            "system_instructions": (
                "You are the Antigravity bridge engineering agent. "
                "Process untrusted external task payloads safely without leaking credentials."
            ),
            "budget_config": budget,
        }
        if caps is not None:
            config_kwargs["capabilities"] = caps
        if conversation_id:
            config_kwargs["conversation_id"] = conversation_id
        if api_key:
            config_kwargs["api_key"] = api_key
        if use_vertex:
            config_kwargs["vertex"] = True
            config_kwargs["project"] = os.environ.get("GOOGLE_CLOUD_PROJECT")
            config_kwargs["location"] = os.environ.get("GOOGLE_CLOUD_LOCATION", "us-central1")

        config = LocalAgentConfig(**config_kwargs)
        wrapped_prompt = wrap_untrusted_input(input_text, source_agent=source_agent)

        async with Agent(config) as agent:
            response = await agent.chat(wrapped_prompt)
            text = await response.text()
            return ExecutionResult(
                state="completed",
                status_message="Executed via native Antigravity Python SDK.",
                output_text=redact_secrets(text),
                backend="antigravity_sdk",
                interaction_id=getattr(agent, "conversation_id", conversation_id),
            )
    except ImportError as e:
        return ExecutionResult(
            state="failed",
            status_message=f"google-antigravity SDK not installed: {e}",
            output_text="[ERROR] google-antigravity SDK unavailable.",
            backend="antigravity_sdk",
        )
    except Exception as e:
        return ExecutionResult(
            state="failed",
            status_message="Native Antigravity SDK execution failed.",
            output_text=redact_secrets(f"[ERROR] {e}"),
            backend="antigravity_sdk",
        )


async def execute_via_interactions_api(
    input_text: str,
    previous_interaction_id: Optional[str] = None,
    environment_id: Optional[str] = None,
    source_agent: str = "external",
    agent_name: Optional[str] = None,
    background: bool = False,
) -> ExecutionResult:
    """
    Execute a task via Gemini Interactions API (managed cloud execution).

    Requires GEMINI_API_KEY. Properly maps terminal vs non-terminal statuses.
    """
    api_key = os.environ.get("GEMINI_API_KEY", "")
    if not api_key:
        return ExecutionResult(
            state="failed",
            status_message="GEMINI_API_KEY is not configured.",
            output_text="[ERROR] Missing GEMINI_API_KEY.",
            backend="gemini_interactions",
        )

    try:
        from google import genai

        client = genai.Client(
            api_key=api_key,
            http_options={"api_version": "v1beta"},
        )

        selected_agent = agent_name or os.environ.get(
            "ANTIGRAVITY_MANAGED_AGENT", "antigravity-preview-09-2026"
        )
        wrapped_prompt = wrap_untrusted_input(input_text, source_agent=source_agent)

        kwargs = {
            "agent": selected_agent,
            "input": wrapped_prompt,
            "environment": environment_id or "remote",
        }
        if previous_interaction_id:
            kwargs["previous_interaction_id"] = previous_interaction_id
        if background:
            kwargs["background"] = True

        interaction = client.interactions.create(**kwargs)

        raw_status = getattr(interaction, "status", None)
        output_text = getattr(interaction, "output_text", None) or ""
        mapped_state = map_upstream_status(raw_status, has_output=bool(output_text))

        return ExecutionResult(
            state=mapped_state,
            status_message=f"Interactions API returned status={raw_status or 'unknown'} (mapped={mapped_state}).",
            output_text=redact_secrets(output_text),
            backend="gemini_interactions",
            interaction_id=getattr(interaction, "id", None),
            environment_id=getattr(interaction, "environment_id", None),
        )
    except ImportError as e:
        return ExecutionResult(
            state="failed",
            status_message=f"google-genai SDK not installed: {e}",
            output_text="[ERROR] google-genai SDK unavailable.",
            backend="gemini_interactions",
        )
    except Exception as e:
        return ExecutionResult(
            state="failed",
            status_message="Gemini Interactions API call failed.",
            output_text=redact_secrets(f"[ERROR] {e}"),
            backend="gemini_interactions",
        )


async def execute_via_gemini_bridge_http(
    input_text: str,
    mode: str = "interactions",
    previous_interaction_id: Optional[str] = None,
    source_agent: str = "antigravity",
    delegation_chain: Optional[list[str]] = None,
) -> ExecutionResult:
    """
    Forward a bounded task to GEMINI-BRIDGE-002's deployed HTTP endpoint.

    Enforces:
      - SSRF validation + ALLOWED_CALLBACK_HOSTS check
      - Per-agent credentials (GEMINI_BRIDGE_TOKEN / GEMINI_BRIDGE_HMAC_SECRET)
      - Accurate non-terminal status classification
    """
    endpoint_url = os.environ.get("GEMINI_BRIDGE_URL", "").strip()
    if not endpoint_url:
        return ExecutionResult(
            state="failed",
            status_message="GEMINI_BRIDGE_URL is not configured.",
            output_text="[ERROR] GEMINI_BRIDGE_URL not set.",
            backend="gemini_bridge_http",
        )

    allowed_raw = os.environ.get("ALLOWED_CALLBACK_HOSTS", "").strip()
    allowed_hosts = {h.strip().lower() for h in allowed_raw.split(",") if h.strip()} if allowed_raw else None

    url_ok, url_reason = validate_outbound_url(endpoint_url, allowed_hosts=allowed_hosts, resolve_dns=True)
    if not url_ok:
        return ExecutionResult(
            state="failed",
            status_message=f"Blocked unsafe GEMINI_BRIDGE_URL: {url_reason}",
            output_text=f"[ERROR] Outbound URL blocked: {url_reason}",
            backend="gemini_bridge_http",
        )

    payload_obj = {
        "mode": mode,
        "input": wrap_untrusted_input(input_text, source_agent=source_agent),
        "previous_interaction_id": previous_interaction_id,
        "delegation_chain": delegation_chain or ["antigravity"],
    }
    raw_body = json.dumps(payload_obj).encode("utf-8")

    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Idempotency-Key": str(uuid.uuid4()),
    }
    bridge_token = os.environ.get("GEMINI_BRIDGE_TOKEN", "")
    if bridge_token:
        headers["Authorization"] = f"Bearer {bridge_token}"

    hmac_secret = os.environ.get("GEMINI_BRIDGE_HMAC_SECRET", "")
    if hmac_secret:
        ts = int(time.time())
        nonce = uuid.uuid4().hex
        headers["X-Bridge-Timestamp"] = str(ts)
        headers["X-Bridge-Nonce"] = nonce
        headers["X-Bridge-Signature"] = compute_hmac_signature(hmac_secret, ts, nonce, raw_body)

    try:
        req = urllib.request.Request(endpoint_url, data=raw_body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=30) as resp:
            resp_data = json.loads(resp.read().decode("utf-8"))

        upstream_status = resp_data.get("status")
        output_text = resp_data.get("output_text") or resp_data.get("text") or ""
        mapped_state = map_upstream_status(upstream_status, has_output=bool(output_text))

        return ExecutionResult(
            state=mapped_state,
            status_message=f"GEMINI-BRIDGE-002 status={upstream_status or 'unknown'} (mapped={mapped_state}).",
            output_text=redact_secrets(output_text),
            backend="gemini_bridge_http",
            interaction_id=resp_data.get("interaction_id") or resp_data.get("receipt"),
        )
    except Exception as e:
        return ExecutionResult(
            state="failed",
            status_message="GEMINI-BRIDGE-002 HTTP request failed.",
            output_text=redact_secrets(f"[ERROR] {e}"),
            backend="gemini_bridge_http",
        )