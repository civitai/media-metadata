import type { GenerationMetadata } from '../../shared/schema';
import type { ExifData } from '../../shared/types';
import { decodeUserComment } from '../read/user-comment';
import { cleanBadJson, createNameResolver, readExifGraphTags, scanGraph } from './comfyui/graph';
import type { ComfyNode } from './comfyui/graph';
import {
  normalizeGenerationDetails,
  parseDetailsLine,
  quoteInfotextValue,
  toA1111Key,
  toUnifiedKey,
} from './a1111-text';
import type { MetadataParser, ParserContext } from './types';

export { normalizeGenerationDetails } from './a1111-text';

type SDResource = {
  type: string;
  name: string;
  weight?: number;
  hash?: string;
};

export type Automatic1111State = {
  generationDetails: string;
  /** Raw JSON of a ComfyUI graph saved beside the A1111 text. */
  comfy?: { prompt?: string; workflow?: string };
};

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(cleanBadJson(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * ComfyUI image-saver nodes write an A1111 `parameters` summary (which wins detection) beside the
 * graph. Keep the graph only when it is one: some savers write `prompt` as `{"positive": ...}`.
 */
function detectEmbeddedComfy(exif: Readonly<ExifData>): Automatic1111State['comfy'] {
  const exifTags = readExifGraphTags(exif);
  const promptText = typeof exif.prompt === 'string' ? exif.prompt : exifTags.prompt;
  const workflowText = typeof exif.workflow === 'string' ? exif.workflow : exifTags.workflow;
  const prompt = parseJsonObject(promptText);
  const isApiGraph =
    !!prompt &&
    Object.values(prompt).some(
      (node) => !!node && typeof node === 'object' && 'class_type' in node
    );
  const isUiWorkflow = Array.isArray(parseJsonObject(workflowText)?.nodes);
  if (!isApiGraph && !isUiWorkflow) return undefined;
  return {
    prompt: isApiGraph ? promptText : undefined,
    workflow: isUiWorkflow ? workflowText : undefined,
  };
}

const LORA_TYPES = new Set(['lora', 'lycoris', 'locon', 'dora']);
const loraKey = (name: string) =>
  name
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(safetensors|ckpt|pt|bin)$/i, '')
    .toLowerCase();

/**
 * `Lora hashes` carry no weight, so a LoRA the text left unweighted takes the strength of the
 * graph's loader for the same file. A `<lora:name:w>` weight from the text wins.
 */
function fillLoraWeightsFromGraph(resources: SDResource[], promptJson: string) {
  const unweighted = resources.filter((r) => r.weight == null && r.name && LORA_TYPES.has(r.type));
  if (!unweighted.length) return;
  let graph: Record<string, ComfyNode>;
  try {
    graph = JSON.parse(cleanBadJson(promptJson)) as Record<string, ComfyNode>;
  } catch {
    return;
  }
  const strengths = new Map<string, number>();
  for (const lora of scanGraph(graph, createNameResolver(graph)).additionalResources)
    if (Number.isFinite(lora.strength)) strengths.set(loraKey(lora.name), lora.strength);
  for (const resource of unweighted) {
    const weight = strengths.get(loraKey(resource.name));
    if (weight != null) resource.weight = weight;
  }
}

/** Same stringified shape the ComfyUI parser stores, minus the half that isn't a graph. */
function stringifyComfy({ prompt, workflow }: NonNullable<Automatic1111State['comfy']>): string {
  const parts: string[] = [];
  if (prompt) parts.push(`"prompt": ${prompt}`);
  if (workflow) parts.push(`"workflow": ${workflow}`);
  return `{${parts.join(', ')}}`;
}

/** Extension output that breaks details parsing — everything after these is dropped. */
const BAD_EXTENSION_KEYS = ['Resources: ', 'Hashed prompt: ', 'Hashed Negative prompt: '];
const TEMPLATE_KEYS = ['Template: ', 'Negative Template: '] as const;
const EXTRA_NETS_REGEX = /<(lora|hypernet):([a-zA-Z0-9_.-]+):([0-9.]+)>/g;
const NAME_HASH_REGEX = /([a-zA-Z0-9_.]+)\(([a-zA-Z0-9]+)\)/;

/** Drop `Template:`/`Negative Template:` sections (prompt copies A1111 appends). */
function stripTemplateLines(lines: string[]): void {
  for (const key of TEMPLATE_KEYS) {
    const start = lines.findIndex((line) => line.startsWith(key));
    if (start === -1) continue;
    lines.splice(start, 1);

    // a template continues over following lines until the next `Key: ` line
    while (start < lines.length && !/[\w\s]+: /.test(lines[start])) {
      lines.splice(start, 1);
    }
  }
}

/**
 * Pull the `Steps: ...` details line out of `lines` and pre-clean it.
 * Quirk kept from the original implementation: the trailing-comma strip happens
 * BEFORE the indexOf lookup, so a details line that actually ends in a comma is
 * looked up by its stripped text, misses, and splice(-1) removes the LAST line
 * instead — which is almost always the details line anyway. Fixing the lookup
 * would change behavior on inputs where it isn't; parity wins.
 */
function takeDetailsLine(lines: string[]): string | undefined {
  let detailsLine = lines.find((line) => line.startsWith('Steps: '))?.replace(/,\s*$/, '');
  if (detailsLine) lines.splice(lines.indexOf(detailsLine), 1);
  for (const key of BAD_EXTENSION_KEYS) {
    if (!detailsLine?.includes(key)) continue;
    detailsLine = detailsLine.split(key)[0];
  }
  return detailsLine;
}

/** Remaining `Key: value` pairs → metadata, minus internal keys. */
function applyDetailEntries(
  detailsLine: string | undefined,
  metadata: GenerationMetadata,
  ctx: ParserContext
): void {
  for (const [k, v] of Object.entries(parseDetailsLine(detailsLine))) {
    const key = toUnifiedKey(k);
    if (ctx.a1111ExcludedKeys.includes(key)) continue;
    metadata[key] = v;
  }
}

/** Everything left in `lines` is prompt text, split on the Negative prompt marker. */
function applyPrompts(lines: string[], metadata: GenerationMetadata): void {
  const [prompt, ...negativePrompt] = lines
    .join('\n')
    .split('Negative prompt:')
    .map((x) => x.trim());
  metadata.prompt = prompt;
  metadata.negativePrompt = negativePrompt.join(' ').trim();
}

/**
 * Build the resources list from the prompt's extra-network tags plus the
 * extension detail keys (Lora hashes, Model/Refiner hash, Hypernet, AddNet),
 * consuming the detail keys that only exist to carry resource info.
 */
function collectResources(metadata: GenerationMetadata): SDResource[] {
  const prompt = metadata.prompt as string;
  const resources: SDResource[] = [...prompt.matchAll(EXTRA_NETS_REGEX)].map(
    ([, type, name, weight]) => ({ type, name, weight: parseFloat(weight) })
  );

  if (metadata['Lora hashes']) {
    if (!metadata.hashes) metadata.hashes = {};
    // A string here is a block the details-line parser failed to split. Iterating one
    // costs every LoRA on the image AND writes a `lora:<n>` hash per CHARACTER, which
    // is what shipped for two weeks; parse it rather than enumerate it.
    const loraHashes =
      typeof metadata['Lora hashes'] === 'string'
        ? parseDetailsLine(metadata['Lora hashes'])
        : (metadata['Lora hashes'] as Record<string, string>);
    for (const [name, hash] of Object.entries(loraHashes)) {
      metadata.hashes[`lora:${name}`] = hash;
      const resource = resources.find((r) => r.name === name);
      if (resource) resource.hash = hash;
      else resources.push({ type: 'lora', name, hash });
    }
    delete metadata['Lora hashes'];
  }

  if (metadata['VAE hash']) {
    if (!metadata.hashes) metadata.hashes = {};
    metadata.hashes['vae'] = metadata['VAE hash'] as string;
    delete metadata['VAE hash'];
  }

  if (metadata['Model'] && metadata['Model hash']) {
    if (!metadata.hashes) metadata.hashes = {};
    if (!metadata.hashes['model']) metadata.hashes['model'] = metadata['Model hash'] as string;
    resources.push({
      type: 'model',
      name: metadata['Model'] as string,
      hash: metadata['Model hash'] as string,
    });
  }

  if (metadata['Refiner'] && metadata['Refiner hash']) {
    if (!metadata.hashes) metadata.hashes = {};
    if (!metadata.hashes['refiner'])
      metadata.hashes['refiner'] = metadata['Refiner hash'] as string;
    resources.push({
      type: 'model',
      name: (metadata['Refiner'] as string).replace(/\.[^/.]+$/, ''),
      hash: metadata['Refiner hash'] as string,
    });
  }

  if (metadata['Hypernet'] && metadata['Hypernet strength'])
    resources.push({
      type: 'hypernet',
      name: metadata['Hypernet'] as string,
      weight: parseFloat(metadata['Hypernet strength'] as string),
    });

  if (metadata['AddNet Enabled'] === 'True') {
    for (let i = 1; metadata[`AddNet Model ${i}`]; i++) {
      const [, name, hash] = (metadata[`AddNet Model ${i}`] as string).match(NAME_HASH_REGEX) ?? [];
      // The extension writes `AddNet Weight A ${i}` (unet) / `B ${i}` (text encoder).
      // A NaN weight here used to fail schema validation and throw away the ENTIRE
      // metadata object, so a missing key must yield no weight, never NaN.
      const weight = parseFloat(
        (metadata[`AddNet Weight A ${i}`] ?? metadata[`AddNet Weight ${i}`]) as string
      );
      resources.push({
        type: (metadata[`AddNet Module ${i}`] as string).toLowerCase(),
        name,
        hash,
        weight: Number.isFinite(weight) ? weight : undefined,
      });
    }
  }

  return resources;
}

/** `Size: 512x768` → width/height. */
function applyDimensions(metadata: GenerationMetadata): void {
  if (!metadata['Size'] || typeof metadata['Size'] !== 'string') return;
  const [w, h] = (metadata['Size'] as string).split('x').map(Number);
  if (w && h) {
    metadata.width = w;
    metadata.height = h;
  }
  delete metadata['Size'];
}

export const automatic1111Parser: MetadataParser<Automatic1111State> = {
  generator: 'automatic1111',
  detect(exif) {
    let generationDetails: string | null = null;
    if (typeof exif.parameters === 'string') {
      generationDetails = exif.parameters;
    } else if (exif.userComment instanceof Uint8Array) {
      generationDetails = decodeUserComment(exif.userComment);
    }

    if (generationDetails?.includes('Steps: ')) {
      const comfy = detectEmbeddedComfy(exif);
      return { generationDetails: normalizeGenerationDetails(generationDetails), comfy };
    }

    return null;
  },
  parse(state, ctx) {
    const metadata: GenerationMetadata = {};
    if (!state.generationDetails) return metadata;

    const lines = normalizeGenerationDetails(state.generationDetails)
      .split('\n')
      .filter((line) => line.trim() !== '');
    stripTemplateLines(lines);

    let detailsLine = takeDetailsLine(lines);
    if (detailsLine) {
      for (const extract of ctx.a1111DetailExtractors) {
        detailsLine = extract(detailsLine, metadata, ctx);
      }
    }
    applyDetailEntries(detailsLine, metadata, ctx);

    applyPrompts(lines, metadata);
    const resources = collectResources(metadata);
    applyDimensions(metadata);
    metadata.resources = resources as GenerationMetadata['resources'];

    if (state.comfy) {
      if (state.comfy.prompt) fillLoraWeightsFromGraph(resources, state.comfy.prompt);
      metadata.engine = 'ComfyUI';
      metadata.comfy = stringifyComfy(state.comfy);
    }

    return metadata;
  },
  encode(meta: GenerationMetadata, ctx: ParserContext) {
    const { prompt, negativePrompt, resources: _resources, steps, ...other } = meta;
    const lines = [prompt];
    if (negativePrompt) lines.push(`Negative prompt: ${negativePrompt}`);
    const fineDetails = [];
    if (steps) fineDetails.push(`Steps: ${steps}`);
    for (const [k, v] of Object.entries(other)) {
      if (v == null || typeof v === 'object') continue;
      const key = toA1111Key(k);
      if (ctx.a1111ExcludedKeys.includes(key)) continue;
      fineDetails.push(`${key}: ${quoteInfotextValue(String(v))}`);
    }
    if (fineDetails.length > 0) lines.push(fineDetails.join(', '));

    return lines.join('\n');
  },
};

/** Parse A1111 text that didn't come from a file (e.g. pasted parameters). */
export function parseAutomatic1111Text(text: string, ctx: ParserContext): GenerationMetadata {
  return automatic1111Parser.parse({ generationDetails: text }, ctx);
}
