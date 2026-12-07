"""Fixed provider destinations, request shapes and price-derived reservations (ADR-026)."""

import json
import re
import time
import uuid
from urllib.parse import urlsplit

PROVIDERS = {
    "openai": {"host": "api.openai.com", "path": "/v1/chat/completions", "shape": "openai",
               "requestIdHeader": "x-request-id"},
    "anthropic": {"host": "api.anthropic.com", "path": "/v1/messages", "shape": "anthropic",
                  "requestIdHeader": "request-id"},
    "gemini": {"host": "generativelanguage.googleapis.com", "path": "/v1beta/openai/chat/completions",
               "shape": "openai-compatible", "requestIdHeader": "x-request-id"},
    "mistral": {"host": "api.mistral.ai", "path": "/v1/chat/completions", "shape": "openai-compatible",
                "requestIdHeader": "x-request-id"},
    "openrouter": {"host": "openrouter.ai", "path": "/api/v1/chat/completions", "shape": "openai-compatible",
                   "requestIdHeader": "x-request-id"},
}
DEFAULT_PROVIDER = "openai"
ANTHROPIC_VERSION = "2023-06-01"
MICROS_PER_MILLION_TOKENS = 1_000_000
MAX_RATE_MICROS_PER_MILLION = 10_000_000_000
MAX_CONTEXT_TOKENS = 10_000_000
# Backward compatibility only: the former fixed gpt-6-luna constants ($0.10 / $0.50 per million).
LEGACY_PRICE = {"model": "gpt-6-luna", "inputMicrosPerMillion": 100_000, "outputMicrosPerMillion": 500_000}
OPENAI_ONLY_FIELDS = ("service_tier", "reasoning_effort", "store")
MODEL_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")
# Strict top-level allowlist for every provider: anything else could reroute or widen the paid call
# (e.g. OpenRouter `models`/`route`/`plugins`/`provider`) past the frozen price and cost bound.
FORWARDED_FIELDS = frozenset({"model", "messages", "tools", "tool_choice", "stream", "stream_options",
                              "temperature", "top_p", "stop", "parallel_tool_calls"})
# Accepted from Hermes but always overwritten (openai) or dropped (other providers), never forwarded as sent.
NORMALIZED_FIELDS = frozenset({"max_tokens", "max_completion_tokens", "max_output_tokens", "n", *OPENAI_ONLY_FIELDS})
COMPATIBLE_REASONING_KEYS = ("reasoning", "reasoning_details")
MAX_STREAM_BYTES = 2 * 1024 * 1024
# The broker's own request body bound; plan usage has no price-derived input allowance.
MAX_SUBSCRIPTION_INPUT_BYTES = 262144
MAX_FRAME_BYTES = 65536


def check_fields(value: dict) -> None:
    if set(value) - FORWARDED_FIELDS - NORMALIZED_FIELDS:
        raise ValueError("Unknown model request field")


def provider_of(request: dict) -> str:
    provider = request["profile"].get("provider", DEFAULT_PROVIDER)
    if provider not in PROVIDERS:
        raise ValueError("Unqualified model provider")
    return provider


BILLING_MODES = ("api", "subscription")
# Only OpenAI offers a sanctioned plan-usage programme; every other provider stays API-key only.
SUBSCRIPTION_PROVIDERS = ("openai",)
SUBSCRIPTION_PATH = "/v1/responses"


def billing_of(request: dict) -> str:
    """API key (default) or owner subscription plan; a subscription is refused off OpenAI."""
    billing = request["profile"].get("billing", "api")
    if billing not in BILLING_MODES:
        raise ValueError("Unqualified billing mode")
    if billing == "subscription" and provider_of(request) not in SUBSCRIPTION_PROVIDERS:
        raise ValueError("Unqualified billing mode")
    return billing


def validate_pricing(request: dict) -> None:
    """API billing needs a complete frozen price; subscription billing must carry none."""
    if billing_of(request) == "subscription":
        if request.get("price") is not None:
            raise ValueError("Unqualified billing mode")
        return
    rates(request)


