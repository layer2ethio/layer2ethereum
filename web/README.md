# Website

Pages are written on the server by `site.mjs`, mounted by the service itself. `dist/` holds the browser scripts, built from `src/` with esbuild, three, bs58 and buffer:

```
esbuild src/scene.js src/dots.js --bundle --minify --outdir=dist --define:global=globalThis --alias:buffer=buffer/
```

`/bridge` hands transactions to wallets, so it uses the same `@solana/web3.js` 1.x as the service. Version 3 serializes asynchronously, which injected wallets do not expect. Built in place:

```
esbuild src/bridge.js --bundle --minify --outdir=dist --define:global=globalThis --alias:buffer=../node_modules/buffer/index.js
```

Fonts: Inter and Instrument Serif, SIL Open Font License 1.1.

`/settle` shares its checks with the service (`src/settlers/verify.js`, `message.js`), so its script is built in place:

```
esbuild src/settle.js --bundle --minify --target=es2022 --outfile=dist/settle.js --define:global=globalThis --inject:src/buffer.js
```

The landing page's scenes are `src/home.js`, bundled into `dist/scene.js`.
