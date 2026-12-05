export type OutputFormat = 'image/png' | 'image/jpeg' | 'image/webp'

export function getOutputSize(size: { width: number; height: number }, scale: 2 | 4) {
  return { width: size.width * scale, height: size.height * scale }
}

export function getExportName(name: string, scale: 2 | 4, format: OutputFormat) {
  const extension = format === 'image/jpeg' ? 'jpg' : format === 'image/webp' ? 'webp' : 'png'
  return `${name.replace(/\.[^.]+$/, '')}-${scale}x.${extension}`
}
