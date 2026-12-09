import { describe, expect, it } from 'vitest';
import { encodeUserCommentUTF16BE } from '../../read/user-comment';
import { automatic1111Parser } from '../automatic1111';
import { createParserContext } from '../types';

// Ported from civitai/civitai src/utils/metadata/__tests__/comfy-upload-metadata.test.ts: an
// image-saver upload carries A1111 `parameters` (which wins detection) beside its ComfyUI graph.
const ctx = createParserContext();

const GRAPH = {
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'dreamshaper_8.safetensors' } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 768, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a lighthouse at dusk', clip: ['12', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['12', 1] } },
  '10': {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: 'Krea 2\\detail_tweaker.safetensors',
      strength_model: 0.6,
      strength_clip: 1,
      model: ['4', 0],
      clip: ['4', 1],
    },
  },
  '11': {
    class_type: 'LoraLoader',
    inputs: {
      lora_name: 'styles/ink_wash.safetensors',
      strength_model: 0.9,
      strength_clip: 1,
      model: ['10', 0],
      clip: ['10', 1],
    },
  },
  '12': {
    class_type: 'LoraLoaderModelOnly',
    inputs: { lora_name: 'tagged_lora.safetensors', strength_model: 0.8, model: ['11', 0] },
  },
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: 1234,
      steps: 20,
      cfg: 7,
      sampler_name: 'euler',
      scheduler: 'normal',
      denoise: 1,
      model: ['12', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
};
const WORKFLOW = { last_node_id: 12, last_link_id: 12, nodes: [], links: [], version: 0.4 };
const HASHES = {
  model: 'aaaaaaaaaa',
  'lora:detail_tweaker': 'bbbbbbbbbb',
  'lora:ink_wash': 'cccccccccc',
  'lora:tagged_lora': 'dddddddddd',
  'lora:not_in_graph': 'eeeeeeeeee',
};
const LORA_HASHES = Object.entries(HASHES)
  .filter(([key]) => key.startsWith('lora:'))
  .map(([key, hash]) => `${key.slice('lora:'.length)}: ${hash}`)
  .join(', ');
const params = (prompt: string) =>
  `${prompt}\nNegative prompt: blurry\nSteps: 20, Sampler: Euler, CFG scale: 7, Seed: 1234, Size: 512x768, Model hash: aaaaaaaaaa, Model: dreamshaper_8, Generator: ComfyUI, Lora hashes: "${LORA_HASHES}", Hashes: ${JSON.stringify(HASHES)}`;

function parse(exif: Record<string, unknown>) {
  const state = automatic1111Parser.detect(exif, ctx);
  expect(state).not.toBeNull();
  const meta = automatic1111Parser.parse(state!, ctx);
  const weights = Object.fromEntries(
    ((meta.resources ?? []) as { name: string; weight?: number }[]).map((r) => [r.name, r.weight])
  );
  return { meta, weights };
}

// PNG: graph in `prompt`/`workflow` text chunks.
const png = (prompt: string) => ({
  parameters: params(prompt),
  prompt: JSON.stringify(GRAPH),
  workflow: JSON.stringify(WORKFLOW),
});

describe('A1111 parameters beside a ComfyUI graph: LoRA weights', () => {
  it("fills each LoRA's weight from the graph's strength_model, matched by file name", () => {
    expect(parse(png('a lighthouse at dusk')).weights).toMatchObject({
      detail_tweaker: 0.6,
      ink_wash: 0.9,
      tagged_lora: 0.8,
    });
  });

  it('leaves a LoRA the graph does not load, and the checkpoint, without a weight', () => {
    const { weights } = parse(png('a lighthouse at dusk'));
    expect(weights).toHaveProperty('not_in_graph', undefined);
    expect(weights).toHaveProperty('dreamshaper_8', undefined);
  });

  it('keeps a weight the prompt already gave in a <lora:> tag', () => {
    expect(parse(png('a lighthouse at dusk <lora:tagged_lora:0.3>')).weights).toMatchObject({
      detail_tweaker: 0.6,
      tagged_lora: 0.3,
    });
  });

  it('reads the graph from WebP EXIF tags beside an A1111 UserComment', () => {
    // As ExifReader returns them: UserComment bytes, and each ASCII tag as a one-string array.
    const { meta, weights } = parse({
      userComment: encodeUserCommentUTF16BE(params('a lighthouse at dusk')),
      Model: [`prompt:${JSON.stringify(GRAPH)}`],
      Make: [`workflow:${JSON.stringify(WORKFLOW)}`],
    });
    expect(weights).toMatchObject({ detail_tweaker: 0.6, ink_wash: 0.9, tagged_lora: 0.8 });
    expect(JSON.parse(meta.comfy as string)).toEqual({ prompt: GRAPH, workflow: WORKFLOW });
  });

  it('skips an AddNet LoRA whose name did not parse instead of throwing', () => {
    const addNet =
      ', AddNet Enabled: True, AddNet Module 1: LoRA, AddNet Model 1: not a name-hash pair';
    const { weights } = parse({
      ...png('a lighthouse at dusk'),
      parameters: params('a lighthouse at dusk') + addNet,
    });
    expect(weights).toMatchObject({ detail_tweaker: 0.6, ink_wash: 0.9, tagged_lora: 0.8 });
  });

  it('leaves plain A1111 text with no graph exactly as before', () => {
    const { meta, weights } = parse({ parameters: params('a lighthouse at dusk') });
    expect(meta.comfy).toBeUndefined();
    expect(meta.engine).toBeUndefined();
    expect(weights).toEqual({
      dreamshaper_8: undefined,
      detail_tweaker: undefined,
      ink_wash: undefined,
      tagged_lora: undefined,
      not_in_graph: undefined,
    });
  });
});
