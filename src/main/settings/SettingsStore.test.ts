import { describe, it, expect, beforeEach } from 'vitest'
import { openDatabase, type DB } from '../db/database'
import { SettingsStore } from './SettingsStore'

let db: DB
let store: SettingsStore

beforeEach(() => {
  db = openDatabase(':memory:')
  store = new SettingsStore(db)
})

describe('SettingsStore', () => {
  it('returns null when the key is absent', () => {
    expect(store.get('galaxy.vaultPath')).toBeNull()
  })

  it('sets then gets a value', () => {
    store.set('galaxy.vaultPath', '/home/tester/brain')
    expect(store.get('galaxy.vaultPath')).toBe('/home/tester/brain')
  })

  it('overwrites an existing value (upsert, not duplicate)', () => {
    store.set('galaxy.defaultSource', 'brain')
    store.set('galaxy.defaultSource', 'projects')
    expect(store.get('galaxy.defaultSource')).toBe('projects')
    const count = db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key='galaxy.defaultSource'").get() as {
      n: number
    }
    expect(count.n).toBe(1)
  })

  it('keeps independent keys independent', () => {
    store.set('galaxy.vaultPath', '/a')
    store.set('galaxy.defaultSource', 'brain')
    expect(store.get('galaxy.vaultPath')).toBe('/a')
    expect(store.get('galaxy.defaultSource')).toBe('brain')
  })
})
