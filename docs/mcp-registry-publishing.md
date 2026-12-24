# MCP Registry publication

The GitHub issue submission is not a registration. Follow the [official publishing quickstart](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx).

## Release gates

- Preserve the existing local stdio transport.
- Implement and test a Streamable HTTP MCP endpoint before advertising a remote URL.
- Require authenticated identities, validate Origin, isolate sessions and budgets, and enforce request and concurrency limits. Never use a shared server-side payer or accept wallet private keys from remote clients.
- Verify the final public HTTPS MCP endpoint using an actual MCP initialize and tools/list exchange. A REST endpoint or suspended hosting service is not sufficient.
- Confirm GitHub namespace ownership and the final release version. Proposed registry name: `io.github.ispro02/mcp-entreprises-fr`.
- Complete sandbox payment, database, security and regression gates before release. Do not activate production payments or purchase hosting as part of this procedure.

## Remote manifest

Create `server.json` at the project root using the current official schema. Include `name`, `description` (at most 100 characters), `version`, `repository` and a `remotes` array with `type: streamable-http` and the verified full HTTPS MCP endpoint URL. Do not commit a fabricated endpoint or any credentials. Document required authentication headers as metadata, never as literal secrets.

## Validate and publish

Install the official `mcp-publisher` binary using the quickstart. Run these commands from the project root after the release gates pass:

```sh
mcp-publisher validate
mcp-publisher login github
mcp-publisher publish
```

The repository owner must authorize the publisher through GitHub if required. Never share device codes or tokens. Verify the resulting version via the registry API and test the published endpoint independently. If publishing fails, report only redacted errors to the registry maintainers.

Publication is a separate release operation; CI must validate metadata without publishing. Until a real public MCP endpoint is available, this document is a preparation guide, not a claim that the service is listed.
