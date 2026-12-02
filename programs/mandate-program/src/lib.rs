use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use mock_market::program::MockMarket;

declare_id!("4Dm95SEu4mQQEXEY9RE6a3z914gu4FTcYNdxRfpz6cea");

pub const REASON_OVER_PER_TRADE_CAP: u8 = 1;
pub const REASON_OVER_BUDGET: u8 = 2;
pub const REASON_EXPIRED: u8 = 3;
pub const REASON_REVOKED: u8 = 4;
pub const REASON_WRONG_MARKET: u8 = 5;

pub const MAX_REFUSAL_ENTRIES: usize = 50;

/// Mandate — an on-chain guardrail between an AI agent and a prediction market.
///
/// The owner issues an agent a revocable mandate (per-trade cap, total budget,
/// one allowed market, expiry). The agent never holds the owner's funds: stake
/// sits in a vault PDA and can only move through `agent_trade`, which the
/// program validates against the mandate. A trade that breaks the mandate is
/// REFUSED — no tokens move — but the attempt is written to a public refusal
/// log. Refusals return Ok on purpose: an errored transaction would roll back
/// the log entry, and the permanent refusal record is the product.
#[program]
pub mod mandate_program {
    use super::*;

    pub fn create_mandate(
        ctx: Context<CreateMandate>,
        per_trade_cap: u64,
        total_budget: u64,
        expires_at: i64,
        fund_amount: u64,
    ) -> Result<()> {
        let mandate = &mut ctx.accounts.mandate;
        mandate.owner = ctx.accounts.owner.key();
        mandate.agent = ctx.accounts.agent.key();
        mandate.market = ctx.accounts.market.key();
        mandate.per_trade_cap = per_trade_cap;
        mandate.total_budget = total_budget;
        mandate.total_spent = 0;
        mandate.expires_at = expires_at;
        mandate.trades_settled = 0;
        mandate.trades_refused = 0;
        mandate.revoked = false;
        mandate.bump = ctx.bumps.mandate;
        mandate.vault_bump = ctx.bumps.vault;

        let log = &mut ctx.accounts.refusal_log;
        log.mandate = mandate.key();
        log.total_refusals = 0;
        log.entries = Vec::new();
        log.bump = ctx.bumps.refusal_log;

        if fund_amount > 0 {
            let cpi_ctx = CpiContext::new(ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.owner_token.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            );
            token::transfer(cpi_ctx, fund_amount)?;
        }

        emit!(MandateCreated {
            mandate: mandate.key(),
            owner: mandate.owner,
            agent: mandate.agent,
            market: mandate.market,
            per_trade_cap,
            total_budget,
            expires_at,
        });
        Ok(())
    }

    /// The guarded trade path. Only the agent key may call this; the program —
    /// not the agent — decides whether the trade happens.
    pub fn agent_trade(ctx: Context<AgentTrade>, amount: u64, side: u8) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let mandate_key = ctx.accounts.mandate.key();

        // Evaluate the mandate. Any failure records a refusal and returns Ok.
        let refusal: Option<u8> = {
            let m = &ctx.accounts.mandate;
            if m.revoked {
                Some(REASON_REVOKED)
            } else if now > m.expires_at {
                Some(REASON_EXPIRED)
            } else if ctx.accounts.market.key() != m.market {
                Some(REASON_WRONG_MARKET)
            } else if amount > m.per_trade_cap {
                Some(REASON_OVER_PER_TRADE_CAP)
            } else if m.total_spent.checked_add(amount).unwrap_or(u64::MAX) > m.total_budget {
                Some(REASON_OVER_BUDGET)
            } else {
                None
            }
        };

        if let Some(reason) = refusal {
            let log = &mut ctx.accounts.refusal_log;
            if log.entries.len() >= MAX_REFUSAL_ENTRIES {
                log.entries.remove(0);
            }
            log.entries.push(RefusalEntry {
                timestamp: now,
                amount,
                side,
                reason,
            });
            log.total_refusals = log.total_refusals.checked_add(1).unwrap();
            ctx.accounts.mandate.trades_refused =
                ctx.accounts.mandate.trades_refused.checked_add(1).unwrap();
            emit!(TradeRefused {
                mandate: mandate_key,
                agent: ctx.accounts.agent.key(),
                amount,
                side,
                reason,
            });
            return Ok(());
        }

        // All checks passed: move stake vault -> market escrow, signed by the
        // vault PDA, then record the position in the market via CPI with the
        // mandate PDA as the position authority.
        let owner_key = ctx.accounts.mandate.owner;
        let agent_key = ctx.accounts.mandate.agent;
        let mandate_seeds: &[&[u8]] = &[
            b"mandate",
            owner_key.as_ref(),
            agent_key.as_ref(),
            &[ctx.accounts.mandate.bump],
        ];
        let vault_seeds: &[&[u8]] = &[
            b"vault",
            mandate_key.as_ref(),
            &[ctx.accounts.mandate.vault_bump],
        ];

