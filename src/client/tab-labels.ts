import type { ResonanceLocale } from '@miorin/resonance/core'

/** Title of the session tab, which shows before the workbench and its dictionaries are loaded. */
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
