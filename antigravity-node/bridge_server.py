"""
AI-Agent-Bridge: Hardened Antigravity Node — A2A v1.0 Server.

Supports:
  - A2A v1.0 JSON-RPC methods:
      * message/send (canonical A2A v1.0)
      * tasks/send (compatibility alias)
      * tasks/get
      * tasks/cancel
      * agent/authenticatedExtendedCard
  - Discovery & health endpoints:
      * GET /.well-known/agent.json
      * GET /health
      * GET /a2a/agent/authenticatedExtendedCard (authenticated)
  - Security controls:
      * Fail-closed Bearer / HMAC-SHA256 auth + timestamp/nonce replay defense
      * Atomic SQLite idempotency & state transition persistence
      * Bounded delegation & cycle detection
      * SSRF-validated outbound Slack/webhook notifications
      * Daily quota cap & input size bounds
"""

import os
import json
import time
import hashlib
import asyncio
import logging
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional

from storage import BridgeStorage
from security import (
    MAX_HTTP_BODY_BYTES,
    redact_secrets,
    validate_delegation,
    validate_input_text,
    validate_outbound_url,
    verify_request_auth,
)
from antigravity_adapter import (
    ExecutionResult,
    execute_via_antigravity_sdk,
    execute_via_gemini_bridge_http,
    execute_via_interactions_api,
)

PORT = int(os.environ.get("PORT", 8080))
DEFAULT_BACKEND = os.environ.get("ANTIGRAVITY_BACKEND", "gemini_interactions")
MAX_DAILY_CALLS = int(os.environ.get("MAX_DAILY_CALLS", 50))
SLACK_WEBHOOK_URL = os.environ.get("SLACK_WEBHOOK_URL", "")

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("antigravity-bridge")

_default_storage: Optional[BridgeStorage] = None


def get_storage() -> BridgeStorage:
    global _default_storage
    if _default_storage is None:
        _default_storage = BridgeStorage()
    return _default_storage


async def notify_slack(message: str) -> bool:
    """Send an SSRF-validated notification to Slack if SLACK_WEBHOOK_URL is configured."""
    webhook_url = os.environ.get("SLACK_WEBHOOK_URL", SLACK_WEBHOOK_URL).strip()
    if not webhook_url:
        logger.info("Slack notification skipped (SLACK_WEBHOOK_URL not configured).")
        return False

    ok, reason = validate_outbound_url(
        webhook_url,
        allowed_hosts={"hooks.slack.com"},
        resolve_dns=True,
    )
    if not ok:
        logger.warning("Blocked unsafe SLACK_WEBHOOK_URL: %s", reason)
        return False

    try:
        payload = json.dumps({"text": redact_secrets(message)}).encode("utf-8")
        req = urllib.request.Request(
            webhook_url,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10):
            pass
        logger.info("Slack notification sent.")
        return True
    except Exception as e:
        logger.warning("Slack notification failed: %s", redact_secrets(str(e)))
        return False


def _extract_input_text(params: dict) -> str:
    """Extract concatenated text from A2A message parts or fallback input field."""
    parts = params.get("message", {}).get("parts", [])
    chunks = []
    if isinstance(parts, list):
        for part in parts:
            if isinstance(part, dict) and part.get("type") == "text":
                chunks.append(str(part.get("text", "")))
            elif isinstance(part, dict) and "text" in part:
                chunks.append(str(part.get("text", "")))
    text = "".join(chunks).strip()
    if not text:
        raw_input = params.get("input", "")
        text = str(raw_input).strip() if raw_input else ""
    return text


