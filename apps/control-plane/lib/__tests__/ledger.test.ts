import { describe, expect, it } from 'vitest'

import { exceedsBudget, InvalidBudgetDecimalError } from '../../../../packages/db/index'

describe('exact budget comparison', () => {
  it.each([
    ['0.30000000000000000', '0.3', true],
    ['0.29999999999999999', '0.3', false],
    ['9007199254740993.0001', '9007199254740993.0000', true],
    ['0.00000000000000000001', '0.00000000000000000002', false],
    ['12', '12.0000', true],
    ['-1', '0', false],
    ['-0.0040', '0.0000', false],
    ['-0', '0', true],
  ] as const)('%s against %s -> %s', (spent, budget, expected) => {
    expect(exceedsBudget(spent, budget)).toBe(expected)
  })

  it('treats only a null budget as uncapped', () => {
    expect(exceedsBudget('1', null)).toBe(false)
    expect(exceedsBudget('0.99998', '1.0000', '0.00002')).toBe(true)
  })

  it.each([
    ['not-a-cost', '1'],
    ['1', 'not-a-budget'],
    ['1', ''],
    [' 1', '2'],
    ['1', '2 '],
    ['+1', '2'],
    ['1', '-2'],
    ['--1', '2'],
    ['1e-3', '2'],
    ['01', '2'],
  ])('fails closed for noncanonical accounting decimals: %s / %s', (spent, budget) => {
    expect(() => exceedsBudget(spent, budget)).toThrow(InvalidBudgetDecimalError)
  })
})