def validate_model(request: dict) -> None:
    model = request["profile"].get("model")
    if not isinstance(model, str) or not MODEL_LABEL.fullmatch(model):
        raise ValueError("Unqualified model label")


def rates(request: dict) -> tuple[int, int]:
    """Return (input, output) micros per million tokens; a zero or missing rate refuses."""
    price = request.get("price")
    if price is None:
        if provider_of(request) == "openai" and request["profile"].get("model") == LEGACY_PRICE["model"]:
            return LEGACY_PRICE["inputMicrosPerMillion"], LEGACY_PRICE["outputMicrosPerMillion"]
        raise ValueError("Unpriced model attempt")
    required = {"priceId", "inputMicrosPerMillion", "outputMicrosPerMillion"}
    if not isinstance(price, dict) or not required <= set(price) <= required | {"longContextAboveTokens"}:
        raise ValueError("Unpriced model attempt")
    if not isinstance(price["priceId"], str) or str(uuid.UUID(price["priceId"])) != price["priceId"]:
        raise ValueError("Unpriced model attempt")
    values = (price["inputMicrosPerMillion"], price["outputMicrosPerMillion"])
    if any(type(rate) is not int or not 0 < rate <= MAX_RATE_MICROS_PER_MILLION for rate in values):
        raise ValueError("Unpriced model attempt")
    long_context_threshold(request)
    return values


def long_context_threshold(request: dict) -> int | None:
    """Prompt tokens past which the provider bills the higher long-context tier (ADR-027)."""
    price = request.get("price")
    value = price.get("longContextAboveTokens") if isinstance(price, dict) else None
    if value is None:
        return None
    if type(value) is not int or not 1 <= value <= MAX_CONTEXT_TOKENS:
        raise ValueError("Unpriced model attempt")
    return value


