# Hugging Face Inference Providers and Inference Endpoints

ThirdeyeAI supports two Hugging Face paths through the existing OpenAI-compatible chat adapter:

1. **Inference Providers (serverless, recommended for model comparison):** route through Hugging Face at `https://router.huggingface.co/v1`. Hugging Face selects an eligible provider; use a model suffix such as `:cheapest` or a provider suffix to control routing.
2. **Inference Endpoints (dedicated vLLM, later production candidate):** route to the endpoint's own `https://<endpoint-host>/v1` URL. Compute-hour charges are separate from ThirdeyeAI token-credit accounting.

## Serverless Inference Providers

### Staging configuration

1. Create a replacement fine-grained Hugging Face token with permission to make inference-provider calls. Do not put tokens in source, SQL, issue comments, or chat.
2. Add it directly to the **staging** secret store as `PROV_HUGGINGFACE_API_KEY`. Do not add it to production.
3. Use `provider = 'huggingface'`, `base_url = 'https://router.huggingface.co/v1'`, and the exact Hub model ID (including an optional routing suffix) in `upstream_model`.
4. Keep the catalogue row disabled until the staging credential, budget controls, and model prices have been checked.

Example staging-only catalogue rows (do not run against production):

```sql
INSERT INTO models_catalog (
  model, provider, upstream_model, base_url,
  price_in_1m_usd_micros, price_out_1m_usd_micros, enabled
) VALUES
  ('hf-compare/gpt-oss-20b', 'huggingface', 'openai/gpt-oss-20b:cheapest',
   'https://router.huggingface.co/v1', 30000, 130000, false),
  ('hf-compare/deepseek-v4-flash', 'huggingface', 'deepseek-ai/DeepSeek-V4-Flash:cheapest',
   'https://router.huggingface.co/v1', 70000, 140000, false),
  ('hf-compare/qwen3.5-35b-a3b', 'huggingface', 'Qwen/Qwen3.5-35B-A3B:cheapest',
   'https://router.huggingface.co/v1', 140000, 1000000, false)
ON CONFLICT (model) DO NOTHING;
```

The prices above are a **2026-11-30 discovery snapshot**, not a guaranteed quote or a permanent rate card. The Hugging Face model browser currently lists example cheapest routes around $0.03/$0.13 per 1M tokens for gpt-oss-20b, $0.07/$0.14 for DeepSeek-V4-Flash, and $0.14/$1.00 for Qwen3.5-35B-A3B. Re-check the model/provider price immediately before testing and update the catalogue rate card accordingly. The catalogue prices are ThirdeyeAI's customer billing rates; do not assume they are identical to upstream provider prices.

### Comparison protocol

- Start with one short, identical prompt per model; only expand after checking actual usage and spend.
- Use a maximum of 1,000 input tokens and 256 output tokens per comparison call.
- Use deterministic, comparable prompts covering (a) coding/debugging, (b) structured reasoning, and (c) tool/function-call formatting.
- Pin `:cheapest` for the first cost-focused pass. If comparing provider latency, pin the same named provider for each model where that provider serves all candidates; otherwise label provider differences clearly.
- Record model ID, resolved provider (when returned), request ID, input/output tokens, latency, errors, and observed HF billing usage.
- Stop before the aggregate upstream spend reaches **US$1.00**. Do not treat ThirdeyeAI's user-credit ledger as an upstream spend cap. A Hugging Face PRO credit or free allowance is not a hard US$1 limit; do not make paid requests until the available HF balance/credits and the intended hard-stop procedure are confirmed.
- Do not use automatic retries in the benchmark runner. A failed request is recorded and reviewed before any retry.
- Keep the API key's staging access narrow. Never log the Authorization header or token.

For Team/Enterprise organization billing, Hugging Face documents the `X-HF-Bill-To` header and organization-level controls. Do not send that header for the `thirdeye-ai` organization unless its billing plan and membership support it. Personal and organization billing must not be conflated.

## Dedicated Inference Endpoints (later)

1. Deploy a model from the Hugging Face Hub using **Inference Endpoints** and select **vLLM** as the inference engine.
2. Configure a private/authenticated endpoint and use scale-to-zero where appropriate.
3. Set `PROV_HUGGINGFACE_API_KEY` only in the intended ThirdeyeAI environment to a token permitted to call the endpoint.
4. Add an enabled `models_catalog` row with `provider = 'huggingface'`, the actual vLLM served model ID, and the endpoint URL ending in `/v1`.

Do not create or start a dedicated endpoint until the selected model, hardware, region, and hourly cost have been explicitly reviewed. Dedicated endpoint compute is billed by provisioned time, including initialization/running, and is separate from per-token serverless pricing.

## ThirdeyeAI accounting and release gates

- The existing OpenAI-compatible adapter sends chat completions to `<base_url>/chat/completions`, including streaming requests.
- ThirdeyeAI's catalogue rate, user credit ledger, API-key budget, and usage events are platform-side accounting. They do **not** impose a cap on Hugging Face's account-level charges.
- Confirm the provider's returned usage fields before relying on exact customer billing. Token estimates are not a production metering guarantee.
- Keep the integration in staging until typecheck, full regression, live staging smoke, usage reconciliation, and independent QA/SENTINEL approval of the same commit SHA pass.
- No production secrets, production database writes, merges, or deployments are authorized by this setup.
