# Hugging Face Inference Endpoints (vLLM)

ThirdeyeAI can broker a dedicated Hugging Face Inference Endpoint running vLLM through the existing OpenAI-compatible provider adapter.

## Configuration

1. Deploy a model from the Hugging Face Hub using **Inference Endpoints** and select **vLLM** as the inference engine.
2. Configure the endpoint with the model and access policy required by your workload.
3. Set `PROV_HUGGINGFACE_API_KEY` in the intended ThirdeyeAI environment to a Hugging Face token permitted to call the endpoint. Never commit the token.
4. Add an enabled `models_catalog` row for each model exposed through the endpoint:

```sql
INSERT INTO models_catalog (
  model, provider, upstream_model, base_url,
  price_in_1m_usd_micros, price_out_1m_usd_micros, enabled
) VALUES (
  'hf/<catalog-name>', 'huggingface', '<vllm-served-model-id>',
  'https://<your-endpoint-host>/v1',
  <input-price-per-1m-tokens-in-usd-micros>,
  <output-price-per-1m-tokens-in-usd-micros>,
  true
);
```

Use the actual endpoint URL and served model ID from the Hugging Face endpoint configuration. Set catalogue prices from the current upstream cost model and intended ThirdeyeAI margin; do not assume that GPU-hour endpoint charges are equivalent to per-token charges.

## Billing and cost controls

- ThirdeyeAI measures returned prompt/completion token usage and applies the configured catalogue rate and platform margin.
- Hugging Face Inference Endpoints bill the endpoint owner for provisioned compute time. Scale-to-zero or pausing can reduce idle cost, but cold starts affect latency.
- Maintain a separate upstream infrastructure budget and spend alert. The ThirdeyeAI customer credit ledger does not automatically cap Hugging Face infrastructure charges.
- Begin with one low-cost endpoint, one catalog entry, a low API-key budget, and a small staging-only agent budget.
- Do not enable production routing until QA and SENTINEL verify real usage accounting, failed-call behavior, streaming settlement, and upstream cost reconciliation.

## Compatibility

The provider uses the existing OpenAI-compatible chat-completions adapter. The endpoint base URL should end in `/v1`; the adapter appends `/chat/completions`. Streaming and non-streaming requests use the same adapter. Actual token usage must be present in the upstream response for exact token billing; fallback token estimates are not a substitute for a production metering guarantee.
