"""Subscription billing (OpenAI "Sign in with ChatGPT" plan usage) broker tests, loopback fixture only."""
import importlib.util
import json
from pathlib import Path
import sys
import threading
import time
import unittest

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[2] / 'scripts'))
_spec = importlib.util.spec_from_file_location('hermes_providers_fixture', HERE.parent / 'hermes-providers.py')
providers = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(providers)

import hermes_responses_translate as responses  # noqa: E402
import hermes_responses_stream as responses_stream  # noqa: E402
from hermes_files import digest, document  # noqa: E402
from hermes_gateway_broker import outgoing_body  # noqa: E402
from hermes_gateway_reply import validated_frames  # noqa: E402
from hermes_gateway_tools_reply import frames as validated_tool_frames  # noqa: E402
from hermes_provider_adapters import attempt_reservation, billing_of, input_allowance, target, validate_pricing  # noqa: E402
from hermes_tools_policy import schemas  # noqa: E402
from model_attempt_evidence import outcome  # noqa: E402

Fixture, Stream, sse, GRANT = providers.Fixture, providers.Stream, providers.sse, providers.GRANT
MODEL = 'gpt-6.2-sol'
USAGE = {'input_tokens': 40, 'input_tokens_details': {'cached_tokens': 10},
         'output_tokens': 30, 'output_tokens_details': {'reasoning_tokens': 12}}


def subscription(request: dict) -> dict:
    request['profile']['billing'] = 'subscription'
    return request


def text_events(parts: list[str], status: str = 'completed') -> list[dict]:
    response = {'id': 'resp_fixture', 'model': MODEL + '-2026-11-01', 'status': 'in_progress'}
    events = [{'type': 'response.created', 'response': response}, {'type': 'response.in_progress', 'response': response},
              {'type': 'response.output_item.added', 'output_index': 0, 'item': {'type': 'message', 'id': 'msg_1'}},
              {'type': 'response.reasoning_summary_text.delta', 'delta': 'hidden'}]
    events += [{'type': 'response.output_text.delta', 'item_id': 'msg_1', 'delta': part} for part in parts]
    return events + [{'type': 'response.output_text.done', 'item_id': 'msg_1'},
                     {'type': f'response.{status}', 'response': {**response, 'status': status, 'usage': USAGE}}]


def call_events(split: bool = True) -> list[dict]:
    response = {'id': 'resp_call', 'model': MODEL, 'status': 'in_progress'}
    item = {'type': 'function_call', 'id': 'fc_1', 'call_id': 'call_9', 'name': 'godseye_workspace_read', 'arguments': ''}
    deltas = ['{"path":', '"scratch/a.txt"}'] if split else []
    return ([{'type': 'response.created', 'response': response},
             {'type': 'response.output_item.added', 'output_index': 0, 'item': item}]
            + [{'type': 'response.function_call_arguments.delta', 'item_id': 'fc_1', 'delta': part} for part in deltas]
            + [{'type': 'response.output_item.done', 'item': {**item, 'arguments': '{"path":"scratch/a.txt"}'}},
               {'type': 'response.completed', 'response': {**response, 'status': 'completed', 'usage': USAGE}}])


