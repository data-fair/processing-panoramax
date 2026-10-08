# TODO — fragments support (data-fair v6.21 `partOf`)

Goal: make the Panoramax tracking dataset a fragment of the source dataset (hidden from listings,
deleted with it), and let the config pickers accept fragments.

Decisions taken:
- only **new** tracking datasets are attached (no retroactive PATCH of existing ones);
- source that is itself a fragment: tracking dataset attached to the **same parent** as the source,
  except for a virtual parent (standalone tracking dataset, to keep the virtual dataset's sources clean);
- right to create a dataset fragment: `readDescription` on the parent is still enough;
- UI scope: store + tutorial.

## 1. data-fair — allow a dataset fragment under any dataset (BLOCKING)

- [ ] `api/src/fragments/operations.ts:113`: remove the `!parent.isVirtual` condition;
      remove `isVirtual` from `ParentLike` (l.103).
- [ ] `tests/features/fragments/fragments-operations.unit.spec.ts:91`: the "non virtual" case
      moves to the accepted ones.
- [ ] `tests/features/fragments/dataset-fragments.api.spec.ts:87-88`: remove the refusal, add a
      positive case (REST fragment under a REST dataset: creation OK, derived ACL, absent from
      default listings).
- [ ] `docs/architecture/fragments.md`: §1 "companion technical dataset" use case, remove the
      row from the §3 table, generalize §4 (comment + table of cases), §6, §7, §9.
- [ ] Check: `npx playwright test tests/features/fragments/` then `npm run lint`.

## 2. data-fair UI — Fragments tab on every dataset

- [ ] `ui/src/composables/dataset/dataset-store.ts:157`: remove `isVirtual` from the fragments
      fetch (any non-fragment dataset).
- [ ] Tab texts (fr/en, `fragmentsTutorial1..3`, dataset page): generalize "this dataset";
      hide the "sources" sentence when the parent is not virtual.
- [ ] Check: `npm run test-e2e -- tests/features/ui/fragments.e2e.spec.ts` +
      `npm -w ui run check-types`.

## 3. processing-panoramax — attached tracking dataset (after 1 + 2)

- [ ] `processing-config-schema.json` (both `getItems`): add `&partOf=false,true`
      (otherwise fragments are invisible in the pickers).
- [ ] `lib/state.ts` `createCompanion`: accept `partOf` and pass it to the POST when defined.
- [ ] `lib/execute.ts` `ensureCompanion`:
      - source without `partOf` → `{ type: 'dataset', id: sourceDatasetId }`;
      - source that is an application fragment → same `partOf` (sibling);
      - source that is a virtual dataset fragment → standalone (no `partOf`).
- [ ] `test-it/sync.test.ts`: assert the `partOf` of the tracking dataset POST + a case with a
      source that is an application fragment.
- [ ] `README.md`: the tracking dataset is a fragment (hidden, deleted with the source; Panoramax
      photos are kept).
- [ ] Check: `npm run lint && npm test`.

## Accepted consequences

- Deleting the source dataset → the tracking dataset goes with it, photos stay on Panoramax.
- Changing the owner of a source with a tracking dataset: detach the tracking dataset first
  (the API refuses otherwise).
- A reader of the parent can create a hidden dataset fragment under it (same rule as for a
  virtual dataset today).

Skipped: generic "Attach" UI dialog (the API is enough for the processing), deletion of the
Panoramax photos when the source is deleted, config option to make the attachment optional.
