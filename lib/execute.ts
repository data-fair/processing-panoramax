import path from 'node:path'
import { rm } from 'node:fs/promises'
import type { ProcessingContext } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'
import { PanoramaxClient, type UploadSet } from './panoramax.ts'
import { diffLines, type MappingRow, type MappingStatus, type PatchItem, type SyncLine, type UploadItem } from './diff.ts'
import { uuidv5 } from './uuid.ts'
import { downloadAttachment, findSourceFields, getDataset, readSourceLines } from './source.ts'
import { createCompanion, getCompanion, readMapping, writeMapping, type MappingAction } from './state.ts'

const UPLOAD_SET_POLL_INTERVAL = 5000
const UPLOAD_SET_POLL_ATTEMPTS = 120
// above this many photos, deleting more than half of the published ones needs an explicit opt-in
const MASS_DELETION_MIN = 10

let shouldBeStopped = false

export const stop = async (): Promise<void> => {
  shouldBeStopped = true
}

export const isStopped = (): boolean => shouldBeStopped

interface SyncResult {
  status: MappingStatus
  itemId?: string
  collectionId?: string
  error?: string
}

const errorMessage = (err: any): string => err?.response?.data ? `${err.message} (${JSON.stringify(err.response.data)})` : (err?.message ?? String(err))

const pictureIdFor = (sourceDatasetId: string, line: SyncLine): string =>
  uuidv5(`${sourceDatasetId}:${line.lineId}:${line.photoRef}`)

export const run = async (context: ProcessingContext<ProcessingConfig>): Promise<void> => {
  const { processingConfig, secrets, axios, log, processingId } = context
  shouldBeStopped = false
  // ponytail: no lock between concurrent runs; deterministic Panoramax ids
  // prevent duplicates, add a lock if runs get more frequent

  const panoramaxUrl = processingConfig.panoramaxUrl?.trim()
  if (!panoramaxUrl) throw new Error("URL de l'instance Panoramax manquante, enregistrez la configuration avant d'exécuter le traitement.")
  const token = secrets?.panoramaxToken ?? processingConfig.panoramaxToken
  if (!token || token === '********') throw new Error("Jeton d'accès Panoramax manquant, enregistrez la configuration avant d'exécuter le traitement.")
  const sourceDatasetId = processingConfig.sourceDataset?.id
  if (!sourceDatasetId) throw new Error('Jeu de données source manquant, enregistrez la configuration avant d\'exécuter le traitement.')

  const client = new PanoramaxClient(axios, panoramaxUrl, token, log)

  await log.step('Vérification du jeu de données source')
  const sourceDataset = await getDataset(axios, sourceDatasetId)
  if (!sourceDataset.isRest) throw new Error(`le jeu de données source "${sourceDataset.title}" n'est pas éditable (REST)`)
  const fields = findSourceFields(sourceDataset, processingConfig)
  await log.info(`champ photo "${fields.attachment}"${fields.date ? `, date de prise de vue "${fields.date}"` : ''}`)

  await log.step('Préparation du jeu de suivi')
  const companion = await ensureCompanion(context, sourceDatasetId, processingId)

  await log.step('Lecture des lignes source')
  const sourceLines = await readSourceLines(axios, sourceDatasetId, fields)
  const mapping = await readMapping(axios, companion.id)
  const diff = diffLines(sourceLines, mapping)
  await log.info(`${sourceLines.length} ligne(s) source, ${diff.toUpload.length} à envoyer, ${diff.toPatch.length} à mettre à jour, ${diff.toDelete.length} à supprimer, ${diff.unchanged} inchangée(s)`)
  if (diff.skipped) await log.warning(`${diff.skipped} photo(s) ignorée(s) faute de position exploitable`)

  // an empty or misread source (wrong photo column, other dataset...) would unpublish every photo
  const published = mapping.filter(row => row.panoramaItemId).length
  const toUnpublish = diff.toDelete.filter(row => row.panoramaItemId).length
  if (toUnpublish > MASS_DELETION_MIN && toUnpublish * 2 > published && !processingConfig.allowMassDeletion) {
    throw new Error(`${toUnpublish} photo(s) sur ${published} seraient supprimées de Panoramax : vérifiez le jeu source et la colonne photo, ou activez « Autoriser les suppressions massives » pour confirmer`)
  }

  if (isStopped()) return await stopped(log)

  const results = new Map<string, SyncResult>()
  const previousByLine = new Map<string, MappingRow>()
  for (const item of diff.toUpload) {
    if (item.previous) previousByLine.set(item.line.lineId, item.previous)
  }
  for (const item of diff.toPatch) {
    previousByLine.set(item.line.lineId, item.mapping)
  }

  const deletedIds: string[] = []
  try {
    if (diff.toUpload.length) {
      await uploadPhotos(context, client, diff.toUpload, results)
    }

    if (isStopped()) return await stopped(log)

    if (diff.toPatch.length) {
      await log.step(`Mise à jour de la position de ${diff.toPatch.length} photo(s)`)
      await patchPhotos(context, client, diff.toPatch, results)
    }

    if (isStopped()) return await stopped(log)

    if (diff.toDelete.length) {
      await log.step(`Suppression de ${diff.toDelete.length} photo(s)`)
      await deletePhotos(context, client, diff.toDelete, deletedIds)
    }
  } finally {
    // record what was done even on stop or error, the next run starts from there
    await persistMapping(axios, companion.id, diff.toUpload, diff.toPatch, previousByLine, results, deletedIds, log)
  }

  const ready = [...results.values()].filter(result => result.status === 'ready').length
  const failed = results.size - ready
  await log.step('Rapport final')
  await log.info(`${ready} photo(s) synchronisée(s), ${failed} en erreur, ${deletedIds.length} supprimée(s)`)
  if (failed) await log.warning(`${failed} photo(s) seront retentées à la prochaine exécution`)
}

