"""Native Anthropic Messages translation for the Hermes broker (ADR-026). No OpenAI shim.

Hermes speaks OpenAI chat-completions to the broker. Requests are translated to the Messages API,
and replies are translated back into OpenAI chat.completion(.chunk) documents so the existing
broker validators still decide what Hermes receives. Raw upstream bytes are retained separately
for usage evidence.
"""

import io
import json
import time

MAX_RAW_BYTES = 2 * 1024 * 1024
MAX_EVENT_BYTES = 65536
FINISH_REASONS = {"end_turn": "stop", "stop_sequence": "stop", "tool_use": "tool_calls",
                  "max_tokens": "length", "refusal": "content_filter"}


def _text(content: object) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list) and all(isinstance(part, dict) and part.get("type") == "text"
                                         and isinstance(part.get("text"), str) for part in content):
        return "".join(part["text"] for part in content)
    raise ValueError("Only bounded text model content is qualified")


def _append(messages: list, role: str, blocks: list) -> None:
    """Merge consecutive same-role turns; tool results must share one user turn."""
    if not blocks:
        return
    if messages and messages[-1]["role"] == role:
        messages[-1]["content"].extend(blocks)
    else:
        messages.append({"role": role, "content": blocks})


def _tool_use(call: dict) -> dict:
    function = call["function"]
    arguments = function.get("arguments") or "{}"
    parsed = json.loads(arguments) if isinstance(arguments, str) else None
    if not isinstance(parsed, dict):
        raise ValueError("Unqualified assistant tool transcript")
    return {"type": "tool_use", "id": call["id"], "name": function["name"], "input": parsed}


def _tool_choice(choice: object) -> dict | None:
    if choice is None:
        return None
    if choice in ("auto", "none"):
        return {"type": choice}
    if choice == "required":
        return {"type": "any"}
    if isinstance(choice, dict) and isinstance(choice.get("function"), dict):
        return {"type": "tool", "name": choice["function"].get("name")}
    raise ValueError("Unqualified model or tool request")


def request_body(value: dict, limit: int) -> bytes:
    """Translate a validated OpenAI chat body into an Anthropic Messages body."""
    system, messages = [], []
    for message in value["messages"]:
        role = message["role"]
        if role in ("system", "developer"):
            text = _text(message.get("content"))
            if text:
                system.append(text)
        elif role == "user":
            text = _text(message.get("content"))
            _append(messages, "user", [{"type": "text", "text": text}] if text else [])
        elif role == "assistant":
            text = _text(message.get("content"))
            blocks = [{"type": "text", "text": text}] if text else []
            blocks += [_tool_use(call) for call in message.get("tool_calls") or []]
            _append(messages, "assistant", blocks)
        elif role == "tool":
            _append(messages, "user", [{"type": "tool_result", "tool_use_id": message["tool_call_id"],
                                        "content": _text(message.get("content"))}])
        else:
            raise ValueError("Unqualified model message")
    if not messages:
        raise ValueError("Unqualified model transcript")
    body = {"model": value["model"], "max_tokens": limit, "messages": messages}
    if system:
        body["system"] = "\n\n".join(system)
    tools = value.get("tools") or []
    if tools:
        body["tools"] = [{"name": tool["function"]["name"], "description": tool["function"].get("description", ""),
                          "input_schema": tool["function"].get("parameters") or {"type": "object", "properties": {}}}
                         for tool in tools]
        choice = _tool_choice(value.get("tool_choice"))
        if choice is not None:
            body["tool_choice"] = choice
    if value.get("stream") is True:
        body["stream"] = True
    return json.dumps(body, separators=(",", ":")).encode()


def check_model(reported: object, model: str) -> None:
    """Anthropic may resolve an alias to a dated snapshot of the same model, never another model."""
    if not isinstance(reported, str) or not (reported == model or reported.startswith(model + "-")):
        raise ValueError("Unqualified response model")


def _usage(usage: dict) -> dict:
    prompt = sum(usage.get(key) or 0 for key in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
    completion = usage.get("output_tokens") or 0
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}


def _finish(reason: object) -> str:
    if reason not in FINISH_REASONS:
        raise ValueError("Invalid model completion reason")
    return FINISH_REASONS[reason]


def completion(raw: bytes, model: str) -> bytes:
    """Translate one non-streaming Anthropic Message into an OpenAI chat.completion document."""
    message = json.loads(raw)
    if not isinstance(message, dict) or message.get("type") != "message" or message.get("role") != "assistant":
        raise ValueError("Invalid model response")
    check_model(message.get("model"), model)
    text, calls = [], []
    for block in message.get("content") or []:
        if not isinstance(block, dict):
            raise ValueError("Invalid model response")
        if block.get("type") == "text" and isinstance(block.get("text"), str):
            text.append(block["text"])
        elif block.get("type") == "tool_use" and isinstance(block.get("input"), dict):
            calls.append({"id": block.get("id"), "type": "function",
                          "function": {"name": block.get("name"), "arguments": json.dumps(block["input"], separators=(",", ":"))}})
        else:
            raise ValueError("Unqualified model response block")
    reply = {"role": "assistant", "content": "".join(text) if text or not calls else None}
    if calls:
        reply["tool_calls"] = calls
    value = {"id": message.get("id"), "object": "chat.completion", "created": int(time.time()), "model": model,
             "choices": [{"index": 0, "message": reply, "finish_reason": _finish(message.get("stop_reason"))}],
             "usage": _usage(message.get("usage") or {})}
    return json.dumps(value, separators=(",", ":")).encode()


