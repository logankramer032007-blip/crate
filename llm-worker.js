// Small open-source language model (Qwen3, Apache-2.0) that runs in the visitor's browser.
// It only writes explanations from sound traits it is given; it never picks songs.
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2";

env.allowLocalModels = false;

// Qwen3-0.6B: the 1.7B build is a single 1.4 GB file that runs browsers out of memory
// even on 16 GB laptops, so the smaller model is the one that works for real visitors.
const CANDIDATES = [
  { id: "onnx-community/Qwen3-0.6B-ONNX", device: "webgpu", dtype: "q4f16" },
  { id: "onnx-community/Qwen3-0.6B-ONNX", device: "wasm", dtype: "q4" },
];

let generator = null, loaded = null;

const progress_callback = (p) => {
  if (p.status === "progress") self.postMessage({ type: "progress", loaded: p.loaded, total: p.total, file: p.file });
};

let gpuBroken = false;
async function load(hasGPU) {
  if (generator) return loaded;
  let lastErr;
  for (const c of CANDIDATES) {
    if (c.device === "webgpu" && (!hasGPU || gpuBroken)) continue;
    try {
      generator = await pipeline("text-generation", c.id, { device: c.device, dtype: c.dtype, progress_callback });
      loaded = c;
      return c;
    } catch (e) { lastErr = e; generator = null; }
  }
  throw lastErr || new Error("No language model could be loaded on this device.");
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === "generate") {
      let info = await load(data.hasGPU);
      const opts = { max_new_tokens: data.maxTokens || 700, do_sample: false, return_full_text: false };
      let out;
      try {
        out = await generator(data.messages, opts);
      } catch (e) {
        // Some graphics chips fail mid-run; fall back to the regular processor once.
        if (info.device !== "webgpu") throw e;
        gpuBroken = true;
        try { await generator.dispose?.(); } catch {}
        generator = null; loaded = null;
        info = await load(false);
        out = await generator(data.messages, opts);
      }
      let text = out?.[0]?.generated_text;
      if (Array.isArray(text)) text = text.at(-1)?.content ?? "";
      text = String(text || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
      return self.postMessage({ id, ok: true, text, model: info.id });
    }
    throw new Error("Unknown request " + type);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
