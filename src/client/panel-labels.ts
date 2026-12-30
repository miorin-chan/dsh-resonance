import { LABELS as CANVAS_LABELS, type ResonanceLocale, type WorkbenchKey } from '@miorin/resonance/core'

type HostKey = 'errOwnerOnly' | 'errWrongSession' | 'errToolsUnavailable'

/** What the canvas says about its host. The words of the package fit any host, and these fit DSH. */
const DSH_LABELS: Record<ResonanceLocale, Record<HostKey, string>> = {
  en: {
    errOwnerOnly: 'This workbench belongs to the Host owner.',
    errWrongSession: 'Open a session with the Resonance preset.',
    errToolsUnavailable: 'The Resonance preset tools are unavailable.',
  },
  zh: {
    errOwnerOnly: '此工作台仅限宿主所有者访问。',
    errWrongSession: '请使用共鸣模式预设打开会话。',
    errToolsUnavailable: '共鸣模式工具暂不可用。',
  },
  ja: {
    errOwnerOnly: 'このワークベンチはホスト所有者専用です。',
    errWrongSession: '共鳴モードのプリセットでセッションを開いてください。',
    errToolsUnavailable: '共鳴モードのツールが利用できません。',
  },
  de: {
    errOwnerOnly: 'Diese Arbeitsfläche gehört dem Host-Eigentümer.',
    errWrongSession: 'Öffnen Sie eine Sitzung mit der Resonanz-Voreinstellung.',
    errToolsUnavailable: 'Die Resonanz-Werkzeuge sind nicht verfügbar.',
  },
  es: {
    errOwnerOnly: 'Este espacio de trabajo pertenece al propietario del host.',
    errWrongSession: 'Abra una sesión con el modo Resonancia.',
    errToolsUnavailable: 'Las herramientas del modo Resonancia no están disponibles.',
  },
  fr: {
    errOwnerOnly: 'Cet espace de travail appartient au propriétaire de l’hôte.',
    errWrongSession: 'Ouvrez une session avec le préréglage Résonance.',
    errToolsUnavailable: 'Les outils du mode Résonance sont indisponibles.',
  },
  pt: {
    errOwnerOnly: 'Este espaço de trabalho pertence ao proprietário do host.',
    errWrongSession: 'Abra uma sessão com a predefinição Ressonância.',
    errToolsUnavailable: 'As ferramentas do modo Ressonância estão indisponíveis.',
  },
  ru: {
    errOwnerOnly: 'Эта рабочая область принадлежит владельцу хоста.',
    errWrongSession: 'Откройте сеанс с предустановкой «Резонанс».',
    errToolsUnavailable: 'Инструменты режима резонанса недоступны.',
  },
}

const withDsh = (locale: ResonanceLocale): Record<WorkbenchKey, string> => ({ ...CANVAS_LABELS[locale], ...DSH_LABELS[locale] })

/** The texts of the canvas in DSH. */
export const LABELS: Record<ResonanceLocale, Record<WorkbenchKey, string>> = {
  en: withDsh('en'),
  zh: withDsh('zh'),
  ja: withDsh('ja'),
  de: withDsh('de'),
  es: withDsh('es'),
  fr: withDsh('fr'),
  pt: withDsh('pt'),
  ru: withDsh('ru'),
}
