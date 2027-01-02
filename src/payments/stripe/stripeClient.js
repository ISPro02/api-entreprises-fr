'use strict';

const Stripe = require('stripe');

/**
 * Initialise le client Stripe officiel avec timeout explicite et sans log de clé.
 *
 * @param {object} config
 * @param {string} config.STRIPE_SECRET_KEY
 * @returns {Stripe}
 */
function createStripeClient(config) {
  if (!config.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY est requis pour initialiser le client Stripe.');
  }

  return new Stripe(config.STRIPE_SECRET_KEY, {
    maxNetworkRetries: 2,
    timeout: 15_000,
    appInfo: {
      name: 'api-entreprises-fr',
      version: '2.0.0',
    },
  });
}

module.exports = {
  createStripeClient,
};