class SubscriptionRequest(unittest.TestCase):
    def tool_request(self) -> tuple[dict, dict]:
        call = {'id': 'call_1', 'name': 'godseye_workspace_read', 'arguments': {'path': 'scratch/a.txt'}}
        state = {'toolCalls': {'call_1': digest(document(call))}}
        request = {'profile': {'provider': 'openai', 'billing': 'subscription', 'model': MODEL,
                               'limits': {'maxOutputTokens': 64, 'maxCostMicros': 10000}}, 'toolGrant': GRANT}
        body = {'model': MODEL, 'max_completion_tokens': 64, 'tools': schemas(GRANT), 'tool_choice': 'auto',
                'temperature': 0.2, 'top_p': 0.9, 'stream': True, 'stream_options': {'include_usage': True},
                'store': True, 'service_tier': 'flex', 'reasoning_effort': 'high', 'parallel_tool_calls': False,
                'messages': [
                    {'role': 'system', 'content': 'System rules.'},
                    {'role': 'developer', 'content': [{'type': 'text', 'text': 'Developer rules.'}]},
                    {'role': 'user', 'content': 'Read the file.'},
                    {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'call_1', 'type': 'function', 'function': {
                        'name': 'godseye_workspace_read', 'arguments': '{"path":"scratch/a.txt"}'}}]},
                    {'role': 'tool', 'tool_call_id': 'call_1', 'content': 'file text'}]}
        return request, json.loads(outgoing_body(json.dumps(body).encode(), request, state))

    def test_messages_tools_and_results_translate_to_responses_items(self) -> None:
        _request, sent = self.tool_request()
        self.assertEqual(sent['input'], [
            {'type': 'message', 'role': 'developer', 'content': [{'type': 'input_text', 'text': 'System rules.'}]},
            {'type': 'message', 'role': 'developer', 'content': [{'type': 'input_text', 'text': 'Developer rules.'}]},
            {'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': 'Read the file.'}]},
            {'type': 'function_call', 'call_id': 'call_1', 'name': 'godseye_workspace_read',
             'arguments': '{"path":"scratch/a.txt"}'},
            {'type': 'function_call_output', 'call_id': 'call_1', 'output': 'file text'}])
        self.assertEqual(sent['tools'][0]['type'], 'function')
        self.assertEqual(sent['tools'][0]['parameters'], schemas(GRANT)[0]['function']['parameters'])
        self.assertEqual((sent['store'], sent['stream'], sent['tool_choice'], sent['parallel_tool_calls']),
                         (False, True, 'auto', False))

    def test_unsupported_fields_are_never_sent(self) -> None:
        _request, sent = self.tool_request()
        for key in ('instructions', 'temperature', 'top_p', 'max_output_tokens', 'max_completion_tokens', 'max_tokens',
                    'metadata', 'user', 'prompt', 'truncation', 'background', 'previous_response_id', 'messages',
                    'stream_options', 'service_tier', 'reasoning_effort', 'n'):
            self.assertNotIn(key, sent)
        self.assertEqual(set(sent), {'model', 'input', 'store', 'stream', 'tools', 'tool_choice', 'parallel_tool_calls'})

    def test_unknown_fields_still_refused(self) -> None:
        request = {'profile': {'provider': 'openai', 'billing': 'subscription', 'model': MODEL,
                               'limits': {'maxOutputTokens': 64, 'maxCostMicros': 10000}}}
        for field in ('instructions', 'previous_response_id', 'metadata', 'background'):
            body = {'model': MODEL, 'max_completion_tokens': 64, field: 'x',
                    'messages': [{'role': 'user', 'content': 'Synthetic'}]}
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'Unknown model request field'):
                outgoing_body(json.dumps(body).encode(), request)

    def test_billing_refused_off_openai_and_with_a_price(self) -> None:
        for provider in ('anthropic', 'gemini', 'mistral', 'openrouter'):
            with self.subTest(provider=provider), self.assertRaisesRegex(ValueError, 'Unqualified billing mode'):
                billing_of({'profile': {'provider': provider, 'billing': 'subscription'}})
        with self.assertRaisesRegex(ValueError, 'Unqualified billing mode'):
            billing_of({'profile': {'provider': 'openai', 'billing': 'plan'}})
        with self.assertRaisesRegex(ValueError, 'Unqualified billing mode'):
            validate_pricing({'profile': {'provider': 'openai', 'billing': 'subscription', 'model': MODEL},
                              'price': providers.PRICE})
        validate_pricing({'profile': {'provider': 'openai', 'billing': 'subscription', 'model': MODEL}})

    def test_reservation_is_zero_and_target_is_the_responses_path(self) -> None:
        request = {'profile': {'provider': 'openai', 'billing': 'subscription', 'model': MODEL,
                               'limits': {'maxOutputTokens': 2048, 'maxCostMicros': 1000}}}
        self.assertEqual(attempt_reservation(request, 200000, 8192), 0)
        self.assertEqual(input_allowance(request, 8192), 262144)
        self.assertEqual(target('openai', None, 'subscription'), 'https://api.openai.com/v1/responses')
        self.assertEqual(target('openai', None), 'https://api.openai.com/v1/chat/completions')
        self.assertEqual(target('openai', 'http://127.0.0.1:9/v1', 'subscription'), 'http://127.0.0.1:9/v1/responses')


