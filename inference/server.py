"""One process per model. Cache only hashes and normalized vectors in RAM."""
from collections import OrderedDict
from hashlib import sha256
import os
import numpy as np
import onnxruntime as ort

origin = os.getenv("CRATE_ORIGIN", "https://logankramer032007-blip.github.io")
options = ort.SessionOptions()
options.intra_op_num_threads = 2
model = ort.InferenceSession(os.getenv("MODEL_PATH", "audio.onnx"), options)
cache = OrderedDict()
size = 1001 * 64 * 4


def app(env, start):
    def reply(status, body=b""):
        start(status, [("Access-Control-Allow-Origin", origin),
                       ("Access-Control-Allow-Methods", "POST"),
                       ("Access-Control-Allow-Headers", "Content-Type"),
                       ("Content-Type", "application/octet-stream"),
                       ("Cache-Control", "no-store")])
        return [body]

    if env["REQUEST_METHOD"] == "GET" and env["PATH_INFO"] == "/":
        return reply("200 OK", b"Crate CLAP ready")
    if env["PATH_INFO"] != "/v1/audio" or env.get("HTTP_ORIGIN") != origin:
        return reply("403 Forbidden")
    if env["REQUEST_METHOD"] == "OPTIONS":
        return reply("204 No Content")
    if env["REQUEST_METHOD"] != "POST" or env.get("CONTENT_LENGTH") != str(size):
        return reply("400 Bad Request")
    data = env["wsgi.input"].read(size)
    if len(data) != size:
        return reply("400 Bad Request")
    key = sha256(data).digest()
    if key in cache:
        cache.move_to_end(key)
        return reply("200 OK", cache[key])
    x = np.frombuffer(data, dtype="<f4").reshape(1, 1, 1001, 64)
    if not np.isfinite(x).all() or np.max(np.abs(x)) > 500:
        return reply("400 Bad Request")
    y = model.run(["audio_embeds"], {"input_features": x})[0][0]
    length = np.linalg.norm(y)
    if not np.isfinite(length) or length == 0:
        return reply("500 Internal Server Error")
    cache[key] = (y / length).astype("<f4").tobytes()
    if len(cache) > 8192:
        cache.popitem(last=False)
    return reply("200 OK", cache[key])
