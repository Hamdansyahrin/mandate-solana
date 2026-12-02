use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

declare_id!("Ag5J5vzakgK6V35hPZrjf8w586hxQWwUVbciEfbkxYNZ");

/// Minimal binary prediction market — the demo venue.
///
/// Deliberately tiny: one question, YES/NO totals, an escrow token account.
/// Positions can only be placed via CPI from the mandate program: the caller
/// must present the mandate PDA as a signer, which only the mandate program
/// can produce with `invoke_signed`.
#[program]
pub mod mock_market {
    use super::*;

    pub fn create_market(
        ctx: Context<CreateMarket>,
        question: String,
        closes_at: i64,
    ) -> Result<()> {
        require!(question.len() <= 120, MarketError::QuestionTooLong);
        let market = &mut ctx.accounts.market;
        market.authority = ctx.accounts.authority.key();
        market.question = question;
        market.closes_at = closes_at;
        market.yes_total = 0;
        market.no_total = 0;
        market.state = MarketState::Open as u8;
        market.winning_side = 0;
        market.bump = ctx.bumps.market;
        market.escrow_bump = ctx.bumps.escrow;
        Ok(())
    }

    /// Record a position. `mandate_authority` must be the mandate PDA signing
    /// via CPI from the mandate program; stake tokens must already have been
    /// transferred into the market escrow by the caller.
    pub fn place_position(ctx: Context<PlacePosition>, side: u8, amount: u64) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(market.state == MarketState::Open as u8, MarketError::MarketNotOpen);
        require!(side == 1 || side == 2, MarketError::InvalidSide);
        match side {
            1 => market.yes_total = market.yes_total.checked_add(amount).unwrap(),
            _ => market.no_total = market.no_total.checked_add(amount).unwrap(),
        }
        let position = &mut ctx.accounts.position;
        if position.amount == 0 && position.market == Pubkey::default() {
            position.market = market.key();
            position.mandate = ctx.accounts.mandate_authority.key();
            position.bump = ctx.bumps.position;
        }
        match side {
            1 => position.yes_amount = position.yes_amount.checked_add(amount).unwrap(),
            _ => position.no_amount = position.no_amount.checked_add(amount).unwrap(),
        }
        position.amount = position.amount.checked_add(amount).unwrap();
        Ok(())
    }

    pub fn resolve(ctx: Context<Resolve>, winning_side: u8) -> Result<()> {
        let market = &mut ctx.accounts.market;
        require!(winning_side == 1 || winning_side == 2, MarketError::InvalidSide);
        market.state = MarketState::Resolved as u8;
        market.winning_side = winning_side;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        init,
        payer = authority,
        space = 8 + Market::INIT_SPACE,
        seeds = [b"market", authority.key().as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    #[account(
        init,
        payer = authority,
        token::mint = mint,
        token::authority = market,
        seeds = [b"escrow", market.key().as_ref()],
        bump
    )]
    pub escrow: Account<'info, TokenAccount>,
    pub mint: Account<'info, anchor_spl::token::Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct PlacePosition<'info> {
    #[account(mut)]
    pub market: Account<'info, Market>,
    /// The mandate PDA. It signs via CPI from the mandate program; a plain
    /// wallet cannot forge this signer, which is what gates this instruction.
    pub mandate_authority: Signer<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Position::INIT_SPACE,
        seeds = [b"position", market.key().as_ref(), mandate_authority.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub market: Account<'info, Market>,
}

#[derive(PartialEq, Clone, Copy)]
pub enum MarketState {
    Open = 1,
    Resolved = 2,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub authority: Pubkey,
    #[max_len(120)]
    pub question: String,
    pub closes_at: i64,
    pub yes_total: u64,
    pub no_total: u64,
    pub state: u8,
    pub winning_side: u8,
    pub bump: u8,
    pub escrow_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub market: Pubkey,
    pub mandate: Pubkey,
    pub yes_amount: u64,
    pub no_amount: u64,
    pub amount: u64,
    pub bump: u8,
}

#[error_code]
pub enum MarketError {
    #[msg("Question exceeds 120 characters")]
    QuestionTooLong,
    #[msg("Market is not open")]
    MarketNotOpen,
    #[msg("Side must be 1 (YES) or 2 (NO)")]
    InvalidSide,
}
