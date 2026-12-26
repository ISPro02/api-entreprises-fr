'use strict';

const { withTransaction } = require('../../database/pool');
const { sha256Hex } = require('../../utils/crypto');

/**
 * Gestionnaire idempotent des webhooks Stripe.
 * Règles strictes :
 *   - Appelé uniquement APRÈS vérification cryptographique HMAC (`constructEvent`).
 *   - L'event_id est réservé dans `stripe_events` à l'intérieur de la transaction SQL.
 *   - Les crédits ne sont attribués que sur confirmation effective (`payment_status === 'paid'`).
 *   - Les remboursements et litiges créent des écritures compensatrices traçables.
 */
class StripeWebhookHandler {
  /**
   * @param {object} deps
   * @param {import('pg').Pool} deps.pool
   * @param {import('../../database/repositories/creditsRepo').CreditsRepository} deps.creditsRepo
   * @param {import('../../database/repositories/paymentsRepo').PaymentsRepository} deps.paymentsRepo
   * @param {import('../../database/repositories/usageRepo').UsageRepository} deps.usageRepo
   * @param {import('pino').Logger} [deps.logger]
   */
  constructor({ pool, creditsRepo, paymentsRepo, usageRepo, logger }) {
    this.pool = pool;
    this.creditsRepo = creditsRepo;
    this.paymentsRepo = paymentsRepo;
    this.usageRepo = usageRepo;
    this.logger = logger;
  }

  /**
   * Traite un événement Stripe déjà vérifié cryptographiquement.
   *
   * @param {object} event - Objet Stripe Event
   * @param {Buffer|string} rawPayload
   * @returns {Promise<{ handled: boolean, duplicate: boolean, status: string }>}
   */
  async handleEvent(event, rawPayload) {
    const payloadSha256 = sha256Hex(Buffer.isBuffer(rawPayload) ? rawPayload.toString('utf8') : String(rawPayload));

    return withTransaction(this.pool, async (client) => {
      const claimed = await this.paymentsRepo.claimStripeEvent(client, {
        eventId: event.id,
        eventType: event.type,
        apiVersion: event.api_version || null,
        payloadSha256,
      });

      if (!claimed) {
        return { handled: false, duplicate: true, status: 'duplicate' };
      }

      try {
        let status = 'ignored';
        switch (event.type) {
          case 'checkout.session.completed':
          case 'checkout.session.async_payment_succeeded':
            status = await this._handleCheckoutPaid(client, event);
            break;

          case 'checkout.session.async_payment_failed':
          case 'payment_intent.payment_failed':
            status = await this._handlePaymentFailed(client, event);
            break;

          case 'charge.refunded':
            status = await this._handleChargeRefunded(client, event);
            break;

          case 'charge.dispute.closed':
            status = await this._handleDisputeClosed(client, event);
            break;

          case 'charge.dispute.created':
            status = await this._handleDisputeCreated(client, event);
            break;

          default:
            status = 'ignored';
        }

        await this.paymentsRepo.markStripeEventStatus(client, event.id, status);
        return { handled: status === 'processed', duplicate: false, status };
      } catch (err) {
        await this.paymentsRepo.markStripeEventStatus(client, event.id, 'failed', err.message);
        throw err;
      }
    });
  }