const stopped = async (log: ProcessingContext<ProcessingConfig>['log']): Promise<void> => {
  await log.warning('Traitement interrompu, les opérations en attente seront reprises à la prochaine exécution')
}

const ensureCompanion = async (context: ProcessingContext<ProcessingConfig>, sourceDatasetId: string, processingId: string): Promise<any> => {
  const { processingConfig, axios, log, patchConfig } = context
  if (processingConfig.datasetMode === 'update') {
    const dataset = await getCompanion(axios, processingConfig.dataset.id, sourceDatasetId)
    await log.info(`jeu de suivi existant "${dataset.title}" (${dataset.id})`)
    return dataset
  }
  const dataset = await createCompanion(axios, {
    title: processingConfig.datasetTitle || 'Suivi Panoramax',
    sourceDatasetId,
    processingId
  })
  await log.info(`jeu de suivi créé "${dataset.title}" (${dataset.id})`)
  await patchConfig({ datasetMode: 'update', dataset: { id: dataset.id, title: dataset.title } })
  return dataset
}

const uploadPhotos = async (
  context: ProcessingContext<ProcessingConfig>,
  client: PanoramaxClient,
  items: UploadItem[],
  results: Map<string, SyncResult>
): Promise<void> => {
  const { processingConfig, axios, log, tmpDir, processingId } = context
  const sourceDatasetId = processingConfig.sourceDataset?.id as string

  const uploadSetId = await client.createUploadSet({
    title: `Data Fair - ${processingConfig.sourceDataset?.title ?? sourceDatasetId} - ${new Date().toISOString().slice(0, 10)}`,
    estimated_nb_files: items.length,
    no_deduplication: true,
    visibility: processingConfig.visibility ?? 'anyone',
    metadata: { dataFairDatasetId: sourceDatasetId, processingId }
  })
  await log.info(`lot d'envoi ${uploadSetId} créé pour ${items.length} photo(s)`)

  let complete = false
  let sent = 0
  try {
    let done = 0
    await log.task('Photos téléversées')
    for (const item of items) {
      if (isStopped()) return
      const { line } = item
      const pictureId = pictureIdFor(sourceDatasetId, line)
      const filePath = path.join(tmpDir, `${pictureId}.jpg`)
      try {
        await downloadAttachment(axios, sourceDatasetId, line.photoRef, filePath)
        const outcome = await client.addFile(uploadSetId, {
          path: filePath,
          filename: `${line.lineId}.jpg`,
          pictureId,
          latitude: line.latitude,
          longitude: line.longitude,
          capturedAt: line.capturedAt
        })
        if (outcome === 'exists') {
          // probably published by a previous run whose tracking line was not written: adopt it,
          // but only once Panoramax confirms it is ours, otherwise retry on the next run
          const existing = await client.findOwnPicture(pictureId)
          if (existing) {
            results.set(line.lineId, { status: 'ready', itemId: pictureId, collectionId: existing.collection })
            await deleteReplaced(context, client, item, pictureId)
          } else {
            const error = 'photo déjà présente sur Panoramax mais non confirmée (en cours de traitement ou appartenant à un autre compte)'
            results.set(line.lineId, { status: 'error', error })
            await log.error(`échec de l'envoi de la photo de la ligne ${line.lineId}`, error)
          }
        } else {
          sent++
        }
      } catch (err) {
        results.set(line.lineId, { status: 'error', error: errorMessage(err) })
        await log.error(`échec de l'envoi de la photo de la ligne ${line.lineId}`, errorMessage(err))
      } finally {
        await rm(filePath, { force: true })
      }
      done++
      await log.progress('Photos téléversées', done, items.length)
    }
    if (!sent) return
    await client.completeUploadSet(uploadSetId)
    complete = true
  } finally {
    if (!complete) {
      // unfinished or empty upload set: its photos are not published, drop it
      await client.deleteUploadSet(uploadSetId).catch((err) => log.warning(`échec de la suppression du lot ${uploadSetId}`, errorMessage(err)))
    }
  }

  const uploadSet = await waitForUploadSet(context, client, uploadSetId)
  // photos sent but not resolved: the next run gets a 409 on them and adopts them
  if (isStopped()) return
  if (!uploadSet?.ready) await log.warning(`le lot ${uploadSetId} n'est pas prêt, les photos seront reprises à la prochaine exécution`)

  const files = await client.getUploadSetFiles(uploadSetId)
  const filesByPictureId = new Map(files.filter(file => file.picture_id).map(file => [file.picture_id as string, file]))
  const itemsByPictureId = await client.listUploadSetItems(uploadSet)

  for (const item of items) {
    const { line } = item
    if (results.has(line.lineId)) continue
    const pictureId = pictureIdFor(sourceDatasetId, line)
    const rejection = filesByPictureId.get(pictureId)?.rejected
    let collectionId = itemsByPictureId.get(pictureId)
    if (!collectionId) collectionId = (await client.findOwnPicture(pictureId))?.collection
    if (collectionId) {
      results.set(line.lineId, { status: 'ready', itemId: pictureId, collectionId })
      await deleteReplaced(context, client, item, pictureId)
    } else {
      const error = rejection?.message ?? rejection?.reason ?? (uploadSet?.ready ? 'photo introuvable après traitement' : 'traitement encore en cours côté Panoramax')
      // no id recorded on a doubt: the next run gets a 409 and adopts it once confirmed
      results.set(line.lineId, { status: 'error', error })
      await log.error(`échec de l'envoi de la photo de la ligne ${line.lineId}`, error)
    }
  }
}

