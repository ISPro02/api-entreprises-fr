'use strict';

const { BadRequestError } = require('../utils/errors');

/**
 * Service de création de sessions Stripe Checkout hébergées et de traitement
 * sécurisé des webhooks Stripe.
 */
class StripeService {
  /**
   * @param {object} deps
   * @param {object} deps.config
   * @param {object} deps.pricingCatalog
   * @param {import('stripe')|null} deps.stripeClient
   * @param {import('../../payments/stripe/webhookHandler').StripeWebhookHandler|null} deps.webhookHandler
   * @param {import('../../database/repositories/usersRepo').UsersRepository|null} deps.usersRepo
   * @param {import('../../database/repositories/paymentsRepo').PaymentsRepository|null} deps.paymentsRepo
   */
  constructor({ config, pricingCatalog, stripeClient, webhookHandler, usersRepo, paymentsRepo }) {
    this.config = config;
    this.pricingCatalog = pricingCatalog;
    this.stripeClient = stripeClient;
    this.webhookHandler = webhookHandler;
    this.usersRepo = usersRepo;
    this.paymentsRepo = paymentsRepo;
  }

  isConfigured() {
    return Boolean(this.stripeClient && this.config.STRIPE_WEBHOOK_SECRET);
  }

  /**
   * Crée une session Stripe Checkout côté serveur à partir d'un `packId` configuré
   * (les prix et quantités de crédits ne proviennent JAMAIS du navigateur).
   */
  async createCheckoutSession({ account, packId, quantity = 1, successUrl, cancelUrl }) {
    if (!this.isConfigured() || !this.webhookHandler) {
      throw new BadRequestError("Les paiements Stripe ne sont pas configurés sur cette instance.");
    }

    const pack = this.pricingCatalog.stripe.packs.find((p) => p.id === packId);
    if (!pack) {
      throw new BadRequestError(`Pack de crédits inconnu ou non configuré : '${packId}'.`);
    }

    const resolvedSuccessUrl =
      successUrl ||
      this.config.STRIPE_SUCCESS_URL ||
      `${this.config.PUBLIC_BASE_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`;
    const resolvedCancelUrl =
      cancelUrl || this.config.STRIPE_CANCEL_URL || `${this.config.PUBLIC_BASE_URL}/billing/cancel`;

    // Validation des origines de redirection autorisées (évite l'open redirect)
    const allowedOrigin = new URL(this.config.PUBLIC_BASE_URL).origin;
    const configuredSuccessOrigin = this.config.STRIPE_SUCCESS_URL
      ? new URL(this.config.STRIPE_SUCCESS_URL).origin
      : allowedOrigin;
    const configuredCancelOrigin = this.config.STRIPE_CANCEL_URL
      ? new URL(this.config.STRIPE_CANCEL_URL).origin
      : allowedOrigin;

    if (successUrl && new URL(successUrl).origin !== configuredSuccessOrigin) {
      throw new BadRequestError('Origine de successUrl non autorisée.');
    }
    if (cancelUrl && new URL(cancelUrl).origin !== configuredCancelOrigin) {
      throw new BadRequestError('Origine de cancelUrl non autorisée.');
    }

    const totalCredits = pack.credits * quantity;
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(totalCredits) || totalCredits <= 0) {
      throw new BadRequestError('Quantité ou nombre de crédits invalide.');
    }

    const sessionParams = {
      mode: 'payment',
      line_items: [
        {
          price: pack.stripePriceId,
          quantity,
        },
      ],
      client_reference_id: account.accountId,
      customer: account.stripeCustomerId || undefined,
      customer_email: account.stripeCustomerId ? undefined : account.email,
      success_url: resolvedSuccessUrl,
      cancel_url: resolvedCancelUrl,
      metadata: {
        account_id: account.accountId,
        user_id: account.userId,
        pack_id: pack.id,
        quantity: String(quantity),
        credits: String(totalCredits),
      },
      payment_intent_data: {
        metadata: {
          account_id: account.accountId,
          pack_id: pack.id,
          credits: String(totalCredits),
        },
      },
    };

    const session = await this.stripeClient.checkout.sessions.create(sessionParams);

    if (!session?.id || !Number.isSafeInteger(session.amount_total) || session.amount_total <= 0 ||
        !session.currency || (pack.currency && pack.currency !== session.currency.toLowerCase()) ||
        (Number.isSafeInteger(pack.amountMinor) && session.amount_total !== pack.amountMinor * quantity)) {
      throw new BadRequestError('Stripe Checkout ne correspond pas au tarif configuré.');
    }

    if (this.paymentsRepo) {
      await this.paymentsRepo.upsertPaymentTransaction(this.paymentsRepo.pool, {
        accountId: account.accountId,
        provider: 'stripe',
        externalId: session.id,
        type: 'purchase',
        status: 'pending',
        amountMinor: Number(session.amount_total ?? (pack.amountMinor ? pack.amountMinor * quantity : 0)),
        currency: session.currency || pack.currency || 'eur',
        creditsDelta: totalCredits,
        metadata: {
          pack_id: pack.id,
          quantity,
          stripe_price_id: pack.stripePriceId,
        },
      });
    }

    if (this.usersRepo && session.customer && typeof session.customer === 'string') {
      await this.usersRepo.setStripeCustomerId(account.accountId, session.customer);
    }

    return {
      sessionId: session.id,
      url: session.url,
      packId: pack.id,
      credits: totalCredits,
    };
  }

  /**
   * Vérifie la signature cryptographique du corps brut Stripe et traite l'événement
   * de façon idempotente.
   */
  async processWebhook(rawBody, signatureHeader) {
    if (!this.stripeClient || !this.config.STRIPE_WEBHOOK_SECRET) {
      throw new BadRequestError('Webhook Stripe non configuré.');
    }
    if (!Buffer.isBuffer(rawBody)) {
      throw new BadRequestError('Le corps brut (raw Buffer) est requis pour vérifier la signature Stripe.');
    }
    if (!signatureHeader || typeof signatureHeader !== 'string') {
      throw new BadRequestError('En-tête Stripe-Signature manquant.');
    }

    let event;
    try {
      event = this.stripeClient.webhooks.constructEvent(
        rawBody,
        signatureHeader,
        this.config.STRIPE_WEBHOOK_SECRET
      );
    } catch {
      throw new BadRequestError('Signature webhook Stripe invalide.');
    }

    // A valid signature alone does not establish that the event belongs to this mode.
    const expectedLive = /^(sk|rk)_live_/.test(this.config.STRIPE_SECRET_KEY || '');
    if (event?.livemode !== expectedLive) {
      throw new BadRequestError('Mode du webhook Stripe incompatible avec cet environnement.');
    }

    if (!this.webhookHandler) {
      throw new Error('StripeWebhookHandler non initialisé.');
    }

    return this.webhookHandler.handleEvent(event, rawBody);
  }
}

module.exports = {
  StripeService,
};