class BufferedReply:
    """A response-like view of a translated non-streaming reply for read_text_reply."""

    def __init__(self, content: bytes) -> None:
        self.data = io.BytesIO(content)
        self.headers = {"Content-Type": "application/json"}

    def read1(self, count: int) -> bytes:
        return self.data.read(count)


def read_raw(response, stop, deadline: float) -> bytes:
    """Read one bounded raw upstream body under the attempt's stop and deadline."""
    chunks, size = [], 0
    while not stop.is_set() and time.time() < deadline:
        chunk = response.read1(4096)
        if not chunk:
            break
        size += len(chunk)
        if size > MAX_RAW_BYTES:
            raise ValueError("Model response exceeds its transport bound")
        chunks.append(chunk)
    if stop.is_set() or time.time() >= deadline:
        raise ValueError("Model response was stopped before publication")
    return b"".join(chunks)


class StreamTranslation:
    """Response-like adapter: raw Anthropic SSE in, OpenAI chat.completion.chunk SSE out.

    `raw` retains the exact upstream bytes for evidence. read1 returns b'' only at upstream EOF,
    so the downstream validators keep their own framing, size, stop and deadline semantics.
    """

    def __init__(self, response, model: str, stop, deadline: float) -> None:
        self.response, self.model, self.stop, self.deadline = response, model, stop, deadline
        self.headers = {"Content-Type": "text/event-stream"}
        self.raw = bytearray()
        self.pending = b""
        self.identifier = "msg"
        self.created = int(time.time())
        self.tools: dict[int, int] = {}
        self.usage: dict = {}
        self.finished = False

    def read1(self, _count: int) -> bytes:
        while not self.stop.is_set() and time.time() < self.deadline:
            chunk = self.response.read1(4096)
            if not chunk:
                return b""
            self.raw += chunk
            if len(self.raw) > MAX_RAW_BYTES:
                raise ValueError("Model response exceeds its transport bound")
            self.pending = (self.pending + chunk).replace(b"\r\n", b"\n")
            output = []
            while b"\n\n" in self.pending:
                event, self.pending = self.pending.split(b"\n\n", 1)
                output.append(self.event(event))
            if len(self.pending) > MAX_EVENT_BYTES:
                raise ValueError("Model response frame exceeds its bound")
            translated = b"".join(output)
            if translated:
                return translated
        return b""

    def chunk(self, delta: dict, finish: str | None = None) -> bytes:
        value = {"id": self.identifier, "object": "chat.completion.chunk", "created": self.created,
                 "model": self.model, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
        return b"data: " + json.dumps(value, separators=(",", ":")).encode() + b"\n\n"

    def event(self, frame: bytes) -> bytes:
        lines = frame.decode("utf-8", errors="strict").splitlines()
        if any(line and not line.startswith(("data:", "event:", ":")) for line in lines):
            raise ValueError("Invalid model stream fields")
        data = "\n".join(line[5:].lstrip() for line in lines if line.startswith("data:"))
        if not data:
            return b""
        value = json.loads(data)
        kind = value.get("type") if isinstance(value, dict) else None
        handler = {"message_start": self.message_start, "content_block_start": self.block_start,
                   "content_block_delta": self.block_delta, "message_delta": self.message_delta,
                   "message_stop": self.message_stop}.get(kind)
        if handler is not None:
            return handler(value)
        if kind in ("ping", "content_block_stop"):
            return b""
        raise ValueError("Invalid model stream event")

    def message_start(self, value: dict) -> bytes:
        message = value.get("message")
        if not isinstance(message, dict):
            raise ValueError("Invalid model stream event")
        check_model(message.get("model"), self.model)
        if isinstance(message.get("id"), str):
            self.identifier = message["id"]
        self.usage.update(message.get("usage") or {})
        return self.chunk({"role": "assistant", "content": ""})

    def block_start(self, value: dict) -> bytes:
        block = value.get("content_block")
        if not isinstance(block, dict):
            raise ValueError("Invalid model stream event")
        if block.get("type") == "text":
            return self.chunk({"content": block["text"]}) if block.get("text") else b""
        if block.get("type") == "tool_use":
            position = self.tools.setdefault(value.get("index"), len(self.tools))
            return self.chunk({"tool_calls": [{"index": position, "id": block.get("id"), "type": "function",
                                               "function": {"name": block.get("name"), "arguments": ""}}]})
        raise ValueError("Unqualified model response block")

    def block_delta(self, value: dict) -> bytes:
        delta = value.get("delta")
        if not isinstance(delta, dict):
            raise ValueError("Invalid model stream event")
        if delta.get("type") == "text_delta":
            return self.chunk({"content": delta.get("text")})
        if delta.get("type") == "input_json_delta" and value.get("index") in self.tools:
            return self.chunk({"tool_calls": [{"index": self.tools[value["index"]],
                                               "function": {"arguments": delta.get("partial_json")}}]})
        raise ValueError("Unqualified model response delta")

    def message_delta(self, value: dict) -> bytes:
        self.usage.update(value.get("usage") or {})
        reason = (value.get("delta") or {}).get("stop_reason")
        return self.chunk({}, _finish(reason)) if reason is not None else b""

    def message_stop(self, _value: dict) -> bytes:
        usage = {"id": self.identifier, "object": "chat.completion.chunk", "created": self.created,
                 "model": self.model, "choices": [], "usage": _usage(self.usage)}
        return b"data: " + json.dumps(usage, separators=(",", ":")).encode() + b"\n\ndata: [DONE]\n\n"
