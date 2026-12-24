# Bilan intermédiaire — 24 décembre 2026

Version de travail, non autorisée pour la production. Archive originale et GitHub inchangés.

## Vérifications locales
Node 22.16.0 : 44 tests, 39 réussis, 5 échoués. Syntaxe JavaScript : OK. ESLint : 0 erreur, 7 avertissements.

Corrections : import Stripe, remboursements cumulatifs et événements anciens, verrouillage des achats lors des remboursements, limitation IPv6, contrôle d'idempotence après verrouillage du solde, protection contre la régression des statuts de paiement, fixtures de checksum synthétiques. Le test de remboursement cumulatif passe en simulation. La règle officielle La Poste reste à confirmer.

## Blocages
Les cinq échecs restent visibles : migrations répétées, contrainte nonce, concurrence ledger, concurrence webhook Stripe, concurrence x402. pg-mem ne valide pas les garanties transactionnelles. CI PostgreSQL 16 configurée mais non exécutée ici. Aucun paiement réel, aucune connexion à une base managée, aucun audit de dépendances en ligne réalisé.

## Avant production
- Exécuter npm ci puis npm run check avec TEST_DATABASE_URL pointant exclusivement vers une base dédiée dont le nom finit par _test. La CI crée cette base et les tests isolent leurs schémas.
- Vérifier les remboursements après consommation des crédits : les débits partiels actuels ne recouvrent pas la dette. Définir une politique de dette/suspension. Réconcilier les litiges gagnés/perdus et les événements Stripe hors ordre. Vérifier la concordance montant, devise et pack avec le Checkout initial.
- Valider le facilitateur Coinbase CDP sur Base Sepolia, les cas de rejeu et les règlements incertains. Rendre les plafonds MCP durables avant activation de l'autopaiement.
- Vérifier TLS, gestion des secrets, limitation distribuée, observabilité, sauvegardes et restauration, dépendances, charge et documentation.
- Ne pas réutiliser de secrets exposés. Aucun .env réel ni node_modules ni historique Git dans cette archive.

Aucune note de 10/10 ni certification de production ne peut être attribuée à ce stade.