class SubscriptionStream(unittest.TestCase):
    def translate(self, events: list[dict]) -> responses_stream.StreamTranslation:
        return responses_stream.StreamTranslation(Stream(sse(events, named=True)), MODEL, threading.Event(), time.time() + 5)

    def test_text_stream_validates_for_hermes_and_keeps_raw_evidence(self) -> None:
        translated = self.translate(text_events(['Bonjour', ' monde']))
        stop = threading.Event()
        output = b''.join(validated_frames(translated, stop, time.time() + 5, MODEL))
        self.assertTrue(output.endswith(b'data: [DONE]\n\n'))
        self.assertIn(b'"content":"Bonjour"', output)
        self.assertNotIn(b'hidden', output)
        report = outcome(1, 'h', bytes(translated.raw), 'openai', True, True)
        self.assertEqual(report['categories'], {'input': 30, 'output': 18, 'cacheRead': 10, 'cacheWrite': 0, 'reasoning': 12})
        self.assertEqual(report['reportedTotals'], {'input': 40, 'output': 30})

    def test_function_call_round_trips_through_the_tool_validator(self) -> None:
        for split in (True, False):
            with self.subTest(split=split):
                accepted: list = []
                stop = threading.Event()
                translated = self.translate(call_events(split))
                output = b''.join(validated_tool_frames(translated, stop, time.time() + 5, MODEL, GRANT, accepted.extend))
                self.assertEqual(accepted, [{'id': 'call_9', 'name': 'godseye_workspace_read',
                                             'arguments': {'path': 'scratch/a.txt'}}])
                self.assertIn(b'"finish_reason":"tool_calls"', output)
        with self.assertRaises(ValueError):
            b''.join(validated_frames(self.translate(call_events()), threading.Event(), time.time() + 5, MODEL))

    def test_buffered_completion_for_non_streaming_hermes(self) -> None:
        stop = threading.Event()
        reply = json.loads(responses_stream.buffered_completion(self.translate(text_events(['a', 'b'])), stop, time.time() + 5))
        self.assertEqual(reply['choices'][0]['message'], {'role': 'assistant', 'content': 'ab'})
        self.assertEqual(reply['choices'][0]['finish_reason'], 'stop')
        incomplete = json.loads(responses_stream.buffered_completion(
            self.translate(text_events(['a'], 'incomplete')), stop, time.time() + 5))
        self.assertEqual(incomplete['choices'][0]['finish_reason'], 'length')

    def test_failures_map_to_distinct_reasons(self) -> None:
        cases = {'subscription_sharing_usage_limit_exceeded': 'subscription-limit',
                 'subscription_sharing_usage_unavailable': 'subscription-unavailable',
                 'subscription_sharing_user_unavailable': 'subscription-unavailable',
                 'subscription_sharing_user_not_eligible': 'subscription-refused',
                 'subscription_sharing_unsupported_capability': 'subscription-refused',
                 'subscription_sharing_route_not_supported': 'subscription-refused',
                 'subscription_sharing_invalid_user': 'subscription-refused',
                 'server_error': 'provider-or-transport'}
        for code, reason in cases.items():
            failed = text_events(['partial'])[:-1] + [{'type': 'response.failed', 'response': {
                'id': 'resp_fixture', 'model': MODEL, 'status': 'failed', 'error': {'code': code, 'message': 'x'}}}]
            for events in (failed, text_events([])[:1] + [{'type': 'error', 'code': code, 'message': 'x'}]):
                with self.subTest(code=code, kind=events[-1]['type']):
                    with self.assertRaises(responses.SubscriptionError) as raised:
                        b''.join(validated_frames(self.translate(events), threading.Event(), time.time() + 5, MODEL))
                    self.assertEqual(raised.exception.reason, reason)
                    self.assertEqual(responses.failure_reason(raised.exception, 'subscription', 'x'), reason)

    def test_pre_stream_refusals_classify_without_vendor_text(self) -> None:
        def body(code: str) -> bytes:
            return json.dumps({'error': {'code': code, 'message': 'vendor text'}}).encode()
        self.assertEqual(responses.refusal_reason(429, body('subscription_sharing_usage_limit_exceeded')), 'subscription-limit')
        self.assertEqual(responses.refusal_reason(403, body('subscription_sharing_user_not_eligible')), 'subscription-refused')
        self.assertEqual(responses.refusal_reason(503, body('subscription_sharing_usage_unavailable')), 'subscription-unavailable')
        self.assertEqual(responses.refusal_reason(401, b'{"detail": "Unauthorized"}'), 'subscription-refused')
        self.assertEqual(responses.refusal_reason(500, b'not json'), 'provider-or-transport')

    def test_foreign_models_and_unknown_events_refused(self) -> None:
        foreign = text_events(['a'])
        foreign[0] = {'type': 'response.created', 'response': {'id': 'r', 'model': 'gpt-other'}}
        unknown = text_events(['a'])[:2] + [{'type': 'response.web_search_call.searching'}]
        for events in (foreign, unknown, text_events(['a'])[:-1]):
            with self.assertRaises(ValueError):
                b''.join(validated_frames(self.translate(events), threading.Event(), time.time() + 5, MODEL))

    def test_only_dated_snapshots_of_the_label_are_accepted(self) -> None:
        from hermes_responses_translate import check_model
        for reported in (None, MODEL, MODEL + '-2026-12-01'):
            check_model(reported, MODEL)
        for reported in (MODEL + '-pro', MODEL + '-2026-12', MODEL + '-2026-12-01-x', 7):
            with self.subTest(reported=reported), self.assertRaises(ValueError):
                check_model(reported, MODEL)