async def _dispatch_backend(
    backend: str,
    input_text: str,
    previous_interaction_id: Optional[str],
    environment_id: Optional[str],
    source_agent: str,
    delegation_chain: list[str],
) -> ExecutionResult:
    if backend == "antigravity_sdk":
        return await execute_via_antigravity_sdk(
            input_text=input_text,
            conversation_id=previous_interaction_id,
            source_agent=source_agent,
        )
    if backend == "gemini_bridge_http":
        return await execute_via_gemini_bridge_http(
            input_text=input_text,
            previous_interaction_id=previous_interaction_id,
            source_agent=source_agent,
            delegation_chain=delegation_chain,
        )
    return await execute_via_interactions_api(
        input_text=input_text,
        previous_interaction_id=previous_interaction_id,
        environment_id=environment_id,
        source_agent=source_agent,
    )


async def handle_a2a_request(
    request_body: dict,
    storage: Optional[BridgeStorage] = None,
    headers: Optional[dict] = None,
    raw_body: Optional[bytes] = None,
    require_auth: Optional[bool] = None,
) -> dict:
    """
    Process an A2A v1.0 JSON-RPC 2.0 request.

    When headers/raw_body are supplied (or require_auth=True), enforces authentication
    before executing any privileged method.
    """
    store = storage or get_storage()

    if not isinstance(request_body, dict) or request_body.get("jsonrpc") != "2.0":
        return {
            "jsonrpc": "2.0",
            "id": request_body.get("id") if isinstance(request_body, dict) else None,
            "error": {"code": -32600, "message": "Invalid Request: jsonrpc must be '2.0'."},
        }

    req_id = request_body.get("id")
    method = request_body.get("method", "")
    params = request_body.get("params") or {}
    if not isinstance(params, dict):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32602, "message": "Invalid params: expected JSON object."},
        }

    if headers is not None or require_auth:
        body_bytes = raw_body if raw_body is not None else json.dumps(request_body).encode("utf-8")
        auth_ok, _, auth_msg = verify_request_auth(
            headers=headers or {},
            raw_body=body_bytes,
            storage=store,
            now_epoch=int(time.time()),
            require_auth=require_auth,
        )
        if not auth_ok:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32001, "message": auth_msg},
            }

    if method in ("message/send", "tasks/send"):
        input_text = _extract_input_text(params)
        if not input_text:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": "Missing task input text in message.parts or input."},
            }

        input_ok, input_err = validate_input_text(input_text)
        if not input_ok:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32602, "message": input_err},
            }

        delegation_ok, delegation_err, updated_chain = validate_delegation(params)
        if not delegation_ok:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32003, "message": delegation_err},
            }

        task_id = str(params.get("id") or f"task-{int(time.time() * 1000)}")
        idempotency_key = str(params.get("idempotency_key") or task_id)
        backend = str(params.get("backend") or os.environ.get("ANTIGRAVITY_BACKEND", DEFAULT_BACKEND))
        source_agent = str(params.get("source_agent") or "external")

        canonical_payload = json.dumps(
            {"id": task_id, "input": input_text, "backend": backend},
            sort_keys=True,
        )
        request_hash = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

        claim_status, task_record = store.acquire_idempotency_or_get(
            task_id=task_id,
            idempotency_key=idempotency_key,
            request_hash=request_hash,
            input_text=input_text,
            backend=backend,
        )
        if claim_status == "duplicate":
            return {"jsonrpc": "2.0", "id": req_id, "result": task_record}
        if claim_status == "conflict":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": -32009,
                    "message": "Idempotency conflict: task_id or idempotency_key already bound to different payload.",
                },
            }

        max_calls = int(os.environ.get("MAX_DAILY_CALLS", MAX_DAILY_CALLS))
        quota_ok, current_count = store.check_and_increment_daily_quota(max_calls)
        if not quota_ok:
            failed_task = store.update_task_result(
                task_id=task_id,
                state="failed",
                status_message=f"Daily quota limit reached ({current_count}/{max_calls}).",
                output_text="[ERROR] Daily execution quota exceeded.",
            )
            return {"jsonrpc": "2.0", "id": req_id, "result": failed_task}

        result = await _dispatch_backend(
            backend=backend,
            input_text=input_text,
            previous_interaction_id=params.get("previous_interaction_id"),
            environment_id=params.get("environment_id"),
            source_agent=source_agent,
            delegation_chain=updated_chain,
        )

        updated_task = store.update_task_result(
            task_id=task_id,
            state=result.state,
            status_message=result.status_message,
            output_text=result.output_text,
            interaction_id=result.interaction_id,
            environment_id=result.environment_id,
            artifacts=result.artifacts,
        )

        await notify_slack(
            f"Antigravity Bridge Task `{task_id}` -> {updated_task['status']['state']} "
            f"(backend={backend})"
        )

        return {"jsonrpc": "2.0", "id": req_id, "result": updated_task}

    if method == "tasks/get":
        task_id = str(params.get("id") or "")
        if not task_id:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Missing task id."}}
        task = store.get_task(task_id)
        if not task:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": f"Task '{task_id}' not found."}}
        return {"jsonrpc": "2.0", "id": req_id, "result": task}

    if method == "tasks/cancel":
        task_id = str(params.get("id") or "")
        if not task_id:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": "Missing task id."}}
        cancel_status, task = store.cancel_task(task_id)
        if cancel_status == "not_found":
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32602, "message": f"Task '{task_id}' not found."}}
        if cancel_status == "already_terminal":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {
                    "code": -32004,
                    "message": f"Task '{task_id}' is already in terminal state '{task['status']['state']}'.",
                },
            }
        return {"jsonrpc": "2.0", "id": req_id, "result": task}

    if method == "agent/authenticatedExtendedCard":
        card_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent_card.json")
        with open(card_path, "r", encoding="utf-8") as f:
            card = json.load(f)
        return {"jsonrpc": "2.0", "id": req_id, "result": card}

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method '{method}' not found."},
    }


