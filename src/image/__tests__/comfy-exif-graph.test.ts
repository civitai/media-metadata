import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readMetadata } from '../index';

// A ComfyUI API graph: checkpoint -> LoRA -> two text encodes -> KSampler <- empty latent.
const PROMPT_GRAPH = {
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'dreamshaper_8.safetensors' } },
  '10': {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: 'styles/detail_tweaker.safetensors',
      strength_model: 0.6,
      strength_clip: 0.5,
      model: ['4', 0],
      clip: ['4', 1],
    },
  },
  '11': {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: 'Film_Grain.safetensors',
      strength_model: 0.35,
      strength_clip: 0.35,
      model: ['10', 0],
      clip: ['10', 1],
    },
  },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 768, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk', clip: ['11', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['11', 1] } },
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: 1234,
      steps: 20,
      cfg: 7,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 1,
      model: ['11', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
};
const WORKFLOW_GRAPH = { last_node_id: 11, last_link_id: 12, nodes: [{ id: 3 }], links: [] };
const PROMPT_JSON = JSON.stringify(PROMPT_GRAPH);
const WORKFLOW_JSON = JSON.stringify(WORKFLOW_GRAPH);

// IFD0 tag ids ComfyUI webp savers write into.
const TAG = { ImageDescription: 0x010e, Make: 0x010f, Model: 0x0110 };

/** A little-endian TIFF with one IFD0 of ASCII tags, as Pillow writes for `img.save(exif=...)`. */
function tiff(tags: [number, string][]) {
  const sorted = [...tags].sort(([a], [b]) => a - b);
  const ifdSize = 2 + sorted.length * 12 + 4;
  let dataOffset = 8 + ifdSize;
  const head = Buffer.alloc(8 + ifdSize);
  head.write('II', 0, 'latin1');
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(8, 4);
  head.writeUInt16LE(sorted.length, 8);
  const data: Buffer[] = [];
  sorted.forEach(([tag, value], i) => {
    const bytes = Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
    const entry = 10 + i * 12;
    head.writeUInt16LE(tag, entry);
    head.writeUInt16LE(2, entry + 2); // ASCII
    head.writeUInt32LE(bytes.length, entry + 4);
    if (bytes.length <= 4) bytes.copy(head, entry + 8);
    else {
      head.writeUInt32LE(dataOffset, entry + 8);
      data.push(bytes);
      dataOffset += bytes.length;
    }
  });
  return Buffer.concat([head, ...data]);
}

type Chunk = { type: string; data: Buffer };
function chunks(webp: Buffer): Chunk[] {
  const out: Chunk[] = [];
  for (let o = 12; o + 8 <= webp.length;) {
    const len = webp.readUInt32LE(o + 4);
    out.push({ type: webp.toString('latin1', o, o + 4), data: webp.subarray(o + 8, o + 8 + len) });
    o += 8 + len + (len & 1);
  }
  return out;
}
function riff(list: Chunk[]) {
  const body = Buffer.concat([
    Buffer.from('WEBP', 'latin1'),
    ...list.map(({ type, data }) => {
      const header = Buffer.alloc(8);
      header.write(type, 0, 'latin1');
      header.writeUInt32LE(data.length, 4);
      return Buffer.concat([header, data, Buffer.alloc(data.length & 1)]);
    }),
  ]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

// A real ComfyUI webp from the corpus, with its EXIF chunk swapped for the tags under test.
const BASE_WEBP = readFileSync(
  new URL('../../../fixtures/images/comfyui/webp-model-tag-22566974.webp', import.meta.url)
);
function comfyWebp(tags: [number, string][]) {
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff(tags)]);
  return new Uint8Array(
    riff(chunks(BASE_WEBP).map((c) => (c.type === 'EXIF' ? { type: 'EXIF', data: exif } : c)))
  );
}

describe('ComfyUI graph in WebP EXIF tags', () => {
  it('reads the core ComfyUI layout: prompt in Model, workflow in Make', async () => {
    const md = await readMetadata(
      comfyWebp([
        [TAG.Model, `prompt:${PROMPT_JSON}`],
        [TAG.Make, `workflow:${WORKFLOW_JSON}`],
      ])
    );
    expect(md.generator).toBe('comfyui');
    expect(md.raw.prompt).toBe('a lighthouse at dusk');
    expect(md.raw.models).toEqual(['dreamshaper_8.safetensors']);
    // The UI workflow is the half ComfyUI loads back; it was replaced by the API prompt.
    expect(JSON.parse(md.raw.comfy as string).workflow).toEqual(WORKFLOW_GRAPH);
  });

  it.each([
    ['swapped: prompt in Make, workflow in Model', [TAG.Make, TAG.Model]],
    ['prompt in ImageDescription, workflow in Make', [TAG.ImageDescription, TAG.Make]],
  ] as const)('reads a save node that writes %s', async (_, [promptTag, workflowTag]) => {
    const md = await readMetadata(
      comfyWebp([
        [promptTag, `prompt:${PROMPT_JSON}`],
        [workflowTag, `workflow:${WORKFLOW_JSON}`],
      ])
    );
    expect(md.generator).toBe('comfyui');
    expect(md.raw.prompt).toBe('a lighthouse at dusk');
    expect(md.raw.negativePrompt).toBe('blurry');
    expect(md.raw.models).toEqual(['dreamshaper_8.safetensors']);
    expect(md.raw.additionalResources).toEqual([
      { name: 'styles/detail_tweaker.safetensors', type: 'lora', strength: 0.6, strengthClip: 0.5 },
      { name: 'Film_Grain.safetensors', type: 'lora', strength: 0.35, strengthClip: 0.35 },
    ]);
    expect(JSON.parse(md.raw.comfy as string).workflow).toEqual(WORKFLOW_GRAPH);
  });

  it('decodes a graph written as UTF-8 rather than escaped ASCII', async () => {
    const graph = JSON.stringify({
      ...PROMPT_GRAPH,
      '6': {
        class_type: 'CLIPTextEncode',
        inputs: { text: '灯台 at dusk, café', clip: ['11', 1] },
      },
    });
    const md = await readMetadata(comfyWebp([[TAG.Make, `prompt:${graph}`]]));
    expect(md.raw.prompt).toBe('灯台 at dusk, café');
  });

  it('leaves a WebP with no graph tags undetected', async () => {
    const md = await readMetadata(comfyWebp([[TAG.Make, 'Canon']]));
    expect(md.generator).toBeNull();
  });
});
