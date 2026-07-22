import { describe, expect, it } from 'vitest'

import { safeTestDatabase } from '../../../../packages/db/test-database'

describe('test database safety', () => {
  const production = 'postgresql://owner:secret@db.example:5432/sims4ai?sslmode=require'
  const test = 'postgres://owner:other@db.example/sims4ai_test?sslmode=require'

  it('accepts only an explicit, distinct, test-named target', () => {
    expect(safeTestDatabase(production, test).test.database).toBe('sims4ai_test')
  })

  it.each([
    [undefined, test, 'DATABASE_URL is required'],
    [production, undefined, 'SIMS4AI_TEST_DATABASE_URL is required'],
    ['postgres://owner:x@localhost/sims4ai_test', 'postgres://owner:x@127.0.0.1/sims4ai_test', 'same database'],
    [production, 'postgres://owner:x@db.example/postgres', 'maintenance database'],
    [production, 'postgres://owner:x@other.example/production', 'production-named database'],
    [production, 'postgres://owner:x@db.example/scratch', 'not explicitly test-named'],
  ])('rejects unsafe configuration %#', (productionUrl, testUrl, message) => {
    expect(() => safeTestDatabase(productionUrl, testUrl)).toThrow(message)
  })
})
