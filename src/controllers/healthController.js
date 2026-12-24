'use strict';

/**
 * Contrôleurs de santé (liveness) et de disponibilité (readiness).
 * Toujours gratuits et sans fuite d'informations sensibles.
 */
function createHealthControllers({ config, pool }) {
  function health(_req, res) {
    res.status(200).json({
      status: 'ok',
      service: 'api-entreprises-fr',
      version: '2.0.0',
      timestamp: new Date().toISOString(),
    });
  }

  async function ready(_req, res) {
    const checks = {
      database: 'not_configured',
      x402: config.X402_PAY_TO ? 'configured' : 'not_configured',
      stripe: config.STRIPE_SECRET_KEY && config.STRIPE_WEBHOOK_SECRET ? 'configured' : 'not_configured',
    };

    let isReady = true;

    if (pool) {
      try {
        await pool.query('SELECT 1');
        checks.database = 'ok';
      } catch {
        checks.database = 'unavailable';
        isReady = false;
      }
    }

    res.status(isReady ? 200 : 503).json({
      status: isReady ? 'ready' : 'not_ready',
      checks,
      timestamp: new Date().toISOString(),
    });
  }

  return { health, ready };
}

module.exports = {
  createHealthControllers,
};
