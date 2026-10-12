import type { AxiosInstance } from 'axios'
import type { LogFunctions } from '@data-fair/lib-common-types/processings.js'
import FormData from 'form-data'
import { createReadStream } from 'node:fs'
import { withRetry } from './retry.ts'

const USER_AGENT = 'data-fair-processing-panoramax'
const REQUEST_TIMEOUT = 30000
const UPLOAD_TIMEOUT = 120000

export interface UploadSetFile {
  file_name?: string
  picture_id?: string
  rejected?: { reason?: string, severity?: string, message?: string } | null
}

export interface PanoramaxPicture {
  id: string
  collection?: string
}

export interface UploadSet {
  ready?: boolean
  associated_collections?: { id: string }[]
}

const getFormLength = (form: FormData): Promise<number> => new Promise((resolve, reject) => {
  form.getLength((err, length) => {
    if (err) reject(err)
    else resolve(length)
  })
})

/**
 * Minimal Panoramax API client (upload sets, collections, deletion).
 */
export class PanoramaxClient {
  private axios: AxiosInstance
  private baseUrl: string
  private token: string
  private log: Pick<LogFunctions, 'warning'>

  constructor (axios: AxiosInstance, baseUrl: string, token: string, log: Pick<LogFunctions, 'warning'>) {
    this.axios = axios
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.token = token
    this.log = log
  }

  private options (extra: any = {}): any {
    return {
      timeout: REQUEST_TIMEOUT,
      ...extra,
      headers: { Authorization: `Bearer ${this.token}`, 'User-Agent': USER_AGENT, ...(extra.headers ?? {}) }
    }
  }

  private accountId?: Promise<string>

  /** Id of the account the token belongs to (fetched once). */
  private getAccountId (): Promise<string> {
    this.accountId ??= this.axios.get(`${this.baseUrl}/api/users/me`, this.options()).then(res => {
      if (!res.data?.id) throw new Error('réponse inattendue de Panoramax pour le compte courant')
      return String(res.data.id)
    }).catch(err => {
      this.accountId = undefined
      throw err
    })
    return this.accountId
  }

  /**
   * Return the picture only when Panoramax positively confirms it: found (200), same id, in a
   * collection, and produced by the token's account. Any error, 102 (still processing), 404 or
   * missing data gives undefined, so a picture is never adopted on a doubt.
   */
  async findOwnPicture (pictureId: string): Promise<PanoramaxPicture | undefined> {
    try {
      const accountId = await this.getAccountId()
      const res = await this.axios.get(`${this.baseUrl}/api/pictures/${pictureId}`, this.options())
      const item = res.data
      const providers: any[] = item?.providers ?? item?.properties?.providers ?? []
      const owned = providers.some(provider => provider?.roles?.includes('producer') && String(provider.id) === accountId)
      if (res.status === 200 && item?.id === pictureId && typeof item.collection === 'string' && item.collection && owned) {
        return { id: item.id, collection: item.collection }
      }
    } catch {
      // fail closed: the line stays in error and is retried on the next run
    }
    return undefined
  }

  async createUploadSet (body: Record<string, unknown>): Promise<string> {
    // not idempotent: only retried on 429
    const res = await withRetry(() => this.axios.post(`${this.baseUrl}/api/upload_sets`, body, this.options({ headers: { 'Content-Type': 'application/json' } })), this.log, 'Panoramax')
    const id = res.data?.id
    if (!id) throw new Error('réponse inattendue de Panoramax à la création du lot de photos')
    return id
  }

  async deleteUploadSet (id: string): Promise<void> {
    await this.axios.delete(`${this.baseUrl}/api/upload_sets/${id}`, this.options())
  }

