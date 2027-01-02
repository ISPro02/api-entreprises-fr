'use strict';

const { makeJsonResponse, DANONE_RECORD } = require('./fixtures');
const local = globalThis.fetch;
globalThis.fetch = async (input, config) => {
  const url = new URL(input);
  if (url.origin === 'http://127.0.0.1:3000') return local(input, config);
  if (url.origin !== 'https://recherche-entreprises.api.gouv.fr' || url.pathname !== '/search') {
    throw new Error('Unexpected external call');
  }
  return makeJsonResponse({ results: [DANONE_RECORD], total_results: 1 });
};
