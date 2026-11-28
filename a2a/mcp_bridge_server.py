"""
AI-Agent-Bridge: Self-contained Python MCP Server wrapping A2A v1.0 Peer Agents.

Replaces the unverified third-party npm reference with an authentic,
verified MCP server built on the official `mcp` Python SDK.

Tools exposed:
  - discover_a2a_agent(base_url)
  - send_a2a_task(base_url, prompt, task_id, idempotency_key, delegation_chain)
  - get_a2a_task(base_url, task_id)
  - cancel_a2a_task(base_url, task_id)

All outbound URLs pass SSRF validation and optional ALLOWED_CALLBACK_HOSTS checks.
"""

import os
import sys
import json
import time
import uuid
import urllib.request
from typing import Optional

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "antigravity-node"))

from mcp.server.mcpserver import MCPServer
from security import (
    compute_hmac_signature,
    redact_secrets,
    validate_delegation,
    validate_outbound_url,
)

mcp = MCPServer("ai-agent-bridge-a2a")


def _allowed_hosts() -> Optional[set[str]]:
    raw = os.environ.get("ALLOWED_CALLBACK_HOSTS", "").strip()
    if not raw:
        return None
    return {h.strip().lower() for h in raw.split(",") if h.strip()}


def _build_auth_headers(raw_body: bytes) -> dict[str, str]:
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    token = os.environ.get("A2A_AUTH_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"

    secret = os.environ.get("A2A_HMAC_SECRET", "").strip()
    if secret:
        ts = int(time.time())
        nonce = uuid.uuid4().hex
        headers["X-Bridge-Timestamp"] = str(ts)
        headers["X-Bridge-Nonce"] = nonce
        headers["X-Bridge-Signature"] = compute_hmac_signature(secret, ts, nonce, raw_body)

    return headers


def _post_jsonrpc(base_url: str, method: str, params: dict) -> dict:
    ok, reason = validate_outbound_url(base_url, allowed_hosts=_allowed_hosts(), resolve_dns=True)
    if not ok:
        return {"error": {"code": -32003, "message": f"Blocked unsafe target URL: {reason}"}}

    payload = json.dumps({
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4()),
        "method": method,
        "params": params,
    }).encode("utf-8")

    headers = _build_auth_headers(payload)
    req = urllib.request.Request(base_url, data=payload, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        return {"error": {"code": -32000, "message": redact_secrets(str(e))}}


@mcp.tool()
def discover_a2a_agent(base_url: str) -> str:
    """Fetch the /.well-known/agent.json A2A Agent Card from a peer agent."""
    card_url = base_url.rstrip("/") + "/.well-known/agent.json"
    ok, reason = validate_outbound_url(card_url, allowed_hosts=_allowed_hosts(), resolve_dns=True)
    if not ok:
        return json.dumps({"error": f"Blocked unsafe URL: {reason}"})

    req = urllib.request.Request(card_url, headers={"Accept": "application/json"}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.read().decode("utf-8")
    except Exception as e:
        return json.dumps({"error": redact_secrets(str(e))})


@mcp.tool()
def send_a2a_task(
    base_url: str,
    prompt: str,
    task_id: Optional[str] = None,
    idempotency_key: Optional[str] = None,
    delegation_chain: Optional[list[str]] = None,
) -> str:
    """Send a bounded, idempotent A2A message/send request to a peer bridge agent."""
    chain = delegation_chain or []
    ok, reason, updated_chain = validate_delegation({"delegation_chain": chain})
    if not ok:
        return json.dumps({"error": reason})

    tid = task_id or f"task-{uuid.uuid4().hex[:12]}"
    ikey = idempotency_key or tid
    params = {
        "id": tid,
        "idempotency_key": ikey,
        "source_agent": "antigravity-mcp",
        "delegation_chain": updated_chain,
        "hop_count": len(updated_chain),
        "message": {
            "role": "user",
            "parts": [{"type": "text", "text": prompt}],
        },
    }
    return json.dumps(_post_jsonrpc(base_url, "message/send", params), indent=2)


@mcp.tool()
def get_a2a_task(base_url: str, task_id: str) -> str:
    """Retrieve status and output of an A2A task by ID."""
    return json.dumps(_post_jsonrpc(base_url, "tasks/get", {"id": task_id}), indent=2)


@mcp.tool()
def cancel_a2a_task(base_url: str, task_id: str) -> str:
    """Cancel a non-terminal A2A task by ID."""
    return json.dumps(_post_jsonrpc(base_url, "tasks/cancel", {"id": task_id}), indent=2)


if __name__ == "__main__":
    mcp.run()