"""ADR-026 multi-provider broker tests: the production Broker against a loopback fixture only."""
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import hermes_anthropic_translate as anthropic
from hermes_files import digest, document
from hermes_gateway_broker import Authority, Broker, outgoing_body
from hermes_gateway_reply import read_text_reply, validated_frames
from hermes_gateway_tools_reply import frames as validated_tool_frames
from hermes_gateway_state import INPUT_OVERHEAD_TOKENS
from hermes_provider_adapters import PROVIDERS, attempt_reservation, input_allowance, target
from hermes_tools_policy import schemas
from model_attempt_evidence import outcome

PRICE = {'priceId': '00000000-0000-4000-8000-000000000001', 'inputMicrosPerMillion': 100000,
         'outputMicrosPerMillion': 500000}
GRANT = {'policy': {'version': 1, 'tools': ['godseye_workspace_read'], 'resources': {
    'memoryMiB': 512, 'swapMiB': 0, 'pids': 128, 'cpuMilliCores': 500}, 'maxCalls': 3, 'timeoutSeconds': 30,
    'maxReadBytes': 65536, 'maxWriteBytes': 65536, 'maxWorkspaceBytes': 1048576, 'maxOutputBytes': 32768},
    'maxModelRequests': 2, 'workspace': {'kind': 'scratch', 'files': []}}


def sse(events: list[dict], named: bool = False) -> bytes:
    return b''.join(((f"event: {item['type']}\n" if named else '') + 'data: ' + json.dumps(item) + '\n\n').encode()
                    for item in events)


def anthropic_events(model: str, text: list[str], usage: dict | None = None) -> list[dict]:
    events = [{'type': 'message_start', 'message': {'id': 'msg_fixture', 'type': 'message', 'role': 'assistant',
               'model': model + '-20261201', 'content': [], 'stop_reason': None,
               'usage': {'input_tokens': 25, 'output_tokens': 1}}},
              {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
              {'type': 'ping'}]
    events += [{'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': part}} for part in text]
    return events + [{'type': 'content_block_stop', 'index': 0},
                     {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None},
                      'usage': usage or {'output_tokens': 12}},
                     {'type': 'message_stop'}]


def openai_stream(model: str, usage: dict) -> bytes:
    common = {'id': 'chatcmpl-fixture', 'object': 'chat.completion.chunk', 'model': model}
    return sse([{**common, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': 'fixture text'}, 'finish_reason': None}]},
                {**common, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]},
                {**common, 'choices': [], 'usage': usage}]) + b'data: [DONE]\n\n'


class Fixture(BaseHTTPRequestHandler):
    posts: list[dict] = []
    reply: tuple[int, str, bytes, dict] = (200, 'text/event-stream', b'', {})

    def log_message(self, *_args: object) -> None:
        pass

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        Fixture.posts.append({'path': self.path, 'headers': {k.lower(): v for k, v in self.headers.items()}, 'body': body})
        status, kind, content, extra = Fixture.reply
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(content)))
        for name, value in extra.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(content)


class Stream:
    """In-memory response-like transport with an arbitrary read split."""

    def __init__(self, data: bytes, kind: str = 'text/event-stream', split: int = 7) -> None:
        self.data, self.split = io.BytesIO(data), split
        self.headers = {'Content-Type': kind}

    def read1(self, _count: int) -> bytes:
        return self.data.read(self.split)


