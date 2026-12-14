import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { pageLines, readAllLines } from '../lib/lines.ts'

describe('readAllLines', () => {
  it('asks for compact-json pages of 10,000 lines and follows the next link', async () => {
    const urls: string[] = []
    const axios: any = {
      get: async (url: string) => {
        urls.push(url)
        return urls.length === 1
          ? { data: { total: 3, columns: ['_id', 'photo'], rows: [['a', 'a.jpg'], ['b', null]], next: 'http://df/api/v1/datasets/d/lines?format=compact-json&after=b' } }
          : { data: { columns: ['_id', 'photo'], rows: [['c', 'c.jpg']] } }
      }
    }
    const lines = await readAllLines(axios, 'd', ['_id', 'photo'])
    assert.deepEqual(lines, [{ _id: 'a', photo: 'a.jpg' }, { _id: 'b' }, { _id: 'c', photo: 'c.jpg' }])
    const first = new URL(urls[0], 'http://df/')
    assert.equal(first.searchParams.get('size'), '10000')
    assert.equal(first.searchParams.get('format'), 'compact-json')
    assert.equal(first.searchParams.get('select'), '_id,photo')
  })

  it('reads the plain JSON envelope of a data-fair without compact-json', () => {
    assert.deepEqual(pageLines({ total: 1, results: [{ _id: 'a' }] }), [{ _id: 'a' }])
  })

  it('fails on a page that is not valid JSON', () => {
    assert.throws(() => pageLines('{"total":3,"columns":'), /pas un JSON valide/)
  })
})
