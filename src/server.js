'use strict';

require('dotenv').config({ quiet: true });
const { createApp } = require('./app');

/**
 * Démarre le serveur HTTP de production avec timeouts explicites et arrêt propre.
 */
function startServer() {
  const { app, config, logger, close } = createApp();

  const server = app.listen(config.PORT, () => {
    logger.info(
      {
        port: config.PORT,
        nodeEnv: config.NODE_ENV,
        edition: config.API_EDITION,
        ...(config.isBusiness ? {} : {
        network: config.networkConfig.id,
        networkCaip2: config.networkConfig.caip2,
        priceUsdc: config.PRICE_USDC,
        x402Enabled: Boolean(config.X402_PAY_TO),
        stripeConfigured: Boolean(config.STRIPE_SECRET_KEY && config.STRIPE_WEBHOOK_SECRET),
        }),
        postgresConfigured: Boolean(config.DATABASE_URL || config.BUSINESS_DB_PASSWORD_FILE),
      },
      'Serveur API Entreprises France démarré'
    );
  });

  // Timeouts défensifs contre les connexions lentes / Slowloris derrière proxy
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000;

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Arrêt propre du serveur demandé');

    const forceTimer = setTimeout(() => {
      logger.error('Délai d’arrêt propre dépassé, arrêt forcé');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close(async () => {
      try {
        await close();
        logger.info('Connexions fermées proprement');
        process.exit(0);
      } catch (err) {
        logger.error({ err: { message: err.message } }, 'Erreur lors de la fermeture des ressources');
        process.exit(1);
      }
    });
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error(
      { errMessage: reason instanceof Error ? reason.message : String(reason) },
      'Promesse rejetée non gérée'
    );
  });

  process.on('uncaughtException', (err) => {
    logger.fatal({ errName: err.name, errMessage: err.message }, 'Exception non interceptée');
    shutdown('uncaughtException');
  });

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer,
};
