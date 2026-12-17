import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { net } from 'electron'
import { crc32 } from '../core/plugin-zip.js'
import { saveIndex } from '../core/plugin-market.js'
import { installSettingsHandlers } from '../core/main-settings.js'
import { listInstalledSkills } from '../core/skills-pack.js'

function makeZip(filePath, content) {
  const name = Buffer.from(filePath, 'utf8')
  const data = Buffer.from(content, 'utf8')
  const crc = crc32(data)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(0, 6)
  local.writeUInt16LE(0, 8)
  local.writeUInt16LE(0, 10)
  local.writeUInt16LE(0, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(data.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  local.writeUInt16LE(0, 28)
  const localRecord = Buffer.concat([local, name, data])

  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0, 8)
  central.writeUInt16LE(0, 10)
  central.writeUInt16LE(0, 12)
  central.writeUInt16LE(0, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(data.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt16LE(0, 30)
  central.writeUInt16LE(0, 32)
  central.writeUInt16LE(0, 34)
  central.writeUInt16LE(0, 36)
  central.writeUInt32LE(0, 38)
  central.writeUInt32LE(0, 42)
  const centralRecord = Buffer.concat([central, name])

  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(centralRecord.length, 12)
  end.writeUInt32LE(localRecord.length, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([localRecord, centralRecord, end])
}

test('market URL install downloads the skill ZIP into the Agent-visible skill directory', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'manju-market-install-'))
  const oldHome = process.env.MANJU_STUDIO_HOME
  const oldFetch = net.fetch
  const zip = makeZip('market-skill/SKILL.md', [
    '---',
    'name: market-skill',
    'description: Skill installed through the plugin market test.',
    'version: 1.0.0',
    '---',
    '',
    'Market installation test body.',
    '',
  ].join('\n'))
  const sourceUrl = 'https://market.test/market-skill.zip'

  try {
    process.env.MANJU_STUDIO_HOME = root
    net.fetch = async (url, opts) => {
      assert.equal(url, sourceUrl)
      assert.equal(opts.redirect, 'manual')
      return new Response(zip, { status: 200, headers: { 'content-length': String(zip.length) } })
    }
    saveIndex(root, {
      name: 'test market',
      items: [{
        id: 'market-skill',
        type: 'skill',
        name: 'market-skill',
        displayName: 'Market Skill',
        version: '1.0.0',
        url: sourceUrl,
        sha256: createHash('sha256').update(zip).digest('hex'),
      }],
    })

    const handlers = new Map()
    installSettingsHandlers({
      handle: (channel, fn) => handlers.set(channel, fn),
      getWin: () => null,
      appRoot: process.cwd(),
      assertSafeOpenPath: (value) => value,
      safeExternalUrl: (value) => value,
      safeName: (value) => value,
    })

    const originalRename = fs.renameSync
    let renameFailuresLeft = 1
    fs.renameSync = function retryableRenameStub(from, to) {
      if (renameFailuresLeft && path.basename(to) === 'market-skill') {
        renameFailuresLeft -= 1
        const error = new Error('simulated transient Windows rename lock')
        error.code = 'EPERM'
        throw error
      }
      return originalRename.call(fs, from, to)
    }
    let result
    try {
      result = await handlers.get('market:install')('market-skill', {})
    } finally {
      fs.renameSync = originalRename
    }
    assert.equal(renameFailuresLeft, 0)
    assert.equal(result.name, 'market-skill')
    assert.equal(result.type, 'skill')
    assert.equal(result.verified, true)
    assert.equal(result.bytes, zip.length)

    const installedFile = path.join(root, 'plugins', 'skill', 'market-skill', 'SKILL.md')
    await access(installedFile)
    const visible = await listInstalledSkills('drama')
    assert.ok(visible.some((skill) => skill.dir === 'market-skill'))
  } finally {
    net.fetch = oldFetch
    if (oldHome === undefined) delete process.env.MANJU_STUDIO_HOME
    else process.env.MANJU_STUDIO_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  }
})
