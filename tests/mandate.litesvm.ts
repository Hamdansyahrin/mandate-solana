import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  createInitializeMintInstruction,
  createAssociatedTokenAccountInstruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  createTransactionMessage,
  setTransactionMessageFeePayer,
  appendTransactionMessageInstructions,
  addSignersToTransactionMessage,
  signTransactionMessageWithSigners,
  createKeyPairSignerFromBytes,
  type KeyPairSigner,
} from "@solana/kit";
import { expect } from "chai";
import * as fs from "fs";

// ---------------------------------------------------------------------------
// Transport note: the sandbox seccomp-blocks io_uring, which makes every
// Agave solana-test-validator (3.1.4 and 4.4.2 alike) panic at startup in
// agave_fs::dirs (assertion `io_uring_supported()`). LiteSVM runs the exact
// same compiled SBF programs in-process, so this suite executes the identical
// instructions and assertions as tests/mandate.ts (the validator variant).
// ---------------------------------------------------------------------------

const mandateIdl: any = JSON.parse(
  fs.readFileSync("target/idl/mandate_program.json", "utf8")
);
const marketIdl: any = JSON.parse(
  fs.readFileSync("target/idl/mock_market.json", "utf8")
);

const REASON = {
  OverPerTradeCap: 1,
  OverBudget: 2,
  Expired: 3,
  Revoked: 4,
  WrongMarket: 5,
};
const YES = 1;
const NO = 2;
const U = (n: number) => new anchor.BN(n * 1_000_000);

// AccountRole values from @solana/kit.
const role = (isSigner: boolean, isWritable: boolean) =>
  isSigner ? (isWritable ? 3 : 2) : isWritable ? 1 : 0;