        let vault_signer: &[&[&[u8]]] = &[vault_seeds];
        let transfer_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            Transfer {
                from: ctx.accounts.vault.to_account_info(),
                to: ctx.accounts.market_escrow.to_account_info(),
                authority: ctx.accounts.vault.to_account_info(),
            },
            vault_signer,
        );
        token::transfer(transfer_ctx, amount)?;

        let mandate_signer: &[&[&[u8]]] = &[mandate_seeds];
        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.mock_market_program.key(),
            mock_market::cpi::accounts::PlacePosition {
                market: ctx.accounts.market.to_account_info(),
                mandate_authority: ctx.accounts.mandate.to_account_info(),
                position: ctx.accounts.position.to_account_info(),
                payer: ctx.accounts.agent.to_account_info(),
                system_program: ctx.accounts.system_program.to_account_info(),
            },
            mandate_signer,
        );
        mock_market::cpi::place_position(cpi_ctx, side, amount)?;

        let mandate = &mut ctx.accounts.mandate;
        mandate.total_spent = mandate.total_spent.checked_add(amount).unwrap();
        mandate.trades_settled = mandate.trades_settled.checked_add(1).unwrap();
        emit!(TradeSettled {
            mandate: mandate_key,
            agent: ctx.accounts.agent.key(),
            amount,
            side,
            total_spent: mandate.total_spent,
        });
        Ok(())
    }

    pub fn revoke_mandate(ctx: Context<RevokeMandate>) -> Result<()> {
        let mandate = &mut ctx.accounts.mandate;
        mandate.revoked = true;
        emit!(MandateRevoked {
            mandate: mandate.key(),
            owner: mandate.owner,
        });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct CreateMandate<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// The agent's pubkey. It is data, not a signer: the agent does not
    /// participate in its own leash being created.
    /// CHECK: any pubkey may be named as agent; only that key can later trade.
    pub agent: UncheckedAccount<'info>,
    /// CHECK: the market account from the mock-market program; its key is
    /// stored and matched on every trade.
    pub market: UncheckedAccount<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + Mandate::INIT_SPACE,
        seeds = [b"mandate", owner.key().as_ref(), agent.key().as_ref()],
        bump
    )]
    pub mandate: Account<'info, Mandate>,
    #[account(
        init,
        payer = owner,
        space = 8 + RefusalLog::INIT_SPACE,
        seeds = [b"refusals", mandate.key().as_ref()],
        bump
    )]
    pub refusal_log: Account<'info, RefusalLog>,
    #[account(
        init,
        payer = owner,
        token::mint = mint,
        token::authority = vault,
        seeds = [b"vault", mandate.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub owner_token: Account<'info, TokenAccount>,
    pub mint: Account<'info, anchor_spl::token::Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct AgentTrade<'info> {
    pub agent: Signer<'info>,
    #[account(
        mut,
        seeds = [b"mandate", mandate.owner.as_ref(), agent.key().as_ref()],
        bump = mandate.bump,
        has_one = agent,
    )]
    pub mandate: Account<'info, Mandate>,
    #[account(
        mut,
        seeds = [b"refusals", mandate.key().as_ref()],
        bump = refusal_log.bump,
    )]
    pub refusal_log: Account<'info, RefusalLog>,
    #[account(
        mut,
        seeds = [b"vault", mandate.key().as_ref()],
        bump = mandate.vault_bump,
    )]
    pub vault: Account<'info, TokenAccount>,
    /// CHECK: validated against mandate.market inside the instruction; typed
    /// as a market account by the CPI accounts below.
    #[account(mut)]
    pub market: Account<'info, mock_market::Market>,
    #[account(mut)]
    pub market_escrow: Account<'info, TokenAccount>,
    /// CHECK: position PDA owned by the mock-market program; derived and
    /// initialised inside the CPI.
    #[account(mut)]
    pub position: UncheckedAccount<'info>,
    pub mock_market_program: Program<'info, MockMarket>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokeMandate<'info> {
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"mandate", owner.key().as_ref(), mandate.agent.as_ref()],
        bump = mandate.bump,
        has_one = owner,
    )]
    pub mandate: Account<'info, Mandate>,
}

#[account]
#[derive(InitSpace)]
pub struct Mandate {
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub market: Pubkey,
    pub per_trade_cap: u64,
    pub total_budget: u64,
    pub total_spent: u64,
    pub expires_at: i64,
    pub trades_settled: u32,
    pub trades_refused: u32,
    pub revoked: bool,
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct RefusalLog {
    pub mandate: Pubkey,
    pub total_refusals: u32,
    #[max_len(50)]
    pub entries: Vec<RefusalEntry>,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct RefusalEntry {
    pub timestamp: i64,
    pub amount: u64,
    pub side: u8,
    pub reason: u8,
}

#[event]
pub struct MandateCreated {
    pub mandate: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub market: Pubkey,
    pub per_trade_cap: u64,
    pub total_budget: u64,
    pub expires_at: i64,
}

#[event]
pub struct TradeSettled {
    pub mandate: Pubkey,
    pub agent: Pubkey,
    pub amount: u64,
    pub side: u8,
    pub total_spent: u64,
}

#[event]
pub struct TradeRefused {
    pub mandate: Pubkey,
    pub agent: Pubkey,
    pub amount: u64,
    pub side: u8,
    pub reason: u8,
}

#[event]
pub struct MandateRevoked {
    pub mandate: Pubkey,
    pub owner: Pubkey,
}
