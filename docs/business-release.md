# Business delivery and release review

The deliverable is a customer-operated installation, its documentation and any separately agreed update or support service. Access does not depend on a vendor-hosted API or payment platform. Agree on support scope, response times, retention and maintenance windows separately. No telemetry or remote access for the vendor is required.

## Distribution checklist

1. Confirm the software rights holder and any third-party contributions. Both the original package and this branch declare `ISC` in `package.json`. Preserve copyright and permission notices under the [ISC terms](https://opensource.org/license/ISC). The package declaration alone does not identify a copyright owner. Have the rights holder approve the attribution and complete license notice before delivering copies. Do not promise exclusive rights to the public code.
2. Build from the reviewed commit using the [installation guide](business-installation.md). Record the commit, supported platform, image digests, lockfile, CI evidence and any approved exceptions. Keep the Cloud development environment separate.
3. Inspect the installed npm inventory with `docker compose exec -T api cat /app/business-dependencies.json`. Each entry points to the original notice files under `/app`. Keep them intact. Some packages carry their license in a README. The build uses a restricted set of dependencies and omits payment SDKs. CI rejects an unknown license expression or missing notice. Review the actual text and any bundled components before shipping. This mechanical check cannot establish ownership.
4. Review the Node, Debian and PostgreSQL image components, Docker terms applicable to the customer's tooling, vulnerability reports and any source or attribution obligations separately. The npm report covers application dependencies only. Prefer a local build using the customer's own official base images. If you redistribute images, include the required notices and source arrangements with the delivery. Keep approved image digests current through a new tested commit.
5. Keep an encrypted, recoverable backup, a previous release and a documented path for security fixes. Define who owns OS updates, database minor releases, certificate renewal and key revocation. No automatic upgrades or external access are installed by this project.

## Data handling

The [official company search service](https://www.data.gouv.fr/dataservices/api-recherche-dentreprises) sets an upstream limit of seven calls per second and can lower it. Business caps outgoing requests per process and shares the provider across REST and MCP. Separate installations sharing an egress IP need an aggregate limit. Cache defaults are six hours for positive results and ten minutes for negative lookups. A change to a dissemination status can therefore take time to reach an existing cache. Restart all API instances to clear memory promptly for a confirmed suppression request.

Preserve INSEE/Sirene, INPI/RNE, source links, available upstream update dates and the [Open Licence 2.0](https://www.data.gouv.fr/pages/legal/licences/etalab-2-0) attribution where applicable. Check field-specific terms before reuse. `retrieved_at` describes this application's fetch time. `date_mise_a_jour` is supplied separately when present. Do not imply government endorsement, legal certification or live VAT validation. Respect [INSEE dissemination choices](https://www.insee.fr/fr/information/7456564). The formatter suppresses names, locations and officers for units flagged P or N and restricts flagged establishment addresses.

The operator controls access to the installation. Review the purpose, legal basis, minimization, notices, rights handling, retention and deletion for account emails, usage logs, IP information, backups and any information about natural persons. Queries leave the customer's environment for the French public service on cache misses. Review the downstream use of results by MCP clients and their model providers. [Public personal data can remain subject to data protection rules](https://www.cnil.fr/fr/reutilisation-de-vos-donnees-publiees-sur-internet-des-fins-commerciales-quels-sont-vos-droits).

For an international customer, map locations and recipients for the application, model, logs, support and backups. Determine whether a regulated transfer occurs and document the applicable safeguards, including any relevant adequacy scope or contractual measures. Consult the [CNIL transfer guidance](https://www.cnil.fr/fr/les-outils-de-la-conformite/transferer-des-donnees-hors-de-lue) and [US-specific questions](https://www.cnil.fr/fr/adequation-des-etats-unis-les-premieres-questions-reponses) before live processing. Measure cold and warm lookup latency from the intended client network. Local CI timing with fixtures cannot predict transatlantic performance.

## Acceptance record

| Check | Evidence to keep |
| --- | --- |
| Source integrity | Exact commit, base comparison, independent review, CI logs and dependency report |
| Private installation | Loopback port, isolated PostgreSQL, absent billing routes and denied privilege checks |
| Client access | Read key issued once, authorized REST and MCP responses, invalid, expired and revoked keys denied |
| Resilience | Measured load, upstream throttling, migration rerun, independent restore and upgrade from the prior version |
| Customer operations | Named administrator, encrypted backup location, restore drill, key rotation procedure and support path |
| Public or commercial changes | Separate approval of hosting, live payment settings, data handling and final release terms |

## Separate Cloud and public release decisions

Before merging a branch that also changes Cloud, review the exact head, changes to main, branch protections, external deployments and dependency findings. Require the complete sandbox receipts for Stripe test payment and refund and Base Sepolia settlement, staging database checks, local TLS and authenticated MCP concurrency checks. Keep release approval separate from a commercial launch.

The registry CI uses a non-routable fixture. Follow [registry preparation](mcp-registry-publishing.md) and verify the actual HTTPS URL, authentication, certificates, namespace control and metadata before publishing anything. The private Business package needs no public registry listing. Do not point remote clients at loopback on another machine.

For any later Cloud launch use a separate live environment and explicit approval. Review webhooks, taxes, support and refund policy, pricing, encrypted backups and monitoring. Keep the existing EUR test price unchanged. Treat a future USD price as a distinct reviewed price ID with its own currency and minor-unit amount. Keep live Stripe keys, mainnet, public deployment and package publication disabled throughout technical testing.