def make_handler(storage: BridgeStorage):
    """Create a thread-safe HTTP request handler bound to a BridgeStorage instance."""

    class A2AHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/.well-known/agent.json":
                card_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent_card.json")
                with open(card_path, "r", encoding="utf-8") as f:
                    card = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(card.encode("utf-8"))
                return

            if self.path == "/health":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"status": "healthy", "agent": "antigravity-bridge", "version": "0.2.0"}).encode("utf-8"))
                return

            if self.path == "/a2a/agent/authenticatedExtendedCard":
                auth_ok, code, msg = verify_request_auth(dict(self.headers), b"", storage, int(time.time()))
                if not auth_ok:
                    self.send_response(code)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"error": msg}).encode("utf-8"))
                    return
                card_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent_card.json")
                with open(card_path, "r", encoding="utf-8") as f:
                    card = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(card.encode("utf-8"))
                return

            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            try:
                content_length = int(self.headers.get("Content-Length", 0))
            except ValueError:
                self.send_response(400)
                self.end_headers()
                return

            if content_length <= 0 or content_length > MAX_HTTP_BODY_BYTES:
                self.send_response(413 if content_length > MAX_HTTP_BODY_BYTES else 400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": "Invalid or oversized Content-Length."}).encode("utf-8"))
                return

            raw_body = self.rfile.read(content_length)
            auth_ok, code, msg = verify_request_auth(dict(self.headers), raw_body, storage, int(time.time()))
            if not auth_ok:
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"error": msg}).encode("utf-8"))
                return

            try:
                req_json = json.loads(raw_body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}).encode("utf-8")
                )
                return

            result = asyncio.run(handle_a2a_request(req_json, storage=storage))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(result).encode("utf-8"))

        def log_message(self, format, *args):
            logger.info("HTTP %s", args[0])

    return A2AHandler


def run_server(host: str = "0.0.0.0", port: int = PORT):
    """Run the multithreaded A2A HTTP server."""
    storage = get_storage()
    server = ThreadingHTTPServer((host, port), make_handler(storage))
    logger.info("Antigravity A2A v1.0 Server listening on %s:%s", host, port)
    server.serve_forever()


if __name__ == "__main__":
    run_server()