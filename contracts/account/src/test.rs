//! NairaRail agent wallet tests. An owner and an AI agent share one smart
//! account. The agent's rule only lets it `transfer` the stablecoin, only to
//! allowlisted recipients, and only within a rolling daily budget.
//!
//! Recipients are NairaRail "bank addresses": one payout account, with a
//! muxed ID per verified Nigerian bank account. Whatever reaches
//! `M(payout, id)` is paid out in naira to that one bank account, so the
//! allowlist is, in effect, a list of bank accounts the contract enforces.
//!
//! The policy logic is OpenZeppelin's (stellar-accounts `recipient_guard` and
//! `spending_limit`); this harness follows OpenZeppelin's own account tests
//! (MIT, see LICENSE-OpenZeppelin).
extern crate std;

use core::cell::Cell;

use soroban_sdk::{
    auth::Context,
    contract, contractimpl, map,
    testutils::{Ledger, MuxedAddress as _},
    vec,
    xdr::{
        InvokeContractArgs, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, VecM,
    },
    Address, Bytes, Env, IntoVal, Map, MuxedAddress, String, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::{
        recipient_guard::{self, RecipientGuardAccountParams},
        spending_limit::{self, SpendingLimitAccountParams},
        Policy,
    },
    smart_account::{AuthPayload, ContextRule, ContextRuleType, Signer},
};

use crate::contract::{MultisigContract, MultisigContractClient};

/// The mainnet bytecode NairaRail runs on (see contracts/mainnet-wasm/):
/// the smart-account kit's OpenZeppelin v0.8.0 wallet and spending-limit
/// policy, already on mainnet, plus our recipient-guard build, byte for byte
/// the file we deploy.
const MAINNET_ACCOUNT_WASM: &[u8] = include_bytes!("../../mainnet-wasm/smart_account_v0_8_0.wasm");
const MAINNET_SPENDING_LIMIT_WASM: &[u8] = include_bytes!("../../mainnet-wasm/spending_limit_v0_8_0.wasm");
const RECIPIENT_GUARD_WASM: &[u8] = include_bytes!("../../mainnet-wasm/recipient_guard_policy.wasm");

/// Which code the wallet runs: this workspace's contracts compiled natively,
/// or the exact WASM that runs on mainnet.
#[derive(Clone, Copy)]
enum Code {
    Native,
    Mainnet,
}

// ---------- test doubles ----------

/// Accepts any signature: these tests are about which rule and policy admit
/// a call, not about signature cryptography (OpenZeppelin tests the
/// verifiers).
#[contract]
struct MockVerifierContract;

#[contractimpl]
impl MockVerifierContract {
    pub fn verify(_e: &Env, _hash: Bytes, _key_data: Val, _sig_data: Val) -> bool {
        true
    }

    pub fn canonicalize_key(e: &Env, key_data: Val) -> Bytes {
        Bytes::try_from_val(e, &key_data).unwrap()
    }

    pub fn batch_canonicalize_key(e: &Env, key_data: Vec<Val>) -> Vec<Bytes> {
        Vec::from_iter(e, key_data.iter().map(|key| Bytes::try_from_val(e, &key).unwrap()))
    }
}

/// A SEP-41-shaped token whose calls only require `from`'s auth, so
/// transfers to muxed account addresses need no trustline in the test env.
#[contract]
struct MockTokenContract;

#[contractimpl]
impl MockTokenContract {
    pub fn transfer(_e: &Env, from: Address, _to: MuxedAddress, _amount: i128) {
        from.require_auth();
    }

    pub fn approve(_e: &Env, from: Address, _spender: Address, _amount: i128, _live_until: u32) {
        from.require_auth();
    }
}

#[contract]
struct RecipientGuardPolicyContract;

#[contractimpl]
impl Policy for RecipientGuardPolicyContract {
    type AccountParams = RecipientGuardAccountParams;

    fn enforce(e: &Env, context: Context, signers: Vec<Signer>, rule: ContextRule, account: Address) {
        recipient_guard::enforce(e, &context, &signers, &rule, &account)
    }

    fn install(e: &Env, params: Self::AccountParams, rule: ContextRule, account: Address) {
        recipient_guard::install(e, &params, &rule, &account)
    }

    fn uninstall(e: &Env, rule: ContextRule, account: Address) {
        recipient_guard::uninstall(e, &rule, &account)
    }
}

