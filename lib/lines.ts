import type { AxiosInstance } from 'axios'

/**
 * Lines of a /lines page: compact-json names the columns once instead of on every line (contract:
 * https://github.com/data-fair/data-fair/blob/master/docs/architecture/compact-json.md), a data-fair
 * without it answers the plain JSON envelope. A null cell is dropped, like an absent key of that envelope.
 */
export const pageLines = (page: any): Record<string, any>[] => {
  // axios keeps a body that is not valid JSON as text, a cut page must not pass for an empty one
  if (typeof page !== 'object' || page === null) throw new Error('une page des lignes du jeu de données n\'est pas un JSON valide, probablement coupée par une erreur du serveur')
  if (!page.rows) return page.results ?? []
  const columns: string[] = page.columns
  return page.rows.map((values: unknown[]) => {
    const line: Record<string, any> = {}
    for (let i = 0; i < columns.length; i++) if (values[i] !== null) line[columns[i]] = values[i]
    return line
  })
}

/** Read every line of a dataset, page by page. */
export const readAllLines = async (axios: AxiosInstance, datasetId: string, select?: string[]): Promise<Record<string, any>[]> => {
  const params = new URLSearchParams({ size: '10000', format: 'compact-json' })
  if (select) params.set('select', select.join(','))
  let url: string | undefined = `api/v1/datasets/${datasetId}/lines?${params}`
  const lines: Record<string, any>[] = []
  while (url) {
    const res: any = await axios.get(url)
    for (const line of pageLines(res.data)) lines.push(line)
    url = res.data?.next
  }
  return lines
}
