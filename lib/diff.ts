/**
 * Pure comparison between the photos of the source dataset and the tracking dataset.
 * No network call here, everything is testable.
 */

export type MappingStatus = 'ready' | 'error'

/** A line of the tracking dataset (one synchronized photo). */
export interface MappingRow {
  _id?: string
  lineId: string
  photoRef?: string
  latitude?: number
  longitude?: number
  capturedAt?: string
  status?: MappingStatus
  panoramaItemId?: string
  panoramaCollectionId?: string
  error?: string
  syncedAt?: string
}

/** A line of the source dataset, possibly carrying a photo. */
export interface SourcePhotoLine {
  lineId: string
  photoRef: string | null
  latitude: number | null
  longitude: number | null
  capturedAt?: string
}

/** A usable source line: photo present and position known. */
export interface SyncLine extends SourcePhotoLine {
  photoRef: string
  latitude: number
  longitude: number
}

export interface UploadItem {
  line: SyncLine
  previous?: MappingRow
}

export interface PatchItem {
  line: SyncLine
  mapping: MappingRow
}

export interface SyncDiff {
  toUpload: UploadItem[]
  toPatch: PatchItem[]
  toDelete: MappingRow[]
  unchanged: number
  skipped: number
}

const syncable = (line: SourcePhotoLine): line is SyncLine =>
  !!line.photoRef && line.latitude !== null && line.longitude !== null

const positionChanged = (row: MappingRow, line: SyncLine): boolean =>
  typeof row.latitude !== 'number' || typeof row.longitude !== 'number' ||
  Math.abs(row.latitude - line.latitude) > 1e-9 ||
  Math.abs(row.longitude - line.longitude) > 1e-9

/**
 * Compare the wanted state (source lines) with the known state (tracking dataset).
 * - `toUpload`: new or replaced photo, or one whose previous synchronization failed
 * - `toPatch`: same photo, position or date changed
 * - `toDelete`: source line gone or photo removed
 * - `skipped`: photo present but no usable position (left untouched)
 */
export const diffLines = (sourceLines: SourcePhotoLine[], mapping: MappingRow[]): SyncDiff => {
  const sourceById = new Map(sourceLines.map(line => [line.lineId, line]))
  const mappingById = new Map(mapping.map(row => [row.lineId, row]))
  const toUpload: UploadItem[] = []
  const toPatch: PatchItem[] = []
  const toDelete: MappingRow[] = []
  let unchanged = 0
  let skipped = 0

  for (const row of mapping) {
    const line = sourceById.get(row.lineId)
    if (!line || !line.photoRef) toDelete.push(row)
  }

  for (const line of sourceLines) {
    if (!line.photoRef) continue
    if (!syncable(line)) {
      skipped++
      continue
    }
    const row = mappingById.get(line.lineId)
    if (!row || row.photoRef !== line.photoRef || row.status !== 'ready' || !row.panoramaItemId) {
      toUpload.push({ line, previous: row })
      continue
    }
    if (positionChanged(row, line) || (row.capturedAt ?? null) !== (line.capturedAt ?? null)) {
      toPatch.push({ line, mapping: row })
    } else {
      unchanged++
    }
  }

  return { toUpload, toPatch, toDelete, unchanged, skipped }
}
