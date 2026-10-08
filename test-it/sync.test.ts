import { strict as assert } from 'node:assert'
import { describe, it, beforeEach, mock } from 'node:test'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import axios from 'axios'
import nock from 'nock'
import * as panoramaxPlugin from '../index.ts'
import { uuidv5 } from '../lib/uuid.ts'

const sourceDataset = {
  id: 'source',
  title: 'Photos terrain',
  isRest: true,
  schema: [
    { key: 'photo', type: 'string', 'x-refersTo': 'http://schema.org/DigitalDocument' },
    { key: 'geometry', type: 'object', 'x-refersTo': 'https://purl.org/geojson/vocab#geometry' },
    { key: 'prise_le', type: 'string' }
  ]
}

const baseConfig = {
  datasetMode: 'create',
  datasetTitle: 'Suivi Panoramax',
  sourceDataset: { id: 'source', title: 'Photos terrain' },
  photoField: 'photo',
  dateField: 'prise_le',
  panoramaxUrl: 'http://panoramax.test',
  panoramaxToken: '********',
  visibility: 'anyone'
}

const makeContext = (overrides: any = {}) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panoramax-test-'))
  const processingConfig = { ...baseConfig, ...overrides.processingConfig }
  const log = {
    step: mock.fn(async () => {}),
    info: mock.fn(async () => {}),
    warning: mock.fn(async () => {}),
    error: mock.fn(async () => {}),
    debug: mock.fn(async () => {}),
    task: mock.fn(async () => {}),
    progress: mock.fn(async () => {})
  }
  const patchConfig = mock.fn(async (_patch: any) => {})
  const context: any = {
    processingConfig,
    secrets: overrides.secrets ?? { panoramaxToken: 'jwt-token' },
    processingId: 'processing-1',
    tmpDir,
    axios: axios.create({ baseURL: 'http://datafair.test' }),
    log,
    patchConfig
  }
  return { context, log, patchConfig }
}

const mockSourceDataset = () => {
  nock('http://datafair.test').get('/api/v1/datasets/source').reply(200, sourceDataset)
}

const mockCompanionCreation = () => {
  const bodies: any[] = []
  nock('http://datafair.test').post('/api/v1/datasets').reply(200, function (uri, body) {
    bodies.push(typeof body === 'string' ? JSON.parse(body) : body)
    return { id: 'companion', title: 'Suivi Panoramax' }
  })
  return bodies
}

const mockCompanionLines = (rows: any[]) => {
  nock('http://datafair.test')
    .get('/api/v1/datasets/companion/lines')
    .query(true)
    .reply(200, { results: rows, total: rows.length })
}

