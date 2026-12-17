import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG } from '../core/store.js'
import { initialOf, sortProviders } from '../renderer/sort.js'

test('Tela H3 image and video channels are grouped with local providers', () => {
  const image = DEFAULT_CONFIG.image.providers['tela-h3-image']
  const ref2va = DEFAULT_CONFIG.video.providers['tela-h3-ref2va']
  const fl2va = DEFAULT_CONFIG.video.providers['tela-h3-fl2va']

  assert.equal(initialOf(image.label), '★')
  assert.equal(initialOf(ref2va.label), '★')
  assert.equal(initialOf(fl2va.label), '★')

  const sortedImages = sortProviders({
    remote: { label: 'Azure Image' },
    ...DEFAULT_CONFIG.image.providers,
  })
  const sortedVideos = sortProviders({
    remote: { label: 'Azure Video' },
    ...DEFAULT_CONFIG.video.providers,
  })

  assert.ok(sortedImages.findIndex(([id]) => id === 'tela-h3-image') < sortedImages.findIndex(([id]) => id === 'remote'))
  assert.ok(sortedVideos.findIndex(([id]) => id === 'tela-h3-ref2va') < sortedVideos.findIndex(([id]) => id === 'remote'))
  assert.ok(sortedVideos.findIndex(([id]) => id === 'tela-h3-fl2va') < sortedVideos.findIndex(([id]) => id === 'remote'))
})
