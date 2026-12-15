//! Bridge guard tests, run on the wallet code that's on mainnet (OpenZeppelin
//! v0.8.0, contracts/mainnet-wasm/) and Stellar's real asset contract for
//! USDC. CCTP's TokenMessengerMinter is stood in for by a contract that takes
//! the USDC the way Circle's does (`transfer_from`, then `burn`).
extern crate std;

use core::cell::Cell;

use soroban_sdk::{
    contract, contractclient, contractimpl, map,
    testutils::{Address as _, Ledger},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        InvokeContractArgs, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanAuthorizedInvocation, SorobanCredentials, VecM,
    },
    Address, Bytes, BytesN, Env, IntoVal, Map, String, TryFromVal, Val, Vec,
};
use stellar_accounts::smart_account::{AuthPayload, ContextRule, ContextRuleType, Signer};

use crate::contract::{
    BridgeGuardAccountParams, BridgeGuardPolicyContract, BridgeGuardPolicyContractClient, Burn as StoredBurn, Destination,
    StorageKey, FORWARD_HOOK,
};

const MAINNET_ACCOUNT_WASM: &[u8] = include_bytes!("../../mainnet-wasm/smart_account_v0_8_0.wasm");
/// The build we deploy (`soroban contract build --optimize`), byte for byte.
const BRIDGE_GUARD_WASM: &[u8] = include_bytes!("../../mainnet-wasm/bridge_guard_policy.wasm");

const START: u32 = 1_000_000;
const DAY: u32 = 17_280;
const USD: i128 = 10_000_000; // Stellar USDC has 7 decimals
const BASE: u32 = 6;
const ARBITRUM: u32 = 3;

// ---------- test doubles ----------

/// Accepts any signature; these tests are about which rule and policy admit
/// a call.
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

/// CCTP's TokenMessengerMinter, reduced to how it takes the caller's tokens
/// (circlefin/stellar-cctp token-messenger-minter-v2, deposit.rs).
#[contract]
struct MockMessengerContract;

#[contractimpl]
impl MockMessengerContract {
    #[allow(clippy::too_many_arguments)]
    pub fn deposit_for_burn_with_hook(
        e: &Env,
        caller: Address,
        amount: i128,
        _destination_domain: u32,
        _mint_recipient: BytesN<32>,
        burn_token: Address,
        _destination_caller: BytesN<32>,
        _max_fee: i128,
        _min_finality_threshold: u32,
        _hook_data: Bytes,
    ) {
        caller.require_auth();
        let me = e.current_contract_address();
        let token = TokenClient::new(e, &burn_token);
        token.transfer_from(&me, &caller, &me, &amount);
        token.burn(&me, &amount);
    }
}

#[allow(dead_code)]
#[contractclient(name = "WalletClient")]
trait Wallet {
    fn add_context_rule(
        e: Env,
        context_type: ContextRuleType,
        name: String,
        valid_until: Option<u32>,
        signers: Vec<Signer>,
        policies: Map<Address, Val>,
    ) -> ContextRule;
}

// ---------- harness ----------

struct Setup {
    e: Env,
    account: Address,
    guard: BridgeGuardPolicyContractClient<'static>,
    messenger: MockMessengerContractClient<'static>,
    usdc: Address,
    owner: Signer,
    agent: Signer,
    rule: u32,
    nonce: Cell<i64>,
}

/// An EVM address as CCTP's 32 bytes: 12 zero bytes, then the 20 address bytes.
fn evm(e: &Env, byte: u8) -> BytesN<32> {
    let mut out = [0u8; 32];
    out[12..].fill(byte);
    BytesN::from_array(e, &out)
}

#[derive(Clone)]
struct Burn {
    amount: i128,
    domain: u32,
    recipient: BytesN<32>,
    token: Address,
    destination_caller: BytesN<32>,
    max_fee: i128,
    hook: Bytes,
}

impl Setup {
    /// A wallet holding 1,000 USDC, an owner rule (0), and an agent rule on
    /// the messenger that may bridge to one Base address, 100 USDC a day,
    /// fees up to 2%. The owner has let the messenger take up to 500 USDC.
    fn new() -> Self {
        Self::with(false)
    }

