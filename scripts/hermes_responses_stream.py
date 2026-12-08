"""Responses SSE -> OpenAI chat.completion(.chunk) translation for subscription billing."""

import json
import time

from hermes_responses_translate import (
    IGNORED_EVENTS, MAX_EVENT_BYTES, MAX_RAW_BYTES, SubscriptionError, check_model, error_reason,
)


def _usage(usage: dict) -> dict:
    prompt = usage.get("input_tokens") or 0
    completion = usage.get("output_tokens") or 0
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}


class StreamTranslation:
    """Response-like adapter: raw Responses SSE in, OpenAI chat.completion.chunk SSE out.

    `raw` retains the exact upstream bytes for evidence. read1 returns b'' only at upstream EOF,
    so the downstream validators keep their own framing, size, stop and deadline semantics. Without
    `max_output_tokens`, output stays bounded by the raw transport cap and the validators' text cap.
    """

    def __init__(self, response, model: str, stop, deadline: float) -> None:
        self.response, self.model, self.stop, self.deadline = response, model, stop, deadline
        self.headers = {"Content-Type": "text/event-stream"}
        self.raw = bytearray()
        self.pending = b""
        self.identifier = "resp"
        self.created = int(time.time())
        self.calls: dict[str, dict] = {}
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
        if self.finished:
            raise ValueError("Model text followed terminal completion")
        value = json.loads(data)
        kind = value.get("type") if isinstance(value, dict) else None
        if kind == "error":
            nested = value.get("error") if isinstance(value.get("error"), dict) else {}
            raise SubscriptionError(error_reason(value.get("code") or nested.get("code")))
        handler = {"response.created": self.started, "response.output_text.delta": self.text_delta,
                   "response.refusal.delta": self.refusal_delta, "response.output_item.added": self.item_added,
                   "response.function_call_arguments.delta": self.arguments_delta,
                   "response.output_item.done": self.item_done, "response.completed": self.completed,
                   "response.incomplete": self.completed, "response.failed": self.failed}.get(kind)
        if handler is not None:
            return handler(value)
        if kind in IGNORED_EVENTS or (isinstance(kind, str) and kind.startswith("response.reasoning")):
            return b""
        raise ValueError("Invalid model stream event")

    def body(self, value: dict) -> dict:
        response = value.get("response")
        if not isinstance(response, dict):
            raise ValueError("Invalid model stream event")
        check_model(response.get("model"), self.model)
        return response

    def started(self, value: dict) -> bytes:
        response = self.body(value)
        if isinstance(response.get("id"), str):
            self.identifier = response["id"]
        return self.chunk({"role": "assistant", "content": ""})

    def text_delta(self, value: dict) -> bytes:
        delta = value.get("delta")
        if not isinstance(delta, str):
            raise ValueError("Unqualified model response delta")
        return self.chunk({"content": delta}) if delta else b""

    def refusal_delta(self, value: dict) -> bytes:
        delta = value.get("delta")
        if not isinstance(delta, str):
            raise ValueError("Unqualified model response delta")
        return self.chunk({"refusal": delta}) if delta else b""

    def item_added(self, value: dict) -> bytes:
        item = value.get("item")
        if not isinstance(item, dict):
            raise ValueError("Invalid model stream event")
        if item.get("type") in ("message", "reasoning"):
            return b""
        if item.get("type") != "function_call" or not isinstance(item.get("id"), str) or item["id"] in self.calls:
            raise ValueError("Unqualified model response block")
        position = len(self.calls)
        self.calls[item["id"]] = {"index": position, "arguments": ""}
        return self.chunk({"tool_calls": [{"index": position, "id": item.get("call_id"), "type": "function",
                                           "function": {"name": item.get("name"), "arguments": ""}}]})

    def arguments_delta(self, value: dict) -> bytes:
        call, delta = self.calls.get(value.get("item_id")), value.get("delta")
        if call is None or not isinstance(delta, str):
            raise ValueError("Unqualified model response delta")
        call["arguments"] += delta
        return self.chunk({"tool_calls": [{"index": call["index"], "function": {"arguments": delta}}]})

    def item_done(self, value: dict) -> bytes:
        item = value.get("item")
        if not isinstance(item, dict) or item.get("type") != "function_call":
            return b""
        call, final = self.calls.get(item.get("id")), item.get("arguments")
        if call is None or not isinstance(final, str):
            raise ValueError("Unqualified model response block")
        if not call["arguments"] and final:
            call["arguments"] = final
            return self.chunk({"tool_calls": [{"index": call["index"], "function": {"arguments": final}}]})
        if final != call["arguments"]:
            raise ValueError("Unqualified model response delta")
        return b""

    def completed(self, value: dict) -> bytes:
        response = self.body(value)
        status = response.get("status")
        if status not in ("completed", "incomplete"):
            raise ValueError("Invalid model completion reason")
        reason = "length" if status == "incomplete" else "tool_calls" if self.calls else "stop"
        self.finished = True
        usage = {"id": self.identifier, "object": "chat.completion.chunk", "created": self.created,
                 "model": self.model, "choices": [], "usage": _usage(response.get("usage") or {})}
        return (self.chunk({}, reason) + b"data: " + json.dumps(usage, separators=(",", ":")).encode()
                + b"\n\ndata: [DONE]\n\n")

    def failed(self, value: dict) -> bytes:
        response = value.get("response") if isinstance(value.get("response"), dict) else {}
        error = response.get("error") if isinstance(response.get("error"), dict) else {}
        raise SubscriptionError(error_reason(error.get("code")))


def _merge(calls: dict, fragment: dict) -> None:
    call = calls.setdefault(fragment["index"], {"id": None, "type": "function",
                                                "function": {"name": None, "arguments": ""}})
    call["id"] = fragment.get("id") or call["id"]
    function = fragment.get("function") or {}
    call["function"]["name"] = function.get("name") or call["function"]["name"]
    call["function"]["arguments"] += function.get("arguments") or ""


def buffered_completion(translation: StreamTranslation, stop, deadline: float) -> bytes:
    """Collect a translated stream into one chat.completion document for a non-streaming Hermes call."""
    text, calls, finish, usage = [], {}, None, {}
    while not stop.is_set() and time.time() < deadline:
        produced = translation.read1(4096)
        if not produced:
            break
        for frame in produced.decode().split("\n\n"):
            data = frame[5:].strip() if frame.startswith("data:") else ""
            if not data or data == "[DONE]":
                continue
            value = json.loads(data)
            usage = value.get("usage") or usage
            for choice in value.get("choices") or []:
                text.append(choice["delta"].get("content") or "")
                for fragment in choice["delta"].get("tool_calls") or []:
                    _merge(calls, fragment)
                finish = choice.get("finish_reason") or finish
    if stop.is_set() or time.time() >= deadline or not translation.finished:
        raise ValueError("Model response was stopped before publication")
    message = {"role": "assistant", "content": "".join(text) if "".join(text) or not calls else None}
    if calls:
        message["tool_calls"] = [calls[index] for index in sorted(calls)]
    value = {"id": translation.identifier, "object": "chat.completion", "created": translation.created,
             "model": translation.model, "choices": [{"index": 0, "message": message, "finish_reason": finish}],
             "usage": usage}
    return json.dumps(value, separators=(",", ":")).encode()
