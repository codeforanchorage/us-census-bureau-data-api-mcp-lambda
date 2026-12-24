import { describe, it, expect } from 'vitest'
import {
  decodeSentinel,
  getSentinelInfo,
  isSentinel,
  isUnavailableSentinel,
} from '../../src/helpers/sentinels'

describe('sentinels', () => {
  it('decodes every documented sentinel value', () => {
    const cases: Array<[number, string]> = [
      // Census "Notes on ACS Estimate and Annotation Values": N, (X), -,
      // *****, ***, **.
      [-999999999, 'INSUFFICIENT_SAMPLE'],
      [-888888888, 'NOT_APPLICABLE'],
      [-666666666, 'NOT_COMPUTABLE'],
      [-555555555, 'CONTROLLED'],
      [-333333333, 'MOE_OPEN_ENDED_MEDIAN'],
      [-222222222, 'MOE_NOT_COMPUTABLE'],
      [-111111111, 'NOT_AVAILABLE'],
    ]
    for (const [n, label] of cases) {
      expect(isSentinel(n)).toBe(true)
      expect(decodeSentinel(n)).toContain(label)
    }
  })

  it('accepts string representations (the Census API ships everything as strings)', () => {
    expect(isSentinel('-666666666')).toBe(true)
    expect(decodeSentinel('-666666666')).toContain('NOT_COMPUTABLE')
  })

  it('returns the original value formatted as a string for real numbers', () => {
    expect(isSentinel(119420)).toBe(false)
    expect(decodeSentinel(119420)).toBe('119420')
    expect(decodeSentinel('119420')).toBe('119420')
  })

  it('rejects values outside the sentinel set', () => {
    expect(isSentinel(-123)).toBe(false)
    expect(isSentinel(-1)).toBe(false)
    expect(isSentinel(0)).toBe(false)
    expect(isSentinel('not a number')).toBe(false)
    expect(getSentinelInfo(null)).toBeNull()
    expect(getSentinelInfo(undefined)).toBeNull()
  })

  it('emits the human description so the meaning rides along with the value', () => {
    expect(decodeSentinel(-999999999)).toMatch(/too few sample cases/i)
    expect(decodeSentinel(-888888888)).toMatch(/not applicable/i)
    expect(decodeSentinel(-333333333)).toMatch(/open-ended/i)
  })

  it('treats only the controlled-estimate marker as informational', () => {
    expect(isUnavailableSentinel(-555555555)).toBe(false)
    expect(isUnavailableSentinel('-555555555')).toBe(false)
    for (const n of [
      -999999999, -888888888, -666666666, -333333333, -222222222, -111111111,
    ]) {
      expect(isUnavailableSentinel(n)).toBe(true)
    }
    expect(isUnavailableSentinel(1234)).toBe(false)
  })
})
