// Census API special (annotation) sentinel values.
//
// These appear in numeric cells where no real estimate is available. Without
// translation, downstream models will happily average or quote them as real
// numbers (-666666666 in a city population is the canonical disaster). Every
// data-rendering path should pass values through `decodeSentinel` so the
// special-value semantics ride along with the cell.

export interface SentinelInfo {
  sentinel: number
  short: string
  description: string
  // True when the value is informational rather than a missing number.
  // Only -555555555 qualifies: the estimate beside it is real and exact.
  informational?: boolean
}

// Meanings follow the Census Bureau's "Notes on ACS Estimate and Annotation
// Values" table (checked 2026-12-24). The leading symbol in each description
// is the annotation the API returns in the matching EA / MA column.
// https://www.census.gov/data/developers/data-sets/acs-1year/notes-on-acs-estimate-and-annotation-values.html
const SENTINELS: SentinelInfo[] = [
  {
    sentinel: -999999999,
    short: 'INSUFFICIENT_SAMPLE',
    description:
      'N: cannot be displayed, too few sample cases in this geographic area',
  },
  {
    sentinel: -888888888,
    short: 'NOT_APPLICABLE',
    description: '(X): not applicable or not available',
  },
  {
    sentinel: -666666666,
    short: 'NOT_COMPUTABLE',
    description:
      '-: could not be computed (too few sample observations, or a median in an open-ended interval)',
  },
  {
    sentinel: -555555555,
    short: 'CONTROLLED',
    description:
      '*****: the estimate is controlled to an independent count, so it has no sampling error and the margin of error may be treated as zero',
    informational: true,
  },
  {
    sentinel: -333333333,
    short: 'MOE_OPEN_ENDED_MEDIAN',
    description:
      '***: margin of error could not be computed, the median falls in an open-ended interval',
  },
  {
    sentinel: -222222222,
    short: 'MOE_NOT_COMPUTABLE',
    description:
      '**: margin of error could not be computed, too few sample observations',
  },
  {
    // Not in the Census annotation table; kept so it can never be read as
    // a number if it turns up.
    sentinel: -111111111,
    short: 'NOT_AVAILABLE',
    description: 'special value, no number available',
  },
]

const SENTINEL_INDEX = new Map<number, SentinelInfo>(
  SENTINELS.map((s) => [s.sentinel, s]),
)

export function isSentinel(value: unknown): boolean {
  const n = parseSentinelCandidate(value)
  return n !== null && SENTINEL_INDEX.has(n)
}

export function getSentinelInfo(value: unknown): SentinelInfo | null {
  const n = parseSentinelCandidate(value)
  if (n === null) return null
  return SENTINEL_INDEX.get(n) ?? null
}

// True for a special value that stands in for a number the caller does not
// get. A controlled-estimate marker (-555555555) is not one: it only says
// the neighbouring estimate has no sampling error.
export function isUnavailableSentinel(value: unknown): boolean {
  const info = getSentinelInfo(value)
  return info !== null && !info.informational
}

// Returns a human-friendly string for sentinels, or the original value
// formatted as a string. Use when rendering a single estimate value in
// a response -- never let the raw sentinel reach the user.
export function decodeSentinel(value: unknown): string {
  const info = getSentinelInfo(value)
  if (info) {
    return `${info.short} (${info.description})`
  }
  if (value === null || value === undefined) return ''
  return String(value)
}

// Parses something that looks like it might be a sentinel. Census returns
// these as strings in JSON responses (the whole API is string-typed), so
// accept both. Reject non-integers and anything outside the sentinel range
// to avoid false positives.
function parseSentinelCandidate(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : null
  }
  if (typeof value === 'string') {
    if (!/^-\d+$/.test(value.trim())) return null
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export const SENTINEL_VALUES: ReadonlyArray<SentinelInfo> = SENTINELS