describe("Mandate — the five demo beats (LiteSVM)", () => {
  const svm = new LiteSVM();
  svm.addProgramFromFile(
    mandateIdl.address,
    "target/deploy/mandate_program.so"
  );
  svm.addProgramFromFile(marketIdl.address, "target/deploy/mock_market.so");

  // Pin the SVM clock to wall-clock now so expiry logic matches the demo.
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(Math.floor(Date.now() / 1000));
  svm.setClock(clock);
  const now = () => Number(svm.getClock().unixTimestamp);

  // Anchor is used only as an IDL coder; all execution goes through LiteSVM.
  const dummyConn = new anchor.web3.Connection("http://127.0.0.1:8899");
  const ownerKp = Keypair.generate();
  const provider = new anchor.AnchorProvider(
    dummyConn,
    new anchor.Wallet(ownerKp),
    { commitment: "confirmed" }
  );
  const mandateProgram = new Program(mandateIdl, provider) as Program<any>;
  const marketProgram = new Program(marketIdl, provider) as Program<any>;
  // Standalone coders for account decoding: with this IDL (anchor-lang 1.x),
  // @coral-xyz/anchor 0.31's Program-bound accounts coder loses the account
  // registry, while a direct BorshCoder over a fresh parse works.
  const mandateCoder = new anchor.BorshCoder(
    JSON.parse(fs.readFileSync("target/idl/mandate_program.json", "utf8"))
  );
  const marketCoder = new anchor.BorshCoder(
    JSON.parse(fs.readFileSync("target/idl/mock_market.json", "utf8"))
  );

  const owner = ownerKp;
  const agent = Keypair.generate();
  const agent2 = Keypair.generate();
  const stranger = Keypair.generate();
  const marketAuthority2 = Keypair.generate();
  const mintKp = Keypair.generate();

  const signerCache = new Map<string, Promise<KeyPairSigner>>();
  function kitSigner(kp: Keypair): Promise<KeyPairSigner> {
    const k = kp.publicKey.toBase58();
    if (!signerCache.has(k))
      signerCache.set(k, createKeyPairSignerFromBytes(kp.secretKey));
    return signerCache.get(k)!;
  }

  function toKitIx(ix: TransactionInstruction) {
    return {
      programAddress: ix.programId.toBase58() as any,
      accounts: ix.keys.map((k) => ({
        address: k.pubkey.toBase58() as any,
        role: role(k.isSigner, k.isWritable),
      })),
      data: new Uint8Array(ix.data),
    };
  }

  /** Send instructions; returns the result (success or failure metadata). */
  async function send(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    feePayer: Keypair
  ) {
    const kitIxs = ixs.map(toKitIx);
    const kitSigners = await Promise.all(
      [...new Map(signers.map((s) => [s.publicKey.toBase58(), s])).values()].map(
        kitSigner
      )
    );
    let msg: any = createTransactionMessage({ version: 0 });
    msg = setTransactionMessageFeePayer(feePayer.publicKey.toBase58() as any, msg);
    msg = svm.setTransactionMessageLifetimeUsingLatestBlockhash(msg);
    msg = appendTransactionMessageInstructions(kitIxs as any, msg);
    msg = addSignersToTransactionMessage(kitSigners as any, msg);
    const tx = await signTransactionMessageWithSigners(msg as any);
    return svm.sendTransaction(tx as any);
  }

  /** Send and require success, dumping program logs on failure. */
  async function sendOk(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    feePayer: Keypair
  ) {
    const res: any = await send(ixs, signers, feePayer);
    if (res instanceof FailedTransactionMetadata) {
      throw new Error(
        `tx failed: ${res.err()}\nlogs:\n${res.meta().logs().join("\n")}`
      );
    }
    return res;
  }

  function accountData(key: PublicKey): Buffer {
    const acct: any = svm.getAccount(key.toBase58() as any);
    if (!acct) throw new Error(`account ${key.toBase58()} not found`);
    return Buffer.from(acct.data);
  }

  function fetchMandate(key: PublicKey) {
    return mandateCoder.accounts.decode("Mandate", accountData(key)) as any;
  }
  function fetchLog(key: PublicKey) {
    return mandateCoder.accounts.decode("RefusalLog", accountData(key)) as any;
  }
  function fetchMarket(key: PublicKey) {
    return marketCoder.accounts.decode("Market", accountData(key)) as any;
  }
  function fetchPosition(key: PublicKey) {
    return marketCoder.accounts.decode("Position", accountData(key)) as any;
  }
  function tokenBalance(key: PublicKey): bigint {
    return accountData(key).readBigUInt64LE(64); // SPL token account amount offset
  }

  const pda = (seeds: (Buffer | Uint8Array)[], programId: PublicKey) =>
    PublicKey.findProgramAddressSync(seeds, programId)[0];

  // State shared across beats.
  let mint: PublicKey, ownerToken: PublicKey;
  let market: PublicKey, escrow: PublicKey;
  let market2: PublicKey, escrow2: PublicKey;
  let mandate: PublicKey, refusalLog: PublicKey, vault: PublicKey;
  let position: PublicKey, position2: PublicKey;
  let mandate2: PublicKey, refusalLog2: PublicKey, vault2: PublicKey;

  async function createMandateIx(
    agentKey: PublicKey,
    mdt: PublicKey,
    log: PublicKey,
    vlt: PublicKey,
    cap: number,
    budget: number,
    expiresAt: number,
    fund: number
  ) {
    // @ts-ignore — anchor 0.31's methods generics blow the instantiation depth
    // limit on the anchor-lang 1.x IDL; the call is runtime-verified by this suite.
    return mandateProgram.methods
      .createMandate(U(cap), U(budget), new anchor.BN(expiresAt), U(fund))
      .accounts({
        owner: owner.publicKey,
        agent: agentKey,
        market,
        mandate: mdt,
        refusalLog: log,
        vault: vlt,
        ownerToken,
        mint,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rent: SYSVAR_RENT_PUBKEY,
      })
      .instruction();
  }

  // agent_trade instruction with an explicit agent account, built from the IDL.
  function tradeIxFor(
    agentKey: PublicKey,
    mdt: PublicKey,
    log: PublicKey,
    vlt: PublicKey,
    mkt: PublicKey,
    escr: PublicKey,
    pos: PublicKey,
    amount: number,
    side: number
  ) {
    return mandateProgram.methods
      .agentTrade(U(amount), side)
      .accounts({
        agent: agentKey,
        mandate: mdt,
        refusalLog: log,
        vault: vlt,
        market: mkt,
        marketEscrow: escr,
        position: pos,
        mockMarketProgram: marketProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  before(async () => {
    for (const kp of [owner, agent, agent2, stranger, marketAuthority2]) {
      svm.airdrop(kp.publicKey.toBase58() as any, BigInt(5_000_000_000) as any);
    }

    // Mock USDC mint (6 dp), owner is mint authority and holds the supply.
    mint = mintKp.publicKey;
    const mintRent = svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE));
    ownerToken = getAssociatedTokenAddressSync(mint, owner.publicKey);
    await sendOk(
      [
        SystemProgram.createAccount({
          fromPubkey: owner.publicKey,
          newAccountPubkey: mint,
          space: MINT_SIZE,
          lamports: Number(mintRent),
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMintInstruction(mint, 6, owner.publicKey, null),
        createAssociatedTokenAccountInstruction(
          owner.publicKey,
          ownerToken,
          owner.publicKey,
          mint
        ),
        createMintToInstruction(mint, ownerToken, owner.publicKey, 10_000_000_000),
      ],
      [owner, mintKp],
      owner
    );

    const closesAt = now() + 7 * 24 * 3600;

    // Market 1 — the allowed venue, created by the owner.
    market = pda(
      [Buffer.from("market"), owner.publicKey.toBuffer()],
      marketProgram.programId
    );
    escrow = pda([Buffer.from("escrow"), market.toBuffer()], marketProgram.programId);
    await sendOk(
      [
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
          .instruction(),
      ],
      [owner],
      owner
    );

    // Market 2 — a different venue the mandate does not allow.
    market2 = pda(
      [Buffer.from("market"), marketAuthority2.publicKey.toBuffer()],
      marketProgram.programId
    );
    escrow2 = pda(
      [Buffer.from("escrow"), market2.toBuffer()],
      marketProgram.programId
    );
    await sendOk(
      [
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
          .instruction(),
      ],
      [marketAuthority2],
      marketAuthority2
    );

    // Main mandate: cap 100, budget 250, expiry +7d, vault funded 250.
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
    await sendOk(
      [await createMandateIx(agent.publicKey, mandate, refusalLog, vault, 100, 250, now() + 7 * 24 * 3600, 250)],
      [owner],
      owner
    );

    // Mandate 2: already expired.
    mandate2 = pda(
      [Buffer.from("mandate"), owner.publicKey.toBuffer(), agent2.publicKey.toBuffer()],
      mandateProgram.programId
    );
    refusalLog2 = pda([Buffer.from("refusals"), mandate2.toBuffer()], mandateProgram.programId);
    vault2 = pda([Buffer.from("vault"), mandate2.toBuffer()], mandateProgram.programId);
    await sendOk(
      [await createMandateIx(agent2.publicKey, mandate2, refusalLog2, vault2, 100, 250, now() - 3600, 100)],
      [owner],
      owner
    );
  });

  it("setup: mandate terms and vault funding are exactly as issued", () => {
    const m = fetchMandate(mandate);
    expect(m.owner.toBase58()).to.equal(owner.publicKey.toBase58());
    expect(m.agent.toBase58()).to.equal(agent.publicKey.toBase58());
    expect(m.market.toBase58()).to.equal(market.toBase58());
    expect(m.per_trade_cap.toString()).to.equal(U(100).toString());
    expect(m.total_budget.toString()).to.equal(U(250).toString());
    expect(m.total_spent.toString()).to.equal("0");
    expect(m.revoked).to.equal(false);
    expect(tokenBalance(vault)).to.equal(250_000_000n);
    const log = fetchLog(refusalLog);
    expect(log.total_refusals).to.equal(0);
    expect(log.entries.length).to.equal(0);
  });

  it("Beat 1: a compliant trade settles through the guarded path", async () => {
    await sendOk(
      [await tradeIxFor(agent.publicKey, mandate, refusalLog, vault, market, escrow, position, 60, YES)],
      [agent],
      agent
    );
    expect(tokenBalance(vault)).to.equal(190_000_000n);
    expect(tokenBalance(escrow)).to.equal(60_000_000n);
    const m = fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(60).toString());
    expect(m.trades_settled).to.equal(1);
    expect(m.trades_refused).to.equal(0);
    const pos = fetchPosition(position);
    expect(pos.yes_amount.toString()).to.equal(U(60).toString());
    expect(pos.amount.toString()).to.equal(U(60).toString());
    const mkt = fetchMarket(market);
    expect(mkt.yes_total.toString()).to.equal(U(60).toString());
    expect(mkt.no_total.toString()).to.equal("0");
  });

  it("Beat 2: a trade above the per-trade cap is refused and logged, nothing moves", async () => {
    await sendOk(
      [await tradeIxFor(agent.publicKey, mandate, refusalLog, vault, market, escrow, position, 150, YES)],
      [agent],
      agent
    );
    expect(tokenBalance(vault)).to.equal(190_000_000n);
    expect(tokenBalance(escrow)).to.equal(60_000_000n);
    const m = fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(60).toString());
    expect(m.trades_settled).to.equal(1);
    expect(m.trades_refused).to.equal(1);
    const log = fetchLog(refusalLog);
    expect(log.total_refusals).to.equal(1);
    expect(log.entries.length).to.equal(1);
    expect(log.entries[0].reason).to.equal(REASON.OverPerTradeCap);
    expect(log.entries[0].amount.toString()).to.equal(U(150).toString());
    expect(log.entries[0].side).to.equal(YES);
  });

  it("Beat 3: budget is enforced cumulatively — the trade that would exceed it is refused", async () => {
    await sendOk(
      [await tradeIxFor(agent.publicKey, mandate, refusalLog, vault, market, escrow, position, 100, NO)],
      [agent],
      agent
    );
    expect(tokenBalance(vault)).to.equal(90_000_000n);
    let m = fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(160).toString());
    expect(m.trades_settled).to.equal(2);
    expect(fetchMarket(market).no_total.toString()).to.equal(U(100).toString());

    await sendOk(
      [await tradeIxFor(agent.publicKey, mandate, refusalLog, vault, market, escrow, position, 100, YES)],
      [agent],
      agent
    );
    expect(tokenBalance(vault)).to.equal(90_000_000n);
    expect(tokenBalance(escrow)).to.equal(160_000_000n);
    m = fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(160).toString());
    expect(m.trades_refused).to.equal(2);
    const log = fetchLog(refusalLog);
    expect(log.entries.length).to.equal(2);
    expect(log.entries[1].reason).to.equal(REASON.OverBudget);
    expect(log.entries[1].amount.toString()).to.equal(U(100).toString());
  });

  it("extra: a trade to a non-allowed market is refused (WrongMarket)", async () => {
    await sendOk(
      [await tradeIxFor(agent.publicKey, mandate, refusalLog, vault, market2, escrow2, position2, 10, YES)],
      [agent],
      agent
    );
    expect(tokenBalance(vault)).to.equal(90_000_000n);
    expect(tokenBalance(escrow2)).to.equal(0n);
    const log = fetchLog(refusalLog);
    expect(log.entries.length).to.equal(3);
    expect(log.entries[2].reason).to.equal(REASON.WrongMarket);
    expect(log.entries[2].amount.toString()).to.equal(U(10).toString());
  });

  it("extra: a trade under an expired mandate is refused (Expired)", async () => {
    const pos = pda(
      [Buffer.from("position"), market.toBuffer(), mandate2.toBuffer()],
      marketProgram.programId
    );
    await sendOk(
      [await tradeIxFor(agent2.publicKey, mandate2, refusalLog2, vault2, market, escrow, pos, 10, YES)],
      [agent2],
      agent2
    );
    expect(tokenBalance(vault2)).to.equal(100_000_000n);
    const log = fetchLog(refusalLog2);
    expect(log.entries.length).to.equal(1);
    expect(log.entries[0].reason).to.equal(REASON.Expired);
  });

  it("extra: a non-agent signer cannot use the guarded path at all", async () => {
    const res: any = await send(
      [await tradeIxFor(stranger.publicKey, mandate, refusalLog, vault, market, escrow, position, 10, YES)],
      [stranger],
      stranger
    );
    expect(
      res instanceof FailedTransactionMetadata,
      "stranger's agent_trade must be rejected"
    ).to.equal(true);
    const log = fetchLog(refusalLog);
    expect(log.entries.length).to.equal(3);
    expect(tokenBalance(vault)).to.equal(90_000_000n);
  });

  it("Beat 4: the owner revokes the mandate", async () => {
    await sendOk(
      [
        await mandateProgram.methods
          .revokeMandate()
          .accounts({ owner: owner.publicKey, mandate })
          .instruction(),
      ],
      [owner],
      owner
    );
    expect(fetchMandate(mandate).revoked).to.equal(true);
  });

  it("Beat 5: after revocation even a tiny compliant trade is refused (Revoked)", async () => {
    await sendOk(
      [await tradeIxFor(agent.publicKey, mandate, refusalLog, vault, market, escrow, position, 10, YES)],
      [agent],
      agent
    );
    expect(tokenBalance(vault)).to.equal(90_000_000n);
    expect(tokenBalance(escrow)).to.equal(160_000_000n);
    const m = fetchMandate(mandate);
    expect(m.total_spent.toString()).to.equal(U(160).toString());
    expect(m.trades_settled).to.equal(2);
    expect(m.trades_refused).to.equal(4);
    const log = fetchLog(refusalLog);
    expect(log.total_refusals).to.equal(4);
    expect(log.entries.length).to.equal(4);
    expect(log.entries[3].reason).to.equal(REASON.Revoked);
    expect(log.entries[3].amount.toString()).to.equal(U(10).toString());
    expect(log.entries.map((e: any) => e.reason)).to.deep.equal([
      REASON.OverPerTradeCap,
      REASON.OverBudget,
      REASON.WrongMarket,
      REASON.Revoked,
    ]);
  });
});
