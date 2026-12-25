import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  datasetField,
  geoFields,
  predicatesSchema,
  vintageField,
} from '../../src/schema/table.schema'

describe('predicatesSchema', () => {
  it('accepts ordinary predicate keys', () => {
    const result = predicatesSchema.safeParse({
      NAICS2017: '23',
      time: '2021',
      EMPSZES_1: '001',
    })
    expect(result.success).toBe(true)
  })

  it.each(['get', 'for', 'in', 'ucgid', 'key', 'descriptive', 'KEY', 'For'])(
    'rejects the reserved query parameter "%s"',
    (reserved) => {
      const result = predicatesSchema.safeParse({ [reserved]: 'anything' })
      expect(result.success).toBe(false)
      if (!result.success) {
        expect(result.error.issues[0].message).toContain('reserved')
      }
    },
  )

  it('rejects keys with characters that could restructure the query string', () => {
    for (const key of ['a&b', 'a=b', 'a b', 'a?b', 'a#b']) {
      const result = predicatesSchema.safeParse({ [key]: 'v' })
      expect(result.success).toBe(false)
    }
  })
})

describe('geoFields for / in', () => {
  const schema = z.object(geoFields)
  const ok = (v: Record<string, string>) => schema.safeParse(v).success

  it.each([
    'us:*',
    'state:01,02,06',
    'county:*',
    'place:03000',
    'county subdivision:03050',
    'zip code tabulation area:99501',
    'metropolitan statistical area/micropolitan statistical area:11260',
    'school district (unified):00001',
    'state legislative district (upper chamber):00A',
    'american indian area/alaska native area/hawaiian home land:*',
  ])('accepts for="%s"', (value) => {
    expect(ok({ for: value })).toBe(true)
  })

  it.each([
    'state:02',
    'state:02+county:020',
    'state:02 county:020',
    'state:02+county:020+county subdivision:03050',
    'state:02+state legislative district (upper chamber):00A',
  ])('accepts in="%s"', (value) => {
    expect(ok({ in: value })).toBe(true)
  })

  it.each([
    'county%20subdivision:03050',
    'state',
    'state:',
    ':02',
    'state:02&key=x',
    'state:02#frag',
    'state:02?x=1',
    'state:02;drop',
    'state:' + '1'.repeat(400),
  ])('rejects for="%s"', (value) => {
    expect(ok({ for: value })).toBe(false)
  })

  it.each([
    'state:02%20county:020',
    'state:02+',
    'state:02&for=us:*',
    'state:02+county',
  ])('rejects in="%s"', (value) => {
    expect(ok({ in: value })).toBe(false)
  })
})

describe('datasetField', () => {
  it.each([
    'acs/acs5',
    'acs/acs5/subject',
    'dec/dhc',
    'dec/dhc-a',
    'pep/charv',
    'cbp',
    'timeseries/eits/advm3',
  ])('accepts %s', (dataset) => {
    expect(datasetField.safeParse(dataset).success).toBe(true)
  })

  it.each([
    '',
    '../acs/acs5',
    'acs/../../other',
    'acs/acs5?get=NAME',
    'acs/acs5#x',
    'acs//acs5',
    '/acs/acs5',
    'acs/acs5/',
    'acs acs5',
    'acs%2Facs5',
  ])('rejects "%s"', (dataset) => {
    expect(datasetField.safeParse(dataset).success).toBe(false)
  })
})

describe('vintageField', () => {
  it.each([1790, 2010, 2024])('accepts %d', (year) => {
    expect(vintageField.safeParse(year).success).toBe(true)
  })

  it.each([2024.5, 1500, 20240, -2024, Number.NaN])('rejects %d', (year) => {
    expect(vintageField.safeParse(year).success).toBe(false)
  })
})
