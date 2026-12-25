import { z } from 'zod'

//Properties
export const baseProperties = {
  dataset: {
    type: 'string',
    description: 'The dataset identifier.',
    examples: ['acs/acs1'],
  },
  descriptive: {
    type: 'boolean',
    description: 'Add variable labels to the second row of the API results.',
    examples: [true, false],
  },
  predicates: {
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'Used to filter table results with parameters outside of year and geography constraints.',
    examples: [{ NAICS2017: '31-33', EPSZES: '251' }],
  },
}

export const yearProperty = {
  year: {
    type: 'integer',
    description: 'The year or vintage of the data, e.g. 2024.',
    examples: [2024],
  },
}

export const getProperties = {
  get: {
    type: 'object',
    description: 'The group and variables that should be fetched.',
    properties: {
      variables: {
        type: 'array',
        items: { type: 'string' },
        description:
          'The variables (or rows) that should be fetched from a given dataset. A max of 50 variables can be passed. For ACS datasets, margin-of-error fields are auto-paired and count toward that limit, so the effective maximum is 25 estimate variables -- each estimate consumes two slots.',
        examples: [['B24022_060E', 'B19001B_014E', 'C02014_002E']],
      },
      group: {
        type: 'string',
        description:
          'The table ID to fetch. Use search-data-tables to find the correct ID. Overrides variables.',
        examples: ['S0101', 'B24022'],
      },
    },
  },
}

export const geoProperties = {
  for: {
    type: 'string',
    description:
      "Geography restriction as comma-separated values. Required if 'ucgid' not defined.",
    examples: [
      'us:*',
      'state:*',
      'state:01,02,06',
      'county:001',
      'county:*',
      'tract:*',
      'place:12345',
      'county subdivision:03050',
      'metropolitan statistical area/micropolitan statistical area:11260',
    ],
  },
  in: {
    type: 'string',
    description:
      'Parent geography restriction as comma-separated values, with different summary levels separated by +.',
    examples: ['state:01', 'state:01,02', 'county:075', 'state:01+county:001'],
  },
  ucgid: {
    type: 'string',
    description:
      "Alternative geography specification using Uniform Census Geography Identifier (UCGID). Required if 'for' not defined.",
    examples: ['0100000US', '0400000US06', '0400000US41'],
  },
}

//Fields
// A geography level name as the Census API spells it: letters and spaces,
// plus the "/" and "( )" that longer names carry ("school district
// (unified)", "metropolitan statistical area/micropolitan statistical
// area"). Codes are digits for most levels but alphanumeric for some
// (Alaska state legislative districts such as 00A, school districts).
const GEO_LEVEL = String.raw`[a-zA-Z][a-zA-Z /()\-]*`
const GEO_CODES = String.raw`[*a-zA-Z0-9,]+`
const GEO_MAX_LENGTH = 300
// "+" inside a for= level name is tolerated for backward compatibility.
const geographyPatternFor: RegExp = new RegExp(
  String.raw`^[a-zA-Z][a-zA-Z /()+\-]*:${GEO_CODES}$`,
)
// Parent levels are joined with "+" (a space is accepted too, which is the
// Census API's own separator).
const geographyPatternIn: RegExp = new RegExp(
  `^${GEO_LEVEL}:${GEO_CODES}(?:[+ ]${GEO_LEVEL}:${GEO_CODES})*$`,
)
const matchesGeography = (pattern: RegExp, val?: string) =>
  !val || (val.length <= GEO_MAX_LENGTH && pattern.test(val))

// Query parameters the tools set themselves. Letting predicates smuggle
// these in would override the API key or bypass the for/ucgid validation.
const RESERVED_PREDICATE_KEYS = new Set([
  'get',
  'for',
  'in',
  'ucgid',
  'key',
  'descriptive',
])

export const predicatesSchema = z
  .record(z.string(), z.string())
  .superRefine((predicates, ctx) => {
    for (const key of Object.keys(predicates)) {
      if (RESERVED_PREDICATE_KEYS.has(key.toLowerCase())) {
        ctx.addIssue({
          code: 'custom',
          message: `"${key}" is a reserved query parameter and cannot be passed via predicates; use the dedicated argument instead.`,
        })
      } else if (!/^[A-Za-z0-9_]+$/.test(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid predicate key "${key}": only letters, digits, and underscores are allowed.`,
        })
      }
    }
  })

// A dataset is a path of plain segments ("acs/acs5/subject"). It is placed
// in the Census API URL, so anything else ("..", "?", "#", spaces) is refused.
export const DATASET_PATTERN = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/
export const datasetField = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(
    DATASET_PATTERN,
    "Invalid dataset: use an identifier such as 'acs/acs5' or 'dec/dhc' (letters, digits, - and _ separated by /). Get one from list-datasets or list-survey-components.",
  )

// The first census was 1790; nothing is published for a future year.
export const vintageField = z
  .number()
  .int('year must be a whole number, e.g. 2024.')
  .min(1790, 'year must be 1790 or later.')
  .max(2100, 'year is too far in the future.')

export const baseFields = {
  dataset: datasetField,
  descriptive: z.boolean().optional(),
  predicates: predicatesSchema.optional(),
}

export const yearField = {
  year: vintageField,
}

export const getFields = {
  get: z.object({
    group: z.string().optional(),
    variables: z.array(z.string()).max(50).optional(),
  }),
}

export const groupField = {
  group: z.string().optional(),
}

export const variablesField = {
  variables: z.array(z.string()).max(50).optional(),
}

export const geoFields = {
  for: z
    .string()
    .optional()
    .refine((val) => matchesGeography(geographyPatternFor, val), {
      message:
        "Must be in format 'geography-level:value1,value2' or 'geography-level:*', e.g., 'state:01,02', 'county:*' or 'school district (unified):00001'. Use a plain space in a level name, not %20.",
    })
    .describe("Geography-level restriction, e.g. 'state:01'"),
  in: z
    .string()
    .optional()
    .refine((val) => matchesGeography(geographyPatternIn, val), {
      message:
        "Must be in format 'geography-level:value1' or 'geography-level:value1+geography-level:value2', e.g., 'state:01', 'state:01+county:001'. Join levels with +, not %20.",
    })
    .describe("Geography-level restriction, e.g. 'state:01'"),
  ucgid: z
    .string()
    .optional()
    .describe(
      "Alternative geography specification using UCGID, e.g., '0400000US06', '0400000US41'.",
    ),
}
