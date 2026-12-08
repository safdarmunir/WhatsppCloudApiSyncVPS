Vendored from `opus-recorder@8.0.5` (`node_modules/opus-recorder/dist/encoderWorker.min.js`).

Worker files must be served same-origin (cross-domain Workers aren't supported), so this is
copied here rather than imported through the bundler. To upgrade: bump the `opus-recorder`
dependency in `apps/web/package.json`, then re-copy
`node_modules/opus-recorder/dist/encoderWorker.min.js` over this file.

Only the encoder worker is vendored — this app only records (encodes) voice notes, it never
decodes Opus audio client-side, so `decoderWorker.min.js`/`.wasm` are intentionally omitted.