describe('synchronisation complète', () => {
  beforeEach(() => {
    nock.cleanAll()
  })

  it('téléverse les nouvelles photos, met à jour le suivi et supprime les photos orphelines', async () => {
    const pictureId = uuidv5('source:line1:line1/abc/photo.jpg')
    mockSourceDataset()
    const companionBodies = mockCompanionCreation()
    mockCompanionLines([
      {
        _id: 'map2',
        lineId: 'line2',
        photoRef: 'line2/def/photo.jpg',
        latitude: 48.86,
        longitude: 2.36,
        capturedAt: '2026-01-02T11:00:00.000Z',
        status: 'ready',
        panoramaItemId: 'item2',
        panoramaCollectionId: 'col2'
      },
      { _id: 'mapOld', lineId: 'lineOld', photoRef: 'old/x/photo.jpg', status: 'ready', panoramaItemId: 'itemOld', panoramaCollectionId: 'colOld' }
    ])
    nock('http://datafair.test')
      .get('/api/v1/datasets/source/lines')
      .query(true)
      .reply(200, {
        results: [
          { _id: 'line1', photo: 'line1/abc/photo.jpg', geometry: { type: 'Point', coordinates: [2.35, 48.85] }, prise_le: '2026-01-02T10:00:00Z' },
          { _id: 'line2', photo: 'line2/def/photo.jpg', geometry: { type: 'Point', coordinates: [2.36, 48.86] }, prise_le: '2026-01-02T11:00:00Z' }
        ],
        total: 2
      })
    nock('http://datafair.test').get('/api/v1/datasets/source/attachments/line1/abc/photo.jpg').reply(200, 'fake-jpeg')

    nock('http://panoramax.test').post('/api/upload_sets').reply(200, { id: 'us1' })
    nock('http://panoramax.test').post('/api/upload_sets/us1/files').reply(200, {})
    nock('http://panoramax.test').post('/api/upload_sets/us1/complete').reply(200, {})
    nock('http://panoramax.test').get('/api/upload_sets/us1').reply(200, { ready: true, associated_collections: [{ id: 'col1' }] })
    nock('http://panoramax.test').get('/api/upload_sets/us1/files').reply(200, {
      files: [{ file_name: 'line1.jpg', picture_id: pictureId }]
    })
    nock('http://panoramax.test').get('/api/collections/col1/items').query(true).reply(200, {
      features: [{ id: pictureId, collection: 'col1' }],
      links: []
    })
    nock('http://panoramax.test').delete('/api/collections/colOld/items/itemOld').reply(204)

    let bulkActions: any[] = []
    nock('http://datafair.test').post('/api/v1/datasets/companion/_bulk_lines').reply(200, function (uri, body) {
      bulkActions = typeof body === 'string' ? JSON.parse(body) : body
      return { nbOk: bulkActions.length, nbErrors: 0 }
    })

    const { context, patchConfig } = makeContext()
    await panoramaxPlugin.run(context)

    assert.equal(patchConfig.mock.callCount(), 1)
    assert.deepEqual(patchConfig.mock.calls[0].arguments[0], { datasetMode: 'update', dataset: { id: 'companion', title: 'Suivi Panoramax' } })
    assert.equal(companionBodies[0].isRest, true)
    assert.equal(companionBodies[0].extras.panoramaxSync.sourceDatasetId, 'source')

    const createAction = bulkActions.find((action: any) => action.lineId === 'line1')
    assert.equal(createAction._action, 'createOrUpdate')
    assert.equal(createAction._id, 'line1')
    assert.equal(createAction.status, 'ready')
    assert.equal(createAction.panoramaItemId, pictureId)
    assert.equal(createAction.panoramaCollectionId, 'col1')
    assert.equal(createAction.latitude, 48.85)
    assert.equal(createAction.capturedAt, '2026-01-02T10:00:00.000Z')

    assert.equal(bulkActions.some((action: any) => action.lineId === 'line2'), false)
    const deleteAction = bulkActions.find((action: any) => action._action === 'delete')
    assert.equal(deleteAction._id, 'mapOld')
    assert.equal(nock.isDone(), true)
  })

  // Panoramax answers the file upload itself with a 409 (it does not accept then reject later):
  // on the same content already uploaded (API_ACCEPT_DUPLICATE=false, checked first), or on a
  // picture_id conflict. Payloads copied from geovisio/web/upload_set.py.
  const pictureId = uuidv5('source:line1:line1/abc/photo.jpg')
  const md5Conflict = { message: 'The same picture has already been sent in a past upload', status_code: 409, upload_sets: [{ existing_item_id: pictureId, upload_set_id: 'usOld' }] }
  const idConflict = { message: 'A picture with the same ID already exists', status_code: 409 }
  // GET /api/pictures/:id as Panoramax renders it (geovisio/web/items.py), owned by the token's account
  const ownPicture = { id: pictureId, collection: 'colExisting', providers: [{ name: 'me', roles: ['producer'], id: 'acc1' }] }
  const notConfirmed = /non confirmée/
  const conflicts: { name: string, body: any, lookup?: [number, any], expected: 'adopted' | RegExp }[] = [
    { name: 'contenu déjà envoyé sous le même identifiant', body: md5Conflict, lookup: [200, ownPicture], expected: 'adopted' },
    { name: 'identifiant déjà utilisé', body: idConflict, lookup: [200, ownPicture], expected: 'adopted' },
    { name: 'contenu déjà envoyé comme une autre photo', body: { ...md5Conflict, upload_sets: [{ existing_item_id: 'other-picture', upload_set_id: 'usOld' }] }, expected: /already been sent/ },
    // adoption fails closed: anything short of a positive confirmation leaves the line in error
    { name: 'vérification en erreur', body: idConflict, lookup: [503, 'unavailable'], expected: notConfirmed },
    { name: 'photo introuvable', body: idConflict, lookup: [404, { message: 'not found' }], expected: notConfirmed },
    { name: 'photo d\'un autre compte', body: idConflict, lookup: [200, { ...ownPicture, providers: [{ name: 'other', roles: ['producer'], id: 'acc2' }] }], expected: notConfirmed },
    { name: 'photo sans collection', body: idConflict, lookup: [200, { ...ownPicture, collection: undefined }], expected: notConfirmed }
  ]
  for (const conflict of conflicts) {
    it(`gère un 409 Panoramax à l'envoi : ${conflict.name}`, async () => {
      mockSourceDataset()
      mockCompanionCreation()
      mockCompanionLines([])
      nock('http://datafair.test')
        .get('/api/v1/datasets/source/lines')
        .query(true)
        .reply(200, {
          results: [{ _id: 'line1', photo: 'line1/abc/photo.jpg', geometry: { type: 'Point', coordinates: [2.35, 48.85] } }],
          total: 1
        })
      nock('http://datafair.test').get('/api/v1/datasets/source/attachments/line1/abc/photo.jpg').reply(200, 'fake-jpeg')

      nock('http://panoramax.test').post('/api/upload_sets').reply(200, { id: 'us1' })
      nock('http://panoramax.test').post('/api/upload_sets/us1/files').reply(409, conflict.body)
      if (conflict.lookup) {
        nock('http://panoramax.test').get('/api/users/me').reply(200, { id: 'acc1', name: 'me' })
        nock('http://panoramax.test').get(`/api/pictures/${pictureId}`).reply(...conflict.lookup)
      }
      // nothing was sent: the upload set is dropped instead of completed
      nock('http://panoramax.test').delete('/api/upload_sets/us1').reply(204)

      let bulkActions: any[] = []
      nock('http://datafair.test').post('/api/v1/datasets/companion/_bulk_lines').reply(200, function (uri, body) {
        bulkActions = typeof body === 'string' ? JSON.parse(body) : body
        return { nbOk: bulkActions.length, nbErrors: 0 }
      })

      const { context } = makeContext()
      await panoramaxPlugin.run(context)

      const action = bulkActions.find((a: any) => a.lineId === 'line1')
      if (conflict.expected === 'adopted') {
        assert.equal(action.status, 'ready')
        assert.equal(action.panoramaItemId, pictureId)
        assert.equal(action.panoramaCollectionId, 'colExisting')
      } else {
        assert.equal(action.status, 'error')
        assert.equal(action.panoramaItemId, undefined)
        assert.match(action.error, conflict.expected)
      }
      assert.equal(nock.isDone(), true)
    })
  }

  it('enregistre le suivi déjà acquis quand l\'exécution échoue en cours de route', async () => {
    mockSourceDataset()
    mockCompanionCreation()
    mockCompanionLines([])
    nock('http://datafair.test')
      .get('/api/v1/datasets/source/lines')
      .query(true)
      .reply(200, {
        results: [
          { _id: 'line1', photo: 'line1/abc/photo.jpg', geometry: { type: 'Point', coordinates: [2.35, 48.85] } },
          { _id: 'line2', photo: 'line2/def/photo.jpg', geometry: { type: 'Point', coordinates: [2.36, 48.86] } }
        ],
        total: 2
      })
    nock('http://datafair.test').get('/api/v1/datasets/source/attachments/line1/abc/photo.jpg').reply(200, 'fake-jpeg')
    nock('http://datafair.test').get('/api/v1/datasets/source/attachments/line2/def/photo.jpg').reply(200, 'fake-jpeg-2')
    nock('http://panoramax.test').post('/api/upload_sets').reply(200, { id: 'us1' })
    nock('http://panoramax.test').post('/api/upload_sets/us1/files').reply(409, { message: 'A picture with the same ID already exists', status_code: 409 })
    nock('http://panoramax.test').get('/api/users/me').reply(200, { id: 'acc1', name: 'me' })
    nock('http://panoramax.test').get(`/api/pictures/${pictureId}`).reply(200, ownPicture)
    nock('http://panoramax.test').post('/api/upload_sets/us1/files').reply(202, {})
    // completion keeps failing, retries included
    nock('http://panoramax.test').post('/api/upload_sets/us1/complete').times(4).reply(503, 'unavailable')
    nock('http://panoramax.test').delete('/api/upload_sets/us1').reply(204)

    let bulkActions: any[] = []
    nock('http://datafair.test').post('/api/v1/datasets/companion/_bulk_lines').reply(200, function (uri, body) {
      bulkActions = typeof body === 'string' ? JSON.parse(body) : body
      return { nbOk: bulkActions.length, nbErrors: 0 }
    })

    const { context } = makeContext()
    await assert.rejects(panoramaxPlugin.run(context))

    assert.equal(bulkActions.length, 1)
    assert.equal(bulkActions[0].lineId, 'line1')
    assert.equal(bulkActions[0].status, 'ready')
    assert.equal(nock.isDone(), true)
  })

  it('refuse un jeu de suivi qui ne suit pas ce jeu source, sans rien supprimer', async () => {
    for (const companion of [
      // the source dataset itself picked as tracking dataset
      { ...sourceDataset, id: 'companion' },
      // a tracking dataset of another source
      { id: 'companion', title: 'Suivi', isRest: true, schema: [{ key: 'lineId' }], extras: { panoramaxSync: { sourceDatasetId: 'other' } } }
    ]) {
      nock.cleanAll()
      mockSourceDataset()
      nock('http://datafair.test').get('/api/v1/datasets/companion').reply(200, companion)
      const { context } = makeContext({ processingConfig: { datasetMode: 'update', dataset: { id: 'companion', title: 'Suivi' } } })
      await assert.rejects(panoramaxPlugin.run(context), /jeu de suivi/)
      assert.equal(nock.isDone(), true)
    }
  })

  it('refuse de supprimer de Panoramax plus de la moitié des photos sans confirmation', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ _id: `map${i}`, lineId: `line${i}`, photoRef: `line${i}/x/photo.jpg`, status: 'ready', panoramaItemId: `item${i}`, panoramaCollectionId: 'col' }))
    mockSourceDataset()
    nock('http://datafair.test').get('/api/v1/datasets/companion').reply(200, {
      id: 'companion', title: 'Suivi', isRest: true, schema: [{ key: 'lineId' }], extras: { panoramaxSync: { sourceDatasetId: 'source' } }
    })
    mockCompanionLines(rows)
    nock('http://datafair.test').get('/api/v1/datasets/source/lines').query(true).reply(200, { results: [], total: 0 })

    const { context } = makeContext({ processingConfig: { datasetMode: 'update', dataset: { id: 'companion', title: 'Suivi' } } })
    await assert.rejects(panoramaxPlugin.run(context), /suppressions massives/)
    assert.equal(nock.isDone(), true)
  })

  it('met à jour la position d\'une photo déjà synchronisée sans la réenvoyer', async () => {
    mockSourceDataset()
    mockCompanionCreation()
    mockCompanionLines([
      {
        _id: 'map1',
        lineId: 'line1',
        photoRef: 'line1/abc/photo.jpg',
        latitude: 48.85,
        longitude: 2.35,
        status: 'ready',
        panoramaItemId: 'item1',
        panoramaCollectionId: 'col1'
      }
    ])
    nock('http://datafair.test')
      .get('/api/v1/datasets/source/lines')
      .query(true)
      .reply(200, {
        results: [{ _id: 'line1', photo: 'line1/abc/photo.jpg', geometry: { type: 'Point', coordinates: [2.35, 48.9] } }],
        total: 1
      })

    let patchedBody: any
    nock('http://panoramax.test').patch('/api/pictures/item1').reply(200, function (uri, body) {
      patchedBody = typeof body === 'string' ? JSON.parse(body) : body
      return {}
    })

    let bulkActions: any[] = []
    nock('http://datafair.test').post('/api/v1/datasets/companion/_bulk_lines').reply(200, function (uri, body) {
      bulkActions = typeof body === 'string' ? JSON.parse(body) : body
      return { nbOk: bulkActions.length, nbErrors: 0 }
    })

    const { context } = makeContext()
    await panoramaxPlugin.run(context)

    assert.equal(patchedBody.latitude, 48.9)
    assert.equal(patchedBody.longitude, 2.35)
    assert.equal(bulkActions.length, 1)
    assert.equal(bulkActions[0]._action, 'createOrUpdate')
    assert.equal(bulkActions[0]._id, 'map1')
    assert.equal(bulkActions[0].status, 'ready')
    assert.equal(nock.isDone(), true)
  })
})
