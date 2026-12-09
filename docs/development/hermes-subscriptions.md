# Hermes subscription billing (ChatGPT plan usage)

A Hermes profile pays for model calls in one of two **billing modes**:

| Provider   | API key | Subscription |
|------------|---------|--------------|
| OpenAI     | yes     | yes — "Sign in with ChatGPT" plan usage (opt-in) |
| Anthropic  | yes     | **no** — Anthropic forbids intermediating Claude subscription credentials |
| Gemini, Mistral, OpenRouter | yes | no |

API billing is unchanged (ADR-026/027): a reviewed, unexpired price is required, frozen at admission,
and the broker reserves money from it. Subscription billing uses OpenAI's sanctioned
"Sign in with ChatGPT" plan-usage programme for open-source / locally hosted apps. It never uses
`chatgpt.com/backend-api`, the Codex CLI client id or a Codex `auth.json`.

> **Eligibility is unverified.** OpenAI's documentation does not explicitly say whether a privately
> self-hosted, single-owner platform qualifies for this programme. The feature is opt-in: enable it
> only if you accept that uncertainty, and stop using it if OpenAI says otherwise.

## What changes for a subscription profile

- **Models:** only the reviewed allowlist `AGENT_SUBSCRIPTION_MODELS` (OpenAI: `gpt-6.2-sol`,
  `gpt-6.1-sol`, `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-astra`); no price is required or frozen.
  Another model is refused with `AGENT_SUBSCRIPTION_MODEL_UNSUPPORTED`; a subscription on another
  provider with `AGENT_BILLING_UNSUPPORTED` (422).
- **Money:** the task freezes `price: null`, the plan and grant reserve 0 micros and attempts are
  recorded with `billing: "subscription"`, no price id and an estimate of 0 once their outcome is
  known (the console shows « inclus dans l'abonnement »). Request, concurrency, turn and time limits,
  the kill switch and the output byte caps still apply.
- **Traffic:** the broker translates Hermes' chat-completions request into a Responses request on the
  same host (`POST https://api.openai.com/v1/responses`, `store: false`, `stream: true`, no
  `instructions`, sampling, `max_output_tokens`, metadata or hosted tools) and translates the stream
  back. Output is bounded by the broker's response byte caps instead of `max_output_tokens`.
- **Limits:** usage counts against your ChatGPT plan limits, shared with your other apps. A plan limit
  is recorded as broker reason `subscription-limit` (see https://chatgpt.com/settings/usage);
  other plan-usage refusals as `subscription-unavailable` or `subscription-refused`.

## Owner procedure

1. **Server host id (once).** Each host has its own `ext_agent_host_id`. On the server:

   ```sh
   ssh godseye-pro sudo bash /opt/godseye/infra/dedicated-server/p19-hermes-host-id.sh
   ```

   It creates `/var/lib/godseye/state/hermes-ext-agent-host-id` (`urn:uuid:<uuid v4>`) the first time
   and always prints the same value. It is an identifier, not a secret.

2. **Sign in on your own computer** (the browser flow needs a loopback callback on `127.0.0.1`):

   ```sh
   bun scripts/hermes-chatgpt-login.ts --host-id urn:uuid:<server host id> --out ./godseye-chatgpt.json
   ```

   Open the printed URL and sign in with your ChatGPT account. The first sign-in registers GODSEYE
   (`agent_name_hint=GODSEYE`) and OpenAI issues an `oaiapp_...` client id; the script prints it —
   pass it with `--client-id` on later sign-ins. The script checks the granted scope contains
   `chatgpt.tokens.use.direct`, writes the credential (mode 0600, never overwritten) and prints no
   token.

3. **Copy the file to the server** (for example `scp ./godseye-chatgpt.json godseye-pro:` then
   `chmod 600` it there), then **write the binding** (create-only, like the API-key bindings):

   ```sh
   ssh -t godseye-pro sudo bash /opt/godseye/infra/dedicated-server/p19-hermes-binding-write.sh \
     --project <project uuid> --environment <environment uuid> --role operations \
     --billing subscription --credential-file /home/<you>/godseye-chatgpt.json
   ```

   The credential must name this server's host id. It is stored at OpenBao
   `godseye/bindings/hermes-openai-subscription` as
   `[{projectId, environmentId, role, credential: {clientId, extAgentHostId, refreshToken, subject, scopes}}]`.
   Then delete both copies of the file (`shred -u`), run `sudo p19-activate-hermes.sh --reload-bindings`
   (add `--refresh-policy` once so the renderer may read the new path) and revoke the admin token.

4. **Choose the billing mode on the profile.** In the console (Agents → profile), pick OpenAI, then
   « Abonnement ChatGPT », then an allowlisted model.

## How the credential is kept

The renderer writes `hermes-openai-subscription-bindings.json` on tmpfs next to the other binding
files. Refresh tokens rotate on every refresh, so the control API keeps the live credential in a
private state file under its state directory (`<state dir>/hermes-subscriptions/`, mode 0600, atomic
temp + rename, one file per binding). It is seeded from the binding the first time and again whenever
the binding carries a new refresh token (a new owner sign-in). Refreshes are serialized per binding.
The broker only ever receives a short-lived access token (refreshed when less than 5 minutes remain);
the refresh token never leaves the control API, and no token is logged.

If a refresh fails with `invalid_grant`, `refresh_token_expired`, `refresh_token_reused` or a similar
error, the credential is dead: tasks fail with `AGENT_SUBSCRIPTION_SIGNIN_REQUIRED` and nothing is
retried. Sign in again (step 2), then replace the OpenBao document with your own OpenBao session
(the write script never overwrites) and restart the renderer and control API.

## Revocation

Revoke GODSEYE's access from your ChatGPT account settings at https://chatgpt.com (connected apps),
then delete `godseye/bindings/hermes-openai-subscription` and switch subscription profiles back to
« Clé API ». The control API's live state file becomes unusable once the binding is gone.

Coding runners (Codex, Claude Code) remain API-key only.
