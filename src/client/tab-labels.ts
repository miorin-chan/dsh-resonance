import type { ResonanceLocale } from '@miorin/resonance/core'

/**
 * Title of the session tab, which shows before the workbench loads the package's dictionaries.
 * `test/client.test.mts` keeps the two equal.
 */
export const TAB_LABELS: Record<ResonanceLocale, { readonly tab: string }> = {
  en: { tab: 'Resonance' },
  zh: { tab: '共鸣' },
  ja: { tab: '共鳴' },
  de: { tab: 'Resonanz' },
  es: { tab: 'Resonancia' },
  fr: { tab: 'Résonance' },
  pt: { tab: 'Ressonância' },
  ru: { tab: 'Резонанс' },
}
