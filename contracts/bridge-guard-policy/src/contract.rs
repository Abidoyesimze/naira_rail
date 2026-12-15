//! # Bridge Guard Policy Contract
//!
//! Lets an agent move USDC from a smart account to another chain over
//! Circle's CCTP, only to destinations the owner approved, within a daily
//! limit. Install it on a context rule of type `CallContract(<CCTP
//! TokenMessengerMinter>)`.
//!
//! [`enforce`] admits exactly one call:
//!
//! ```text
//! deposit_for_burn_with_hook(caller, amount, destination_domain, mint_recipient,
//!                            burn_token, destination_caller, max_fee,
//!                            min_finality_threshold, hook_data)
//! ```
//!
//! with
//! - `caller` the smart account,
//! - `(destination_domain, mint_recipient)` on the rule's destination list,
//! - `burn_token` the rule's token (USDC),
//! - `destination_caller` zero and `hook_data` Circle's forwarding request,
//!   so Circle's Forwarding Service mints on the destination chain (the agent
//!   needs no gas there and can't route the mint through a contract of its
//!   choosing),
//! - `max_fee` at most `max_fee_bps` of `amount`,
//! - the rolling 24-hour total, this burn included, within `daily_limit`.
//!
//! The burn takes the USDC with `transfer_from`, so the account must also
//! approve the TokenMessengerMinter on the token. That approval is the
//! owner's to give (through the owner's rule); its amount and expiry are a
//! second, overall cap on what can ever be bridged.
//!
//! It has no admin and no upgrade entry point. Only the smart account itself
//! can change its settings ([`set_config`]), so keep calls on this contract
//! out of the agent's rules.
//!
//! Kept deliberately small: mainnet charges rent on compiled code, so there
//! are no getters (read `StorageKey` entries from the ledger instead) and no
//! events of its own (every bridge already emits CCTP's `DepositForBurn`).
//! Comments are `//`, not `///`, so they stay out of the on-chain spec.
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Bytes, BytesN, Env, Symbol,
    TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, ContextRuleType, Signer},
};

