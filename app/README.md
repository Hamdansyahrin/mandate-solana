# Demo page

`index.html` — a single static page (web3.js via CDN, no build step) that
reads the Mandate and RefusalLog PDAs from devnet and renders the mandate
terms, budget usage, settled trades, and the refusal log table with explorer
links. Program/mandate addresses come from query params or the config block at
the top of the file, generated at deploy time.

Implementation lands in the 6 Dec milestone; this file is the placeholder.