  async _handleCheckoutPaid(client, event) {
    const session = event.data?.object || {};
    if (session.payment_status !== 'paid') {
      // Ne jamais créditer si le paiement n'est pas effectivement encaissé
      return 'ignored';
    }

    const accountId = session.metadata?.account_id || session.client_reference_id;
    const creditsCount = Number(session.metadata?.credits || 0);
    const packId = session.metadata?.pack_id || null;
    const paymentIntentId =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id || null;

    if (!accountId || !Number.isSafeInteger(creditsCount) || creditsCount <= 0) {
      throw new Error('Métadonnées Checkout Stripe manquantes ou invalides (account_id / credits).');
    }

    if (!session.id || !paymentIntentId || !Number.isSafeInteger(session.amount_total) || session.amount_total <= 0) {
      throw new Error('Session Stripe payée incohérente : identifiant ou montant invalide.');
    }

    // The local Checkout order is the source of truth, even after catalog changes.
    const { rows } = await client.query(
      `SELECT * FROM payment_transactions
       WHERE provider = 'stripe' AND external_id = $1 AND type = 'purchase' FOR UPDATE`,
      [session.id]
    );
    const order = rows[0];
    if (!order) throw new Error('Stripe Checkout order missing. Retry after order persistence.');
    const quantity = Number(session.metadata?.quantity ?? 1);
    if (order.account_id !== accountId ||
        (session.client_reference_id && session.client_reference_id !== order.account_id) ||
        order.metadata?.pack_id !== packId || !packId ||
        !Number.isSafeInteger(quantity) || quantity <= 0 ||
        Number(order.metadata?.quantity) !== quantity ||
        Number(order.credits_delta) !== creditsCount ||
        Number(order.amount_minor) !== session.amount_total ||
        order.currency !== String(session.currency || '').toUpperCase() ||
        (order.metadata?.payment_intent_id && order.metadata.payment_intent_id !== paymentIntentId)) {
      throw new Error('Stripe Checkout reconciliation failed.');
    }

    const tx = await this.paymentsRepo.upsertPaymentTransaction(client, {
      accountId,
      provider: 'stripe',
      externalId: session.id,
      type: 'purchase',
      status: 'completed',
      amountMinor: Number(session.amount_total || 0),
      currency: session.currency || 'eur',
      creditsDelta: creditsCount,
      metadata: {
        pack_id: packId,
        payment_intent_id: paymentIntentId,
        stripe_event_id: event.id,
        payment_status: session.payment_status,
      },
    });

    const entry = await this.creditsRepo.applyEntry({
      client,
      accountId,
      delta: creditsCount,
      entryType: 'purchase',
      referenceType: 'stripe_checkout_session',
      referenceId: session.id,
      idempotencyKey: `stripe_checkout:${session.id}`,
      description: packId ? `Achat pack ${packId} (${creditsCount} crédits)` : `Achat de ${creditsCount} crédits`,
    });

    await this.usageRepo.recordAudit(
      {
        actorType: 'stripe',
        actorId: event.id,
        action: 'stripe.checkout.credited',
        resourceType: 'account',
        resourceId: accountId,
        metadata: {
          sessionId: session.id,
          paymentTransactionId: tx.id,
          creditsGranted: creditsCount,
          ledgerDuplicate: entry.duplicate,
        },
      },
      client
    );

    if (this.logger) {
      this.logger.info(
        { accountId, sessionId: session.id, credits: creditsCount, duplicate: entry.duplicate },
        'Crédits attribués après confirmation Stripe Checkout'
      );
    }

    return 'processed';
  }

  async _handlePaymentFailed(client, event) {
    const obj = event.data?.object || {};
    const externalId = obj.id;
    const accountId = obj.metadata?.account_id || obj.client_reference_id || null;

    if (!externalId) return 'ignored';

    await this.paymentsRepo.upsertPaymentTransaction(client, {
      accountId,
      provider: 'stripe',
      externalId,
      type: 'purchase',
      status: 'failed',
      amountMinor: Number(obj.amount_total ?? obj.amount ?? 0),
      currency: obj.currency || 'eur',
      creditsDelta: 0,
      metadata: {
        stripe_event_id: event.id,
        event_type: event.type,
        failure_code: obj.last_payment_error?.code || null,
      },
    });

    await this.usageRepo.recordAudit(
      {
        actorType: 'stripe',
        actorId: event.id,
        action: 'stripe.payment.failed',
        resourceType: 'payment_transaction',
        resourceId: externalId,
        metadata: { accountId, eventType: event.type },
      },
      client
    );

    return 'processed';
  }