class SubscriptionBroker(providers.ProviderBroker):
    """The production Broker against the loopback fixture: same host, Responses path, no price."""

    def test_broker_posts_responses_with_the_access_token_and_counts_requests(self) -> None:
        Fixture.reply = (200, 'text/event-stream', sse(text_events(['fixture text'])), {'x-request-id': 'req-sub'})
        request = subscription(self.request('openai', MODEL, price=None))
        status, content, state, messages, post = self.run_broker(request, {
            'model': MODEL, 'messages': [{'role': 'user', 'content': 'Synthetic only'}],
            'max_completion_tokens': 64, 'stream': True})
        self.assertEqual(status, 200)
        self.assertTrue(content.endswith(b'data: [DONE]\n\n'))
        self.assertEqual(post['path'], '/v1/responses')
        self.assertEqual(post['headers'].get('authorization'), 'Bearer synthetic-provider-key')
        self.assertEqual((post['body']['store'], post['body']['stream']), (False, True))
        self.assertEqual(state['requests'], 1)
        self.assertNotIn('reservedCostMicros', state)
        intent = next(item for item in messages if item['kind'] == 'attempt-intent')['attempt']
        self.assertEqual((intent['provider'], intent['model']), ('openai', MODEL))
        report = state['attempts'][0]
        self.assertEqual(report['categories']['reasoning'], 12)
        self.assertEqual(report['providerRequestId'], 'req-sub')

    def test_broker_records_the_plan_limit_reason(self) -> None:
        refusal = json.dumps({'error': {'code': 'subscription_sharing_usage_limit_exceeded', 'message': 'x'}}).encode()
        Fixture.reply = (429, 'application/json', refusal, {})
        request = subscription(self.request('openai', MODEL, price=None))
        status, _content, state, _messages, _post = self.run_broker(request, {
            'model': MODEL, 'messages': [{'role': 'user', 'content': 'Synthetic only'}],
            'max_completion_tokens': 64, 'stream': True})
        self.assertEqual(status, 502)
        self.assertEqual(state['brokerStatus']['reason'], 'subscription-limit')


# The inherited API-billing cases already run in hermes-providers.py.
for _name in [name for name in vars(providers.ProviderBroker) if name.startswith('test_')]:
    setattr(SubscriptionBroker, _name, None)


if __name__ == '__main__':
    unittest.main()