#[contractimpl]
impl RecipientGuardPolicyContract {
    pub fn add_recipient(e: &Env, recipient: MuxedAddress, context_rule_id: u32, smart_account: Address) {
        recipient_guard::add_recipient(e, &recipient, context_rule_id, &smart_account)
    }

    pub fn get_recipients(e: &Env, context_rule_id: u32, smart_account: Address) -> Vec<MuxedAddress> {
        recipient_guard::get_recipients(e, context_rule_id, &smart_account)
    }
}

#[contract]
struct SpendingLimitPolicyContract;

#[contractimpl]
impl Policy for SpendingLimitPolicyContract {
    type AccountParams = SpendingLimitAccountParams;

    fn enforce(e: &Env, context: Context, signers: Vec<Signer>, rule: ContextRule, account: Address) {
        spending_limit::enforce(e, &context, &signers, &rule, &account)
    }

    fn install(e: &Env, params: Self::AccountParams, rule: ContextRule, account: Address) {
        spending_limit::install(e, &params, &rule, &account)
    }

    fn uninstall(e: &Env, rule: ContextRule, account: Address) {
        spending_limit::uninstall(e, &rule, &account)
    }
}

// ---------- harness ----------

const START: u32 = 1_000_000;
/// ~1 day of ledgers at 5s.
const DAY: u32 = 17_280;
/// USDC on Stellar has 7 decimals.
const USD: i128 = 10_000_000;
const DAILY_BUDGET: i128 = 20 * USD;

/// Muxed IDs the payout service assigned to verified bank accounts.
const MAMA_TOLU_GTB: u64 = 1001;
const SUPPLIER_ACCESS: u64 = 1002;
const UNLISTED_ACCOUNT: u64 = 1003;

struct Wallet {
    e: Env,
    account: Address,
    guard: Address,
    guard_client: RecipientGuardPolicyContractClient<'static>,
    token: Address,
    owner: Signer,
    agent: Signer,
    agent_rule: u32,
    /// The payout account; each muxed ID on it is one bank account.
    payout: Address,
    nonce: Cell<i64>,
}

impl Wallet {
    fn new() -> Self {
        Self::with(Code::Native)
    }

    /// Owner rule (ID 0) + an agent rule on the token allowing one bank
    /// account, with a $20/day budget.
    fn with(code: Code) -> Self {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_sequence_number(START);

        let verifier = e.register(MockVerifierContract, ());
        let owner = Signer::External(verifier.clone(), Bytes::from_array(&e, &[1; 32]));
        let agent = Signer::External(verifier, Bytes::from_array(&e, &[2; 32]));
        let (account, guard, budget) = match code {
            Code::Native => (
                e.register(
                    MultisigContract,
                    (String::from_str(&e, "owner"), vec![&e, owner.clone()], Map::<Address, Val>::new(&e)),
                ),
                e.register(RecipientGuardPolicyContract, ()),
                e.register(SpendingLimitPolicyContract, ()),
            ),
            // The v0.8.0 constructor takes no rule name.
            Code::Mainnet => (
                e.register(MAINNET_ACCOUNT_WASM, (vec![&e, owner.clone()], Map::<Address, Val>::new(&e))),
                e.register(RECIPIENT_GUARD_WASM, ()),
                e.register(MAINNET_SPENDING_LIMIT_WASM, ()),
            ),
        };
        // Same function names and types in both, so one client serves both.
        let client = MultisigContractClient::new(&e, &account);
        let token = e.register(MockTokenContract, ());
        let payout = MuxedAddress::generate(&e).address();

        let recipients = RecipientGuardAccountParams {
            recipients: vec![&e, MuxedAddress::new(payout.clone(), MAMA_TOLU_GTB)],
        };
        let limit = SpendingLimitAccountParams { spending_limit: DAILY_BUDGET, period_ledgers: DAY };
        let rule = client.add_context_rule(
            &ContextRuleType::CallContract(token.clone()),
            &String::from_str(&e, "agent"),
            &None,
            &vec![&e, agent.clone()],
            &map![&e, (guard.clone(), recipients.into_val(&e)), (budget, limit.into_val(&e))],
        );

        Wallet {
            guard_client: RecipientGuardPolicyContractClient::new(&e, &guard),
            guard,
            token,
            owner,
            agent,
            agent_rule: rule.id,
            payout,
            nonce: Cell::new(0),
            account,
            e,
        }
    }

