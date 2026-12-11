const sharp = require('sharp');
const { createHash } = require('node:crypto');

const MAX_IMAGE_SIDE = 4096;
const MAX_INPUT_PIXELS = 64 * 1024 * 1024;

// 仅生成评分请求中的临时副本，不写回文件、产物记录或原图地址。
async function prepareScoringImage(body, { signal } = {}) {
  signal?.throwIfAborted();
  const options = { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' };
  try {
    const metadata = await sharp(body, options).metadata();
    const width = metadata.width; const height = metadata.pageHeight || metadata.height;
    if (!width || !height) throw Error('Invalid image dimensions');
    if (width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE) return null;
    const animated = (metadata.pages || 1) > 1;
    let pipeline = sharp(body, { ...options, animated });
    if (!animated) pipeline = pipeline.rotate(); // 按 EXIF 方向展示，随后等比缩放。
    pipeline = pipeline.resize({ width: MAX_IMAGE_SIDE, height: MAX_IMAGE_SIDE, fit: 'inside', withoutEnlargement: true }).timeout({ seconds: 15 });
    const format = animated ? metadata.format === 'webp' ? 'webp' : 'gif' : 'png';
    pipeline = format === 'webp' ? pipeline.webp({ lossless: true }) : format === 'gif' ? pipeline.gif() : pipeline.png();
    const stop = () => pipeline.destroy();
    signal?.addEventListener('abort', stop, { once: true });
    let data;
    try { signal?.throwIfAborted(); data = await pipeline.toBuffer(); }
    finally { signal?.removeEventListener('abort', stop); }
    signal?.throwIfAborted();
    const result = await sharp(data, options).metadata();
    const resizedHeight = result.pageHeight || result.height;
    if (!result.width || !resizedHeight || result.width > MAX_IMAGE_SIDE || resizedHeight > MAX_IMAGE_SIDE) throw Error('Invalid preview dimensions');
    return { dataUrl: `data:image/${format};base64,${data.toString('base64')}`, bytes: data.length,
      preview: { originalWidth: width, originalHeight: height, width: result.width, height: resizedHeight,
        ...(animated ? { frames: metadata.pages } : {}), sha256: createHash('sha256').update(data).digest('hex') } };
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Object.assign(new Error('评分图片解析或缩放失败，原图已保留'), { code: 'IMAGE_PREPARATION_FAILED' });
  }
}

module.exports = { prepareScoringImage, MAX_IMAGE_SIDE };
