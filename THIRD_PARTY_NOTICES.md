# Third-Party Notices

The plugin and native overlay source code (`src/`, `web/*.js`, `web/index.html`, `shell/src/`) in this repository is licensed under the [MIT License](LICENSE).

## Upstream Attribution

- **MurasameCyan/ccgui-plugin-live2d-pets**: Upstream desktop Live2D companion design, 6-persona dialogue pools, Cubism 5.3 Web rendering notes, promotional preview artwork (`assets/cover.jpg`, `assets/icon.png`), and optional downloadable community model releases.

## Bundled Third-Party Web Runtimes (`web/vendor/`)

Each vendored runtime script retains its original license and notice (see `web/vendor/*.LICENSE*`):

- **Live2D Cubism Core** (`live2dcubismcore.min.js`): Live2D Proprietary Software License (Redistributable Code)
- **Live2D Cubism Framework**: Live2D Open Software License
- **PixiJS 6.5.10**, **`@pixi/unsafe-eval`**, **`pixi-live2d-display`**: MIT License

## Models

- Built-in sample models (`hiyori`, `haru`, `mao`, `mark`, `natori`) are loaded directly from jsDelivr CDN under the Live2D Sample Model Terms.
- Optional community model packs (`ds-h-v3`, `gpt-little`, `gemini-little`, `claude-little`) are not bundled in this repository or its releases; they are downloaded on demand from upstream releases and remain governed by their respective rights holders' terms.
