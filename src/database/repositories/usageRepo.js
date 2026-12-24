'use strict';

const crypto = require('crypto');

/**
 * Repository pour la traçabilité d'usage API et le journal d'audit sécurité.
 */
class UsageRepository {
  /**
   * @param {import('pg').Pool} pool
   */
  constructor(pool) {
    this.pool = pool;
  }

  async recordUsage({
    accountId = null,
    apiKeyId = null,
    requestId,
    method,
    endpoint,
    paymentMethod,
    statusCode,
    cacheHit = false,
    latencyMs = 0,
    queryType = null,
    clientIpHash = null,
  }) {
    await this.pool.query(
      `INSERT INTO api_usage (
         id, account_id, api_key_id, request_id, method, endpoint,
         payment_method, status_code, cache_hit, latency_ms, query_type, client_ip_hash
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        crypto.randomUUID(),
        accountId,
        apiKeyId,
        requestId,
        method,
        endpoint,
        paymentMethod,
        statusCode,
        cacheHit,
        Math.max(0, Math.round(latencyMs)),
        queryType,
        clientIpHash,
      ]
    );
  }

  async recordAudit(
    { actorType, actorId = null, action, resourceType = null, resourceId = null, requestId = null, metadata = {} },
    clientOrPool = this.pool
  ) {
    await clientOrPool.query(
      `INSERT INTO audit_logs (
         id, actor_type, actor_id, action, resource_type, resource_id, request_id, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        crypto.randomUUID(),
        actorType,
        actorId,
        action,
        resourceType,
        resourceId,
        requestId,
        JSON.stringify(metadata),
      ]
    );
  }
}

module.exports = {
  UsageRepository,
};
