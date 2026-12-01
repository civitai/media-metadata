import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readMetadata } from '../read';

const PROMPT_GRAPH = {
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'dreamshaper_8.safetensors' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 768, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk', clip: ['4', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: 1234,
      steps: 20,
      cfg: 7,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 1,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
};
const A1111_PARAMS =
  'a lighthouse at dusk\nNegative prompt: blurry\nSteps: 20, Sampler: Euler, CFG scale: 7, Seed: 1234, Size: 512x768';

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Uint8Array) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Uint8Array) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
const NUL = Buffer.from([0]);

function compressedText(kind: 'zTXt' | 'iTXt', key: string, value: string) {
  const text = deflateSync(Buffer.from(value, 'utf8'));
  if (kind === 'zTXt') return chunk('zTXt', Buffer.concat([Buffer.from(key), NUL, NUL, text]));
  // keyword\0 compressionFlag compressionMethod languageTag\0 translatedKeyword\0 text
  return chunk('iTXt', Buffer.concat([Buffer.from(key), NUL, Buffer.from([1, 0]), NUL, NUL, text]));
}

function png(texts: Buffer[]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      ...texts,
      chunk('IDAT', deflateSync(Buffer.from([0, 255, 255, 255]))),
      chunk('IEND', new Uint8Array()),
    ])
  );
}

describe('readMetadata - compressed PNG text chunks', () => {
  it.each(['zTXt', 'iTXt'] as const)(
    'reads a ComfyUI prompt from a compressed %s chunk',
    async (kind) => {
      const md = await readMetadata(
        png([compressedText(kind, 'prompt', JSON.stringify(PROMPT_GRAPH))])
      );
      expect(md.generator).toBe('comfyui');
      expect(md.raw.prompt).toBe('a lighthouse at dusk');
    }
  );

  it.each(['zTXt', 'iTXt'] as const)(
    'reads A1111 parameters from a compressed %s chunk',
    async (kind) => {
      const md = await readMetadata(png([compressedText(kind, 'parameters', A1111_PARAMS)]));
      expect(md.generator).toBe('automatic1111');
      expect(md.raw.prompt).toBe('a lighthouse at dusk');
    }
  );
});
