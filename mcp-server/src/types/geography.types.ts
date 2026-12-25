export interface GeographySearchResultRow {
  id: number
  name: string
  summary_level_name: string
  latitude: number | string | null
  longitude: number | string | null
  for_param: string
  in_param: string
  weighted_score: number
}
