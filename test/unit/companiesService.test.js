'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { InseeProvider } = require('../../src/providers/inseeProvider');
const { CompaniesService, mapAdministrativeStatus } = require('../../src/services/companiesService');
const { BadRequestError, NotFoundError, UpstreamError } = require('../../src/utils/errors');
const {
  DANONE_RECORD,
  CLOSED_RECORD,
  UNKNOWN_STATUS_RECORD,
  AMBIGUOUS_DUPONT_A,
  AMBIGUOUS_DUPONT_B,
  makeJsonResponse,
} = require('../helpers/fixtures');

describe('CompaniesService & InseeProvider', () => {
  it('masks restricted names, officers and locations in cached details, searches and candidates', async () => {
    for (const status of ['P', 'N']) {
      const company = { ...DANONE_RECORD, statut_diffusion: status };
      const service = new CompaniesService({ inseeProvider: {
        search: async () => ({ results: [company, AMBIGUOUS_DUPONT_B], totalResults: 2 }),
      } });
      const first = await service.lookupCompany(company.siege.siret);
      const cached = await service.lookupCompany(company.siege.siret);
      assert.equal(cached.cacheHit, true);
      assert.equal(first.payload.siren, company.siren);
      assert.deepEqual(first.payload.dirigeants, []);
      assert.equal(first.payload.etablissement_recherche.adresse, null);
      const search = await service.searchPreview('entreprise');
      const ambiguous = await service.lookupCompany('entreprise');
      assert.equal(ambiguous.payload.candidates[0].nom_complet, null);
      assert.equal(search.payload.results[0].code_postal, null);
      for (const result of [first, cached, search, ambiguous]) {
        assert.doesNotMatch(JSON.stringify(result), /DANONE|LAFAYETTE|75009|ALICE/);
      }
    }
  });

  it('applies establishment restrictions without hiding an unrestricted legal name', async () => {
    const company = { ...DANONE_RECORD, siege: { ...DANONE_RECORD.siege, statut_diffusion: 'P' } };
    const service = new CompaniesService({ inseeProvider: {
      search: async () => ({ results: [company], totalResults: 1 }),
    } });
    const details = (await service.lookupCompany(company.siege.siret)).payload;
    assert.equal(details.nom_complet, 'DANONE');
    assert.equal(details.adresse, null);
    assert.equal(details.etablissement_recherche.adresse, null);
    assert.equal((await service.searchPreview('Danone')).payload.results[0].commune, null);
  });

  it('mappe correctement les statuts administratifs sans convertir inconnu en Fermé', () => {
    assert.equal(mapAdministrativeStatus('A'), 'Actif');
    assert.equal(mapAdministrativeStatus('C'), 'Fermé');
    assert.equal(mapAdministrativeStatus(null), 'Inconnu');
    assert.equal(mapAdministrativeStatus(undefined), 'Inconnu');
    assert.equal(mapAdministrativeStatus('Z'), 'Inconnu');
  });

  it('trouve un SIREN exact, met en cache et calcule la TVA', async () => {
    let calls = 0;
    const provider = new InseeProvider({
      fetchImpl: async () => {
        calls += 1;
        return makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 });
      },
    });
    const service = new CompaniesService({ inseeProvider: provider });

    const first = await service.lookupCompany('552032534');
    assert.equal(first.cacheHit, false);
    assert.equal(first.payload.siren, '552032534');
    assert.equal(first.payload.statut, 'Actif');
    assert.equal(first.payload.numero_tva_intracommunautaire, 'FR27552032534');
    assert.equal(first.payload.meta.ambiguous, false);
    assert.equal(calls, 1);

    const second = await service.lookupCompany('552 032 534');
    assert.equal(second.cacheHit, true);
    assert.equal(calls, 1);
  });

  it('rejette un SIREN ou SIRET invalide (Luhn)', async () => {
    const provider = new InseeProvider({ fetchImpl: async () => makeJsonResponse({ results: [] }) });
    const service = new CompaniesService({ inseeProvider: provider });

    await assert.rejects(() => service.lookupCompany('552032535'), BadRequestError);
    await assert.rejects(() => service.lookupCompany('55203253400704'), BadRequestError);
  });

  it('trouve un SIRET secondaire exact et ne confond jamais SIRET et SIREN', async () => {
    const provider = new InseeProvider({
      fetchImpl: async () => makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 }),
    });
    const service = new CompaniesService({ inseeProvider: provider });

    // 55203253400018 : Luhn calculons si valide sinon on teste siège 55203253400703
    const match = await service.lookupCompany('55203253400703');
    assert.equal(match.queryType, 'siret');
    assert.equal(match.payload.etablissement_recherche.siret, '55203253400703');
    assert.equal(match.payload.etablissement_recherche.est_siege, true);

    // SIRET valide mathématiquement mais absent des résultats (même si SIREN présent) -> 404
    const missingSiret = '44306184100013';
    await assert.rejects(() => service.lookupCompany(missingSiret), NotFoundError);
  });

  it('distingue explicitement les résultats ambigus sans renvoyer le 1er au hasard', async () => {
    const provider = new InseeProvider({
      fetchImpl: async () =>
        makeJsonResponse({
          results: [AMBIGUOUS_DUPONT_A, AMBIGUOUS_DUPONT_B],
          total_results: 245,
        }),
    });
    const service = new CompaniesService({ inseeProvider: provider });

    const res = await service.lookupCompany('Dupont');
    assert.equal(res.payload.status, 'AMBIGUOUS_RESULTS');
    assert.equal(res.payload.meta.ambiguous, true);
    assert.equal(res.payload.total_results, 245);
    assert.equal(res.payload.candidates.length, 2);
  });

  it('préserve null, statut Inconnu et masque les dirigeants si statut_diffusion === N', async () => {
    const provider = new InseeProvider({
      fetchImpl: async () => makeJsonResponse({ results: [UNKNOWN_STATUS_RECORD], total_results: 1 }),
    });
    const service = new CompaniesService({ inseeProvider: provider });

    const res = await service.lookupCompany('732829320');
    assert.equal(res.payload.statut, 'Inconnu');
    assert.equal(res.payload.adresse, null);
    assert.deepEqual(res.payload.dirigeants, []);
  });

  it('retourne Fermé uniquement pour etat_administratif === C', async () => {
    const provider = new InseeProvider({
      fetchImpl: async () => makeJsonResponse({ results: [CLOSED_RECORD], total_results: 1 }),
    });
    const service = new CompaniesService({ inseeProvider: provider });

    const res = await service.lookupCompany('443061841');
    assert.equal(res.payload.statut, 'Fermé');
    assert.equal(res.payload.date_fermeture, '2020-06-30');
  });

  it('gère les erreurs de l’API gouvernementale (429 -> 503, 500 -> 502, non-JSON, timeout)', async () => {
    const rateLimited = new InseeProvider({
      fetchImpl: async () =>
        new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '2' } }),
    });
    await assert.rejects(
      () => rateLimited.search('danone'),
      (err) => err instanceof UpstreamError && err.statusCode === 503 && err.details.retryAfter === '2'
    );

    const serverErr = new InseeProvider({
      fetchImpl: async () => new Response('Boom', { status: 500 }),
    });
    await assert.rejects(
      () => serverErr.search('danone'),
      (err) => err instanceof UpstreamError && err.statusCode === 502
    );

    const htmlErr = new InseeProvider({
      fetchImpl: async () =>
        new Response('<html>error</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    await assert.rejects(
      () => htmlErr.search('danone'),
      (err) => err instanceof UpstreamError && err.code === 'UPSTREAM_INVALID_CONTENT_TYPE'
    );

    const timeoutErr = new InseeProvider({
      fetchImpl: async () => {
        const e = new Error('aborted');
        e.name = 'TimeoutError';
        throw e;
      },
    });
    await assert.rejects(
      () => timeoutErr.search('danone'),
      (err) => err instanceof UpstreamError && err.statusCode === 504
    );
  });
});
