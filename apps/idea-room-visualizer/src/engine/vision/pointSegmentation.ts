import * as ort from 'onnxruntime-web/webgpu';

const encoderSize = 512;
const promptSize = 1024;
const mean = [123.675, 116.28, 103.53];
const deviation = [58.395, 57.12, 57.375];
type Point = { x: number; y: number };

function fit(w: number, h: number, size: number) {
  const scale = size / Math.max(w, h);
  return [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
}

export async function encodePoints(image: ImageBitmap, encoder: ort.InferenceSession) {
  const [w, h] = fit(image.width, image.height, encoderSize);
  const canvas = new OffscreenCanvas(w, h);
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(image, 0, 0, w, h);
  const { data } = context.getImageData(0, 0, w, h);
  const plane = encoderSize * encoderSize;
  const values = new Float32Array(3 * plane);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let c = 0; c < 3; c++) {
        values[c * plane + y * encoderSize + x] = (data[(y * w + x) * 4 + c] - mean[c]) / deviation[c];
      }
    }
  }
  const input = new ort.Tensor('float32', values, [1, 3, encoderSize, encoderSize]);
  try {
    const result = await encoder.run({ input_image: input });
    return result.image_embeddings;
  } finally {
    input.dispose();
  }
}

export async function decodePoints(decoder: ort.InferenceSession, embedding: ort.Tensor,
  points: Point[], w: number, h: number) {
  const [promptW, promptH] = fit(w, h, promptSize);
  const coords = new Float32Array((points.length + 1) * 2);
  const labels = new Float32Array(points.length + 1).fill(1);
  labels[points.length] = -1;
  points.forEach(({ x, y }, i) => {
    coords[i * 2] = Math.max(0, Math.min(promptW - .5, x * promptW));
    coords[i * 2 + 1] = Math.max(0, Math.min(promptH - .5, y * promptH));
  });
  const pointCoords = new ort.Tensor('float32', coords, [1, points.length + 1, 2]);
  const pointLabels = new ort.Tensor('float32', labels, [1, points.length + 1]);
  try {
    const result = await decoder.run({ image_embeddings: embedding, point_coords: pointCoords, point_labels: pointLabels });
    try {
      const masks = result[decoder.outputNames[0]];
      const score = Number(result[decoder.outputNames[1]].data[0]);
      const mw = masks.dims.at(-1)!, mh = masks.dims.at(-2)!;
      const data = masks.data as Float32Array;
      const mask = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        const sy = Math.max(0, (y + .5) * promptH / h * mh / promptSize - .5);
        const y0 = Math.floor(sy), y1 = Math.min(y0 + 1, mh - 1), fy = sy - y0;
        for (let x = 0; x < w; x++) {
          const sx = Math.max(0, (x + .5) * promptW / w * mw / promptSize - .5);
          const x0 = Math.floor(sx), x1 = Math.min(x0 + 1, mw - 1), fx = sx - x0;
          const a = data[y0 * mw + x0] * (1 - fx) + data[y0 * mw + x1] * fx;
          const b = data[y1 * mw + x0] * (1 - fx) + data[y1 * mw + x1] * fx;
          if (a * (1 - fy) + b * fy > 0) mask[y * w + x] = 255;
        }
      }
      return { mask, score };
    } finally {
      Object.values(result).forEach(tensor => tensor.dispose());
    }
  } finally {
    pointCoords.dispose();
    pointLabels.dispose();
  }
}
