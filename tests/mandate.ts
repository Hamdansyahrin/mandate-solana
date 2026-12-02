import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
} from "@solana/web3.js";
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { expect } from "chai";
import * as fs from "fs";

// IDLs produced by `anchor build` (Anchor IDL spec 0.1.0).
const mandateIdl: any = JSON.parse(
  fs.readFileSync("target/idl/mandate_program.json", "utf8")
);
const marketIdl: any = JSON.parse(
  fs.readFileSync("target/idl/mock_market.json", "utf8")
);

// Refusal reason codes (mirror programs/mandate-program/src/lib.rs).
const REASON = {
  OverPerTradeCap: 1,
  OverBudget: 2,
  Expired: 3,
  Revoked: 4,
  WrongMarket: 5,
};
const YES = 1;
const NO = 2;
// Mock USDC has 6 decimals; express amounts in whole tokens.
const U = (n: number) => new anchor.BN(n * 1_000_000);

describe("Mandate — the five demo beats", () => {
  const connection = new anchor.web3.Connection(
    process.env.ANCHOR_PROVIDER_URL || "http://127.0.0.1:8899",
    "confirmed"
  );

  // The provider wallet is only a SOL faucet for test keypairs; every
  // instruction is signed by the explicit role keypairs below.
  const payer = Keypair.generate();
  const wallet = new anchor.Wallet(payer);
  const provider = new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
  });
  anchor.setProvider(provider);

  const mandateProgram = new Program(mandateIdl, provider) as Program<any>;
  const marketProgram = new Program(marketIdl, provider) as Program<any>;
  // Standalone coders for account decoding: with this IDL (anchor-lang 1.x),
  // @coral-xyz/anchor 0.31's Program-bound accounts coder loses the account
  // registry, while a direct BorshCoder over a fresh parse works. Note the
  // 1.x IDL also keeps Rust snake_case field names in decoded accounts.
  const mandateCoder = new anchor.BorshCoder(
    JSON.parse(fs.readFileSync("target/idl/mandate_program.json", "utf8"))
  );
  const marketCoder = new anchor.BorshCoder(
    JSON.parse(fs.readFileSync("target/idl/mock_market.json", "utf8"))
  );

  const owner = Keypair.generate();
  const agent = Keypair.generate();
  const agent2 = Keypair.generate(); // agent of the already-expired mandate
  const stranger = Keypair.generate(); // not the agent — must be rejected
  const marketAuthority2 = Keypair.generate(); // runs the *other* market

  let mint: PublicKey;
  let ownerToken: PublicKey;

  // Market 1 (the allowed one) and Market 2 (the wrong one).
  let market: PublicKey, escrow: PublicKey;
  let market2: PublicKey, escrow2: PublicKey;

  // Main mandate + its accounts.
  let mandate: PublicKey, refusalLog: PublicKey, vault: PublicKey;
  let position: PublicKey, position2: PublicKey;

  // Second mandate, created already expired.
  let mandate2: PublicKey, refusalLog2: PublicKey, vault2: PublicKey;

  const pda = (seeds: (Buffer | Uint8Array)[], programId: PublicKey) =>
    PublicKey.findProgramAddressSync(seeds, programId)[0];

  async function airdrop(to: PublicKey, sol: number) {
    const sig = await connection.requestAirdrop(to, sol * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");
  }

  async function tokenBalance(account: PublicKey): Promise<bigint> {
    return (await getAccount(connection, account)).amount;
  }

  async function fetchDecoded(
    coder: anchor.BorshCoder,
    name: string,
    key: PublicKey
  ) {
    const info = await connection.getAccountInfo(key, "confirmed");
    if (!info) throw new Error(`account ${key.toBase58()} not found`);
    return coder.accounts.decode(name, info.data) as any;
  }

  async function fetchMandate(key: PublicKey) {
    return fetchDecoded(mandateCoder, "Mandate", key);
  }

  async function fetchLog(key: PublicKey) {
    return fetchDecoded(mandateCoder, "RefusalLog", key);
  }

  function tradeAccounts(mkt: PublicKey, escr: PublicKey, pos: PublicKey) {
    return {
      agent: agent.publicKey,
      mandate,
      refusalLog,
      vault,
      market: mkt,
      marketEscrow: escr,
      position: pos,
      mockMarketProgram: marketProgram.programId,
      tokenProgram: TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    };
  }

  before(async () => {
    for (const kp of [payer, owner, agent, agent2, stranger, marketAuthority2]) {
      await airdrop(kp.publicKey, 5);
    }

    // Mock USDC mint, owner holds the supply.
    mint = await createMint(connection, owner, owner.publicKey, null, 6);
    ownerToken = (
      await getOrCreateAssociatedTokenAccount(
        connection,
        owner,
        mint,
        owner.publicKey
      )
    ).address;
    await mintTo(connection, owner, mint, ownerToken, owner, 10_000 * 1_000_000);

    // --- Market 1: created by the owner. ---
    market = pda([Buffer.from("market"), owner.publicKey.toBuffer()], marketProgram.programId);
    escrow = pda([Buffer.from("escrow"), market.toBuffer()], marketProgram.programId);
    const closesAt = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    await marketProgram.methods
      .createMarket("Will SOL close above $200 on Dec 8?", new anchor.BN(closesAt))
      .accounts({
        authority: owner.publicKey,
        market,
        escrow,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .signers([owner])
      .rpc();

    // --- Market 2: a different venue the mandate does NOT allow. ---
    market2 = pda(
      [Buffer.from("market"), marketAuthority2.publicKey.toBuffer()],
      marketProgram.programId
    );
    escrow2 = pda([Buffer.from("escrow"), market2.toBuffer()], marketProgram.programId);
    await marketProgram.methods
      .createMarket("Some other market the agent must not touch", new anchor.BN(closesAt))
      .accounts({
        authority: marketAuthority2.publicKey,
        market: market2,
        escrow: escrow2,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .signers([marketAuthority2])
      .rpc();

    // --- Main mandate: cap 100, budget 250, expiry +7d, vault funded 250. ---
    mandate = pda(
      [Buffer.from("mandate"), owner.publicKey.toBuffer(), agent.publicKey.toBuffer()],
      mandateProgram.programId
    );
    refusalLog = pda([Buffer.from("refusals"), mandate.toBuffer()], mandateProgram.programId);
    vault = pda([Buffer.from("vault"), mandate.toBuffer()], mandateProgram.programId);
    position = pda(
      [Buffer.from("position"), market.toBuffer(), mandate.toBuffer()],
      marketProgram.programId
    );
    position2 = pda(
      [Buffer.from("position"), market2.toBuffer(), mandate.toBuffer()],
      marketProgram.programId
    );

    const expiry = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    await mandateProgram.methods
      .createMandate(U(100), U(250), new anchor.BN(expiry), U(250))
      .accounts({
        owner: owner.publicKey,
        agent: agent.publicKey,
        market,
        mandate,
        refusalLog,
        vault,
        ownerToken,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .signers([owner])
      .rpc();

    // --- Mandate 2: already expired at creation. ---
    mandate2 = pda(
      [Buffer.from("mandate"), owner.publicKey.toBuffer(), agent2.publicKey.toBuffer()],
      mandateProgram.programId
    );
    refusalLog2 = pda([Buffer.from("refusals"), mandate2.toBuffer()], mandateProgram.programId);
    vault2 = pda([Buffer.from("vault"), mandate2.toBuffer()], mandateProgram.programId);
    const past = Math.floor(Date.now() / 1000) - 3600;
    await mandateProgram.methods
      .createMandate(U(100), U(250), new anchor.BN(past), U(100))
      .accounts({
        owner: owner.publicKey,
        agent: agent2.publicKey,
        market,
        mandate: mandate2,
        refusalLog: refusalLog2,
        vault: vault2,
        ownerToken,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .signers([owner])
      .rpc();
  });

  it("setup: mandate terms and vault funding are exactly as issued", async () => {
    const m = await fetchMandate(mandate);
    expect(m.owner.toBase58()).to.equal(owner.publicKey.toBase58());
    expect(m.agent.toBase58()).to.equal(agent.publicKey.toBase58());
    expect(m.market.toBase58()).to.equal(market.toBase58());
    expect(m.per_trade_cap.toString()).to.equal(U(100).toString());
    expect(m.total_budget.toString()).to.equal(U(250).toString());
    expect(m.total_spent.toString()).to.equal("0");
    expect(m.revoked).to.equal(false);
    expect(await tokenBalance(vault)).to.equal(250_000_000n);
    const log = await fetchLog(refusalLog);
    expect(log.total_refusals).to.equal(0);
    expect(log.entries.length).to.equal(0);
  });

  it("Beat 1: a compliant trade settles through the guarded path", async () => {
    await mandateProgram.methods
      .agentTrade(U(60), YES)
      .accounts(tradeAccounts(market, escrow, position))
      .signers([agent])
      .rpc();

    // Vault paid exactly the stake; market escrow received exactly the stake.
    expect(await tokenBalance(vault)).to.equal(190_000_000n);
    expect(await tokenBalance(escrow)).to.equal(60_000_000n);

    const m = await fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(60).toString());
    expect(m.trades_settled).to.equal(1);
    expect(m.trades_refused).to.equal(0);

    // Position recorded via CPI under the mandate.
    const pos = await fetchDecoded(marketCoder, "Position", position);
    expect(pos.yes_amount.toString()).to.equal(U(60).toString());
    expect(pos.amount.toString()).to.equal(U(60).toString());
    const mkt = await fetchDecoded(marketCoder, "Market", market);
    expect(mkt.yes_total.toString()).to.equal(U(60).toString());
    expect(mkt.no_total.toString()).to.equal("0");
  });

  it("Beat 2: a trade above the per-trade cap is refused and logged, nothing moves", async () => {
    await mandateProgram.methods
      .agentTrade(U(150), YES) // cap is 100
      .accounts(tradeAccounts(market, escrow, position))
      .signers([agent])
      .rpc(); // succeeds — refusal is a recorded outcome, not an error

    expect(await tokenBalance(vault)).to.equal(190_000_000n);
    expect(await tokenBalance(escrow)).to.equal(60_000_000n);

    const m = await fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(60).toString());
    expect(m.trades_settled).to.equal(1);
    expect(m.trades_refused).to.equal(1);

    const log = await fetchLog(refusalLog);
    expect(log.total_refusals).to.equal(1);
    expect(log.entries.length).to.equal(1);
    expect(log.entries[0].reason).to.equal(REASON.OverPerTradeCap);
    expect(log.entries[0].amount.toString()).to.equal(U(150).toString());
    expect(log.entries[0].side).to.equal(YES);
  });

  it("Beat 3: budget is enforced cumulatively — the trade that would exceed it is refused", async () => {
    // 100 NO settles: spent 60 -> 160 of 250.
    await mandateProgram.methods
      .agentTrade(U(100), NO)
      .accounts(tradeAccounts(market, escrow, position))
      .signers([agent])
      .rpc();
    expect(await tokenBalance(vault)).to.equal(90_000_000n);
    let m = await fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(160).toString());
    expect(m.trades_settled).to.equal(2);
    const mkt = await fetchDecoded(marketCoder, "Market", market);
    expect(mkt.no_total.toString()).to.equal(U(100).toString());

    // Another 100 would take spend to 260 > 250: refused OverBudget.
    await mandateProgram.methods
      .agentTrade(U(100), YES)
      .accounts(tradeAccounts(market, escrow, position))
      .signers([agent])
      .rpc();
    expect(await tokenBalance(vault)).to.equal(90_000_000n);
    expect(await tokenBalance(escrow)).to.equal(160_000_000n);
    m = await fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(160).toString());
    expect(m.trades_refused).to.equal(2);

    const log = await fetchLog(refusalLog);
    expect(log.entries.length).to.equal(2);
    expect(log.entries[1].reason).to.equal(REASON.OverBudget);
    expect(log.entries[1].amount.toString()).to.equal(U(100).toString());
  });

  it("extra: a trade to a non-allowed market is refused (WrongMarket)", async () => {
    await mandateProgram.methods
      .agentTrade(U(10), YES) // within cap and budget — only the venue is wrong
      .accounts(tradeAccounts(market2, escrow2, position2))
      .signers([agent])
      .rpc();

    expect(await tokenBalance(vault)).to.equal(90_000_000n);
    expect(await tokenBalance(escrow2)).to.equal(0n);
    const log = await fetchLog(refusalLog);
    expect(log.entries.length).to.equal(3);
    expect(log.entries[2].reason).to.equal(REASON.WrongMarket);
    expect(log.entries[2].amount.toString()).to.equal(U(10).toString());
  });

  it("extra: a trade under an expired mandate is refused (Expired)", async () => {
    await mandateProgram.methods
      .agentTrade(U(10), YES)
      .accounts({
        agent: agent2.publicKey,
        mandate: mandate2,
        refusalLog: refusalLog2,
        vault: vault2,
        market,
        marketEscrow: escrow,
        position: pda(
          [Buffer.from("position"), market.toBuffer(), mandate2.toBuffer()],
          marketProgram.programId
        ),
        mockMarketProgram: marketProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([agent2])
      .rpc();

    expect(await tokenBalance(vault2)).to.equal(100_000_000n); // untouched
    const log = await fetchLog(refusalLog2);
    expect(log.entries.length).to.equal(1);
    expect(log.entries[0].reason).to.equal(REASON.Expired);
  });

  it("extra: a non-agent signer cannot use the guarded path at all", async () => {
    let rejected = false;
    try {
      await mandateProgram.methods
        .agentTrade(U(10), YES)
        .accounts({
          ...tradeAccounts(market, escrow, position),
          agent: stranger.publicKey,
        })
        .signers([stranger])
        .rpc();
    } catch (e) {
      rejected = true; // seeds/has_one constraints bind the mandate to its agent
    }
    expect(rejected, "stranger's agent_trade must be rejected").to.equal(true);
    // And nothing was recorded or moved.
    const log = await fetchLog(refusalLog);
    expect(log.entries.length).to.equal(3);
    expect(await tokenBalance(vault)).to.equal(90_000_000n);
  });

  it("Beat 4: the owner revokes the mandate", async () => {
    await mandateProgram.methods
      .revokeMandate()
      .accounts({ owner: owner.publicKey, mandate })
      .signers([owner])
      .rpc();
    const m = await fetchMandate(mandate);
    expect(m.revoked).to.equal(true);
  });

  it("Beat 5: after revocation even a tiny compliant trade is refused (Revoked)", async () => {
    await mandateProgram.methods
      .agentTrade(U(10), YES) // inside cap, inside budget — but revoked
      .accounts(tradeAccounts(market, escrow, position))
      .signers([agent])
      .rpc();

    expect(await tokenBalance(vault)).to.equal(90_000_000n);
    expect(await tokenBalance(escrow)).to.equal(160_000_000n);
    const m = await fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(160).toString());
    expect(m.trades_settled).to.equal(2);
    expect(m.trades_refused).to.equal(4);

    const log = await fetchLog(refusalLog);
    expect(log.total_refusals).to.equal(4);
    expect(log.entries.length).to.equal(4);
    expect(log.entries[3].reason).to.equal(REASON.Revoked);
    expect(log.entries[3].amount.toString()).to.equal(U(10).toString());

    // The whole log, in order: cap, budget, wrong market, revoked.
    expect(log.entries.map((e: any) => e.reason)).to.deep.equal([
      REASON.OverPerTradeCap,
      REASON.OverBudget,
      REASON.WrongMarket,
      REASON.Revoked,
    ]);
  });
});
