// Runs the CLAP model off the main thread so the page stays smooth.
// Messages in:  {id, type:"load"} | {id, type:"audio", chunks:[Float32Array 480000 @48kHz]} | {id, type:"text", text}
// Messages out: {id, ok:true, embedding:Float32Array} | {id, ok:false, error} | {type:"progress", loaded, total, file}
import {
  AutoProcessor,
  AutoTokenizer,
  ClapAudioModelWithProjection,
  ClapTextModelWithProjection,
  env,
} from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2";

const MODEL = "Xenova/larger_clap_music_and_speech";
env.allowLocalModels = false;
const mobile = new URL(self.location.href).searchParams.has("mobile");
if (mobile && env.backends.onnx?.wasm) env.backends.onnx.wasm.numThreads = 1;

let processor, audioModel, tokenizer, textModel;

const progress_callback = (p) => {
  if (p.status === "progress") self.postMessage({ type: "progress", loaded: p.loaded, total: p.total, file: p.file });
};

async function loadProcessor() {
  if (!processor) {
    processor = await AutoProcessor.from_pretrained(MODEL);
    // We always pass exactly 10 s of audio, so trimming never kicks in.
    processor.feature_extractor.config.truncation = "rand_trunc";
    processor.feature_extractor.config.padding = "repeatpad";
  }
}

async function loadAudio() {
  await loadProcessor();
  if (!audioModel) {
    audioModel = await ClapAudioModelWithProjection.from_pretrained(MODEL, {
      dtype: "q8", progress_callback,
      ...(mobile ? {session_options: {enableCpuMemArena:false, enableMemPattern:false}} : {})
    });
  }
}

async function loadText() {
  if (!textModel) {
    tokenizer = await AutoTokenizer.from_pretrained(MODEL);
    textModel = await ClapTextModelWithProjection.from_pretrained(MODEL, { dtype: "q8", progress_callback, ...(mobile ? {session_options: {enableCpuMemArena:false, enableMemPattern:false}} : {}) });
  }
}

function normalize(v) {
  let s = 0;
  for (const x of v) s += x * x;
  s = Math.sqrt(s) || 1;
  return Float32Array.from(v, (x) => x / s);
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === "load") {
      await loadAudio();
      return self.postMessage({ id, ok: true });
    }
    if (type === "audio" || type === "remote") {
      const remote = type === "remote";
      if (remote) await loadProcessor();
      else await loadAudio();
      let sum = null;
      for (const chunk of data.chunks) {
        const inputs = await processor(chunk);
        let v, result;
        try {
          if (remote) {
            const res = await fetch(data.origin + "/v1/audio", {
              method: "POST", body: inputs.input_features.data, credentials: "omit",
              redirect: "error", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(20000)
            });
            if (!res.ok || Number(res.headers.get("content-length")) > 2048) throw new Error("Server unavailable");
            v = new Float32Array(await res.arrayBuffer());
            if (v.length !== 512 || !(Math.abs(Math.hypot(...v)-1) < .001)) throw new Error("Invalid fingerprint");
          } else {
            result = await audioModel(inputs);
            v = normalize(result.audio_embeds.data);
          }
        } finally {
          if (mobile || remote) {
            for (const tensor of new Set([...Object.values(inputs), ...Object.values(result || {})])) tensor?.dispose?.();
          }
        }
        sum = sum ? sum.map((x, i) => x + v[i]) : v;
      }
      return self.postMessage({ id, ok: true, embedding: normalize(sum) });
    }
    if (type === "text") {
      await loadText();
      const inputs = tokenizer([data.text], { padding: true, truncation: true });
      const { text_embeds } = await textModel(inputs);
      return self.postMessage({ id, ok: true, embedding: normalize(text_embeds.data) });
    }
    if (type === "texts") {
      // Many short descriptions at once (used for sound-trait tags).
      await loadText();
      const inputs = tokenizer(data.texts, { padding: true, truncation: true });
      const { text_embeds } = await textModel(inputs);
      const [n, d] = text_embeds.dims;
      const all = text_embeds.data;
      const list = [];
      for (let i = 0; i < n; i++) list.push(normalize(all.slice(i * d, (i + 1) * d)));
      return self.postMessage({ id, ok: true, embedding: list });
    }
    throw new Error("Unknown request " + type);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
