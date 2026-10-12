import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { PanoramaxClient } from '../lib/panoramax.ts'

describe('security', () => {
  it('does not send the token to a next link on another origin', async () => {
    const requests: { url: string, headers: any }[] = []
    const axios: any = {
      get: async (url: string, options: any) => {
        requests.push({ url, headers: options.headers })
        return { data: { features: [{ id: 'p1' }], links: [{ rel: 'next', href: 'https://evil.test/steal' }] } }
      }
    }
    const client = new PanoramaxClient(axios, 'https://panoramax.test/', 'secret', { warning: async () => {} })
    await assert.rejects(client.listCollectionItems('col1'), /lien de page suivante inattendu/)
    assert.deepEqual(requests.map(r => r.url), ['https://panoramax.test/api/collections/col1/items?limit=1000'])
  })
})
