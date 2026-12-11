# Changelog

## 0.5.4 — 2026-12-11

**Release pipeline: npm publishing moves to GitHub Actions trusted publishing** (#15). Pushing a `vX.Y.Z` tag
now publishes with provenance and no npm token. No change to the package contents.

## 0.5.3 — 2026-12-09

**ComfyUI WebP: the graph is read from any EXIF tag** (#11). ComfyUI save nodes write each graph
into an EXIF text tag as `<key>:<json>`, and ComfyUI's own loader reads the key from the value, not
the tag. The parser only looked at Model, so a WebP whose save node used another tag read no
prompt, checkpoint or LoRAs. New `readExifGraphTags` finds `prompt:{` / `workflow:{` in any tag,
and the `workflow` tag is now read too (the stored `comfy` blob used to hold the API prompt twice).

**A1111 text beside a ComfyUI graph: unweighted LoRAs take the graph's strength** (#11). A LoRA from
`Lora hashes` with no weight takes `strength_model` from the graph loader with the same file name. A
`<lora:name:w>` weight from the text still wins.

## 0.5.2 — 2026-12-05

**ComfyUI: the workflow widget-text prompt fallback is removed** (#8). When the executed graph's
`text` was a link the parser could not resolve, the parser used to read the prompt from the
matching widget in the `workflow` graph. Since 0.5.1 skips linked widgets, that path fired on 0 of
4,916 public ComfyUI images and 0 fixtures, and a linked text input's widget value is never what
ran. Such images now read no prompt from that node. The optional `GraphScan.promptTextFallback`
field is gone from the exported type; `scanGraph` never set it. Fixture output is unchanged.

## 0.5.1 — 2026-12-05

**ComfyUI: a prompt widget converted to a linked input no longer supplies the prompt.** ComfyUI
keeps a widget's last typed value in the `workflow` graph after the widget is converted to an
input and linked to another node, and that value is not what ran. When the executed graph's `text`
was a link the parser could not resolve (an LLM, string join or loader node), the widget-text
fallback read that stale value, so the image was read with an older, unrelated prompt
(civitai/civitai#11071). The fallback now skips any widget whose workflow input is linked. Fixture
`comfyui/flux-sca-139981506` is re-blessed: its old blessed prompt was the stale widget.

## 0.5.0 — 2026-11-30

**Breaking: `extractExif` is now async** (returns `Promise<ExifData>`). ExifReader inflates
compressed PNG text chunks (zTXt, compressed iTXt) only in async mode, so a PNG whose ComfyUI
`prompt`/`workflow` or A1111 `parameters` chunk was compressed read as no metadata. Civitai's own
on-site ComfyUI generations are written this way. `readMetadata` was already async and is
unchanged for callers. civitai carried this as a pnpm patch on 0.4.0.

**ComfyUI files with embedded AIRs keep `engine: 'ComfyUI'`.** The civitai plugin labelled any
graph with `workflow.extra.airs` as `engine: 'Civitai'` and dropped its `comfy` workflow, so a
custom save node that embeds AIRs (for resource auto-detection on upload) erased the user's graph.
`'Civitai'` now also needs an on-site marker: `extraMetadata`, EXIF `Artist: ai`, or the legacy
on-site format. The AIRs still resolve to `civitaiResources`.

**A1111 text saved beside a ComfyUI graph keeps the graph.** ComfyUI image-saver nodes write an
A1111 `parameters` summary next to the `prompt`/`workflow` chunks. A1111 detection runs first, so
the file read as `automatic1111` and the graph was dropped. The A1111 reading is unchanged, and the
graph is now attached as `comfy` with `engine: 'ComfyUI'`. A chunk counts only when it is a graph:
an API `prompt` with `class_type` nodes, or a UI `workflow` with `nodes`.

## 0.3.0 — 2026-09-15

**A1111 / Forge LoRAs stopped auto-linking on upload (regression, 2026-08-31 to 2026-09-15).**
ClickUp 868m53cpr / Freshdesk 72028. A quoted details-line value was read as a nested
`name: hash` block only when it matched a SHAPE heuristic whose character class allowed
letters, digits, spaces and `.+-`. A LoRA name is whatever the creator called the file, so
`Lora hashes: "Krea2 - FACE - Licking Lips (Krea2): 4cf2eea941da"` failed on its brackets and
unquoted to a plain string; `collectResources` then iterated that string, emitting one
`lora:<n>` hash per CHARACTER. Non-Latin names failed the same way (`\w` is ASCII-only).

The heuristic reads only the START of the block, so the failure is POSITIONAL: a block is
mangled when its FIRST entry has an awkward character, and then every entry in it is lost
together — six LoRAs on one sampled image, because `Greywolf_(Monster_Rancher)_(…)` happened
to sort first. A block whose first name is plain parses fine with brackets later, which is
why impact varies per image and why a count of affected images is a floor. Checkpoints and
VAEs were never in the block, which is why this read as "LoRAs no longer recognised" rather
than as a parser failure.

- Nested hash blocks are now decided by the KEY (`Lora hashes`, `TI hashes`, `Hashes`,
  `Hypernet hashes`, `ControlNet N`, `AddNet …`), the way A1111 itself decides. The shape
  heuristic still applies to keys outside that list, so nothing else changes.
- `collectResources` parses a string-valued `Lora hashes` instead of enumerating it, so a
  block this misses in future costs the LoRAs rather than producing per-character garbage.

Verified against 40 real affected production images through the full reader: character-split
hashes went 36 → 0, 36 images recovered their real LoRA hash keys, and no non-character hash
key was lost. 16 of the 17 distinct recovered hashes resolve to a hosted model file, and
feeding the corrected hashes through the detection query attributes them to the right model
versions — including the bracketed name, which resolves to the model it is actually named
after. A pre-regression image carrying a bracketed `lora:` hash key has detected rows, so the
key shape was never the problem downstream.

Note for backfill: the mangled rows are self-repairing without the original files — the
`lora:0`, `lora:1` … keys spell out the original block in order, so it can be reassembled
and re-parsed in place.

## 0.2.0 — 2026-09-15

ComfyUI coverage: graphs built on custom nodes parsed to little or nothing, so images uploaded
to civitai showed no prompt and no resources (Freshdesk 72488 / 70088).

- **Custom samplers are recognized by shape.** A node carrying KSampler's inputs
  (`positive`/`negative`/`latent_image`/`sampler_name`) under an unrecognized class name —
  `IllustriousKSamplerPro`, `KSampler_A1111`, `ClownsharKSampler_Beta`, `Tiled KSampler` — now
  yields its prompt, seed, steps, cfg and size. A real `KSampler` still wins where both exist,
  which means a graph mixing a vendor base pass with a stock refiner reports the refiner.
  39% of a 500-image no-prompt sample had no recognized sampler at all.
- **Prompts assembled inside the graph are followed.** Primitive string nodes
  (`PrimitiveStringMultiline`, `String Literal`) expose their literal under `value`/`string`, and
  `string_a`/`string_b` concatenate chains are joined with their delimiter. Every word is in the
  executed graph; only the joining was missing. Those two widget keys are read only while the walk
  is following a string input — on a conditioning node the same key holds a mode, not a prompt.
- **Prompt text is recovered from the UI `workflow` graph** when the executed graph has only a
  link — a prompt fed from a file reader or wildcard node lives nowhere else. Taken by widget NAME
  where the frontend records one (`widgets_values_named`), otherwise from slot 0 only, and only on
  text-encode nodes. It never overrides what the executed graph carries, and never fills in for a
  value the graph resolved to empty — including through a link, and including an on-site image
  whose curated summary says the prompt was empty. Each of those is a way to fabricate a prompt
  that was never used, which is worse than reporting none.
- **More loader nodes yield their resources**: `Power Lora Loader (rgthree)` and
  `Lora Loader Stack (rgthree)` (per-row toggles honored), `Lora Loader`/`Lora Stacker (LoraManager)`
  (active rows only, including the bare-array form), `AnimaLoRARemapTagLoader` (`<lora:…>` tags),
  `LoraLoader|pysssss` / `LoraLoaderModelOnly|pysssss` and `CheckpointLoader|pysssss` /
  `CheckpointLoaderSimple|pysssss` (`{ content }` widget values), `easy fullLoader`/`a1111Loader`/
  `comfyLoader`, and `UnetLoaderGGUF`. `<lora:…>` tags are read case-insensitively, and the weight
  is split off from the right so an unexpected spelling (`+0.5`, `1e-2`) costs the weight rather
  than the whole lora. An unfilled `'None'` slot is skipped on every loader, including the plain
  `LoraLoader` (which previously emitted a resource literally named `None`).
- **A partial or hostile graph degrades instead of discarding the image.** `read.ts` falls back to
  an EMPTY metadata bag when the parser throws or the schema rejects, so any one bad node used to
  cost every field the image had. Fixed at four sites: `getNumberValue` no longer throws on a
  non-node (and coerces a numeric string rather than returning its 0 default); the shape match no
  longer uses `in` against possibly-primitive inputs; a shape-matched sampler may lack a seed or a
  reachable latent; and lora strengths are coerced centrally, since a strength widget converted to
  an input arrives as a NODE and `additionalResources[].strength` is a required number.
- **Link resolution no longer destroys widgets that are genuinely arrays.** The pre-pass rewrote
  every array-valued input into the node it pointed at; LoraManager's `loras` stack is an array of
  objects, so `prompt[{…}]` resolved to `undefined` and the whole stack vanished. Only resolvable
  links are rewritten now.
- **The prompt walk tracks the current PATH, not every node seen**, so a string subtree feeding two
  inputs of a concatenate is read both times instead of being mistaken for a cycle (8 of 800 sampled
  graphs do this, and in all 8 the shared node was a subtree rather than a leaf). A work budget
  bounds the diamond case that makes possible.
- **`width`/`height` are numbers or absent.** A size widget linked to a resolution picker resolved
  to the picker NODE, and a `z.looseObject` schema published that object as the image's width; 304
  such blobs appeared in an 800-image sample. Each axis reads its own key, so a picker carrying both
  no longer reports the width twice.

`GraphScan` gained two OPTIONAL fields (`inferredSamplerNodes`, `promptTextFallback`). Optional
deliberately: the type is exported from the package root, and making either required would break
anyone constructing one.

Verified by replaying stored production graphs through this build and through the previous one and
diffing field by field (`scripts/replay-dump.ts` + `scripts/replay-compare.ts` — diff the two RUNS,
never against the stored column, which every parser version there has ever been contributed to).
Over 800 recent ComfyUI images: **no field lost**, beyond the 304 width/height node objects replaced
by absence; gained a prompt on 81, a negative prompt on 18, at least one resource on 160, and full
sampler params on 10. The ten images whose resource list changed each gained entries and dropped
none. On a 500-image sample that had no prompt stored, 226 (45%) now parse one.

## 0.1.0 — 2026-08-31

Initial public API.

- `readMetadata` / `parseGenerationText` / `encodeMetadata` over four generator formats
  (Automatic1111, ComfyUI, SwarmUI, RuinedFooocus), PNG / JPEG / WebP read, PNG / JPEG write.
- `copyMetadata` / `embedMetadata`: resize-safe metadata preservation, including ComfyUI
  workflows on PNG and Artist/Software via PNG `eXIf` chunks.
- Plugin architecture with typed envelope namespaces (`PluginNamespaces` declaration merging);
  bundled `civitai()` plugin with `readCivitaiMetadata`, `normalizeCivitaiGeneration`, and
  `normalizeGeneration` under `@civitai/generation-metadata/civitai`.
- Behavior locked by a corpus of 91 real images with blessed expectations, round-trip and
  format-chain tests.
