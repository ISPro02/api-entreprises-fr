'use strict';

const DANONE_RECORD = {
  siren: '552032534',
  nom_complet: 'DANONE',
  nom_raison_sociale: 'DANONE',
  sigle: null,
  etat_administratif: 'A',
  date_creation: '1955-01-01',
  date_fermeture: null,
  activite_principale: '70.10Z',
  nature_juridique: '5599',
  statut_diffusion: 'O',
  siege: {
    siret: '55203253400703',
    est_siege: true,
    etat_administratif: 'A',
    adresse: '59-61 RUE LA FAYETTE 75009 PARIS',
    code_postal: '75009',
    libelle_commune: 'PARIS',
    activite_principale: '70.10Z',
  },
  matching_etablissements: [
    {
      siret: '55203253400703',
      est_siege: true,
      etat_administratif: 'A',
      adresse: '59-61 RUE LA FAYETTE 75009 PARIS',
      activite_principale: '70.10Z',
    },
    {
      siret: '55203253400018',
      est_siege: false,
      etat_administratif: 'F',
      adresse: '17 BOULEVARD HAUSSMANN 75009 PARIS',
      activite_principale: '70.10Z',
    },
  ],
  dirigeants: [
    {
      nom: 'EXEMPLE',
      prenoms: 'ALICE',
      annee_de_naissance: '1980',
      qualite: 'Directeur Général',
      nationalite: 'Française',
      type_dirigeant: 'personne physique',
    },
    {
      siren: '344366315',
      denomination: 'AUDIT EXEMPLE SAS',
      qualite: 'Commissaire aux comptes titulaire',
      type_dirigeant: 'personne morale',
    },
  ],
};

const CLOSED_RECORD = {
  siren: '443061841',
  nom_complet: 'SOCIETE FERMEE TEST',
  nom_raison_sociale: 'SOCIETE FERMEE TEST',
  etat_administratif: 'C',
  date_creation: '2002-01-01',
  date_fermeture: '2020-06-30',
  activite_principale: '62.01Z',
  statut_diffusion: 'O',
  siege: {
    siret: '44306184100019',
    etat_administratif: 'F',
    adresse: '1 RUE DE LA PAIX 75002 PARIS',
  },
  dirigeants: [],
};

const UNKNOWN_STATUS_RECORD = {
  siren: '732829320',
  nom_complet: 'STRUCTURE INCONNUE',
  etat_administratif: null,
  statut_diffusion: 'N',
  siege: null,
  dirigeants: [{ nom: 'SECRET', prenoms: 'CACHE', type_dirigeant: 'personne physique' }],
};

const AMBIGUOUS_DUPONT_A = {
  siren: '552032534',
  nom_complet: 'DUPONT ALPHA',
  etat_administratif: 'A',
  siege: { siret: '55203253400703', code_postal: '75001', libelle_commune: 'PARIS' },
};

const AMBIGUOUS_DUPONT_B = {
  siren: '443061841',
  nom_complet: 'DUPONT BETA',
  etat_administratif: 'A',
  siege: { siret: '44306184100019', code_postal: '69001', libelle_commune: 'LYON' },
};

function makeJsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

module.exports = {
  DANONE_RECORD,
  CLOSED_RECORD,
  UNKNOWN_STATUS_RECORD,
  AMBIGUOUS_DUPONT_A,
  AMBIGUOUS_DUPONT_B,
  makeJsonResponse,
};
