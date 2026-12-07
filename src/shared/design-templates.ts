// Shared types and multi-device frame presets for curated MIT design system templates
// (compatible with openvetta/vetta-design-templates catalog schema v1).

export type DesignTemplateKind = 'design-system' | 'reference' | 'remixable'
export type DesignTemplateVibe = 'light' | 'dark'

export interface DesignTemplateResource {
  path: string
  role?: string
  bytes?: number
  encoding?: 'text' | 'binary' | string
  content?: string
  url?: string
}

export interface DesignTemplatePalette {
  surface: string
  surfaceRaised: string
  foreground: string
  primary: string
  primaryForeground: string
  accent: string
  muted: string
  border: string
  radius: string
}

export interface DesignTemplateSummary {
  slug: string
  kind: DesignTemplateKind
  name: string
  version: string
  order: number
  category: string
  vibe: DesignTemplateVibe
  tags: string[]
  blurb: string
  tagline: { en: string; zh: string }
  license: string
  coverUrl: string | null
  palette: DesignTemplatePalette
  hasDemo: boolean
  hasTheme: boolean
  hasSpec: boolean
}

export interface DesignTemplateDetail extends DesignTemplateSummary {
  spec: string | null
  themeCss: string | null
  demoHtml: string | null
  resources: DesignTemplateResource[]
}

export interface DesignTemplateListResult {
  catalogVersion: string
  source: 'remote' | 'cache' | 'builtin'
  total: number
  categories: string[]
  templates: DesignTemplateSummary[]
}

export interface DesignDevicePreset {
  id: string
  label: string
  labelZh: string
  width: number
  height: number
}

/** Multi-device frame presets for Canvas creation (Phone, Tablet, Watch, Car Cockpit, Desktop, Slide, Poster). */
export const DESIGN_DEVICE_PRESETS: readonly DesignDevicePreset[] = [
  { id: 'desktop', label: 'Desktop', labelZh: '桌面端', width: 1440, height: 900 },
  { id: 'iphone', label: 'iPhone', labelZh: 'iPhone', width: 390, height: 844 },
  { id: 'ipad', label: 'iPad', labelZh: 'iPad', width: 1024, height: 768 },
  { id: 'watch', label: 'Watch', labelZh: '手表', width: 205, height: 251 },
  { id: 'car-cockpit', label: 'Car Cockpit', labelZh: '车机横屏', width: 1920, height: 1080 },
  { id: 'slide', label: 'Slide 16:9', labelZh: '演示文稿 16:9', width: 1280, height: 720 },
  { id: 'poster', label: 'Poster 4:5', labelZh: '海报 4:5', width: 1080, height: 1350 },
] as const
