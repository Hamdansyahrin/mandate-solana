# Demo page

`index.html` — a single static page (web3.js via CDN, no build step) that
explains Mandate, links the two program IDs and the deployer wallet to Solana
Explorer (devnet), and reads chain state live from a public devnet RPC.

Live section behaviour:

- It first checks whether the two program accounts exist on devnet. Until the
  deployer wallet is funded and the programs are deployed, it renders an
  honest "Programs not yet deployed" state and points to the local test
  evidence on the same page (the 9/9 LiteSVM checks from `../tests/`).
- Once deployed, open it with `?mandate=<mandate-address>` (or
  `?owner=<owner>&agent=<agent>`) and it renders the mandate terms, budget
  usage, and the refusal log table, decoded with the layouts from the
  programs' IDLs. It auto-refreshes every 15 seconds.

Status: page built ahead of the original 6 Dec milestone; devnet deployment
is still pending deployer funding.
