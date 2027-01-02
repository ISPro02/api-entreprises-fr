'use strict';

/**
 * Contrôleurs Stripe Checkout et Webhook signé (corps HTTP brut).
 */
function createStripeControllers({ stripeService }) {
  async function createCheckout(req, res, next) {
    try {
      const { packId, quantity, successUrl, cancelUrl } = req.validated.body;
      const session = await stripeService.createCheckoutSession({
        account: req.auth,
        packId,
        quantity,
        successUrl,
        cancelUrl,
      });
      res.status(201).json(session);
    } catch (err) {
      next(err);
    }
  }

  async function handleWebhook(req, res, next) {
    try {
      const sig = req.get('stripe-signature');
      const result = await stripeService.processWebhook(req.body, sig);
      res.status(200).json({
        received: true,
        duplicate: result.duplicate,
        status: result.status,
      });
    } catch (err) {
      next(err);
    }
  }

  return { createCheckout, handleWebhook };
}

module.exports = {
  createStripeControllers,
};
