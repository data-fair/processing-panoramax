import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { attachmentUrl } from '../lib/source.ts'

describe('attachmentUrl', () => {
  it('encode chaque segment du chemin de la pièce jointe', () => {
    assert.equal(attachmentUrl('source', 'line1/abc/ma photo.jpg'), 'api/v1/datasets/source/attachments/line1/abc/ma%20photo.jpg')
  })

  it('refuse une référence qui sortirait des pièces jointes du jeu source', () => {
    for (const photoRef of ['../../other/attachments/secret.jpg', 'line1/../../other/x.jpg', './x.jpg', '/etc/x.jpg', 'line1//x.jpg', 'http://169.254.169.254/latest', 'file:///etc/passwd']) {
      assert.throws(() => attachmentUrl('source', photoRef), /invalide/, photoRef)
    }
  })
})
