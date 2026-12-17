FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir numpy==2.2.6 onnxruntime==1.22.1 gunicorn==23.0.0
RUN python -c "import urllib.request; urllib.request.urlretrieve('https://huggingface.co/Xenova/larger_clap_music_and_speech/resolve/e9fd5ac1dbf3280936a7fc3ec8a020453ff184db/onnx/audio_model_quantized.onnx','audio.onnx')" && echo '021dd4fb962b4ed20cc3a6730b09e0ccf9f9c49931047032118a3b64828513a6  audio.onnx' | sha256sum -c -
COPY --chmod=644 server.py .
USER 1000
EXPOSE 7860
CMD ["gunicorn","--bind","0.0.0.0:7860","--workers","1","--timeout","60","server:app"]