    fn bank(&self, id: u64) -> MuxedAddress {
        MuxedAddress::new(self.payout.clone(), id)
    }

    /// An auth entry for the smart account, signed by `signer`, selecting `rule`.
    fn entry(&self, signer: &Signer, rule: u32, invocation: SorobanAuthorizedInvocation) -> SorobanAuthorizationEntry {
        let nonce = self.nonce.get() + 1;
        self.nonce.set(nonce);
        let payload = AuthPayload {
            signers: map![&self.e, (signer.clone(), Bytes::from_array(&self.e, &[9; 64]))],
            context_rule_ids: vec![&self.e, rule],
        };
        SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account).into(),
                nonce,
                signature_expiration_ledger: self.e.ledger().sequence() + 100,
                signature: to_scval(&self.e, payload),
            }),
            root_invocation: invocation,
        }
    }

    /// The agent pays `amount` to `to` through its own rule.
    fn agent_pays(&self, to: MuxedAddress, amount: i128) {
        let invocation = contract_fn(
            &self.token,
            "transfer",
            &[to_scval(&self.e, self.account.clone()), to_scval(&self.e, to.clone()), to_scval(&self.e, amount)],
        );
        self.e.set_auths(&[self.entry(&self.agent, self.agent_rule, invocation)]);
        MockTokenContractClient::new(&self.e, &self.token).transfer(&self.account, &to, &amount);
    }

    /// `signer` adds a bank account to the agent's allowlist through `rule`.
    fn add_bank_as(&self, signer: &Signer, rule: u32, bank: &MuxedAddress) {
        let invocation = contract_fn(
            &self.guard,
            "add_recipient",
            &[to_scval(&self.e, bank.clone()), to_scval(&self.e, self.agent_rule), to_scval(&self.e, self.account.clone())],
        );
        self.e.set_auths(&[self.entry(signer, rule, invocation)]);
        self.guard_client.add_recipient(bank, &self.agent_rule, &self.account);
    }

    fn advance(&self, ledgers: u32) {
        let seq = self.e.ledger().sequence();
        self.e.ledger().set_sequence_number(seq + ledgers);
    }
}

fn to_scval<T: IntoVal<Env, Val>>(e: &Env, value: T) -> ScVal {
    ScVal::try_from_val(e, &value.into_val(e)).unwrap()
}

fn contract_fn(contract: &Address, name: &str, args: &[ScVal]) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.into(),
            function_name: name.try_into().unwrap(),
            args: args.to_vec().try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

// ---------- allowlist: which bank accounts ----------

