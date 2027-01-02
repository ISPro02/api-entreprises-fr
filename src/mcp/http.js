'use strict';

const express = require('express');
const { randomUUID } = require('node:crypto');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const { verifyFrenchCompanyInputSchema } = require('../validators/mcpSchemas');
const { LIMITS } = require('../config/constants');

const result = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const failure = (text) => ({ isError: true, content: [{ type: 'text', text }] });

// One server and transport per POST. Only the durable account balance survives.
function createRemoteRouter({ config, authMiddlewares, rateLimiters, companiesService, creditsRepo, logger }) {
  const router = express.Router();
  const origins = new Set(config.corsAllowedOrigins || []);
  const active = new Map();
  let total = 0;

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const origin = req.get('origin');
    if (origin !== undefined && (!origin || origin === 'null' || !origins.has(origin))) {
      return res.sendStatus(403);
    }
    if (req.method !== 'POST') return res.set('Allow', 'POST').sendStatus(405);
    if (req.originalUrl.includes('?') || ['mcp-session-id', 'payment-signature', 'x-payment']
      .some((key) => req.headers[key] !== undefined)) return res.sendStatus(400);
    if (req.get('authorization') && req.get('x-api-key')) return res.sendStatus(400);
    if (!req.is('application/json')) return res.sendStatus(415);
    next();
  });

  router.post('/', authMiddlewares.requireApiKeyAuth('company:read'),
    rateLimiters.companyLimiter, express.json({ limit: '16kb', inflate: false }),
    async (req, res) => {
      const body = req.body;
      if (!body || Array.isArray(body) || body.jsonrpc !== '2.0' ||
          typeof body.method !== 'string') return res.sendStatus(400);
      if (body.method === 'tools/call' && (body.id === undefined || body.id === null ||
          !z.object(verifyFrenchCompanyInputSchema).strict().safeParse(body.params?.arguments).success)) {
        return res.sendStatus(400);
      }
      const { accountId } = req.auth;
      if (!accountId) return res.sendStatus(403);
      const count = active.get(accountId) || 0;
      if (total >= 32 || count >= 4) return res.set('Retry-After', '1').sendStatus(429);

      const server = new McpServer({ name: 'mcp-entreprises-fr', version: '2.0.0' });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined, enableJsonResponse: true,
      });
      let work;
      const track = (fn) => (args) => {
        work = fn(args);
        return work;
      };
      const amount = config.CREDITS_PER_COMPANY_LOOKUP;
      server.tool('search_french_companies', 'Company search preview.',
        verifyFrenchCompanyInputSchema, { readOnlyHint: true, idempotentHint: true },
        track(async ({ query }) => {
          try {
            return result((await companiesService.searchPreview(query, LIMITS.DEFAULT_DISAMBIGUATION_RESULTS)).payload);
          } catch {
            return failure('Search unavailable.');
          }
        }));
      server.tool('verify_french_company', config.isBusiness
        ? 'Full company lookup.' : 'Full company lookup. Credits charged per call: ' + amount,
        verifyFrenchCompanyInputSchema, { readOnlyHint: !!config.isBusiness, idempotentHint: !!config.isBusiness, destructiveHint: false },
        track(async ({ query }) => {
          const requestId = randomUUID();
          const operation = { accountId, requestId, amount };
          let charged = false;
          try {
            if (!config.isBusiness) {
              const debit = await creditsRepo.debitCredits({ ...operation, description: 'MCP company lookup' });
              if (!debit.applied) return failure('Credit debit declined.');
              charged = true;
            }
            return result((await companiesService.lookupCompany(query)).payload);
          } catch {
            if (charged) {
              try {
                const refund = await creditsRepo.refundFailedUsage(operation);
                if (!refund.applied && !refund.duplicate) throw new Error();
              } catch {
                logger.error({ requestId }, 'MCP refund requires reconciliation');
                return failure('Refund pending review. Reference ' + requestId);
              }
            }
            return failure('Lookup unavailable. Reference ' + requestId);
          }
        }));

      active.set(accountId, count + 1);
      total++;



      // Track completion at the transport boundary through the response lifecycle.
      try {
        await server.connect(transport);

        const finished = new Promise((resolve) => {
          res.once('finish', resolve);
          res.once('close', resolve);
          if (res.destroyed) resolve();
        });
        await transport.handleRequest(req, res, body);
        await finished;
      } finally {
        await work;
        total--;
        const remaining = active.get(accountId) - 1;
        if (remaining) active.set(accountId, remaining);
        else active.delete(accountId);
        await server.close();
      }
    });
  return router;
}

module.exports = { createRemoteRouter };