/** Delete the picture replaced by a new version of the same line. */
const deleteReplaced = async (context: ProcessingContext<ProcessingConfig>, client: PanoramaxClient, item: UploadItem, pictureId: string): Promise<void> => {
  const { previous } = item
  if (!previous?.panoramaItemId || previous.panoramaItemId === pictureId) return
  const collectionId = previous.panoramaCollectionId ?? (await client.getPicture(previous.panoramaItemId).catch(() => undefined))?.collection
  if (!collectionId) return
  await client.deletePicture(collectionId, previous.panoramaItemId)
    .catch((err) => context.log.warning(`ancienne photo ${previous.panoramaItemId} non supprimée`, errorMessage(err)))
}

const waitForUploadSet = async (context: ProcessingContext<ProcessingConfig>, client: PanoramaxClient, uploadSetId: string): Promise<UploadSet | undefined> => {
  const { log } = context
  let uploadSet = await client.getUploadSet(uploadSetId)
  for (let attempt = 0; attempt < UPLOAD_SET_POLL_ATTEMPTS; attempt++) {
    if (uploadSet.ready) return uploadSet
    if (isStopped()) return undefined
    if (attempt === 0) await log.info('traitement des photos en cours côté Panoramax...')
    await new Promise(resolve => setTimeout(resolve, UPLOAD_SET_POLL_INTERVAL))
    uploadSet = await client.getUploadSet(uploadSetId)
  }
  return uploadSet
}