#[test]
fn agent_pays_an_allowlisted_bank_account() {
    let w = Wallet::new();
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 5 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #3245)")] // RecipientNotAllowed
fn agent_cannot_pay_a_bank_account_the_owner_did_not_approve() {
    let w = Wallet::new();
    w.agent_pays(w.bank(UNLISTED_ACCOUNT), 5 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #3245)")] // RecipientNotAllowed
fn agent_cannot_pay_the_payout_account_without_a_bank_id() {
    // Listing one bank account must not open the whole payout account.
    let w = Wallet::new();
    w.agent_pays(MuxedAddress::from(&w.payout), 5 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #3245)")] // RecipientNotAllowed
fn agent_cannot_pay_an_arbitrary_wallet() {
    let w = Wallet::new();
    let stranger = MuxedAddress::generate(&w.e).address();
    w.agent_pays(MuxedAddress::from(&stranger), 5 * USD);
}

#[test]
fn owner_approves_a_new_bank_account_and_the_agent_can_pay_it() {
    let w = Wallet::new();
    w.add_bank_as(&w.owner.clone(), 0, &w.bank(SUPPLIER_ACCESS));
    assert_eq!(
        w.guard_client.get_recipients(&w.agent_rule, &w.account),
        vec![&w.e, w.bank(MAMA_TOLU_GTB), w.bank(SUPPLIER_ACCESS)]
    );
    w.agent_pays(w.bank(SUPPLIER_ACCESS), 5 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #3002)")] // UnvalidatedContext
fn agent_cannot_approve_bank_accounts_for_itself() {
    let w = Wallet::new();
    w.add_bank_as(&w.agent.clone(), w.agent_rule, &w.bank(UNLISTED_ACCOUNT));
}

#[test]
#[should_panic(expected = "Error(Contract, #3243)")] // NotAllowed: only `transfer`
fn agent_cannot_grant_a_token_allowance() {
    let w = Wallet::new();
    let spender = MuxedAddress::generate(&w.e).address();
    let invocation = contract_fn(
        &w.token,
        "approve",
        &[to_scval(&w.e, w.account.clone()), to_scval(&w.e, spender.clone()), to_scval(&w.e, USD), to_scval(&w.e, 1_000u32)],
    );
    w.e.set_auths(&[w.entry(&w.agent, w.agent_rule, invocation)]);
    MockTokenContractClient::new(&w.e, &w.token).approve(&w.account, &spender, &USD, &1_000);
}

// ---------- budget: how much per day ----------

#[test]
fn agent_spends_up_to_the_daily_budget() {
    let w = Wallet::new();
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 12 * USD);
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 8 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #3221)")] // SpendingLimitExceeded
fn agent_cannot_go_over_the_daily_budget() {
    let w = Wallet::new();
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 12 * USD);
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 9 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #3221)")] // SpendingLimitExceeded
fn budget_is_shared_across_bank_accounts() {
    let w = Wallet::new();
    w.add_bank_as(&w.owner.clone(), 0, &w.bank(SUPPLIER_ACCESS));
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 15 * USD);
    w.agent_pays(w.bank(SUPPLIER_ACCESS), 6 * USD);
}

/// The policy counts spend in 24 hourly buckets (720 ledgers each), so a
/// payment stops counting between 24 and ~26 hours after it was made: never
/// early. The dashboard says "frees up about a day after each payment".
const BUCKET: u32 = DAY / 24;

#[test]
#[should_panic(expected = "Error(Contract, #3221)")] // SpendingLimitExceeded
fn budget_is_still_used_exactly_a_day_later() {
    let w = Wallet::new();
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 20 * USD);
    w.advance(DAY);
    w.agent_pays(w.bank(MAMA_TOLU_GTB), USD);
}

#[test]
fn budget_frees_up_about_a_day_later() {
    let w = Wallet::new();
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 20 * USD);
    w.advance(DAY + 2 * BUCKET);
    w.agent_pays(w.bank(MAMA_TOLU_GTB), 20 * USD);
}

// ---------- the same rules on the mainnet bytecode ----------
//
// Our recipient guard is built from OpenZeppelin v0.9.0-rc.1; the wallet and
// spending limit on mainnet are v0.8.0. These run the key scenarios against
// the real WASM files to show they work together.

mod on_mainnet_code {
    use super::*;

    fn wallet() -> Wallet {
        Wallet::with(Code::Mainnet)
    }

    #[test]
    fn agent_pays_an_allowlisted_bank_account() {
        let w = wallet();
        w.agent_pays(w.bank(MAMA_TOLU_GTB), 5 * USD);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3245)")] // RecipientNotAllowed
    fn agent_cannot_pay_a_bank_account_the_owner_did_not_approve() {
        let w = wallet();
        w.agent_pays(w.bank(UNLISTED_ACCOUNT), 5 * USD);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3245)")] // RecipientNotAllowed
    fn agent_cannot_pay_the_payout_account_without_a_bank_id() {
        let w = wallet();
        w.agent_pays(MuxedAddress::from(&w.payout), 5 * USD);
    }

    #[test]
    fn owner_approves_a_new_bank_account_and_the_agent_can_pay_it() {
        let w = wallet();
        w.add_bank_as(&w.owner.clone(), 0, &w.bank(SUPPLIER_ACCESS));
        w.agent_pays(w.bank(SUPPLIER_ACCESS), 5 * USD);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3002)")] // UnvalidatedContext
    fn agent_cannot_approve_bank_accounts_for_itself() {
        let w = wallet();
        w.add_bank_as(&w.agent.clone(), w.agent_rule, &w.bank(UNLISTED_ACCOUNT));
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3221)")] // SpendingLimitExceeded
    fn agent_cannot_go_over_the_daily_budget() {
        let w = wallet();
        w.agent_pays(w.bank(MAMA_TOLU_GTB), 12 * USD);
        w.agent_pays(w.bank(MAMA_TOLU_GTB), 9 * USD);
    }

    #[test]
    fn budget_frees_up_about_a_day_later() {
        let w = wallet();
        w.agent_pays(w.bank(MAMA_TOLU_GTB), 20 * USD);
        w.advance(DAY + 2 * BUCKET);
        w.agent_pays(w.bank(MAMA_TOLU_GTB), 20 * USD);
    }
}
