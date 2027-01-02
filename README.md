# French company lookup API and MCP server

Look up companies and establishments by name, SIREN or SIRET. Responses include French field names, the source and a disclaimer. A result can contain several candidates. An administrative status can be unknown. Computed VAT numbers still require separate verification. This service does not issue official certificates or Kbis extracts.

## Choose an installation

| | Business | Cloud |
| --- | --- | --- |
| Start | [Private Docker installation](docs/business-installation.md) | Node.js with `API_EDITION=cloud`, the default outside Docker |
| Company search | Read key | Free preview |
| Full lookup | Read key, no credit debit | Account credits or an x402 payment |
| Database | Private PostgreSQL 16 supplied with Compose | Operator provisioned PostgreSQL |
| MCP | Local stdio or optional authenticated HTTP | Local stdio or optional authenticated HTTP with account billing |

The repository supplies software. No hosted endpoint, public registry entry or npm release is advertised. The Business stack still needs outbound HTTPS access to the [French government company search service](https://www.data.gouv.fr/dataservices/api-recherche-dentreprises) for cache misses. Review [distribution and operating responsibilities](docs/business-release.md) before delivery.

## REST contract

| Method and path | Purpose |
| --- | --- |
| `GET /` | Edition metadata and available routes |
| `GET /health` and `GET /ready` | Process health and dependency readiness |
| `GET /api/companies/search?q=danone&limit=5` | Short list of candidates |
| `GET /api/company?q=552032534` | Company details, exact identifier matching or disambiguation |
| `POST /mcp` | Optional stateless Streamable HTTP, enabled explicitly |

Send a single `X-API-Key` or `Authorization: Bearer` header when a read key is required. Never put keys in URLs. Use `company:read` for company access. Check `Retry-After` on throttling. A missing key returns 401 on Business. A valid key without the necessary scope returns 403.

Cloud adds `GET /api/pricing`, `GET /api/account/credits`, `GET /api/account/transactions`, `POST /api/stripe/checkout` and `POST /api/stripe/webhook`. Read the configured prices before testing. An uncredentialed Cloud lookup may return a 402 challenge. Never combine a key with payment headers. Keep signing keys on the client. A remote MCP instance uses the authenticated account and never signs payments.

## MCP tools

Both `search_french_companies` and `verify_french_company` take a string field named `query`. Use the first to select an identifier and the second for the detailed record. With stdio, set `API_BASE_URL` explicitly to an endpoint you control. The local client uses HTTPS unless explicitly allowed to reach loopback. See [private MCP configuration](docs/business-installation.md#connect-an-mcp-client) and [registry preparation](docs/mcp-registry-publishing.md).

## Develop and verify

Use Node.js 22 and a clean checkout. Use sandbox credentials only. Never copy a customer or production environment into a test runner.

```sh
npm ci --ignore-scripts
npm run lint -- --max-warnings=0
npm run test:smoke
npm test
npm audit --omit=dev --audit-level=high
```

For the PostgreSQL suite, set `TEST_DATABASE_URL` to an isolated disposable database whose name ends in `_test`. The in-memory fallback cannot establish transaction or locking behavior. CI also runs concurrent requests, a ledger dump and restore, local TLS and a separate private Docker installation. [Security and reconciliation checks](docs/security-checks.md) describe the remaining release gates.

For local Cloud development review `.env.example`, supply a separate database and a strong key pepper, run `npm run db:migrate` and start with `npm start`. The stdio client starts with `npm run mcp` using its own process environment. The example is for Cloud development only.
