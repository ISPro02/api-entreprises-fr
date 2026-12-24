'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidLuhn,
  classifyCompanyQuery,
  decimalToAtomicUnits,
  atomicUnitsToDecimal,
  isValidEvmAddress,
} = require('../../src/utils/validators');
const { calculateFrenchVat, resolveCompanyVat } = require('../../src/utils/vat');
const { loadConfig } = require('../../src/config/env');

describe('Validators & VAT', () => {
  it('valide les numéros SIREN/SIRET avec Luhn et exception La Poste', () => {
    assert.equal(isValidLuhn('552032534'), true); // Danone SIREN
    assert.equal(isValidLuhn('55203253400703'), true); // Danone SIRET
    assert.equal(isValidLuhn('552032535'), false); // Clé invalide
    assert.equal(isValidLuhn('35600000000042'), true); // La Poste exception mod 5
    assert.equal(isValidLuhn('abc'), false);
  });

  it('distingue strictement SIREN (9 chiffres), SIRET (14 chiffres) et texte', () => {
    const siren = classifyCompanyQuery('552 032 534');
    assert.equal(siren.type, 'siren');
    assert.equal(siren.value, '552032534');
    assert.equal(siren.validChecksum, true);

    const siret = classifyCompanyQuery('55203253400703');
    assert.equal(siret.type, 'siret');
    assert.equal(siret.value, '55203253400703');
    assert.equal(siret.validChecksum, true);

    const text = classifyCompanyQuery('  Danone   France  ');
    assert.equal(text.type, 'text');
    assert.equal(text.value, 'Danone France');
    assert.equal(text.validChecksum, null);
  });

  it('convertit les montants décimaux en unités atomiques sans erreur flottante', () => {
    assert.equal(decimalToAtomicUnits('0.15', 6), 150000n);
    assert.equal(decimalToAtomicUnits('0.29', 6), 290000n); // Piège flottant classique!
    assert.equal(decimalToAtomicUnits('1.5', 6), 1500000n);
    assert.equal(atomicUnitsToDecimal(150000n, 6), '0.15');
    assert.equal(atomicUnitsToDecimal(1000000n, 6), '1');
    assert.throws(() => decimalToAtomicUnits('-0.15', 6));
    assert.throws(() => decimalToAtomicUnits('0.1234567', 6));
  });

  it('calcule correctement la TVA intracommunautaire et privilégie la source API', () => {
    assert.equal(calculateFrenchVat('552032534'), 'FR27552032534');
    assert.equal(calculateFrenchVat('552032535'), null); // Luhn invalide
    assert.equal(calculateFrenchVat('12345'), null);
    assert.equal(calculateFrenchVat(null), null);

    const fromSource = resolveCompanyVat({ siren: '552032534', tva: 'FR27552032534' });
    assert.equal(fromSource.source, 'api_gouv');
    assert.equal(fromSource.vies_verified, false);

    const calculated = resolveCompanyVat({ siren: '552032534' });
    assert.equal(calculated.value, 'FR27552032534');
    assert.equal(calculated.source, 'calculated_unverified');
    assert.equal(calculated.vies_verified, false);
  });

  it('valide les adresses EVM', () => {
    assert.equal(isValidEvmAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), true);
    assert.equal(isValidEvmAddress('0x1234'), false);
    assert.equal(isValidEvmAddress('not-an-address'), false);
  });
});

describe('Configuration fail-fast (loadConfig)', () => {
  const validProdEnv = {
    NODE_ENV: 'production',
    PORT: '3000',
    NETWORK: 'base',
    PUBLIC_BASE_URL: 'https://api.example.com',
    X402_PAY_TO: '0x000000000000000000000000000000000000dEaD',
    PRICE_USDC: '0.15',
    CDP_API_KEY_ID: 'cdp-id-placeholder',
    CDP_API_KEY_SECRET: 'cdp-secret-placeholder',
    API_KEY_PEPPER: 'a-very-long-test-pepper-at-least-32-chars',
  };

  it('accepte une configuration production Base Mainnet cohérente', () => {
    const cfg = loadConfig(validProdEnv);
    assert.equal(cfg.networkConfig.caip2, 'eip155:8453');
    assert.equal(cfg.PRICE_USDC_ATOMIC, '150000');
  });

  it('refuse base-sepolia en production', () => {
    assert.throws(
      () => loadConfig({ ...validProdEnv, NETWORK: 'base-sepolia' }),
      /base-sepolia est interdit/
    );
  });

  it('refuse x402.org/facilitator en production mainnet', () => {
    assert.throws(
      () =>
        loadConfig({
          ...validProdEnv,
          CDP_FACILITATOR_URL: 'https://x402.org/facilitator',
        }),
      /x402\.org\/facilitator est interdit/
    );
  });

  it('refuse l’absence de CDP_API_KEY_* ou X402_PAY_TO ou PUBLIC_BASE_URL en prod', () => {
    assert.throws(
      () => loadConfig({ ...validProdEnv, CDP_API_KEY_ID: '' }),
      /CDP_API_KEY_ID/
    );
    assert.throws(() => loadConfig({ ...validProdEnv, X402_PAY_TO: '' }), /X402_PAY_TO/);
    assert.throws(
      () => loadConfig({ ...validProdEnv, PUBLIC_BASE_URL: 'http://api.example.com' }),
      /HTTPS valide/
    );
  });

  it('refuse une clé Stripe test en production', () => {
    assert.throws(
      () =>
        loadConfig({
          ...validProdEnv,
          STRIPE_SECRET_KEY: 'sk_test_fake',
          STRIPE_WEBHOOK_SECRET: 'whsec_fake',
        }),
      /clé Stripe test/
    );
  });
});