def output_reservation(request: dict) -> int:
    """Conservative (ceil) micros for the full admitted output allowance."""
    _, output_rate = rates(request)
    tokens = request["profile"]["limits"]["maxOutputTokens"]
    return -(-tokens * output_rate // MICROS_PER_MILLION_TOKENS)


def input_allowance(request: dict, overhead_tokens: int) -> int:
    """UTF-8 bytes (an upper bound on tokens) still affordable once the output is reserved.

    With a long-context tier the prompt must also stay at or below its threshold, so the standard
    rates used for the reservation always bound the real charge. Subscription usage is not
    metered per token: only the broker's fixed request byte bound applies.
    """
    if billing_of(request) == "subscription":
        return MAX_SUBSCRIPTION_INPUT_BYTES
    input_rate, _ = rates(request)
    remaining = request["profile"]["limits"]["maxCostMicros"] - output_reservation(request)
    allowance = remaining * MICROS_PER_MILLION_TOKENS // input_rate - overhead_tokens
    threshold = long_context_threshold(request)
    return allowance if threshold is None else min(allowance, threshold - overhead_tokens)


def attempt_reservation(request: dict, body_bytes: int, overhead_tokens: int) -> int:
    """Conservative (ceil) micros reserved for one physical attempt; plan usage reserves none."""
    if billing_of(request) == "subscription":
        return 0
    input_rate, output_rate = rates(request)
    tokens = request["profile"]["limits"]["maxOutputTokens"]
    total = (body_bytes + overhead_tokens) * input_rate + tokens * output_rate
    return -(-total // MICROS_PER_MILLION_TOKENS)


def target(provider: str, fixture_base: str | None, billing: str = "api") -> str:
    """The fixed HTTPS destination, or the explicit 127.0.0.1 fixture origin plus the provider path.

    Subscription billing keeps the same host and uses the Responses path."""
    entry = PROVIDERS[provider]
    path = SUBSCRIPTION_PATH if billing == "subscription" else entry["path"]
    if fixture_base is None:
        return "https://" + entry["host"] + path
    value = urlsplit(fixture_base)
    if (value.scheme != "http" or value.hostname != "127.0.0.1" or not value.port
            or value.path.rstrip("/") != "/v1" or value.username or value.password
            or value.query or value.fragment):
        raise ValueError("Invalid explicit local model fixture")
    return f"http://127.0.0.1:{value.port}" + path


ECHOED_MODEL = re.compile(r"[A-Za-z0-9._:/-]{1,128}")


def model_matcher(provider: str, label: str):
    """Which echoed reply `model` is acceptable. The broker fixes the outgoing model itself, so an
    echo grants no authority: OpenAI stays exact, Anthropic is the label or a dated snapshot of it,
    OpenRouter must echo the label or an extension of it, and Gemini/Mistral may echo any bounded
    id (version suffix) or none."""
    if provider == "openai":
        return lambda echoed: echoed == label
    if provider == "anthropic":
        return lambda echoed: isinstance(echoed, str) and (echoed == label or echoed.startswith(label + "-"))

    def bounded(echoed: object) -> bool:
        return isinstance(echoed, str) and ECHOED_MODEL.fullmatch(echoed) is not None

    if provider == "openrouter":
        return lambda echoed: echoed is None or (bounded(echoed) and echoed.startswith(label))
    return lambda echoed: echoed is None or bounded(echoed)


def headers(provider: str, key: str) -> dict:
    if provider == "anthropic":
        return {"Content-Type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION}
    return {"Content-Type": "application/json", "Authorization": "Bearer " + key}


def compatible_body(provider: str, value: dict, limit: int) -> bytes:
    """Shape an already validated OpenAI chat body for an OpenAI or OpenAI-compatible provider."""
    check_fields(value)
    value = {key: item for key, item in value.items() if key in FORWARDED_FIELDS}
    if provider == "openai":
        value["max_completion_tokens"] = limit
        value["n"], value["service_tier"], value["reasoning_effort"] = 1, "default", "none"
        value["store"] = False
    else:
        value["max_tokens"] = limit  # `n` was validated to 1, every compatible provider's default.
        if provider == "openrouter":
            value["usage"] = {"include": True}
    return json.dumps(value, separators=(",", ":")).encode()


class ReasoningStripped:
    """Response-like view of an OpenAI-compatible SSE stream with reasoning delta keys removed.

    OpenRouter (and some compatible routes) stream `reasoning` / `reasoning_details` objects that
    Hermes must never receive. Frames are rewritten before the existing validators see them;
    read1 returns b'' only at upstream EOF, so framing, size, stop and deadline checks stay theirs.
    """

    def __init__(self, response, stop, deadline: float) -> None:
        self.response, self.stop, self.deadline = response, stop, deadline
        self.headers = {"Content-Type": "text/event-stream"}
        self.pending, self.total = b"", 0

    def read1(self, _count: int) -> bytes:
        while not self.stop.is_set() and time.time() < self.deadline:
            chunk = self.response.read1(4096)
            if not chunk:
                rest, self.pending = self.pending, b""
                return rest
            self.total += len(chunk)
            if self.total > MAX_STREAM_BYTES:
                raise ValueError("Model response exceeds its transport bound")
            self.pending = (self.pending + chunk).replace(b"\r\n", b"\n")
            output = []
            while b"\n\n" in self.pending:
                frame, self.pending = self.pending.split(b"\n\n", 1)
                output.append(strip_reasoning(frame) + b"\n\n")
            if len(self.pending) > MAX_FRAME_BYTES:
                raise ValueError("Model response frame exceeds its bound")
            if output:
                return b"".join(output)
        return b""


def strip_reasoning(frame: bytes) -> bytes:
    """Drop reasoning keys from each choice delta; other frames pass through for validation."""
    lines = frame.decode("utf-8", errors="strict").splitlines()
    data = "\n".join(line[5:].lstrip() for line in lines if line.startswith("data:"))
    if not data or data == "[DONE]":
        return frame
    value = json.loads(data)
    if not isinstance(value, dict) or not isinstance(value.get("choices"), list):
        return frame
    for choice in value["choices"]:
        delta = choice.get("delta") if isinstance(choice, dict) else None
        if isinstance(delta, dict):
            for key in COMPATIBLE_REASONING_KEYS:
                delta.pop(key, None)
    return b"data: " + json.dumps(value, separators=(",", ":")).encode()
