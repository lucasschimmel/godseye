"""OpenAI Responses translation for subscription billing ("Sign in with ChatGPT" plan usage).

Hermes speaks OpenAI chat-completions to the broker. A subscription attempt must use the Responses
API (`POST /v1/responses`, `store: false`, `stream: true`) and must not send `instructions`,
`temperature`, `top_p`, `max_output_tokens`, `metadata`, `user`, `prompt`, `truncation`,
`background`, `previous_response_id` or hosted tools. The reply stream is translated back into
OpenAI chat.completion.chunk frames so the existing broker validators still decide what Hermes
receives; raw upstream bytes are retained separately for usage evidence.
"""

import json
import re

MAX_RAW_BYTES = 2 * 1024 * 1024
MAX_EVENT_BYTES = 65536
MAX_ERROR_BYTES = 16384
PATH = "/v1/responses"
# Events that carry nothing Hermes needs: lifecycle markers and reasoning summaries are dropped.
IGNORED_EVENTS = frozenset({
    "response.in_progress", "response.queued", "response.content_part.added",
    "response.content_part.done", "response.output_text.done",
    "response.function_call_arguments.done", "response.refusal.done",
    "response.output_text.annotation.added",
})
LIMIT_CODE = "subscription_sharing_usage_limit_exceeded"
UNAVAILABLE_CODES = frozenset({"subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"})


class SubscriptionError(ValueError):
    """A refused plan-usage attempt; `reason` is the broker status reason, never vendor text."""

    def __init__(self, reason: str) -> None:
        super().__init__("Subscription attempt refused")
        self.reason = reason


def error_reason(code: object) -> str:
    """Broker status reason for a Responses / plan-usage `error.code`."""
    if code == LIMIT_CODE:
        return "subscription-limit"
    if code in UNAVAILABLE_CODES:
        return "subscription-unavailable"
    if isinstance(code, str) and code.startswith("subscription_sharing_"):
        return "subscription-refused"
    return "provider-or-transport"


def refusal_reason(status: int, body: bytes) -> str:
    """Classify a pre-stream HTTP refusal: `{"error": {"code": ...}}` or `{"detail": "..."}`."""
    try:
        value = json.loads(body[:MAX_ERROR_BYTES])
    except ValueError:
        value = None
    if isinstance(value, dict) and isinstance(value.get("error"), dict):
        reason = error_reason(value["error"].get("code"))
        if reason != "provider-or-transport":
            return reason
    if isinstance(value, dict) and "detail" in value:
        if status in (401, 403):
            return "subscription-refused"
        if status == 503:
            return "subscription-unavailable"
    return "provider-or-transport"


def failure_reason(error: Exception, billing: str, default: str) -> str:
    """Broker status reason of a failed attempt: plan-usage refusals get their own reasons."""
    if isinstance(error, SubscriptionError):
        return error.reason
    status = getattr(error, "code", None)
    if billing != "subscription" or type(status) is not int or not hasattr(error, "read"):
        return default
    try:
        body = error.read(MAX_ERROR_BYTES)
    except OSError:
        body = b""  # An unreadable refusal body still classifies by its HTTP status.
    finally:
        if hasattr(error, "close"):
            error.close()
    return refusal_reason(status, body if isinstance(body, bytes) else b"")


def _text(content: object) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list) and all(isinstance(part, dict) and part.get("type") == "text"
                                         and isinstance(part.get("text"), str) for part in content):
        return "".join(part["text"] for part in content)
    raise ValueError("Only bounded text model content is qualified")


def _message(role: str, kind: str, text: str) -> dict:
    return {"type": "message", "role": role, "content": [{"type": kind, "text": text}]}


def _items(message: dict) -> list:
    role = message["role"]
    if role in ("system", "developer"):
        text = _text(message.get("content"))
        return [_message("developer", "input_text", text)] if text else []
    if role == "user":
        return [_message("user", "input_text", _text(message.get("content")))]
    if role == "assistant":
        text = _text(message.get("content"))
        items = [_message("assistant", "output_text", text)] if text else []
        for call in message.get("tool_calls") or []:
            function = call["function"]
            arguments = function.get("arguments") or "{}"
            if not isinstance(arguments, str) or not isinstance(json.loads(arguments), dict):
                raise ValueError("Unqualified assistant tool transcript")
            items.append({"type": "function_call", "call_id": call["id"], "name": function["name"],
                          "arguments": arguments})
        return items
    if role == "tool":
        return [{"type": "function_call_output", "call_id": message["tool_call_id"],
                 "output": _text(message.get("content"))}]
    raise ValueError("Unqualified model message")


def _tool_choice(choice: object) -> object:
    if choice in ("auto", "none", "required"):
        return choice
    if isinstance(choice, dict) and isinstance(choice.get("function"), dict):
        return {"type": "function", "name": choice["function"].get("name")}
    raise ValueError("Unqualified model or tool request")


def request_body(value: dict) -> bytes:
    """Translate a validated OpenAI chat body into a plan-usage Responses body.

    Only `model`, `input`, `store`, `stream` and function tools are sent: every sampling, cap or
    metadata field Hermes supplied is dropped (the allowlist already refused unknown fields).
    """
    items = [item for message in value["messages"] for item in _items(message)]
    if not any(item.get("role") == "user" for item in items):
        raise ValueError("Unqualified model transcript")
    body = {"model": value["model"], "input": items, "store": False, "stream": True}
    tools = value.get("tools") or []
    if tools:
        body["tools"] = [{"type": "function", "name": tool["function"]["name"],
                          "description": tool["function"].get("description", ""),
                          "parameters": tool["function"].get("parameters") or {"type": "object", "properties": {}}}
                         for tool in tools]
        if value.get("tool_choice") is not None:
            body["tool_choice"] = _tool_choice(value["tool_choice"])
        if isinstance(value.get("parallel_tool_calls"), bool):
            body["parallel_tool_calls"] = value["parallel_tool_calls"]
    return json.dumps(body, separators=(",", ":")).encode()


def check_model(reported: object, model: str) -> None:
    """The plan may resolve a label to a dated snapshot of the same model, never another model."""
    if reported is not None and (not isinstance(reported, str) or not (
            reported == model or re.fullmatch(re.escape(model) + r"-\d{4}-\d{2}-\d{2}", reported))):
        raise ValueError("Unqualified response model")
