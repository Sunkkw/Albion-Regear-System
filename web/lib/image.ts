/**
 * 上传前在浏览器里压缩截图：长边缩到 1920px，转 WebP 80%（浏览器不支持 WebP 就用 JPEG）。
 * 一张 2560×1600 的 PNG 截图大约从 5–8MB 变成 200KB 左右，名字、地图、时间都还看得清。
 * 压缩失败（解码不了等）或者压完反而更大，就照原图传；服务器 8MB 上限兜底。
 */
const MAX_EDGE = 1920;
const QUALITY = 0.8;

function toBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, type, QUALITY));
}

async function decode(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => undefined };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function compressImage(file: File): Promise<File> {
  if (!/^image\/(png|jpe?g|webp|bmp)$/i.test(file.type)) return file; // GIF 等照原样
  try {
    const image = await decode(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image.source, 0, 0, canvas.width, canvas.height);
    image.close();

    let blob = await toBlob(canvas, 'image/webp');
    // 不支持 WebP 的浏览器会给 PNG
    if (!blob || blob.type !== 'image/webp') blob = await toBlob(canvas, 'image/jpeg');
    if (!blob || blob.size >= file.size) return file;
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    const base = file.name.replace(/\.[^.]+$/, '') || 'screenshot';
    return new File([blob], `${base}.${ext}`, { type: blob.type });
  } catch {
    return file;
  }
}
