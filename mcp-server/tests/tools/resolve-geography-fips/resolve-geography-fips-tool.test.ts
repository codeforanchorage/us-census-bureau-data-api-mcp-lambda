// Mock DatabaseService
vi.mock('../../../src/services/database.service.js', () => ({
  DatabaseService: {
    getInstance: vi.fn(),
  },
}))

import { z } from 'zod'
import { geoFields } from '../../../src/schema/table.schema'
import { decodeInParam } from '../../../src/tools/resolve-geography-fips.tool'
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
  Mock,
} from 'vitest'

import {
  validateResponseStructure,
  validateToolStructure,
} from '../../helpers/test-utils'

import { DatabaseService } from '../../../src/services/database.service.js'
import {
  ResolveGeographyFipsTool,
  toolDescription,
} from '../../../src/tools/resolve-geography-fips.tool'
import { SummaryLevelRow } from '../../../src/types/summary-level.types'
import { GeographySearchResultRow } from '../../../src/types/geography.types'

const defaultArgs = {
  geography_name: 'Philadelphia, Pennsylvania',
}

const summaryLevelArgs = {
  ...defaultArgs,
  summary_level: '160',
}

describe('ResolveGeographyFipsTool', () => {
  let tool: ResolveGeographyFipsTool
  let mockDbService: {
    healthCheck: Mock
    query: Mock
  }

  let mockSummaryLevels: SummaryLevelRow[]
  let mockGeographies: GeographySearchResultRow[]

  beforeAll(() => {
    mockSummaryLevels = [
      {
        id: 1,
        name: 'United States',
        description: 'United States total',
        get_variable: 'NATION',
        query_name: 'us',
        on_spine: true,
        code: '010',
        parent_summary_level: null,
        parent_geography_level_id: null,
      },
      {
        id: 2,
        name: 'State',
        description: 'States and State equivalents',
        get_variable: 'STATE',
        query_name: 'state',
        on_spine: true,
        code: '040',
        parent_summary_level: '010',
        parent_geography_level_id: 1,
      },
      {
        id: 3,
        name: 'County',
        description: 'Counties and county equivalents',
        get_variable: 'COUNTY',
        query_name: 'county',
        on_spine: true,
        code: '050',
        parent_summary_level: '040',
        parent_geography_level_id: 2,
      },
    ]

    mockDbService = {
      healthCheck: vi.fn(),
      query: vi.fn(),
    }
    ;(DatabaseService.getInstance as Mock).mockReturnValue(mockDbService)
  })

  beforeEach(() => {
    mockDbService.healthCheck.mockReset().mockResolvedValue(true)
    mockDbService.query
      .mockReset()
      .mockResolvedValue({ rows: mockSummaryLevels })

    tool = new ResolveGeographyFipsTool()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('should have the correct metadata', () => {
    validateToolStructure(tool)
    expect(tool.name).toBe('resolve-geography-fips')
    expect(tool.description).toBe(toolDescription)
    expect(tool.requiresApiKey).toBe(false)
  })

  it('should have valid input schema', () => {
    const schema = tool.inputSchema

    expect(schema.type).toBe('object')
    expect(schema.properties).toHaveProperty('geography_name')
    expect(schema.properties).toHaveProperty('summary_level')
    expect(schema.properties).toHaveProperty('limit')
    expect(schema.required).toEqual(['geography_name'])
  })

  it('should have matching args schema', () => {
    expect(() => tool.argsSchema.parse(defaultArgs)).not.toThrow()
  })

  describe('Database Integration', () => {
    it('should not spend a round trip on a separate health check', async () => {
      await tool.handler(defaultArgs)

      expect(mockDbService.healthCheck).not.toHaveBeenCalled()
      expect(mockDbService.query).toHaveBeenCalledOnce()
    })

    it('should pass the sanitized database error through without stale advice', async () => {
      mockDbService.query.mockRejectedValue(
        new Error(
          'The database is temporarily unavailable. Retry after a short delay.',
        ),
      )

      const response = await tool.handler(defaultArgs)
      expect(response.isError).toBe(true)
      expect(response.content[0].text).toBe(
        'Failed to resolve geography: The database is temporarily unavailable. Retry after a short delay.',
      )
    })

    it('should handle database query errors', async () => {
      mockDbService.query.mockRejectedValue(
        new Error('Database connection failed'),
      )

      const response = await tool.handler(defaultArgs)
      validateResponseStructure(response)
      expect(response.content[0].text).toContain('Database connection failed')
    })

    describe('when only the geography_name is provided', () => {
      it('should call search_geographies', async () => {
        await tool.handler(defaultArgs)

        // Verify the SQL query structure
        const queryCall = mockDbService.query.mock.calls[0][0]
        expect(queryCall).toContain('SELECT * FROM search_geographies($1)')
      })
    })

    describe('when the geography_name and summary_level_code are provided', () => {
      it('should call search_geographies_by_summary_level', async () => {
        await tool.handler(summaryLevelArgs)

        // Verify the SQL query structure
        const queryCall1 = mockDbService.query.mock.calls[0][0]
        const queryCall2 = mockDbService.query.mock.calls[1][0]
        expect(queryCall1).toContain('SELECT * FROM search_summary_levels($1)')
        expect(queryCall2).toContain(
          'SELECT * FROM search_geographies_by_summary_level($1, $2)',
        )
      })
    })
  })

  describe('Database Response Handling', () => {
    describe('when the summary_levels search returns no summary_levels', () => {
      it('calls search_geographies instead', async () => {
        mockDbService.query.mockResolvedValue({ rows: [] })
        await tool.handler(summaryLevelArgs)

        const queryCall1 = mockDbService.query.mock.calls[0][0]
        const queryCall2 = mockDbService.query.mock.calls[1][0]

        expect(queryCall1).toContain('SELECT * FROM search_summary_levels($1)')
        expect(queryCall2).toContain('SELECT * FROM search_geographies($1)')
      })
    })

    describe('when there are geography results', () => {
      it('renders matches as numbered Record blocks with FIPS query params', async () => {
        mockGeographies = [
          {
            id: 1,
            name: 'Los Angeles',
            summary_level_name: 'Place',
            latitude: 34.0522,
            longitude: -118.2437,
            for_param: 'place:44000',
            in_param: 'state:06',
            weighted_score: 0.3,
          },
          {
            id: 2,
            name: 'Los Angeles County',
            summary_level_name: 'County',
            latitude: 34.0522,
            longitude: -118.2437,
            for_param: 'county:037',
            in_param: 'state:06',
            weighted_score: 0.4,
          },
        ]

        mockDbService.query.mockResolvedValue({ rows: mockGeographies })

        const result = await tool.handler({ geography_name: 'Los Angeles' })

        expect(result.content).toHaveLength(1)
        expect(result.content[0].type).toBe('text')
        const text = result.content[0].text as string
        expect(text).toContain('## Records')
        expect(text).toContain('Record 1:')
        expect(text).toContain('Record 2:')
        expect(text).toContain('name: Los Angeles')
        expect(text).toContain('for: place:44000')
        expect(text).toContain('in: state:06')
      })

      it('reports the centroid when the database returns NUMERIC as strings', async () => {
        // node-postgres hands NUMERIC columns back as strings.
        mockDbService.query.mockResolvedValue({
          rows: [
            {
              id: 1,
              name: 'Anchorage municipality, Alaska',
              summary_level_name: 'Place',
              latitude: '61.1743',
              longitude: '-149.2843',
              for_param: 'place:03000',
              in_param: 'state:02',
              weighted_score: 0.3,
            },
            {
              id: 2,
              name: 'Nowhere',
              summary_level_name: 'Place',
              latitude: null,
              longitude: '',
              for_param: 'place:99999',
              in_param: 'state:02',
              weighted_score: 0.4,
            },
          ],
        })

        const result = await tool.handler({ geography_name: 'Anchorage' })
        const text = result.content[0].text as string
        expect(text).toContain('centroid: 61.1743, -149.2843')
        expect(text.match(/centroid:/g)).toHaveLength(1)
        const records = (
          result.structuredContent as {
            records: { latitude: number | null; longitude: number | null }[]
          }
        ).records
        expect(records[0]).toMatchObject({
          latitude: 61.1743,
          longitude: -149.2843,
        })
        expect(records[1]).toMatchObject({ latitude: null, longitude: null })
      })

      it('decodes URL-encoded for/in so fetch-aggregate-data accepts them', async () => {
        // County subdivisions and ZCTAs are seeded with %20 in both strings.
        mockDbService.query.mockResolvedValue({
          rows: [
            {
              id: 1,
              name: 'Anchorage municipality',
              summary_level_name: 'County Subdivision',
              latitude: 61.2,
              longitude: -149.9,
              for_param: 'county%20subdivision:03050',
              in_param: 'state:02%20county:020',
              weighted_score: 0.3,
            },
            {
              id: 2,
              name: 'ZCTA5 99501',
              summary_level_name: 'ZIP Code Tabulation Area',
              latitude: 61.2,
              longitude: -149.9,
              for_param: 'zip%20code%20tabulation%20area:99501',
              in_param: null,
              weighted_score: 0.4,
            },
          ],
        })

        const result = await tool.handler({ geography_name: 'Anchorage' })
        const text = result.content[0].text as string
        expect(text).toContain('for: county subdivision:03050')
        expect(text).toContain('in: state:02+county:020')
        expect(text).toContain('for: zip code tabulation area:99501')
        expect(text).not.toContain('%20')

        const records = (
          result.structuredContent as {
            records: { for: string; in: string | null }[]
          }
        ).records
        expect(records[0]).toMatchObject({
          for: 'county subdivision:03050',
          in: 'state:02+county:020',
        })
        expect(records[1].in).toBeNull()
        // The round trip is the point: both strings pass the fetch schema.
        for (const r of records) {
          expect(
            z.object(geoFields).safeParse({ for: r.for, in: r.in ?? undefined })
              .success,
          ).toBe(true)
        }
      })

      it('keeps a multi-word parent level intact when decoding in', () => {
        expect(decodeInParam('state:02%20county%20subdivision:03050')).toBe(
          'state:02+county subdivision:03050',
        )
      })

      it('emits a ## Caveats TRUNCATED notice when matches exceed limit', async () => {
        const many: GeographySearchResultRow[] = Array.from(
          { length: 5 },
          (_, i) => ({
            id: i,
            name: `Place ${i}`,
            summary_level_name: 'Place',
            latitude: 0,
            longitude: 0,
            for_param: `place:${i.toString().padStart(5, '0')}`,
            in_param: 'state:06',
            weighted_score: 1 - i * 0.1,
          }),
        )
        mockDbService.query.mockResolvedValue({ rows: many })

        const result = await tool.handler({
          geography_name: 'Place',
          limit: 2,
        })
        const text = result.content[0].text as string
        expect(text).toContain('## Caveats')
        expect(text).toContain('**TRUNCATED:**')
        expect(text).toContain('Record 1:')
        expect(text).toContain('Record 2:')
        expect(text).not.toContain('Record 3:')
        expect(text).toMatch(/\(Reminder:.*\)/)
      })

      it('emits ASCII only', () => {
        for (const ch of tool.description) {
          expect(ch.charCodeAt(0)).toBeLessThanOrEqual(127)
        }
      })
    })

    describe('when there are no geography results', () => {
      it('returns an actionable no-results message that suggests recovery', async () => {
        mockDbService.query.mockResolvedValue({ rows: [] })

        const result = await tool.handler({
          geography_name: 'NonexistentPlace',
        })

        expect(result.content).toHaveLength(1)
        expect(result.content[0].type).toBe('text')
        const text = result.content[0].text as string
        expect(text).toContain('## Result')
        expect(text).toContain('No geographies matched "NonexistentPlace"')
        expect(text).toMatch(/Retry/)
      })

      it('includes the summary_level filter context in the no-results message', async () => {
        mockDbService.query
          .mockResolvedValueOnce({ rows: [{ code: '050', name: 'County' }] }) // summary level found
          .mockResolvedValueOnce({ rows: [] }) // no geographies found

        const result = await tool.handler({
          geography_name: 'NonexistentPlace',
          summary_level: 'County',
        })

        const text = result.content[0].text as string
        expect(text).toContain('No geographies matched "NonexistentPlace"')
        expect(text).toContain('at summary level "County"')
      })
    })
  })
})