// A place USDC may be sent: a CCTP domain (Ethereum 0, Arbitrum 3, Base 6,
// ...) and the recipient there as CCTP's 32 bytes (an EVM address is
// left-padded with zeros).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Destination {
    pub domain: u32,
    pub recipient: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BridgeGuardAccountParams {
    // The only token the rule may burn (USDC).
    pub burn_token: Address,
    pub destinations: Vec<Destination>,
    // Most that may be burned per rolling 24 hours, in the token's units.
    pub daily_limit: i128,
    // Most the agent may offer Circle as a fee, in basis points of the amount.
    pub max_fee_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Burn {
    pub ledger: u32,
    pub amount: i128,
}

#[contracttype]
pub enum StorageKey {
    Config(Address, u32), // Persistent: BridgeGuardAccountParams
    Burns(Address, u32),  // Persistent: Vec<Burn>, may include burns older than a day
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum BridgeGuardError {
    NotInstalled = 4300,
    AlreadyInstalled = 4301,
    OnlyCallContractAllowed = 4302,
    NotAllowed = 4303,
    InvalidAmount = 4304,
    DestinationNotAllowed = 4305,
    WrongToken = 4306,
    NotForwarded = 4307,
    FeeTooHigh = 4308,
    DailyLimitExceeded = 4309,
    TooManyDestinations = 4312,
    InvalidParams = 4313,
    TooManyBurns = 4314,
}

const DAY_IN_LEDGERS: u32 = 17_280;
const EXTEND_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;
const TTL_THRESHOLD: u32 = EXTEND_AMOUNT - DAY_IN_LEDGERS;
pub const MAX_DESTINATIONS: u32 = 10;
// Burns kept for the rolling window; more than this in a day is refused.
pub const MAX_BURNS_PER_DAY: u32 = 50;
// Nobody needs to offer more than 10% in fees.
pub const MAX_FEE_BPS_CEILING: u32 = 1_000;

// Circle's Forwarding Service request: "cctp-forward" padded to 32 bytes.
pub const FORWARD_HOOK: [u8; 32] = *b"cctp-forward\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0";

#[contract]
pub struct BridgeGuardPolicyContract;

#[contractimpl]
impl Policy for BridgeGuardPolicyContract {
    type AccountParams = BridgeGuardAccountParams;

    // Admit only a forwarded CCTP burn of the rule's token to a listed
    // destination, within the fee cap and the daily limit.
    fn enforce(e: &Env, context: Context, authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if authenticated_signers.is_empty() {
            panic_with_error!(e, BridgeGuardError::NotAllowed)
        }
        let config = get_config(e, context_rule.id, &smart_account);

        let ContextRuleType::CallContract(messenger) = &context_rule.context_type else {
            panic_with_error!(e, BridgeGuardError::NotAllowed)
        };
        let Context::Contract(ContractContext { contract, fn_name, args }) = context else {
            panic_with_error!(e, BridgeGuardError::NotAllowed)
        };
        if &contract != messenger || fn_name != Symbol::new(e, "deposit_for_burn_with_hook") || args.len() != 9 {
            panic_with_error!(e, BridgeGuardError::NotAllowed)
        }

        let caller: Address = arg(e, &args, 0);
        if caller != smart_account {
            panic_with_error!(e, BridgeGuardError::NotAllowed)
        }
        let amount: i128 = arg(e, &args, 1);
        if amount <= 0 {
            panic_with_error!(e, BridgeGuardError::InvalidAmount)
        }
        let destination = Destination { domain: arg(e, &args, 2), recipient: arg(e, &args, 3) };
        if !config.destinations.contains(&destination) {
            panic_with_error!(e, BridgeGuardError::DestinationNotAllowed)
        }
        let burn_token: Address = arg(e, &args, 4);
        if burn_token != config.burn_token {
            panic_with_error!(e, BridgeGuardError::WrongToken)
        }
        let destination_caller: BytesN<32> = arg(e, &args, 5);
        let hook_data: Bytes = arg(e, &args, 8);
        if destination_caller != BytesN::from_array(e, &[0; 32]) || hook_data != Bytes::from_array(e, &FORWARD_HOOK) {
            panic_with_error!(e, BridgeGuardError::NotForwarded)
        }
        let max_fee: i128 = arg(e, &args, 6);
        // amount * bps fits: amount is an i128 token amount, bps <= 1000.
        let fee_cap = amount
            .checked_mul(config.max_fee_bps as i128)
            .unwrap_or_else(|| panic_with_error!(e, BridgeGuardError::InvalidAmount))
            / 10_000;
        if max_fee < 0 || max_fee > fee_cap {
            panic_with_error!(e, BridgeGuardError::FeeTooHigh)
        }

        record_burn(e, context_rule.id, &smart_account, amount, config.daily_limit);
    }

    fn install(e: &Env, params: Self::AccountParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if !matches!(context_rule.context_type, ContextRuleType::CallContract(_)) {
            panic_with_error!(e, BridgeGuardError::OnlyCallContractAllowed)
        }
        if e.storage().persistent().has(&StorageKey::Config(smart_account.clone(), context_rule.id)) {
            panic_with_error!(e, BridgeGuardError::AlreadyInstalled)
        }
        save_config(e, context_rule.id, &smart_account, &params);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = StorageKey::Config(smart_account.clone(), context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(e, BridgeGuardError::NotInstalled)
        }
        e.storage().persistent().remove(&key);
        e.storage().persistent().remove(&StorageKey::Burns(smart_account, context_rule.id));
    }
}

#[contractimpl]
impl BridgeGuardPolicyContract {
    // Replace a rule's settings (destinations, token, limit, fee cap). Only
    // the smart account can; the rolling burn history is kept.
    pub fn set_config(e: &Env, params: BridgeGuardAccountParams, context_rule_id: u32, smart_account: Address) {
        smart_account.require_auth();
        get_config(e, context_rule_id, &smart_account);
        save_config(e, context_rule_id, &smart_account, &params);
    }
}

fn arg<T: TryFromVal<Env, Val>>(e: &Env, args: &Vec<Val>, index: u32) -> T {
    args.get(index)
        .and_then(|value| T::try_from_val(e, &value).ok())
        .unwrap_or_else(|| panic_with_error!(e, BridgeGuardError::NotAllowed))
}

fn get_config(e: &Env, context_rule_id: u32, smart_account: &Address) -> BridgeGuardAccountParams {
    let key = StorageKey::Config(smart_account.clone(), context_rule_id);
    let config: BridgeGuardAccountParams = e
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| panic_with_error!(e, BridgeGuardError::NotInstalled));
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, EXTEND_AMOUNT);
    config
}

// Checks the settings, then stores them.
fn save_config(e: &Env, context_rule_id: u32, smart_account: &Address, params: &BridgeGuardAccountParams) {
    if params.daily_limit <= 0 || params.max_fee_bps > MAX_FEE_BPS_CEILING {
        panic_with_error!(e, BridgeGuardError::InvalidParams)
    }
    if params.destinations.len() > MAX_DESTINATIONS {
        panic_with_error!(e, BridgeGuardError::TooManyDestinations)
    }
    let key = StorageKey::Config(smart_account.clone(), context_rule_id);
    e.storage().persistent().set(&key, params);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, EXTEND_AMOUNT);
}

// Adds a burn to the rolling 24 hours (a burn counts until a full day has
// passed), refusing it if the total would pass `daily_limit`.
fn record_burn(e: &Env, context_rule_id: u32, smart_account: &Address, amount: i128, daily_limit: i128) {
    let key = StorageKey::Burns(smart_account.clone(), context_rule_id);
    let all: Vec<Burn> = e.storage().persistent().get(&key).unwrap_or_else(|| Vec::new(e));
    let now = e.ledger().sequence();
    let mut burns = Vec::new(e);
    let mut total = amount;
    for burn in all.iter() {
        if now < burn.ledger.saturating_add(DAY_IN_LEDGERS) {
            total = total.checked_add(burn.amount).unwrap_or_else(|| panic_with_error!(e, BridgeGuardError::InvalidAmount));
            burns.push_back(burn);
        }
    }
    if total > daily_limit {
        panic_with_error!(e, BridgeGuardError::DailyLimitExceeded)
    }
    if burns.len() >= MAX_BURNS_PER_DAY {
        panic_with_error!(e, BridgeGuardError::TooManyBurns)
    }
    burns.push_back(Burn { ledger: now, amount });
    e.storage().persistent().set(&key, &burns);
    e.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, EXTEND_AMOUNT);
}
