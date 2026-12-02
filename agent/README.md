# Agent (TypeScript)

The demo agent. Holds only the agent keypair named in the mandate; attempts a
scripted sequence of trades through `mandate_program::agent_trade` and reports
each outcome (settled / refused + reason) by re-reading the Mandate and
RefusalLog accounts.

Run (after `scripts/demo-setup.ts` has written `../keys/` and config):
`npm install && npm run demo`

Implementation lands in the 5 Dec milestone; this file is the placeholder.