  async _handleChargeRefunded(client, event) {
    const charge = event.data?.object || {};
    const paymentIntentId =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id || null;
    const amountRefunded = Number(charge.amount_refunded || 0);
    const amountTotal = Number(charge.amount || 0);

    if (!paymentIntentId || amountTotal <= 0 || amountRefunded <= 0) {
      return 'ignored';
    }

    // Retrouve la transaction d'achat initiale via payment_intent_id
    const origRes = await client.query(
      `SELECT * FROM payment_transactions
       WHERE provider = 'stripe'
         AND type = 'purchase'
         AND metadata->>'payment_intent_id' = $1
       LIMIT 1 FOR UPDATE`,
      [paymentIntentId]
    );

    if (origRes.rows.length === 0) {
      throw new Error('Achat Stripe introuvable : réessayer après réception du Checkout.');
    }

    const orig = origRes.rows[0];
    const purchasedCredits = Number(orig.credits_delta || 0);
    if (!Number.isSafeInteger(amountRefunded) || !Number.isSafeInteger(amountTotal) ||
        amountRefunded > amountTotal || amountTotal !== Number(orig.amount_minor) ||
        String(charge.currency || '').toUpperCase() !== orig.currency) {
      throw new Error('Montant de remboursement incohérent.');
    }
    const previous = Number(orig.metadata?.refunded_amount_minor || 0);
    if (amountRefunded <= previous) return 'ignored';
    const target = Math.round(purchasedCredits * amountRefunded / amountTotal);
    const priorTarget = Math.round(purchasedCredits * previous / amountTotal);
    const creditsToReclaim = Math.max(0, target - Math.max(priorTarget, Number(orig.metadata?.dispute_hold_target || 0)));

    if (creditsToReclaim > 0 && orig.account_id) {
      await this.creditsRepo.applyEntry({
        client,
        accountId: orig.account_id,
        delta: -creditsToReclaim,
        entryType: 'refund',
        referenceType: 'stripe_refund',
        referenceId: charge.id,
        idempotencyKey: `stripe_refund:${charge.id}:${amountRefunded}`,
        description: `Remboursement Stripe (${amountRefunded}/${amountTotal} ${String(charge.currency || 'eur').toUpperCase()})`,
        allowPartialDebit: true,
      });
    }

    await client.query(
      `UPDATE payment_transactions
       SET status = $2,
           metadata = $3::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [
        orig.id,
        amountRefunded >= amountTotal ? 'refunded' : orig.status,
        JSON.stringify({
          ...orig.metadata,
          refunded_amount_minor: amountRefunded,
          last_refund_event_id: event.id,
          charge_id: charge.id,
        }),
      ]
    );

    await this.usageRepo.recordAudit(
      {
        actorType: 'stripe',
        actorId: event.id,
        action: 'stripe.charge.refunded',
        resourceType: 'account',
        resourceId: orig.account_id,
        metadata: { chargeId: charge.id, paymentIntentId, amountRefunded, creditsToReclaim },
      },
      client
    );

    return 'processed';
  }

  async _handleDisputeClosed(client, event) {
    const dispute = event.data?.object;
    const intent = typeof dispute?.payment_intent === 'string'
      ? dispute.payment_intent : dispute?.payment_intent?.id;
    if (!intent || !dispute.id || !['won', 'lost', 'warning_closed'].includes(dispute.status)) {
      return 'ignored';
    }
    const { rows } = await client.query(
      `SELECT * FROM payment_transactions
       WHERE provider = 'stripe' AND type = 'purchase'
         AND metadata->>'payment_intent_id' = $1 LIMIT 1 FOR UPDATE`, [intent]);
    const purchase = rows[0];
    const meta = purchase?.metadata;
    if (!meta?.dispute_id) throw new Error('Dispute hold missing, retry after creation.');
    if (meta.dispute_id !== dispute.id || meta.dispute_resolution) return 'ignored';

    const lost = dispute.status === 'lost';
    const refunded = Number(meta.refunded_amount_minor || 0);
    const total = Number(purchase.amount_minor);
    const refundTarget = Math.round(Number(purchase.credits_delta) * refunded / total);
    // Older holds with overlapping refunds need reconciliation before release.
    if (!lost && refunded && !Number.isSafeInteger(meta.refunded_at_hold)) {
      throw new Error('Manual reconciliation required for legacy dispute.');
    }
    const held = await client.query(
      `SELECT delta FROM credit_ledger WHERE account_id = $1 AND entry_type = 'dispute_hold'
       AND idempotency_key = $2`, [purchase.account_id, 'stripe_dispute:' + dispute.id]);
    const actual = -Number(held.rows[0]?.delta || 0);
    const overlap = Math.max(0, refundTarget - (meta.refunded_at_hold || 0));
    const release = lost ? 0 : Math.max(0, actual - overlap);
    if (!Number.isSafeInteger(release)) throw new Error('Invalid dispute adjustment.');
    if (release > 0) {
      await this.creditsRepo.applyEntry({
        client, accountId: purchase.account_id, delta: release, entryType: 'adjustment',
        referenceType: 'stripe_dispute_release', referenceId: dispute.id,
        idempotencyKey: 'stripe_dispute_release:' + dispute.id,
        description: 'Release of held credits after dispute closure',
      });
    }
    const status = refunded >= total ? 'refunded' : lost ? 'disputed' : 'completed';
    await client.query(
      `UPDATE payment_transactions SET status = $2, metadata = $3::jsonb,
       updated_at = NOW() WHERE id = $1`,
      [purchase.id, status, JSON.stringify({ ...meta, dispute_resolution: dispute.status,
        dispute_hold_target: lost ? meta.dispute_hold_target : 0, released_credits: release })]);
    await this.usageRepo.recordAudit({
      actorType: 'stripe', actorId: event.id, action: 'stripe.dispute.closed',
      resourceType: 'account', resourceId: purchase.account_id,
      metadata: { disputeId: dispute.id, resolution: dispute.status, release },
    }, client);
    return 'processed';
  }

  async _handleDisputeCreated(client, event) {
    const dispute = event.data?.object || {};
    const paymentIntentId =
      typeof dispute.payment_intent === 'string'
        ? dispute.payment_intent
        : dispute.payment_intent?.id || null;

    if (!paymentIntentId) return 'ignored';

    const origRes = await client.query(
      `SELECT * FROM payment_transactions
       WHERE provider = 'stripe'
         AND type = 'purchase'
         AND metadata->>'payment_intent_id' = $1
       LIMIT 1 FOR UPDATE`,
      [paymentIntentId]
    );

    if (origRes.rows.length === 0) throw new Error('Achat Stripe introuvable pour litige.');
    const orig = origRes.rows[0];

    if (orig.metadata?.dispute_id) return 'ignored';
    const alreadyRefunded = Math.round(Number(orig.credits_delta) * Number(orig.metadata?.refunded_amount_minor || 0) / Number(orig.amount_minor));
    const remaining = Math.max(0, Number(orig.credits_delta) - alreadyRefunded);
    await client.query(
      `UPDATE payment_transactions
       SET status = 'disputed',
           metadata = $2::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [orig.id, JSON.stringify({ ...orig.metadata, dispute_id: dispute.id, refunded_at_hold: alreadyRefunded, dispute_reason: dispute.reason || null, dispute_hold_target: Number(orig.credits_delta) })]
    );

    if (orig.account_id && remaining > 0) {
      await this.creditsRepo.applyEntry({
        client,
        accountId: orig.account_id,
        delta: -remaining,
        entryType: 'dispute_hold',
        referenceType: 'stripe_dispute',
        referenceId: dispute.id,
        idempotencyKey: `stripe_dispute:${dispute.id}`,
        description: `Litige Stripe ouvert (${dispute.reason || 'non précisé'})`,
        allowPartialDebit: true,
      });
    }

    await this.usageRepo.recordAudit(
      {
        actorType: 'stripe',
        actorId: event.id,
        action: 'stripe.dispute.created',
        resourceType: 'account',
        resourceId: orig.account_id,
        metadata: { disputeId: dispute.id, paymentIntentId, reason: dispute.reason || null },
      },
      client
    );

    return 'processed';
  }
}

module.exports = {
  StripeWebhookHandler,
};
