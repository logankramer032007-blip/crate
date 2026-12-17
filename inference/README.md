---
title: Crate Audio
sdk: docker
app_port: 7860
---

Deploy this directory as a Docker Space on CPU or behind a trusted HTTPS reverse proxy. Use a fixed-cost host or enforce rate and request-size limits at the edge. This is a public endpoint. CORS limits browser access to CRATE_ORIGIN (default https://logankramer032007-blip.github.io) and does not authenticate callers.

In Crate open How it works → Optional analysis server and save the HTTPS origin. Clear the field to disconnect. Catalog analysis sends one 1001 × 64 little-endian float32 log-Mel spectrogram per clip. Treat it as sensitive audio data. The server keeps up to 8192 hashes and normalized vectors in memory until eviction or restart. No audio files or profiles are written by the application. Check your provider's logging practices and music rights before enabling.

The client validates the returned 512 float32 values and retries locally if unavailable. Text, personal files and ranking stay local. For local integration tests set MODEL_PATH to the checked model, set CRATE_ORIGIN to the test site and run gunicorn server:app with one synchronous worker.
