# Stockfish.js engine assets

These are the unmodified Stockfish.js 19.0.2 lite, single-threaded browser
engine files from the `stockfish` npm package. The JavaScript worker loads the
matching WebAssembly file from this directory.

- Upstream: https://github.com/nmrugg/stockfish.js
- Versioned source: https://github.com/nmrugg/stockfish.js/tree/v19.0.2
- Package: https://www.npmjs.com/package/stockfish/v/19.0.2
- Attribution: see `AUTHORS`
- License: GPL-3.0; see `Copying.txt`

The single-threaded build runs on GitHub Pages without cross-origin isolation
headers. Its first use downloads approximately 1.9 MB of engine assets.
