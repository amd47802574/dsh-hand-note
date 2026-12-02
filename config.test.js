import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

test('reads legacy config but writes only under DSH_HOME/tools', async () => {
  const temporaryHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-hand-note-config-'))
  const previousDshHome = process.env.DSH_HOME
  const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previousUserHome = process.env[homeVariable]
  process.env.DSH_HOME = temporaryHome
  process.env[homeVariable] = temporaryHome

  try {
    const toolsDirectory = path.join(temporaryHome, '.dsh', 'tools')
    const legacyPath = path.join(temporaryHome, 'dsh-hand-note.json')
    const root = path.join(temporaryHome, 'notes-library')
    await mkdir(toolsDirectory, { recursive: true })
    await writeFile(legacyPath, JSON.stringify({ root, savedAt: '2026-01-01T00:00:00.000Z' }))

    const config = await import('./lib/config.js?config-migration-test')
    assert.equal(config.CONFIG_PATH, path.join(toolsDirectory, 'dsh-hand-note.json'))
    assert.equal(config.readConfig().root, root)

    await config.writeConfig(root)

    const saved = JSON.parse(await readFile(config.CONFIG_PATH, 'utf8'))
    assert.equal(saved.root, root)
    assert.equal(JSON.parse(await readFile(legacyPath, 'utf8')).savedAt, '2026-01-01T00:00:00.000Z')
  } finally {
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    if (previousUserHome === undefined) delete process.env[homeVariable]
    else process.env[homeVariable] = previousUserHome
    await rm(temporaryHome, { recursive: true, force: true })
  }
})
