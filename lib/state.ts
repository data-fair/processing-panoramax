import type { AxiosInstance } from 'axios'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'
import type { MappingRow } from './diff.ts'
import { withRetry } from './retry.ts'

export const COMPANION_EXTRAS_KEY = 'panoramaxSync'

const BULK_CHUNK_SIZE = 1000

/** Schema of the tracking dataset: one line per synchronized photo. */
export const companionSchema = [
  { key: 'lineId', type: 'string', title: 'Ligne source' },
  { key: 'photoRef', type: 'string', title: 'Référence de la photo' },
  { key: 'latitude', type: 'number', title: 'Latitude' },
  { key: 'longitude', type: 'number', title: 'Longitude' },
  { key: 'capturedAt', type: 'string', title: 'Date de prise de vue' },
  { key: 'status', type: 'string', title: 'Statut' },
  { key: 'panoramaItemId', type: 'string', title: 'Identifiant Panoramax' },
  { key: 'panoramaCollectionId', type: 'string', title: 'Collection Panoramax' },
  { key: 'error', type: 'string', title: 'Erreur' },
  { key: 'syncedAt', type: 'string', title: 'Synchronisé le' }
]

export const createCompanion = async (
  axios: AxiosInstance,
  { title, sourceDatasetId, processingId }: { title: string, sourceDatasetId: string, processingId: string }
): Promise<any> => {
  const res = await axios.post('api/v1/datasets', {
    title,
    isRest: true,
    schema: companionSchema,
    extras: {
      [COMPANION_EXTRAS_KEY]: { sourceDatasetId, processingId }
    }
  })
  return res.data
}

/**
 * Read the tracking dataset and check it really is the one created for this source: its lines are
 * deleted when they match no source line, so any other dataset would be emptied.
 */
export const getCompanion = async (axios: AxiosInstance, id: string, sourceDatasetId: string): Promise<any> => {
  let dataset: any
  try {
    dataset = (await axios.get(`api/v1/datasets/${id}`)).data
  } catch (err: any) {
    if (err.response?.status === 404 || err.status === 404) throw new Error(`le jeu de suivi ${id} n'existe pas`)
    throw err
  }
  const linkedSource = dataset.extras?.[COMPANION_EXTRAS_KEY]?.sourceDatasetId
  if (!dataset.isRest || !dataset.schema?.some((f: any) => f.key === 'lineId') || !linkedSource) {
    throw new Error(`le jeu de données "${dataset.title}" (${id}) n'est pas un jeu de suivi Panoramax, choisissez le jeu créé par ce traitement ou repassez en mode création`)
  }
  if (linkedSource !== sourceDatasetId) {
    throw new Error(`le jeu de suivi "${dataset.title}" (${id}) suit un autre jeu source (${linkedSource}), repassez en mode création pour suivre ${sourceDatasetId}`)
  }
  return dataset
}

/** Read every tracking line, page by page. */
export const readMapping = async (axios: AxiosInstance, companionId: string): Promise<MappingRow[]> => {
  let url: string | undefined = `api/v1/datasets/${companionId}/lines?size=1000`
  const rows: MappingRow[] = []
  while (url) {
    const res: any = await axios.get(url)
    for (const row of res.data?.results ?? []) rows.push(row as MappingRow)
    url = res.data?.next
  }
  return rows
}

export interface MappingAction {
  _action: 'createOrUpdate' | 'delete'
  _id?: string
  [key: string]: unknown
}

/** Write the creations, updates and deletions of tracking lines. */
export const writeMapping = async (
  axios: AxiosInstance,
  companionId: string,
  actions: MappingAction[],
  log: Pick<LogFunctions, 'info' | 'warning' | 'error'>
): Promise<void> => {
  let nbErrors = 0
  const errors: string[] = []
  for (let i = 0; i < actions.length; i += BULK_CHUNK_SIZE) {
    const chunk = actions.slice(i, i + BULK_CHUNK_SIZE)
    // every action carries its _id, so a retry after a lost response is idempotent
    const res = await withRetry(() => axios.post(`api/v1/datasets/${companionId}/_bulk_lines`, chunk, { timeout: 60000, maxBodyLength: Infinity }), log, 'Data Fair', true)
    nbErrors += res.data?.nbErrors ?? 0
    for (const error of res.data?.errors ?? []) errors.push(JSON.stringify(error))
  }
  await log.info(`${actions.length} ligne(s) de suivi enregistrée(s)`)
  if (nbErrors) {
    await log.error(`${nbErrors} erreur(s) d'écriture dans le jeu de suivi`, errors.join('\n'))
  }
}