  /**
   * Send one picture with its preassigned id. Returns 'exists' when Panoramax may already hold this
   * very picture: it answers 409 synchronously on a `picture_id` conflict, and on a file whose
   * content was already uploaded (API_ACCEPT_DUPLICATE=false, the default). The caller must confirm
   * it with findOwnPicture before adopting it. Any other 409 (same content already uploaded as
   * another picture) is rethrown.
   */
  async addFile (uploadSetId: string, file: {
    path: string
    filename: string
    pictureId: string
    latitude: number
    longitude: number
    capturedAt?: string
  }): Promise<'sent' | 'exists'> {
    const send = async () => {
      const form = new FormData()
      form.append('file', createReadStream(file.path), { filename: file.filename, contentType: 'image/jpeg' })
      form.append('picture_id', file.pictureId)
      form.append('override_latitude', String(file.latitude))
      form.append('override_longitude', String(file.longitude))
      if (file.capturedAt) form.append('override_capture_time', file.capturedAt)
      const contentLength = await getFormLength(form)
      return this.axios.post(`${this.baseUrl}/api/upload_sets/${uploadSetId}/files`, form, this.options({
        headers: { ...form.getHeaders(), 'content-length': contentLength },
        timeout: UPLOAD_TIMEOUT,
        maxBodyLength: Infinity,
        maxContentLength: Infinity
      }))
    }
    try {
      // a retry after a lost response gets a 409 on the same picture, handled below
      await withRetry(send, this.log, 'Panoramax', true)
      return 'sent'
    } catch (err: any) {
      if ((err.status ?? err.response?.status) !== 409) throw err
      const data = err.data ?? err.response?.data
      const existing: { existing_item_id?: string }[] | undefined = data?.upload_sets ??
        (data?.existing_item ? [{ existing_item_id: data.existing_item.id }] : undefined)
      if (!existing || existing.some(item => item.existing_item_id === file.pictureId)) return 'exists'
      throw err
    }
  }

  async completeUploadSet (id: string): Promise<void> {
    await withRetry(() => this.axios.post(`${this.baseUrl}/api/upload_sets/${id}/complete`, undefined, this.options()), this.log, 'Panoramax', true)
  }

  async getUploadSet (id: string): Promise<UploadSet> {
    const res = await this.axios.get(`${this.baseUrl}/api/upload_sets/${id}`, this.options())
    return res.data ?? {}
  }

  async getUploadSetFiles (id: string): Promise<UploadSetFile[]> {
    const res = await this.axios.get(`${this.baseUrl}/api/upload_sets/${id}/files`, this.options())
    return res.data?.files ?? []
  }

  /** Map each uploaded picture id to its Panoramax collection. */
  async listUploadSetItems (uploadSet: UploadSet | undefined): Promise<Map<string, string>> {
    const items = new Map<string, string>()
    for (const collection of uploadSet?.associated_collections ?? []) {
      for (const item of await this.listCollectionItems(collection.id)) {
        if (item.id) items.set(item.id, collection.id)
      }
    }
    return items
  }

  async listCollectionItems (collectionId: string): Promise<PanoramaxPicture[]> {
    const pictures: PanoramaxPicture[] = []
    let url: string | undefined = `${this.baseUrl}/api/collections/${collectionId}/items?limit=1000`
    while (url) {
      const res: any = await this.axios.get(url, this.options())
      for (const feature of res.data?.features ?? []) {
        pictures.push({ id: feature.id, collection: feature.collection ?? collectionId })
      }
      const next = (res.data?.links ?? []).find((link: any) => link.rel === 'next')
      url = next?.href ? new URL(next.href, `${this.baseUrl}/`).toString() : undefined
      // the next link comes from the remote server, the token is only sent to the configured instance
      if (url && new URL(url).origin !== new URL(this.baseUrl).origin) {
        throw new Error(`lien de page suivante inattendu (${url}), il ne correspond pas à l'instance Panoramax configurée`)
      }
    }
    return pictures
  }

  /** Return the picture if it is ready, undefined if it is being processed or missing. */
  async getPicture (pictureId: string): Promise<PanoramaxPicture | undefined> {
    const res = await this.axios.get(`${this.baseUrl}/api/pictures/${pictureId}`, this.options({
      validateStatus: (status: number) => status === 200 || status === 102 || status === 404
    }))
    if (res.status !== 200) return undefined
    return { id: res.data.id, collection: res.data.collection }
  }

  async patchPicture (pictureId: string, body: { latitude: number, longitude: number, capture_time?: string }): Promise<void> {
    await withRetry(() => this.axios.patch(`${this.baseUrl}/api/pictures/${pictureId}`, body, this.options({ headers: { 'Content-Type': 'application/json' } })), this.log, 'Panoramax', true)
  }

  async deletePicture (collectionId: string, pictureId: string): Promise<void> {
    await this.axios.delete(`${this.baseUrl}/api/collections/${collectionId}/items/${pictureId}`, this.options({
      validateStatus: (status: number) => (status >= 200 && status < 300) || status === 404
    }))
  }
}