class ProviderBroker(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.model = ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
        threading.Thread(target=cls.model.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.model.shutdown()
        cls.model.server_close()

    def setUp(self) -> None:
        Fixture.posts = []

    def request(self, provider: str | None, model: str, price: dict | None = PRICE, **limits: int) -> dict:
        profile = {'model': model, 'limits': {'maxOutputTokens': 64, 'maxCostMicros': 10000, 'maxRequests': 1,
                                              'timeoutSeconds': 20, **limits}}
        if provider is not None:
            profile['provider'] = provider
        value = {'taskId': '00000000-0000-4000-8000-0000000000aa', 'profile': profile,
                 'deadline': datetime.fromtimestamp(time.time() + 20, timezone.utc).isoformat()}
        if price is not None:
            value['price'] = price
        return value

    def run_broker(self, request: dict, body: dict) -> tuple[int, bytes, dict, list[dict], dict]:
        messages: list[dict] = []
        stop = threading.Event()

        def send(value: dict) -> None:
            messages.append(value)
            authority.receive({'kind': 'authorization', 'sequence': value['sequence'], 'allowed': True})

        authority = Authority(request['taskId'], send, stop)
        with tempfile.TemporaryDirectory(prefix='godseye-providers-') as temporary:
            directory = Path(temporary)
            state = {'brokerPort': 0, 'brokerKey': 'synthetic-broker-only', 'apiKey': 'synthetic-stop-only', 'requests': 0}
            broker = Broker(directory, state, request, 'synthetic-provider-key', authority, stop,
                            f'http://127.0.0.1:{self.model.server_address[1]}/v1')
            broker.start()
            try:
                outgoing = Request(f'http://127.0.0.1:{broker.server.server_address[1]}/v1/chat/completions',
                                   json.dumps(body).encode(),
                                   {'Authorization': 'Bearer synthetic-broker-only', 'Content-Type': 'application/json'})
                try:
                    with urlopen(outgoing, timeout=15) as response:
                        status, content = response.status, response.read()
                except HTTPError as error:
                    status, content = error.code, error.read()
                broker.settled.wait(10)
                persisted = json.loads((directory / 'runtime.json').read_text()) if (directory / 'runtime.json').exists() else {}
                status_file = directory / 'broker-status.json'
                persisted['brokerStatus'] = json.loads(status_file.read_text()) if status_file.exists() else None
            finally:
                broker.close()
        return status, content, persisted, messages, Fixture.posts[0] if Fixture.posts else {}

    def test_openai_compatible_targets_headers_and_bodies(self) -> None:
        for provider in ('openai', 'gemini', 'mistral', 'openrouter'):
            with self.subTest(provider=provider):
                Fixture.posts = []
                model = 'gpt-6-luna' if provider == 'openai' else 'fixture-' + provider
                usage = {'prompt_tokens': 30, 'completion_tokens': 20, **({'cost': 0.00012345} if provider == 'openrouter' else {})}
                Fixture.reply = (200, 'text/event-stream', openai_stream(model, usage), {'x-request-id': 'req-' + provider})
                status, content, state, messages, post = self.run_broker(self.request(provider, model), {
                    'model': model, 'messages': [{'role': 'user', 'content': 'Synthetic only'}],
                    'max_completion_tokens': 64, 'stream': True, 'store': True, 'service_tier': 'flex'})
                self.assertEqual(status, 200)
                self.assertTrue(content.endswith(b'data: [DONE]\n\n'))
                self.assertEqual(post['path'], PROVIDERS[provider]['path'])
                self.assertEqual(post['headers'].get('authorization'), 'Bearer synthetic-provider-key')
                self.assertNotIn('x-api-key', post['headers'])
                sent = post['body']
                if provider == 'openai':
                    self.assertEqual((sent['max_completion_tokens'], sent['n'], sent['service_tier'],
                                      sent['reasoning_effort'], sent['store']), (64, 1, 'default', 'none', False))
                    self.assertNotIn('max_tokens', sent)
                else:
                    self.assertEqual(sent['max_tokens'], 64)
                    for key in ('max_completion_tokens', 'service_tier', 'reasoning_effort', 'store', 'n'):
                        self.assertNotIn(key, sent)
                self.assertEqual('usage' in sent, provider == 'openrouter')
                if provider == 'openrouter':
                    self.assertEqual(sent['usage'], {'include': True})
                intent = next(item for item in messages if item['kind'] == 'attempt-intent')['attempt']
                report = state['attempts'][0]
                self.assertEqual((intent['provider'], intent['model']), (provider, model))
                self.assertEqual(report['reportedTotals'], {'input': 30, 'output': 20})
                self.assertEqual(report['providerRequestId'], 'req-' + provider)
                self.assertEqual(report['providerReportedMicros'], 124 if provider == 'openrouter' else None)

    def stream_with_echo(self, provider: str, echoed: str | None) -> bool:
        """True when Hermes received a complete validated stream for the echoed reply model."""
        Fixture.posts = []
        model = 'gpt-6-luna' if provider == 'openai' else 'fixture-' + provider
        frames = openai_stream('ECHO', {'prompt_tokens': 1, 'completion_tokens': 1})
        frames = frames.replace(b', "model": "ECHO"', b'' if echoed is None else (', "model": ' + json.dumps(echoed)).encode())
        Fixture.reply = (200, 'text/event-stream', frames, {})
        status, content, state, _messages, _post = self.run_broker(self.request(provider, model), {
            'model': model, 'max_tokens': 64, 'stream': True, 'messages': [{'role': 'user', 'content': 'x'}]})
        return status == 200 and content.endswith(b'data: [DONE]\n\n') and state['attempts'][0]['state'] == 'succeeded'

    def test_gemini_accepts_a_versioned_echo(self) -> None:
        self.assertTrue(self.stream_with_echo('gemini', 'models/fixture-gemini-001'))
        self.assertTrue(self.stream_with_echo('gemini', None))

    def test_mistral_accepts_a_versioned_echo(self) -> None:
        self.assertTrue(self.stream_with_echo('mistral', 'fixture-mistral-2512'))
        self.assertFalse(self.stream_with_echo('mistral', 'x' * 129))

    def test_openrouter_echo_must_extend_the_requested_label(self) -> None:
        self.assertTrue(self.stream_with_echo('openrouter', 'fixture-openrouter'))
        self.assertTrue(self.stream_with_echo('openrouter', 'fixture-openrouter:2026-12'))
        self.assertTrue(self.stream_with_echo('openrouter', None))
        self.assertFalse(self.stream_with_echo('openrouter', 'anthropic/claude-x:beta'))
        self.assertFalse(self.stream_with_echo('openrouter', 'fixture-openrouter with space'))

    def test_unknown_top_level_fields_refused_for_every_provider(self) -> None:
        for provider in PROVIDERS:
            model = 'gpt-6-luna' if provider == 'openai' else 'fixture-' + provider
            for field, item in (('models', ['other/expensive']), ('route', 'fallback'), ('provider', {'order': ['x']}),
                                ('plugins', [{'id': 'web'}]), ('web_search_options', {}), ('extra_body', {})):
                with self.subTest(provider=provider, field=field):
                    Fixture.posts = []
                    status, _content, state, messages, _post = self.run_broker(self.request(provider, model), {
                        'model': model, 'max_tokens': 64, field: item, 'messages': [{'role': 'user', 'content': 'x'}]})
                    self.assertEqual((status, state['brokerStatus']['reason'], Fixture.posts, messages),
                                     (502, 'unknown-field', [], []))

    def test_allowlisted_fields_forwarded_and_normalized(self) -> None:
        Fixture.reply = (200, 'text/event-stream', openai_stream('fixture-openrouter', {'prompt_tokens': 1, 'completion_tokens': 1}), {})
        extra = {'tool_choice': 'none', 'stream_options': {'include_usage': True}, 'temperature': 0.2, 'top_p': 0.9,
                 'stop': ['END'], 'parallel_tool_calls': False, 'n': 1, 'reasoning_effort': 'high', 'store': True,
                 'service_tier': 'priority', 'max_completion_tokens': 32}
        status, _content, _state, _messages, post = self.run_broker(self.request('openrouter', 'fixture-openrouter'), {
            'model': 'fixture-openrouter', 'stream': True, 'messages': [{'role': 'user', 'content': 'x'}], **extra})
        self.assertEqual(status, 200)
        self.assertEqual(set(post['body']), {'model', 'messages', 'stream', 'tool_choice', 'stream_options', 'temperature',
                                             'top_p', 'stop', 'parallel_tool_calls', 'max_tokens', 'usage'})
        self.assertEqual(post['body']['max_tokens'], 64)

    def test_compatible_reasoning_deltas_never_reach_hermes(self) -> None:
        common = {'id': 'chatcmpl-r', 'object': 'chat.completion.chunk', 'model': 'fixture-openrouter'}
        frames = sse([{**common, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': '', 'reasoning': 'thinking',
                       'reasoning_details': [{'type': 'reasoning.text', 'text': 'private'}]}, 'finish_reason': None}]},
                      {**common, 'choices': [{'index': 0, 'delta': {'content': 'answer', 'reasoning': {'effort': 'low'}}, 'finish_reason': None}]},
                      {**common, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]},
                      {**common, 'choices': [], 'usage': {'prompt_tokens': 3, 'completion_tokens': 4, 'cost': 0.000002}}]) + b'data: [DONE]\n\n'
        for provider, delivered in (('openrouter', True), ('mistral', True), ('openai', False)):
            with self.subTest(provider=provider):
                model = 'gpt-6-luna' if provider == 'openai' else 'fixture-openrouter'
                Fixture.reply = (200, 'text/event-stream', frames.replace(b'fixture-openrouter', model.encode()), {})
                status, content, state, _messages, _post = self.run_broker(self.request(provider, model), {
                    'model': model, 'max_tokens': 64, 'stream': True, 'messages': [{'role': 'user', 'content': 'x'}]})
                self.assertEqual(content.endswith(b'data: [DONE]\n\n'), delivered)
                self.assertNotIn(b'private', content)
                if delivered:
                    self.assertNotIn(b'reasoning', content)
                    self.assertIn(b'answer', content)
                    self.assertEqual(state['attempts'][0]['reportedTotals'], {'input': 3, 'output': 4})
                    self.assertEqual(state['attempts'][0]['providerReportedMicros'], 2 if provider == 'openrouter' else None)

    def test_model_labels_match_the_contract(self) -> None:
        for label, valid in (('gpt-6-luna', True), ('anthropic/claude-x:beta', True), ('-leading', False),
                             ('with@sign', False), ('plus+sign', False), ('x' * 128, True), ('x' * 129, False)):
            with self.subTest(label=label):
                Fixture.posts = []
                Fixture.reply = (200, 'text/event-stream', openai_stream(label, {'prompt_tokens': 1, 'completion_tokens': 1}), {})
                status, _content, state, _messages, _post = self.run_broker(self.request('mistral', label), {
                    'model': label, 'max_tokens': 64, 'stream': True, 'messages': [{'role': 'user', 'content': 'x'}]})
                self.assertEqual(bool(Fixture.posts), valid)
                if not valid:
                    self.assertEqual((status, state['brokerStatus']['reason']), (502, 'model-or-tools'))

    def test_openai_keeps_exact_model_equality(self) -> None:
        self.assertTrue(self.stream_with_echo('openai', 'gpt-6-luna'))
        self.assertFalse(self.stream_with_echo('openai', 'gpt-6-luna-2026'))
        self.assertFalse(self.stream_with_echo('openai', None))

    def test_anthropic_stream_translates_for_hermes_and_keeps_raw_evidence(self) -> None:
        raw = sse(anthropic_events('claude-fixture', ['Hello', ' from Claude']), named=True)
        Fixture.reply = (200, 'text/event-stream', raw, {'request-id': 'req_anthropic'})
        status, content, state, messages, post = self.run_broker(self.request('anthropic', 'claude-fixture'), {
            'model': 'claude-fixture', 'max_completion_tokens': 64, 'stream': True,
            'messages': [{'role': 'system', 'content': 'Be brief.'}, {'role': 'user', 'content': 'Synthetic only'}]})
        self.assertEqual(status, 200)
        self.assertEqual(post['path'], '/v1/messages')
        self.assertEqual((post['headers'].get('x-api-key'), post['headers'].get('anthropic-version')),
                         ('synthetic-provider-key', '2023-06-01'))
        self.assertNotIn('authorization', post['headers'])
        self.assertEqual(post['body'], {'model': 'claude-fixture', 'max_tokens': 64, 'stream': True, 'system': 'Be brief.',
                                        'messages': [{'role': 'user', 'content': [{'type': 'text', 'text': 'Synthetic only'}]}]})
        self.assertNotIn(b'cache_control', json.dumps(post['body']).encode())
        frames = [json.loads(line[6:]) for line in content.decode().split('\n\n') if line.startswith('data: {')]
        self.assertTrue(content.endswith(b'data: [DONE]\n\n'))
        self.assertTrue(all(item['object'] == 'chat.completion.chunk' and item['model'] == 'claude-fixture' for item in frames))
        self.assertEqual(''.join(item['choices'][0]['delta'].get('content') or '' for item in frames if item['choices']),
                         'Hello from Claude')
        self.assertIn('stop', [item['choices'][0]['finish_reason'] for item in frames if item['choices']])
        intent = next(item for item in messages if item['kind'] == 'attempt-intent')['attempt']
        report = state['attempts'][0]
        self.assertEqual(intent['provider'], 'anthropic')
        self.assertEqual((report['categories']['input'], report['categories']['output']), (25, 12))
        self.assertEqual((report['cacheWriteTtl'], report['providerRequestId'], report['streamed']),
                         ('unknown', 'req_anthropic', True))

    def test_anthropic_message_translates_to_chat_completion(self) -> None:
        message = {'id': 'msg_fixture', 'type': 'message', 'role': 'assistant', 'model': 'claude-fixture',
                   'content': [{'type': 'text', 'text': 'Plain answer'}], 'stop_reason': 'max_tokens',
                   'usage': {'input_tokens': 9, 'output_tokens': 64}}
        Fixture.reply = (200, 'application/json', json.dumps(message).encode(), {})
        status, content, state, _messages, post = self.run_broker(self.request('anthropic', 'claude-fixture'), {
            'model': 'claude-fixture', 'max_tokens': 32, 'messages': [{'role': 'user', 'content': 'Synthetic only'}]})
        self.assertEqual(status, 200)
        self.assertNotIn('stream', post['body'])
        value = json.loads(content)
        self.assertEqual((value['object'], value['model']), ('chat.completion', 'claude-fixture'))
        self.assertEqual(value['choices'][0]['message'], {'role': 'assistant', 'content': 'Plain answer'})
        self.assertEqual(value['choices'][0]['finish_reason'], 'length')
        self.assertEqual(value['usage'], {'prompt_tokens': 9, 'completion_tokens': 64, 'total_tokens': 73})
        self.assertEqual(state['attempts'][0]['reportedTotals'], {'input': 9, 'output': 64})
        self.assertFalse(state['attempts'][0]['streamed'])

    def test_redirects_and_foreign_fixtures_refused_for_every_provider(self) -> None:
        for provider in PROVIDERS:
            with self.subTest(provider=provider):
                with self.assertRaises(ValueError):
                    target(provider, 'http://10.0.0.1:9/v1')
                self.assertTrue(target(provider, None).startswith('https://' + PROVIDERS[provider]['host'] + '/'))
        self.assertEqual(target('openai', 'http://127.0.0.1:9/v1'), 'http://127.0.0.1:9/v1/chat/completions')
        Fixture.reply = (302, 'application/json', b'{}', {'Location': 'http://127.0.0.1:9/elsewhere'})
        status, _content, state, _messages, _post = self.run_broker(self.request('mistral', 'fixture-mistral'), {
            'model': 'fixture-mistral', 'max_tokens': 64, 'messages': [{'role': 'user', 'content': 'Synthetic only'}]})
        self.assertEqual((status, len(Fixture.posts)), (502, 1))
        self.assertEqual(state['attempts'][0]['state'], 'unknown')

    def test_price_derived_reservation_refuses_expensive_models(self) -> None:
        expensive = {**PRICE, 'inputMicrosPerMillion': 15_000_000, 'outputMicrosPerMillion': 75_000_000}
        status, _content, state, messages, _post = self.run_broker(
            self.request('anthropic', 'claude-fixture', expensive), {
                'model': 'claude-fixture', 'max_tokens': 64, 'messages': [{'role': 'user', 'content': 'Synthetic only'}]})
        self.assertEqual((status, Fixture.posts, messages), (502, [], []))
        self.assertEqual(state['brokerStatus']['reason'], 'input-bound')
        for price in (None, {**PRICE, 'inputMicrosPerMillion': 0}, {**PRICE, 'outputMicrosPerMillion': '1'},
                      {**PRICE, 'inputMicrosPerMillion': 10_000_000_001}):
            with self.subTest(price=price):
                status, _content, state, _messages, _post = self.run_broker(
                    self.request('gemini', 'fixture-gemini', price), {
                        'model': 'fixture-gemini', 'max_tokens': 64, 'messages': [{'role': 'user', 'content': 'x'}]})
                self.assertEqual((status, state['brokerStatus']['reason'], Fixture.posts), (502, 'unpriced', []))

    def test_legacy_constants_are_the_backward_compatible_price(self) -> None:
        for output_tokens, cost, body in ((64, 10000, 100), (2048, 100000, 9000), (33, 1000, 7)):
            legacy = self.request(None, 'gpt-6-luna', None, maxOutputTokens=output_tokens, maxCostMicros=cost)
            priced = self.request('openai', 'gpt-6-luna', PRICE, maxOutputTokens=output_tokens, maxCostMicros=cost)
            former_allowance = (cost - -(-output_tokens * 5 // 10)) * 10 - INPUT_OVERHEAD_TOKENS
            former_cost = -(-((body + INPUT_OVERHEAD_TOKENS) + output_tokens * 5) // 10)
            for request in (legacy, priced):
                self.assertEqual(input_allowance(request, INPUT_OVERHEAD_TOKENS), former_allowance)
                self.assertEqual(attempt_reservation(request, body, INPUT_OVERHEAD_TOKENS), former_cost)
        expensive = self.request('openai', 'other', {**PRICE, 'inputMicrosPerMillion': 2_500_000,
                                                     'outputMicrosPerMillion': 10_000_000}, maxCostMicros=100000)
        self.assertEqual(attempt_reservation(expensive, 1000, INPUT_OVERHEAD_TOKENS), 22980 + 640)
        with self.assertRaises(ValueError):
            input_allowance(self.request(None, 'other-model', None), INPUT_OVERHEAD_TOKENS)

    def test_long_context_threshold_caps_the_prompt_allowance(self) -> None:
        # ADR-027: a cheap model could afford a prompt past its long-context threshold; the broker
        # keeps the prompt below it so the standard rates bound the real charge.
        cheap = {**PRICE, 'inputMicrosPerMillion': 50_000, 'outputMicrosPerMillion': 480_000}
        uncapped = input_allowance(self.request('openrouter', 'x/model', cheap, maxCostMicros=100000),
                                   INPUT_OVERHEAD_TOKENS)
        self.assertGreater(uncapped, 100_000)
        capped = self.request('openrouter', 'x/model', {**cheap, 'longContextAboveTokens': 100_000},
                              maxCostMicros=100000)
        self.assertEqual(input_allowance(capped, INPUT_OVERHEAD_TOKENS), 100_000 - INPUT_OVERHEAD_TOKENS)
        for threshold in (0, -1, '100000', 10_000_001, True):
            with self.subTest(threshold=threshold), self.assertRaises(ValueError):
                input_allowance(self.request('openai', 'gpt-6-luna', {**PRICE, 'longContextAboveTokens': threshold}),
                                INPUT_OVERHEAD_TOKENS)
        with self.assertRaises(ValueError):
            input_allowance(self.request('openai', 'gpt-6-luna', {**PRICE, 'extra': 1}), INPUT_OVERHEAD_TOKENS)


class AnthropicTranslation(unittest.TestCase):
    def tool_request(self) -> tuple[dict, dict]:
        call = {'id': 'toolu_1', 'name': 'godseye_workspace_read', 'arguments': {'path': 'scratch/a.txt'}}
        state = {'toolCalls': {'toolu_1': digest(document(call))}}
        request = {'profile': {'provider': 'anthropic', 'model': 'claude-fixture',
                               'limits': {'maxOutputTokens': 64, 'maxCostMicros': 10000}},
                   'price': PRICE, 'toolGrant': GRANT}
        body = {'model': 'claude-fixture', 'max_tokens': 64, 'tools': schemas(GRANT), 'tool_choice': 'auto', 'messages': [
            {'role': 'system', 'content': 'System rules.'},
            {'role': 'developer', 'content': [{'type': 'text', 'text': 'Developer rules.'}]},
            {'role': 'user', 'content': 'Read the file.'},
            {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'toolu_1', 'type': 'function', 'function': {
                'name': 'godseye_workspace_read', 'arguments': '{"path":"scratch/a.txt"}'}}]},
            {'role': 'tool', 'tool_call_id': 'toolu_1', 'content': 'file text'}]}
        return request, json.loads(outgoing_body(json.dumps(body).encode(), request, state))

    def test_request_translation_system_tools_and_results(self) -> None:
        _request, sent = self.tool_request()
        self.assertEqual(sent['system'], 'System rules.\n\nDeveloper rules.')
        self.assertEqual(sent['max_tokens'], 64)
        self.assertEqual(sent['tool_choice'], {'type': 'auto'})
        self.assertEqual(sent['tools'][0]['name'], 'godseye_workspace_read')
        self.assertEqual(sent['tools'][0]['input_schema'], schemas(GRANT)[0]['function']['parameters'])
        self.assertEqual(sent['messages'], [
            {'role': 'user', 'content': [{'type': 'text', 'text': 'Read the file.'}]},
            {'role': 'assistant', 'content': [{'type': 'tool_use', 'id': 'toolu_1', 'name': 'godseye_workspace_read',
                                               'input': {'path': 'scratch/a.txt'}}]},
            {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': 'toolu_1', 'content': 'file text'}]}])
        for key in ('stream', 'thinking', 'n', 'store', 'service_tier', 'reasoning_effort', 'max_completion_tokens'):
            self.assertNotIn(key, sent)
        self.assertNotIn('cache_control', json.dumps(sent))

    def test_tool_stream_round_trips_through_the_tool_validator(self) -> None:
        events = [{'type': 'message_start', 'message': {'id': 'msg_t', 'type': 'message', 'role': 'assistant',
                   'model': 'claude-fixture', 'content': [], 'usage': {'input_tokens': 5, 'output_tokens': 1}}},
                  {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
                  {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'Reading.'}},
                  {'type': 'content_block_stop', 'index': 0},
                  {'type': 'content_block_start', 'index': 1, 'content_block': {'type': 'tool_use', 'id': 'toolu_9',
                   'name': 'godseye_workspace_read', 'input': {}}},
                  {'type': 'content_block_delta', 'index': 1, 'delta': {'type': 'input_json_delta', 'partial_json': '{"path":'}},
                  {'type': 'content_block_delta', 'index': 1, 'delta': {'type': 'input_json_delta', 'partial_json': '"scratch/a.txt"}'}},
                  {'type': 'content_block_stop', 'index': 1},
                  {'type': 'message_delta', 'delta': {'stop_reason': 'tool_use'}, 'usage': {'output_tokens': 20}},
                  {'type': 'message_stop'}]
        accepted: list = []
        stop = threading.Event()
        translated = anthropic.StreamTranslation(Stream(sse(events, named=True)), 'claude-fixture', stop, time.time() + 5)
        output = b''.join(validated_tool_frames(translated, stop, time.time() + 5, 'claude-fixture', GRANT, accepted.extend))
        self.assertEqual(accepted, [{'id': 'toolu_9', 'name': 'godseye_workspace_read', 'arguments': {'path': 'scratch/a.txt'}}])
        self.assertTrue(output.endswith(b'data: [DONE]\n\n'))
        report = outcome(1, 'h', bytes(translated.raw), 'anthropic', True, True)
        self.assertEqual(report['reportedTotals'], {'input': 5, 'output': 20})
        # The text-only validator still refuses an unauthorized tool call in translated form.
        plain = anthropic.StreamTranslation(Stream(sse(events)), 'claude-fixture', stop, time.time() + 5)
        with self.assertRaises(ValueError):
            b''.join(validated_frames(plain, stop, time.time() + 5, 'claude-fixture'))

    def test_text_stream_and_message_validate_and_refuse_bad_shapes(self) -> None:
        stop = threading.Event()
        translated = anthropic.StreamTranslation(Stream(sse(anthropic_events('claude-fixture', ['a', 'b']))),
                                                 'claude-fixture', stop, time.time() + 5)
        output = b''.join(validated_frames(translated, stop, time.time() + 5, 'claude-fixture'))
        self.assertTrue(output.endswith(b'data: [DONE]\n\n'))
        message = {'id': 'm', 'type': 'message', 'role': 'assistant', 'model': 'claude-fixture', 'stop_reason': 'tool_use',
                   'content': [{'type': 'tool_use', 'id': 'toolu_2', 'name': 'x', 'input': {}}], 'usage': {}}
        reply = anthropic.completion(json.dumps(message).encode(), 'claude-fixture')
        self.assertEqual(json.loads(reply)['choices'][0]['finish_reason'], 'tool_calls')
        with self.assertRaises(ValueError):
            read_text_reply(anthropic.BufferedReply(reply), stop, time.time() + 5)
        for bad in ({**message, 'model': 'claude-other'}, {**message, 'stop_reason': 'pause_turn'},
                    {**message, 'content': [{'type': 'thinking', 'thinking': '...'}]}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                anthropic.completion(json.dumps(bad).encode(), 'claude-fixture')
        truncated = anthropic.StreamTranslation(Stream(sse(anthropic_events('claude-fixture', ['a'])[:-1])),
                                                'claude-fixture', stop, time.time() + 5)
        with self.assertRaises(ValueError):
            b''.join(validated_frames(truncated, stop, time.time() + 5, 'claude-fixture'))
        oversized = anthropic.StreamTranslation(Stream(b': ' + b'x' * (anthropic.MAX_RAW_BYTES + 1), split=65536),
                                                'claude-fixture', stop, time.time() + 5)
        with self.assertRaises(ValueError):
            b''.join(validated_frames(oversized, stop, time.time() + 5, 'claude-fixture'))


class OpenRouterEvidence(unittest.TestCase):
    def test_reported_cost_rounds_up_to_micros(self) -> None:
        for cost, micros in ((0.0001, 100), (0.00012345, 124), (0, 0), (1.5, 1500000), (-1, None), ('0.1', None), (True, None)):
            content = json.dumps({'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'cost': cost}}).encode()
            with self.subTest(cost=cost):
                self.assertEqual(outcome(1, 'h', content, 'openrouter', False)['providerReportedMicros'], micros)
        content = json.dumps({'usage': {'prompt_tokens': 1, 'completion_tokens': 1, 'cost': 0.5}}).encode()
        self.assertIsNone(outcome(1, 'h', content, 'mistral', False)['providerReportedMicros'])
        self.assertEqual(outcome(1, 'h', content, 'gemini', False)['reportedTotals'], {'input': 1, 'output': 1})


if __name__ == '__main__':
    unittest.main()