const patchPhotos = async (
  context: ProcessingContext<ProcessingConfig>,
  client: PanoramaxClient,
  items: PatchItem[],
  results: Map<string, SyncResult>
): Promise<void> => {
  const { log } = context
  let patched = 0
  await log.task('Photos mises à jour')
  for (const { line, mapping } of items) {
    if (isStopped()) return
    try {
      await client.patchPicture(mapping.panoramaItemId as string, {
        latitude: line.latitude,
        longitude: line.longitude,
        ...(line.capturedAt ? { capture_time: line.capturedAt } : {})
      })
      results.set(line.lineId, { status: 'ready', itemId: mapping.panoramaItemId, collectionId: mapping.panoramaCollectionId })
      patched++
      await log.progress('Photos mises à jour', patched, items.length)
    } catch (err) {
      await log.error(`échec de la mise à jour de la photo ${mapping.panoramaItemId}`, errorMessage(err))
    }
  }
}

const deletePhotos = async (
  context: ProcessingContext<ProcessingConfig>,
  client: PanoramaxClient,
  items: MappingRow[],
  deletedIds: string[]
): Promise<void> => {
  const { log } = context
  let deleted = 0
  await log.task('Photos supprimées')
  for (const row of items) {
    if (isStopped()) return
    try {
      if (row.panoramaItemId) {
        let collectionId = row.panoramaCollectionId
        if (!collectionId) {
          const picture = await client.getPicture(row.panoramaItemId).catch(() => undefined)
          collectionId = picture?.collection
        }
        if (collectionId) {
          await client.deletePicture(collectionId, row.panoramaItemId)
        } else {
          await log.warning(`photo ${row.panoramaItemId} introuvable côté Panoramax, ligne de suivi supprimée`)
        }
      }
      if (row._id) deletedIds.push(row._id)
      deleted++
      await log.progress('Photos supprimées', deleted, items.length)
    } catch (err) {
      await log.error(`échec de la suppression de la photo ${row.panoramaItemId}`, errorMessage(err))
    }
  }
}

const persistMapping = async (
  axios: ProcessingContext<ProcessingConfig>['axios'],
  companionId: string,
  toUpload: UploadItem[],
  toPatch: PatchItem[],
  previousByLine: Map<string, MappingRow>,
  results: Map<string, SyncResult>,
  deletedIds: string[],
  log: ProcessingContext<ProcessingConfig>['log']
): Promise<void> => {
  const actions: MappingAction[] = []
  const syncedAt = new Date().toISOString()

  for (const item of [...toUpload, ...toPatch]) {
    const { line } = item
    const result = results.get(line.lineId)
    if (!result) continue
    const previous = previousByLine.get(line.lineId)
    if (result.status === 'error' && previous?._id) {
      // keep the previous tracking line: the photo already online stays the reference
      continue
    }
    actions.push({
      // a known _id makes the write idempotent, so it can be retried safely
      _action: 'createOrUpdate',
      _id: previous?._id ?? line.lineId,
      lineId: line.lineId,
      photoRef: line.photoRef,
      latitude: line.latitude,
      longitude: line.longitude,
      ...(line.capturedAt ? { capturedAt: line.capturedAt } : {}),
      status: result.status,
      ...(result.itemId ? { panoramaItemId: result.itemId } : {}),
      ...(result.collectionId ? { panoramaCollectionId: result.collectionId } : {}),
      ...(result.error ? { error: result.error } : {}),
      syncedAt
    })
  }
  for (const _id of deletedIds) {
    actions.push({ _action: 'delete', _id })
  }
  if (actions.length) await writeMapping(axios, companionId, actions, log)
}
