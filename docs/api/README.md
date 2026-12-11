# Scalar API Reference — local preview

The public OpenAPI contract is maintained at `openapi/public/openapi.yaml`.

## Validate and preview locally

From the repository root:

```bash
npx --yes @scalar/cli document validate openapi/public/openapi.yaml
npx --yes @scalar/cli document lint openapi/public/openapi.yaml --rule .spectral.yaml
npx --yes @scalar/cli document serve openapi/public/openapi.yaml --port 8788
```

Open the local address printed by Scalar CLI. This is a local preview only; it does not publish the contract to Scalar's hosted services or deploy a documentation site.

## Hybrid hosting decision

- The API contract stays versioned in this repository.
- The open-source Scalar API Reference is the intended self-hosted presentation layer.
- The Scalar CLI local server is used for preview and review while the application hosting integration is designed.
- Hosted Scalar Docs/Registry/MCP remain optional and approval-gated.
- No production or staging deployment is performed by this workflow.

## Staging publication gate

Before a staging docs route or static asset is enabled, confirm the existing Cloudflare Worker/static asset topology and staging hostname. Do not assume the production Worker or canonical domain is a staging environment. Do not add a public production route as a shortcut.