    /// `wasm`: run the guard from the deployable WASM instead of native code.
    fn with(wasm: bool) -> Self {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_sequence_number(START);

        let verifier = e.register(MockVerifierContract, ());
        let owner = Signer::External(verifier.clone(), Bytes::from_array(&e, &[1; 32]));
        let agent = Signer::External(verifier, Bytes::from_array(&e, &[2; 32]));
        let account = e.register(MAINNET_ACCOUNT_WASM, (vec![&e, owner.clone()], Map::<Address, Val>::new(&e)));
        let guard = if wasm { e.register(BRIDGE_GUARD_WASM, ()) } else { e.register(BridgeGuardPolicyContract, ()) };
        let messenger = e.register(MockMessengerContract, ());

        let usdc = e.register_stellar_asset_contract_v2(Address::generate(&e)).address();
        StellarAssetClient::new(&e, &usdc).mint(&account, &(1_000 * USD));

        let params = BridgeGuardAccountParams {
            burn_token: usdc.clone(),
            destinations: vec![&e, Destination { domain: BASE, recipient: evm(&e, 0xAA) }],
            daily_limit: 100 * USD,
            max_fee_bps: 200,
        };
        let rule = WalletClient::new(&e, &account).add_context_rule(
            &ContextRuleType::CallContract(messenger.clone()),
            &String::from_str(&e, "agent:bridge"),
            &None,
            &vec![&e, agent.clone()],
            &map![&e, (guard.clone(), params.into_val(&e))],
        );

        let s = Setup {
            guard: BridgeGuardPolicyContractClient::new(&e, &guard),
            messenger: MockMessengerContractClient::new(&e, &messenger),
            account,
            usdc,
            owner,
            agent,
            rule: rule.id,
            nonce: Cell::new(0),
            e,
        };
        s.owner_approves(500 * USD);
        s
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

    /// `signer` approves the messenger for `amount` USDC through `rule`.
    fn approve_as(&self, signer: &Signer, rule: u32, amount: i128) {
        let live_until = self.e.ledger().sequence() + 30 * DAY;
        let spender = self.messenger.address.clone();
        let invocation = contract_fn(
            &self.usdc,
            "approve",
            &[
                to_scval(&self.e, self.account.clone()),
                to_scval(&self.e, spender.clone()),
                to_scval(&self.e, amount),
                to_scval(&self.e, live_until),
            ],
        );
        self.e.set_auths(&[self.entry(signer, rule, invocation)]);
        TokenClient::new(&self.e, &self.usdc).approve(&self.account, &spender, &amount, &live_until);
    }

    fn owner_approves(&self, amount: i128) {
        self.approve_as(&self.owner.clone(), 0, amount)
    }

    /// The agent rule's settings, read from the guard's storage (as clients do).
    fn config(&self) -> BridgeGuardAccountParams {
        let key = StorageKey::Config(self.account.clone(), self.rule);
        self.e.as_contract(&self.guard.address, || self.e.storage().persistent().get(&key).unwrap())
    }

    /// Burned in the last 24 hours, from the guard's storage.
    fn spent(&self) -> i128 {
        let key = StorageKey::Burns(self.account.clone(), self.rule);
        let now = self.e.ledger().sequence();
        let burns: Vec<StoredBurn> = self.e.as_contract(&self.guard.address, || self.e.storage().persistent().get(&key).unwrap());
        burns.iter().filter(|b| now < b.ledger + DAY).map(|b| b.amount).sum()
    }

    /// `signer` replaces the agent rule's settings through `rule`.
    fn set_config_as(&self, signer: &Signer, rule: u32, params: &BridgeGuardAccountParams) {
        let invocation = contract_fn(
            &self.guard.address,
            "set_config",
            &[to_scval(&self.e, params.clone()), to_scval(&self.e, self.rule), to_scval(&self.e, self.account.clone())],
        );
        self.e.set_auths(&[self.entry(signer, rule, invocation)]);
        self.guard.set_config(params, &self.rule, &self.account);
    }

    /// `signer` adds a destination to the agent's rule through `rule`.
    fn add_destination_as(&self, signer: &Signer, rule: u32, destination: &Destination) {
        let mut params = self.config();
        params.destinations.push_back(destination.clone());
        self.set_config_as(signer, rule, &params);
    }

    /// A valid burn: 10 USDC to the approved Base address, forwarded, 1% fee.
    fn burn(&self) -> Burn {
        Burn {
            amount: 10 * USD,
            domain: BASE,
            recipient: evm(&self.e, 0xAA),
            token: self.usdc.clone(),
            destination_caller: BytesN::from_array(&self.e, &[0; 32]),
            max_fee: USD / 10,
            hook: Bytes::from_array(&self.e, &FORWARD_HOOK),
        }
    }

    /// The agent signs `b` through its own rule and submits it.
    fn bridge(&self, b: &Burn) {
        let e = &self.e;
        let args = [
            to_scval(e, self.account.clone()),
            to_scval(e, b.amount),
            to_scval(e, b.domain),
            to_scval(e, b.recipient.clone()),
            to_scval(e, b.token.clone()),
            to_scval(e, b.destination_caller.clone()),
            to_scval(e, b.max_fee),
            to_scval(e, 2000u32),
            to_scval(e, b.hook.clone()),
        ];
        let invocation = contract_fn(&self.messenger.address, "deposit_for_burn_with_hook", &args);
        e.set_auths(&[self.entry(&self.agent, self.rule, invocation)]);
        self.messenger.deposit_for_burn_with_hook(
            &self.account,
            &b.amount,
            &b.domain,
            &b.recipient,
            &b.token,
            &b.destination_caller,
            &b.max_fee,
            &2000,
            &b.hook,
        );
    }

    fn balance(&self) -> i128 {
        TokenClient::new(&self.e, &self.usdc).balance(&self.account)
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

// ---------- where ----------

#[test]
fn agent_bridges_to_an_approved_destination() {
    let s = Setup::new();
    s.bridge(&s.burn());
    assert_eq!(s.balance(), 990 * USD);
    assert_eq!(TokenClient::new(&s.e, &s.usdc).allowance(&s.account, &s.messenger.address), 490 * USD);
    assert_eq!(s.spent(), 10 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #4305)")] // DestinationNotAllowed
fn agent_cannot_bridge_to_an_address_the_owner_did_not_approve() {
    let s = Setup::new();
    s.bridge(&Burn { recipient: evm(&s.e, 0xBB), ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #4305)")] // DestinationNotAllowed
fn the_same_address_on_another_chain_is_a_different_destination() {
    let s = Setup::new();
    s.bridge(&Burn { domain: ARBITRUM, ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #4307)")] // NotForwarded
fn agent_cannot_skip_circles_forwarding_service() {
    let s = Setup::new();
    s.bridge(&Burn { hook: Bytes::from_array(&s.e, &[1; 32]), ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #4307)")] // NotForwarded
fn agent_cannot_choose_who_completes_the_mint() {
    let s = Setup::new();
    s.bridge(&Burn { destination_caller: evm(&s.e, 0xCC), ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #4308)")] // FeeTooHigh
fn agent_cannot_offer_more_than_the_fee_cap() {
    let s = Setup::new();
    s.bridge(&Burn { max_fee: USD / 5 + 1, ..s.burn() }); // over 2% of 10 USDC
}

#[test]
#[should_panic(expected = "Error(Contract, #4306)")] // WrongToken
fn agent_cannot_burn_another_token() {
    let s = Setup::new();
    let other = s.e.register_stellar_asset_contract_v2(Address::generate(&s.e)).address();
    s.bridge(&Burn { token: other, ..s.burn() });
}

// ---------- how much ----------

#[test]
fn agent_bridges_up_to_the_daily_limit() {
    let s = Setup::new();
    s.bridge(&Burn { amount: 60 * USD, ..s.burn() });
    s.bridge(&Burn { amount: 40 * USD, ..s.burn() });
    assert_eq!(s.balance(), 900 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #4309)")] // DailyLimitExceeded
fn agent_cannot_go_over_the_daily_limit() {
    let s = Setup::new();
    s.bridge(&Burn { amount: 60 * USD, ..s.burn() });
    s.bridge(&Burn { amount: 41 * USD, ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #4309)")] // DailyLimitExceeded
fn a_burn_still_counts_one_ledger_short_of_a_day() {
    let s = Setup::new();
    s.bridge(&Burn { amount: 100 * USD, ..s.burn() });
    s.advance(DAY - 1);
    s.bridge(&Burn { amount: USD, max_fee: 0, ..s.burn() });
}

#[test]
fn the_limit_frees_up_a_day_later() {
    let s = Setup::new();
    s.bridge(&Burn { amount: 100 * USD, ..s.burn() });
    s.advance(DAY);
    s.bridge(&Burn { amount: 100 * USD, ..s.burn() });
    assert_eq!(s.spent(), 100 * USD);
}

#[test]
#[should_panic] // the asset contract refuses: allowance used up
fn the_owners_allowance_is_a_second_cap() {
    let s = Setup::new();
    s.owner_approves(15 * USD);
    s.bridge(&s.burn());
    s.bridge(&s.burn());
}

// ---------- who can change the rules ----------

#[test]
fn owner_adds_a_destination_and_the_agent_can_use_it() {
    let s = Setup::new();
    let arbitrum = Destination { domain: ARBITRUM, recipient: evm(&s.e, 0xAA) };
    s.add_destination_as(&s.owner.clone(), 0, &arbitrum);
    s.bridge(&Burn { domain: ARBITRUM, ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #3002)")] // UnvalidatedContext
fn agent_cannot_approve_destinations_for_itself() {
    let s = Setup::new();
    let mine = Destination { domain: BASE, recipient: evm(&s.e, 0xBB) };
    s.add_destination_as(&s.agent.clone(), s.rule, &mine);
}

#[test]
#[should_panic(expected = "Error(Contract, #3002)")] // UnvalidatedContext
fn agent_cannot_raise_its_own_allowance() {
    let s = Setup::new();
    s.approve_as(&s.agent.clone(), s.rule, 900 * USD);
}

#[test]
#[should_panic(expected = "Error(Contract, #4313)")] // InvalidParams
fn a_fee_cap_over_ten_percent_is_refused_at_install() {
    let s = Setup::new();
    s.e.mock_all_auths();
    let params = BridgeGuardAccountParams {
        burn_token: s.usdc.clone(),
        destinations: vec![&s.e],
        daily_limit: USD,
        max_fee_bps: 1_001,
    };
    WalletClient::new(&s.e, &s.account).add_context_rule(
        &ContextRuleType::CallContract(s.messenger.address.clone()),
        &String::from_str(&s.e, "agent:bridge2"),
        &None,
        &vec![&s.e, s.agent.clone()],
        &map![&s.e, (s.guard.address.clone(), params.into_val(&s.e))],
    );
}

#[test]
fn owner_removes_a_destination_and_the_daily_history_survives() {
    let s = Setup::new();
    s.bridge(&Burn { amount: 60 * USD, ..s.burn() });
    let arbitrum = Destination { domain: ARBITRUM, recipient: evm(&s.e, 0xAA) };
    let params = BridgeGuardAccountParams { destinations: vec![&s.e, arbitrum], ..s.config() };
    s.set_config_as(&s.owner.clone(), 0, &params);
    assert_eq!(s.spent(), 60 * USD);
    s.bridge(&Burn { domain: ARBITRUM, amount: 40 * USD, ..s.burn() });
}

#[test]
#[should_panic(expected = "Error(Contract, #4305)")] // DestinationNotAllowed
fn a_removed_destination_is_refused() {
    let s = Setup::new();
    let params = BridgeGuardAccountParams { destinations: vec![&s.e], ..s.config() };
    s.set_config_as(&s.owner.clone(), 0, &params);
    s.bridge(&s.burn());
}

#[test]
#[should_panic(expected = "Error(Contract, #3002)")] // UnvalidatedContext
fn agent_cannot_raise_its_own_daily_limit() {
    let s = Setup::new();
    let params = BridgeGuardAccountParams { daily_limit: 10_000 * USD, ..s.config() };
    s.set_config_as(&s.agent.clone(), s.rule, &params);
}

#[test]
#[should_panic(expected = "Error(Contract, #4313)")] // InvalidParams
fn the_owner_cannot_set_a_zero_limit_either() {
    let s = Setup::new();
    let params = BridgeGuardAccountParams { daily_limit: 0, ..s.config() };
    s.set_config_as(&s.owner.clone(), 0, &params);
}

// ---------- the same rules on the WASM we deploy ----------

mod on_deployable_wasm {
    use super::*;

    #[test]
    fn agent_bridges_to_an_approved_destination() {
        let s = Setup::with(true);
        s.bridge(&s.burn());
        assert_eq!(s.balance(), 990 * USD);
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #4305)")]
    fn agent_cannot_bridge_elsewhere() {
        let s = Setup::with(true);
        s.bridge(&Burn { recipient: evm(&s.e, 0xBB), ..s.burn() });
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #4307)")]
    fn agent_cannot_skip_forwarding() {
        let s = Setup::with(true);
        s.bridge(&Burn { hook: Bytes::from_array(&s.e, &[1; 32]), ..s.burn() });
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #4309)")]
    fn agent_cannot_go_over_the_daily_limit() {
        let s = Setup::with(true);
        s.bridge(&Burn { amount: 100 * USD, ..s.burn() });
        s.bridge(&Burn { amount: USD, max_fee: 0, ..s.burn() });
    }

    #[test]
    #[should_panic(expected = "Error(Contract, #3002)")]
    fn agent_cannot_approve_destinations_for_itself() {
        let s = Setup::with(true);
        s.add_destination_as(&s.agent.clone(), s.rule, &Destination { domain: BASE, recipient: evm(&s.e, 0xBB) });
    }
}
